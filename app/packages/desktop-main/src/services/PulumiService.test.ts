/**
 * Unit tests for `PulumiService`: the error classes, and
 * `getStackOutputs()`'s "never deployed yet degrades to null, and — per the
 * follow-up review that caught this — NEVER throws for ANY failure"
 * behaviour.
 *
 * `PulumiWorkspaceService` is stubbed directly (not the underlying Pulumi
 * SDK) — `getStackOutputs()`'s own logic (the three pre-flight short-circuits
 * plus the outputs projection) is what's under test here, not
 * `getOrCreateStack`'s own workspace-construction behaviour, which has its
 * own dedicated test file (`PulumiWorkspaceService.test.ts`).
 */
import 'reflect-metadata';
import { describe, it, expect, vi } from 'vitest';
import type { ModuleRef } from '@nestjs/core';
import type { OpMap, OutputMap, Stack } from '@pulumi/pulumi/automation/index.js';
import type { ChangeSummary } from '@hyveon/shared';

// `vi.mock` factories are hoisted above every import/const in this module by
// Vitest's transform, so `loggerMock` must be built via `vi.hoisted` rather
// than a plain top-level `const` — mirrors `PulumiWorkspaceService.test.ts`'s
// identical `loggerMock` hoisting pattern.
const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../logger.js', () => ({ logger: loggerMock }));

import {
  PulumiService,
  PulumiPreviewError,
  PulumiUpError,
  PulumiDestroyError,
  PulumiPartialApplyError,
  StalePlanError,
  PulumiPlanHashError,
  PulumiRunPersistError,
  DestroyNotConfirmedError,
  RollbackTargetNotFoundError,
  RollbackNotApplyRunError,
  RollbackNoConfigVersionError,
  RollbackVersionMissingError,
} from './PulumiService.js';
import { PulumiBackendNotBootstrappedError, type PulumiWorkspaceService } from './PulumiWorkspaceService.js';
import { ElectronStoreService } from './ElectronStoreService.js';
import type { PulumiEngineService } from './PulumiEngineService.js';
import { SafeStorageService } from './SafeStorageService.js';

/**
 * Type-level-only conformance check between `@hyveon/shared`'s
 * `ChangeSummary` (deliberately duplicated, not imported, from
 * `@pulumi/pulumi/automation`'s own `OpMap` — see `changeSummary.ts`'s file
 * doc for why) and the real SDK's `OpMap`. Both assignments must typecheck
 * in both directions for the two types to have the exact same key set;
 * asserting this here means a future `@pulumi/pulumi` upgrade that adds or
 * removes an `OpType` member fails `app:typecheck` instead of silently
 * producing a `ChangeSummary` that's missing (or has an extra) key — TS
 * structural typing would otherwise let an object with EXTRA properties
 * satisfy a narrower type silently, so a mismatch could only ever surface as
 * a runtime data-loss bug without this check. Never executed — only ever
 * typechecked; the `_`-prefix satisfies this repo's eslint "unused vars must
 * match /^_/" allowance.
 */
const _changeSummaryMatchesOpMap: ChangeSummary = {} as OpMap;
const _opMapMatchesChangeSummary: OpMap = {} as ChangeSummary;

/** Builds a real `ElectronStoreService` (in-memory Map outside Electron) with the given fields pre-seeded. */
function makeStore(opts: {
  stateBucket?: string;
  stackInitialized?: boolean;
  awsRegion?: string;
} = {}): ElectronStoreService {
  const store = new ElectronStoreService(new SafeStorageService());
  if (opts.stateBucket !== undefined) {
    store.set('bootstrap', { stateBucket: opts.stateBucket, configurationBucket: '' });
  }
  if (opts.stackInitialized !== undefined) {
    // `PulumiService` uses `get('pulumi')?.stackInitialized === true` as its
    // `stackExists` proxy — see `PulumiWorkspaceService.getOrCreateStack`,
    // which sets this flag only after a real `Stack.createOrSelect` call
    // has succeeded once for this install.
    store.set('pulumi', { stackInitialized: opts.stackInitialized });
  }
  if (opts.awsRegion !== undefined) {
    store.set('aws', { region: opts.awsRegion });
  }
  return store;
}

/**
 * Stub `ModuleRef` — `preview()` resolves `RUN_RECORD_PERSISTER`/
 * `REMOTE_FILE_STORE` lazily via `ModuleRef.get(token, { strict: false })`
 * (see `PulumiService.ts`'s `getRunRecordPersister`/`getRemoteFileStore` and
 * `pulumi-service.module.ts`'s doc comment for why this isn't a normal
 * constructor-injected dependency). None of `getStackOutputs()`'s existing
 * tests ever reach `preview()`, so `get` throwing is intentional — it proves
 * a test that unexpectedly exercises the lazy-lookup path fails loudly
 * instead of silently resolving `undefined`.
 */
function makeModuleRef(): ModuleRef {
  return { get: vi.fn(() => { throw new Error('ModuleRef.get() was not expected to be called by this test'); }) } as unknown as ModuleRef;
}

/**
 * Stub `PulumiEngineService` — `apply()`'s gate depends on
 * `resolve()`/`getResolvedVersion()`. None of `getStackOutputs()`'s existing
 * tests ever reach `apply()`, so both methods throwing is intentional — it
 * proves a test that unexpectedly exercises the engine-version gate fails
 * loudly instead of silently resolving `undefined`.
 */
function makeEngine(): PulumiEngineService {
  return {
    resolve: vi.fn(() => { throw new Error('PulumiEngineService.resolve() was not expected to be called by this test'); }),
    getResolvedVersion: vi.fn(() => { throw new Error('PulumiEngineService.getResolvedVersion() was not expected to be called by this test'); }),
  } as unknown as PulumiEngineService;
}

/** Constructs a real `PulumiService` for tests, defaulting `moduleRef`/`engine` (added by tasks 7.1/7.2) to stubs unless a test overrides them. */
function makeService(
  workspace: PulumiWorkspaceService,
  store: ElectronStoreService,
  moduleRef: ModuleRef = makeModuleRef(),
  engine: PulumiEngineService = makeEngine(),
): PulumiService {
  return new PulumiService(workspace, store, moduleRef, engine);
}

/** Every field {@link makeStore} needs set for `getStackOutputs()` to reach the Pulumi call. */
const FULLY_CONFIGURED = { stateBucket: 'my-state-bucket', stackInitialized: true, awsRegion: 'us-east-1' };

/** Builds a `PulumiWorkspaceService` stub whose `getOrCreateStack` resolves to a stack stub wrapping `outputs`. */
function makeWorkspace(outputs: OutputMap | Error): PulumiWorkspaceService {
  const getOrCreateStack = vi.fn().mockImplementation(async () => {
    if (outputs instanceof Error) throw outputs;
    const stack: Partial<Stack> = { outputs: vi.fn().mockResolvedValue(outputs) };
    return stack as Stack;
  });
  return { getOrCreateStack } as unknown as PulumiWorkspaceService;
}

/** Wraps a plain value as a Pulumi `OutputValue`. */
function out(value: unknown) {
  return { value };
}

/** A minimal `OutputMap` covering every `StackOutputs` field, for the happy-path projection test. */
const FULL_OUTPUT_MAP: OutputMap = {
  awsRegion: out('us-west-2'),
  ecsClusterName: out('game-cluster'),
  ecsClusterArn: out('arn:aws:ecs:us-west-2:123:cluster/game-cluster'),
  subnetIds: out(['subnet-a', 'subnet-b']),
  securityGroupId: out('sg-game'),
  gameSecurityGroupIds: out({ minecraft: 'sg-minecraft' }),
  fileManagerSecurityGroupId: out('sg-files'),
  efsFileSystemId: out('fs-1'),
  efsAccessPoints: out({ minecraft: 'fsap-1' }),
  efsVolumeAccessPoints: out({ minecraft: { data: 'fsap-1' } }),
  domainName: out('example.com'),
  gameNames: out(['minecraft']),
  discordTableName: out('discord-table'),
  auditTableName: out('audit-table'),
  runsTableName: out('runs-table'),
  discordBotTokenSecretArn: out('arn:bot-token'),
  discordPublicKeySecretArn: out('arn:public-key'),
  fileBrowserCredentialSecretArn: out('arn:filebrowser-credential'),
  fileBrowserSchedulerRoleArn: out('arn:filebrowser-scheduler-role'),
  interactionsInvokeUrl: out('https://invoke.example.com/'),
  discordInteractionsUrl: out('https://discord.example.com/'),
  appliedGameServers: out({ minecraft: { image: 'x', cpu: 1024, memory: 2048, ports: [], volumes: [] } }),
};

// @spec IAC-ENGINE-OUT-001
describe('PulumiService.getStackOutputsStrict', () => {
  /** A workspace whose stack fails its outputs read and reports `updates` as its history. */
  function makeUnreadableWorkspace(updates: object[]): PulumiWorkspaceService {
    const stack = { outputs: vi.fn().mockRejectedValue(new Error('state timeout')), history: vi.fn().mockResolvedValue(updates) };
    const workspace: Partial<PulumiWorkspaceService> = { getOrCreateStack: vi.fn().mockResolvedValue(stack) };
    return workspace as PulumiWorkspaceService;
  }

  // @spec IAC-RUN-GATE-020
  it('should reject when the outputs of a stack with update history cannot be read', async () => {
    const service = makeService(makeUnreadableWorkspace([{ version: 1 }]), makeStore(FULLY_CONFIGURED));

    await expect(service.getStackOutputsStrict()).rejects.toThrow('state timeout');
  });

  // @spec IAC-RUN-GATE-019
  it('should return null when the outputs cannot be read but the stack was never updated', async () => {
    const service = makeService(makeUnreadableWorkspace([]), makeStore(FULLY_CONFIGURED));

    await expect(service.getStackOutputsStrict()).resolves.toBeNull();
  });
});

describe('PulumiService.getStackOutputs', () => {
  it('should return null without calling PulumiWorkspaceService when no state bucket is bootstrapped', async () => {
    const workspace = makeWorkspace(FULL_OUTPUT_MAP);
    const service = makeService(workspace, makeStore());

    await expect(service.getStackOutputs()).resolves.toBeNull();
    expect(workspace.getOrCreateStack).not.toHaveBeenCalled();
  });

  it('should return null without calling PulumiWorkspaceService when the stack has never been initialized (never deployed)', async () => {
    const workspace = makeWorkspace(FULL_OUTPUT_MAP);
    const service = makeService(workspace, makeStore({ stateBucket: 'my-state-bucket', awsRegion: 'us-east-1' }));

    await expect(service.getStackOutputs()).resolves.toBeNull();
    expect(workspace.getOrCreateStack).not.toHaveBeenCalled();
  });

  it('should return null without calling PulumiWorkspaceService when no aws region is stored', async () => {
    const workspace = makeWorkspace(FULL_OUTPUT_MAP);
    const service = makeService(
      workspace,
      makeStore({ stateBucket: 'my-state-bucket', stackInitialized: true }),
    );

    await expect(service.getStackOutputs()).resolves.toBeNull();
    expect(workspace.getOrCreateStack).not.toHaveBeenCalled();
  });

  // @spec IAC-ENGINE-OUT-002
  it('should return null without touching the shared workspace while initializeStack() is in flight', async () => {
    const hangingWorkspace: Partial<PulumiWorkspaceService> = {
      getOrCreateStack: vi.fn(() => new Promise<never>(() => {
        // Never resolves — keeps initializeStack() "in flight" for this test.
      })),
    };
    const service = makeService(hangingWorkspace as PulumiWorkspaceService, makeStore(FULLY_CONFIGURED));

    void service.initializeStack().catch(() => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(hangingWorkspace.getOrCreateStack).toHaveBeenCalledTimes(1);

    await expect(service.getStackOutputs()).resolves.toBeNull();
    expect(hangingWorkspace.getOrCreateStack).toHaveBeenCalledTimes(1);
  });

  it('should call getOrCreateStack with backendReady true and the stored bucket/region once fully configured', async () => {
    const workspace = makeWorkspace(FULL_OUTPUT_MAP);
    const service = makeService(workspace, makeStore(FULLY_CONFIGURED));

    await service.getStackOutputs();

    expect(workspace.getOrCreateStack).toHaveBeenCalledWith(
      expect.objectContaining({
        stateBucket: 'my-state-bucket',
        stateBucketRegion: 'us-east-1',
        backendReady: true,
      }),
    );
  });

  it('should project every StackOutputs field from the resolved OutputMap', async () => {
    const workspace = makeWorkspace(FULL_OUTPUT_MAP);
    const service = makeService(workspace, makeStore(FULLY_CONFIGURED));

    const result = await service.getStackOutputs();

    expect(result).toEqual({
      awsRegion: 'us-west-2',
      ecsClusterName: 'game-cluster',
      ecsClusterArn: 'arn:aws:ecs:us-west-2:123:cluster/game-cluster',
      subnetIds: ['subnet-a', 'subnet-b'],
      securityGroupId: 'sg-game',
      gameSecurityGroupIds: { minecraft: 'sg-minecraft' },
      fileManagerSecurityGroupId: 'sg-files',
      efsFileSystemId: 'fs-1',
      efsAccessPoints: { minecraft: 'fsap-1' },
      efsVolumeAccessPoints: { minecraft: { data: 'fsap-1' } },
      domainName: 'example.com',
      gameNames: ['minecraft'],
      discordTableName: 'discord-table',
      auditTableName: 'audit-table',
      runsTableName: 'runs-table',
      discordBotTokenSecretArn: 'arn:bot-token',
      discordPublicKeySecretArn: 'arn:public-key',
      fileBrowserCredentialSecretArn: 'arn:filebrowser-credential',
      fileBrowserSchedulerRoleArn: 'arn:filebrowser-scheduler-role',
      interactionsInvokeUrl: 'https://invoke.example.com/',
      discordInteractionsUrl: 'https://discord.example.com/',
      appliedGameServers: { minecraft: { image: 'x', cpu: 1024, memory: 2048, ports: [], volumes: [] } },
    });
  });

  // @spec IAC-ENGINE-OUT-011
  it('should fill per-field defaults for keys absent from the OutputMap', async () => {
    const workspace = makeWorkspace({ gameNames: out(['minecraft']) });
    const service = makeService(workspace, makeStore(FULLY_CONFIGURED));

    const result = await service.getStackOutputs();

    expect(result).toMatchObject({
      awsRegion: 'us-east-1',
      ecsClusterName: '',
      subnetIds: [],
      efsAccessPoints: {},
      interactionsInvokeUrl: null,
      appliedGameServers: null,
      gameNames: ['minecraft'],
    });
  });

  // @spec IAC-ENGINE-OUT-012
  it('should project absent gameSecurityGroupIds as null, and an empty map as an empty map', async () => {
    const absent = makeService(makeWorkspace({ gameNames: out(['minecraft']) }), makeStore(FULLY_CONFIGURED));
    const empty = makeService(makeWorkspace({ gameSecurityGroupIds: out({}) }), makeStore(FULLY_CONFIGURED));

    await expect(absent.getStackOutputs()).resolves.toMatchObject({ gameSecurityGroupIds: null });
    await expect(empty.getStackOutputs()).resolves.toMatchObject({ gameSecurityGroupIds: {} });
  });

  // @spec IAC-ENGINE-OUT-011
  it('should project efsVolumeAccessPoints and default it to an empty map when absent', async () => {
    const nested = { minecraft: { config: 'fsap-c', saves: 'fsap-s' } };
    const present = makeService(makeWorkspace({ efsVolumeAccessPoints: out(nested) }), makeStore(FULLY_CONFIGURED));
    const absent = makeService(makeWorkspace({ gameNames: out(['minecraft']) }), makeStore(FULLY_CONFIGURED));

    await expect(present.getStackOutputs()).resolves.toMatchObject({ efsVolumeAccessPoints: nested });
    await expect(absent.getStackOutputs()).resolves.toMatchObject({ efsVolumeAccessPoints: {} });
  });

  it('should return null when the resolved OutputMap is empty (stack exists but nothing applied yet)', async () => {
    const workspace = makeWorkspace({});
    const service = makeService(workspace, makeStore(FULLY_CONFIGURED));

    await expect(service.getStackOutputs()).resolves.toBeNull();
  });

  it('should return null (not throw) when getOrCreateStack throws PulumiBackendNotBootstrappedError', async () => {
    const workspace = makeWorkspace(new PulumiBackendNotBootstrappedError('my-state-bucket'));
    const service = makeService(workspace, makeStore(FULLY_CONFIGURED));

    await expect(service.getStackOutputs()).resolves.toBeNull();
  });

  it('should return null (not throw) when getOrCreateStack throws any other error', async () => {
    const workspace = makeWorkspace(new Error('transient AWS failure'));
    const service = makeService(workspace, makeStore(FULLY_CONFIGURED));

    await expect(service.getStackOutputs()).resolves.toBeNull();
  });

  it('should return null (not throw) when stack.outputs() itself rejects', async () => {
    const getOrCreateStack = vi.fn().mockResolvedValue({
      outputs: vi.fn().mockRejectedValue(new Error('S3 read failed')),
    } as unknown as Stack);
    const workspace = { getOrCreateStack } as unknown as PulumiWorkspaceService;
    const service = makeService(workspace, makeStore(FULLY_CONFIGURED));

    await expect(service.getStackOutputs()).resolves.toBeNull();
  });

  // @spec IAC-ENGINE-OUT-003
  it('should log the normalised error message (not the raw error) when a Pulumi call fails', async () => {
    loggerMock.warn.mockClear();
    const workspace = makeWorkspace(new Error('transient AWS failure'));
    const service = makeService(workspace, makeStore(FULLY_CONFIGURED));

    await service.getStackOutputs();

    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.stringContaining('failed to read stack outputs'),
      expect.objectContaining({ error: 'transient AWS failure' }),
    );
  });
});

describe('PulumiService error classes', () => {
  it('should construct PulumiPreviewError from an already-redacted message and retain no raw cause', () => {
    const err = new PulumiPreviewError('preview command failed');
    expect(err.name).toBe('PulumiPreviewError');
    expect(err.cause).toBeUndefined();
    expect(err.message).toContain('preview command failed');
  });

  it('should construct PulumiUpError from an already-redacted message and retain no raw cause', () => {
    const err = new PulumiUpError('up command failed');
    expect(err.name).toBe('PulumiUpError');
    expect(err.cause).toBeUndefined();
    expect(err.message).toContain('up command failed');
  });

  it('should construct PulumiDestroyError from an already-redacted message and retain no raw cause', () => {
    const err = new PulumiDestroyError('destroy command failed');
    expect(err.name).toBe('PulumiDestroyError');
    expect(err.cause).toBeUndefined();
    expect(err.message).toContain('destroy command failed');
  });

  it('should construct PulumiPartialApplyError carrying completedSteps and no raw cause', () => {
    const steps = [{ urn: 'urn:pulumi:...::aws:ecs/cluster:Cluster::main', type: 'aws:ecs/cluster:Cluster', op: 'create' as const }];
    const err = new PulumiPartialApplyError(steps, 'divergence mid-apply');
    expect(err.name).toBe('PulumiPartialApplyError');
    expect(err.completedSteps).toEqual(steps);
    expect(err.cause).toBeUndefined();
    expect(err.message).toContain('1 resource step(s)');
  });

  it('should construct StalePlanError with key/bucket/expected/actual in the message', () => {
    const err = new StalePlanError('config.json', 'my-bucket', 'v1', 'v2');
    expect(err.name).toBe('StalePlanError');
    expect(err.message).toContain('config.json');
    expect(err.message).toContain('my-bucket');
    expect(err.message).toContain('v1');
    expect(err.message).toContain('v2');
  });

  it('should describe a missing actualVersionId in StalePlanError as "missing"', () => {
    const err = new StalePlanError('config.json', 'my-bucket', 'v1', undefined);
    expect(err.message).toContain('missing');
  });

  it('should construct PulumiPlanHashError carrying runId/artifactPath/cause', () => {
    const cause = new Error('ENOENT');
    const err = new PulumiPlanHashError('run-1', '/tmp/plan.json', cause);
    expect(err.name).toBe('PulumiPlanHashError');
    expect(err.runId).toBe('run-1');
    expect(err.artifactPath).toBe('/tmp/plan.json');
    expect(err.cause).toBe(cause);
  });

  it('should construct PulumiRunPersistError describing a successful outcome', () => {
    const cause = new Error('disk full');
    const err = new PulumiRunPersistError('run-1', { kind: 'success' }, cause);
    expect(err.name).toBe('PulumiRunPersistError');
    expect(err.runId).toBe('run-1');
    expect(err.outcome).toEqual({ kind: 'success' });
    expect(err.message).toContain('succeeded');
  });

  it('should construct PulumiRunPersistError describing an aborted outcome', () => {
    const err = new PulumiRunPersistError('run-1', { kind: 'aborted' }, new Error('x'));
    expect(err.message).toContain('aborted');
  });

  it('should construct PulumiRunPersistError describing a failed outcome by its error message', () => {
    const err = new PulumiRunPersistError(
      'run-1',
      { kind: 'failed', error: new Error('pulumi up failed') },
      new Error('disk full'),
    );
    expect(err.message).toContain('pulumi up failed');
  });

  it('should construct DestroyNotConfirmedError with no arguments', () => {
    const err = new DestroyNotConfirmedError();
    expect(err.name).toBe('DestroyNotConfirmedError');
    expect(err.message).toContain('confirmation token');
  });

  it('should construct RollbackTargetNotFoundError carrying applyRunId', () => {
    const err = new RollbackTargetNotFoundError('run-1');
    expect(err.name).toBe('RollbackTargetNotFoundError');
    expect(err.applyRunId).toBe('run-1');
  });

  it('should construct RollbackNotApplyRunError carrying applyRunId and kind', () => {
    const err = new RollbackNotApplyRunError('run-1', 'plan');
    expect(err.name).toBe('RollbackNotApplyRunError');
    expect(err.applyRunId).toBe('run-1');
    expect(err.kind).toBe('plan');
  });

  it('should construct RollbackNoConfigVersionError carrying applyRunId', () => {
    const err = new RollbackNoConfigVersionError('run-1');
    expect(err.name).toBe('RollbackNoConfigVersionError');
    expect(err.applyRunId).toBe('run-1');
  });

  it('should construct RollbackVersionMissingError carrying versionId', () => {
    const err = new RollbackVersionMissingError('v-42');
    expect(err.name).toBe('RollbackVersionMissingError');
    expect(err.versionId).toBe('v-42');
  });
});
