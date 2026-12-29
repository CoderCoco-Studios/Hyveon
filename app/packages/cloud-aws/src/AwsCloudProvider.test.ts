import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  ECSClient,
  ListTasksCommand,
  DescribeTasksCommand,
  RunTaskCommand,
  StopTaskCommand,
} from '@aws-sdk/client-ecs';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { EC2Client, DescribeNetworkInterfacesCommand } from '@aws-sdk/client-ec2';
import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import {
  AwsCloudProvider,
  WorkloadGuardError,
  WorkloadLaunchError,
  type AwsCloudProviderConfig,
} from './AwsCloudProvider.js';
import { LOG_TAIL_LOOKBACK_MS } from '@hyveon/shared';

/** Typed stand-in for the AWS ECS SDK client. */
const ecsMock = mockClient(ECSClient);
/** Typed stand-in for the AWS EC2 SDK client. */
const ec2Mock = mockClient(EC2Client);
/** Typed stand-in for the DynamoDB document client hosting the start lease. */
const ddbMock = mockClient(DynamoDBDocumentClient);
/** Typed stand-in for the AWS CloudWatch Logs SDK client. */
const logsMock = mockClient(CloudWatchLogsClient);

/**
 * A canonical set of provider configuration used by most tests. Individual
 * tests spread over this to tweak specific fields (e.g. clearing `domainName`).
 */
const DEFAULT_CONFIG: AwsCloudProviderConfig = {
  region: 'us-east-1',
  ecsClusterName: 'game-cluster',
  subnetIds: 'subnet-a, subnet-b',
  securityGroupId: 'sg-shared',
  gameSecurityGroupIds: { minecraft: 'sg-minecraft' },
  discordTableName: 'discord-table',
  domainName: 'example.com',
};

/**
 * Build an {@link AwsCloudProvider} whose `getConfig` callback resolves to the
 * given configuration. Pass `null` to simulate "infrastructure hasn't been
 * deployed yet".
 */
function makeProvider(config: AwsCloudProviderConfig | null = DEFAULT_CONFIG): AwsCloudProvider {
  return new AwsCloudProvider(() => config);
}

describe('AwsCloudProvider', () => {
  beforeEach(() => {
    ecsMock.reset();
    ec2Mock.reset();
    ddbMock.reset();
    ddbMock.on(PutCommand).resolves({});
    logsMock.reset();
  });

  describe('startWorkload', () => {
    // @spec RT-TASK-LAUNCH-008
    it('should throw an "Infrastructure is not deployed" error when no config is available', async () => {
      const provider = makeProvider(null);
      await expect(provider.startWorkload('minecraft', {})).rejects.toThrow(
        'Infrastructure is not deployed. Run Apply on the IaC page first.',
      );
    });

    // @spec RT-TASK-LAUNCH-005
    it('should throw an "already running" error when a task is already running', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: ['arn1'] });
      ecsMock.on(DescribeTasksCommand).resolves({
        tasks: [{ taskArn: 'arn1', lastStatus: 'RUNNING' }],
      });
      const provider = makeProvider();
      await expect(provider.startWorkload('minecraft', {})).rejects.toThrow(
        'minecraft is already running.',
      );
    });

    // @spec RT-TASK-LAUNCH-001, RT-TASK-LAUNCH-002, RT-TASK-LAUNCH-003
    it('should launch a task with the correct cluster, family, trimmed subnets, and both the shared and the game\'s own SG', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: [] });
      ecsMock.on(RunTaskCommand).resolves({ tasks: [{ taskArn: 'arn-new' }] });

      const provider = makeProvider();
      const handle = await provider.startWorkload('minecraft', {});

      expect(handle).toEqual({ workloadId: 'arn-new' });
      const input = ecsMock.commandCalls(RunTaskCommand)[0]!.args[0].input;
      expect(input.cluster).toBe('game-cluster');
      expect(input.taskDefinition).toBe('minecraft-server');
      expect(input.count).toBe(1);
      expect(input.launchType).toBe('FARGATE');
      expect(input.networkConfiguration?.awsvpcConfiguration?.subnets).toEqual([
        'subnet-a',
        'subnet-b',
      ]);
      expect(input.networkConfiguration?.awsvpcConfiguration?.securityGroups).toEqual(['sg-shared', 'sg-minecraft']);
      expect(input.networkConfiguration?.awsvpcConfiguration?.assignPublicIp).toBe('ENABLED');
      expect(input.propagateTags).toBe('TASK_DEFINITION');
    });

    // @spec RT-TASK-LAUNCH-018
    it('should launch with the shared SG alone when the stack predates per-game security groups', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: [] });
      ecsMock.on(RunTaskCommand).resolves({ tasks: [{ taskArn: 'arn-new' }] });

      await makeProvider({ ...DEFAULT_CONFIG, gameSecurityGroupIds: null }).startWorkload('minecraft', {});

      const input = ecsMock.commandCalls(RunTaskCommand)[0]!.args[0].input;
      expect(input.networkConfiguration?.awsvpcConfiguration?.securityGroups).toEqual(['sg-shared']);
    });

    // @spec RT-TASK-LAUNCH-019
    it.each(['valheim', 'constructor'])('should refuse without RunTask when the deployed map has no entry for %s', async (game) => {
      const start = makeProvider().startWorkload(game, {});

      await expect(start).rejects.toThrow(WorkloadGuardError);
      await expect(start).rejects.toThrow(
        `${game} has no firewall in the deployed infrastructure. Run Apply on the IaC page first.`,
      );
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(ecsMock.commandCalls(RunTaskCommand)).toHaveLength(0);
    });

    // @spec RT-TASK-LAUNCH-010, RT-TASK-LAUNCH-015, RT-TASK-LAUNCH-016
    it('should take the LAUNCH#{game} lease and pass its id as the RunTask clientToken', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: [] });
      ecsMock.on(RunTaskCommand).resolves({ tasks: [{ taskArn: 'arn-new' }] });

      await makeProvider().startWorkload('minecraft', {});

      const put = ddbMock.commandCalls(PutCommand)[0]!.args[0].input;
      expect(put.TableName).toBe('discord-table');
      expect(put.Item).toMatchObject({ pk: 'LAUNCH#minecraft', sk: 'LOCK' });
      expect(put.ConditionExpression).toBe('attribute_not_exists(pk) OR expiresAt < :now');
      expect(ecsMock.commandCalls(RunTaskCommand)[0]!.args[0].input.clientToken).toBe(put.Item!['leaseId']);
    });

    // @spec RT-TASK-LAUNCH-010, RT-TASK-LAUNCH-015, RT-TASK-LAUNCH-016
    it('should refuse with the shared in-progress message and not RunTask when the lease is held', async () => {
      ddbMock.on(PutCommand).rejects(Object.assign(new Error('held'), { name: 'ConditionalCheckFailedException' }));

      await expect(makeProvider().startWorkload('minecraft', {})).rejects.toThrow(WorkloadGuardError);
      await expect(makeProvider().startWorkload('minecraft', {})).rejects.toThrow(
        'A start for minecraft is already in progress.',
      );
      expect(ecsMock.commandCalls(RunTaskCommand)).toHaveLength(0);
    });

    // @spec HELPER-FB-042
    it('should expose a lease writer on the Discord table, null when undeployed, and refuse a stack without the table', async () => {
      const access = await makeProvider().getStartLeaseAccess();
      expect(access?.tableName).toBe('discord-table');
      await access!.put({ TableName: 'discord-table', Item: { pk: 'LAUNCH#minecraft' } });
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
      await expect(makeProvider({ ...DEFAULT_CONFIG, discordTableName: '' }).getStartLeaseAccess()).rejects.toThrow(/out of date/i);
    });

    // @spec RT-TASK-LAUNCH-017, HELPER-FB-042
    it('should refuse with the upload-specific message and not RunTask when an upload holds the lease', async () => {
      ddbMock.on(PutCommand).rejects(
        Object.assign(new Error('held'), { name: 'ConditionalCheckFailedException', Item: { holder: 'upload' } }),
      );

      await expect(makeProvider().startWorkload('minecraft', {})).rejects.toThrow(/upload into minecraft is in progress/i);
      expect(ecsMock.commandCalls(RunTaskCommand)).toHaveLength(0);
    });

    // @spec RT-TASK-LAUNCH-010, RT-TASK-LAUNCH-015, RT-TASK-LAUNCH-016
    it('should fail closed without RunTask when the lease write errors', async () => {
      ddbMock.on(PutCommand).rejects(new Error('ddb down'));

      await expect(makeProvider().startWorkload('minecraft', {})).rejects.toThrow('ddb down');
      expect(ecsMock.commandCalls(RunTaskCommand)).toHaveLength(0);
    });

    // @spec RT-TASK-LAUNCH-010, RT-TASK-LAUNCH-015, RT-TASK-LAUNCH-016
    it('should fail closed without RunTask when the running-task pre-check errors', async () => {
      ecsMock.on(ListTasksCommand).rejects(new Error('ecs down'));

      await expect(makeProvider().startWorkload('minecraft', {})).rejects.toThrow('ecs down');
      expect(ecsMock.commandCalls(RunTaskCommand)).toHaveLength(0);
    });

    // @spec RT-TASK-LAUNCH-010, RT-TASK-LAUNCH-015, RT-TASK-LAUNCH-016
    it('should refuse when the stack outputs carry no lease table', async () => {
      const provider = makeProvider({ ...DEFAULT_CONFIG, discordTableName: '' });
      await expect(provider.startWorkload('minecraft', {})).rejects.toThrow(WorkloadGuardError);
      expect(ecsMock.commandCalls(RunTaskCommand)).toHaveLength(0);
    });

    // @spec RT-TASK-LAUNCH-011
    it('should throw with the failure reason when RunTask reports failures', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: [] });
      ecsMock.on(RunTaskCommand).resolves({
        tasks: [],
        failures: [{ reason: 'CAPACITY' }],
      });
      const provider = makeProvider();
      // Must be a WorkloadLaunchError (not a plain Error) so callers like
      // EcsService's describeError() surface `message` unprefixed instead of
      // falling through to String(err), which would render the wrong
      // 'Error: Failed to start minecraft: CAPACITY' shape.
      await expect(provider.startWorkload('minecraft', {})).rejects.toThrow(WorkloadLaunchError);
      await expect(provider.startWorkload('minecraft', {})).rejects.toThrow(
        'Failed to start minecraft: CAPACITY',
      );
    });

    // @spec RT-TASK-LAUNCH-011
    it('should throw with an "unknown" reason when RunTask returns no tasks and no failure reason', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: [] });
      ecsMock.on(RunTaskCommand).resolves({ tasks: [], failures: [] });
      const provider = makeProvider();
      await expect(provider.startWorkload('minecraft', {})).rejects.toThrow(
        'Failed to start minecraft: unknown',
      );
    });

    it('should rethrow the original Error instance when RunTask throws', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: [] });
      ecsMock.on(RunTaskCommand).rejects(new Error('throttled'));
      const provider = makeProvider();
      await expect(provider.startWorkload('minecraft', {})).rejects.toThrow('throttled');
    });

    it('should rethrow a non-Error throw from RunTask unchanged', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: [] });
      // `Promise.reject(...)` (rather than a synchronous `throw`) is used
      // here because `aws-sdk-client-mock`'s `callsFake` wrapper normalizes
      // any *synchronously thrown* non-Error value into an `Error` before it
      // ever reaches our code (see `CommandBehavior.normalizeError`) — that
      // would mask the exact bug this test guards against. Returning a
      // rejected promise bypasses that normalization so the raw string
      // reaches `AwsCloudProvider`'s catch block unchanged, same as a
      // genuine non-Error rejection from the underlying SDK would.
      ecsMock.on(RunTaskCommand).callsFake(() => Promise.reject('raw-string-failure'));
      const provider = makeProvider();
      // Asserts the exact raw value survives (not wrapped in an `Error`), so
      // `EcsService`'s `describeError` `String(err)` fallback still renders
      // the unprefixed string instead of `'Error: raw-string-failure'`.
      await expect(provider.startWorkload('minecraft', {})).rejects.toBe('raw-string-failure');
    });
  });

  describe('stopWorkload', () => {
    // @spec RT-TASK-LAUNCH-008
    it('should throw an "Infrastructure is not deployed" error when no config is available', async () => {
      const provider = makeProvider(null);
      await expect(provider.stopWorkload('minecraft')).rejects.toThrow('Infrastructure is not deployed.');
    });

    // @spec RT-TASK-LAUNCH-006
    it('should throw a "not currently running" error when no task is found', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: [] });
      const provider = makeProvider();
      await expect(provider.stopWorkload('minecraft')).rejects.toThrow(
        'minecraft is not currently running.',
      );
    });

    // @spec RT-TASK-LAUNCH-007
    it('should stop the running task with the correct cluster, task, and reason', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: ['arn1'] });
      ecsMock.on(DescribeTasksCommand).resolves({
        tasks: [{ taskArn: 'arn1', lastStatus: 'RUNNING' }],
      });
      ecsMock.on(StopTaskCommand).resolves({});

      const provider = makeProvider();
      await provider.stopWorkload('minecraft');

      const input = ecsMock.commandCalls(StopTaskCommand)[0]!.args[0].input;
      expect(input.cluster).toBe('game-cluster');
      expect(input.task).toBe('arn1');
      expect(input.reason).toBe('Stopped via management app');
    });

    it('should rethrow the original Error instance when StopTask throws', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: ['arn1'] });
      ecsMock.on(DescribeTasksCommand).resolves({
        tasks: [{ taskArn: 'arn1', lastStatus: 'RUNNING' }],
      });
      ecsMock.on(StopTaskCommand).rejects(new Error('stop-error'));
      const provider = makeProvider();
      await expect(provider.stopWorkload('minecraft')).rejects.toThrow('stop-error');
    });

    it('should rethrow a non-Error throw from StopTask unchanged', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: ['arn1'] });
      ecsMock.on(DescribeTasksCommand).resolves({
        tasks: [{ taskArn: 'arn1', lastStatus: 'RUNNING' }],
      });
      // See the matching comment in the `startWorkload` non-Error-throw test
      // for why `Promise.reject(...)` is used instead of a synchronous `throw`.
      ecsMock.on(StopTaskCommand).callsFake(() => Promise.reject('raw-stop-failure'));
      const provider = makeProvider();
      // Asserts the exact raw value survives (not wrapped in an `Error`), so
      // `EcsService`'s `describeError` `String(err)` fallback still renders
      // the unprefixed string instead of `'Error: raw-stop-failure'`.
      await expect(provider.stopWorkload('minecraft')).rejects.toBe('raw-stop-failure');
    });
  });

  describe('getWorkloadStatus', () => {
    // @spec RT-TASK-STATUS-001
    it('should return not_deployed when no config is available', async () => {
      const provider = makeProvider(null);
      await expect(provider.getWorkloadStatus('minecraft')).resolves.toEqual({
        state: 'not_deployed',
        message: 'Run Apply on the IaC page first.',
      });
    });

    // @spec RT-TASK-STATUS-002
    it('should return running with resolved public IP and hostname for a RUNNING task', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: ['arn1'] });
      ecsMock.on(DescribeTasksCommand).resolves({
        tasks: [
          {
            taskArn: 'arn1',
            lastStatus: 'RUNNING',
            attachments: [
              {
                type: 'ElasticNetworkInterface',
                details: [{ name: 'networkInterfaceId', value: 'eni-xyz' }],
              },
            ],
          },
        ],
      });
      ec2Mock.on(DescribeNetworkInterfacesCommand).resolves({
        NetworkInterfaces: [{ Association: { PublicIp: '9.9.9.9' } }],
      });

      const provider = makeProvider();
      const status = await provider.getWorkloadStatus('minecraft');

      expect(status).toEqual({
        state: 'running',
        workloadId: 'arn1',
        publicIp: '9.9.9.9',
        hostname: 'minecraft.example.com',
      });
    });

    it('should omit publicIp when the running task has no ENI attachment', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: ['arn1'] });
      ecsMock.on(DescribeTasksCommand).resolves({
        tasks: [{ taskArn: 'arn1', lastStatus: 'RUNNING', attachments: [] }],
      });

      const provider = makeProvider();
      const status = await provider.getWorkloadStatus('minecraft');

      expect(status.state).toBe('running');
      expect(status.publicIp).toBeUndefined();
      expect(ec2Mock.commandCalls(DescribeNetworkInterfacesCommand)).toHaveLength(0);
    });

    it('should omit hostname when no domainName is configured', async () => {
      const provider = makeProvider({ ...DEFAULT_CONFIG, domainName: undefined });
      ecsMock.on(ListTasksCommand).resolves({ taskArns: ['arn1'] });
      ecsMock.on(DescribeTasksCommand).resolves({
        tasks: [{ taskArn: 'arn1', lastStatus: 'RUNNING', attachments: [] }],
      });

      const status = await provider.getWorkloadStatus('minecraft');

      expect(status.state).toBe('running');
      expect(status.hostname).toBeUndefined();
    });

    // @spec RT-TASK-STATUS-003
    it('should return starting with the task ARN when the task is not yet RUNNING', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: ['arn1'] });
      ecsMock.on(DescribeTasksCommand).resolves({
        tasks: [{ taskArn: 'arn1', lastStatus: 'PROVISIONING' }],
      });

      const provider = makeProvider();
      const status = await provider.getWorkloadStatus('minecraft');

      expect(status).toEqual({ state: 'starting', workloadId: 'arn1' });
    });

    // @spec RT-TASK-STATUS-004
    it('should return stopped when no running task is found', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: [] });
      const provider = makeProvider();
      const status = await provider.getWorkloadStatus('minecraft');
      expect(status).toEqual({ state: 'stopped' });
    });

    // @spec RT-TASK-STATUS-005
    it('should return error with the stringified failure when an unexpected exception occurs', async () => {
      const provider = makeProvider();
      // `findRunningTask` swallows ECS/EC2 SDK errors internally (returning
      // `null` so callers fall back to the "stopped" branch), so the only way
      // to exercise `getWorkloadStatus`'s `error` branch is to force the
      // private helper itself to reject.
      type ProviderWithPrivates = { findRunningTask: () => Promise<never> };
      vi.spyOn(provider as ProviderWithPrivates, 'findRunningTask').mockRejectedValue(new Error('unexpected failure'));

      const status = await provider.getWorkloadStatus('minecraft');

      expect(status).toEqual({ state: 'error', message: 'Error: unexpected failure' });
    });

    // @spec RT-TASK-STATUS-005
    /**
     * Regression test for the uncaught-config-resolution defect flagged in
     * review of #452: `getConfig()` can throw synchronously (e.g.
     * `resolveAwsClientCredentials` rejecting an undecryptable pasted-credentials
     * entry for one game's profile). Before this fix, `getWorkloadStatus`'s
     * `try`/`catch` wrapped only the ECS/EC2 calls below the `getConfig()`
     * read, so this rejected the whole method instead of surfacing as this
     * one game's `error` state — which, called from a caller running
     * `Promise.all` across every game's status (e.g. the dashboard poll),
     * failed every game's status at once instead of just this one.
     */
    it('should return error (not reject) when getConfig itself throws', async () => {
      const provider = new AwsCloudProvider(() => {
        throw new Error('cannot decrypt stored credentials');
      });

      const status = await provider.getWorkloadStatus('minecraft');

      expect(status).toEqual({ state: 'error', message: 'Error: cannot decrypt stored credentials' });
    });

    // @spec RT-TASK-STATUS-005
    it('should return error (not reject) when getConfig returns a rejected promise', async () => {
      const provider = new AwsCloudProvider(() => Promise.reject(new Error('async decrypt failure')));

      const status = await provider.getWorkloadStatus('minecraft');

      expect(status).toEqual({ state: 'error', message: 'Error: async decrypt failure' });
    });
  });

  describe('streamWorkloadLogs', () => {
    // @spec APP-LOGS-TAIL-002
    it('should throw a WorkloadGuardError when no config is available', async () => {
      const provider = makeProvider(null);
      const ac = new AbortController();
      await expect(
        (async () => {
          for await (const _chunk of provider.streamWorkloadLogs('minecraft', ac.signal, 0)) {
            // no config means the generator should throw before yielding anything
          }
        })(),
      ).rejects.toThrow(WorkloadGuardError);
    });

    it('should terminate immediately when signal is already aborted before the first poll', async () => {
      const ac = new AbortController();
      ac.abort();

      const provider = makeProvider();
      const chunks: unknown[] = [];
      for await (const chunk of provider.streamWorkloadLogs('minecraft', ac.signal, 0)) {
        chunks.push(chunk);
      }

      expect(chunks).toEqual([]);
      expect(logsMock.commandCalls(FilterLogEventsCommand)).toHaveLength(0);
    });

    it('should yield log chunks from the first poll and terminate on abort', async () => {
      logsMock.on(FilterLogEventsCommand).resolves({
        events: [
          { eventId: 'e1', timestamp: 1000, message: 'line1' },
          { eventId: 'e2', timestamp: 2000, message: 'line2' },
        ],
      });

      const provider = makeProvider();
      const ac = new AbortController();
      const gen = provider.streamWorkloadLogs('minecraft', ac.signal, 0);

      const { value: c1 } = await gen.next();
      const { value: c2 } = await gen.next();
      ac.abort();
      const { done } = await gen.next();

      expect(c1).toEqual({ message: 'line1', timestamp: new Date(1000) });
      expect(c2).toEqual({ message: 'line2', timestamp: new Date(2000) });
      expect(done).toBe(true);
    });

    it('should yield new events from successive polls', async () => {
      logsMock
        .on(FilterLogEventsCommand)
        .resolvesOnce({ events: [{ eventId: 'e1', timestamp: 1000, message: 'first' }] })
        .resolves({ events: [{ eventId: 'e2', timestamp: 2000, message: 'second' }] });

      const provider = makeProvider();
      const ac = new AbortController();
      const gen = provider.streamWorkloadLogs('minecraft', ac.signal, 0);

      const { value: c1 } = await gen.next();
      const { value: c2 } = await gen.next();
      ac.abort();
      await gen.return(undefined);

      expect(c1).toEqual({ message: 'first', timestamp: new Date(1000) });
      expect(c2).toEqual({ message: 'second', timestamp: new Date(2000) });
    });

    it('should de-duplicate events with the same eventId across polls', async () => {
      logsMock
        .on(FilterLogEventsCommand)
        .resolvesOnce({ events: [{ eventId: 'e1', timestamp: 1000, message: 'line1' }] })
        .resolvesOnce({
          events: [
            { eventId: 'e1', timestamp: 1000, message: 'line1' }, // already seen
            { eventId: 'e2', timestamp: 2000, message: 'line2' }, // new
          ],
        });

      const provider = makeProvider();
      const ac = new AbortController();
      const gen = provider.streamWorkloadLogs('minecraft', ac.signal, 0);

      const { value: c1 } = await gen.next(); // first poll yields 'line1'
      const { value: c2 } = await gen.next(); // second poll skips duplicate, yields 'line2'
      ac.abort();
      await gen.return(undefined);

      expect(c1).toEqual({ message: 'line1', timestamp: new Date(1000) });
      expect(c2).toEqual({ message: 'line2', timestamp: new Date(2000) });
    });

    it('should query the /ecs/{game}-server log group', async () => {
      logsMock.on(FilterLogEventsCommand).resolves({
        events: [{ eventId: 'e1', timestamp: 1000, message: 'hello' }],
      });

      const provider = makeProvider();
      const ac = new AbortController();
      const gen = provider.streamWorkloadLogs('valheim', ac.signal, 0);

      await gen.next(); // first poll runs and yields 'hello'
      ac.abort();
      await gen.return(undefined);

      const calls = logsMock.commandCalls(FilterLogEventsCommand);
      expect(calls[0]!.args[0].input.logGroupName).toBe('/ecs/valheim-server');
    });

    it('should yield a stream-error sentinel and continue when a poll throws', async () => {
      logsMock
        .on(FilterLogEventsCommand)
        .rejectsOnce(new Error('throttled'))
        .resolves({ events: [{ eventId: 'e1', timestamp: 1000, message: 'recovered' }] });

      const provider = makeProvider();
      const ac = new AbortController();
      const gen = provider.streamWorkloadLogs('minecraft', ac.signal, 0);

      const { value: errChunk } = (await gen.next()) as { value: { message: string } };
      const { value: okChunk } = await gen.next();
      ac.abort();
      await gen.return(undefined);

      expect(errChunk.message).toMatch(/\[stream error\].*throttled/);
      expect(okChunk).toEqual({ message: 'recovered', timestamp: new Date(1000) });
    });

    it('should map a missing event.message to an empty string', async () => {
      logsMock.on(FilterLogEventsCommand).resolves({
        events: [{ eventId: 'e1', timestamp: 1000 }], // no message field
      });

      const provider = makeProvider();
      const ac = new AbortController();
      const gen = provider.streamWorkloadLogs('minecraft', ac.signal, 0);

      const { value: chunk } = await gen.next();
      ac.abort();
      await gen.return(undefined);

      expect(chunk).toEqual({ message: '', timestamp: new Date(1000) });
    });

    // @spec APP-LOGS-TAIL-005
    it('should seed the first poll one lookback window before the tail began', async () => {
      logsMock.on(FilterLogEventsCommand).resolves({ events: [] });
      const before = Date.now();
      const provider = makeProvider();
      const ac = new AbortController();
      const gen = provider.streamWorkloadLogs('minecraft', ac.signal, 60_000);
      const next = gen.next();
      await vi.waitFor(() => expect(logsMock.commandCalls(FilterLogEventsCommand).length).toBeGreaterThan(0));
      const { startTime } = logsMock.commandCalls(FilterLogEventsCommand)[0]!.args[0].input;
      ac.abort();
      await next;

      expect(startTime).toBeGreaterThanOrEqual(before - LOG_TAIL_LOOKBACK_MS);
      expect(startTime).toBeLessThanOrEqual(Date.now() - LOG_TAIL_LOOKBACK_MS);
    });

    // @spec APP-LOGS-TAIL-012
    it('should report a missing log group once, log it once at warn, and back off while polling', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const notFound = Object.assign(new Error('The specified log group does not exist.'), {
          name: 'ResourceNotFoundException',
        });
        logsMock.on(FilterLogEventsCommand).rejects(notFound);
        const logger = { error: vi.fn(), warn: vi.fn() };
        const provider = new AwsCloudProvider(() => DEFAULT_CONFIG, logger);
        const ac = new AbortController();
        const gen = provider.streamWorkloadLogs('minecraft', ac.signal, 100);

        const first = await gen.next();
        expect(first.value).toMatchObject({ message: expect.stringMatching(/no log group for minecraft yet/i) });
        const pending = gen.next();
        const calls = () => logsMock.commandCalls(FilterLogEventsCommand).length;
        expect(calls()).toBe(1);

        await vi.advanceTimersByTimeAsync(199);
        expect(calls()).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(calls()).toBe(2);
        await vi.advanceTimersByTimeAsync(399);
        expect(calls()).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(calls()).toBe(3);

        ac.abort();
        await pending;
        expect(logger.error).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should default the poll cadence to 2000ms when pollInterval is not specified', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        // Second poll must return a *new* eventId — a duplicate would be
        // deduped without yielding, so the generator would keep polling
        // (and sleeping) indefinitely instead of settling `nextPromise`
        // right after the second poll's sleep completes.
        logsMock
          .on(FilterLogEventsCommand)
          .resolvesOnce({ events: [{ eventId: 'e1', timestamp: 1000, message: 'line1' }] })
          .resolves({ events: [{ eventId: 'e2', timestamp: 2000, message: 'line2' }] });

        const provider = makeProvider();
        const ac = new AbortController();
        const gen = provider.streamWorkloadLogs('minecraft', ac.signal); // default pollInterval

        await gen.next(); // consumes the first poll's single yielded chunk

        let secondPollSettled = false;
        const nextPromise = gen.next().then((result) => {
          secondPollSettled = true;
          return result;
        });

        await vi.advanceTimersByTimeAsync(1999);
        expect(secondPollSettled).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await nextPromise;
        expect(secondPollSettled).toBe(true);

        ac.abort();
        await gen.return(undefined);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // @spec RT-TASK-COST-002
  it('should not expose a getActualCosts method', () => {
    const provider = makeProvider();
    expect('getActualCosts' in provider).toBe(false);
  });

  describe('credentials resolution', () => {
    const credentials = { accessKeyId: 'AKIA-test', secretAccessKey: 'secret-test' };

    it('should build the ECS client with the credentials returned by getConfig', async () => {
      let observedCredentials: unknown;
      ecsMock.on(ListTasksCommand).callsFake(async (_input, getClient) => {
        observedCredentials = await getClient().config.credentials();
        return { taskArns: [] };
      });

      const provider = makeProvider({ ...DEFAULT_CONFIG, credentials });
      await provider.stopWorkload('minecraft').catch(() => undefined);

      expect(observedCredentials).toMatchObject(credentials);
    });

    it('should build the EC2 client with the credentials returned by getConfig', async () => {
      ecsMock.on(ListTasksCommand).resolves({ taskArns: ['arn1'] });
      ecsMock.on(DescribeTasksCommand).resolves({
        tasks: [
          {
            taskArn: 'arn1',
            lastStatus: 'RUNNING',
            attachments: [
              { type: 'ElasticNetworkInterface', details: [{ name: 'networkInterfaceId', value: 'eni-1' }] },
            ],
          },
        ],
      });
      let observedCredentials: unknown;
      ec2Mock.on(DescribeNetworkInterfacesCommand).callsFake(async (_input, getClient) => {
        observedCredentials = await getClient().config.credentials();
        return { NetworkInterfaces: [] };
      });

      const provider = makeProvider({ ...DEFAULT_CONFIG, credentials });
      await provider.getWorkloadStatus('minecraft');

      expect(observedCredentials).toMatchObject(credentials);
    });

    it('should build the CloudWatch Logs client with the credentials returned by getConfig', async () => {
      let observedCredentials: unknown;
      logsMock.on(FilterLogEventsCommand).callsFake(async (_input, getClient) => {
        observedCredentials = await getClient().config.credentials();
        return { events: [{ eventId: 'e1', message: 'hello', timestamp: 1 }] };
      });

      const provider = makeProvider({ ...DEFAULT_CONFIG, credentials });
      const controller = new AbortController();
      const iterator = provider.streamWorkloadLogs('minecraft', controller.signal, 1)[Symbol.asyncIterator]();
      await iterator.next();
      controller.abort();

      expect(observedCredentials).toMatchObject(credentials);
    });

    /**
     * Regression test for the stale-client-cache defect flagged in review of
     * #452: `getEcsClient` used to cache the `ECSClient` forever unless
     * `region` changed, so a same-region credentials rotation (e.g. the
     * operator replacing a pasted key via Settings) kept every subsequent ECS
     * call signed with the original credentials until the process restarted.
     * `getEcsClient` now also keys its cache on `credentialsSignature`, so a
     * rotation is picked up on the very next call even when `region` is
     * unchanged.
     */
    it('should rebuild the ECS client when credentialsSignature changes but region does not', async () => {
      const configs: AwsCloudProviderConfig[] = [
        { ...DEFAULT_CONFIG, credentials: { accessKeyId: 'AKIA-old', secretAccessKey: 'secret-old' }, credentialsSignature: 'pasted:default:AKIA-old' },
        { ...DEFAULT_CONFIG, credentials: { accessKeyId: 'AKIA-new', secretAccessKey: 'secret-new' }, credentialsSignature: 'pasted:default:AKIA-new' },
      ];
      let call = 0;
      const provider = new AwsCloudProvider(() => configs[Math.min(call, configs.length - 1)]!);

      const observed: unknown[] = [];
      ecsMock.on(ListTasksCommand).callsFake(async (_input, getClient) => {
        observed.push(await getClient().config.credentials());
        return { taskArns: [] };
      });

      await provider.getWorkloadStatus('minecraft');
      call = 1;
      await provider.getWorkloadStatus('minecraft');

      expect(observed[0]).toMatchObject({ accessKeyId: 'AKIA-old', secretAccessKey: 'secret-old' });
      expect(observed[1]).toMatchObject({ accessKeyId: 'AKIA-new', secretAccessKey: 'secret-new' });
    });
  });
});
