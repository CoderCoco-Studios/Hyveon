import type { GameServerConfig } from './gameServerConfig.js';

/**
 * Shared types for drift detection — comparing the declared game server
 * configuration (`deployment-config.json`, via `DeploymentConfigService.getGameServers()`)
 * against the live deployed state (read off the deployed Pulumi stack, via
 * `ConfigService.getStackOutputs()`). See issue #94.
 */

/**
 * Category of mismatch between a game's declared and deployed state.
 *
 * - `pending_create` — declared but not yet applied/deployed.
 * - `pending_delete` — deployed but no longer present in the declared config.
 * - `config_drift`   — present in both, but one or more fields (ports,
 *   image, CPU, memory, volume mounts, environment, etc.) differ between the declared
 *   and deployed configuration.
 */
export type DriftKind = 'pending_create' | 'pending_delete' | 'config_drift';

// @spec CONFIG-DRIFT-008
/**
 * Name of a game config field that can differ between the declared and the applied configuration. Derived from
 * {@link GameServerConfig} so a new config field cannot be left out of drift; `webPort` is reported under `ports`.
 */
export type DriftChangedField = Exclude<keyof GameServerConfig, 'webPort'>;

/** One environment variable that differs between the applied and the declared configuration. */
export interface DriftEnvironmentChange {
  /** Environment variable name. */
  name: string;
  /** Value at the last apply. Absent when the variable was added since. */
  applied?: string;
  /** Value in the current configuration. Absent when the variable was removed. */
  declared?: string;
}

/**
 * A single per-game drift finding, produced by comparing a game's declared
 * configuration against its live deployed configuration.
 */
export interface DriftEntry {
  /** Game key (matches the `game_servers` map key / deployed game name). */
  game: string;
  /** Category of drift detected for this game. */
  kind: DriftKind;
  /**
   * Names of the fields that differ between declared and deployed
   * configuration. Only present when `kind` is `'config_drift'`.
   */
  changedFields?: DriftChangedField[];
  /**
   * Old and new value of each changed environment variable. Only present when `changedFields` lists `'environment'`.
   * Values can be sensitive, so this is for the renderer only and must not be logged.
   */
  environmentChanges?: DriftEnvironmentChange[];
}

/**
 * Aggregate drift report returned by `GET /api/drift`. Lists every game
 * that is out of sync between its declared and deployed configuration;
 * games that are in sync (declared and deployed, with matching config) are
 * omitted entirely.
 */
export interface DriftReport {
  /** Per-game drift findings. Empty when declared and deployed state match. */
  entries: DriftEntry[];
}
