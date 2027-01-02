import { Injectable } from '@nestjs/common';
import type {
  DriftChangedField,
  DriftEntry,
  DriftEnvironmentChange,
  DriftReport,
  GameServer,
  StackOutputs,
} from '@hyveon/shared';
import { logger } from '../logger.js';
import { ConfigService } from './ConfigService.js';
import { DeploymentConfigService } from './DeploymentConfigService.js';
import { errMessage, normalizeGameServer } from '@hyveon/shared';

/** A game's configuration without its map key, as both the declared and the applied side hold it. */
type ComparableGame = Omit<GameServer, 'name'>;

/** Fills in the documented `'raw'` default for an omitted `auth.type`, leaving a health check without `auth` as is. */
function withDefaultAuthType(healthCheck: GameServer['healthCheck']): GameServer['healthCheck'] {
  if (!healthCheck?.auth) return healthCheck;
  return {
    ...healthCheck,
    auth: { ...healthCheck.auth, type: healthCheck.auth.type ?? 'raw' },
  };
}

// @spec CONFIG-DRIFT-005, CONFIG-DRIFT-006, CONFIG-DRIFT-008
/**
 * Accessor for every field compared for a `'config_drift'` finding. Keyed by {@link DriftChangedField} so a config
 * field without a comparison fails to compile. Key order is the order `changedFields` is reported in, and an omitted
 * optional field, nested ones included, reads as its default.
 */
const COMPARED_FIELDS: Record<DriftChangedField, (game: ComparableGame) => unknown> = {
  image: (game) => game.image,
  cpu: (game) => game.cpu,
  memory: (game) => game.memory,
  // `webPort` is folded into the `ports` finding (no separate DriftChangedField) as a marker entry.
  ports: (game) => [
    ...game.ports.map((port) => ({ ...port, visibility: port.visibility ?? 'public' })),
    ...(game.webPort === undefined ? [] : [{ webPort: game.webPort }]),
  ],
  volumes: (game) => game.volumes,
  environment: (game) => game.environment ?? [],
  command: (game) => game.command ?? [],
  https: (game) => game.https ?? false,
  healthCheck: (game) => withDefaultAuthType(game.healthCheck) ?? null,
  pinnedHostname: (game) => game.pinnedHostname ?? null,
  connect_message: (game) => game.connect_message ?? null,
  file_seeds: (game) => (game.file_seeds ?? []).map((seed) => ({ ...seed, mode: seed.mode ?? '0644' })),
};

/** Array fields whose entry order has no meaning, so reordering them is not a change. */
const UNORDERED_FIELDS: ReadonlySet<DriftChangedField> = new Set(['ports', 'volumes', 'environment']);

/**
 * Deterministically stringifies a value for comparison: object keys are sorted, and null or undefined members are
 * skipped because the applied snapshot loses them on its way through Pulumi state. Arrays keep their element order.
 */
function canonicalStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalStringify(entry)).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, member]) => member !== null && member !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, member]) => `${JSON.stringify(key)}:${canonicalStringify(member)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Canonical form of one field's value, order-insensitive for {@link UNORDERED_FIELDS}. */
function comparisonKey(field: DriftChangedField, value: unknown): string {
  if (UNORDERED_FIELDS.has(field) && Array.isArray(value)) {
    return JSON.stringify(value.map((entry) => canonicalStringify(entry)).sort());
  }
  return canonicalStringify(value);
}

/**
 * Compares a declared game's config against its applied (last successfully applied) config and returns the fields that
 * differ, in {@link COMPARED_FIELDS} order. Empty when the two configs match.
 */
function changedFields(declared: ComparableGame, applied: ComparableGame): DriftChangedField[] {
  // Deprecated legacy shape: a snapshot applied before `webPort` existed still has `ports[0]` as the upstream.
  const declaredNormalised = normalizeGameServer(declared);
  const appliedNormalised = normalizeGameServer(applied);
  return (Object.keys(COMPARED_FIELDS) as DriftChangedField[]).filter((field) => {
    const get = COMPARED_FIELDS[field];
    return comparisonKey(field, get(declaredNormalised)) !== comparisonKey(field, get(appliedNormalised));
  });
}

// @spec CONFIG-DRIFT-010
/**
 * Lists the environment variables that were added, edited or removed since the last apply, with their values.
 * Declared variables come first in declared order, then removed ones in applied order.
 */
function environmentChanges(declared: ComparableGame, applied: ComparableGame): DriftEnvironmentChange[] {
  const declaredValues = new Map((declared.environment ?? []).map(({ name, value }) => [name, value]));
  const appliedValues = new Map((applied.environment ?? []).map(({ name, value }) => [name, value]));
  const names = new Set([...declaredValues.keys(), ...appliedValues.keys()]);

  return [...names]
    .filter((name) => declaredValues.get(name) !== appliedValues.get(name))
    .map((name) => ({
      name,
      applied: appliedValues.get(name),
      declared: declaredValues.get(name),
    }));
}

// @spec CONFIG-DRIFT-003, CONFIG-DRIFT-004, CONFIG-DRIFT-005, CONFIG-DRIFT-006
/**
 * Pure computation of a {@link DriftReport} from a declared game list
 * (`DeploymentConfigService.getGameServers()`), the applied game config snapshot
 * (`ConfigService.getStackOutputs()?.appliedGameServers`), and the
 * authoritative set of deployed game names (`deployedNames`, mirroring the
 * `deployed` parameter of `mergeGameLists()` in `./mergeGameLists.ts`). No
 * I/O — safe to unit test directly.
 *
 * Per-game classification (see `@hyveon/shared/drift.ts` for the full
 * contract):
 *  - Declared but absent from `deployedNames` → `'pending_create'`.
 *  - Present in `deployedNames` but absent from `declared` → `'pending_delete'`.
 *  - Present in both `declared` and `applied`, with any config field
 *    differing → `'config_drift'`, with `changedFields` listing exactly which
 *    fields differ and `environmentChanges` the old and new variable values.
 *  - Present in both with every field matching → no entry (in
 *    sync games are omitted from the report entirely).
 *
 * `applied` is `null` when the deployed stack has no `appliedGameServers`
 * output yet (state predates the output, or nothing has been applied since
 * it was added). In that case `deployedNames` is expected to fall back
 * to `stackOutputs.gameNames` (the caller's responsibility — see
 * {@link DriftService.getDrift}), so games already known to be deployed via
 * `game_names` are still correctly excluded from `'pending_create'` and
 * still produce `'pending_delete'` entries when no longer declared, even
 * though there's no applied config to diff for `'config_drift'`.
 *
 * Ordering is deterministic: entries appear in `declared` config order
 * first, followed by any deployed-only entries (`'pending_delete'`) in the
 * order they appear in `deployedNames`.
 */
export function computeDrift(
  declared: GameServer[],
  applied: Record<string, Omit<GameServer, 'name'>> | null,
  deployedNames: string[],
): DriftReport {
  const appliedMap = applied ?? {};
  const deployedSet = new Set(deployedNames);
  const declaredNames = new Set(declared.map((g) => g.name));
  const entries: DriftEntry[] = [];

  for (const game of declared) {
    if (!deployedSet.has(game.name)) {
      entries.push({ game: game.name, kind: 'pending_create' });
      continue;
    }

    const appliedEntry = appliedMap[game.name];
    if (!appliedEntry) {
      continue;
    }

    const diffs = changedFields(game, appliedEntry);
    if (diffs.length > 0) {
      entries.push({
        game: game.name,
        kind: 'config_drift',
        changedFields: diffs,
        ...(diffs.includes('environment') ? { environmentChanges: environmentChanges(game, appliedEntry) } : {}),
      });
    }
  }

  for (const name of deployedNames) {
    if (!declaredNames.has(name)) {
      entries.push({ game: name, kind: 'pending_delete' });
    }
  }

  return { entries };
}

// @spec CONFIG-DRIFT-002
/**
 * Derives {@link computeDrift}'s `applied`/`deployedNames` inputs from a
 * {@link StackOutputs} value and delegates. Pure — no I/O. Shared by every
 * caller that already has `declared` and `outputs` in hand (avoiding a
 * redundant {@link DriftService.getDrift} call, which re-fetches both) —
 * see {@link DriftService.getDrift} for the same derivation performed after
 * its own I/O.
 */
export function computeDriftFromOutputs(declared: GameServer[], outputs: StackOutputs | null): DriftReport {
  const applied = outputs?.appliedGameServers ?? null;
  const deployedNames = outputs?.appliedGameServers ? Object.keys(outputs.appliedGameServers) : (outputs?.gameNames ?? []);
  return computeDrift(declared, applied, deployedNames);
}

/**
 * Computes drift between the declared game server configuration
 * (`deployment-config.json`, via {@link DeploymentConfigService.getGameServers}) and the
 * applied configuration last written to the deployed Pulumi stack (via
 * {@link ConfigService.getStackOutputs}'s `appliedGameServers` and
 * `gameNames` outputs).
 *
 * All comparison logic lives in the pure, exported {@link computeDrift}
 * function — this service is a thin I/O wrapper that fetches the inputs and
 * delegates.
 */
@Injectable()
export class DriftService {
  constructor(
    private readonly deploymentConfig: DeploymentConfigService,
    private readonly config: ConfigService,
  ) {}

  // @spec CONFIG-DRIFT-001, CONFIG-DRIFT-007, CONFIG-DRIFT-009
  /**
   * Returns the current {@link DriftReport} — see {@link computeDrift} for
   * the classification rules. Invalidates only the `DeploymentConfigService` cache
   * (cheap — an in-memory S3 object cache with its own short TTL), NOT
   * {@link ConfigService}'s stack-outputs cache: this method backs
   * `PendingChangesBanner`'s 30-second `GET /api/drift` poll
   * (`POLL_INTERVAL_MS`), and `ConfigService.getStackOutputs()` is a
   * genuinely expensive round-trip (Pulumi engine resolution, passphrase, S3
   * backend) — eagerly invalidating that cache on every poll tick would turn
   * an idle dashboard into a steady stream of engine-resolution + S3 calls,
   * and risks the DIY backend's write lock if the "no-create" guarantee on a
   * passphrase-but-no-real-stack edge case ever misfires (see
   * `PulumiService.getStackOutputs`'s doc comment). The stack-outputs cache
   * is invalidated on write instead, not on every read here.
   *
   * Reads the declared games through the rejecting {@link DeploymentConfigService.getGameServersStrict}, so an
   * unreadable config fails the call instead of reading as "no games declared" and reporting every deployed game
   * as `pending_delete`.
   */
  async getDrift(): Promise<DriftReport> {
    logger.debug('DriftService.getDrift: computing deployment drift');
    try {
      this.deploymentConfig.invalidateCache();
      const declared = await this.deploymentConfig.getGameServersStrict();
      const stackOutputs = await this.config.getStackOutputs();
      return computeDriftFromOutputs(declared, stackOutputs);
    } catch (err) {
      const message = errMessage(err);
      logger.warn('DriftService.getDrift: failed to compute drift', { error: message });
      throw new Error(message);
    }
  }
}
