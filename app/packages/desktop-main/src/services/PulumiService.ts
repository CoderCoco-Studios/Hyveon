import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type {
  DestroyResult,
  EngineEvent,
  OutputMap,
  PreviewResult,
  PulumiFn,
  Stack,
  UpdateKind,
  UpResult,
} from '@pulumi/pulumi/automation/index.js';
// @spec IAC-PROGRAM-WS-002
import { createInfraProgram } from '@hyveon/infra';
import {
  CONFIGURATION_OBJECT_KEY,
  diffDeploymentConfig,
  errMessage,
  isApprovalExpired,
  normalizeDeploymentConfigGames,
} from '@hyveon/shared';
import type {
  ChangeSummary,
  DeploymentConfig,
  DeploymentConfigDiff,
  GameServerConfig,
  OpType,
  RemoteFileStore,
  RunKind,
  RunLock,
  RunRecord,
  RunStatus,
  StackOutputs,
} from '@hyveon/shared';
import { logger } from '../logger.js';
import { REMOTE_FILE_STORE } from '../modules/cloud-provider.tokens.js';
import { ElectronStoreService } from './ElectronStoreService.js';
import {
  readIsPackaged as sharedReadIsPackaged,
  readResourcesPath as sharedReadResourcesPath,
  resolveUserDataPath as sharedResolveUserDataPath,
} from './electronRuntime.js';
import {
  PulumiEngineService,
  PulumiEngineNetworkError,
  PulumiEngineIntegrityError,
  PulumiEngineCacheWriteError,
} from './PulumiEngineService.js';
import type { PulumiPhaseCallback, PulumiProvisioningPhase } from './PulumiEngineService.js';
import { PULUMI_PROJECT_NAME, PULUMI_STACK_NAME, PulumiWorkspaceService } from './PulumiWorkspaceService.js';
import { PulumiCredentialsNotConfiguredError } from './PulumiCredentialResolver.js';
import { AwsPastedCredentialDecryptError } from './awsCredentialSource.js';
import {
  PulumiOperationAbortedError,
  PulumiOperationEscalatedError,
  PulumiOperationNotStartedError,
  runWithEscalatingCancellation,
} from './PulumiCancellation.js';
import { runTreatingLeakedPromiseAsSuccess } from './PulumiLeakedPromise.js';
import { classifyStackLockConflict, isStackLockConflict, PulumiUnrecognizedLockError } from './PulumiLockRecovery.js';
import { LockClearConfirmationGate, type LockClearAssertResult } from './LockClearConfirmationGate.js';
import type { PersistRunRecordParams, PreflightMarkerParams } from './RunRecordService.js';

/**
 * Absolute path to the directory containing this module at runtime. NOT
 * `dist/services/` — `PulumiService` never runs as its own unbundled `tsc`
 * output. Every entry point that constructs it (`desktop:dev`,
 * `desktop:run`, `app:start`) launches Electron against the electron-vite
 * bundle, which collapses the whole main process into a single file at
 * `out/main/index.js`. So at runtime this resolves to `<repo>/out/main`,
 * two levels below (inside) the repo root — see {@link _APP_ROOT}.
 */
const _dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Absolute path to the repo root. Derived by walking up 2 levels from
 * `out/main` (see {@link _dirname}) — used only by {@link getLambdaBundlesDir}'s
 * dev/test fallback tier. Do not assume this equals `app/`: the repo root is
 * one level above `app/`, so callers that need `app/packages/...` must add
 * those segments explicitly (as `getLambdaBundlesDir` does).
 */
const _APP_ROOT = join(_dirname, '..', '..');

/**
 * Fixed placeholder substituted for every redacted game-server environment
 * value in Pulumi run-log output — see
 * {@link PulumiService.redactEnvironmentValues}.
 */
const ENV_REDACTION_PLACEHOLDER = '***REDACTED***';

/**
 * Minimum length an environment variable value must have to be redacted
 * from Pulumi run-log output. Values shorter than this (e.g. `"1"`,
 * `"on"`) recur constantly in unrelated engine output — redacting them
 * would mangle far more of the log than it protects.
 */
const MIN_REDACTABLE_ENV_VALUE_LENGTH = 4;

/**
 * Tolerance applied when {@link PulumiService.resolveChangeSummaryFallback}
 * compares a `stack.history()` entry's `startTime` against the operation's
 * own `operationStart` — the entry's engine-side clock can legitimately run
 * a moment ahead of or behind the caller's `Date` capture, so a strict `>=`
 * would misclassify a genuinely-current entry as stale.
 */
const CHANGE_SUMMARY_FALLBACK_CLOCK_SKEW_MS = 30 * 1000;

/**
 * DI token for {@link RunRecordPersister} — the narrow slice of
 * `RunRecordService`'s public surface {@link PulumiService.preview} depends
 * on. Bound to the real `RunRecordService` singleton via `useExisting` in
 * `run-record.module.ts`, and resolved by `PulumiService` lazily via
 * `ModuleRef.get(RUN_RECORD_PERSISTER, { strict: false })` — see
 * `PulumiService.getRunRecordPersister` and `run-record.module.ts`'s doc
 * comment for why this is a runtime lookup rather than a constructor
 * dependency (a `forwardRef()`-guarded static import cycle was tried first
 * and empirically deadlocks this project's native-ESM module graph at
 * boot).
 *
 * `PulumiService` depends on this token (and the {@link RunRecordPersister}
 * *interface*) instead of importing the concrete `RunRecordService` *class*
 * at all, specifically so this file never needs a value-level import of
 * `RunRecordService.ts` — which imports `ConfigService.ts`, which imports
 * this very file (`PulumiService.ts`) for its own `getStackOutputs()`
 * delegate. A class-typed reference here (even just for a
 * `ModuleRef` lookup keyed on the class itself) would introduce a real
 * circular `import` between these three service files; only
 * `PersistRunRecordParams` (a plain interface, safe to reference — no
 * runtime import needed for a type-only reference) crosses from
 * `RunRecordService.ts` into this file.
 */
export const RUN_RECORD_PERSISTER = Symbol('RUN_RECORD_PERSISTER');

/**
 * The slice of `RunRecordService`'s public surface {@link PulumiService.preview}
 * and {@link PulumiService.apply} depend on — persisting a
 * finished run to the cloud-agnostic run-history store (DynamoDB for AWS)
 * alongside the captured log transcript, plus
 * `getByRunId`, which {@link PulumiService.apply}'s gate uses to look up the
 * plan record it's applying (gate step 1). Structurally identical to
 * `RunRecordService.persist`/`.getByRunId`'s own signatures; kept as a
 * separate interface (rather than importing `RunRecordService` as a type and
 * referencing it directly) purely so nothing in this file ever needs
 * `RunRecordService` as a value — see {@link RUN_RECORD_PERSISTER}'s doc
 * comment.
 *
 * `writePreflightMarker` is the narrow slice of
 * `RunRecordService.writePreflightMarker`'s surface {@link PulumiService.apply}
 * depends on — a direct, thin write of a durable in-doubt placeholder record,
 * deliberately NOT routed through {@link persist} (which releases the durable
 * apply lock in its own `finally` — see that method's own doc comment for why
 * that would be wrong here). Only {@link PulumiService.apply} calls it;
 * {@link PulumiService.preview}/`destroy` have no equivalent pre-flight step.
 */
export interface RunRecordPersister {
  persist(params: PersistRunRecordParams, logFilePath: string | null): Promise<void>;
  getByRunId(runId: string): Promise<RunRecord | undefined>;
  writePreflightMarker(params: PreflightMarkerParams): Promise<void>;
}

/**
 * DI token for the narrow slice of `RunService`'s public surface
 * {@link PulumiService.apply} depends on — acquiring the durable apply lock
 * (gate step 8's atomic compare-and-set) via `createRun`. Bound to
 * the real `RunService` singleton via `useExisting` in `run-record.module.ts`,
 * resolved lazily by `PulumiService` via a `strict: false` `ModuleRef.get()`
 * lookup — mirrors {@link RUN_RECORD_PERSISTER} exactly, including the
 * reason (a value-level import of `RunService` here would create the same
 * kind of circular `import` `RUN_RECORD_PERSISTER`'s doc comment describes:
 * `RunService.ts` imports `ConfigService.ts`, which imports this very file
 * for its `getStackOutputs()` delegate).
 */
export const RUN_LOCK_SERVICE = Symbol('RUN_LOCK_SERVICE');

/**
 * The slice of `RunService`'s public surface {@link PulumiService.apply}
 * depends on — see {@link RUN_LOCK_SERVICE}'s doc comment. Structurally
 * identical to `RunService.createRun`/`.releaseRun`'s own signatures.
 * `releaseRun` backstops two distinct paths: the
 * post-`createRun` re-check that closes the apply-vs-`preview`/`destroy`
 * local-workspace race (see {@link apply}'s TSDoc), and the outer `finally`'s
 * unconditional release covering a `writeRunRecord` failure that would
 * otherwise skip `persistRunRecord`'s own lock-releasing `finally` entirely.
 */
export interface RunLockService {
  createRun(kind: RunKind, initiator: string, runId?: string): Promise<RunLock>;
  releaseRun(runId: string): Promise<void>;
}

/**
 * DI token for the narrow slice of `ConfigService`'s public surface
 * {@link PulumiService.apply} depends on — invalidating the memoised
 * `getStackOutputs()`/tfstate cache on a successful apply. Nothing else
 * invalidates it, so without this call the dashboard would show "not
 * deployed" indefinitely after the first real apply. Bound to the real
 * `ConfigService` singleton via `useExisting` in `config.module.ts`,
 * resolved lazily by `PulumiService` via a `strict: false` `ModuleRef.get()`
 * lookup — mirrors {@link RUN_RECORD_PERSISTER} exactly: a value-level
 * import of `ConfigService` here would be the exact circular `import`
 * `PulumiService.getConfigurationBucket`'s doc comment already explains
 * `PulumiService` can never take (`ConfigService.getStackOutputs()` already
 * depends on `PulumiService`).
 */
export const CONFIG_CACHE_INVALIDATOR = Symbol('CONFIG_CACHE_INVALIDATOR');

/**
 * The slice of `ConfigService`'s public surface {@link PulumiService.apply}
 * depends on — see {@link CONFIG_CACHE_INVALIDATOR}'s doc comment.
 * Structurally identical to `ConfigService.invalidateCache`'s own signature.
 */
export interface ConfigCacheInvalidator {
  invalidateCache(): void;
}

/**
 * DI token for the narrow slice of `DeploymentConfigService`'s public surface
 * {@link PulumiService.confirmRollback} depends on — the
 * byte-for-byte restore write (see
 * `DeploymentConfigService.restoreRawConfig`'s own doc comment). Bound to the real
 * `DeploymentConfigService` singleton via `useExisting` in `deployment-config.module.ts`,
 * resolved lazily by `PulumiService` via a `strict: false` `ModuleRef.get()`
 * lookup — mirrors {@link RUN_RECORD_PERSISTER}/{@link REMOTE_FILE_STORE}
 * exactly, and for the same reason: a value-level import of `DeploymentConfigService`
 * here would be a real circular `import`, since `DeploymentConfigService.ts` imports
 * `ConfigService.ts`, which imports THIS file (`PulumiService.ts`) for its
 * `getStackOutputs()` delegate.
 *
 * A dedicated `Symbol` token bound via `useExisting` (this file's own
 * established pattern for every other lazily-resolved dependency) avoids
 * that cycle entirely: this file only ever needs the `DeploymentConfigRestorer`
 * *interface* (safe — no runtime import) and this plain `Symbol` (safe — no
 * import of `DeploymentConfigService.ts` at all). Referencing the `DeploymentConfigService`
 * class itself as the `ModuleRef` token would still require a value import
 * of `DeploymentConfigService` purely to have something to pass as the token/type
 * argument, which is exactly the import this token exists to avoid.
 */
export const DEPLOYMENT_CONFIG_SERVICE = Symbol('DEPLOYMENT_CONFIG_SERVICE');

/**
 * DI token for {@link GameTaskLookup}. Bound to `EcsService` via `useExisting` in `aws.module.ts` and resolved lazily,
 * because `EcsService.ts` imports `ConfigService.ts`, which imports this file — see {@link RUN_RECORD_PERSISTER}.
 */
export const GAME_TASK_LOOKUP = Symbol('GAME_TASK_LOOKUP');

/** The slice of `EcsService` that {@link PulumiService.apply}'s running-game check depends on. */
export interface GameTaskLookup {
  /** Resolves `null` when the game has no task, and rejects when ECS cannot confirm either way. */
  findRunningTaskOrThrow(cluster: string, game: string): Promise<object | null>;
}

/**
 * The slice of `DeploymentConfigService`'s public surface {@link PulumiService.confirmRollback}
 * depends on — see {@link DEPLOYMENT_CONFIG_SERVICE}'s doc comment. Structurally
 * identical to `DeploymentConfigService.restoreRawConfig`'s own signature.
 */
export interface DeploymentConfigRestorer {
  restoreRawConfig(rawConfig: string, expectedEtag?: string): Promise<{ etag: string; versionId?: string }>;
}

/**
 * Pulumi Automation API service backing the app's infra lifecycle.
 *
 * Provides the typed error classes this class's operations throw (below),
 * {@link getStackOutputs} — the async stack-outputs read — {@link preview} —
 * the plan-equivalent operation, including the plan-hash computation the
 * apply-time staleness-refusal gate depends on — and the `up`/`destroy`/
 * rollback methods on this same class.
 *
 * ## Error-class organization
 *
 * `StalePlanError`, `DestroyNotConfirmedError`, `RollbackTargetNotFoundError`,
 * `RollbackNotApplyRunError`, and `RollbackVersionMissingError` are each about
 * S3 config-object versioning or the destroy confirmation-token gate —
 * concepts independent of which engine runs underneath. The `Pulumi*Error`
 * classes ({@link PulumiPreviewError}/{@link PulumiUpError}/
 * {@link PulumiDestroyError}) wrap a `CommandError` from the Automation API
 * rather than a process exit code. {@link PulumiRunPersistError} carries a
 * Pulumi-shaped `outcome` union. {@link PulumiPartialApplyError} exists for
 * the clean-failure-vs-partial-apply distinction. `PulumiUnrecognizedLockError`
 * (`PulumiLockRecovery.ts`) is the class later dispatches' stale-lock
 * handling uses; it is not duplicated here.
 *
 * Colocated in this one file (rather than a separate `pulumiServiceErrors.ts`)
 * because every one of them is either thrown by, or describes the outcome
 * of, a method this class owns — there's no independent consumer that would
 * benefit from importing the errors without the service, unlike e.g.
 * `@hyveon/shared`'s error types.
 */

/**
 * Matches a bare, single-segment run identifier: letters, digits,
 * underscores, hyphens only — no path separators or traversal segments.
 * `runId` is joined directly into filesystem paths under
 * {@link PulumiService.getRunsDir}, so this guards against path traversal
 * via a malformed id.
 */
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * `OpType`s that represent a genuine applied resource mutation — used by
 * {@link PulumiService.apply} to detect a partial apply from `onEvent`'s
 * `resOutputsEvent` stream (see that method's TSDoc, "Partial-apply
 * detection"). Excludes `'same'` (the resource already matched its desired
 * state — no mutation happened), `'read'`/`'read-replacement'`/`'refresh'`
 * (state reads, not mutations), and the `'discard'`/`'discard-replaced'`/
 * `'remove-pending-replace'` plan-only bookkeeping ops (per
 * `@pulumi/pulumi/automation/stack.d.ts`'s `OpType` doc comments, these
 * describe plan-time bookkeeping, not something a real `stack.up()` ever
 * reports as completed). Includes `'import'`/`'import-replacement'` — an
 * import genuinely brings a resource under management, a real mutation of
 * the stack's desired state even though no cloud API call recreates the
 * resource itself.
 */
const MUTATING_OP_TYPES: ReadonlySet<OpType> = new Set([
  'create',
  'update',
  'delete',
  'replace',
  'create-replacement',
  'delete-replaced',
  'import',
  'import-replacement',
]);

/**
 * How long a token minted by {@link PulumiService.mintDestroyConfirmationToken}
 * stays valid before {@link PulumiService.destroy} rejects it as stale, even
 * if it was never consumed (5 minutes) — nothing about the destroy flow
 * itself calls for a different window than the renderer's destroy-
 * confirmation modal stays open for.
 */
const DESTROY_CONFIRMATION_TTL_MS = 5 * 60 * 1000;

/**
 * How long a token minted by {@link PulumiService.mintLockClearConfirmationToken}
 * stays valid before {@link PulumiService.clearStaleLock} rejects it as
 * stale, even if it was never consumed — mirrors {@link DESTROY_CONFIRMATION_TTL_MS}.
 */
const LOCK_CLEAR_CONFIRMATION_TTL_MS = 5 * 60 * 1000;

/**
 * The target a destroy or lock-clear confirmation token is bound to at mint time, the shared
 * {@link LockClearConfirmationGate}'s `TBinding` for both of `PulumiService`'s gates, compared field-by-field against
 * the CURRENT target when a token is validated.
 *
 * Binds `stateBucket`/`stateBucketRegion` (not just `stackName`/`projectName`, which are hardcoded constants and can
 * never mismatch): the First-Run Wizard's "Reconfigure" flow can repoint the self-managed backend at a different S3
 * state bucket while a confirmation dialog is open, and without this binding a stale token would silently authorize
 * acting on whatever stack now lives in the new bucket.
 */
interface PulumiTargetBinding {
  /** The self-managed backend's configured state bucket at mint time, or `undefined` if unconfigured. */
  stateBucket: string | undefined;
  /** The state bucket's configured AWS region at mint time. */
  stateBucketRegion: string | undefined;
  /** {@link PULUMI_STACK_NAME} at mint time. */
  stackName: string;
  /** {@link PULUMI_PROJECT_NAME} at mint time. */
  projectName: string;
}

/** Field-by-field equality of two {@link PulumiTargetBinding}s. */
function isSameTarget(minted: PulumiTargetBinding, current: PulumiTargetBinding): boolean {
  return (
    minted.stateBucket === current.stateBucket &&
    minted.stateBucketRegion === current.stateBucketRegion &&
    minted.stackName === current.stackName &&
    minted.projectName === current.projectName
  );
}

/**
 * Logs the specific reason a confirmation token was rejected, naming the guarded action, so a rejected attempt leaves a
 * forensic record (`AuditService` only records accepted submissions).
 *
 * @param action - Human label of the guarded action, such as `'destroy'` or `'lock clear'`.
 * @param rejection - The gate's rejection; a binding mismatch carries the minted target.
 * @param current - The current target, logged for a binding mismatch.
 */
function logConfirmationRejected(
  action: string,
  rejection: Extract<LockClearAssertResult<PulumiTargetBinding>, { ok: false }>,
  current: PulumiTargetBinding,
): void {
  const prefix = `pulumi ${action} confirmation rejected:`;
  switch (rejection.reason) {
    case 'no-token-minted':
      logger.warn(`${prefix} no confirmation token has ever been minted`);
      break;
    case 'token-mismatch':
      logger.warn(`${prefix} supplied token does not match the most recently minted token`);
      break;
    case 'expired':
      logger.warn(`${prefix} the most recently minted token has expired`);
      break;
    case 'binding-mismatch':
      logger.warn(
        `${prefix} token is bound to a different target: the state bucket/region (or project/stack) changed since ` +
          'the token was minted, most likely via a Reconfigure completing in between',
        {
          mintedStateBucket: rejection.minted.stateBucket,
          currentStateBucket: current.stateBucket,
          mintedStateBucketRegion: rejection.minted.stateBucketRegion,
          currentStateBucketRegion: current.stateBucketRegion,
        },
      );
      break;
  }
}

/**
 * A single line of streamed stdout/stderr output from a Pulumi Automation
 * API operation, tagged with the stream it came from — yielded by
 * `preview`/`up`/`destroy` as the operation produces output, consumed by
 * {@link PulumiService.streamRunOutput}'s subscribers.
 */
export interface PulumiRunChunk {
  stream: 'stdout' | 'stderr';
  line: string;
}

/**
 * In-memory fan-out buffer for a single in-flight `preview`/`up`/`destroy`
 * run's streamed output, keyed by `runId` in `PulumiService`'s private
 * `activeRuns` map — populated by {@link PulumiService.recordRunChunk},
 * consumed by {@link PulumiService.streamRunOutput}.
 */
interface PulumiActiveRunBuffer {
  /** Every chunk streamed so far, in production order — replayed in full to a new subscriber before it starts receiving live chunks. */
  chunks: PulumiRunChunk[];
  /** Callbacks invoked synchronously, in registration order, each time a new chunk is recorded. */
  listeners: Set<(chunk: PulumiRunChunk) => void>;
  /** Flips to `true` once the owning run has settled — never flips back. */
  settled: boolean;
  /** Callbacks invoked exactly once, when the run is marked settled. */
  settledListeners: Set<() => void>;
}

/**
 * Outcome of a successful {@link PulumiService.preview} run, resolved via
 * the async generator's return value once `stack.preview()` settles and the
 * run wasn't aborted.
 *
 * The Pulumi inline program takes the deployment config as an in-memory
 * object (see {@link PulumiService.preview}), so there is no separate
 * pulled-var-file artifact on disk to point at. Resource changes are
 * reported as the single structured {@link ChangeSummary} the design doc's
 * "Structured summaries, not scraped stdout" decision requires, rather than
 * counts scraped from a human-readable summary line. `engineVersion` is the
 * engine version stamped into the saved plan artifact's own
 * `manifest.version` field — see {@link PulumiService.preview}'s doc
 * comment, "Engine-version stamping", for why this is a separate field
 * rather than folded into `planHash`.
 */
export interface PulumiPreviewResult {
  /** The `runId` minted for this run — the parent directory (`<runsDir>/<runId>/`) of {@link artifactPath}. */
  runId: string;
  /** Absolute path to the persisted Pulumi update-plan JSON artifact (`--save-plan`) — what a future `up()` passes as `UpOptions.plan`. */
  artifactPath: string;
  /**
   * The structured resource-change summary this run's `stack.preview()`
   * reported — see {@link ChangeSummary}'s doc comment for the "`{}` means
   * summary missed, not no changes" sharp edge every reader must respect.
   */
  changeSummary: ChangeSummary;
  /**
   * SHA-256 hex digest covering both the persisted plan artifact's bytes AND
   * the deployment-config object's S3 version id this run ran against — see
   * {@link PulumiService.computePlanHash}'s doc comment for the exact
   * algorithm.
   */
  planHash: string;
  /**
   * The engine version stamped into the saved plan artifact's own
   * `manifest.version` field, with any leading `v` stripped (e.g. the
   * artifact's `"v3.255.0"` is stored as `"3.255.0"`) so it's directly
   * comparable — via a bare string equality, no caller-side normalization
   * needed — against `PulumiEngineService.getResolvedVersion()`'s own
   * un-prefixed shape. See {@link PulumiService.readEngineVersionFromPlanArtifact}
   * for exactly where the stripping happens. Stored alongside, not folded
   * into, {@link planHash} — see {@link PulumiService.preview}'s doc comment,
   * "Engine-version stamping", for why.
   */
  engineVersion: string;
}

/**
 * Describes what {@link PulumiService.preview} was about to return/throw the
 * moment its operation settled — captured before the run record is
 * persisted so a persistence failure (see {@link PulumiRunPersistError})
 * doesn't discard the real outcome.
 */
export type PulumiPreviewOutcome =
  | { kind: 'success'; result: PulumiPreviewResult }
  | { kind: 'aborted' }
  | { kind: 'failed'; error: PulumiPreviewError | PulumiPlanHashError };

/**
 * Persisted to `<runsDir>/<runId>/run.json` once a {@link PulumiService.preview}
 * (and, later, `up`/`destroy`) run has settled — the local run-history
 * counterpart to the DynamoDB write {@link PulumiService.persistRunRecord}
 * makes through {@link RunRecordPersister}. Field-for-field with
 * `IacRunRecord` (the preload-exposed shape this mirrors), plus
 * `changeSummary`/`engineVersion`. `kind` reuses the same `RunKind` union
 * (`'plan'`/`'apply'`/`'destroy'`) `IacRunRecord` uses, so a Pulumi
 * `preview` run is still recorded as a `'plan'` kind.
 */
export interface PulumiRunRecord {
  /** The `runId` this record describes — matches the directory it's written into. */
  runId: string;
  /** Which operation produced this record (`preview` → `'plan'`, `up` → `'apply'`, `destroy` → `'destroy'`). */
  kind: RunKind;
  /** ISO-8601 timestamp captured immediately before `stack.preview()`/`.up()`/`.destroy()` was called. */
  startedAt: string;
  /** ISO-8601 timestamp captured immediately after the operation settled. */
  completedAt: string;
  /** `0` on success, `null` if aborted, a nonzero sentinel (`1`) on a genuine failure — mirrors `IacRunRecord.exitCode`'s three-way meaning even though there is no real process exit code to report for an Automation API call. */
  exitCode: number | null;
  /** The deployment-config object's S3 version id this run ran against. */
  configVersionId?: string;
  /** SHA-256 hex digest of the persisted plan artifact plus the config version id — see {@link PulumiService.computePlanHash}. */
  planHash?: string;
  /** The `runId` of the `apply` run this plan rolled back, if this run was started via the rollback flow (see {@link PulumiService.confirmRollback}). */
  rolledBackFrom?: string;
  /** The structured resource-change summary this run's `stack.preview()` reported — see {@link ChangeSummary}'s doc comment. */
  changeSummary?: ChangeSummary;
  /** The engine version stamped into the saved plan artifact — see {@link PulumiPreviewResult.engineVersion}. */
  engineVersion?: string;
  /**
   * `true` only on a `kind: 'apply'` record whose `stack.up()` call did NOT
   * settle as `'success'` — failed OR was aborted — AFTER at least one
   * resource step had already been applied, distinguishing a clean failure
   * from a partial apply. Deliberately an ADDITIVE field
   * alongside `exitCode`/`status` rather than a fourth `RunStatus` value:
   * `RunStatus` is also the hash key of the `status-index` DynamoDB GSI
   * (`defineDynamoDb` in `app/packages/infra/src/dynamodb.ts`), so widening its value set is an
   * infra-affecting change — an additive boolean lets the UI/later logic
   * check "is this a partial apply" without touching the GSI's key schema at
   * all.
   *
   * **Independent of which non-`'success'` `status` the run settled with.**
   * This is `true` on a `status: 'failed'` record (`exitCode: 1`) exactly as often
   * as on a `status: 'aborted'` one (`exitCode: null` — the operator
   * pressing Cancel mid-`up()`, arguably the single most likely real-world
   * way this system ends up partway through). **Any consumer MUST check
   * `partialApply` directly and MUST NOT gate that check behind
   * `status === 'failed'` first** — doing so silently misses every
   * cancelled-mid-apply partial. Absent (never `false`) on every
   * non-partial record (including every `status: 'success'` record, however
   * many resources it touched), mirroring this file's established "absence
   * means N/A, not false" convention for `changeSummary`/`engineVersion`
   * above.
   */
  partialApply?: boolean;
}

/**
 * Outcome of a successful {@link PulumiService.apply} run, resolved via the
 * async generator's return value once `stack.up()` settles and the run
 * wasn't aborted. Deliberately narrower than {@link PulumiPreviewResult}: no
 * `artifactPath`/`planHash`/`engineVersion` — those describe the *plan* this
 * apply was constrained by (already on the plan's own {@link PulumiRunRecord},
 * looked up via `planRunId`), not a fresh artifact this run itself produces.
 */
export interface PulumiUpResult {
  /** The `runId` of this apply run — always equal to the `planRunId` the gate validated (see {@link PulumiService.apply}'s "run id" doc section). */
  runId: string;
  /**
   * The structured resource-change summary this run's `stack.up()` reported,
   * captured via `onEvent`'s `summaryEvent` — see {@link ChangeSummary}'s
   * doc comment for the "`{}` means summary missed, not no changes" sharp
   * edge every reader must respect.
   */
  changeSummary: ChangeSummary;
}

/**
 * Describes what {@link PulumiService.apply} was about to return/throw the
 * moment its operation settled — captured before the run record is
 * persisted so a persistence failure (see {@link PulumiRunPersistError})
 * doesn't discard the real outcome. Mirrors {@link PulumiPreviewOutcome},
 * plus `partialApply` on the `'failed'` variant (the clean-failure-
 * vs-partial-apply distinction — see {@link PulumiRunRecord.partialApply}'s
 * doc comment for why this is a sibling flag rather than a fourth outcome
 * kind).
 *
 * **This type's own `partialApply` is NOT what gets persisted** — it exists
 * only for the `'failed'` variant's own internal bookkeeping. The
 * PERSISTED `PulumiRunRecord.partialApply` value {@link apply} actually
 * writes is computed independently, directly from `completedSteps.length`,
 * gated only on `outcome.kind !== 'success'` — covering the `'aborted'`
 * variant too, which carries no `partialApply` field of its own here. See
 * {@link apply}'s implementation and {@link PulumiRunRecord.partialApply}'s
 * doc comment.
 */
export type PulumiApplyOutcome =
  | { kind: 'success'; result: PulumiUpResult }
  | { kind: 'aborted' }
  | { kind: 'failed'; error: Error; partialApply: boolean };

/**
 * Outcome of a successful {@link PulumiService.destroy} run, resolved via the
 * async generator's return value once `stack.destroy()` settles and the run
 * wasn't aborted. Deliberately as narrow as {@link PulumiUpResult}: no
 * `outputs` (there is nothing meaningful to report post-destroy — see
 * {@link PulumiService.destroy}'s TSDoc, "Leaked-promise `recoverResult`",
 * for why `stack.outputs()` is never even re-read on that path either).
 */
export interface PulumiDestroyResult {
  /** The `runId` of this destroy run — always equal to the durable-lock `runId` the gate reserved (see {@link PulumiService.destroy}'s "Gate structure" doc section). */
  runId: string;
  /**
   * The structured resource-change summary this run's `stack.destroy()`
   * reported (every entry a deletion), captured via `onEvent`'s
   * `summaryEvent` — see {@link PulumiService.destroy}'s TSDoc, "`changeSummary`",
   * for why this is handled like {@link PulumiUpResult.changeSummary}, not
   * {@link PulumiPreviewResult.changeSummary}.
   */
  changeSummary: ChangeSummary;
}

/**
 * Describes what {@link PulumiService.destroy} was about to return/throw the
 * moment its operation settled — captured before the run record is persisted
 * so a persistence failure (see {@link PulumiRunPersistError}) doesn't
 * discard the real outcome. Mirrors {@link PulumiPreviewOutcome}'s plain
 * three-way shape, NOT {@link PulumiApplyOutcome}'s `partialApply`-carrying
 * one — see {@link PulumiService.destroy}'s TSDoc, "No partial-destroy
 * concept", for why no fourth signal exists here.
 */
export type PulumiDestroyOutcome =
  | { kind: 'success'; result: PulumiDestroyResult }
  | { kind: 'aborted' }
  | { kind: 'failed'; error: PulumiDestroyError | PulumiUnrecognizedLockError };

/**
 * Whether this install has ever successfully created or selected the Pulumi
 * stack, for the three UX-guard call sites below ({@link PulumiService.getStackOutputs},
 * {@link PulumiService.destroy}, {@link PulumiService.clearStaleLock}) that
 * need to distinguish "nothing to do yet" from a real operation attempt.
 *
 * @remarks
 * `pulumi.stackInitialized` (see {@link ElectronStoreService}) is written
 * going forward by every successful {@link PulumiWorkspaceService.getOrCreateStack}
 * call, but an install that already had a stack deployed BEFORE this flag
 * existed has no such record — it only has the now-deprecated
 * `pulumi.passphrase` (see {@link PulumiWorkspaceService.migrateLegacyPassphrase}),
 * which was written only when a stack had genuinely already been created.
 * Treating that legacy field's presence as equivalent evidence backfills the
 * signal for exactly one launch: `PulumiWorkspaceService.getOrCreateStack`'s
 * own migration path clears `pulumi.passphrase` and sets `stackInitialized`
 * on its next successful call, after which this legacy branch is inert for
 * that install. Without this, an upgrading install with a real deployed
 * stack would see `getStackOutputs` report `null` ("not deployed") and
 * `destroy`/`clearStaleLock` refuse with "no stack has ever been created"
 * until an unrelated stack operation happened to run first and set the flag.
 *
 * @param store - The store {@link PulumiService}'s three call sites already have.
 */
function hasEverCreatedOrSelectedStack(store: ElectronStoreService): boolean {
  const pulumi = store.get('pulumi');
  return pulumi?.stackInitialized === true || pulumi?.passphrase !== undefined;
}

/**
 * Pulumi-backed service — see this file's top-level doc comment (above) for
 * the full picture: the error classes, {@link getStackOutputs}, and
 * {@link preview}.
 */
@Injectable()
export class PulumiService {
  /**
   * Name of whichever operation (`preview`, `up`, `destroy`, or
   * `rollback`) is actively running against the shared Pulumi workspace
   * directory, or `null` when none is. Every operation reuses the SAME
   * `workDir`/`Pulumi.<stack>.yaml` (`PulumiWorkspaceService.getWorkspaceRoot`'s
   * doc comment: "one stable directory per stack, reused across
   * operations"), so two concurrent operations against this one
   * `PulumiService` instance would race on that shared local state —
   * independent of whether the DIY backend's own lock is ever taken (see
   * {@link preview}'s doc comment, "Does preview take the backend lock?",
   * for why `preview` itself never takes that lock; this in-process guard
   * exists regardless, for the local workspace files).
   *
   * `'rollback'` ({@link confirmRollback}) is a DISTINCT state
   * from `'preview'`, even though the operation it ultimately runs (via
   * {@link previewCore}) is, underneath, an ordinary plan — see
   * {@link confirmRollback}'s TSDoc, "Lock acquisition", for why a caller
   * refused mid-rollback deserves a busy message naming `rollback`
   * specifically rather than the generic `preview`. Exactly like `'up'`
   * already does for `apply()` — the state name here is a short internal
   * verb for diagnostics, not required to equal the public method's literal
   * name.
   */
  private operationInFlight: 'preview' | 'up' | 'destroy' | 'rollback' | null = null;

  /**
   * Fan-out buffers for every currently in-flight `preview`/`up`/`destroy`
   * run, keyed by `runId` — see {@link PulumiActiveRunBuffer}'s doc comment
   * for the full contract.
   */
  private readonly activeRuns = new Map<string, PulumiActiveRunBuffer>();

  /**
   * Mint/assert/consume gate for the destroy confirmation token: single-use, expiring, superseded by every new mint,
   * bound to the current {@link PulumiTargetBinding}.
   */
  private readonly destroyGate = new LockClearConfirmationGate<PulumiTargetBinding>(
    DESTROY_CONFIRMATION_TTL_MS,
    isSameTarget,
  );

  /**
   * Mint/assert/consume gate for the Pulumi backend lock-clear confirmation token, the same shape as
   * {@link destroyGate} and `RunService`'s run-lock gate (see {@link LockClearConfirmationGate}).
   */
  private readonly lockClearGate = new LockClearConfirmationGate<PulumiTargetBinding>(
    LOCK_CLEAR_CONFIRMATION_TTL_MS,
    isSameTarget,
  );

  /**
   * `engine` is `apply`'s route to
   * `PulumiEngineService.getResolvedVersion()` for the gate's engine-version
   * check (step 7) — an ordinary constructor dependency, not a lazy
   * `ModuleRef` lookup, because `PulumiEngineModule` has no dependencies of
   * its own and importing it into `pulumi-service.module.ts` creates no
   * cycle (unlike `RunRecordModule`/`ConfigModule`, both reachable from
   * `PulumiServiceModule`'s own importers — see below). `moduleRef` is
   * `preview`'s route to `RUN_RECORD_PERSISTER` (the DynamoDB
   * run-history write path) and `REMOTE_FILE_STORE` (the cloud-agnostic
   * config-object store), and `apply`'s route to
   * `RUN_LOCK_SERVICE` (the durable apply lock, gate step 8) and
   * `CONFIG_CACHE_INVALIDATOR` (the post-apply cache invalidation) — see {@link getRunRecordPersister}/
   * {@link getRemoteFileStore}/{@link getRunLockService}/
   * {@link getConfigCacheInvalidator} for why these four are resolved
   * lazily via `ModuleRef.get(token, { strict: false })` at call time rather
   * than taken as ordinary constructor-injected dependencies:
   * `pulumi-service.module.ts`'s own doc comment has the full story (a
   * `forwardRef()`-guarded static import cycle was tried first and
   * empirically deadlocks this project's native-ESM module graph at boot).
   * `ModuleRef` itself is a core Nest primitive with no relation to any
   * module in that cycle, so injecting it creates no new edge at all.
   */
  constructor(
    private readonly workspace: PulumiWorkspaceService,
    private readonly store: ElectronStoreService,
    private readonly moduleRef: ModuleRef,
    private readonly engine: PulumiEngineService,
  ) {}

  // @spec IAC-ENGINE-LOCK-009
  /**
   * Read-only accessor for {@link operationInFlight}, for callers'
   * pre-flight busy checks.
   *
   * Deliberately just a getter — no behavior change to {@link operationInFlight}
   * itself, and no new way to observe or influence it beyond what every
   * `preview`/`apply`/`destroy`/`confirmRollback` call site already does
   * internally. `'rollback'` is a real, distinct fourth state
   * ({@link confirmRollback}) alongside `'preview'`/`'up'`/`'destroy'` — this
   * accessor's return type is kept in exact sync with {@link operationInFlight}'s
   * own declared type rather than a separately-maintained copy, so a future
   * state added to one can't silently drift out of sync with the other.
   */
  getOperationInFlight(): 'preview' | 'up' | 'destroy' | 'rollback' | null {
    return this.operationInFlight;
  }

  /**
   * Aborted by {@link abortInFlightOperations}; folded into every operation's own signal. One-way by design: the
   * only caller is app shutdown, after which every new operation is refused as not started, so it is never reset.
   */
  private readonly shutdownController = new AbortController();

  /** Operations (preview, apply, destroy, rollback, stack init) from first start to final settlement. */
  private activeOperations = 0;

  private idleWaiters: Array<() => void> = [];

  /**
   * Resolves once no operation is running and every run record has been persisted and its durable lock released.
   * App shutdown awaits it after {@link abortInFlightOperations}.
   *
   * @returns A promise that resolves immediately when nothing is running.
   */
  whenIdle(): Promise<void> {
    if (this.activeOperations === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /** Marks one tracked operation finished and wakes {@link whenIdle} waiters when it was the last. */
  private releaseOperation(): void {
    this.activeOperations -= 1;
    if (this.activeOperations > 0) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const wake of waiters) wake();
  }

  /**
   * Counts an operation generator as active from its first step until its own `finally` blocks, which persist the run
   * record and release the lock, have completed.
   *
   * @param operation - The operation's generator.
   * @returns A generator that forwards every chunk, the return value and any force-close to `operation`.
   */
  private async *trackOperation<T, R>(operation: AsyncGenerator<T, R>): AsyncGenerator<T, R> {
    this.activeOperations += 1;
    try {
      return yield* operation;
    } finally {
      this.releaseOperation();
    }
  }

  // @spec IAC-ENGINE-LIFE-009, IAC-RUN-DSTR-011
  /**
   * Aborts every in-flight preview, apply, destroy, rollback and stack
   * initialization so a `SIGINT` reaches the engine during app shutdown. An
   * operation started afterwards is refused as not started.
   *
   * @returns `true` when an operation was in flight and has been signalled.
   */
  abortInFlightOperations(): boolean {
    const busy = this.operationInFlight !== null || this.stackInitInFlight;
    this.shutdownController.abort();
    return busy;
  }

  /**
   * Makes `onAbort` fire when {@link abortInFlightOperations} runs, or immediately if it already has. The caller
   * detaches `onAbort` from `shutdownController.signal` when its operation settles.
   *
   * @param controller - The operation's internal controller, aborted at once when shutdown has already begun.
   * @param onAbort - The operation's abort handler.
   */
  private linkShutdownSignal(controller: AbortController, onAbort: () => void): void {
    if (this.shutdownController.signal.aborted) {
      controller.abort();
    } else {
      this.shutdownController.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  /**
   * Folds the app-shutdown signal into a caller's signal so
   * {@link abortInFlightOperations} reaches the engine call.
   *
   * @param signal - The caller's own cancellation signal, if any.
   * @returns A signal that aborts when either source does.
   */
  private withShutdownSignal(signal: AbortSignal | undefined): AbortSignal {
    return signal ? AbortSignal.any([signal, this.shutdownController.signal]) : this.shutdownController.signal;
  }

  /**
   * Dedicated reentrancy guard for {@link initializeStack} — deliberately
   * NOT folded into {@link operationInFlight} (widening that union to a
   * fifth `'stack-init'` value would ripple into `IacController`'s
   * `conflict` mapping and its mirrors in `@hyveon/desktop-preload` and
   * `iac.page.tsx`).
   *
   * `initializeStack` itself refuses to start while {@link operationInFlight}
   * is set (see its own TSDoc, "Workspace mutual exclusion") and refuses to
   * start a second time while this flag is already set; `preview`/`apply`/
   * `destroy`/`confirmRollback`/`clearStaleLock` each refuse to start while
   * THIS flag is set too, via
   * {@link assertStackInitNotInFlight}. This closes a race reachable via
   * Settings → Reconfigure → advance to the stack-init step (starts
   * `initializeStack` in the background) → click Cancel: the renderer's
   * `HyveonStreamHandle.cancel()` only stops the RENDERER from consuming
   * further progress — `initializeStack` itself keeps running against the
   * shared local `workDir`/`Pulumi.<stack>.yaml`/`PULUMI_HOME` cache
   * regardless, and none of those other operations take the durable S3
   * backend lock either, so nothing else guards that shared local state.
   */
  private stackInitInFlight = false;

  /**
   * Throws a plain `Error` if {@link stackInitInFlight} is set — the shared
   * guard {@link preview}/{@link apply}/{@link destroy}/
   * {@link confirmRollback}/{@link clearStaleLock} each call, right alongside
   * their existing {@link operationInFlight} check, to close the race
   * {@link stackInitInFlight}'s own doc comment describes. Deliberately a
   * plain `Error`, not {@link PulumiOperationInFlightError} — that class's
   * `inFlight` field is typed to the pre-existing four-value union, and
   * widening it to a fifth `'stack-init'` value is exactly the ripple
   * {@link stackInitInFlight}'s doc comment explains this guard avoids. A
   * caller submitting through `IacController` still sees a clear rejection
   * message; it just doesn't get the specific busy-banner `conflict`
   * treatment `PulumiOperationInFlightError` triggers there.
   *
   * @param methodName - The calling method's own name, purely for the
   *   thrown message's wording (mirrors `preview`/`confirmRollback`'s
   *   existing inline `operationInFlight` guards, which each hand-write
   *   their own method name into an identically-shaped message).
   */
  private assertStackInitNotInFlight(
    methodName: 'preview' | 'apply' | 'destroy' | 'confirmRollback' | 'clearStaleLock',
  ): void {
    if (this.stackInitInFlight) {
      throw new Error(
        `PulumiService.${methodName}() cannot run while initializeStack() is already running; wait for ` +
          `it to finish before calling ${methodName}() again.`,
      );
    }
  }

  /**
   * Lazily resolves the real `RunRecordService` singleton (bound to
   * {@link RUN_RECORD_PERSISTER} by `run-record.module.ts`) from anywhere in
   * the application's provider container — see the constructor's doc
   * comment and `run-record.module.ts`'s for why this is a `ModuleRef`
   * lookup rather than a constructor dependency. Safe to call from
   * {@link preview} (and later `up`/`destroy`): those methods only ever run
   * once the application has fully bootstrapped, by which point every
   * provider `RUN_RECORD_PERSISTER` could possibly resolve to already
   * exists. `strict: false` searches the whole container, not just this
   * service's own module scope — required, since `PulumiServiceModule`
   * deliberately does not import whatever module provides this token.
   *
   * Throws a clear, wrapped `Error` (naming the missing token and the module
   * expected to provide it) rather than letting Nest's own
   * `UnknownElementException` propagate unexplained — deliberately the SAME
   * failure mode {@link getRemoteFileStore} uses for the identical situation,
   * so a missing DI binding fails loudly and identically regardless of which
   * token is missing. What a *caller* of this method does with that thrown
   * error is a separate, independent choice made at each call site: `preview`'s
   * `persistRunRecord` wraps this call in a try/catch that treats ANY
   * failure of the run-history side-write (a missing token included) as
   * best-effort and logs+swallows it — that is `persistRunRecord`'s own
   * deliberate "never throws" policy about what "run-history persistence
   * failed" means for an otherwise-successful preview, not a difference in
   * what this method itself does on failure.
   */
  private getRunRecordPersister(): RunRecordPersister {
    try {
      return this.moduleRef.get<RunRecordPersister>(RUN_RECORD_PERSISTER, { strict: false });
    } catch (err) {
      throw new Error(
        'PulumiService: RUN_RECORD_PERSISTER is not registered anywhere in the application\'s DI ' +
          `container — this is a wiring bug (see run-record.module.ts), not a runtime condition: ` +
          `${errMessage(err)}`,
      );
    }
  }

  /**
   * Lazily resolves the real `RemoteFileStore` implementation bound to
   * {@link REMOTE_FILE_STORE} by `cloud-provider.module.ts` — mirrors
   * {@link getRunRecordPersister} exactly, including wrapping a missing
   * binding in the same clear, loud `Error` shape; see that method's doc
   * comment. Unlike {@link getRunRecordPersister}, nothing in {@link preview}
   * currently catches a failure from this method — reading the deployment
   * configuration is load-bearing for `preview()` (there is no meaningful
   * "preview with no configuration" outcome), so a missing binding here is
   * correctly a hard failure of the whole operation, not a best-effort
   * side-write.
   */
  private getRemoteFileStore(): RemoteFileStore {
    try {
      return this.moduleRef.get<RemoteFileStore>(REMOTE_FILE_STORE, { strict: false });
    } catch (err) {
      throw new Error(
        'PulumiService: REMOTE_FILE_STORE is not registered anywhere in the application\'s DI ' +
          `container — this is a wiring bug (see cloud-provider.module.ts), not a runtime condition: ` +
          `${errMessage(err)}`,
      );
    }
  }

  /**
   * Lazily resolves the real `RunService` singleton (bound to
   * {@link RUN_LOCK_SERVICE} by `run-record.module.ts`) — mirrors
   * {@link getRunRecordPersister} exactly, including the same loud-failure
   * shape on a missing binding. {@link apply}'s gate step 8 (the
   * atomic compare-and-set) is the only caller — nothing wraps this in a
   * try/catch the way `persistRunRecord` wraps {@link getRunRecordPersister},
   * since a missing binding here is a wiring bug, not a condition `apply`
   * should degrade past.
   */
  private getRunLockService(): RunLockService {
    try {
      return this.moduleRef.get<RunLockService>(RUN_LOCK_SERVICE, { strict: false });
    } catch (err) {
      throw new Error(
        'PulumiService: RUN_LOCK_SERVICE is not registered anywhere in the application\'s DI ' +
          `container — this is a wiring bug (see run-record.module.ts), not a runtime condition: ` +
          `${errMessage(err)}`,
      );
    }
  }

  /** Lazily resolves `EcsService` through {@link GAME_TASK_LOOKUP}, with {@link getRunRecordPersister}'s loud failure on a missing binding. */
  private getGameTaskLookup(): GameTaskLookup {
    try {
      return this.moduleRef.get<GameTaskLookup>(GAME_TASK_LOOKUP, { strict: false });
    } catch (err) {
      throw new Error(
        "PulumiService: GAME_TASK_LOOKUP is not registered anywhere in the application's DI " +
          `container — this is a wiring bug (see aws.module.ts), not a runtime condition: ${errMessage(err)}`,
      );
    }
  }

  /**
   * Lazily resolves the real `ConfigService` singleton (bound to
   * {@link CONFIG_CACHE_INVALIDATOR} by `config.module.ts`) — mirrors
   * {@link getRunRecordPersister} exactly. {@link apply} calls this only
   * on a successful apply, to invalidate the memoised `getStackOutputs()`
   * cache — a failure to
   * resolve this token is logged and swallowed at that call site (mirroring
   * `persistRunRecord`'s "never let a side-effect write mask an otherwise-
   * successful apply" policy), not propagated raw the way
   * {@link getRemoteFileStore}'s failures are.
   */
  private getConfigCacheInvalidator(): ConfigCacheInvalidator {
    try {
      return this.moduleRef.get<ConfigCacheInvalidator>(CONFIG_CACHE_INVALIDATOR, { strict: false });
    } catch (err) {
      throw new Error(
        'PulumiService: CONFIG_CACHE_INVALIDATOR is not registered anywhere in the application\'s DI ' +
          `container — this is a wiring bug (see config.module.ts), not a runtime condition: ` +
          `${errMessage(err)}`,
      );
    }
  }

  /**
   * Lazily resolves the real `DeploymentConfigService` singleton (bound to
   * {@link DEPLOYMENT_CONFIG_SERVICE} by `deployment-config.module.ts`) — mirrors
   * {@link getRemoteFileStore} exactly, including the same loud-failure
   * shape on a missing binding. {@link confirmRollback} is the
   * only caller — the byte-for-byte restore write it makes through
   * {@link DeploymentConfigRestorer.restoreRawConfig} is as load-bearing to a rollback
   * as reading the configuration object is to {@link previewCore}, so a
   * missing binding here is correctly a hard failure, not a best-effort
   * side-write (unlike {@link getConfigCacheInvalidator}'s failure policy).
   */
  private getDeploymentConfigService(): DeploymentConfigRestorer {
    try {
      return this.moduleRef.get<DeploymentConfigRestorer>(DEPLOYMENT_CONFIG_SERVICE, { strict: false });
    } catch (err) {
      throw new Error(
        'PulumiService: DEPLOYMENT_CONFIG_SERVICE is not registered anywhere in the application\'s DI ' +
          `container — this is a wiring bug (see deployment-config.module.ts), not a runtime condition: ` +
          `${errMessage(err)}`,
      );
    }
  }

  // @spec IAC-ENGINE-OUT-001, IAC-ENGINE-OUT-003, IAC-ENGINE-OUT-002
  // @spec IAC-PROGRAM-OUT-008
  /**
   * Reads every value the app cares about off the deployed Pulumi stack.
   * Returns `null` — NEVER throws, full stop. Every call site is written
   * against that never-throw contract (several inside `finally` blocks, or
   * ahead of code that must not be skipped by an unhandled rejection) — the
   * catch-all around the Pulumi call below swallows every failure and
   * degrades to `null`/logs rather than ever propagating.
   *
   * Returns `null` immediately, without touching the shared workspace, while
   * {@link stackInitInFlight} or {@link operationInFlight} is set — another
   * operation may be using the same on-disk workspace `getOrCreateStack()`
   * would otherwise reuse for this read.
   *
   * Before ever calling into Pulumi, checks three local signals that a
   * stack could possibly exist: `bootstrap.stateBucket` is configured,
   * `pulumi.stackInitialized` is `true` in the store, and `aws.region` is
   * configured. **This is a proxy for "a stack might exist", not a proof**
   * — a destroyed stack, or `stackInitialized` left set by a failed create
   * attempt, both look like "existing stack" locally — but the worst case
   * if it's wrong is an extra round-trip, never a corrupted stack, since
   * {@link PulumiWorkspaceService.getOrCreateStack} never trusts a caller's
   * belief about stack existence.
   *
   * Only once all three pass does this call `getOrCreateStack` (with a
   * no-op `program` — `stack.outputs()` never re-runs the program) and
   * `stack.outputs()`. An outputs map of `{}` (a stack that exists but has
   * never had a successful `up()`) also degrades to `null`.
   */
  async getStackOutputs(): Promise<StackOutputs | null> {
    logger.debug('PulumiService.getStackOutputs: reading stack outputs');
    if (this.stackInitInFlight || this.operationInFlight) {
      logger.warn('PulumiService.getStackOutputs: an operation is in flight, treating as not deployed', {
        stackInitInFlight: this.stackInitInFlight,
        operationInFlight: this.operationInFlight,
      });
      return null;
    }

    try {
      return await this.getStackOutputsStrict();
    } catch (err) {
      // See this method's doc comment for why every kind of failure here
      // (not just a missing backend) degrades to `null` rather than
      // propagating — the never-throw contract every call site relies on.
      logger.warn('PulumiService.getStackOutputs: failed to read stack outputs, treating as not deployed', {
        error: errMessage(err),
      });
      return null;
    }
  }

  /**
   * The strict counterpart of {@link getStackOutputs}, for a caller that must not mistake a failed read for a stack
   * that was never deployed. It applies the same local checks, but no in-flight guard.
   *
   * @returns The outputs, or `null` only when the stack is known to have none.
   * @throws Error when the stack may be deployed but its outputs cannot be read.
   */
  async getStackOutputsStrict(): Promise<StackOutputs | null> {
    const stateBucket = this.store.get('bootstrap')?.stateBucket;
    if (!stateBucket) {
      return null;
    }

    const stackInitialized = hasEverCreatedOrSelectedStack(this.store);
    if (!stackInitialized) {
      return null;
    }

    const stateBucketRegion = this.store.get('aws')?.region;
    if (!stateBucketRegion) {
      return null;
    }

    const stack = await this.workspace.getOrCreateStack({
      program: async () => ({}),
      stateBucket,
      stateBucketRegion,
      backendReady: true,
    });
    const outputs = await PulumiService.readOutputsOrEmpty(stack);
    if (Object.keys(outputs).length === 0) {
      logger.warn('Pulumi stack has no outputs — infra not yet deployed');
      return null;
    }

    return PulumiService.projectStackOutputs(outputs);
  }

  // @spec IAC-ENGINE-OUT-011, IAC-ENGINE-OUT-012
  /**
   * Projects a raw Automation API {@link OutputMap} into {@link StackOutputs}.
   * NO key translation happens here: `@hyveon/infra`'s `buildStackOutputs`
   * already returns an object keyed by the exact `StackOutputs` field names,
   * and the Automation API registers whatever the program returns as-is as
   * the stack's output keys — so `outputs[key].value` reads directly for
   * every field. Per-field fallbacks apply the field's default for a key
   * that's absent (e.g. state predates that output).
   */
  private static projectStackOutputs(outputs: OutputMap): StackOutputs {
    const get = <T>(key: keyof StackOutputs, fallback: T): T =>
      key in outputs ? (outputs[key]!.value as T) : fallback;

    return {
      awsRegion: get('awsRegion', 'us-east-1'),
      ecsClusterName: get('ecsClusterName', ''),
      ecsClusterArn: get('ecsClusterArn', ''),
      subnetIds: get('subnetIds', []),
      securityGroupId: get('securityGroupId', ''),
      gameSecurityGroupIds: get('gameSecurityGroupIds', null),
      fileManagerSecurityGroupId: get('fileManagerSecurityGroupId', ''),
      efsFileSystemId: get('efsFileSystemId', ''),
      efsAccessPoints: get('efsAccessPoints', {}),
      efsVolumeAccessPoints: get('efsVolumeAccessPoints', {}),
      domainName: get('domainName', ''),
      gameNames: get('gameNames', []),
      discordTableName: get('discordTableName', ''),
      auditTableName: get('auditTableName', ''),
      runsTableName: get('runsTableName', ''),
      discordBotTokenSecretArn: get('discordBotTokenSecretArn', ''),
      discordPublicKeySecretArn: get('discordPublicKeySecretArn', ''),
      fileBrowserCredentialSecretArn: get('fileBrowserCredentialSecretArn', ''),
      fileBrowserSchedulerRoleArn: get('fileBrowserSchedulerRoleArn', ''),
      interactionsInvokeUrl: get('interactionsInvokeUrl', null),
      discordInteractionsUrl: get('discordInteractionsUrl', null),
      appliedGameServers: get('appliedGameServers', null),
    };
  }

  // @spec IAC-ENGINE-INIT-001, IAC-ENGINE-INIT-002, IAC-ENGINE-INIT-003, IAC-ENGINE-INIT-004, IAC-ENGINE-PROV-009,
  // @spec IAC-ENGINE-PFAIL-005, IAC-ENGINE-LOCK-001
  // @spec IAC-ENGINE-LOCK-010, IAC-ENGINE-LIFE-007, IAC-ENGINE-INIT-005
  /**
   * The wizard's stack-initialization step. Initializes — or, on a retry,
   * re-verifies — the one Pulumi stack this app manages end to end:
   * resolves the engine, constructs (or selects) the Automation API
   * workspace/stack against the operator's S3 backend via
   * {@link PulumiWorkspaceService.getOrCreateStack}, explicitly installs the
   * pinned `@pulumi/aws` provider plugin, then runs a real (if inert)
   * `pulumi refresh` against the brand-new, zero-resource stack to prove the
   * whole round trip — engine, backend, credentials, and plugin — works.
   *
   * @remarks
   * This runs before any `DeploymentConfig` has ever been written (the
   * wizard's bootstrap step only provisions S3 buckets; game servers are
   * configured later from the dashboard), so `program` here is
   * {@link noOpProgram} — an inert, zero-resource {@link PulumiFn} — rather
   * than a real infra program. Because it registers zero resources, nothing
   * would implicitly trigger an `aws` provider plugin download the way a
   * real `preview`/`up`/`destroy` does, so the `'plugins'` phase here is a
   * real, explicit `workspace.installPlugin(...)` call rather than an
   * approximation, using the version read from `@pulumi/aws`'s own
   * installed `package.json` (see {@link resolveAwsProviderVersion}) so it
   * can never drift from what a real deployment would install.
   *
   * Rethrows every failure as {@link PulumiStackInitializationError}, tagged
   * with the phase that failed: `'engine'` for anything
   * {@link classifyGetOrCreateStackFailure} attributes to at-or-before
   * `engine.resolve()` (including a missing state bucket/region, checked
   * directly before `getOrCreateStack` is called), `'operation'` if
   * `getOrCreateStack` fails after the engine resolved (a bad backend URL,
   * a stale bucket), or `'plugins'`/`'operation'` for a failure inside the
   * respective step directly.
   *
   * `stack.refresh()`, unlike `preview()`, does take the DIY backend lock, so
   * it records lock ownership immediately before calling it and runs through
   * the same escalating-cancellation, leaked-promise and lock-classification
   * wrappers as `up`/`destroy`: a provable own-orphan lock is cleared and the
   * refresh retried once, any other conflict surfaces as
   * {@link PulumiUnrecognizedLockError} (the cause of the thrown
   * `'operation'` {@link PulumiStackInitializationError}). The ownership
   * record is kept when the refresh is escalated.
   *
   * When `getOrCreateStack` fails after the engine phase ended, an
   * `'operation'` start/end pair is reported before throwing so the wizard
   * marks the right row.
   *
   * Refuses to start while {@link operationInFlight} is set — this method
   * touches the same shared local `workDir`/`Pulumi.<stack>.yaml` that
   * `preview`/`apply`/`destroy`/`confirmRollback` do. See
   * {@link stackInitInFlight} for why this method's own busy state is a
   * separate flag rather than a fifth {@link operationInFlight} value.
   *
   * @param onPhase - Optional progress callback; receives a `'start'`/`'end'`
   *   pair for every phase actually reached, in order. A phase never
   *   reached never fires.
   * @param signal - Optional cancellation signal; aborting it sends
   *   `SIGINT` to the `refresh` engine call through the same escalating
   *   wrapper `up`/`destroy` use.
   * @throws {@link PulumiOperationInFlightError} if `preview`/`apply`/
   *   `destroy`/`confirmRollback` is already running.
   * @throws `Error` if this method is already running (reentrancy guard).
   * @throws {@link PulumiStackInitializationError} for every other failure —
   *   see "Error attribution" above.
   */
  async initializeStack(onPhase?: PulumiPhaseCallback, signal?: AbortSignal): Promise<void> {
    this.activeOperations += 1;
    try {
      await this.initializeStackOperation(onPhase, signal);
    } finally {
      this.releaseOperation();
    }
  }

  /** The body of {@link initializeStack}, split out so the public method can track it for {@link whenIdle}. */
  private async initializeStackOperation(onPhase?: PulumiPhaseCallback, signal?: AbortSignal): Promise<void> {
    logger.debug('PulumiService.initializeStack: initializing pulumi stack');
    signal = this.withShutdownSignal(signal);
    if (this.operationInFlight) {
      throw new PulumiOperationInFlightError(this.operationInFlight);
    }
    if (this.stackInitInFlight) {
      throw new Error(
        'PulumiService.initializeStack() is already running; wait for it to finish before calling it again.',
      );
    }
    this.stackInitInFlight = true;
    try {
      const stateBucket = this.store.get('bootstrap')?.stateBucket;
      const stateBucketRegion = this.store.get('aws')?.region;
      if (!stateBucket || !stateBucketRegion) {
        throw new PulumiStackInitializationError(
          'engine',
          new Error(
            'Cannot initialize the Pulumi stack: the state bucket / AWS region has not been ' +
              'configured yet. Complete the bootstrap step before continuing.',
          ),
        );
      }
      let stack: Stack;
      try {
        stack = await this.workspace.getOrCreateStack({
          program: PulumiService.noOpProgram,
          stateBucket,
          stateBucketRegion,
          backendReady: true,
          onPhase,
        });
      } catch (err) {
        logger.error('PulumiService.initializeStack: getOrCreateStack failed', {
          error: errMessage(err),
        });
        const phase = PulumiService.classifyGetOrCreateStackFailure(err);
        if (phase === 'operation') {
          // The engine phase already ended; give the wizard an `operation` row to mark failed.
          onPhase?.('operation', 'start');
          onPhase?.('operation', 'end');
        }
        throw new PulumiStackInitializationError(phase, err);
      }

      onPhase?.('plugins', 'start');
      try {
        await stack.workspace.installPlugin('aws', PulumiService.resolveAwsProviderVersion(), 'resource');
      } catch (err) {
        logger.error('PulumiService.initializeStack: installPlugin("aws") failed', {
          error: errMessage(err),
        });
        throw new PulumiStackInitializationError('plugins', err);
      } finally {
        onPhase?.('plugins', 'end');
      }

      onPhase?.('operation', 'start');
      const lockAttemptId = this.store.recordPulumiLockAttempt(PULUMI_STACK_NAME);
      let escalated = false;
      try {
        await runWithEscalatingCancellation(
          (innerSignal) =>
            runTreatingLeakedPromiseAsSuccess(
              () =>
                this.runWithOwnOrphanLockRecovery(stack, 'refresh', {}, innerSignal, async () => {
                  await stack.refresh({ signal: innerSignal });
                }),
              async () => undefined,
            ),
          signal,
          { onEscalate: () => { escalated = true; } },
        );
      } catch (err) {
        logger.error('PulumiService.initializeStack: stack.refresh() failed', {
          error: errMessage(err),
        });
        throw new PulumiStackInitializationError('operation', err);
      } finally {
        // An escalated refresh may still hold the lock; keep its ownership record as reclaim evidence.
        if (!escalated) this.store.clearPulumiLockAttempt(lockAttemptId);
        onPhase?.('operation', 'end');
      }
    } finally {
      this.stackInitInFlight = false;
    }
  }

  // @spec IAC-ENGINE-LOCK-004, IAC-ENGINE-LOCK-005, IAC-ENGINE-LOCK-010
  /**
   * Runs a lock-taking engine call and, when it hits a backend lock conflict,
   * either clears a provable own-orphan with `stack.cancel()` and retries the
   * call once, or throws {@link PulumiUnrecognizedLockError} so the operator
   * confirms before anything is cleared. Shared by `up`, `destroy` and the
   * stack-init `refresh` so all three classify identically.
   *
   * @typeParam T - The engine call's result type.
   * @param stack - The stack whose lock may be cleared.
   * @param label - Operation name used in the reclaim log line.
   * @param logContext - Extra identifiers to log when a lock is reclaimed.
   * @param signal - The operation's abort signal; once aborted no reclaim or retry is attempted, because Pulumi only
   *   wires an abort listener at call time and a retry started with an already-aborted signal would never be interrupted.
   * @param call - The engine call; invoked a second time after a reclaim.
   * @throws {@link PulumiOperationAbortedError} if the signal aborted before the retry could start.
   * @throws {@link PulumiUnrecognizedLockError} if a lock conflict cannot be proven to be this installation's orphan.
   */
  private async runWithOwnOrphanLockRecovery<T>(
    stack: Stack,
    label: string,
    logContext: Record<string, unknown>,
    signal: AbortSignal,
    call: () => Promise<T>,
  ): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (!isStackLockConflict(err)) {
        throw err;
      }
      if (signal.aborted) {
        throw err;
      }
      const classification = classifyStackLockConflict(err, this.store, PULUMI_STACK_NAME);
      if (classification.kind === 'reclaimable-own-orphan') {
        logger.warn(
          `pulumi ${label}: backend lock is a provable orphan of this installation's own prior run — ` +
            `clearing it via stack.cancel() and retrying the ${label} once`,
          { ...logContext, locks: classification.locks },
        );
        await stack.cancel();
        if (signal.aborted) {
          throw new PulumiOperationAbortedError(err);
        }
        return await call();
      }
      throw new PulumiUnrecognizedLockError(
        PULUMI_STACK_NAME,
        classification.kind === 'requires-confirmation' ? classification.locks : [],
      );
    }
  }

  /**
   * Inert, zero-resource {@link PulumiFn} {@link initializeStack} passes to
   * `getOrCreateStack` — see that method's own TSDoc ("Why this exists, and
   * why its `program` is inert") for why a real
   * `createInfraProgram(deploymentConfig, ...)` program cannot be built yet
   * at the point in the first-run wizard this method runs. Registers zero
   * resources and returns no outputs; never actually invoked by anything
   * `initializeStack` calls (`getOrCreateStack`'s stack-init/stack-select
   * path never runs the program, and neither does `workspace.installPlugin`)
   * — `stack.refresh()` is the one call in this
   * method that WOULD invoke it, and does, but against an empty checkpoint
   * evaluating this program is a no-op.
   */
  private static readonly noOpProgram: PulumiFn = async () => {};

  /**
   * Resolves the exact `@pulumi/aws` provider version {@link initializeStack}
   * explicitly installs for its 'plugins' phase — read directly from
   * `@pulumi/aws`'s own installed `package.json` (via `createRequire`,
   * mirroring `PulumiWorkspaceService.resolveUserDataPath`'s identical
   * externalized-CJS-import pattern — `@pulumi/aws` is externalized in
   * `electron.vite.config.ts` exactly like `@pulumi/pulumi`, so it is always
   * loaded from `node_modules` at runtime, never bundled) rather than a
   * hand-maintained literal, so a future `@pulumi/aws` version bump in
   * `package.json` can never drift out of sync with what this install
   * targets. This is the SAME version `createInfraProgram`'s real resource
   * declarations resolve via `@pulumi/aws`'s own `resourceOptsDefaults()`
   * (`utilities.js`), so the plugin this explicitly installs is the plugin a
   * genuine `preview()`/`up()` against a populated `DeploymentConfig` would
   * themselves lazily request anyway.
   */
  private static resolveAwsProviderVersion(): string {
    const _require = createRequire(import.meta.url);
    const { version } = _require('@pulumi/aws/package.json') as { version: string };
    return version;
  }

  /**
   * Best-effort structured fallback for {@link ChangeSummary} when the
   * Automation API's `onEvent` stream never delivered a `summaryEvent`
   * before this operation's promise resolved.
   *
   * @remarks
   * Real race in the installed `@pulumi/pulumi` SDK: for Pulumi CLI versions
   * newer than `3.205.0`, engine events stream over gRPC (`EventsServer`,
   * `node_modules/@pulumi/pulumi/automation/stack.js:118-138`) rather than a
   * tailed file, and `up()`/`preview()`/`destroy()`'s own `finally` block
   * calls `server.forceShutdown()` unconditionally
   * (`node_modules/@pulumi/pulumi/automation/stack.js:1440`) without
   * awaiting any in-flight message drain — unlike the older file-tailing
   * path, whose `logPromise` that same `finally` block does await. Since the
   * final `summaryEvent` is the very last message the CLI sends before
   * exiting, it can be torn down mid-flight and silently dropped: no error,
   * no exception, just an operation that fully succeeded while
   * `capturedChangeSummary` stays `{}`.
   *
   * Falls back to `stack.history()` — Pulumi's own persisted update record,
   * a genuinely structured source, never scraped CLI text — preserving
   * {@link ChangeSummary}'s "never derived by parsing streamed CLI output
   * text" invariant. Returns `captured` unchanged whenever it already has
   * data, or when the fallback can't confidently attribute the most recent
   * history entry to this run: empty history, a `kind` mismatch, a `result`
   * other than `'succeeded'`, or a `startTime` older than `operationStart`
   * (beyond {@link CHANGE_SUMMARY_FALLBACK_CLOCK_SKEW_MS} tolerance) — the
   * last two guard against a stale or failed prior run of the same `kind`
   * being misattributed to the operation that just completed.
   *
   * @param stack - The Automation API `Stack` the operation just ran against.
   * @param captured - The `capturedChangeSummary` the operation's `onEvent`
   *   handler observed (possibly empty).
   * @param expectedKind - The `UpdateKind` this operation performed —
   *   `stack.history()`'s most recent entry must match this to be trusted.
   * @param operationStart - The `Date` this operation began — the history
   *   entry's `startTime` must be no earlier than this to be trusted.
   * @returns `captured` if non-empty; otherwise the matching history entry's
   *   `resourceChanges`, or `captured` again if none was found.
   */
  private async resolveChangeSummaryFallback(
    stack: Stack,
    captured: ChangeSummary,
    expectedKind: UpdateKind,
    operationStart: Date,
  ): Promise<ChangeSummary> {
    if (PulumiService.hasChangeSummaryData(captured)) {
      return captured;
    }
    try {
      const [mostRecent] = await stack.history(1);
      if (
        mostRecent?.kind === expectedKind &&
        mostRecent.result === 'succeeded' &&
        mostRecent.startTime.getTime() >= operationStart.getTime() - CHANGE_SUMMARY_FALLBACK_CLOCK_SKEW_MS &&
        mostRecent.resourceChanges &&
        PulumiService.hasChangeSummaryData(mostRecent.resourceChanges)
      ) {
        return mostRecent.resourceChanges;
      }
    } catch (err) {
      logger.warn('pulumi: stack.history() fallback for changeSummary failed', {
        error: errMessage(err),
      });
    }
    return captured;
  }

  /**
   * Whether a `ChangeSummary`/`resourceChanges` object represents a genuine
   * captured summary rather than a dropped event — distinguishes a
   * confirmed zero-change result (e.g. `{ same: 0 }`) from an empty `{}`
   * with no keys at all, which is what a missed `summaryEvent` produces.
   *
   * @param summary - The change summary to check.
   * @returns `true` if `summary` has at least one key.
   */
  private static hasChangeSummaryData(summary: ChangeSummary): boolean {
    return Object.keys(summary).length > 0;
  }

  /**
   * Classifies a failure thrown by `getOrCreateStack` inside
   * {@link initializeStack} as either the `'engine'` or `'operation'` phase
   * — see that method's own TSDoc, "Error attribution", for the two cases
   * this distinguishes.
   *
   * Deliberately does NOT infer this from the `onPhase` callback's own
   * `('engine', 'end')` event: `PulumiEngineService.resolve` fires
   * `('engine', 'end')` on BOTH its success and rejection paths (see that
   * method's own TSDoc, "reporting is per-call... whether it settles by
   * resolving... or by rejecting"), so "engine reported `'end'`" is not the
   * same as "engine resolution succeeded" — inferring the phase from that
   * event would mis-tag a genuine engine-download failure as `'operation'`,
   * directly contradicting the phase checklist the renderer shows alongside
   * the error (which correctly marks 'engine' as the one that failed, since
   * it derives its own attribution from
   * which phase's `'start'` never got a matching successful `'end'`).
   *
   * Classifies by the THROWN ERROR'S OWN TYPE instead, which is unambiguous
   * regardless of event timing — verified against
   * `PulumiWorkspaceService.getOrCreateStack`'s actual control flow
   * (`PulumiWorkspaceService.ts`): every pre-engine-or-engine failure is one
   * of exactly five typed errors — `PulumiCredentialsNotConfiguredError` and
   * `AwsPastedCredentialDecryptError` (both resolved/thrown before or without
   * ever needing a genuine `LocalWorkspace.createOrSelectStack`/
   * `Stack.createOrSelect` round-trip against the backend — see below), or
   * one of `PulumiEngineNetworkError`/`PulumiEngineIntegrityError`/
   * `PulumiEngineCacheWriteError` (thrown BY `engine.resolve()` itself,
   * propagated unwrapped — `getOrCreateStack` does not try/catch that
   * call). Anything else can only have come from the LATER
   * `Stack.createOrSelect` call (a bad backend URL, a stale bucket, or that
   * call's own `PulumiBackendNotBootstrappedError` backstop-reclassification)
   * — i.e. `engine.resolve()` already succeeded by the time the failure
   * happened, so it's an `'operation'` failure in this method's 3-phase UI
   * framing.
   *
   * `AwsPastedCredentialDecryptError` belongs in this pre-engine list too:
   * `resolveCredentialEnvVars` → `resolveAwsCredentialSource` →
   * `ElectronStoreService.getPastedCredentials` → `SafeStorageService.decrypt`
   * can throw Electron's own raw decrypt error on a corrupt/foreign
   * pasted-credentials ciphertext blob, and `awsCredentialSource.ts` wraps
   * that in this typed class — credential resolution happens strictly
   * before `engine.resolve()` (see `getOrCreateStack`'s own body), so it is
   * genuinely a pre-engine failure.
   */
  private static classifyGetOrCreateStackFailure(err: unknown): 'engine' | 'operation' {
    const isPreEngineOrEngineFailure =
      err instanceof PulumiCredentialsNotConfiguredError ||
      err instanceof AwsPastedCredentialDecryptError ||
      err instanceof PulumiEngineNetworkError ||
      err instanceof PulumiEngineIntegrityError ||
      err instanceof PulumiEngineCacheWriteError;
    return isPreEngineOrEngineFailure ? 'engine' : 'operation';
  }

  // @spec IAC-ENGINE-REDACT-005
  /**
   * Collects the redactable environment values out of a `gameServers` map, whether it came from the stored
   * configuration or from the `appliedGameServers` stack output.
   *
   * @remarks
   * A value shorter than {@link MIN_REDACTABLE_ENV_VALUE_LENGTH} (including an empty one) is skipped, because a 1-3
   * character value recurs in unrelated engine output and would shred it. Output is redacted one line at a time, so a
   * multi-line value also contributes each of its lines on its own; the whole value is kept for multi-line error text.
   * @param gameServers - A `gameServers`-shaped map; `undefined`, non-object or malformed input contributes nothing.
   * @returns The distinct, sufficiently long values.
   */
  private static redactionValuesFromGameServers(gameServers: unknown): Set<string> {
    const values = new Set<string>();
    if (!gameServers || typeof gameServers !== 'object') return values;
    for (const game of Object.values(gameServers as Record<string, Pick<GameServerConfig, 'environment'> | null>)) {
      const environment = game?.environment;
      if (!Array.isArray(environment)) continue;
      for (const entry of environment) {
        const value: unknown = entry?.value;
        if (typeof value !== 'string') continue;
        for (const candidate of [value, ...value.split(/\r?\n/)]) {
          if (candidate.length >= MIN_REDACTABLE_ENV_VALUE_LENGTH) values.add(candidate);
        }
      }
    }
    return values;
  }

  // @spec IAC-ENGINE-REDACT-001
  /**
   * Replaces every occurrence of every value in `redactedValues` within
   * `line` with {@link ENV_REDACTION_PLACEHOLDER}.
   *
   * @remarks
   * This is the only guard between an operator's plaintext container
   * environment values (e.g. an RCON password or API key set on a game
   * server) and the persisted `pulumi.log` / streamed run output — Pulumi's
   * own console output legitimately prints stack outputs, which include
   * {@link DeploymentConfig.gameServers}' `environment` values verbatim via
   * `appliedGameServers` (`program.ts`). This deliberately redacts ALL
   * values unconditionally rather than only ones an operator marks
   * sensitive — `GameServerConfig` has no per-key sensitivity marker today.
   * The set iterates longest-first (see {@link PulumiService.loadRedactionSet}) so that a shorter value which happens
   * to be a substring of a longer one (e.g. `abcd` inside `abcd-secret`)
   * cannot redact the longer value's prefix and leave its suffix exposed in
   * the output.
   * @param line - A single streamed line of Pulumi stdout/stderr.
   * @param redactedValues - The longest-first value set built by {@link PulumiService.loadRedactionSet}.
   * @returns `line` with every redacted value replaced.
   */
  private static redactEnvironmentValues(line: string, redactedValues: Set<string>): string {
    let redacted = line;
    for (const value of redactedValues) {
      if (redacted.includes(value)) redacted = redacted.split(value).join(ENV_REDACTION_PLACEHOLDER);
    }
    return redacted;
  }

  // @spec IAC-ENGINE-REDACT-001, IAC-ENGINE-REDACT-002
  /**
   * Renders an engine failure as text with every redacted value scrubbed. The Automation API's `CommandError` embeds
   * the command's raw stdout and stderr in its message, so the raw error must never reach a log line or an IPC reply.
   *
   * @param cause - The error the engine call threw.
   * @param redactedValues - The operation's redaction set.
   * @returns The scrubbed message.
   */
  private static redactedErrorMessage(cause: unknown, redactedValues: Set<string>): string {
    return PulumiService.redactEnvironmentValues(errMessage(cause), redactedValues);
  }

  // @spec IAC-RUN-GATE-002, IAC-RUN-REC-007, IAC-RUN-LOCK-007
  // @spec IAC-ENGINE-LOCK-009
  /**
   * Runs `pulumi preview` against the current deployment configuration,
   * yielding a {@link PulumiRunChunk} per line of stdout/stderr as the
   * operation produces it, and resolving to a {@link PulumiPreviewResult}
   * once it settles.
   *
   * A thin lock-owning wrapper around {@link previewCore}, which does the
   * actual plan work (streaming, hashing, persistence, cancellation — see
   * its own TSDoc). This method does exactly two things: refuse if
   * {@link operationInFlight} is already set, then set it to `'preview'` for
   * the duration of the delegated call. The split exists so
   * {@link confirmRollback} can run the SAME plan logic under a lock it
   * already acquired itself (`'rollback'`, not `'preview'`) — without it,
   * `confirmRollback` calling this method directly would either refuse
   * itself (seeing the lock it's already holding) or leave two independent
   * owners of {@link operationInFlight} racing to clear it.
   *
   * @param configVersionId - The deployment-config object's S3 version id
   *   this preview is expected to run against, if the caller has one. When
   *   supplied and it no longer matches the configuration object's current
   *   head version, throws before any Pulumi call is made.
   * @param signal - Optional cancellation signal.
   * @param preMintedRunId - Optional caller-minted `runId` — must match
   *   {@link RUN_ID_PATTERN}.
   * @param rolledBackFrom - The `runId` of the `apply` run this preview is
   *   re-planning after a rollback — passed through to the persisted run
   *   record unchanged.
   * @throws A descriptive `Error` if another `preview`/`up`/`destroy` is
   *   already in flight on this instance, or if `preMintedRunId` doesn't
   *   match {@link RUN_ID_PATTERN}.
   * @throws See {@link previewCore} for the full set of failure modes
   *   (config staleness, engine failures, hashing, persistence).
   */
  async *preview(
    configVersionId?: string,
    signal?: AbortSignal,
    preMintedRunId?: string,
    rolledBackFrom?: string,
  ): AsyncGenerator<PulumiRunChunk, PulumiPreviewResult | undefined> {
    return yield* this.trackOperation(this.previewOperation(configVersionId, signal, preMintedRunId, rolledBackFrom));
  }

  /** The body of {@link preview}, split out so the public method can track it for {@link whenIdle}. */
  private async *previewOperation(
    configVersionId?: string,
    signal?: AbortSignal,
    preMintedRunId?: string,
    rolledBackFrom?: string,
  ): AsyncGenerator<PulumiRunChunk, PulumiPreviewResult | undefined> {
    logger.debug('PulumiService.preview: starting pulumi preview', { preMintedRunId });
    if (this.operationInFlight) {
      throw new Error(
        `PulumiService.preview() cannot run while ${this.operationInFlight}() is already ` +
          'running; wait for it to finish before calling preview() again.',
      );
    }
    this.assertStackInitNotInFlight('preview');
    if (preMintedRunId !== undefined) {
      PulumiService.assertValidRunId(preMintedRunId);
    }
    this.operationInFlight = 'preview';
    try {
      return yield* this.previewCore(configVersionId, signal, preMintedRunId, rolledBackFrom);
    } finally {
      this.operationInFlight = null;
    }
  }

  /**
   * The actual `pulumi preview` operation {@link preview} runs.
   *
   * Split out from {@link preview} so {@link confirmRollback} can run this
   * SAME logic while it, not this method, owns {@link operationInFlight}
   * (acquired as `'rollback'` before the historic configuration is restored,
   * held across the restore AND this call). This method therefore does NOT
   * touch {@link operationInFlight} at all — neither the busy check nor the
   * set/clear — trusting whichever caller invoked it to have already
   * claimed it and to release it once this generator has fully settled.
   * Never call this method without {@link operationInFlight} already set by
   * the caller. `preMintedRunId` validation is likewise the caller's
   * responsibility (mirrors `apply()`/`destroy()`'s pattern).
   *
   * @remarks
   * **Does not take the DIY backend lock.** Verified against the Pulumi CLI's
   * Go source: `diyBackend.Preview` calls straight into `b.apply` with no
   * `Lock`/`Unlock` around it, unlike `Update`/`Import`/`Refresh`/`Destroy`.
   * So `preview` never observes or reports a conflicting lock, and
   * deliberately does not wire `PulumiLockRecovery` or
   * `ElectronStoreService.recordPulumiLockAttempt` — there's nothing here
   * for them to guard. `apply`'s `up` path does need that wiring, since
   * `Update` genuinely takes the lock.
   *
   * On the SDK's leaked-promise recovery path (see `PulumiLeakedPromise.ts`),
   * `recoverResult` needs to re-read nothing: it synthesizes
   * `{ stdout: '', stderr: '', changeSummary }` from the `changeSummary`
   * this method already captured via `onEvent` — the same event the SDK's
   * own internal capture uses, just no longer reachable once the leak-check
   * throw replaces its `return`. `stdout`/`stderr` are left empty because
   * this method never reads the SDK's buffered strings anyway; the chunk
   * loop below already captured and yielded every line via `onOutput`/
   * `onError` as it streamed.
   *
   * The plan artifact's `manifest.version` (`"v3.255.0"`, with a `v` prefix)
   * is stripped by {@link readEngineVersionFromPlanArtifact} before storage,
   * so {@link PulumiPreviewResult.engineVersion} is directly comparable via
   * `===` against `PulumiEngineService.getResolvedVersion()`'s un-prefixed
   * form. It's stored as a field separate from {@link planHash} (not folded
   * into it) so `apply` can distinguish "the plan or config changed" from
   * "only the engine was upgraded" and report the latter with its own
   * specific error.
   *
   * The whole `stack.preview()` call is wrapped in
   * {@link runWithEscalatingCancellation}, which forwards a signal into
   * `PreviewOptions.signal` and escalates to a forced termination if the
   * operation doesn't settle in time. The signal actually forwarded is an
   * internal `AbortController` this method owns (chained one-way from the
   * caller's `signal`), not `signal` directly — so a force-closed generator
   * (consumer `break`/`.return()`/`.throw()`, independent of `signal`) still
   * has something to cancel: the outer `finally` aborts this controller and
   * AWAITS the resulting settlement before clearing {@link operationInFlight},
   * so a torn-down consumer can never leave the CLI subprocess running
   * unsupervised while this instance reports itself free for a new
   * operation. No `onEscalate` hook — there's no backend lock here to
   * forcefully clear.
   *
   * The `signal`-forwarding listener is named (not an inline anonymous
   * handler) with `{ once: true }`, plus an unconditional
   * `removeEventListener` in the outer `finally` — mirroring `apply`/
   * `destroy`'s identical fix — so a caller reusing one long-lived
   * `AbortSignal` across many `preview`/`confirmRollback` calls doesn't
   * accumulate one listener per call.
   */
  private async *previewCore(
    configVersionId?: string,
    signal?: AbortSignal,
    preMintedRunId?: string,
    rolledBackFrom?: string,
  ): AsyncGenerator<PulumiRunChunk, PulumiPreviewResult | undefined> {
    // Hoisted so a force-closed generator's outer `finally` can still see these after unwinding past `writeRunRecord`.
    let runId: string | undefined;
    let startedAt: string | undefined;
    let runRecordWritten = false;
    // Accumulates every yielded chunk's `line` so the full transcript can be
    // written to `<runsDir>/<runId>/pulumi.log` in a single `writeFileSync`
    // once the operation has settled.
    const logLines: string[] = [];
    // Hoisted (not declared inside the try block) so the outer `finally` can abort AND await a still-running
    // `stack.preview()` call on force-close — see TSDoc's "cancellation" paragraph.
    const internalController = new AbortController();
    const onAbort = (): void => internalController.abort();
    this.linkShutdownSignal(internalController, onAbort);
    if (signal) {
      if (signal.aborted) {
        internalController.abort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    // Stays undefined if an early guard (bucket not configured, stale config version, etc.) returns/throws first.
    let operationPromise: Promise<PreviewResult> | undefined;
    // Bounded wait even for a wedged engine — runWithEscalatingCancellation enforces its own timeout.
    let operationSettled = false;
    try {
      if (internalController.signal.aborted) {
        // Already aborted before we even started — end the generator
        // cleanly without touching Pulumi at all, mirroring plan()'s
        // identical pre-spawn guard.
        return undefined;
      }

      // Register the active-run buffer before the pre-spawn awaits so an early `streamRunOutput()` subscriber finds it.
      runId = preMintedRunId ?? randomUUID();
      this.beginActiveRun(runId);

      const bucket = this.getConfigurationBucket();
      if (!bucket) {
        throw new Error(
          'Cannot read deployment configuration for pulumi preview: no configuration bucket is configured. ' +
            'Finish the setup wizard before previewing.',
        );
      }

      const key = CONFIGURATION_OBJECT_KEY;
      const versions = await this.getRemoteFileStore().listVersions(key);
      const head = versions[0];
      if (!head) {
        throw new Error(`Configuration object "${key}" not found in S3 bucket "${bucket}".`);
      }
      if (configVersionId && head.versionId !== configVersionId) {
        throw new Error(
          `Configuration object "${key}" in S3 bucket "${bucket}" is stale for this preview: expected version ` +
            `"${configVersionId}" to still be the current head, but the head version is now ` +
            `"${head.versionId}". Refresh the configuration before previewing.`,
        );
      }
      const deploymentConfig = await this.readConfigurationObject();
      // Always defined by the time `startedAt` is set below, so it's safe to record on every outcome.
      const observedConfigVersionId = head.versionId;

      if (internalController.signal.aborted) {
        // Aborted while reading the configuration — end cleanly before ever
        // touching Pulumi.
        return undefined;
      }

      const stateBucket = this.store.get('bootstrap')?.stateBucket;
      const stateBucketRegion = this.store.get('aws')?.region;
      if (!stateBucket || !stateBucketRegion) {
        throw new Error(
          'Cannot run pulumi preview: the state bucket / AWS region has not been configured yet. ' +
            'Complete the bootstrap step before previewing.',
        );
      }
      const stack = await this.workspace.getOrCreateStack({
        program: createInfraProgram(PulumiService.withInstallRegion(deploymentConfig, stateBucketRegion), { lambdaBundlesDir: this.getLambdaBundlesDir() }),
        stateBucket,
        stateBucketRegion,
        backendReady: true,
      });
      const redactedEnvironmentValues = await this.loadRedactionSet(stack, deploymentConfig);

      if (internalController.signal.aborted) {
        // Aborted while resolving the workspace/engine — end cleanly before
        // calling stack.preview().
        return undefined;
      }

      const runDir = join(this.getRunsDir(), runId);
      mkdirSync(runDir, { recursive: true });
      const artifactPath = join(runDir, `${runId}.plan.json`);

      // --- Chunk-streaming setup (ported from spawnAndStream's algorithm — see this method's TSDoc) ---
      const buffers: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' };
      const queue: PulumiRunChunk[] = [];
      let wake: (() => void) | null = null;

      const notify = (): void => {
        wake?.();
        wake = null;
      };
      const push = (chunk: PulumiRunChunk): void => {
        // Redact operator-set environment values before this chunk reaches
        // any sink (recordRunChunk, the persisted pulumi.log, or a live
        // streamRunOutput subscriber) — see redactEnvironmentValues's TSDoc.
        queue.push({ ...chunk, line: PulumiService.redactEnvironmentValues(chunk.line, redactedEnvironmentValues) });
        notify();
      };
      const handleData = (stream: 'stdout' | 'stderr', data: string): void => {
        buffers[stream] += data;
        const lines = buffers[stream].split(/\r?\n/);
        buffers[stream] = lines.pop() ?? '';
        for (const line of lines) {
          push({ stream, line });
        }
      };

      let capturedChangeSummary: ChangeSummary = {};
      const onOutput = (out: string): void => handleData('stdout', out);
      const onError = (err: string): void => handleData('stderr', err);
      const onEvent = (event: EngineEvent): void => {
        if (event.summaryEvent) {
          // See this method's TSDoc "Structured changeSummary" section for
          // why this is captured independently of PreviewResult.changeSummary.
          capturedChangeSummary = event.summaryEvent.resourceChanges;
        }
      };

      // Captured immediately before the operation is invoked, mirroring plan()'s `startedAt` placement.
      startedAt = new Date().toISOString();

      operationPromise = runWithEscalatingCancellation(
        (innerSignal) =>
          runTreatingLeakedPromiseAsSuccess(
            () => stack.preview({ plan: artifactPath, onOutput, onError, onEvent, signal: innerSignal }),
            // See this method's TSDoc "Leaked-promise recoverResult" section
            // for why nothing needs re-reading here.
            () => Promise.resolve<PreviewResult>({ stdout: '', stderr: '', changeSummary: capturedChangeSummary }),
          ),
        internalController.signal,
      );

      // Mirrors spawnAndStream's `child.on('close', ...)`; attached to both resolve and reject so no special-casing.
      const onOperationSettled = (): void => {
        for (const stream of ['stdout', 'stderr'] as const) {
          if (buffers[stream].length > 0) {
            push({ stream, line: buffers[stream] });
            buffers[stream] = '';
          }
        }
        operationSettled = true;
        notify();
      };
      operationPromise.then(onOperationSettled, onOperationSettled);

      // Drain loop — identical shape to spawnAndStream's, driven by
      // `operationSettled` instead of `closed`.
      while (true) {
        if (queue.length > 0) {
          const chunk = queue.shift()!;
          logLines.push(chunk.line);
          this.recordRunChunk(runId, chunk);
          yield chunk;
          continue;
        }
        if (operationSettled) {
          break;
        }
        await new Promise<void>((resolveWait) => {
          wake = resolveWait;
        });
      }

      let previewError: unknown;
      try {
        await operationPromise;
      } catch (err) {
        previewError = err;
      }

      const wasAborted =
        previewError instanceof PulumiOperationNotStartedError ||
        previewError instanceof PulumiOperationAbortedError ||
        previewError instanceof PulumiOperationEscalatedError;

      if (!wasAborted && !previewError) {
        capturedChangeSummary = await this.resolveChangeSummaryFallback(
          stack,
          capturedChangeSummary,
          'preview',
          new Date(startedAt),
        );
      }

      // Mirrors plan()'s `computePlanHash` call site — a post-success read failure is caught into a typed error.
      let planHash: string | undefined;
      let engineVersion: string | undefined;
      let planHashError: PulumiPlanHashError | undefined;
      if (!wasAborted && !previewError) {
        try {
          engineVersion = this.readEngineVersionFromPlanArtifact(artifactPath);
          planHash = this.computePlanHash(artifactPath, observedConfigVersionId);
        } catch (err) {
          planHashError = new PulumiPlanHashError(runId, artifactPath, err);
        }
      }

      const outcome: PulumiPreviewOutcome = wasAborted
        ? { kind: 'aborted' }
        : previewError
          ? { kind: 'failed', error: new PulumiPreviewError(PulumiService.redactedErrorMessage(previewError, redactedEnvironmentValues)) }
          : planHashError
            ? { kind: 'failed', error: planHashError }
            : {
                kind: 'success',
                result: {
                  runId,
                  artifactPath,
                  changeSummary: capturedChangeSummary,
                  planHash: planHash!,
                  engineVersion: engineVersion!,
                },
              };

      if (outcome.kind === 'failed') {
        logger.error('pulumi preview: operation failed', {
          runId,
          error: outcome.error.message,
        });
      }

      runRecordWritten = true;
      this.writeRunLog(runId, logLines);
      this.endActiveRun(runId);

      const completedAt = new Date().toISOString();
      const exitCode = outcome.kind === 'aborted' ? null : outcome.kind === 'success' ? 0 : 1;
      const resultChangeSummary = outcome.kind === 'success' ? outcome.result.changeSummary : undefined;
      const resultPlanHash = outcome.kind === 'success' ? outcome.result.planHash : undefined;
      const resultEngineVersion = outcome.kind === 'success' ? outcome.result.engineVersion : undefined;

      try {
        this.writeRunRecord(
          runId,
          'plan',
          startedAt,
          completedAt,
          exitCode,
          observedConfigVersionId,
          resultPlanHash,
          rolledBackFrom,
          resultChangeSummary,
          resultEngineVersion,
        );
      } catch (err) {
        throw new PulumiRunPersistError(runId, PulumiService.toOperationOutcome(outcome), err);
      }
      await this.persistRunRecord(
        runId,
        'plan',
        startedAt,
        completedAt,
        exitCode,
        observedConfigVersionId,
        resultPlanHash,
        rolledBackFrom,
        resultChangeSummary,
        resultEngineVersion,
      );

      if (outcome.kind === 'aborted') {
        return undefined;
      }
      if (outcome.kind === 'success') {
        return outcome.result;
      }
      throw outcome.error;
    } finally {
      // Unconditional detach — `{ once: true }` alone leaks a listener across long-lived signal reuse; see TSDoc.
      signal?.removeEventListener('abort', onAbort);
      this.shutdownController.signal.removeEventListener('abort', onAbort);

      // Force-closed generator with the operation still running: abort and AWAIT settlement before clearing
      // operationInFlight below, else a new preview/up/destroy could race the still-live shared workDir — see TSDoc.
      if (operationPromise && !operationSettled) {
        internalController.abort();
        // Outcome is irrelevant here — only settlement matters, since the generator is already tearing down.
        await operationPromise.catch(() => {});
      }

      if (runId !== undefined) {
        this.endActiveRun(runId);
      }
      if (runId !== undefined && startedAt !== undefined && !runRecordWritten) {
        logger.warn('pulumi preview cancelled — generator force-closed while running', { runId });
        this.writeRunLog(runId, logLines);
        const completedAt = new Date().toISOString();
        // `observedConfigVersionId` is block-scoped inside the `try` above and unreachable here; use the caller's.
        try {
          this.writeRunRecord(runId, 'plan', startedAt, completedAt, null, configVersionId, undefined, rolledBackFrom);
        } catch {
          // Nothing meaningful to do with a persistence failure while already tearing down.
        }
        await this.persistRunRecord(runId, 'plan', startedAt, completedAt, null, configVersionId, undefined, rolledBackFrom);
      }
      // operationInFlight is deliberately NOT cleared here — the caller (preview/confirmRollback) owns it; see TSDoc.
    }
  }

  // @spec IAC-RUN-PART-004
  /**
   * Reads the newest run record for `planRunId` and validates it as an approved, unexpired, hash-matching plan
   * (apply gate steps 1-5).
   *
   * A record of kind `apply` with `partialApply: true` means an earlier attempt already reached the pre-flight marker
   * for this plan, so retry safety cannot be assumed; that refusal is checked before the wrong-kind refusal and never
   * gated behind `status === 'failed'` (a cancelled-mid-apply run is `aborted`). Called both before and after the apply
   * lock is acquired, because the second call is what closes the window between the first read and the lock.
   *
   * @param planRunId - Run id of the approved plan.
   * @param planHash - Plan hash the caller submitted.
   * @returns The validated plan record.
   * @throws {@link PulumiPlanRunNotFoundError}, {@link PulumiPartialApplyRetryBlockedError},
   *   {@link PulumiPlanRunWrongKindError}, {@link PulumiPlanNotApprovedError}, {@link PulumiApprovalExpiredError} or
   *   {@link PulumiPlanHashMismatchError} when the record fails the matching check.
   */
  private async loadValidatedPlanRecord(planRunId: string, planHash: string): Promise<RunRecord> {
    const record = await this.getRunRecordPersister().getByRunId(planRunId);
    if (!record) {
      throw new PulumiPlanRunNotFoundError(planRunId);
    }
    if (record.kind !== 'plan') {
      if (record.kind === 'apply' && record.partialApply === true) {
        throw new PulumiPartialApplyRetryBlockedError(planRunId, record.status);
      }
      throw new PulumiPlanRunWrongKindError(planRunId, record.kind);
    }
    if (!record.approvedBy || !record.approvedAt) {
      throw new PulumiPlanNotApprovedError(planRunId);
    }
    if (isApprovalExpired(record.approvedAt)) {
      throw new PulumiApprovalExpiredError(planRunId, record.approvedAt);
    }
    if (!record.planHash || record.planHash !== planHash) {
      throw new PulumiPlanHashMismatchError(planRunId, record.planHash, planHash);
    }
    return record;
  }

  // @spec IAC-RUN-GATE-016, IAC-RUN-GATE-017, IAC-RUN-GATE-018, IAC-RUN-GATE-019, IAC-RUN-GATE-020
  /**
   * Refuses an apply that would break a running game. ECS fixes a task's security groups at launch, and AWS does not
   * delete a group that a task still uses, so two kinds of game are affected:
   * - On a stack that predates per-game security groups, every deployed game: the apply empties the shared group that
   *   its task relies on for ingress.
   * - Otherwise, a game the new configuration removes: deleting its group fails for as long as its task runs.
   *
   * @remarks
   * A game whose state cannot be read does not block, so a failed ECS read never stops an apply that repairs the stack.
   * Unreadable stack outputs do block: the affected games are unknown, and the apply itself needs the same state.
   *
   * @throws {@link PulumiRunningGamesError} naming every affected game that has a task.
   * @throws Error when the deployed stack's outputs cannot be read.
   */
  private async assertNoAffectedGameRunning(): Promise<void> {
    const outputs = await this.getStackOutputsStrict().catch((err: unknown) => {
      logger.error('pulumi apply: could not read the deployed stack to check for running games', { error: errMessage(err) });
      throw new Error(`Could not read the deployed stack to check for running games: ${errMessage(err)}`);
    });
    if (!outputs) return;

    const { gameSecurityGroupIds, ecsClusterName } = outputs;
    let affected = outputs.gameNames;
    if (gameSecurityGroupIds !== null) {
      const { gameServers } = await this.readConfigurationObject();
      affected = Object.keys(gameSecurityGroupIds).filter((game) => !Object.hasOwn(gameServers, game));
    }
    if (affected.length === 0) return;

    const lookup = this.getGameTaskLookup();
    const running = await Promise.all(
      affected.map(async (game) => {
        try {
          return (await lookup.findRunningTaskOrThrow(ecsClusterName, game)) !== null;
        } catch (err) {
          logger.warn('pulumi apply: could not check whether a game is running; applying anyway', {
            game,
            error: errMessage(err),
          });
          return false;
        }
      }),
    );
    const games = affected.filter((_, index) => running[index]);
    if (games.length > 0) throw new PulumiRunningGamesError(games);
  }

  /** Reads and decodes the deployment configuration a preview or apply is about to use. */
  private async readConfigurationObject(): Promise<DeploymentConfig> {
    const obj = await this.getRemoteFileStore().get(CONFIGURATION_OBJECT_KEY);
    if (!obj) {
      throw new Error(
        `Configuration object "${CONFIGURATION_OBJECT_KEY}" not found in S3 bucket "${this.getConfigurationBucket()}".`,
      );
    }
    return PulumiService.parseConfigurationObject(obj.body);
  }

  // @spec IAC-RUN-GATE-003, IAC-RUN-GATE-004, IAC-RUN-GATE-005, IAC-RUN-GATE-006, IAC-RUN-GATE-007, IAC-RUN-GATE-008
  // @spec IAC-RUN-GATE-009, IAC-RUN-GATE-010, IAC-RUN-GATE-011, IAC-RUN-GATE-012, IAC-RUN-GATE-013, IAC-RUN-PART-001
  // @spec IAC-RUN-PART-002, IAC-RUN-PART-004, IAC-RUN-LOCK-007, IAC-RUN-RBK-008, IAC-RUN-REC-007
  // @spec IAC-ENGINE-LOCK-001, IAC-ENGINE-LOCK-002, IAC-ENGINE-LOCK-004, IAC-ENGINE-LOCK-005, IAC-ENGINE-LOCK-009,
  // @spec IAC-ENGINE-LIFE-005, IAC-ENGINE-OUT-006
  /**
   * Runs `pulumi up` constrained by a previously approved, unexpired plan,
   * behind a **self-contained** 8-step gate this method owns end-to-end —
   * there is no `PulumiController` yet, and this method needs none.
   *
   * @remarks
   * Gate, checked in order (steps 1-7 are pure reads; nothing is reserved
   * until step 8):
   * 1. A run record exists for `planRunId` ({@link PulumiPlanRunNotFoundError}).
   * 2. `record.kind === 'plan'` ({@link PulumiPlanRunWrongKindError}).
   * 3. `record.approvedBy`/`approvedAt` are both set ({@link PulumiPlanNotApprovedError}).
   * 4. The approval hasn't expired — the fixed 15-minute `APPROVAL_WINDOW_MS`
   *    window ({@link PulumiApprovalExpiredError}).
   * 5. The caller-supplied `planHash` matches the record's stored hash
   *    ({@link PulumiPlanHashMismatchError}).
   * 6. The record is re-verified against reality without ever parsing the
   *    plan artifact as JSON: the config object's current head version must
   *    still match `record.configVersionId` ({@link StalePlanError}), and the
   *    artifact is re-hashed and compared byte-for-byte against
   *    `record.planHash` ({@link PulumiPlanArtifactStaleError}).
   * 7. The plan's stamped engine version must match
   *    `PulumiEngineService.getResolvedVersion()` ({@link PulumiEngineVersionMismatchError}).
   *    Step 7b then refuses while a game this apply would break is running
   *    ({@link PulumiRunningGamesError}, see {@link assertNoAffectedGameRunning}).
   * 8. **THEN, AND ONLY THEN**: `RunLockService.createRun()` — the atomic
   *    compare-and-set that actually reserves the
   *    run. Two concurrent `apply()` calls for the same plan race through
   *    steps 1-7 harmlessly; only one wins this step, and the loser's
   *    `createRun` rejects with `RunLockHeldError`, propagated raw.
   *
   * `operationInFlight` is checked at the top (refusing a call that arrives
   * while `preview`/`destroy`/an already-running `apply` holds the shared
   * local workspace) but is only ever SET after step 8 resolves, followed by
   * one more re-check to close the TOCTOU gap between the top-of-function
   * check and step 8 — setting it any earlier would itself be the
   * "preceding workspace-is-free observation" the gate exists to forbid.
   * `runId` always equals `planRunId` (never a fresh id) so the plan
   * artifact and both run records share one `<runsDir>/<planRunId>/`
   * directory.
   *
   * **`up()` DOES take the DIY backend lock** (unlike {@link preview} —
   * `diyBackend.Update` wraps its call in `Lock`/`Unlock`, `Preview` does
   * not), so this method wires the lock-recovery primitives `preview` skips:
   * before calling `stack.up()` it records a lock-ownership attempt
   * (`ElectronStoreService.recordPulumiLockAttempt`), cleared on every
   * settlement except a forced escalation (that record is the backstop that
   * lets a LATER operation reclaim this run's lock as a provably dead orphan
   * if `stack.up()` itself ever wedges past the escalating-cancellation
   * timeout). A lock-conflict rejection is classified via
   * `PulumiLockRecovery.classifyStackLockConflict`: a provable own-orphan is
   * reclaimed and retried once automatically; anything else throws
   * {@link PulumiUnrecognizedLockError} for the operator to confirm.
   *
   * `onEvent`'s `resOutputsEvent` stream (never `resourcePreEvent`, which
   * fires too early) is used to detect a **partial apply**: any mutating op
   * type ({@link MUTATING_OP_TYPES}) that completes before a subsequent
   * failure sets `completedSteps.length > 0`, wrapping the failure in
   * {@link PulumiPartialApplyError} instead of {@link PulumiUpError}. This is
   * recorded as the additive `partialApply: true` field (see
   * {@link PulumiRunRecord.partialApply}), **independent of whether the run
   * ultimately settled `'failed'` or `'aborted'`** — an operator cancel
   * mid-`up()` is just as likely to leave a partial apply as a genuine
   * failure. Any consumer MUST check `partialApply` directly and must not
   * gate it behind `status === 'failed'` first.
   *
   * On a leaked-promise rejection, `recoverResult` re-reads
   * `stack.outputs()`/`stack.info()` (the update already succeeded by then —
   * see `PulumiLeakedPromise.ts`) to reconstruct a well-typed result;
   * `changeSummary` itself doesn't need re-reading, since it was already
   * captured via this method's own `onEvent` closure.
   *
   * On success only, `ConfigCacheInvalidator.invalidateCache()` runs
   * BEFORE `persistRunRecord` — `RunRecordService.persist` itself reads
   * `runsTableName` off the same cache, so invalidating after would let the
   * run record resolve it against stale pre-apply outputs.
   *
   * Immediately after step 8 acquires the lock, and before `stack.up()` is
   * ever called, a durable in-doubt marker (`kind: 'apply'`,
   * `partialApply: true`) is written under `runId`'s `sk` — the same `sk`
   * the eventual settlement write uses, so a normal settlement overwrites it
   * in place. This closes the gap where a settlement write that itself fails
   * to persist would otherwise leave the original `plan` record as the only
   * observable state for `runId`, letting a blind retry pass every gate
   * check again against infrastructure this attempt may have already
   * mutated. Deliberately not best-effort — see
   * {@link PulumiPreflightMarkerError} for the fail-closed behavior.
   *
   * @param planRunId - The `runId` of the approved `plan` run to apply —
   *   also reused, unchanged, as this apply run's own `runId`.
   * @param planHash - The plan hash the caller expects this plan run to
   *   still carry (gate step 5).
   * @param signal - Optional cancellation signal.
   * @throws {@link PulumiOperationInFlightError} if another `preview`/`up`/
   *   `destroy`/`rollback` is already in flight on this instance.
   * @throws {@link PulumiPlanRunNotFoundError}, {@link PulumiPlanRunWrongKindError},
   *   {@link PulumiPlanNotApprovedError}, {@link PulumiApprovalExpiredError},
   *   {@link PulumiPlanHashMismatchError}, {@link StalePlanError}, or
   *   {@link PulumiPlanArtifactStaleError} if the corresponding gate step
   *   (1-6) fails.
   * @throws {@link PulumiPartialApplyRetryBlockedError} if gate step 2 finds
   *   an `apply`-kind record for `planRunId` with `partialApply: true` — a
   *   prior attempt against this same plan either diverged partway through
   *   or never confirmed that it didn't.
   * @throws {@link PulumiEngineVersionMismatchError} if gate step 7 fails.
   * @throws {@link PulumiRunningGamesError} if gate step 7b fails.
   * @throws `RunLockHeldError` (`@hyveon/shared`, unwrapped) if gate step 8
   *   loses the atomic race for the apply lock.
   * @throws {@link PulumiPreflightMarkerError} if the pre-flight marker write
   *   itself fails — `apply` fails closed: `stack.up()` is never reached,
   *   and the durable apply lock is released explicitly on this path.
   * @throws {@link PulumiUnrecognizedLockError} if `stack.up()` hits a
   *   backend lock conflict that cannot be proven this installation's own
   *   orphan.
   * @throws {@link PulumiPartialApplyError} if `stack.up()` fails after at
   *   least one resource step already applied.
   * @throws {@link PulumiUpError} if `stack.up()` fails cleanly (no resource
   *   step applied).
   * @throws {@link PulumiRunPersistError} if the operation settled but the
   *   run record couldn't be persisted afterward.
   */
  async *apply(
    planRunId: string,
    planHash: string,
    signal?: AbortSignal,
  ): AsyncGenerator<PulumiRunChunk, PulumiUpResult | undefined> {
    return yield* this.trackOperation(this.applyOperation(planRunId, planHash, signal));
  }

  /** The body of {@link apply}, split out so the public method can track it for {@link whenIdle}. */
  private async *applyOperation(
    planRunId: string,
    planHash: string,
    signal?: AbortSignal,
  ): AsyncGenerator<PulumiRunChunk, PulumiUpResult | undefined> {
    logger.debug('PulumiService.apply: starting pulumi apply', { planRunId });
    // Checked, never set here — see TSDoc "Nothing is reserved before step 8"; two applies racing the same plan
    // are ordered by RunLockService.createRun's atomicity at step 8, never by this observation.
    if (this.operationInFlight) {
      throw new PulumiOperationInFlightError(this.operationInFlight);
    }
    this.assertStackInitNotInFlight('apply');
    PulumiService.assertValidRunId(planRunId);
    // Hoisted above the try block — mirrors preview()'s identical hoist; the outer `finally` needs these regardless
    // of how far the gate/operation got.
    let runId: string | undefined;
    let startedAt: string | undefined;
    let runRecordWritten = false;
    // True only once this invocation has itself set operationInFlight (post gate-step-8) — a gate failure that
    // never touched the field must never null out an unrelated concurrent operation's own flag.
    let ownsOperationInFlight = false;
    // Gates the outer `finally`'s backstop releaseRun call so it doesn't also fire (and re-spawn CLI subprocesses)
    // on every ordinary successful apply — only needed when writeRunRecord itself throws; see that backstop.
    let lockReleased = false;
    // Hoisted the instant the plan record is fetched so the force-closed fallback can still thread these through.
    let configVersionId: string | undefined;
    let engineVersion: string | undefined;
    // Hoisted so the force-closed fallback can persist real data — see TSDoc "Partial-apply detection".
    let capturedChangeSummary: ChangeSummary = {};
    // Hoisted so the post-settlement resolveChangeSummaryFallback call can run outside the try block below.
    let capturedStack: Stack | undefined;
    const completedSteps: PulumiPartialApplyStep[] = [];
    // Kept in scope so both the normal path and the force-close path can clear it — see TSDoc "Lock-recovery wiring".
    let lockAttemptId: string | undefined;
    const logLines: string[] = [];
    // Same internal-controller pattern as preview() — named `onAbort` so the outer `finally` can unconditionally
    // removeEventListener it on every exit path, avoiding a leaked listener across long-lived signal reuse.
    const internalController = new AbortController();
    const onAbort = (): void => internalController.abort();
    this.linkShutdownSignal(internalController, onAbort);
    if (signal) {
      if (signal.aborted) {
        internalController.abort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    let operationPromise: Promise<UpResult> | undefined;
    let operationSettled = false;
    try {
      if (internalController.signal.aborted) {
        return undefined;
      }

      // --- Gate steps 1-5: pure record comparisons, no I/O beyond the lookup itself ---
      const record = await this.loadValidatedPlanRecord(planRunId, planHash);
      configVersionId = record.configVersionId;
      engineVersion = record.engineVersion;

      if (internalController.signal.aborted) {
        return undefined;
      }

      // --- Gate step 6: re-verify against reality — see TSDoc for the 6a/6b split ---
      const bucket = this.getConfigurationBucket();
      if (!bucket) {
        throw new Error(
          'Cannot apply pulumi plan: no configuration bucket is configured. Finish the setup wizard before applying.',
        );
      }
      const key = CONFIGURATION_OBJECT_KEY;
      const versions = await this.getRemoteFileStore().listVersions(key);
      const currentConfigVersionId = versions[0]?.versionId;

      if (configVersionId !== undefined && currentConfigVersionId !== configVersionId) {
        throw new StalePlanError(key, bucket, configVersionId, currentConfigVersionId);
      }

      const artifactPath = join(this.getRunsDir(), planRunId, `${planRunId}.plan.json`);
      let recomputedHash: string;
      try {
        recomputedHash = this.computePlanHash(artifactPath, currentConfigVersionId ?? '');
      } catch (err) {
        throw new PulumiPlanArtifactStaleError(planRunId, artifactPath, err);
      }
      if (recomputedHash !== record.planHash) {
        throw new PulumiPlanArtifactStaleError(planRunId, artifactPath);
      }

      if (internalController.signal.aborted) {
        return undefined;
      }

      // --- Gate step 7: engine version ---
      await this.engine.resolve();
      const currentEngineVersion = this.engine.getResolvedVersion();
      if (!currentEngineVersion || engineVersion !== currentEngineVersion) {
        throw new PulumiEngineVersionMismatchError(planRunId, engineVersion, currentEngineVersion ?? undefined);
      }

      // --- Gate step 7b: no running game this apply would break ---
      await this.assertNoAffectedGameRunning();

      if (internalController.signal.aborted) {
        return undefined;
      }

      // --- Gate step 8: THE atomic, authoritative reservation ---
      // No "is the workspace free" pre-check precedes this call — see this
      // method's TSDoc for why that would reintroduce exactly the
      // TOCTOU race this gate step exists to eliminate. A losing race rejects with
      // RunLockHeldError, propagated unwrapped.
      const initiator = PulumiService.resolveInitiator();
      await this.getRunLockService().createRun('apply', initiator, planRunId);

      // Re-validate against the latest record now that this call owns the lock; a concurrent apply may have settled
      // (and released the lock) between the pre-lock read and the acquisition above.
      try {
        await this.loadValidatedPlanRecord(planRunId, planHash);
      } catch (err) {
        logger.warn('pulumi apply: plan record failed re-validation after acquiring the apply lock', {
          planRunId,
          error: errMessage(err),
        });
        try {
          await this.getRunLockService().releaseRun(planRunId);
        } catch (releaseErr) {
          logger.warn('pulumi apply: failed to release the durable apply lock after re-validation refused', {
            planRunId,
            error: errMessage(releaseErr),
          });
        }
        throw err;
      }

      // Re-check the shared local-workspace guard now that this call has
      // crossed the only genuinely async gap since the top-of-function
      // check — a concurrent plan/init could have reserved the workspace
      // during that gap, so this re-check closes it. This closes the
      // apply-vs-`preview`/`destroy` race that the
      // top-of-function check alone cannot close by itself, since
      // it only reads the field, never sets it — `preview`/`destroy` never touch
      // `RunLockService` at all, so only this in-process flag can order them
      // against an apply that has already won the durable lock. Apply-vs-
      // apply is NEVER decided here — that race is already fully resolved by
      // `createRun`'s own atomicity above; this check can only ever observe
      // `'preview'`/`'destroy'` (never `'up'` from a sibling apply, since
      // `RunService`'s lock is a single global slot — two `createRun` calls
      // can never both succeed while either is still held).
      // Also re-checks `stackInitInFlight` here, not just `operationInFlight`
      // (which `initializeStack()` never touches — see that flag's own doc
      // comment). The reachable race this closes: `apply()` passes its ENTRY check
      // (both flags clear) → awaits this gate's multi-step async work →
      // `initializeStack()` starts concurrently (both flags still clear at
      // that moment) → `stack.refresh()` is now genuinely running → without
      // this check, `apply()` would sail through to `stack.up()`, running
      // concurrently with that live `refresh()` against the SAME shared
      // workDir — a `ConcurrentUpdateError` whose lock-conflict
      // classification then finds a LIVE, legitimate PID and surfaces to the
      // operator as a clearable "stale" lock, inviting them to cancel their
      // own in-progress stack initialization.
      if (this.operationInFlight || this.stackInitInFlight) {
        const inFlight = this.operationInFlight ?? 'initializeStack()';
        // Release the durable lock this call just won — nothing has been
        // reserved from the operator's point of view yet (no run record, no
        // active-run buffer, no `startedAt`), so releasing here is the
        // correct undo of gate step 8, not a backstop for a later failure.
        // Wrapped in try/catch, consistent with the outer
        // `finally`'s own backstop `releaseRun` call — `RunService.releaseRun`
        // is documented to never throw (low severity either way), but a
        // rejection here must not replace this method's own descriptive
        // refusal error (and skip the durable-lock delete this branch exists
        // to guarantee) with whatever `releaseRun` itself rejected with.
        try {
          await this.getRunLockService().releaseRun(planRunId);
        } catch (err) {
          logger.warn('pulumi apply: failed to release the durable apply lock after the local-workspace re-check refused', {
            planRunId,
            inFlight,
            error: errMessage(err),
          });
        }
        throw new Error(
          `pulumi apply refused: ${inFlight} is already in flight against the shared workspace; wait for it ` +
            'to finish before retrying. (The durable apply lock this call just acquired has been released.)',
        );
      }
      // Only THIS invocation may ever clear `operationInFlight` back to
      // `null` (see `ownsOperationInFlight`'s own doc comment) — set
      // together, synchronously, with no `await` between them and the
      // re-check above, so no concurrent `preview`/`destroy`/`apply` call
      // can observe a window where the recheck passed but the field is not
      // yet set.
      this.operationInFlight = 'up';
      ownsOperationInFlight = true;

      // Lock genuinely held from here on — this run owns planRunId. Nothing
      // above this line has reserved anything.
      runId = planRunId;
      this.beginActiveRun(runId);
      // Captured here (immediately after the lock is acquired), NOT right
      // before `stack.up()` the way `preview()` captures its own
      // `startedAt` right before `stack.preview()` — unlike `preview()`,
      // ANY failure from this point on (config read, workspace construction,
      // or the update itself) must still produce a persisted run record to
      // release the just-acquired lock (see the comment below), so
      // `startedAt` must already be set before any of that fallible work
      // begins, not only once `stack.up()` is actually about to be called.
      startedAt = new Date().toISOString();

      // --- Pre-flight durable marker — written BEFORE stack.up() ---
      // Closes the retry-safety gap: without this, a partial apply whose
      // FINAL settlement write (`persistRunRecord`, far below) itself fails
      // to persist leaves the original approved `plan` record as the only
      // observable record for `runId` — passing every gate check above all
      // over again and permitting a blind retry against infrastructure this
      // very attempt may be about to partially mutate. Writing a durable
      // `kind: 'apply', partialApply: true` marker here, before `stack.up()`
      // is ever called, means an apply-kind record for `runId` already
      // exists no matter how this attempt ends — this gate's own
      // `record.kind !== 'plan'` / `PulumiPartialApplyRetryBlockedError`
      // checks (above) catch it on any subsequent call. Shares `startedAt`
      // (and therefore `sk`) with the eventual settlement write below, so a
      // successful settlement safely overwrites this marker in place rather
      // than leaving two records behind for one attempt (see
      // `RunRecordService.writePreflightMarker`'s own doc comment).
      //
      // Deliberately NOT best-effort: if this write itself fails, `apply`
      // fails closed — abort BEFORE `stack.up()` (no infrastructure is
      // touched) and release the durable lock gate step 8 just acquired
      // explicitly, right here, rather than falling through to the ordinary
      // post-settlement release path below (which this failure never
      // reaches). `runRecordWritten` is set `true` before throwing so the
      // outer `finally`'s force-closed-generator fallback (gated on
      // `!runRecordWritten`) does NOT also fire for this — genuinely
      // thrown, not force-closed — exit path. `lockReleased` is set `true`
      // only once `releaseRun` above actually resolves, so a failed release
      // here still leaves the outer `finally`'s `!lockReleased` backstop
      // free to retry rather than leaking the lock until TTL expiry.
      try {
        await this.getRunRecordPersister().writePreflightMarker({
          runId,
          startedAt,
          configVersionId,
          planHash: record.planHash,
          engineVersion,
        });
      } catch (err) {
        logger.warn(
          'pulumi apply: failed to write the durable pre-flight marker; aborting before stack.up() to fail closed',
          { planRunId, runId, error: errMessage(err) },
        );
        try {
          await this.getRunLockService().releaseRun(runId);
          lockReleased = true;
        } catch (releaseErr) {
          logger.warn(
            'pulumi apply: failed to release the durable apply lock after aborting on a pre-flight marker failure',
            { planRunId, runId, error: errMessage(releaseErr) },
          );
        }
        runRecordWritten = true;
        throw new PulumiPreflightMarkerError(planRunId, err);
      }

      // Everything from here through `operationPromise` settling is wrapped
      // in one try/catch so ANY failure after the lock is acquired —
      // reading the configuration, constructing the workspace, or the
      // update itself — still flows through the SAME persistence path
      // below (which is what actually releases the just-acquired lock, via
      // RunRecordService.persist's own finally). Letting a config-read
      // failure propagate raw here would leak the lock for the full
      // DEFAULT_LOCK_TTL_MS TTL instead of releasing it immediately.
      // Unlike `preview()`, the resolved `UpResult` itself is never read —
      // `capturedChangeSummary` (this method's own `onEvent` capture, below)
      // is used directly for the returned result on every path, INCLUDING
      // the normal-completion path, so the leaked-promise-recovery path and
      // the normal path can never disagree about where `changeSummary` came
      // from (mirrors `preview()`'s design intent — see that method's TSDoc
      // "Structured changeSummary" — applied slightly differently here since
      // `UpResult.summary.resourceChanges` is optional and its exact
      // population semantics from the CLI have not been independently
      // verified, unlike `PreviewResult.changeSummary`).
      // `completedSteps`/`capturedChangeSummary` themselves are hoisted
      // above the outer `try` (see there for why) — only `upError` is local
      // to this inner try/catch.
      let upError: unknown;
      let errorRedactionSet = new Set<string>();

      try {
        const deploymentConfig = await this.readConfigurationObject();

        const stateBucket = this.store.get('bootstrap')?.stateBucket;
        const stateBucketRegion = this.store.get('aws')?.region;
        if (!stateBucket || !stateBucketRegion) {
          throw new Error(
            'Cannot run pulumi apply: the state bucket / AWS region has not been configured yet. ' +
              'Complete the bootstrap step before applying.',
          );
        }
        const stack = await this.workspace.getOrCreateStack({
          program: createInfraProgram(PulumiService.withInstallRegion(deploymentConfig, stateBucketRegion), { lambdaBundlesDir: this.getLambdaBundlesDir() }),
          stateBucket,
          stateBucketRegion,
          backendReady: true,
        });
        capturedStack = stack;
        const redactedEnvironmentValues = await this.loadRedactionSet(stack, deploymentConfig);
        errorRedactionSet = redactedEnvironmentValues;

        // --- Chunk-streaming setup — identical algorithm to preview() (see that method's TSDoc) ---
        const buffers: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' };
        const queue: PulumiRunChunk[] = [];
        let wake: (() => void) | null = null;
        const notify = (): void => {
          wake?.();
          wake = null;
        };
        const push = (chunk: PulumiRunChunk): void => {
          // Redact operator-set environment values before this chunk reaches
          // any sink (recordRunChunk, the persisted pulumi.log, or a live
          // streamRunOutput subscriber) — see redactEnvironmentValues's TSDoc.
          queue.push({ ...chunk, line: PulumiService.redactEnvironmentValues(chunk.line, redactedEnvironmentValues) });
          notify();
        };
        const handleData = (stream: 'stdout' | 'stderr', data: string): void => {
          buffers[stream] += data;
          const lines = buffers[stream].split(/\r?\n/);
          buffers[stream] = lines.pop() ?? '';
          for (const line of lines) {
            push({ stream, line });
          }
        };
        const onOutput = (out: string): void => handleData('stdout', out);
        const onError = (err: string): void => handleData('stderr', err);
        const onEvent = (event: EngineEvent): void => {
          if (event.summaryEvent) {
            capturedChangeSummary = event.summaryEvent.resourceChanges;
          }
          if (event.resOutputsEvent && MUTATING_OP_TYPES.has(event.resOutputsEvent.metadata.op)) {
            const { urn, type, op } = event.resOutputsEvent.metadata;
            completedSteps.push({ urn, type, op });
          }
        };

        // Lock-recovery wiring — recorded immediately before the call that can
        // actually take the DIY backend lock, never earlier. See TSDoc
        // "Lock-recovery wiring" / "Force-close safety net" sections.
        lockAttemptId = this.store.recordPulumiLockAttempt(PULUMI_STACK_NAME);

        const attemptUp = (innerSignal: AbortSignal): Promise<UpResult> =>
          this.runWithOwnOrphanLockRecovery(
            stack,
            'apply',
            { planRunId, runId },
            innerSignal,
            () => stack.up({ plan: artifactPath, onOutput, onError, onEvent, signal: innerSignal }),
          );

        const recoverResult = async (): Promise<UpResult> => {
          const [outputs, summary] = await Promise.all([stack.outputs(), stack.info()]);
          if (summary && summary.result !== 'succeeded') {
            logger.warn(
              'pulumi apply leaked-promise recovery: stack.info() does not report "succeeded" — trusting the ' +
                'SDK-verified leak-check proof anyway (see PulumiLeakedPromise.ts, "provably sufficient")',
              { planRunId, runId, result: summary.result },
            );
          }
          return {
            stdout: '',
            stderr: '',
            outputs,
            summary: summary ?? {
              kind: 'update',
              startTime: new Date(),
              endTime: new Date(),
              message: '',
              environment: {},
              config: {},
              result: 'succeeded',
              version: 0,
            },
          };
        };

        operationPromise = runWithEscalatingCancellation(
          (innerSignal) => runTreatingLeakedPromiseAsSuccess(() => attemptUp(innerSignal), recoverResult),
          internalController.signal,
        );

        const onOperationSettled = (): void => {
          for (const stream of ['stdout', 'stderr'] as const) {
            if (buffers[stream].length > 0) {
              push({ stream, line: buffers[stream] });
              buffers[stream] = '';
            }
          }
          operationSettled = true;
          notify();
        };
        operationPromise.then(onOperationSettled, onOperationSettled);

        while (true) {
          if (queue.length > 0) {
            const chunk = queue.shift()!;
            logLines.push(chunk.line);
            this.recordRunChunk(runId, chunk);
            yield chunk;
            continue;
          }
          if (operationSettled) {
            break;
          }
          await new Promise<void>((resolveWait) => {
            wake = resolveWait;
          });
        }

        await operationPromise;
      } catch (err) {
        upError = err;
      }

      // Clear the lock-ownership record on every settlement EXCEPT a
      // forceful escalation — see TSDoc "Force-close safety net" for why an
      // escalated (possibly still-running) operation must leave its record
      // behind as reclaim evidence for a later run.
      if (lockAttemptId !== undefined && !(upError instanceof PulumiOperationEscalatedError)) {
        this.store.clearPulumiLockAttempt(lockAttemptId);
        lockAttemptId = undefined;
      }

      const wasAborted =
        upError instanceof PulumiOperationNotStartedError ||
        upError instanceof PulumiOperationAbortedError ||
        upError instanceof PulumiOperationEscalatedError;

      if (!wasAborted && !upError && capturedStack) {
        capturedChangeSummary = await this.resolveChangeSummaryFallback(
          capturedStack,
          capturedChangeSummary,
          'update',
          new Date(startedAt),
        );
      }

      const outcome: PulumiApplyOutcome = wasAborted
        ? { kind: 'aborted' }
        : upError
          ? upError instanceof PulumiUnrecognizedLockError
            ? { kind: 'failed', error: upError, partialApply: false }
            : completedSteps.length > 0
              ? { kind: 'failed', error: new PulumiPartialApplyError(completedSteps, PulumiService.redactedErrorMessage(upError, errorRedactionSet)), partialApply: true }
              : { kind: 'failed', error: new PulumiUpError(PulumiService.redactedErrorMessage(upError, errorRedactionSet)), partialApply: false }
          : { kind: 'success', result: { runId, changeSummary: capturedChangeSummary } };

      if (outcome.kind === 'failed') {
        logger.error('pulumi apply: operation failed', {
          runId,
          planRunId,
          partialApply: outcome.partialApply,
          error: outcome.error.message,
        });
      }

      runRecordWritten = true;
      this.writeRunLog(runId, logLines);
      this.endActiveRun(runId);

      const completedAt = new Date().toISOString();
      const exitCode = outcome.kind === 'aborted' ? null : outcome.kind === 'success' ? 0 : 1;
      const resultChangeSummary = outcome.kind === 'success' ? outcome.result.changeSummary : capturedChangeSummary;
      // Computed directly from `completedSteps`, independent of
      // `outcome.kind === 'failed'` specifically, so an ABORTED apply (the
      // operator pressing Cancel mid-`up()` — arguably the single most
      // likely real-world way this system ends up partway through) also
      // reports partial-apply correctly, not only a clean failure.
      // `outcome.kind === 'success'` is excluded deliberately, not
      // an oversight: a fully successful apply that created/updated real
      // resources also has `completedSteps.length > 0`, but that is
      // completion, not partial-ness — `PulumiRunRecord.partialApply`'s own
      // doc comment defines it only in terms of a failed/aborted engine
      // invocation, and marking every ordinary successful apply as "partial"
      // would defeat the whole distinction the spec's "re-plan, don't retry
      // blindly" requirement exists to carry.
      const resultPartialApply = outcome.kind !== 'success' && completedSteps.length > 0 ? true : undefined;

      try {
        this.writeRunRecord(
          runId,
          'apply',
          startedAt,
          completedAt,
          exitCode,
          configVersionId,
          record.planHash,
          undefined,
          resultChangeSummary,
          engineVersion,
          resultPartialApply,
        );
      } catch (err) {
        throw new PulumiRunPersistError(runId, PulumiService.toApplyOperationOutcome(outcome), err);
      }

      if (outcome.kind === 'success') {
        // Cache invalidation (see TSDoc). Best-effort: never let this mask an
        // otherwise-successful apply.
        //
        // Runs BEFORE `persistRunRecord` below, not after: `persistRunRecord`
        // calls `RunRecordService.persist`, which reads `runsTableName` off
        // `ConfigService.getStackOutputs()` — a MEMOISED delegate to this
        // class's own `getStackOutputs()`, cleared only by this same
        // `invalidateCache()` call. Calling it after `persistRunRecord` would
        // let this apply's own run-record write resolve `runsTableName`
        // against whatever was cached BEFORE this apply ran — for any apply
        // that itself changes the runs table (including the first apply
        // after a stack recovers from some edge case), that could silently
        // misdirect or drop the apply's own run-record write. Invalidating
        // first makes `persistRunRecord`'s read a cache MISS, forcing a
        // fresh `PulumiService.getStackOutputs()` call that reflects what
        // THIS apply just deployed.
        try {
          this.getConfigCacheInvalidator().invalidateCache();
        } catch (err) {
          logger.warn('pulumi apply: failed to invalidate the stack-outputs cache after a successful apply', {
            runId,
            error: errMessage(err),
          });
        }

        // Clear the in-flight flag NOW, immediately after invalidating the
        // cache and before `persistRunRecord` below — not only in the outer
        // `finally` (which doesn't run until after that call). `stack.up()`
        // has already fully completed by this point, so nothing further in
        // this method touches the shared workDir the flag actually guards
        // (see the outer `finally`'s own comment making that same claim for
        // its later clear). Leaving the flag set through `persistRunRecord`
        // left a real window where a concurrent `ConfigService.getStackOutputs()`
        // call — including `persistRunRecord`'s OWN internal read, plus any
        // external caller such as the Games or Drift page's poll — would hit
        // `PulumiService.getStackOutputs()`'s in-flight guard, get a false
        // "not deployed" `null`, and have `ConfigService` cache that `null`
        // for `STACK_OUTPUTS_NULL_TTL_MS` (20s) even though the invalidation
        // above had already cleared the stale entry moments earlier — i.e.
        // this apply's own success would re-poison the cache it just fixed.
        // The outer `finally`'s later `this.operationInFlight = null` (gated
        // on `ownsOperationInFlight`) must not fire again on this path: a
        // concurrent call can already have claimed `operationInFlight` for
        // itself in the window between this clear and the `finally` below,
        // so resetting `ownsOperationInFlight` here is what actually makes
        // that later clear a no-op instead of nulling out that successor's
        // guard.
        this.operationInFlight = null;
        ownsOperationInFlight = false;
      }

      // Same `sk` as the pre-flight marker (both derive from `startedAt`) — overwrites it in place.
      await this.persistRunRecord(
        runId,
        'apply',
        startedAt,
        completedAt,
        exitCode,
        configVersionId,
        record.planHash,
        undefined,
        resultChangeSummary,
        engineVersion,
        resultPartialApply,
      );
      // `persistRunRecord` (via `RunRecordService.persist`'s own `finally`)
      // has now attempted to release the durable apply lock — the outer
      // `finally`'s backstop below must not redundantly do it again on
      // every ordinary successful apply. See `lockReleased`'s own doc
      // comment for the liveness bug this specifically
      // avoids.
      lockReleased = true;

      if (outcome.kind === 'aborted') {
        return undefined;
      }
      if (outcome.kind === 'success') {
        return outcome.result;
      }
      throw outcome.error;
    } finally {
      // Unconditionally detach the internal-controller abort
      // listener — `{ once: true }` alone only removes it once `signal`
      // itself fires; on the overwhelmingly common path (the caller's
      // signal never aborts across a normal completion), it would otherwise
      // stay attached for the signal's whole lifetime, so a caller reusing
      // one long-lived `AbortSignal` across many `apply()` calls would
      // accumulate one listener per call. Safe/idempotent to call even when the listener already
      // detached itself (a `{ once: true }` listener that already fired).
      signal?.removeEventListener('abort', onAbort);
      this.shutdownController.signal.removeEventListener('abort', onAbort);

      // Covers the force-closed generator case — see preview()'s identical
      // block for the full rationale; mirrored here verbatim except for the
      // added lock-attempt-clearing decision below.
      if (operationPromise && !operationSettled) {
        internalController.abort();
        let forceCloseSettlement: unknown;
        await operationPromise.then(
          () => {
            forceCloseSettlement = undefined;
          },
          (err: unknown) => {
            forceCloseSettlement = err;
          },
        );
        if (lockAttemptId !== undefined && !(forceCloseSettlement instanceof PulumiOperationEscalatedError)) {
          this.store.clearPulumiLockAttempt(lockAttemptId);
          lockAttemptId = undefined;
        }
      }

      if (runId !== undefined) {
        this.endActiveRun(runId);
      }
      if (runId !== undefined && startedAt !== undefined && !runRecordWritten) {
        logger.warn('pulumi apply cancelled — generator force-closed while running', { runId });
        this.writeRunLog(runId, logLines);
        const completedAt = new Date().toISOString();
        // Threads `capturedChangeSummary`/a `completedSteps`-derived
        // `partialApply` through this fallback write too (both hoisted
        // above the outer `try` for exactly this reason) — a force-closed
        // apply that had already applied a mutating resource step is just as
        // much a partial apply as one that settled through the normal path
        // below; the fallback write previously discarded both signals
        // entirely. `planHash` (the parameter, not `record.planHash` — `record`
        // is block-scoped to the gate above and unreachable here) is threaded
        // too since it costs nothing and completes the record.
        const forceCloseResultPartialApply = completedSteps.length > 0 ? true : undefined;
        try {
          this.writeRunRecord(
            runId,
            'apply',
            startedAt,
            completedAt,
            null,
            configVersionId,
            planHash,
            undefined,
            capturedChangeSummary,
            engineVersion,
            forceCloseResultPartialApply,
          );
        } catch {
          // Nothing meaningful to do with a persistence failure while the
          // generator is already tearing down for an unrelated reason.
        }
        await this.persistRunRecord(
          runId,
          'apply',
          startedAt,
          completedAt,
          null,
          configVersionId,
          planHash,
          undefined,
          capturedChangeSummary,
          engineVersion,
          forceCloseResultPartialApply,
        );
        // See `lockReleased`'s own doc comment — this fallback's own
        // `persistRunRecord` call has now attempted the release too.
        lockReleased = true;
      }

      // Reset the LOCAL in-process mutex BEFORE the (rare, best-effort)
      // durable-lock backstop below, not after: the
      // backstop's own `await` (a real network round-trip through
      // `RunService.releaseRun` → `ConfigService.getStackOutputs()`) has no
      // bearing on the shared workspace directory this flag actually guards
      // (nothing further touches `workDir` after this point on any path),
      // so there is no reason a slow or wedged backstop call should also
      // block a brand-new `preview`/`apply`/`destroy` call on this same
      // instance from starting. Gated on `ownsOperationInFlight` rather than
      // unconditional — see that variable's own doc comment for why an
      // unconditional reset here would risk nulling out a concurrently
      // running, unrelated `preview`/`destroy` call's own flag on a path
      // where THIS `apply()` call's gate failed before ever touching the
      // field itself (the top-of-function check only reads it — see
      // "Nothing is reserved before step 8").
      if (ownsOperationInFlight) {
        this.operationInFlight = null;
      }

      // Skipped entirely once `lockReleased` is already `true`
      // — the overwhelmingly common case, since every ordinary successful or
      // cleanly-failed apply already released the lock via `persistRunRecord`
      // (or its force-close-fallback equivalent) moments earlier. Firing
      // this UNCONDITIONALLY on every apply would be a regression:
      // `RunService.releaseRun` awaits
      // `ConfigService.getStackOutputs()`, and on the success path the
      // `invalidateCache()` call above guarantees that read MISSES its cache
      // and re-invokes `PulumiService.getStackOutputs()` — two more real
      // `pulumi` CLI subprocess spawns (`stack select` + `stack output`)
      // delaying the generator's final settlement on every single successful
      // apply, for a release that had already happened moments before.
      // Reserved now for the ONE path it's actually needed — `writeRunRecord`
      // itself throwing, which skips `persistRunRecord` on the NORMAL
      // (non-force-closed) path entirely (`runRecordWritten` is set `true`
      // right before that call, so a throw there also skips this block's own
      // force-close fallback above, which is gated on `!runRecordWritten`) —
      // and would otherwise leak the durable lock for the full
      // `DEFAULT_LOCK_TTL_MS` (1 hour) with nothing in-app to clear it.
      // `apply` is self-contained, so it owns this unconditional
      // `RunService.releaseRun` backstop itself rather than leaving it to a
      // controller that doesn't exist yet. Wrapped in try/catch (matching the re-check's own
      // `releaseRun` call above) even though `RunService.releaseRun` is
      // documented to never throw — defensive, since this method depends on
      // it only through the narrower `RunLockService` interface.
      if (runId !== undefined && !lockReleased) {
        try {
          await this.getRunLockService().releaseRun(runId);
        } catch (err) {
          logger.warn('pulumi apply: failed to release the durable apply lock as a backstop', {
            runId,
            error: errMessage(err),
          });
        }
      }
    }
  }

  /**
   * Snapshots the CURRENT destroy / lock-clear target for a token binding.
   *
   * @returns The configured state bucket and region plus the fixed stack and project names.
   */
  private currentTarget(): PulumiTargetBinding {
    return {
      stateBucket: this.store.get('bootstrap')?.stateBucket,
      stateBucketRegion: this.store.get('aws')?.region,
      stackName: PULUMI_STACK_NAME,
      projectName: PULUMI_PROJECT_NAME,
    };
  }

  // @spec IAC-RUN-DSTR-003, IAC-RUN-DSTR-014
  /**
   * Mints a fresh, single-use confirmation token for a subsequent {@link destroy} call, valid for
   * {@link DESTROY_CONFIRMATION_TTL_MS} and bound to the CURRENT target ({@link PulumiTargetBinding}). Intended to be
   * called the moment the renderer shows its destroy-confirmation modal, so the token's lifetime brackets the window
   * the operator actually has that modal open.
   *
   * Minting supersedes any previously minted, unconsumed token; a token is consumed the moment a `destroy()` call
   * validates it, whether or not that run succeeds, so a second destroy attempt requires a new token.
   *
   * @returns The minted token.
   */
  mintDestroyConfirmationToken(): string {
    return this.destroyGate.mint(this.currentTarget());
  }

  /**
   * Mints a fresh, single-use confirmation token for a subsequent {@link clearStaleLock} call, valid for
   * {@link LOCK_CLEAR_CONFIRMATION_TTL_MS} and bound to the CURRENT target. Intended to be called the moment the
   * renderer shows its stale-lock confirmation dialog.
   *
   * @returns The minted token.
   */
  mintLockClearConfirmationToken(): string {
    return this.lockClearGate.mint(this.currentTarget());
  }

  // @spec IAC-RUN-DSTR-004, IAC-RUN-DSTR-005, IAC-RUN-DSTR-006, IAC-RUN-DSTR-007, IAC-RUN-DSTR-010, IAC-RUN-DSTR-012
  // @spec IAC-RUN-GATE-013, IAC-RUN-LOCK-007
  // @spec IAC-ENGINE-LOCK-001, IAC-ENGINE-LOCK-002, IAC-ENGINE-LOCK-004, IAC-ENGINE-LOCK-005, IAC-ENGINE-LOCK-009,
  // @spec IAC-ENGINE-LIFE-005, IAC-ENGINE-OUT-006
  // @spec IAC-ENGINE-REDACT-002
  /**
   * Runs `pulumi destroy` against the deployed stack, yielding a
   * {@link PulumiRunChunk} per line of stdout/stderr as the operation
   * produces it, and resolving to a {@link PulumiDestroyResult} once it
   * settles, gated behind a confirmation-token mechanism that is genuinely
   * target-bound (see {@link PulumiTargetBinding}).
   *
   * @remarks
   * Unlike {@link apply}, there is no preceding plan to validate against —
   * no artifact, no `planHash`, no approval lineage. **The confirmation
   * token IS the entire safety gate here**, not one of several redundant
   * checks: {@link assertFreshDestroyConfirmation} is consumed synchronously
   * (step 3 below), with nothing async above it, so two calls racing the
   * same token are strictly ordered by JS itself — the loser observes the
   * token already spent and throws {@link DestroyNotConfirmedError}, never
   * touching `RunLockService`.
   *
   * Gate, in order:
   * 1. {@link operationInFlight} busy check (synchronous, no reservation).
   * 2. Synchronous config-presence checks (state bucket/region configured, a
   *    stack has actually been created).
   * 3. **The token check** — {@link assertFreshDestroyConfirmation}, consumed
   *    here. Nothing has been reserved yet, so a rejection is a clean,
   *    zero-side-effect unwind.
   * 4. **Forced to come after the token**: `RunLockService.createRun()` — the
   *    same atomic compare-and-set `apply`'s gate uses. This ordering is the
   *    one genuinely spec-mandated constraint: `createRun` is this method's
   *    first real `await` boundary, so if it ran before the token check, a
   *    same-token race would be decided by its atomicity instead — the loser
   *    would see `RunLockHeldError`, not `DestroyNotConfirmedError`. A losing
   *    race here rejects with `RunLockHeldError`, propagated unwrapped.
   * 5. The same post-`createRun` {@link operationInFlight} TOCTOU re-check
   *    `apply` performs — on a loss, the just-acquired lock is released and
   *    the call refused.
   * 6. **Commit**: `operationInFlight = 'destroy'`, `beginActiveRun(runId)`.
   *
   * Because step 4 can still lose its race against a different process
   * already holding the durable lock, a destroy call can spend its token on
   * an attempt that's still refused with `RunLockHeldError` — there's no way
   * to know `createRun` will win before awaiting it. This is accepted:
   * within this single-desktop-app context it's rare, and a spent token only
   * forces re-confirmation, never a silent no-op.
   *
   * **`stack.destroy()` DOES take the DIY backend lock** (`diyBackend.Destroy`
   * wraps `Lock`/`Unlock` around its call, identically to `Update`), so this
   * method wires the same lock-recording + reclaim-of-provable-own-orphan
   * mechanism {@link apply} uses, unchanged.
   *
   * Passes a no-op `async () => ({})` program to `getOrCreateStack` — a
   * plain `pulumi destroy` never runs the program (it only reads the
   * existing state checkpoint), so the destroy itself never depends on the
   * deployment configuration object. That's operationally important:
   * `destroy` can tear down a stack even when the current configuration
   * object is missing, malformed, or describes a different layout than
   * what's actually deployed. The redaction set comes from the stack state
   * (see {@link PulumiService.loadRedactionSet}), with the configuration object as
   * an additional best-effort source; an unreadable state fails the destroy
   * before the engine runs, an unreadable configuration does not.
   *
   * `changeSummary` is captured from `onEvent`'s `summaryEvent` exactly like
   * `apply` (not `preview`), never read off `DestroyResult.summary`
   * directly. There is no partial-destroy concept — {@link PulumiDestroyOutcome}
   * is a plain three-way success/aborted/failed union, unlike
   * {@link PulumiApplyOutcome}'s `partialApply` variant. Cancellation, chunk
   * streaming, the force-close safety net, cache invalidation, and
   * persistence all mirror `apply`'s shapes exactly (see that method's
   * TSDoc) — `configVersionId`/`planHash`/`engineVersion` are simply left
   * `undefined` on the persisted record, since there is no plan or config
   * version this run ran against.
   *
   * @param confirmationToken - The token returned by a prior
   *   {@link mintDestroyConfirmationToken} call.
   * @param signal - Optional cancellation signal.
   * @param preMintedRunId - Optional caller-minted `runId` — must match
   *   {@link RUN_ID_PATTERN}.
   * @throws {@link PulumiOperationInFlightError} if another `preview`/`up`/
   *   `destroy`/`rollback` is already in flight on this instance.
   * @throws A descriptive `Error` if `preMintedRunId` doesn't match
   *   {@link RUN_ID_PATTERN}, if the state bucket/region aren't configured, or
   *   if no stack has ever been created.
   * @throws `RunLockHeldError` (`@hyveon/shared`, unwrapped) if the durable
   *   lock reservation loses its atomic race.
   * @throws {@link DestroyNotConfirmedError} if `confirmationToken` is
   *   missing, unknown, expired, already consumed, or bound to a different
   *   target.
   * @throws {@link PulumiUnrecognizedLockError} if `stack.destroy()` hits a
   *   backend lock conflict that cannot be proven this installation's own
   *   orphan.
   * @throws {@link PulumiDestroyError} if `stack.destroy()` fails (not
   *   aborted, not a leaked-promise-recovered success).
   * @throws {@link PulumiRunPersistError} if the operation settled but the
   *   run record couldn't be persisted afterward.
   */
  async *destroy(
    confirmationToken: string,
    signal?: AbortSignal,
    preMintedRunId?: string,
  ): AsyncGenerator<PulumiRunChunk, PulumiDestroyResult | undefined> {
    return yield* this.trackOperation(this.destroyOperation(confirmationToken, signal, preMintedRunId));
  }

  /** The body of {@link destroy}, split out so the public method can track it for {@link whenIdle}. */
  private async *destroyOperation(
    confirmationToken: string,
    signal?: AbortSignal,
    preMintedRunId?: string,
  ): AsyncGenerator<PulumiRunChunk, PulumiDestroyResult | undefined> {
    logger.debug('PulumiService.destroy: starting pulumi destroy');
    if (this.operationInFlight) {
      throw new PulumiOperationInFlightError(this.operationInFlight);
    }
    this.assertStackInitNotInFlight('destroy');
    if (preMintedRunId !== undefined) {
      PulumiService.assertValidRunId(preMintedRunId);
    }

    // Hoisted for the same reason as preview()/apply()'s equivalents — a
    // force-closed generator unwinds straight to the outer finally, which
    // needs to see these.
    let runId: string | undefined;
    let startedAt: string | undefined;
    let runRecordWritten = false;
    // `true` only once THIS invocation has itself set operationInFlight
    // (post-commit, see "Gate structure" above) — mirrors apply()'s
    // identically-named, identically-reasoned flag.
    let ownsOperationInFlight = false;
    // `true` once a call that genuinely attempted to release the durable lock
    // has completed — mirrors apply()'s identically-named flag and its exact
    // rationale (avoid a redundant RunService.releaseRun round-trip on the
    // overwhelmingly common already-released-via-persistRunRecord path).
    let lockReleased = false;
    let capturedChangeSummary: ChangeSummary = {};
    // Hoisted so the post-settlement `resolveChangeSummaryFallback` call can
    // run outside the try block below — mirrors apply()'s identical hoist.
    let capturedStack: Stack | undefined;
    // The id ElectronStoreService.recordPulumiLockAttempt returns — mirrors
    // apply()'s identically-named field and its exact clear/leave-behind
    // rules (see "Does stack.destroy() take the DIY backend lock?" above).
    let lockAttemptId: string | undefined;
    const logLines: string[] = [];

    // Same internal-controller pattern as preview()/apply() — see apply()'s
    // TSDoc for the full rationale, including the named-`onAbort`-
    // with-unconditional-removal handling.
    const internalController = new AbortController();
    const onAbort = (): void => internalController.abort();
    this.linkShutdownSignal(internalController, onAbort);
    if (signal) {
      if (signal.aborted) {
        internalController.abort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    let operationPromise: Promise<DestroyResult> | undefined;
    let operationSettled = false;

    try {
      // Single abort check for this method's whole synchronous prologue
      // (gate steps 2-3 below — the config-presence checks and the token
      // consumption) — nothing yields between here and the createRun()
      // `await` further down, so a second check partway through that
      // prologue could never observe a state change (nothing else runs on
      // this thread in between) and would be dead code — deliberately not
      // duplicated here, unlike preview()/apply(), where each such check
      // sits after a genuine `await` and is therefore live.
      if (internalController.signal.aborted) {
        return undefined;
      }

      // --- Gate step 2: pure, synchronous config-presence checks — state
      // bucket/region configured, a stack has actually been created. NOT
      // forced to precede the token by the governing spec (unlike gate step
      // 4's ordering relative to step 3, below) — placed here as a
      // deliberate choice so a call that was always going to fail an
      // ordinary "is anything even deployed yet" check doesn't also burn
      // the operator's single-use confirmation token. See this method's
      // TSDoc, "Gate structure", for the full forced-vs-chosen breakdown. ---
      const stateBucket = this.store.get('bootstrap')?.stateBucket;
      const stateBucketRegion = this.store.get('aws')?.region;
      if (!stateBucket || !stateBucketRegion) {
        throw new Error(
          'Cannot run pulumi destroy: the state bucket / AWS region has not been configured yet. ' +
            'Complete the bootstrap step before destroying.',
        );
      }
      const stackExists = hasEverCreatedOrSelectedStack(this.store);
      if (!stackExists) {
        throw new Error(
          'Cannot run pulumi destroy: no Pulumi stack has ever been created for this installation ' +
            '(no Pulumi stack initialization on record) — nothing to destroy.',
        );
      }

      // --- Gate step 3: THE authoritative safety gate — still fully
      // synchronous, still with nothing async above it (step 2 above is
      // also synchronous, so this property holds regardless of their
      // relative order), so token consumption remains atomic for two calls
      // racing on the SAME token: JS's own run-to-completion semantics mean
      // whichever call's `.next()` runs first executes this whole line
      // (and the synchronous clear inside assertFreshDestroyConfirmation)
      // to completion before the other call's `.next()` is even invoked.
      // THIS is the check that is genuinely forced to precede gate step 4
      // (createRun) — see this method's TSDoc, "Gate structure". ---
      this.assertFreshDestroyConfirmation(confirmationToken, stateBucket, stateBucketRegion);

      // --- Gate step 4: THE atomic, authoritative durable-lock reservation
      // (mirrors apply()'s gate step 8 exactly) — this is the ordering
      // constraint gate step 3 above is genuinely forced to precede. ---
      const initiator = PulumiService.resolveInitiator();
      const reservedRunId = preMintedRunId ?? randomUUID();
      await this.getRunLockService().createRun('destroy', initiator, reservedRunId);

      if (internalController.signal.aborted) {
        // Aborted while acquiring the durable lock — nothing else was ever
        // reserved (operationInFlight untouched, no active-run buffer), so
        // releasing the lock is the entire undo.
        try {
          await this.getRunLockService().releaseRun(reservedRunId);
        } catch (err) {
          logger.warn('pulumi destroy: failed to release the durable lock after an early abort', {
            reservedRunId,
            error: errMessage(err),
          });
        }
        return undefined;
      }

      // --- Gate step 5: the SAME post-createRun operationInFlight TOCTOU
      // re-check apply() performs — see this method's TSDoc, "Gate structure".
      // Also re-checks `stackInitInFlight`, mirroring apply()'s identical
      // check and for the identical reason — `initializeStack()` never
      // touches `operationInFlight`, so this recheck would otherwise have no
      // way to see a concurrently-running stack initialization at all. ---
      if (this.operationInFlight || this.stackInitInFlight) {
        const inFlight = this.operationInFlight ?? 'initializeStack()';
        try {
          await this.getRunLockService().releaseRun(reservedRunId);
        } catch (err) {
          logger.warn(
            'pulumi destroy: failed to release the durable lock after the local-workspace re-check refused',
            {
              reservedRunId,
              inFlight,
              error: errMessage(err),
            },
          );
        }
        throw new Error(
          `pulumi destroy refused: ${inFlight} is already in flight against the shared workspace; wait for it ` +
            'to finish before retrying. (The durable lock this call just acquired has been released.)',
        );
      }

      // --- Gate step 6: commit. Nothing above this line has left anything
      // reserved that survives a refusal (see "Gate structure" above): the
      // token is the only non-idempotent thing consumed before this point,
      // and it is spec-mandated to be spent regardless of what happens
      // afterward — there is no "un-consume" for a refusal that follows it. ---
      this.operationInFlight = 'destroy';
      ownsOperationInFlight = true;
      runId = reservedRunId;
      this.beginActiveRun(runId);
      startedAt = new Date().toISOString();

      let destroyError: unknown;
      let errorRedactionSet = new Set<string>();
      try {
        const stack = await this.workspace.getOrCreateStack({
          // See this method's TSDoc, "No-op inline program": the program never depends on the configuration object.
          program: async () => ({}),
          stateBucket,
          stateBucketRegion,
          backendReady: true,
        });
        capturedStack = stack;

        // --- Chunk-streaming setup — identical algorithm to preview()/apply() ---
        const buffers: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' };
        const queue: PulumiRunChunk[] = [];
        let wake: (() => void) | null = null;
        const notify = (): void => {
          wake?.();
          wake = null;
        };
        const redactedEnvironmentValues = await this.loadRedactionSet(stack);
        errorRedactionSet = redactedEnvironmentValues;
        const push = (chunk: PulumiRunChunk): void => {
          queue.push({ ...chunk, line: PulumiService.redactEnvironmentValues(chunk.line, redactedEnvironmentValues) });
          notify();
        };
        const handleData = (stream: 'stdout' | 'stderr', data: string): void => {
          buffers[stream] += data;
          const lines = buffers[stream].split(/\r?\n/);
          buffers[stream] = lines.pop() ?? '';
          for (const line of lines) {
            push({ stream, line });
          }
        };
        const onOutput = (out: string): void => handleData('stdout', out);
        const onError = (err: string): void => handleData('stderr', err);
        const onEvent = (event: EngineEvent): void => {
          if (event.summaryEvent) {
            // See this method's TSDoc, "changeSummary", for why this is
            // handled like apply(), not preview().
            capturedChangeSummary = event.summaryEvent.resourceChanges;
          }
        };

        // Lock-recovery wiring — the identical mechanism apply() established,
        // reused verbatim; see this method's TSDoc, "Does
        // stack.destroy() take the DIY backend lock?".
        lockAttemptId = this.store.recordPulumiLockAttempt(PULUMI_STACK_NAME);

        const attemptDestroy = (innerSignal: AbortSignal): Promise<DestroyResult> =>
          this.runWithOwnOrphanLockRecovery(
            stack,
            'destroy',
            { runId },
            innerSignal,
            () => stack.destroy({ onOutput, onError, onEvent, signal: innerSignal }),
          );

        const recoverResult = async (): Promise<DestroyResult> => {
          const summary = await stack.info();
          if (summary && summary.result !== 'succeeded') {
            logger.warn(
              'pulumi destroy leaked-promise recovery: stack.info() does not report "succeeded" — trusting the ' +
                'SDK-verified leak-check proof anyway (see PulumiLeakedPromise.ts, "provably sufficient")',
              { runId, result: summary.result },
            );
          }
          return {
            stdout: '',
            stderr: '',
            summary: summary ?? {
              kind: 'destroy',
              startTime: new Date(),
              endTime: new Date(),
              message: '',
              environment: {},
              config: {},
              result: 'succeeded',
              version: 0,
            },
          };
        };

        operationPromise = runWithEscalatingCancellation(
          (innerSignal) => runTreatingLeakedPromiseAsSuccess(() => attemptDestroy(innerSignal), recoverResult),
          internalController.signal,
        );

        const onOperationSettled = (): void => {
          for (const stream of ['stdout', 'stderr'] as const) {
            if (buffers[stream].length > 0) {
              push({ stream, line: buffers[stream] });
              buffers[stream] = '';
            }
          }
          operationSettled = true;
          notify();
        };
        operationPromise.then(onOperationSettled, onOperationSettled);

        while (true) {
          if (queue.length > 0) {
            const chunk = queue.shift()!;
            logLines.push(chunk.line);
            this.recordRunChunk(runId, chunk);
            yield chunk;
            continue;
          }
          if (operationSettled) {
            break;
          }
          await new Promise<void>((resolveWait) => {
            wake = resolveWait;
          });
        }

        await operationPromise;
      } catch (err) {
        destroyError = err;
      }

      // Clear the lock-ownership record on every settlement EXCEPT a forceful
      // escalation — mirrors apply()'s identical rationale ("Force-close
      // safety net").
      if (lockAttemptId !== undefined && !(destroyError instanceof PulumiOperationEscalatedError)) {
        this.store.clearPulumiLockAttempt(lockAttemptId);
        lockAttemptId = undefined;
      }

      const wasAborted =
        destroyError instanceof PulumiOperationNotStartedError ||
        destroyError instanceof PulumiOperationAbortedError ||
        destroyError instanceof PulumiOperationEscalatedError;

      if (!wasAborted && !destroyError && capturedStack) {
        capturedChangeSummary = await this.resolveChangeSummaryFallback(
          capturedStack,
          capturedChangeSummary,
          'destroy',
          new Date(startedAt),
        );
      }

      const outcome: PulumiDestroyOutcome = wasAborted
        ? { kind: 'aborted' }
        : destroyError
          ? {
              kind: 'failed',
              error:
                destroyError instanceof PulumiUnrecognizedLockError
                  ? destroyError
                  : new PulumiDestroyError(PulumiService.redactedErrorMessage(destroyError, errorRedactionSet)),
            }
          : { kind: 'success', result: { runId, changeSummary: capturedChangeSummary } };

      if (outcome.kind === 'failed') {
        logger.error('pulumi destroy: operation failed', {
          runId,
          error: outcome.error.message,
        });
      }

      runRecordWritten = true;
      this.writeRunLog(runId, logLines);
      this.endActiveRun(runId);

      const completedAt = new Date().toISOString();
      const exitCode = outcome.kind === 'aborted' ? null : outcome.kind === 'success' ? 0 : 1;
      const resultChangeSummary = outcome.kind === 'success' ? outcome.result.changeSummary : capturedChangeSummary;

      try {
        this.writeRunRecord(
          runId,
          'destroy',
          startedAt,
          completedAt,
          exitCode,
          undefined,
          undefined,
          undefined,
          resultChangeSummary,
        );
      } catch (err) {
        throw new PulumiRunPersistError(runId, PulumiService.toDestroyOperationOutcome(outcome), err);
      }

      if (outcome.kind === 'success') {
        // Cache invalidation (see this method's TSDoc, "Cache invalidation").
        //
        // Runs BEFORE `persistRunRecord` below, not after — mirrors apply()'s
        // identical reasoning (see that method's own TSDoc, "Cache
        // invalidation"): `persistRunRecord` reads `runsTableName` off a
        // cache this same call clears, so invalidating afterward would let
        // this destroy's own run-record write resolve against PRE-destroy
        // cached outputs.
        try {
          this.getConfigCacheInvalidator().invalidateCache();
        } catch (err) {
          logger.warn('pulumi destroy: failed to invalidate the stack-outputs cache after a successful destroy', {
            runId,
            error: errMessage(err),
          });
        }

        // Clear the in-flight flag NOW — mirrors apply()'s identical fix (see
        // that method's own comment at its matching call site for the full
        // rationale). Without this, a concurrent `getStackOutputs()` call
        // landing between this invalidation and the outer `finally`'s later
        // clear would re-poison the cache with a false "not deployed" `null`
        // for `STACK_OUTPUTS_NULL_TTL_MS`, right after this destroy's own
        // success just cleared it.
        //
        // Also reset `ownsOperationInFlight` here — mirrors apply()'s
        // identical fix — so the outer `finally`'s gated clear can't null
        // out a successor operation's guard if one claims
        // `operationInFlight` before this call reaches that `finally`.
        this.operationInFlight = null;
        ownsOperationInFlight = false;
      }

      await this.persistRunRecord(
        runId,
        'destroy',
        startedAt,
        completedAt,
        exitCode,
        undefined,
        undefined,
        undefined,
        resultChangeSummary,
      );
      // See lockReleased's own doc comment — persistRunRecord's own
      // RunRecordService.persist has now attempted the release too.
      lockReleased = true;

      if (outcome.kind === 'aborted') {
        return undefined;
      }
      if (outcome.kind === 'success') {
        return outcome.result;
      }
      throw outcome.error;
    } finally {
      // Mirrors apply()'s abort-listener cleanup — see apply()'s TSDoc.
      signal?.removeEventListener('abort', onAbort);
      this.shutdownController.signal.removeEventListener('abort', onAbort);

      // Covers the force-closed generator case — see apply()'s identical
      // block for the full rationale; mirrored here verbatim except for the
      // Pulumi-operation-specific types.
      if (operationPromise && !operationSettled) {
        internalController.abort();
        let forceCloseSettlement: unknown;
        await operationPromise.then(
          () => {
            forceCloseSettlement = undefined;
          },
          (err: unknown) => {
            forceCloseSettlement = err;
          },
        );
        if (lockAttemptId !== undefined && !(forceCloseSettlement instanceof PulumiOperationEscalatedError)) {
          this.store.clearPulumiLockAttempt(lockAttemptId);
          lockAttemptId = undefined;
        }
      }

      if (runId !== undefined) {
        this.endActiveRun(runId);
      }
      if (runId !== undefined && startedAt !== undefined && !runRecordWritten) {
        logger.warn('pulumi destroy cancelled — generator force-closed while running', { runId });
        this.writeRunLog(runId, logLines);
        const completedAt = new Date().toISOString();
        try {
          this.writeRunRecord(
            runId,
            'destroy',
            startedAt,
            completedAt,
            null,
            undefined,
            undefined,
            undefined,
            capturedChangeSummary,
          );
        } catch {
          // Nothing meaningful to do with a persistence failure while the
          // generator is already tearing down for an unrelated reason.
        }
        await this.persistRunRecord(
          runId,
          'destroy',
          startedAt,
          completedAt,
          null,
          undefined,
          undefined,
          undefined,
          capturedChangeSummary,
        );
        // See lockReleased's own doc comment — this fallback's own
        // persistRunRecord call has now attempted the release too.
        lockReleased = true;
      }

      // Reset the LOCAL in-process mutex BEFORE the (rare, best-effort)
      // durable-lock backstop below — mirrors apply()'s identical
      // hardening and rationale.
      if (ownsOperationInFlight) {
        this.operationInFlight = null;
      }

      // Mirrors apply()'s backstop verbatim — skipped entirely once
      // lockReleased is already true (the overwhelmingly common case); see
      // apply()'s TSDoc for the full rationale of why this exists at all
      // (the one path that skips persistRunRecord entirely: writeRunRecord
      // itself throwing).
      if (runId !== undefined && !lockReleased) {
        try {
          await this.getRunLockService().releaseRun(runId);
        } catch (err) {
          logger.warn('pulumi destroy: failed to release the durable lock as a backstop', {
            runId,
            error: errMessage(err),
          });
        }
      }
    }
  }

  // @spec IAC-RUN-RBK-002, IAC-RUN-RBK-004
  /**
   * Resolves the configuration-object version that was live immediately
   * before the given `apply` run — the target {@link confirmRollback} would
   * restore. Read-only: performs no write.
   * Safe to call twice for the same `applyRunId`: once to preview the
   * rollback target for an operator's confirmation dialog, and again,
   * immediately before the actual restore write, inside
   * {@link confirmRollback} — so a version that expires in the window
   * between the two calls is still caught before anything is written.
   *
   * Looks up `applyRunId` via {@link getRunRecordPersister}, validates it's
   * an `apply` run with a recorded `configVersionId`, then walks the
   * complete `listVersions` history for the configuration object: since
   * {@link RemoteFileStore.listVersions} returns versions newest-first, the
   * version "live before" the apply run is the entry immediately *after*
   * the apply's own `configVersionId` in that array (one step further back
   * in time).
   *
   * @param applyRunId - The `runId` of the `apply` run to resolve a rollback target for.
   * @throws {@link RollbackTargetNotFoundError} when no run record exists for `applyRunId`.
   * @throws {@link RollbackNotApplyRunError} when the record isn't an `apply` run.
   * @throws {@link RollbackNoConfigVersionError} when the apply run has no recorded configuration version id.
   * @throws {@link RollbackVersionMissingError} when no earlier configuration version exists in the version history.
   */
  async resolveRollbackTarget(applyRunId: string): Promise<{ versionId: string; lastModified: Date }> {
    logger.debug('PulumiService.resolveRollbackTarget: resolving rollback target', { applyRunId });
    const record = await this.getRunRecordPersister().getByRunId(applyRunId);
    if (!record) {
      throw new RollbackTargetNotFoundError(applyRunId);
    }
    if (record.kind !== 'apply') {
      throw new RollbackNotApplyRunError(applyRunId, record.kind);
    }
    if (!record.configVersionId) {
      throw new RollbackNoConfigVersionError(applyRunId);
    }

    const key = CONFIGURATION_OBJECT_KEY;
    const versions = await this.getRemoteFileStore().listVersions(key);
    const index = versions.findIndex((v) => v.versionId === record.configVersionId);
    const prior = index === -1 ? undefined : versions[index + 1];
    if (!prior) {
      throw new RollbackVersionMissingError(record.configVersionId);
    }
    return prior;
  }

  // @spec IAC-ENGINE-REDACT-002, IAC-ENGINE-REDACT-003, IAC-ENGINE-REDACT-004
  /**
   * Builds the set of game-server environment values to scrub from an operation's output, persisted log and error
   * text. Preview, apply and destroy all use it. The primary source is the stack state (`appliedGameServers`), because
   * the engine prints deployed values, including the old side of a `~ value: "old" => "new"` diff; the configuration is
   * added as a second source for values about to be deployed.
   *
   * @remarks
   * A stack with no outputs yet (a first-ever apply) has no deployed secrets, so the state source is empty and the
   * configuration still applies. The Pulumi CLI prints `{}` for such a stack, but if `outputs()` throws, the stack
   * is still treated as stateless when its update history reads back empty; a throw on a stack that has history, or
   * a history that cannot be read, fails the operation. The set iterates longest-first so a shorter value that prefixes a longer one cannot
   * leave the longer value's suffix exposed.
   * @param stack - The stack the operation is about to run against.
   * @param deploymentConfig - The configuration the operation was built from; when omitted (destroy) the stored
   *   configuration object is read best-effort instead.
   * @returns The redaction set.
   * @throws Error when the stack state cannot be read, so the operation fails before any engine output exists.
   */
  private async loadRedactionSet(stack: Stack, deploymentConfig?: DeploymentConfig): Promise<Set<string>> {
    const outputs = await PulumiService.readOutputsOrEmpty(stack);
    const values = PulumiService.redactionValuesFromGameServers(outputs?.['appliedGameServers']?.value);
    if (deploymentConfig) {
      PulumiService.redactionValuesFromGameServers(deploymentConfig.gameServers).forEach((value) => values.add(value));
    } else {
      try {
        const obj = await this.getRemoteFileStore().get(CONFIGURATION_OBJECT_KEY);
        if (obj) {
          const stored = PulumiService.parseConfigurationObject(obj.body);
          PulumiService.redactionValuesFromGameServers(stored.gameServers).forEach((value) => values.add(value));
        }
      } catch (err) {
        logger.warn('PulumiService: could not read the deployment configuration to extend the output redaction set', {
          error: err instanceof SyntaxError ? 'configuration object is not valid JSON' : errMessage(err),
        });
      }
    }
    return new Set([...values].sort((a, b) => b.length - a.length));
  }

  /**
   * Reads the stack's outputs, treating a failed read as empty only when the stack has never been updated.
   *
   * @throws The read failure, when the stack has an update history or that history cannot be read either.
   */
  private static async readOutputsOrEmpty(stack: Stack): Promise<OutputMap> {
    try {
      return await stack.outputs();
    } catch (err) {
      if (!(await PulumiService.stackHasNoUpdates(stack))) {
        throw err;
      }
      logger.warn('PulumiService: stack outputs unreadable but the stack has no update history, treating state as empty', {
        error: errMessage(err),
      });
      return {};
    }
  }

  /**
   * Reports whether the stack has never completed or attempted an update, so its state is known to be empty.
   *
   * @param stack - The stack to inspect.
   * @returns `true` only when `stack.history()` resolves to no entries; `false` when it has entries or cannot be read.
   */
  private static async stackHasNoUpdates(stack: Stack): Promise<boolean> {
    try {
      return (await stack.history(1)).length === 0;
    } catch {
      return false;
    }
  }

  // @spec IAC-ENGINE-REGION-001
  /**
   * Returns `config` with `awsRegion` forced to the install's wizard region, ignoring any value stored in
   * `deployment-config.json`, so a stored region can never move or replace the stack. `region` is the
   * electron-store `aws.region`, the value `ConfigService.getRegion()` resolves and the state-backend region.
   *
   * @param config - The parsed deployment configuration.
   * @param region - The install's wizard region.
   * @returns A copy of `config` whose `awsRegion` is `region`.
   */
  private static withInstallRegion(config: DeploymentConfig, region: string): DeploymentConfig {
    return { ...config, awsRegion: region };
  }

  /**
   * Decodes the raw S3 configuration object for a preview/apply. Normalises the deprecated legacy https
   * shape because this read bypasses `DeploymentConfigService`, and the infra program requires `webPort`.
   *
   * @param body - The raw S3 object bytes.
   * @returns The normalised configuration.
   */
  private static parseConfigurationObject(body: Uint8Array): DeploymentConfig {
    return normalizeDeploymentConfigGames(JSON.parse(new TextDecoder().decode(body)) as DeploymentConfig);
  }

  /**
   * Best-effort parse of a raw configuration-object JSON document into a
   * {@link DeploymentConfig}. Mirrors `DeploymentConfigService.parseConfigContents`'s
   * body exactly (`JSON.parse` plus an object-shape check — HCL parsing was
   * dropped entirely, see `deploymentConfig.ts`'s file doc) but returns
   * `undefined` instead of throwing on either a malformed-JSON or
   * wrong-shape document, so its only caller, {@link computeRollbackDiff},
   * can degrade to "no diff" with a single `undefined` check rather than a
   * `try`/`catch` per parse. Not shared with `DeploymentConfigService` — see
   * {@link computeRollbackDiff}'s own TSDoc for why this class doesn't take
   * a `DeploymentConfigService` dependency just for this.
   */
  private static parseDeploymentConfigOrUndefined(raw: string): DeploymentConfig | undefined {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      logger.warn('PulumiService: failed to parse configuration JSON for a rollback diff', {
        error: errMessage(err),
      });
      return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      logger.warn('PulumiService: configuration JSON did not decode to an object for a rollback diff', {});
      return undefined;
    }
    return normalizeDeploymentConfigGames(parsed as DeploymentConfig);
  }

  // @spec IAC-RUN-RBK-003
  /**
   * Best-effort computation of how `targetVersionId` (a rollback target
   * identified by {@link resolveRollbackTarget}) differs from the current
   * configuration head — the `iac-rollback` spec's SHOULD-level "summarize
   * how the target configuration differs from the current one" enhancement,
   * layered on top of the already-working, spec-MUST
   * "identify the target version" behavior {@link resolveRollbackTarget}
   * provides on its own.
   *
   * ## Why a separate method rather than folding this into
   * `resolveRollbackTarget` itself
   *
   * `resolveRollbackTarget` is called twice per rollback: once by
   * `IacController.resolveRollback` to populate the operator's confirmation
   * dialog (where a diff is genuinely useful), and again by
   * {@link confirmRollback} to re-resolve the target immediately before the
   * restore write (where a diff would only add two unnecessary
   * `RemoteFileStore` reads to the write-guarded critical path, for a value
   * `confirmRollback` never uses). Keeping diff computation in its own
   * method means `confirmRollback`'s behavior is untouched: it still calls
   * the exact same `resolveRollbackTarget` it always has.
   *
   * ## Degradation
   *
   * Never throws. Any failure — the target version's bytes no longer
   * readable, the current head missing entirely, either document failing to
   * parse or decode to an object — is caught here, logged at `warn`, and
   * reported as `undefined`, so a diff-computation failure can never prevent
   * the operator from seeing the already-resolved target version. Callers
   * must treat an absent `diff` as "no diff available", not as an error.
   *
   * @param targetVersionId - The rollback target's `versionId`, as resolved
   *   by {@link resolveRollbackTarget}.
   * @returns `diff` comparing the target version against the current head (absent if it could not be computed), and
   *   `headEtag`, the etag of the head that was read (absent if the head was unreadable) — pass it to
   *   {@link confirmRollback} so the restore is conditional on the head the operator previewed.
   */
  async computeRollbackDiff(
    targetVersionId: string,
  ): Promise<{ diff?: DeploymentConfigDiff; headEtag?: string }> {
    logger.debug('PulumiService.computeRollbackDiff: computing rollback diff', { targetVersionId });
    let headEtag: string | undefined;
    try {
      const key = CONFIGURATION_OBJECT_KEY;
      const remoteFileStore = this.getRemoteFileStore();
      const [historic, head] = await Promise.all([
        remoteFileStore.getVersion(key, targetVersionId),
        remoteFileStore.get(key),
      ]);
      headEtag = head?.etag;
      if (!historic || !head) {
        logger.warn('PulumiService.computeRollbackDiff: target or current configuration bytes unavailable', {
          targetVersionId,
          historicFound: !!historic,
          headFound: !!head,
        });
        return { headEtag };
      }

      const target = PulumiService.parseDeploymentConfigOrUndefined(new TextDecoder().decode(historic.body));
      const current = PulumiService.parseDeploymentConfigOrUndefined(new TextDecoder().decode(head.body));
      if (!target || !current) {
        return { headEtag };
      }

      return { diff: diffDeploymentConfig(target, current), headEtag };
    } catch (err) {
      logger.warn('PulumiService.computeRollbackDiff: best-effort diff computation failed — omitting diff', {
        targetVersionId,
        error: errMessage(err),
      });
      return { headEtag };
    }
  }

  // @spec IAC-RUN-RBK-004, IAC-RUN-RBK-005, IAC-RUN-RBK-006, IAC-RUN-RBK-007, IAC-RUN-LOCK-007
  // @spec IAC-ENGINE-LOCK-009
  /**
   * Confirms a rollback of `applyRunId`: re-resolves the rollback target
   * (catching a late expiry before any write), restores its exact historic
   * bytes as the configuration object's new head version, then runs a plan
   * against that restored version — tagged `rolledBackFrom: applyRunId` —
   * reusing {@link previewCore} directly rather than duplicating its logic.
   *
   * @remarks
   * Restore and plan are one guarded unit: both happen inside a single
   * `try`/`finally` that owns {@link operationInFlight} (set to `'rollback'`,
   * a state distinct from `'preview'`) for its entire duration — acquired
   * before {@link resolveRollbackTarget} is even re-invoked, not merely
   * before the write, closing the window where a concurrent
   * `preview`/`up`/`destroy` could otherwise change the configuration
   * object's head between the re-resolve and the write. Without this, a
   * crashed controller or dropped IPC response after the restore write could
   * leave the restored configuration as head with no plan describing it.
   * This method never calls `RunLockService.createRun()` (the durable,
   * cross-process lock `apply`/`destroy` take) — like `preview`, it relies
   * only on the in-process {@link operationInFlight} guard. It calls
   * {@link previewCore} directly rather than `preview()` itself, since
   * `preview()` would either throw seeing the `'rollback'` state already set,
   * or race this method's own clear of the field in its `finally`.
   *
   * Once the restore has resolved successfully, anything that fails
   * afterward (a missing `versionId`, or `previewCore` itself throwing) is
   * handled by record-and-surface rather than attempting a second corrective
   * write: `ElectronStoreService.recordOrphanedRollback` writes a durable
   * marker naming `applyRunId`, the orphaned `restoredVersionId`, and the
   * failure (so a controller/UI can discover it even after an app restart),
   * then {@link PulumiRollbackPlanFailedError} is thrown synchronously.
   * Restoring the previous head as a second write was considered and
   * rejected — that write can fail too, compounding an orphan with an
   * unverified undo attempt. Failures BEFORE the restore resolves are NOT
   * compensating-semantics cases — nothing was written, so pre-existing
   * typed errors ({@link RollbackTargetNotFoundError} etc.) propagate
   * unwrapped.
   *
   * Returns the same `AsyncGenerator` shape `preview()` returns, so a caller
   * can watch the rollback's plan stream (log pane, chunks, `changeSummary`)
   * exactly like an ordinary `preview()` call.
   *
   * @param applyRunId - The `runId` of the `apply` run to roll back.
   * @param signal - Optional cancellation signal, forwarded to
   *   {@link previewCore}.
   * @param preMintedRunId - Optional caller-minted `runId` for the resulting
   *   plan run — must match {@link RUN_ID_PATTERN}.
   * @param expectedHeadEtag - The head etag returned by {@link computeRollbackDiff} at preview time; the restore
   *   write is conditional on it, so an edit made while the confirmation dialog was open fails with
   *   `OptimisticLockError` instead of being reverted.
   * @throws A descriptive `Error` if another `preview`/`up`/`destroy`/
   *   rollback is already in flight on this instance, or if `preMintedRunId`
   *   doesn't match {@link RUN_ID_PATTERN}.
   * @throws Same as {@link resolveRollbackTarget} — thrown before any write.
   * @throws {@link RollbackVersionMissingError} (reused) if the resolved
   *   version's bytes can no longer be read — the write never happens in
   *   that case either.
   * @throws {@link PulumiRollbackPlanFailedError} if the restore succeeded
   *   but the follow-up plan could not be completed.
   */
  async *confirmRollback(
    applyRunId: string,
    signal?: AbortSignal,
    preMintedRunId?: string,
    expectedHeadEtag?: string,
  ): AsyncGenerator<PulumiRunChunk, PulumiPreviewResult | undefined> {
    return yield* this.trackOperation(this.confirmRollbackOperation(applyRunId, signal, preMintedRunId, expectedHeadEtag));
  }

  /** The body of {@link confirmRollback}, split out so the public method can track it for {@link whenIdle}. */
  private async *confirmRollbackOperation(
    applyRunId: string,
    signal?: AbortSignal,
    preMintedRunId?: string,
    expectedHeadEtag?: string,
  ): AsyncGenerator<PulumiRunChunk, PulumiPreviewResult | undefined> {
    logger.debug('PulumiService.confirmRollback: confirming rollback', { applyRunId });
    if (this.operationInFlight) {
      throw new Error(
        `PulumiService.confirmRollback() cannot run while ${this.operationInFlight}() is already ` +
          'running; wait for it to finish before calling confirmRollback() again.',
      );
    }
    this.assertStackInitNotInFlight('confirmRollback');
    if (preMintedRunId !== undefined) {
      PulumiService.assertValidRunId(preMintedRunId);
    }
    this.operationInFlight = 'rollback';
    try {
      // Re-resolved here (not trusting a caller-cached result from an
      // earlier confirmation-dialog call to resolveRollbackTarget) so a
      // version that expired in the window between the two calls is still
      // caught before anything is written — see this method's TSDoc,
      // "Lock acquisition", for why this happens AFTER the lock is already
      // held rather than before.
      const target = await this.resolveRollbackTarget(applyRunId);
      const key = CONFIGURATION_OBJECT_KEY;
      const historic = await this.getRemoteFileStore().getVersion(key, target.versionId);
      if (!historic) {
        throw new RollbackVersionMissingError(target.versionId);
      }
      const rawConfig = new TextDecoder().decode(historic.body);

      // The restore write itself. Nothing above this line needs
      // compensating semantics on failure — the head is still whatever it
      // was before this call started. Everything below, once this resolves,
      // is inside the compensating-semantics boundary — see this method's
      // TSDoc, "Compensating semantics".
      const restored = await this.getDeploymentConfigService().restoreRawConfig(rawConfig, expectedHeadEtag);

      try {
        if (!restored.versionId) {
          throw new Error(
            'PulumiService.confirmRollback: DeploymentConfigService.restoreRawConfig did not return a versionId — ' +
              'is the configuration bucket versioned?',
          );
        }
        // Delegates into preview()'s core body directly — see this method's
        // TSDoc, "Why previewCore, not preview()". Passing `restored.versionId`
        // as the expected configVersionId means previewCore's own staleness
        // check doubles as this method's own guard against the head having
        // somehow changed out from under the lock this method is holding.
        return yield* this.previewCore(restored.versionId, signal, preMintedRunId, applyRunId);
      } catch (err) {
        const restoredVersionId = restored.versionId ?? target.versionId;
        logger.error('PulumiService.confirmRollback: rollback plan failed after the configuration was restored', {
          applyRunId,
          restoredVersionId,
          error: errMessage(err),
        });
        this.store.recordOrphanedRollback({
          applyRunId,
          restoredVersionId,
          failedAt: new Date().toISOString(),
          failureMessage: errMessage(err),
        });
        throw new PulumiRollbackPlanFailedError(applyRunId, restoredVersionId, err);
      }
    } finally {
      this.operationInFlight = null;
    }
  }

  // @spec IAC-ENGINE-LOCK-005
  // @spec IAC-RUN-LCLR-010, IAC-RUN-LCLR-011, IAC-RUN-LCLR-012
  /**
   * Clears an UNRECOGNIZED Pulumi backend lock after an operator has
   * explicitly confirmed they believe it's genuinely stale — the
   * human-confirmed counterpart to `apply()`/`destroy()`'s own internal
   * auto-reclaim of a *provable* own-orphan lock.
   *
   * @remarks
   * This method proves nothing about the lock it clears — by the time a
   * caller reaches it, `PulumiUnrecognizedLockError` has already said the
   * lock could NOT be proven this installation's own, and the confirmation
   * UI has already required an explicit, separately-worded confirmation.
   * This is the mechanical "do it" step once that human judgment call has
   * already been made.
   *
   * Refuses under BOTH {@link operationInFlight} and {@link stackInitInFlight}:
   * if this instance already has `preview`/`up`/`destroy`/`rollback` or
   * `initializeStack()` running, the lock the operator is looking at is
   * almost certainly the one that operation is correctly holding — clearing
   * it would let a second, uncoordinated `pulumi` invocation touch the same
   * state concurrently. This is a synchronous, top-of-function check only —
   * unlike `apply()`/`destroy()`, this method never itself sets
   * {@link operationInFlight}, so a narrow window remains where a fresh
   * operation legitimately starts and re-takes the lock between this check
   * and `stack.cancel()` actually running. That residual race is inherent to
   * clearing a lock at all (including the manual "delete the S3 lock object
   * by hand" recovery this replaces) — this method's safety property is
   * refusing the common case (an operation already running in THIS
   * instance), not eliminating every possible race with another instance.
   *
   * Passes a no-op inline program, mirroring `destroy()` — `stack.cancel()`
   * never runs the program or reads the deployment configuration object.
   * Only clears the lock; never retries the plan/apply/destroy that
   * originally hit the conflict — the operator resubmits separately.
   *
   * @param token - The single-use confirmation token minted by
   *   {@link mintLockClearConfirmationToken}.
   * @throws {@link PulumiOperationInFlightError} if another `preview`/`up`/
   *   `destroy`/`rollback` is already running against this shared workspace.
   * @throws A plain `Error` (via {@link assertStackInitNotInFlight}) if
   *   `initializeStack()` is currently running against this shared
   *   workspace.
   * @throws A descriptive `Error` if the state bucket/region isn't configured
   *   yet, or no Pulumi stack has ever been created for this installation.
   * @throws {@link LockClearNotConfirmedError} if `token` is missing, wrong,
   *   expired, or bound to a different target.
   * @throws {@link PulumiLockClearError} if `stack.cancel()` itself fails —
   *   the lock is still standing afterward exactly as it was before the
   *   attempt; never swallowed silently.
   */
  async clearStaleLock(token: string): Promise<void> {
    logger.debug('PulumiService.clearStaleLock: clearing confirmed-stale pulumi backend lock');
    if (this.operationInFlight) {
      throw new PulumiOperationInFlightError(this.operationInFlight);
    }
    this.assertStackInitNotInFlight('clearStaleLock');

    const stateBucket = this.store.get('bootstrap')?.stateBucket;
    const stateBucketRegion = this.store.get('aws')?.region;
    if (!stateBucket || !stateBucketRegion) {
      throw new Error(
        'Cannot clear the Pulumi backend lock: the state bucket / AWS region has not been configured yet. ' +
          'Complete the bootstrap step first.',
      );
    }
    const stackExists = hasEverCreatedOrSelectedStack(this.store);
    if (!stackExists) {
      throw new Error(
        'Cannot clear the Pulumi backend lock: no Pulumi stack has ever been created for this installation ' +
          '(no Pulumi stack initialization on record) — nothing to clear.',
      );
    }

    this.assertFreshLockClearConfirmation(token, stateBucket, stateBucketRegion);

    const stack = await this.workspace.getOrCreateStack({
      // See this method's TSDoc, "No-op inline program" — mirrors destroy()'s
      // identical reasoning for not depending on the deployment configuration
      // object.
      program: async () => ({}),
      stateBucket,
      stateBucketRegion,
      backendReady: true,
    });

    try {
      await stack.cancel();
    } catch (err) {
      logger.error('PulumiService.clearStaleLock: stack.cancel() failed', {
        stackName: PULUMI_STACK_NAME,
        error: errMessage(err),
      });
      throw new PulumiLockClearError(err);
    }

    logger.warn('pulumi backend lock cleared by explicit operator confirmation (unrecognized-lock recovery)', {
      stackName: PULUMI_STACK_NAME,
      // Reuses the same `os.userInfo().username` accessor `destroy()` already
      // logs with for accountability — this is a
      // state-mutating recovery action; the log line naming only the stack,
      // not who cleared it, would be a weaker forensic trail than the one
      // `destroy()` already leaves.
      initiator: PulumiService.resolveInitiator(),
    });
  }

  /**
   * Throws {@link DestroyNotConfirmedError} unless `token` is the most recently minted, unexpired, unconsumed destroy
   * token and the target it was minted against still matches the current one. On success the token is consumed so it
   * can never be replayed; on failure the pending mint is untouched, so a still-valid token stays usable.
   *
   * Fully synchronous (no `await`), which makes consumption atomic: of two interleaved calls carrying the same token,
   * whichever runs first consumes it and the other is refused. Every rejection logs its specific reason through
   * {@link logConfirmationRejected}, because this gate is the only thing standing between an accidental invocation and
   * destroying all managed infrastructure.
   *
   * @param token - The token supplied to {@link destroy}.
   * @param currentStateBucket - The configured state bucket right now.
   * @param currentStateBucketRegion - The configured state bucket region right now.
   * @throws {@link DestroyNotConfirmedError} when the token is missing, wrong, expired, superseded, consumed or bound
   *   to a different target.
   */
  private assertFreshDestroyConfirmation(
    token: string,
    currentStateBucket: string | undefined,
    currentStateBucketRegion: string | undefined,
  ): void {
    const current: PulumiTargetBinding = {
      stateBucket: currentStateBucket,
      stateBucketRegion: currentStateBucketRegion,
      stackName: PULUMI_STACK_NAME,
      projectName: PULUMI_PROJECT_NAME,
    };
    const result = this.destroyGate.assertFresh(token, current);
    if (result.ok) return;
    logConfirmationRejected('destroy', result, current);
    throw new DestroyNotConfirmedError();
  }

  /**
   * The lock-clear counterpart of {@link assertFreshDestroyConfirmation}: same gate semantics and logging, refusing with
   * {@link LockClearNotConfirmedError}.
   *
   * @param token - The token supplied to {@link clearStaleLock}.
   * @param currentStateBucket - The configured state bucket right now.
   * @param currentStateBucketRegion - The configured state bucket region right now.
   * @throws {@link LockClearNotConfirmedError} when the token is missing, wrong, expired, superseded, consumed or bound
   *   to a different target.
   */
  private assertFreshLockClearConfirmation(
    token: string,
    currentStateBucket: string | undefined,
    currentStateBucketRegion: string | undefined,
  ): void {
    const current: PulumiTargetBinding = {
      stateBucket: currentStateBucket,
      stateBucketRegion: currentStateBucketRegion,
      stackName: PULUMI_STACK_NAME,
      projectName: PULUMI_PROJECT_NAME,
    };
    const result = this.lockClearGate.assertFresh(token, current);
    if (result.ok) return;
    logConfirmationRejected('lock clear', result, current);
    throw new LockClearNotConfirmedError();
  }


  /**
   * Resolves the OS-level identity recorded as {@link RunLock.initiator} for
   * an apply — a plain `os.userInfo().username` lookup rather than
   * depending on a controller (none exists yet for Pulumi operations, and
   * {@link apply} is self-contained — see {@link getConfigurationBucket}'s
   * doc comment for the established precedent of duplicating a small
   * OS-level accessor rather than adding a dependency this class has no
   * other reason for).
   */
  private static resolveInitiator(): string {
    return userInfo().username;
  }

  /**
   * Reduces a {@link PulumiApplyOutcome} to the minimal
   * {@link PulumiOperationOutcome} shape {@link PulumiRunPersistError}
   * carries — mirrors {@link toOperationOutcome} exactly, for `apply`'s own
   * outcome type.
   */
  private static toApplyOperationOutcome(outcome: PulumiApplyOutcome): PulumiOperationOutcome {
    switch (outcome.kind) {
      case 'success':
        return { kind: 'success' };
      case 'aborted':
        return { kind: 'aborted' };
      case 'failed':
        return { kind: 'failed', error: outcome.error };
    }
  }

  /**
   * Reduces a {@link PulumiDestroyOutcome} to the minimal
   * {@link PulumiOperationOutcome} shape {@link PulumiRunPersistError}
   * carries — mirrors {@link toOperationOutcome}/{@link toApplyOperationOutcome}
   * exactly, for `destroy`'s own outcome type.
   */
  private static toDestroyOperationOutcome(outcome: PulumiDestroyOutcome): PulumiOperationOutcome {
    switch (outcome.kind) {
      case 'success':
        return { kind: 'success' };
      case 'aborted':
        return { kind: 'aborted' };
      case 'failed':
        return { kind: 'failed', error: outcome.error };
    }
  }

  /**
   * Reads and parses the persisted plan artifact's top-level `manifest.version`
   * field (e.g. `"v3.255.0"`) and strips a leading `v`, if present, before
   * returning — see {@link preview}'s TSDoc, "Engine-version stamping", for
   * why normalizing here (once, at write time) rather than leaving the
   * caller-facing format mismatch against `PulumiEngineService.getResolvedVersion()`'s
   * own un-prefixed shape for `apply`'s comparison to rediscover.
   */
  private readEngineVersionFromPlanArtifact(artifactPath: string): string {
    const parsed = JSON.parse(readFileSync(artifactPath, 'utf8')) as { manifest?: { version?: unknown } };
    const version = parsed.manifest?.version;
    if (typeof version !== 'string' || version.length === 0) {
      throw new Error(`Pulumi plan artifact "${artifactPath}" has no readable "manifest.version" field.`);
    }
    return version.replace(/^v/, '');
  }

  /**
   * Computes the SHA-256 hex digest covering both the persisted plan
   * artifact's bytes AND the deployment-config object's S3 version id the
   * plan ran against (the full staleness-refusal logic that re-derives and
   * compares this hash lives in {@link apply}).
   *
   * ## Exact algorithm
   *
   * `sha256(artifactBytes ++ utf8(configVersionId))` — the raw bytes of the
   * plan artifact at `artifactPath`, followed immediately (byte-for-byte
   * concatenation, no separator) by the UTF-8 encoding of `configVersionId`,
   * fed through a single SHA-256 digest pass:
   *
   * ```ts
   * createHash('sha256')
   *   .update(Buffer.concat([readFileSync(artifactPath), Buffer.from(configVersionId, 'utf8')]))
   *   .digest('hex')
   * ```
   *
   * A concatenation (rather than a hash-of-hashes, e.g.
   * `sha256(sha256(artifact) + sha256(configVersionId))`) was chosen because
   * it needs no second hash primitive and is trivially re-derivable by
   * `apply`'s apply-time verification: read the artifact bytes off disk, append
   * the UTF-8 bytes of the config version id the run record has on file,
   * hash once — exactly what this method does. No separator byte is
   * inserted between the two parts; this is safe (does not introduce an
   * ambiguity where two different `(artifact, versionId)` pairs could
   * collide on the same concatenated input) because neither input is
   * attacker- or operator-influenced in a way that matters here: the
   * artifact is a JSON file this app itself just wrote, and `configVersionId`
   * is an opaque S3-assigned version id — there is no scenario where varying
   * the split point between the two produces a meaningful second
   * interpretation of the same bytes.
   *
   * The engine version does NOT participate in this hash — see
   * {@link preview}'s TSDoc, "Engine-version stamping", for why it's a
   * separate stored field instead.
   *
   * Public (rather than `private`) so `apply`'s gate step 6
   * apply-time re-verification can re-read and re-hash the on-disk artifact
   * directly, rather than trusting the stored `planHash` alone to prove the
   * artifact on disk hasn't been swapped or tampered with.
   *
   * @throws Whatever `readFileSync` throws if `artifactPath` can't be read —
   *   wrapped by {@link preview} into {@link PulumiPlanHashError}.
   */
  computePlanHash(artifactPath: string, configVersionId: string): string {
    return createHash('sha256')
      .update(Buffer.concat([readFileSync(artifactPath), Buffer.from(configVersionId, 'utf8')]))
      .digest('hex');
  }

  /**
   * Reads and parses the persisted {@link PulumiRunRecord} for `runId` from
   * `<runsDir>/<runId>/run.json` (see {@link writeRunRecord}) — the
   * run-detail counterpart to {@link streamRunOutput}'s output feed. Returns
   * `null` (rather than throwing) when no `run.json` exists for `runId` yet
   * — e.g. the run is still in flight and hasn't settled, or `runId`
   * doesn't exist at all. Callers that need to distinguish "still running"
   * from "unknown run" should also consult `RunService.getCurrentLock()`
   * (the durable apply lock) or attempt a live {@link streamRunOutput}
   * subscription — exactly like `IacRunsController.get()` already does.
   *
   * @throws A plain `Error` synchronously if `runId` isn't a bare path
   *   segment matching {@link RUN_ID_PATTERN} (via {@link assertValidRunId}).
   */
  readRunRecord(runId: string): PulumiRunRecord | null {
    PulumiService.assertValidRunId(runId);
    const recordPath = join(this.getRunsDir(), runId, 'run.json');
    if (!existsSync(recordPath)) {
      return null;
    }
    return JSON.parse(readFileSync(recordPath, 'utf8')) as PulumiRunRecord;
  }

  /**
   * Reports whether {@link previewCore}'s persisted plan artifact exists on
   * disk for `runId` — `<runsDir>/<runId>/<runId>.plan.json`, the exact path
   * {@link apply}'s gate step 6 re-hashes (see that method's own "Gate
   * structure" doc section; this is Pulumi's `--save-plan` JSON artifact).
   * Used by `IacRunsController.get()` to distinguish a `plan` record that's
   * still applyable from one whose artifact has since been cleaned up.
   *
   * @throws A plain `Error` synchronously if `runId` isn't a bare path
   *   segment matching {@link RUN_ID_PATTERN} (via {@link assertValidRunId}).
   */
  hasPlanArtifact(runId: string): boolean {
    PulumiService.assertValidRunId(runId);
    return existsSync(join(this.getRunsDir(), runId, `${runId}.plan.json`));
  }

  /**
   * Reduces a {@link PulumiPreviewOutcome} (which carries the full
   * {@link PulumiPreviewResult} on success) to the minimal
   * {@link PulumiOperationOutcome} shape {@link PulumiRunPersistError}
   * carries — this method exists because `PulumiPreviewOutcome`
   * has richer per-operation shapes than the single cross-operation
   * `PulumiOperationOutcome` union `PulumiRunPersistError` is deliberately
   * kept to — see that type's own doc comment for why.
   */
  private static toOperationOutcome(outcome: PulumiPreviewOutcome): PulumiOperationOutcome {
    switch (outcome.kind) {
      case 'success':
        return { kind: 'success' };
      case 'aborted':
        return { kind: 'aborted' };
      case 'failed':
        return { kind: 'failed', error: outcome.error };
    }
  }

  /**
   * Registers a fresh, empty {@link PulumiActiveRunBuffer} for `runId`.
   */
  private beginActiveRun(runId: string): void {
    this.activeRuns.set(runId, {
      chunks: [],
      listeners: new Set(),
      settled: false,
      settledListeners: new Set(),
    });
  }

  /**
   * Appends `chunk` to `runId`'s {@link PulumiActiveRunBuffer} (a no-op if
   * no buffer is registered) and synchronously notifies every subscriber.
   */
  private recordRunChunk(runId: string, chunk: PulumiRunChunk): void {
    const active = this.activeRuns.get(runId);
    if (!active) return;
    active.chunks.push(chunk);
    for (const listener of active.listeners) {
      listener(chunk);
    }
  }

  /**
   * Marks `runId`'s {@link PulumiActiveRunBuffer} as settled and removes it
   * from {@link activeRuns}.
   */
  private endActiveRun(runId: string): void {
    const active = this.activeRuns.get(runId);
    if (!active) return;
    active.settled = true;
    for (const listener of active.settledListeners) {
      listener();
    }
    active.settledListeners.clear();
    this.activeRuns.delete(runId);
  }

  /**
   * Returns the single filesystem path every operation ({@link preview},
   * and later `up`/`destroy`) writes its captured stdout/stderr transcript
   * to — `<runsDir>/<runId>/pulumi.log`.
   */
  private getRunLogPath(runId: string): string {
    return join(this.getRunsDir(), runId, 'pulumi.log');
  }

  /**
   * Writes `lines` to `<runsDir>/<runId>/pulumi.log` in a single
   * `writeFileSync` call. Logs a WARN and swallows any failure — never
   * throws.
   */
  private writeRunLog(runId: string, lines: string[]): void {
    const runDir = join(this.getRunsDir(), runId);
    try {
      mkdirSync(runDir, { recursive: true });
      writeFileSync(this.getRunLogPath(runId), lines.map((line) => `${line}\n`).join(''));
    } catch (err) {
      logger.warn('failed to write pulumi run log', {
        runId,
        error: errMessage(err),
      });
    }
  }

  /**
   * Replays a finished run's persisted `pulumi.log` line-by-line as
   * `stdout`-tagged {@link PulumiRunChunk} values — the fallback path
   * {@link streamRunOutput} takes once `runId` is no longer in flight.
   *
   * @throws A plain `Error` when no `pulumi.log` exists for `runId`.
   */
  private async *replayRunLog(runId: string): AsyncGenerator<PulumiRunChunk, void> {
    const logPath = this.getRunLogPath(runId);
    if (!existsSync(logPath)) {
      throw new Error(`PulumiService.streamRunOutput(): no run found for runId "${runId}".`);
    }
    const contents = readFileSync(logPath, 'utf8');
    const lines = contents.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    for (const line of lines) {
      yield { stream: 'stdout', line };
    }
  }

  /**
   * Streams a run's output — live if `runId` is still in flight (replaying
   * every chunk buffered so far, then following live chunks until the run
   * settles), or by replaying the persisted `pulumi.log` if it's already
   * finished.
   *
   * @throws A plain `Error` (via {@link replayRunLog}) if `runId` is neither
   *   currently in flight nor has a persisted log on disk.
   */
  async *streamRunOutput(runId: string, signal?: AbortSignal): AsyncGenerator<PulumiRunChunk, void> {
    const active = this.activeRuns.get(runId);
    if (!active) {
      yield* this.replayRunLog(runId);
      return;
    }

    for (const chunk of active.chunks) {
      yield chunk;
    }
    if (active.settled) {
      return;
    }

    const queue: PulumiRunChunk[] = [];
    let wake: (() => void) | null = null;
    let done = false;

    const onChunk = (chunk: PulumiRunChunk): void => {
      queue.push(chunk);
      wake?.();
      wake = null;
    };
    const onSettled = (): void => {
      done = true;
      wake?.();
      wake = null;
    };
    const onAbort = (): void => {
      done = true;
      wake?.();
      wake = null;
    };

    active.listeners.add(onChunk);
    active.settledListeners.add(onSettled);
    signal?.addEventListener('abort', onAbort);

    try {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        if (done || signal?.aborted) {
          return;
        }
        await new Promise<void>((resolveWait) => {
          wake = resolveWait;
        });
      }
    } finally {
      active.listeners.delete(onChunk);
      active.settledListeners.delete(onSettled);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Writes a {@link PulumiRunRecord} to `<runsDir>/<runId>/run.json` once a
   * `preview`/`up`/`destroy` run has settled, including the
   * `changeSummary`/`engineVersion` parameters and `partialApply` (see
   * {@link PulumiRunRecord.partialApply}'s doc comment).
   *
   * @throws A descriptive `Error` (wrapping the underlying filesystem error
   *   as `cause`) if `mkdirSync`/`writeFileSync` fails.
   */
  private writeRunRecord(
    runId: string,
    kind: RunKind,
    startedAt: string,
    completedAt: string,
    exitCode: number | null,
    configVersionId: string | undefined,
    planHash: string | undefined = undefined,
    rolledBackFrom: string | undefined = undefined,
    changeSummary: ChangeSummary | undefined = undefined,
    engineVersion: string | undefined = undefined,
    partialApply: boolean | undefined = undefined,
  ): void {
    PulumiService.assertValidRunId(runId);
    const runDir = join(this.getRunsDir(), runId);
    const record: PulumiRunRecord = {
      runId,
      kind,
      startedAt,
      completedAt,
      exitCode,
      configVersionId,
      planHash,
      rolledBackFrom,
      changeSummary,
      engineVersion,
      partialApply,
    };
    try {
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, 'run.json'), JSON.stringify(record, null, 2));
    } catch (err) {
      logger.error('PulumiService.writeRunRecord: failed to write run record to disk', {
        runId,
        kind,
        error: errMessage(err),
      });
      throw new Error(
        `Failed to write pulumi run record to "${join(runDir, 'run.json')}": ` +
          `${errMessage(err)}`,
        { cause: err },
      );
    }
  }

  /**
   * Persists the cloud-agnostic run-history counterpart of
   * {@link writeRunRecord}'s local `run.json` write, via
   * {@link RunRecordPersister} (the real `RunRecordService` singleton,
   * resolved lazily via {@link getRunRecordPersister}). Best-effort: never
   * throws, logged and swallowed on failure. As a side
   * effect (via `RunRecordService.persist`'s own `finally`), this also
   * releases the durable apply lock {@link apply}'s gate step 8 acquired for
   * `runId` — see that method's TSDoc for why no separate release call is
   * needed here.
   */
  private async persistRunRecord(
    runId: string,
    kind: RunKind,
    startedAt: string,
    completedAt: string,
    exitCode: number | null,
    configVersionId: string | undefined,
    planHash: string | undefined = undefined,
    rolledBackFrom: string | undefined = undefined,
    changeSummary: ChangeSummary | undefined = undefined,
    engineVersion: string | undefined = undefined,
    partialApply: boolean | undefined = undefined,
  ): Promise<void> {
    try {
      await this.getRunRecordPersister().persist(
        {
          runId,
          kind,
          startedAt,
          completedAt,
          exitCode,
          configVersionId,
          planHash,
          rolledBackFrom,
          changeSummary,
          engineVersion,
          partialApply,
        },
        this.getRunLogPath(runId),
      );
    } catch (err) {
      logger.warn('failed to persist pulumi run record to RunRecordStore', {
        runId,
        kind,
        error: errMessage(err),
      });
    }
  }

  /**
   * Resolve the configured S3 configuration bucket name. Duplicates
   * `ConfigService.getConfigurationBucket()`'s exact resolution order
   * (env override, then `ElectronStoreService`'s `bootstrap.configurationBucket`)
   * rather than injecting `ConfigService` — `PulumiService` cannot depend on
   * `ConfigService` at all: `ConfigService.getStackOutputs()`
   * already depends on `PulumiService`, so the reverse dependency would be a
   * genuine circular import between the two service *class* files (not just
   * a `forwardRef()`-able Nest module cycle — see `RUN_RECORD_PERSISTER`'s
   * doc comment for the same reasoning applied to `RunRecordService`).
   * Duplicating this one small accessor mirrors the established precedent
   * `PulumiWorkspaceService`/`PulumiEngineService` already set for
   * `resolveUserDataPath()` (see either class's own doc comment for the
   * identical rationale).
   */
  private getConfigurationBucket(): string | null {
    const envOverride = process.env['HYVEON_CONFIG_BUCKET'];
    if (envOverride) return envOverride;
    return this.store.get('bootstrap')?.configurationBucket ?? null;
  }

  /**
   * Resolve the absolute path to the directory `preview()` (and later
   * `up`/`destroy`) writes per-run artifacts into —
   * `<runsDir>/<runId>/...`, holding a `.plan.json`/`pulumi.log`/`run.json`
   * trio. Duplicates `ConfigService.getRunsDir()`'s exact resolution
   * order (env override `RUNS_DIR_PATH`, then `<userData>/runs`, then
   * `<tmpdir>/hyveon-runs`) — see {@link getConfigurationBucket}'s doc
   * comment for why this can't inject `ConfigService` to reuse it directly.
   * Resolving to the SAME path `ConfigService.getRunsDir()` does (identical
   * env var, identical `userData` subdirectory) is deliberate, not
   * incidental — a run-history reader keyed only on `runId` must find it
   * regardless of which service resolved the path.
   */
  private getRunsDir(): string {
    const envOverride = process.env['RUNS_DIR_PATH'];
    if (envOverride) return resolve(envOverride);

    const userData = this.resolveUserDataPath();
    if (userData) {
      return join(userData, 'runs');
    }

    return join(tmpdir(), 'hyveon-runs');
  }

  /**
   * Resolve the directory `preview()`'s `createInfraProgram` call passes as
   * `InfraProgramOptions.lambdaBundlesDir` — `<lambdaBundlesDir>/<lambda-dir-name>/dist/handler.cjs`
   * is where `@hyveon/infra`'s `defineLambdas` expects each `@hyveon/lambda-*`
   * package's prebuilt bundle. Mirrors the three-tier resolution
   * `lambdas.ts`'s own "The lambda-bundle path contract" doc comment
   * prescribes for this exact call site (`app/packages/infra/src/lambdas.ts`,
   * search that phrase):
   *
   *  1. `HYVEON_LAMBDA_BUNDLES_DIR` env var — wins when set (dev/CI
   *     convenience, mirrors `getConfigurationBucket`'s `HYVEON_CONFIG_BUCKET`
   *     override).
   *  2. Electron packaged app (`app.isPackaged`) — `<resourcesPath>/lambda`.
   *  3. Dev/test fallback — `<repo>/app/packages/lambda` (each
   *     `@hyveon/lambda-*` package's own directory, one level below its
   *     `dist/handler.cjs`).
   *
   * **Known gap:** per `lambdas.ts`'s own doc
   * comment, the packaged-app branch above is NOT actually satisfiable
   * today — `app/packages/lambda/*\/dist/**` is not in `electron-builder.yml`'s
   * `files:`/`extraResources:` list (only `out/**` and the pinned
   * `node_modules/**` closures are). Making the packaged build actually find
   * a file there is a packaging/build-config change, tracked separately from
   * this method, which resolves the path faithfully either way.
   */
  private getLambdaBundlesDir(): string {
    const envOverride = process.env['HYVEON_LAMBDA_BUNDLES_DIR'];
    if (envOverride) return resolve(envOverride);

    if (this.readIsPackaged()) {
      const resourcesPath = this.readResourcesPath();
      if (resourcesPath) return join(resourcesPath, 'lambda');
    }

    return join(_APP_ROOT, 'app', 'packages', 'lambda');
  }

  /**
   * Whether the app is running as a packaged Electron build. One-line
   * delegate to the shared {@link sharedReadIsPackaged} (`electronRuntime.ts`) —
   * see {@link getConfigurationBucket}'s doc comment for why this can't
   * inject `ConfigService` to reuse a service-level accessor instead.
   */
  private readIsPackaged(): boolean {
    return sharedReadIsPackaged();
  }

  /**
   * `process.resourcesPath` when running inside a packaged Electron app, or
   * `undefined` otherwise. One-line delegate to the shared
   * {@link sharedReadResourcesPath} (`electronRuntime.ts`) — see
   * {@link getConfigurationBucket}'s doc comment for why.
   */
  private readResourcesPath(): string | undefined {
    return sharedReadResourcesPath();
  }

  /**
   * Returns the Electron `userData` directory when running inside an
   * Electron process, or `null` otherwise. One-line delegate to the shared
   * {@link sharedResolveUserDataPath} (`electronRuntime.ts`) — see
   * {@link getConfigurationBucket}'s doc comment for why `PulumiService`
   * can't inject `ConfigService` to reuse a service-level accessor instead.
   */
  private resolveUserDataPath(): string | null {
    return sharedResolveUserDataPath();
  }

  /**
   * Throws a descriptive `Error` unless `runId` is a bare path segment
   * matching {@link RUN_ID_PATTERN}.
   */
  private static assertValidRunId(runId: string): void {
    if (!RUN_ID_PATTERN.test(runId)) {
      throw new Error(`PulumiService: runId "${runId}" is not a valid run id.`);
    }
  }
}

/**
 * Thrown by `PulumiService.apply`/`.destroy`'s top-of-function
 * `operationInFlight` busy check when another operation is already running
 * against the shared workspace. A typed error (rather than a plain `Error`)
 * lets a controller map {@link inFlight} straight onto
 * `IacPlanAck.conflict` (which `iac.page.tsx` reads to drive
 * the renderer's busy-banner UX) without parsing a message string.
 */
export class PulumiOperationInFlightError extends Error {
  constructor(public readonly inFlight: 'preview' | 'up' | 'destroy' | 'rollback') {
    super(
      `PulumiService cannot run this operation while ${inFlight}() is already running; wait for ` +
        'it to finish before submitting another.',
    );
    this.name = 'PulumiOperationInFlightError';
  }
}

/**
 * Thrown by `PulumiService.initializeStack` for every failure —
 * tags exactly which of the three provisioning phases (`'engine'` /
 * `'plugins'` / `'operation'`) it happened during, so a caller (the
 * `iac.stack.initialize` IPC channel, then the wizard's stack-initialization
 * step) can show a specific, actionable error against the right step of its
 * 3-phase progress UI instead of a generic failure. See
 * {@link PulumiService.initializeStack}'s own TSDoc ("Error attribution") for
 * exactly how each underlying failure gets mapped to a phase.
 */
export class PulumiStackInitializationError extends Error {
  constructor(
    public readonly phase: PulumiProvisioningPhase,
    public readonly cause: unknown,
  ) {
    super(
      `Pulumi stack initialization failed during the "${phase}" phase: ` +
        `${errMessage(cause)}`,
    );
    this.name = 'PulumiStackInitializationError';
  }
}

/**
 * Thrown by `PulumiService.preview` when the Automation
 * API's `stack.preview()` call throws. Automation API failures are a thrown
 * `CommandError` (or a subclass, e.g. `ConcurrentUpdateError`), not a
 * process exit code, so this carries the SDK's own error as `cause` instead
 * of an `exitCode`.
 */
export class PulumiPreviewError extends Error {
  /** @param redactedMessage - The engine failure's text with environment values already scrubbed; the raw error is never retained. */
  constructor(redactedMessage: string) {
    super(`pulumi preview failed: ${redactedMessage}`);
    this.name = 'PulumiPreviewError';
  }
}

/**
 * Thrown by `PulumiService.apply` when the Automation API's `stack.up()`
 * call throws and the failure is a clean (non-partial) failure — see
 * {@link PulumiPreviewError}'s doc comment for why `cause` carries the
 * underlying failure. Distinct from {@link PulumiPartialApplyError},
 * which is thrown instead when the divergence happened partway
 * through applying resources rather than before any resource was touched.
 */
export class PulumiUpError extends Error {
  /** @param redactedMessage - The engine failure's text with environment values already scrubbed; the raw error is never retained. */
  constructor(redactedMessage: string) {
    super(`pulumi up failed: ${redactedMessage}`);
    this.name = 'PulumiUpError';
  }
}

/**
 * Thrown by `PulumiService.destroy` when the Automation API's
 * `stack.destroy()` call throws — see {@link PulumiPreviewError}'s doc
 * comment for why `cause` carries the underlying failure instead of an
 * `exitCode`.
 */
export class PulumiDestroyError extends Error {
  /** @param redactedMessage - The engine failure's text with environment values already scrubbed; the raw error is never retained. */
  constructor(redactedMessage: string) {
    super(`pulumi destroy failed: ${redactedMessage}`);
    this.name = 'PulumiDestroyError';
  }
}

/**
 * Thrown by `PulumiService.clearStaleLock` when the Automation
 * API's `stack.cancel()` call itself fails while attempting to clear an
 * operator-confirmed stale backend lock. Reshaped the same way as
 * {@link PulumiPreviewError}/{@link PulumiUpError}/{@link PulumiDestroyError}
 * — see {@link PulumiPreviewError}'s doc comment for why `cause` replaces an
 * `exitCode`. Distinct from those three in what the failure means: this is
 * never "some engine operation diverged partway through" — it means the
 * CLEAR ITSELF didn't work, so the lock the operator was trying to recover
 * from is still standing afterward exactly as it was before the attempt, and
 * `clearStaleLock`'s caller must not treat this as "the lock is now clear".
 */
export class PulumiLockClearError extends Error {
  constructor(public readonly cause: unknown) {
    super(
      `pulumi stack.cancel() failed while clearing the stale backend lock: ${errMessage(cause)}`,
    );
    this.name = 'PulumiLockClearError';
  }
}

/**
 * A single resource-level step the Automation API's `onEvent` stream
 * reported completing (via a `ResOutputsEvent`/`ResourcePreEvent` pair, per
 * `@pulumi/pulumi/automation/events.js`'s `StepEventMetadata`) before a
 * `stack.up()` call diverged partway through. Carried on
 * {@link PulumiPartialApplyError} so a caller (or the run-history UI)
 * can show exactly what already changed before the failure, rather than
 * only "the apply failed".
 */
export interface PulumiPartialApplyStep {
  /** The resource's URN, as reported by the engine event. */
  urn: string;
  /** The resource's Pulumi type token (e.g. `aws:ecs/cluster:Cluster`). */
  type: string;
  /** The operation the engine performed on this resource before the divergence. */
  op: OpType;
}

/**
 * Thrown by `PulumiService.apply` when `stack.up()` fails AFTER at
 * least one resource step has already been applied — i.e. the stack is now
 * in a state between its old and new desired states, distinct from a clean
 * failure ({@link PulumiUpError}) where nothing was touched before the
 * divergence. The Automation API's `onEvent` stream is what makes this
 * distinguishable at all: it reports each resource step as it completes, so
 * a failure partway through is directly observable rather than something a
 * caller would have to infer by re-reading state afterward.
 *
 * `completedSteps` is populated from whatever `StepEventMetadata` the
 * `onEvent` callback observed before the failure (see
 * {@link PulumiPartialApplyStep}) — this is the full per-resource fidelity
 * the SDK's event stream exposes (confirmed against
 * `@pulumi/pulumi/automation/events.js`), so `apply` populates it fully
 * rather than falling back to an empty array; an empty
 * array here would still be a truthful (if less useful) "apply failed
 * partway through, no completed-step detail available" signal if a future
 * caller ever constructs one without wiring up the event listener.
 */
export class PulumiPartialApplyError extends Error {
  constructor(
    public readonly completedSteps: PulumiPartialApplyStep[],
    redactedMessage: string,
  ) {
    super(
      `pulumi up failed partway through (${completedSteps.length} resource step(s) already applied): ` +
        `${redactedMessage}`,
    );
    this.name = 'PulumiPartialApplyError';
  }
}

/**
 * Thrown by {@link PulumiService.apply} before spawning the update
 * when the caller supplied a config-object version id (the version the
 * saved plan was generated against) and the S3 configuration object's
 * current head version no longer matches it.
 */
export class StalePlanError extends Error {
  constructor(key: string, bucket: string, expectedVersionId: string, actualVersionId: string | undefined) {
    super(
      `configuration object "${key}" in S3 bucket "${bucket}" is stale for this plan: expected version ` +
        `"${expectedVersionId}" to still be the current head, but the head version is now ` +
        `${actualVersionId ? `"${actualVersionId}"` : 'missing'}. Re-run preview() before applying.`,
    );
    this.name = 'StalePlanError';
  }
}

/**
 * Thrown by {@link PulumiService.apply}'s gate (step 1) when no run record
 * exists at all for the supplied `planRunId`. `RunRecordService`'s own
 * `RunRecordNotFoundError` exists but is scoped to `approveRun`'s call
 * site, not `apply`'s gate, so a distinct class is added here following
 * this file's `Pulumi*Error` house style.
 */
export class PulumiPlanRunNotFoundError extends Error {
  constructor(public readonly planRunId: string) {
    super(`No plan run found for planRunId "${planRunId}" — cannot apply.`);
    this.name = 'PulumiPlanRunNotFoundError';
  }
}

/**
 * Thrown by {@link PulumiService.apply}'s gate (step 2) when the run record
 * found for `planRunId` is not a `'plan'`-kind record — see
 * {@link PulumiPlanRunNotFoundError}'s doc comment for why this is its own
 * class rather than reusing `RunRecordService`'s `RunRecordNotPlanError`.
 */
export class PulumiPlanRunWrongKindError extends Error {
  constructor(
    public readonly planRunId: string,
    public readonly kind: RunKind,
  ) {
    super(`Run "${planRunId}" is a "${kind}" run, not a "plan" run, and cannot be applied.`);
    this.name = 'PulumiPlanRunWrongKindError';
  }
}

/**
 * Thrown by {@link PulumiService.apply}'s gate (step 2, a refinement of the
 * {@link PulumiPlanRunWrongKindError} check) when the record found for
 * `planRunId` is an `apply`-kind record with `partialApply: true` — i.e. a
 * PRIOR attempt on this same plan either genuinely diverged partway through
 * `stack.up()`, or never got to confirm it didn't (see
 * `RunRecordService.writePreflightMarker`'s doc comment):
 * either way, whether `stack.up()` already mutated real infrastructure for
 * this `planRunId` is unknown or affirmatively partial, so a second `apply()`
 * call for the SAME plan must be refused rather than silently retried.
 * `record.partialApply` is checked directly (never gated behind
 * `record.status === 'failed'` — see {@link RunRecord.partialApply}'s own
 * doc comment for why that would silently miss the cancelled-mid-apply
 * case), finally implementing the check this gate step's own long-standing
 * doc comment already described as correct. Distinct from the plain
 * {@link PulumiPlanRunWrongKindError} thrown for every OTHER non-`'plan'`
 * record (a clean success or a clean failure, neither of which is a
 * "was this actually partial?" case), so a caller/operator sees a message
 * that names the real reason a retry is refused instead of the generic
 * "wrong kind" wording.
 */
export class PulumiPartialApplyRetryBlockedError extends Error {
  constructor(
    public readonly planRunId: string,
    public readonly status: RunStatus,
  ) {
    super(
      `Apply refused for plan run "${planRunId}": a prior apply attempt against this plan did not confirm a ` +
        `clean completion (status "${status}", partialApply: true) — the deployed infrastructure may not match ` +
        'this plan anymore. Re-run preview() against current state instead of retrying this plan.',
    );
    this.name = 'PulumiPartialApplyRetryBlockedError';
  }
}

/**
 * Thrown by {@link PulumiService.apply}'s gate (step 3) when the plan run's
 * `approvedBy`/`approvedAt` are not both set — a typed error rather than a
 * bare string, since `apply` is self-contained and has no controller to
 * compose the message at the call site instead.
 */
export class PulumiPlanNotApprovedError extends Error {
  constructor(public readonly planRunId: string) {
    super(`Plan run "${planRunId}" has not been approved — approve it before applying.`);
    this.name = 'PulumiPlanNotApprovedError';
  }
}

/**
 * Thrown by {@link PulumiService.apply}'s gate (step 4) when the plan run's
 * approval is no longer within `APPROVAL_WINDOW_MS`
 * (`@hyveon/shared/runs.js`, `isApprovalExpired`) of `approvedAt` — see
 * {@link PulumiPlanNotApprovedError}'s doc comment for why this is a typed
 * class rather than a bare string.
 */
export class PulumiApprovalExpiredError extends Error {
  constructor(
    public readonly planRunId: string,
    public readonly approvedAt: string,
  ) {
    super(`Approval for plan run "${planRunId}" (approved at ${approvedAt}) has expired; re-approve before applying.`);
    this.name = 'PulumiApprovalExpiredError';
  }
}

/**
 * Thrown by {@link PulumiService.apply}'s gate (step 5) when the
 * caller-supplied `planHash` does not match the plan record's own stored
 * `planHash` — stops a forged or stale hash from ever reaching `stack.up()`.
 * See {@link PulumiPlanNotApprovedError}'s doc comment for why this is a
 * typed class rather than a bare string.
 */
export class PulumiPlanHashMismatchError extends Error {
  constructor(
    public readonly planRunId: string,
    public readonly recordPlanHash: string | undefined,
    public readonly suppliedPlanHash: string,
  ) {
    super(`Plan hash mismatch for run "${planRunId}": the supplied planHash does not match the approved plan's stored hash.`);
    this.name = 'PulumiPlanHashMismatchError';
  }
}

/**
 * Thrown by {@link PulumiService.apply}'s gate (step 6b) when the on-disk
 * plan artifact, re-hashed against the current configuration-object version
 * (`PulumiService.computePlanHash`), no longer matches the plan record's
 * stored `planHash` — even though gate step 6a already confirmed the
 * configuration-object version itself has NOT moved (that condition throws
 * {@link StalePlanError} instead, reusing that existing class). Since the
 * config version is provably unchanged by the time this check runs, a
 * mismatch here can only mean the artifact's own bytes differ from what was
 * hashed at plan time — the file was swapped or modified on disk since the
 * plan was reviewed. Also thrown, wrapping the underlying failure as
 * `cause`, if the artifact can't even be read/hashed. This is a distinct
 * class from {@link StalePlanError} because its shape
 * (`key`/`bucket`/`expectedVersionId`/`actualVersionId`) describes an S3
 * config-object version mismatch, not an artifact-bytes mismatch, so
 * reusing it here would misdescribe the failure.
 */
export class PulumiPlanArtifactStaleError extends Error {
  constructor(
    public readonly planRunId: string,
    public readonly artifactPath: string,
    public readonly cause?: unknown,
  ) {
    super(
      cause !== undefined
        ? `Failed to re-verify plan artifact "${artifactPath}" for run "${planRunId}" before apply: ` +
            `${errMessage(cause)}`
        : `Plan artifact "${artifactPath}" for run "${planRunId}" no longer matches its approved hash — it may ` +
            'have been modified since the plan was reviewed. Re-run preview() before applying.',
    );
    this.name = 'PulumiPlanArtifactStaleError';
  }
}

/**
 * Thrown by {@link PulumiService.apply}'s gate (step 7) when the plan
 * record's stamped `engineVersion` no longer matches
 * `PulumiEngineService.getResolvedVersion()` — the `iac-plan-apply-page`
 * spec's "Engine upgraded between plan and apply" scenario requires an
 * error that *names the version change*, which is why both versions are
 * carried and included in the message, following this file's
 * `Pulumi*Error` house style.
 */
export class PulumiEngineVersionMismatchError extends Error {
  constructor(
    public readonly planRunId: string,
    public readonly planEngineVersion: string | undefined,
    public readonly currentEngineVersion: string | undefined,
  ) {
    super(
      `Plan run "${planRunId}" was produced by Pulumi engine version "${planEngineVersion ?? 'unknown'}", but the ` +
        `currently resolved engine is "${currentEngineVersion ?? 'unknown'}" — an engine upgrade between plan and ` +
        'apply invalidates the plan. Re-run preview() before applying.',
    );
    this.name = 'PulumiEngineVersionMismatchError';
  }
}

/**
 * Thrown by {@link PulumiService.apply}'s gate (step 7b) when games that this apply would break are still running.
 * Nothing has been changed or locked; the plan stays applicable within its approval window once they are stopped.
 */
export class PulumiRunningGamesError extends Error {
  constructor(public readonly games: string[]) {
    super(
      `This apply would break games that are still running: ${games.join(', ')}. ` +
        `Stop ${games.length === 1 ? 'it' : 'them'}, then apply again.`,
    );
    this.name = 'PulumiRunningGamesError';
  }
}

/**
 * Thrown by `PulumiService.preview` when the saved plan artifact can't be
 * hashed (or its `manifest.version` read — see {@link PulumiService.readEngineVersionFromPlanArtifact})
 * after a successful `stack.preview()` call. Hashes the saved Pulumi
 * update-plan JSON file.
 */
export class PulumiPlanHashError extends Error {
  constructor(
    public readonly runId: string,
    public readonly artifactPath: string,
    public readonly cause: unknown,
  ) {
    super(
      `Failed to compute SHA-256 hash of plan artifact "${artifactPath}" for run "${runId}": ` +
        `${errMessage(cause)}`,
    );
    this.name = 'PulumiPlanHashError';
  }
}

/**
 * Generic terminal outcome shape for a Pulumi operation (`preview`/`up`/
 * `destroy`), carried by {@link PulumiRunPersistError}. Deliberately minimal
 * (no operation-specific `result` payload) — this only carries what
 * {@link PulumiRunPersistError.describeOutcome} actually needs to render a
 * message (`kind`, and the failure's `error` when `kind === 'failed'`).
 */
export type PulumiOperationOutcome =
  | { kind: 'success' }
  | { kind: 'aborted' }
  | { kind: 'failed'; error: Error };

/**
 * Thrown when persisting a run record (local artifact plus the
 * `RunRecordStore` write) fails after a `preview`/`up`/`destroy` operation
 * has already settled. Its `outcome` field is
 * {@link PulumiOperationOutcome} — there's no `exitCode` to branch on for a
 * Pulumi failure, so `describeOutcome` doesn't need a special case for an
 * `exitCode` property on `outcome.error`.
 */
export class PulumiRunPersistError extends Error {
  constructor(
    public readonly runId: string,
    public readonly outcome: PulumiOperationOutcome,
    public readonly cause: unknown,
  ) {
    super(
      `Failed to persist run record for run "${runId}" (outcome: ` +
        `${PulumiRunPersistError.describeOutcome(outcome)}): ` +
        `${errMessage(cause)}`,
    );
    this.name = 'PulumiRunPersistError';
  }

  /** Renders a {@link PulumiOperationOutcome} as a short phrase for the error message above. */
  private static describeOutcome(outcome: PulumiOperationOutcome): string {
    switch (outcome.kind) {
      case 'success':
        return 'succeeded';
      case 'aborted':
        return 'aborted';
      case 'failed':
        return `failed (${outcome.error.message})`;
    }
  }
}

/**
 * Thrown by {@link PulumiService.apply} when
 * `RunRecordService.writePreflightMarker` — the durable, in-doubt placeholder
 * record it writes immediately after gate step 8 acquires the apply lock, but
 * BEFORE `stack.up()` is ever called — itself fails. `apply`
 * fails closed on this: `stack.up()` is never reached, and the durable apply
 * lock gate step 8 just acquired is released explicitly in this same failure
 * path (NOT the ordinary post-settlement release {@link PulumiRunPersistError}'s
 * doc comment describes), since no infrastructure mutation has happened yet
 * and holding the lock for a run that never started would only wedge the
 * workspace for no reason. Distinct from {@link PulumiRunPersistError}, which
 * describes a persistence failure AFTER the operation has already settled —
 * this one is entirely pre-engine-call.
 */
export class PulumiPreflightMarkerError extends Error {
  constructor(
    public readonly planRunId: string,
    public readonly cause: unknown,
  ) {
    super(
      `pulumi apply refused: failed to write the durable pre-flight marker for plan run "${planRunId}" — aborting ` +
        `before stack.up() to fail closed (no infrastructure was touched): ` +
        `${errMessage(cause)}`,
    );
    this.name = 'PulumiPreflightMarkerError';
  }
}

/**
 * Thrown by {@link PulumiService.destroy} when it's called without
 * a fresh, valid confirmation token — call
 * `PulumiService.mintDestroyConfirmationToken()` first.
 */
export class DestroyNotConfirmedError extends Error {
  constructor() {
    super(
      'pulumi destroy refused: no fresh confirmation token was supplied. Call ' +
        'PulumiService.mintDestroyConfirmationToken() and pass the returned token to ' +
        'destroy() before it expires.',
    );
    this.name = 'DestroyNotConfirmedError';
  }
}

/**
 * Thrown by `PulumiService.clearStaleLock` when it's called without a
 * fresh, valid confirmation token — mirrors {@link DestroyNotConfirmedError}
 * exactly, for the lock-clear confirmation gate.
 */
export class LockClearNotConfirmedError extends Error {
  constructor() {
    super(
      'pulumi lock clear refused: no fresh confirmation token was supplied. Call ' +
        'PulumiService.mintLockClearConfirmationToken() and pass the returned token to ' +
        'clearStaleLock() before it expires.',
    );
    this.name = 'LockClearNotConfirmedError';
  }
}

/**
 * Thrown by the rollback flow when no run record
 * exists for the given `applyRunId`.
 */
export class RollbackTargetNotFoundError extends Error {
  constructor(public readonly applyRunId: string) {
    super(`No run record found for apply run "${applyRunId}" — cannot roll it back.`);
    this.name = 'RollbackTargetNotFoundError';
  }
}

/**
 * Thrown by the rollback flow when the run record
 * found for `applyRunId` isn't an `apply` run.
 */
export class RollbackNotApplyRunError extends Error {
  constructor(
    public readonly applyRunId: string,
    public readonly kind: RunKind,
  ) {
    super(`Run "${applyRunId}" is a "${kind}" run, not an "apply" run — only apply runs can be rolled back.`);
    this.name = 'RollbackNotApplyRunError';
  }
}

/**
 * Thrown by the rollback flow when the target apply
 * run has no recorded configuration-object version id — there's no version
 * history to roll back against.
 */
export class RollbackNoConfigVersionError extends Error {
  constructor(public readonly applyRunId: string) {
    super(`Apply run "${applyRunId}" has no recorded configuration version id — nothing to roll back.`);
    this.name = 'RollbackNoConfigVersionError';
  }
}

/**
 * Thrown by the rollback flow when the historic
 * configuration version a rollback would restore no longer exists.
 */
export class RollbackVersionMissingError extends Error {
  constructor(public readonly versionId: string) {
    super(
      `Historic configuration version "${versionId}" no longer exists — it may have expired. Nothing was written.`,
    );
    this.name = 'RollbackVersionMissingError';
  }
}

/**
 * Thrown by {@link PulumiService.confirmRollback} when the
 * historic configuration was successfully restored as the configuration
 * object's new head, but the follow-up plan {@link PulumiService.previewCore}
 * runs against it could not be completed — the `iac-rollback` spec's
 * "MUST NOT leave the restored configuration as the head with no plan
 * attached... silently" clause (see `confirmRollback`'s TSDoc, "Why restore
 * and plan are one guarded unit").
 *
 * This is the "record-and-surface" half of the chosen compensating-
 * semantics strategy (see `confirmRollback`'s TSDoc for why restore-the-
 * previous-head was rejected): by the time this is thrown,
 * `ElectronStoreService.recordOrphanedRollback` has already durably
 * recorded {@link restoredVersionId} against {@link applyRunId} — this
 * error is the SAME failure surfaced synchronously to whatever is driving
 * `confirmRollback`'s generator, so a caller doesn't need to separately poll
 * the store to learn the rollback didn't fully complete.
 */
export class PulumiRollbackPlanFailedError extends Error {
  constructor(
    public readonly applyRunId: string,
    public readonly restoredVersionId: string,
    public readonly cause: unknown,
  ) {
    super(
      `Rollback of apply run "${applyRunId}" restored configuration version "${restoredVersionId}" as the new ` +
        `head, but the follow-up plan could not be completed: ` +
        `${errMessage(cause)}. The restored configuration is now the head ` +
        'with no completed plan attached — this has been durably recorded via ' +
        'ElectronStoreService.recordOrphanedRollback() (readable via getOrphanedRollback()) for a later ' +
        'operator-facing surface to present. Retry the rollback, or restore a different version, to resolve it.',
      { cause },
    );
    this.name = 'PulumiRollbackPlanFailedError';
  }
}
