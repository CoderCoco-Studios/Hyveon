import { Inject, Injectable } from '@nestjs/common';
import {
  ECSClient,
  ListTasksCommand,
  DescribeTasksCommand,
  RunTaskCommand,
  StopTaskCommand,
  TagResourceCommand,
  DeregisterTaskDefinitionCommand,
  DescribeTaskDefinitionCommand,
  type Task,
} from '@aws-sdk/client-ecs';
import {
  AwsCloudProvider,
  WorkloadGuardError,
  WorkloadLaunchError,
  type AwsCloudProviderConfig,
  type AwsCloudProviderLogger,
} from '@hyveon/cloud-aws';
import { FALLBACK_TASK_CPU, FALLBACK_TASK_MEMORY, getTaskEniId, errMessage } from '@hyveon/shared';
import type { CloudProvider, GameStatus, StartResult } from '@hyveon/shared';
import { logger } from '../logger.js';
import { ConfigService } from './ConfigService.js';
import { Ec2Service } from './Ec2Service.js';
import { ElectronStoreService } from './ElectronStoreService.js';
import { resolveAwsClientCredentialsWithSignature, type AwsClientCredentials } from './awsCredentialSource.js';
import { createCachedAwsClient } from './awsClientCache.js';
import { CLOUD_PROVIDER } from '../modules/cloud-provider.tokens.js';

/** `DescribeTasks` accepts at most 100 task ARNs per call. */
const DESCRIBE_TASKS_BATCH = 100;

/** Wait, in milliseconds, before the single retry of a failed running-task lookup. */
const RUNNING_TASK_RETRY_BACKOFF_MS = 250;

// @spec IAC-ENGINE-REGION-002
/**
 * Maps `ConfigService`'s stack-outputs shape onto the narrow config
 * {@link AwsCloudProvider} expects. Returns `null` before anything has been
 * deployed, mirroring `ConfigService.getStackOutputs()` returning `null`.
 * Exported so `AwsModule` can reuse it when constructing the shared
 * `AwsCloudProvider` provider via `useFactory`.
 *
 * Async because `getStackOutputs()` is an async read; every caller
 * (`createAwsCloudProvider`'s closure, `AwsCloudProvider`'s own methods that
 * invoke it) is already async or an async generator, so awaiting it needs no
 * NestJS async-factory-provider changes.
 *
 * `region` is `ConfigService.getRegion()`, the install's one region; the
 * stack outputs' `awsRegion` is never read.
 *
 * `credentials` comes from `resolveAwsClientCredentialsWithSignature(store)`
 * — omitting it left every ECS/EC2/CloudWatch Logs call falling back to the
 * SDK's default provider chain, which resolves nothing in a GUI-launched
 * Electron process (this app's credentials live encrypted in `store`, never
 * in env vars or `~/.aws`). `credentialsSignature` rides alongside it so
 * `AwsCloudProvider`'s lazily-cached clients can detect a credentials-only
 * rotation (same region, different key/profile) and rebuild instead of
 * staying pinned to the stale credentials indefinitely — see
 * `resolveAwsClientCredentialsWithSignature`'s doc comment for why
 * `credentials` alone can't be compared for this.
 */
export async function buildProviderConfig(
  config: ConfigService,
  store: ElectronStoreService,
): Promise<AwsCloudProviderConfig | null> {
  const outputs = await config.getStackOutputs();
  if (!outputs) return null;
  const { credentials, signature } = resolveAwsClientCredentialsWithSignature(store);
  return {
    region: config.getRegion(),
    credentials,
    credentialsSignature: signature,
    ecsClusterName: outputs.ecsClusterName,
    subnetIds: outputs.subnetIds.join(','),
    securityGroupId: outputs.securityGroupId,
    gameSecurityGroupIds: outputs.gameSecurityGroupIds,
    discordTableName: outputs.discordTableName,
    domainName: outputs.domainName,
  };
}

/**
 * Adapts the module-level Winston {@link logger} to the minimal
 * {@link AwsCloudProviderLogger} seam `AwsCloudProvider` accepts, so
 * ListTasks/DescribeTasks/DescribeNetworkInterfaces failures swallowed inside
 * `findRunningTask` / `getPublicIp` still land in the app's log files instead
 * of masquerading silently as "stopped" / "no IP". Exported so `AwsModule`'s
 * `useFactory` provider can wire the same adapter into the shared
 * `AwsCloudProvider` instance.
 */
export const awsCloudProviderLogger: AwsCloudProviderLogger = {
  error: (message: string, err: unknown) => logger.error(message, { error: errMessage(err) }),
  warn: (message: string, detail?: unknown) => logger.warn(message, detail as object | undefined),
};

/**
 * Builds the single shared {@link AwsCloudProvider} instance, wiring
 * {@link buildProviderConfig} and {@link awsCloudProviderLogger} to the given
 * `ConfigService`/`ElectronStoreService`. Extracted so `EcsService`'s
 * constructor default and `AwsModule`'s `useFactory` provider construct the
 * exact same thing rather than duplicating the `new AwsCloudProvider(...)`
 * call in two places.
 */
export function createAwsCloudProvider(config: ConfigService, store: ElectronStoreService): AwsCloudProvider {
  return new AwsCloudProvider(() => buildProviderConfig(config, store), awsCloudProviderLogger);
}

/**
 * Renders a caught error for a caller-visible {@link StartResult.message}.
 * `AwsCloudProvider`'s guard clauses throw a {@link WorkloadGuardError} with
 * the exact string the app should surface (e.g. "minecraft is already
 * running."), and `startWorkload` throws a {@link WorkloadLaunchError} with
 * the exact `Failed to start {game}: {reason}` string when ECS's `RunTask`
 * reports a failure reason — for both, we return `err.message` unprefixed to
 * preserve the original message contract `EcsService.start`/`stop` used to
 * return directly before delegating to `AwsCloudProvider`. Any other error
 * (AWS SDK exceptions, plain unnamed `Error`s, or non-`Error` throws) falls
 * through to `String(err)`, which renders as "<name>: <message>" for `Error`
 * instances (e.g. "AccessDeniedException: ...", or "Error: throttled" for a
 * generic `Error`).
 */
function describeError(err: unknown): string {
  if (err instanceof WorkloadGuardError || err instanceof WorkloadLaunchError) return err.message;
  return String(err);
}

/**
 * True if `err` is a {@link WorkloadGuardError} — the type
 * {@link AwsCloudProvider.startWorkload} / {@link AwsCloudProvider.stopWorkload}
 * throw for expected precondition refusals (a task is already running,
 * nothing is running to stop, the infra program hasn't been applied yet) rather than
 * a genuine AWS/SDK failure. `start()` / `stop()` check this so refusals log
 * at `warn` instead of `error` — they're normal operator situations, not
 * exceptions worth alerting on. Using `instanceof` instead of message-pattern
 * matching means a wording change to a guard message can't silently
 * misclassify a refusal as an unexpected exception (or vice versa).
 */
function isGuardRefusal(err: unknown): err is WorkloadGuardError {
  return err instanceof WorkloadGuardError;
}

/**
 * ECS facade for the management app. Wraps `RunTask` / `StopTask` /
 * `DescribeTasks` plus the FileBrowser-specific helpers used by
 * {@link FileManagerService}. There is intentionally no long-running ECS
 * Service here — the core cost-saving design is "run a one-off task only
 * when the user clicks Start, stop it when the watchdog or user decides".
 *
 * Invariant: no persistent ECS Service, ever. Every start/stop is an on-demand `RunTask`/
 * `StopTask` against the `{game}-server` task-definition family — a long-running Service
 * here destroys the cost model.
 *
 * `getStatus` / `start` / `stop` delegate to the {@link CloudProvider}
 * injected via the `CLOUD_PROVIDER` token (bound by `CloudProviderModule` to
 * {@link AwsCloudProvider} today) rather than issuing `RunTaskCommand` /
 * `StopTaskCommand` or assembling status themselves — this class is a thin
 * translation layer between the cloud-agnostic `CloudProvider` contract and
 * the app's `GameStatus` / `StartResult` response shapes. The remaining
 * methods (task-definition lookups, the FileBrowser task helpers) stay on
 * the raw ECS SDK client since they're outside `CloudProvider`'s scope.
 */
@Injectable()
export class EcsService {
  private readonly getCachedClient = createCachedAwsClient(
    (config: { region: string; credentials: AwsClientCredentials; credentialsSignature: string }) =>
      new ECSClient({ region: config.region, credentials: config.credentials }),
  );

  constructor(
    private readonly config: ConfigService,
    // Retained (unused) purely for constructor-signature/DI compatibility —
    // ENI-to-public-IP resolution now happens inside `AwsCloudProvider`
    // itself, so `getStatus` no longer needs to call through to `Ec2Service`.
    _ec2: Ec2Service,
    @Inject(CLOUD_PROVIDER) private readonly provider: CloudProvider,
    private readonly store: ElectronStoreService,
  ) {}

  /**
   * Lazily constructs the ECS client, recreating it whenever the
   * freshly-resolved region or credentials signature differs from what the
   * cached client was built with — otherwise a region change or an AWS
   * credentials rotation (e.g. via the wizard's Settings step) would leave
   * every subsequent call signed with the stale region/credentials until the
   * app restarts.
   */
  private getClient(): ECSClient {
    const region = this.config.getRegion();
    const { credentials, signature } = resolveAwsClientCredentialsWithSignature(this.store);
    return this.getCachedClient({ region, credentials, credentialsSignature: signature });
  }

  /**
   * Delegates to `@hyveon/shared`'s {@link getTaskEniId} — kept as an `EcsService` method
   * because `FileManagerService` calls it through this service, not the shared package directly.
   */
  extractEniId(task: Task): string | null {
    return getTaskEniId(task);
  }

  /**
   * Locate the current non-stopped task for a game, keyed by the `{game}-server`
   * task-definition family the infra program provisions. `ListTasks` is filtered to
   * `desiredStatus: RUNNING` and STOPPED/DEPROVISIONING tasks are filtered
   * out of the describe result — leaving the single active task, if any.
   *
   * @remarks
   * Fail-closed counterpart of {@link findRunningTask}: an unconfirmable answer throws instead of reading as "no task".
   * A failed lookup is retried once after {@link RUNNING_TASK_RETRY_BACKOFF_MS} so one transient `ListTasks` or
   * `DescribeTasks` error does not stop a long-running caller such as a folder upload.
   *
   * @param cluster - ECS cluster name.
   * @param game - Game whose `{game}-server` family is searched.
   * @returns The active task, or `null` when none is running.
   * @throws A plain `Error` carrying only the failure message when ECS can't be queried, or when `DescribeTasks`
   * reports a failure or omits any task `ListTasks` returned (the server state can't be confirmed).
   */
  async findRunningTaskOrThrow(cluster: string, game: string): Promise<Task | null> {
    logger.debug('EcsService.findRunningTaskOrThrow: looking up running task', { cluster, game });
    try {
      return await this.lookupRunningTask(cluster, game);
    } catch (firstErr) {
      logger.warn('Running task lookup failed, retrying once', { error: errMessage(firstErr), game });
      await new Promise((resolve) => setTimeout(resolve, RUNNING_TASK_RETRY_BACKOFF_MS));
      try {
        return await this.lookupRunningTask(cluster, game);
      } catch (err) {
        const message = errMessage(err);
        logger.error('Failed to find running task', { error: message, game });
        throw new Error(message);
      }
    }
  }

  /** One `ListTasks` + `DescribeTasks` pass for {@link findRunningTaskOrThrow}; throws on any failure or incomplete describe. */
  private async lookupRunningTask(cluster: string, game: string): Promise<Task | null> {
    const listResp = await this.getClient().send(
      new ListTasksCommand({ cluster, family: `${game}-server`, desiredStatus: 'RUNNING' }),
    );
    if (!listResp.taskArns?.length) return null;

    const descResp = await this.getClient().send(
      new DescribeTasksCommand({ cluster, tasks: listResp.taskArns }),
    );
    const described = new Set((descResp.tasks ?? []).map((t) => t.taskArn));
    if (descResp.failures?.length || listResp.taskArns.some((arn) => !described.has(arn))) {
      const reasons = (descResp.failures ?? []).map((f) => f.reason).filter(Boolean).join(', ');
      throw new Error(`Couldn't describe every running task for '${game}'${reasons ? ` (${reasons})` : ''}.`);
    }
    return (
      descResp.tasks?.find(
        (t) => t.lastStatus !== 'STOPPED' && t.lastStatus !== 'DEPROVISIONING',
      ) ?? null
    );
  }

  /**
   * {@link findRunningTaskOrThrow}, but a failed lookup reads as `null` (no running task).
   *
   * @remarks
   * Only for callers where "unknown" may safely be treated as "none"; anything that must refuse on an unknown server
   * state uses the throwing variant.
   *
   * @param cluster - ECS cluster name.
   * @param game - Game whose `{game}-server` family is searched.
   * @returns The active task, or `null` when none is running or the lookup failed.
   */
  async findRunningTask(cluster: string, game: string): Promise<Task | null> {
    try {
      return await this.findRunningTaskOrThrow(cluster, game);
    } catch {
      return null;
    }
  }

  // @spec RT-TASK-STATUS-007
  /**
   * Assemble the full status (state + IP + hostname) for a single game.
   * Delegates to {@link AwsCloudProvider.getWorkloadStatus} and maps its
   * cloud-agnostic `WorkloadStatus` onto the app's `GameStatus` response
   * shape so controllers see no change.
   */
  async getStatus(game: string): Promise<GameStatus> {
    logger.debug('EcsService.getStatus: fetching workload status', { game });
    const status = await this.provider.getWorkloadStatus(game);
    return {
      game,
      state: status.state,
      publicIp: status.publicIp,
      hostname: status.hostname,
      taskArn: status.workloadId,
      message: status.message,
    };
  }

  // @spec RT-TASK-LAUNCH-012, RT-TASK-LAUNCH-013, RT-TASK-LAUNCH-014
  /**
   * Launch a one-off Fargate task from the game's `{game}-server` task
   * definition. Delegates to {@link AwsCloudProvider.startWorkload}, which
   * refuses to start a second task when one is already running and throws
   * the same message strings this method used to return directly. The DNS
   * record is created asynchronously by the update-dns Lambda when the task
   * reaches RUNNING.
   */
  async start(game: string): Promise<StartResult> {
    logger.info('Starting game server', { game });
    try {
      const handle = await this.provider.startWorkload(game, {});
      logger.info('Game server started', { game, taskArn: handle.workloadId });
      return {
        success: true,
        message: `${game} is starting. It may take 2–5 minutes.`,
        taskArn: handle.workloadId,
      };
    } catch (err) {
      if (isGuardRefusal(err)) {
        logger.warn('Refused to start game server', { game, message: describeError(err) });
      } else {
        logger.error('Exception starting game server', { error: errMessage(err), game });
      }
      return { success: false, message: describeError(err) };
    }
  }

  // @spec RT-TASK-LAUNCH-012, RT-TASK-LAUNCH-013, RT-TASK-LAUNCH-014
  /**
   * Stop the active task for `game`. Delegates to
   * {@link AwsCloudProvider.stopWorkload}, which throws the same message
   * strings this method used to return directly. The STOPPED state-change
   * event fires the update-dns Lambda which deletes the Route 53 record —
   * no DNS cleanup needed here.
   */
  async stop(game: string): Promise<StartResult> {
    logger.debug('EcsService.stop: stopping game server', { game });
    try {
      await this.provider.stopWorkload(game);
      return { success: true, message: `${game} is stopping.` };
    } catch (err) {
      if (isGuardRefusal(err)) {
        logger.warn('Refused to stop game server', { game, message: describeError(err) });
      } else {
        logger.error('Exception stopping game server', { error: errMessage(err), game });
      }
      return { success: false, message: describeError(err) };
    }
  }

  /**
   * Fetch the latest revision of `{game}-server` to read its CPU/memory (for
   * cost estimates) and execution role (reused when the FileBrowser task
   * definition is registered on the fly).
   */
  async getTaskDefinition(game: string): Promise<{ cpu: number; memory: number; executionRoleArn: string } | null> {
    logger.debug('EcsService.getTaskDefinition: describing task definition', { game });
    try {
      const resp = await this.getClient().send(
        new DescribeTaskDefinitionCommand({ taskDefinition: `${game}-server` }),
      );
      const td = resp.taskDefinition;
      if (!td) return null;
      return {
        cpu: td.cpu ? parseInt(td.cpu, 10) : FALLBACK_TASK_CPU,
        memory: td.memory ? parseInt(td.memory, 10) : FALLBACK_TASK_MEMORY,
        executionRoleArn: td.executionRoleArn ?? '',
      };
    } catch (err) {
      logger.error('Failed to describe task definition', { error: errMessage(err), game });
      return null;
    }
  }

  /**
   * Register a new task-definition revision on the fly. Used exclusively by
   * {@link FileManagerService.launchHelper} to build the FileBrowser task def per
   * game — game-server task definitions themselves are managed by the infra
   * program (`app/packages/infra/src/ecs.ts`).
   */
  async registerTaskDefinition(params: Parameters<ECSClient['send']>[0] extends import('@aws-sdk/client-ecs').RegisterTaskDefinitionCommand ? never : import('@aws-sdk/client-ecs').RegisterTaskDefinitionCommandInput): Promise<string | null> {
    logger.debug('EcsService.registerTaskDefinition: registering task definition', { family: params.family });
    const { RegisterTaskDefinitionCommand } = await import('@aws-sdk/client-ecs');
    try {
      const resp = await this.getClient().send(new RegisterTaskDefinitionCommand(params));
      const arn = resp.taskDefinition?.taskDefinitionArn ?? null;
      logger.info('Registered task definition', { family: params.family, arn });
      return arn;
    } catch (err) {
      logger.error('Failed to register task definition', { error: errMessage(err), family: params.family });
      return null;
    }
  }

  /**
   * Low-level `RunTask` passthrough for callers that need to set their own
   * `startedBy` tag or networking (notably the FileBrowser launcher).
   * {@link EcsService.start} is the preferred entry point for game servers.
   */
  async runTask(params: import('@aws-sdk/client-ecs').RunTaskCommandInput): Promise<{ taskArn: string } | null> {
    logger.debug('EcsService.runTask: running task', { taskDefinition: params.taskDefinition, startedBy: params.startedBy });
    try {
      const resp = await this.getClient().send(new RunTaskCommand(params));
      if (resp.tasks?.length) {
        const taskArn = resp.tasks[0]!.taskArn!;
        logger.info('Task started', { taskArn, startedBy: params.startedBy });
        return { taskArn };
      }
      const reason = resp.failures?.[0]?.reason ?? 'unknown';
      // Never log the full params — containerOverrides[].environment can carry operator-supplied secrets.
      logger.error('RunTask failed', {
        reason,
        failures: resp.failures,
        taskDefinition: params.taskDefinition,
        cluster: params.cluster,
        startedBy: params.startedBy,
        networkConfiguration: params.networkConfiguration,
        launchType: params.launchType,
      });
      return null;
    } catch (err) {
      const message = errMessage(err);
      logger.error('Exception running task', { error: message });
      return null;
    }
  }

  /**
   * Human-readable reason a task stopped, or `null` while it has not stopped (or cannot be described).
   *
   * @param cluster - ECS cluster name.
   * @param taskArn - The task to inspect; STOPPED tasks stay describable for about an hour.
   */
  async describeStoppedReason(cluster: string, taskArn: string): Promise<string | null> {
    logger.debug('EcsService.describeStoppedReason: describing task', { cluster, taskArn });
    try {
      const resp = await this.getClient().send(new DescribeTasksCommand({ cluster, tasks: [taskArn] }));
      const task = resp.tasks?.[0];
      if (!task || task.lastStatus !== 'STOPPED') return null;
      const containerReasons = (task.containers ?? []).map((c) => c.reason).filter((r): r is string => !!r);
      const parts = [task.stoppedReason, ...containerReasons].filter((r): r is string => !!r);
      return parts.length ? parts.join('; ') : 'stopped with no reason reported';
    } catch (err) {
      logger.warn('Failed to describe task for stop reason', { cluster, taskArn, error: errMessage(err) });
      return null;
    }
  }

  /**
   * Find active tasks tagged with a given `startedBy` value — the marker
   * the FileBrowser launcher uses (`filemgr-{game}`) to locate its own
   * tasks without relying on a bespoke task-definition family.
   */
  async listTasksByStartedBy(cluster: string, startedBy: string): Promise<Task[]> {
    logger.debug('EcsService.listTasksByStartedBy: listing tasks', { cluster, startedBy });
    try {
      const listResp = await this.getClient().send(
        new ListTasksCommand({ cluster, startedBy, desiredStatus: 'RUNNING' }),
      );
      if (!listResp.taskArns?.length) return [];
      const descResp = await this.getClient().send(
        new DescribeTasksCommand({ cluster, tasks: listResp.taskArns }),
      );
      return (
        descResp.tasks?.filter(
          (t) => t.lastStatus !== 'STOPPED' && t.lastStatus !== 'DEPROVISIONING',
        ) ?? []
      );
    } catch (err) {
      logger.error('Failed to list tasks by startedBy', { error: errMessage(err), startedBy });
      return [];
    }
  }

  /**
   * Applies `tags` to a running task, replacing the value of any key already present.
   *
   * @param cluster - Cluster the task runs in; only used for log context, the SDK call is keyed by ARN.
   * @param taskArn - ARN of the task to tag.
   * @param tags - Tags to set.
   * @throws Error carrying only the SDK message when `TagResource` fails.
   */
  async tagTask(cluster: string, taskArn: string, tags: { key: string; value: string }[]): Promise<void> {
    logger.debug('EcsService.tagTask: tagging task', { cluster, taskArn, keys: tags.map((t) => t.key) });
    try {
      await this.getClient().send(new TagResourceCommand({ resourceArn: taskArn, tags }));
    } catch (err) {
      const message = errMessage(err);
      logger.error('EcsService.tagTask: failed to tag task', { cluster, taskArn, error: message });
      throw new Error(message);
    }
  }

  /**
   * Raw `StopTask` wrapper for callers that already hold an ARN (FileBrowser
   * and similar) and don't want the family-based lookup {@link EcsService.stop}
   * performs.
   */
  async stopTask(cluster: string, taskArn: string, reason: string): Promise<void> {
    logger.debug('EcsService.stopTask: stopping task', { cluster, taskArn });
    try {
      await this.getClient().send(new StopTaskCommand({ cluster, task: taskArn, reason }));
    } catch (err) {
      const message = errMessage(err);
      logger.error('EcsService.stopTask: failed to stop task', { cluster, taskArn, error: message });
      const wrapped = new Error(message);
      if (err instanceof Error) {
        wrapped.name = err.name;
      }
      throw wrapped;
    }
  }

  /**
   * Lists active tasks in `cluster` whose `startedBy` begins with `prefix`. `ListTasks` only filters `startedBy` by
   * exact match, so this pages through every running task and filters locally.
   *
   * @throws Error when ListTasks/DescribeTasks fails — callers must not mistake a failed lookup for "no tasks".
   */
  async listTasksByStartedByPrefix(cluster: string, prefix: string): Promise<Task[]> {
    logger.debug('EcsService.listTasksByStartedByPrefix: listing tasks', { cluster, prefix });
    try {
      const arns: string[] = [];
      let nextToken: string | undefined;
      do {
        const resp = await this.getClient().send(new ListTasksCommand({ cluster, desiredStatus: 'RUNNING', nextToken }));
        arns.push(...(resp.taskArns ?? []));
        nextToken = resp.nextToken;
      } while (nextToken);

      const tasks: Task[] = [];
      for (let i = 0; i < arns.length; i += DESCRIBE_TASKS_BATCH) {
        const desc = await this.getClient().send(
          new DescribeTasksCommand({ cluster, tasks: arns.slice(i, i + DESCRIBE_TASKS_BATCH), include: ['TAGS'] }),
        );
        tasks.push(...(desc.tasks ?? []));
      }
      return tasks.filter(
        (t) => t.startedBy?.startsWith(prefix) && t.lastStatus !== 'STOPPED' && t.lastStatus !== 'DEPROVISIONING',
      );
    } catch (err) {
      logger.error('Failed to list tasks by startedBy prefix', { prefix, error: errMessage(err) });
      throw new Error(`Could not list tasks for prefix '${prefix}': ${errMessage(err)}`);
    }
  }

  /** Deregisters a task definition revision (the throwaway FileBrowser ones). Best-effort: returns `false` on failure. */
  async deregisterTaskDefinition(taskDefinitionArn: string): Promise<boolean> {
    logger.debug('EcsService.deregisterTaskDefinition: deregistering', { taskDefinitionArn });
    try {
      await this.getClient().send(new DeregisterTaskDefinitionCommand({ taskDefinition: taskDefinitionArn }));
      return true;
    } catch (err) {
      logger.warn('EcsService.deregisterTaskDefinition: failed', { taskDefinitionArn, error: errMessage(err) });
      return false;
    }
  }
}
