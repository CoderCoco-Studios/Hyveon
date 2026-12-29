/**
 * FollowupLambda — async-invoked by InteractionsLambda to do the slow ECS work
 * (RunTask/StopTask/Describe) and PATCH the original Discord interaction with
 * the result.
 *
 * Discord allows up to 15 minutes to PATCH the original message at
 * `PATCH /webhooks/{application_id}/{interaction_token}/messages/@original`.
 * That endpoint authenticates via the interaction token in the URL — no bot
 * token required, so this Lambda doesn't need Secrets Manager access.
 *
 * For `kind:'start'` the handler also writes a row to the pending-interactions
 * table keyed by the task ARN. The update-dns Lambda picks that up when the
 * task reaches RUNNING and PATCHes the same interaction with the public IP.
 */
import {
  ECSClient,
  ListTasksCommand,
  DescribeTasksCommand,
  RunTaskCommand,
  StopTaskCommand,
  type Task,
} from '@aws-sdk/client-ecs';
import { EC2Client, DescribeNetworkInterfacesCommand } from '@aws-sdk/client-ec2';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { leaseBusyMessage, startWithLease } from '@hyveon/shared/aws/startLease';
// @spec DISCORD-SVC-002
// `canRun` is the single shared copy; never inline or fork it.
import {
  canRun,
  errMessage,
  formatGameStatus,
  gameNamesFromEnv,
  getDocClient,
  getEffectiveDiscordConfig,
  getTaskEniId,
  parseGameMapEnv,
  patchInteractionOriginal,
  putPending,
  renderConnectMessage,
  requireEnv,
  resolveEniPublicIp,
} from '@hyveon/shared';
import type { ConnectPort, DiscordAction, DiscordConfig, GameStatus } from '@hyveon/shared';

interface FollowupEvent {
  kind: 'start' | 'stop' | 'status' | 'list';
  applicationId: string;
  interactionToken: string;
  userId: string;
  guildId: string;
  roleIds: string[];
  game?: string;
}

let ecsClient: ECSClient | null = null;
let ec2Client: EC2Client | null = null;

// @spec DISCORD-SVC-003
function region(): string {
  return (
    // AWS_REGION_ (trailing underscore) — AWS_REGION is reserved by the Lambda runtime and cannot be set as a function env var.
    process.env['AWS_REGION_'] ??
    process.env['AWS_REGION'] ??
    process.env['AWS_DEFAULT_REGION'] ??
    'us-east-1'
  );
}

function getEcs(): ECSClient {
  if (!ecsClient) ecsClient = new ECSClient({ region: region() });
  return ecsClient;
}

function getEc2(): EC2Client {
  if (!ec2Client) ec2Client = new EC2Client({ region: region() });
  return ec2Client;
}

/** Per-game connect message templates, keyed by game name — sourced from `DeploymentConfig.gameServers` and wired into this env var by the infra program (`app/packages/infra/src/lambdas.ts`). Parsed defensively — see {@link parseGameMapEnv}. */
const CONNECT_MESSAGES: Record<string, string> = parseGameMapEnv('CONNECT_MESSAGES');

/** First container port per game, used to resolve the `{port}` placeholder. Parsed defensively — see {@link parseGameMapEnv}. */
const GAME_PORTS: Record<string, ConnectPort> = parseGameMapEnv('GAME_PORTS');

/** Each game's own security group id. A game without an entry must not start: its task would run with every port closed. */
const GAME_SECURITY_GROUP_IDS: Record<string, string> = parseGameMapEnv('GAME_SECURITY_GROUP_IDS');

/**
 * Builds the fixed user-facing reply for a failed ECS call and logs the normalised error server-side.
 *
 * @remarks
 * Raw SDK text can carry ARNs and account details, so it never reaches a Discord channel; the log carries
 * identifiers and the normalised message only, never the interaction token.
 *
 * @param verb - The attempted action, used in both the reply and the log line.
 * @param game - The game the action targeted.
 * @param detail - The caught error or the ECS failure reason.
 * @returns The generic reply text.
 */
function failureReply(verb: 'start' | 'stop', game: string, detail: unknown): string {
  console.error(`ECS ${verb} failed`, { game, error: errMessage(detail) });
  return `❌ Could not ${verb} ${game}. Check server logs.`;
}

async function findRunningTask(cluster: string, game: string): Promise<Task | null> {
  const list = await getEcs().send(
    new ListTasksCommand({ cluster, family: `${game}-server`, desiredStatus: 'RUNNING' }),
  );
  if (!list.taskArns?.length) return null;
  const desc = await getEcs().send(new DescribeTasksCommand({ cluster, tasks: list.taskArns }));
  return desc.tasks?.find((t) => t.lastStatus !== 'STOPPED' && t.lastStatus !== 'DEPROVISIONING') ?? null;
}

// @spec DISCORD-RUN-008
async function getStatus(game: string): Promise<GameStatus> {
  const cluster = requireEnv('ECS_CLUSTER');
  const domain = process.env['DOMAIN_NAME'] ?? '';
  try {
    const task = await findRunningTask(cluster, game);
    if (task) {
      if (task.lastStatus === 'RUNNING') {
        const eniId = getTaskEniId(task);
        const publicIp = eniId
          ? await resolveEniPublicIp(
              (id) => getEc2().send(new DescribeNetworkInterfacesCommand({ NetworkInterfaceIds: [id] })),
              eniId,
            )
          : null;
        return {
          game,
          state: 'running',
          publicIp: publicIp ?? undefined,
          hostname: domain ? `${game}.${domain}` : undefined,
          taskArn: task.taskArn,
        };
      }
      return { game, state: 'starting', taskArn: task.taskArn };
    }
    return { game, state: 'stopped' };
  } catch (err) {
    console.error('ECS status lookup failed', { game, error: errMessage(err) });
    return { game, state: 'error', message: 'status lookup failed' };
  }
}

// @spec RT-TASK-LAUNCH-004, RT-TASK-LAUNCH-010, RT-TASK-LAUNCH-015, RT-TASK-LAUNCH-016
// @spec DISCORD-RUN-002, DISCORD-RUN-003, DISCORD-RUN-004, DISCORD-RUN-005, DISCORD-RUN-012, DISCORD-RUN-017
// @spec DISCORD-RUN-018
async function runStart(game: string): Promise<{ message: string; taskArn?: string }> {
  const cluster = requireEnv('ECS_CLUSTER');
  const subnets = requireEnv('SUBNET_IDS').split(',').map((s) => s.trim()).filter(Boolean);
  const sharedGroup = requireEnv('SECURITY_GROUP_ID');
  const gameGroup = Object.hasOwn(GAME_SECURITY_GROUP_IDS, game) ? GAME_SECURITY_GROUP_IDS[game] : undefined;
  if (!gameGroup) {
    console.error('ECS start refused', { game, error: 'no entry in GAME_SECURITY_GROUP_IDS' });
    return { message: `❌ ${game} can't start until an Apply is run in the Hyveon app.` };
  }
  const securityGroups = [sharedGroup, gameGroup];

  const doc = getDocClient();
  type Launch = { message: string; taskArn?: string };
  try {
    const outcome = await startWithLease<Launch>({
      put: (input) => doc.send(new PutCommand(input)),
      tableName: requireEnv('TABLE_NAME'),
      game,
      findRunning: async () => (await findRunningTask(cluster, game)) !== null,
      launch: async (clientToken) => {
        const resp = await getEcs().send(
          new RunTaskCommand({
            cluster,
            taskDefinition: `${game}-server`,
            count: 1,
            launchType: 'FARGATE',
            clientToken,
            networkConfiguration: {
              awsvpcConfiguration: { subnets, securityGroups, assignPublicIp: 'ENABLED' },
            },
            propagateTags: 'TASK_DEFINITION',
          }),
        );
        const taskArn = resp.tasks?.[0]?.taskArn;
        if (!taskArn) {
          const reason = resp.failures?.[0]?.reason ?? 'unknown';
          return { launched: false, value: { message: failureReply('start', game, `RunTask returned no task: ${reason}`) } };
        }
        return { launched: true, value: { message: `✅ ${game} is starting. It may take 2–5 minutes.`, taskArn } };
      },
    });
    if (outcome.status === 'in-progress') return { message: `❌ ${leaseBusyMessage(game, outcome.holder)}` };
    if (outcome.status === 'already-running') return { message: `❌ ${game} is already running.` };
    return outcome.value;
  } catch (err) {
    return { message: failureReply('start', game, err) };
  }
}

// @spec DISCORD-RUN-006, DISCORD-RUN-012
async function runStop(game: string): Promise<string> {
  const cluster = requireEnv('ECS_CLUSTER');
  const task = await findRunningTask(cluster, game);
  if (!task?.taskArn) return `❌ ${game} is not currently running.`;
  try {
    await getEcs().send(
      new StopTaskCommand({ cluster, task: task.taskArn, reason: 'Stopped via Discord' }),
    );
    return `✅ ${game} is stopping.`;
  } catch (err) {
    return failureReply('stop', game, err);
  }
}

// @spec DISCORD-RUN-007
async function handleList(event: FollowupEvent, cfg: DiscordConfig): Promise<string> {
  const games = gameNamesFromEnv();
  if (!games.length) return 'No games configured.';
  const visible = games.filter((g) =>
    canRun(cfg, {
      guildId: event.guildId,
      userId: event.userId,
      roleIds: event.roleIds,
      game: g,
      action: 'status',
    }),
  );
  if (!visible.length) return "You don't have permission to view any server statuses.";
  const statuses = await Promise.all(visible.map((g) => getStatus(g)));
  return statuses.map((s) => formatGameStatus(s, CONNECT_MESSAGES[s.game], GAME_PORTS[s.game])).join('\n');
}

async function handleStatus(event: FollowupEvent): Promise<string> {
  if (!event.game) return 'Game is required.';
  const status = await getStatus(event.game);
  return formatGameStatus(status, CONNECT_MESSAGES[event.game], GAME_PORTS[event.game]);
}

// @spec DISCORD-PEND-001, DISCORD-MSG-003
async function handleStart(event: FollowupEvent): Promise<string> {
  if (!event.game) return 'Game is required.';
  const { message, taskArn } = await runStart(event.game);
  if (taskArn) {
    const tableName = requireEnv('TABLE_NAME');
    await putPending(tableName, {
      taskArn,
      applicationId: event.applicationId,
      interactionToken: event.interactionToken,
      userId: event.userId,
      guildId: event.guildId,
      game: event.game,
      action: 'start',
    });
    const connectMsg = CONNECT_MESSAGES[event.game];
    if (connectMsg) {
      const port = GAME_PORTS[event.game];
      const domain = process.env['DOMAIN_NAME'] ?? '';
      const host = domain ? `${event.game}.${domain}` : '';
      // {ip} is deliberately blank here — the task hasn't reached RUNNING yet, so no public IP exists.
      const rendered = renderConnectMessage(connectMsg, { host, ip: '', port, game: event.game });
      return `${message}\n${rendered}`;
    }
  }
  return message;
}

async function handleStop(event: FollowupEvent): Promise<string> {
  if (!event.game) return 'Game is required.';
  return runStop(event.game);
}

/** Defensive re-check — InteractionsLambda already verified, but config could have changed in the milliseconds since. */
function recheck(event: FollowupEvent, cfg: DiscordConfig, action: DiscordAction, game: string): boolean {
  return canRun(cfg, {
    guildId: event.guildId,
    userId: event.userId,
    roleIds: event.roleIds,
    game,
    action,
  });
}

// @spec DISCORD-RUN-001, DISCORD-RUN-009, DISCORD-RUN-010, DISCORD-RUN-011, DISCORD-RUN-013, DISCORD-MSG-006
/**
 * Async-invoked by the interactions Lambda after it has already deferred the reply
 * (Discord's 3-second budget doesn't leave room for ECS calls). Does the slow work —
 * `RunTask` / `StopTask` / `DescribeTasks` — then PATCHes the original interaction
 * message via the webhook endpoint. For `start`, also writes a `PENDING#{taskArn}`
 * row to DynamoDB so `@hyveon/lambda-update-dns` can PATCH the same interaction once
 * the task reaches RUNNING and an IP/hostname is resolved.
 */
export const handler = async (event: FollowupEvent): Promise<void> => {
  let content: string;
  try {
    const tableName = requireEnv('TABLE_NAME');
    const cfg = await getEffectiveDiscordConfig(tableName);
    if (event.kind === 'list') {
      content = await handleList(event, cfg);
    } else if (event.kind === 'status') {
      if (event.game && !recheck(event, cfg, 'status', event.game)) {
        content = `You don't have permission to status **${event.game}**.`;
      } else {
        content = await handleStatus(event);
      }
    } else if (event.kind === 'start') {
      if (event.game && !recheck(event, cfg, 'start', event.game)) {
        content = `You don't have permission to start **${event.game}**.`;
      } else {
        content = await handleStart(event);
      }
    } else if (event.kind === 'stop') {
      if (event.game && !recheck(event, cfg, 'stop', event.game)) {
        content = `You don't have permission to stop **${event.game}**.`;
      } else {
        content = await handleStop(event);
      }
    } else {
      content = `Unknown action: ${String((event as { kind: string }).kind)}`;
    }
  } catch (err) {
    // Log identifiers only — `event` carries the 15-minute interaction token.
    console.error('Followup handler failed', {
      error: err instanceof Error ? err.message : String(err),
      kind: event.kind,
      game: event.game,
      guildId: event.guildId,
    });
    content = '❌ Command failed. Check server logs.';
  }

  await patchInteractionOriginal(event.applicationId, event.interactionToken, content);
};
