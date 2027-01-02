import { describe, it, expect, vi } from 'vitest';
import type { DriftChangedField, GameServer, GameServerHealthCheck, StackOutputs } from '@hyveon/shared';

vi.mock('../logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from '../logger.js';
import { DriftService, computeDrift } from './DriftService.js';
import type { ConfigService } from './ConfigService.js';
import type { DeploymentConfigService } from './DeploymentConfigService.js';
import { stackOutputs } from '../testing/stack-outputs.fixture.js';
import { configServiceStub } from '../testing/config-service.fixture.js';
import { gameServer, deploymentConfigStub } from '../testing/deployment-config.fixture.js';

/** Minimal, valid `GameServer` fixture for a single declared game. */
function buildGameServer(name: string, overrides: Partial<GameServer> = {}): GameServer {
  return gameServer(name, overrides);
}

/** Minimal StackOutputs for DriftService tests. */
const DEFAULT_OUTPUTS: Partial<StackOutputs> = {
  gameNames: ['minecraft'],
  appliedGameServers: {
    minecraft: {
      image: 'example/image:latest',
      cpu: 1024,
      memory: 2048,
      ports: [{ container: 25565, protocol: 'tcp' }],
      volumes: [{ name: 'saves', container_path: '/data' }],
    },
  },
};

/**
 * Build a ConfigService stub. Pass `null` to simulate a pre-deploy state
 * where `getStackOutputs()` resolves to null.
 */
function makeConfig(outputs: Partial<StackOutputs> | null = DEFAULT_OUTPUTS): ConfigService {
  return configServiceStub({ outputs: outputs === null ? null : stackOutputs(outputs) });
}

/** Build a DeploymentConfigService stub with `invalidateCache` and `getGameServers` pre-wired. */
function makeDeploymentConfig(declared: GameServer[] = []): DeploymentConfigService {
  return deploymentConfigStub({ declared });
}

/** Health check whose `exists` condition needs no `value`. */
const HEALTH_CHECK: GameServerHealthCheck = {
  kind: 'http',
  scheme: 'http',
  port: 25565,
  path: '/status',
  method: 'GET',
  timeoutMs: 1000,
  activeWhen: { jsonPath: '$.players', operator: 'exists' },
};

describe('computeDrift', () => {
  // @spec CONFIG-DRIFT-003
  it('should report pending_create when a declared game is absent from deployedNames', () => {
    const ark = buildGameServer('ark');

    const result = computeDrift([ark], null, []);

    expect(result).toEqual({ entries: [{ game: 'ark', kind: 'pending_create' }] });
  });

  // @spec CONFIG-DRIFT-004
  it('should report pending_delete when a deployed game is absent from declared', () => {
    const result = computeDrift([], null, ['minecraft']);

    expect(result).toEqual({ entries: [{ game: 'minecraft', kind: 'pending_delete' }] });
  });

  // @spec CONFIG-DRIFT-005
  it('should report config_drift with the exact set of changed fields when declared and applied configs differ', () => {
    const declared = buildGameServer('minecraft', { cpu: 2048, ports: [{ container: 25566, protocol: 'tcp' }] });
    const applied = { image: 'example/image:latest', cpu: 1024, memory: 2048, ports: [{ container: 25565, protocol: 'tcp' }], volumes: [{ name: 'saves', container_path: '/data' }] };

    const result = computeDrift([declared], { minecraft: applied }, ['minecraft']);

    expect(result).toEqual({
      entries: [{ game: 'minecraft', kind: 'config_drift', changedFields: ['cpu', 'ports'] }],
    });
  });

  it('should omit a game entirely when declared and applied configs match on every compared field', () => {
    const minecraft = buildGameServer('minecraft');
    const applied = { image: minecraft.image, cpu: minecraft.cpu, memory: minecraft.memory, ports: minecraft.ports, volumes: minecraft.volumes };

    const result = computeDrift([minecraft], { minecraft: applied }, ['minecraft']);

    expect(result).toEqual({ entries: [] });
  });

  it('should report every declared game as pending_create when nothing is deployed', () => {
    const ark = buildGameServer('ark');
    const rust = buildGameServer('rust');

    const result = computeDrift([ark, rust], null, []);

    expect(result).toEqual({
      entries: [
        { game: 'ark', kind: 'pending_create' },
        { game: 'rust', kind: 'pending_create' },
      ],
    });
  });

  // @spec CONFIG-DRIFT-002
  it('should use game_names as the deployed set (not treat it as empty) when applied_game_servers is null but the game is already listed in game_names', () => {
    const minecraft = buildGameServer('minecraft');

    // Simulates DriftService.getDrift() falling back to `game_names` when
    // `applied_game_servers` is null (state predates the output).
    const result = computeDrift([minecraft], null, ['minecraft']);

    expect(result).toEqual({ entries: [] });
  });

  it('should report pending_delete for a game_names-only game even when applied_game_servers is null', () => {
    const result = computeDrift([], null, ['minecraft']);

    expect(result).toEqual({ entries: [{ game: 'minecraft', kind: 'pending_delete' }] });
  });

  // @spec CONFIG-DRIFT-006
  it('should not report config_drift for ports/volumes that differ only in element order', () => {
    const declared = buildGameServer('minecraft', {
      ports: [
        { container: 25566, protocol: 'udp' },
        { container: 25565, protocol: 'tcp' },
      ],
      volumes: [
        { name: 'config', container_path: '/config' },
        { name: 'saves', container_path: '/data' },
      ],
    });
    const applied = {
      image: declared.image,
      cpu: declared.cpu,
      memory: declared.memory,
      ports: [
        { container: 25565, protocol: 'tcp' },
        { container: 25566, protocol: 'udp' },
      ],
      volumes: [
        { name: 'saves', container_path: '/data' },
        { name: 'config', container_path: '/config' },
      ],
    };

    const result = computeDrift([declared], { minecraft: applied }, ['minecraft']);

    expect(result).toEqual({ entries: [] });
  });

  // @spec CONFIG-DRIFT-006
  it('should not report config_drift between a legacy applied https snapshot and its normalised declared form', () => {
    const declared = buildGameServer('foundry', {
      https: true,
      webPort: 30000,
      ports: [{ container: 27015, protocol: 'udp' }],
    });
    const applied = {
      image: declared.image,
      cpu: declared.cpu,
      memory: declared.memory,
      https: true,
      ports: [
        { container: 30000, protocol: 'tcp' },
        { container: 27015, protocol: 'udp' },
      ],
      volumes: declared.volumes,
    };

    expect(computeDrift([declared], { foundry: applied }, ['foundry'])).toEqual({ entries: [] });
  });

  // @spec CONFIG-DRIFT-005
  it('should report ports drift when only webPort changed', () => {
    const declared = buildGameServer('foundry', { https: true, webPort: 30001, ports: [] });
    const applied = { ...declared, webPort: 30000 };

    expect(computeDrift([declared], { foundry: applied }, ['foundry'])).toEqual({
      entries: [{ game: 'foundry', kind: 'config_drift', changedFields: ['ports'] }],
    });
  });

  it('should order entries as declared config order first, then deployed-only entries in deployedNames order', () => {
    const ark = buildGameServer('ark');

    const result = computeDrift([ark], null, ['zomboid', 'terraria']);

    expect(result).toEqual({
      entries: [
        { game: 'ark', kind: 'pending_create' },
        { game: 'zomboid', kind: 'pending_delete' },
        { game: 'terraria', kind: 'pending_delete' },
      ],
    });
  });

  // @spec CONFIG-DRIFT-005, CONFIG-DRIFT-008
  it.each<[DriftChangedField, Partial<GameServer>]>([
    ['image', { image: 'other/image:latest' }],
    ['cpu', { cpu: 4096 }],
    ['memory', { memory: 4096 }],
    ['ports', { ports: [{ container: 12345, protocol: 'tcp' }] }],
    ['volumes', { volumes: [{ name: 'other', container_path: '/other' }] }],
    ['command', { command: ['./start.sh'] }],
    ['healthCheck', { healthCheck: HEALTH_CHECK }],
    ['pinnedHostname', { pinnedHostname: 'foundry-host' }],
    ['connect_message', { connect_message: 'Join at {host}' }],
    ['file_seeds', { file_seeds: [{ path: '/data/server.cfg', content: 'difficulty=hard' }] }],
  ])('should report config_drift with changedFields: [%s] when only the %s field differs', (field, override) => {
    const declared = buildGameServer('minecraft', override);
    const applied = {
      image: 'example/image:latest',
      cpu: 1024,
      memory: 2048,
      ports: [{ container: 25565, protocol: 'tcp' }],
      volumes: [{ name: 'saves', container_path: '/data' }],
    };

    const result = computeDrift([declared], { minecraft: applied }, ['minecraft']);

    expect(result).toEqual({
      entries: [{ game: 'minecraft', kind: 'config_drift', changedFields: [field] }],
    });
  });

  // @spec CONFIG-DRIFT-005
  it('should report both ports and https when a game switches to https', () => {
    const applied = buildGameServer('foundry', { ports: [{ container: 30000, protocol: 'tcp' }] });
    const declared = { ...applied, https: true, webPort: 30000, ports: [] };

    expect(computeDrift([declared], { foundry: applied }, ['foundry'])).toEqual({
      entries: [{ game: 'foundry', kind: 'config_drift', changedFields: ['ports', 'https'] }],
    });
  });

  // @spec CONFIG-DRIFT-010
  it('should report the applied and declared value of each added, edited and removed environment variable', () => {
    const declared = buildGameServer('vein', {
      environment: [
        { name: 'MAX_PLAYERS', value: '8' },
        { name: 'AUTOSAVE_INTERVAL', value: '300' },
        { name: 'SERVER_NAME', value: 'Coco' },
      ],
    });
    const applied = {
      ...declared,
      environment: [
        { name: 'SERVER_NAME', value: 'Coco' },
        { name: 'MAX_PLAYERS', value: '4' },
        { name: 'DEBUG', value: '' },
      ],
    };

    expect(computeDrift([declared], { vein: applied }, ['vein'])).toEqual({
      entries: [
        {
          game: 'vein',
          kind: 'config_drift',
          changedFields: ['environment'],
          environmentChanges: [
            { name: 'MAX_PLAYERS', applied: '4', declared: '8' },
            { name: 'AUTOSAVE_INTERVAL', declared: '300' },
            { name: 'DEBUG', applied: '' },
          ],
        },
      ],
    });
  });

  // @spec CONFIG-DRIFT-006
  it('should not report environment drift when only the variable order differs', () => {
    const environment = [
      { name: 'A', value: '1' },
      { name: 'B', value: '2' },
    ];
    const declared = buildGameServer('vein', { environment });
    const applied = { ...declared, environment: [...environment].reverse() };

    expect(computeDrift([declared], { vein: applied }, ['vein'])).toEqual({ entries: [] });
  });

  // @spec CONFIG-DRIFT-006
  it('should treat omitted optional fields as equal to their defaults', () => {
    const declared = buildGameServer('vein', { environment: [], command: [], https: false, file_seeds: [] });
    const applied = {
      image: declared.image,
      cpu: declared.cpu,
      memory: declared.memory,
      ports: declared.ports,
      volumes: declared.volumes,
    };

    expect(computeDrift([declared], { vein: applied }, ['vein'])).toEqual({ entries: [] });
  });

  // @spec CONFIG-DRIFT-006
  it('should not report healthCheck drift when the applied snapshot dropped a null member or reordered keys', () => {
    const { kind, ...rest } = HEALTH_CHECK;
    const declared = buildGameServer('vein', {
      healthCheck: { ...HEALTH_CHECK, activeWhen: { ...HEALTH_CHECK.activeWhen, value: null } },
    });
    const applied = { ...declared, healthCheck: { ...rest, kind } };

    expect(computeDrift([declared], { vein: applied }, ['vein'])).toEqual({ entries: [] });
  });

  // @spec CONFIG-DRIFT-006
  it('should treat omitted port visibility, auth type and seed mode as equal to their defaults', () => {
    const secretArn = 'arn:aws:secretsmanager:us-east-1:1:secret:same';
    const declared = buildGameServer('vein', {
      ports: [{ container: 25565, protocol: 'tcp', visibility: 'public' }],
      healthCheck: { ...HEALTH_CHECK, auth: { type: 'raw', secretArn } },
      file_seeds: [{ path: '/data/server.cfg', content: 'x', mode: '0644' }],
    });
    const applied = {
      ...declared,
      ports: [{ container: 25565, protocol: 'tcp' }],
      healthCheck: { ...HEALTH_CHECK, auth: { secretArn } },
      file_seeds: [{ path: '/data/server.cfg', content: 'x' }],
    };

    expect(computeDrift([declared], { vein: applied }, ['vein'])).toEqual({ entries: [] });
  });

  // @spec CONFIG-DRIFT-010
  it('should report a changed health-check credential by field name only', () => {
    const declared = buildGameServer('vein', {
      healthCheck: { ...HEALTH_CHECK, auth: { secretArn: 'arn:aws:secretsmanager:us-east-1:1:secret:new' } },
    });
    const applied = { ...declared, healthCheck: HEALTH_CHECK };

    expect(computeDrift([declared], { vein: applied }, ['vein'])).toEqual({
      entries: [{ game: 'vein', kind: 'config_drift', changedFields: ['healthCheck'] }],
    });
  });

  it('should report a mix of pending_create, config_drift, pending_delete, and in-sync games in a single report', () => {
    const ark = buildGameServer('ark');
    const minecraft = buildGameServer('minecraft', { cpu: 4096 });
    const rust = buildGameServer('rust');
    const appliedMinecraft = { image: minecraft.image, cpu: 1024, memory: minecraft.memory, ports: minecraft.ports, volumes: minecraft.volumes };
    const appliedRust = { image: rust.image, cpu: rust.cpu, memory: rust.memory, ports: rust.ports, volumes: rust.volumes };

    const result = computeDrift(
      [ark, minecraft, rust],
      { minecraft: appliedMinecraft, rust: appliedRust },
      ['minecraft', 'rust', 'zomboid'],
    );

    expect(result).toEqual({
      entries: [
        { game: 'ark', kind: 'pending_create' },
        { game: 'minecraft', kind: 'config_drift', changedFields: ['cpu'] },
        { game: 'zomboid', kind: 'pending_delete' },
      ],
    });
  });
});

describe('DriftService', () => {
  describe('getDrift', () => {
    // @spec CONFIG-DRIFT-001
    it('should NOT invalidate the stack-outputs cache — this method backs a 30-second dashboard poll, and eagerly invalidating a cache fronting an expensive Pulumi round-trip would turn an idle dashboard into a steady stream of engine-resolution + S3 calls', async () => {
      const config = makeConfig();
      await new DriftService(makeDeploymentConfig(), config).getDrift();
      expect(config.invalidateCache).not.toHaveBeenCalled();
    });

    // @spec CONFIG-DRIFT-001
    it('should invalidate the DeploymentConfigService cache before reading state', async () => {
      const deploymentConfig = makeDeploymentConfig();
      await new DriftService(deploymentConfig, makeConfig()).getDrift();
      expect(deploymentConfig.invalidateCache).toHaveBeenCalledOnce();
    });

    it('should report every declared game as pending_create when the stack has never been applied', async () => {
      const ark = buildGameServer('ark');

      const result = await new DriftService(makeDeploymentConfig([ark]), makeConfig(null)).getDrift();

      expect(result).toEqual({ entries: [{ game: 'ark', kind: 'pending_create' }] });
    });

    it('should not report pending_create for a game already present in game_names when applied_game_servers is null', async () => {
      const minecraft = buildGameServer('minecraft');
      const outputs: Partial<StackOutputs> = { gameNames: ['minecraft'], appliedGameServers: null };

      const result = await new DriftService(makeDeploymentConfig([minecraft]), makeConfig(outputs)).getDrift();

      expect(result).toEqual({ entries: [] });
    });

    it('should report pending_delete from game_names when applied_game_servers is null and the game is no longer declared', async () => {
      const outputs: Partial<StackOutputs> = { gameNames: ['minecraft'], appliedGameServers: null };

      const result = await new DriftService(makeDeploymentConfig([]), makeConfig(outputs)).getDrift();

      expect(result).toEqual({ entries: [{ game: 'minecraft', kind: 'pending_delete' }] });
    });

    it('should report config_drift when the declared config no longer matches the applied config', async () => {
      const minecraft = buildGameServer('minecraft', { cpu: 4096 });

      const result = await new DriftService(makeDeploymentConfig([minecraft]), makeConfig()).getDrift();

      expect(result).toEqual({
        entries: [{ game: 'minecraft', kind: 'config_drift', changedFields: ['cpu'] }],
      });
    });

    it('should report a mixed/degraded report combining pending_create, config_drift, and pending_delete entries', async () => {
      const ark = buildGameServer('ark');
      const minecraft = buildGameServer('minecraft', { cpu: 4096 });
      const outputs: Partial<StackOutputs> = {
        gameNames: ['minecraft', 'zomboid'],
        appliedGameServers: {
          minecraft: {
            image: minecraft.image,
            cpu: 1024,
            memory: minecraft.memory,
            ports: minecraft.ports,
            volumes: minecraft.volumes,
          },
          zomboid: {
            image: 'zomboid/image:latest',
            cpu: 512,
            memory: 1024,
            ports: [],
            volumes: [],
          },
        },
      };

      const result = await new DriftService(makeDeploymentConfig([ark, minecraft]), makeConfig(outputs)).getDrift();

      expect(result).toEqual({
        entries: [
          { game: 'ark', kind: 'pending_create' },
          { game: 'minecraft', kind: 'config_drift', changedFields: ['cpu'] },
          { game: 'zomboid', kind: 'pending_delete' },
        ],
      });
    });

    // @spec CONFIG-DRIFT-007, CONFIG-DRIFT-009
    it('should log a warning and rethrow with just the message when the declared config cannot be read', async () => {
      vi.mocked(logger.warn).mockClear();
      const deploymentConfig = deploymentConfigStub(
        { declared: [] },
        { getGameServersStrict: vi.fn().mockRejectedValue(new Error('S3 access denied')) },
      );

      await expect(new DriftService(deploymentConfig, makeConfig()).getDrift()).rejects.toThrow(
        'S3 access denied',
      );

      expect(logger.warn).toHaveBeenCalledWith('DriftService.getDrift: failed to compute drift', {
        error: 'S3 access denied',
      });
    });

    it('should log a warning and rethrow with just the message when getStackOutputs fails', async () => {
      vi.mocked(logger.warn).mockClear();
      const config = {
        invalidateCache: vi.fn(),
        getStackOutputs: vi.fn().mockRejectedValue(new Error('Pulumi engine unavailable')),
      } as Partial<ConfigService> as ConfigService;

      await expect(new DriftService(makeDeploymentConfig([]), config).getDrift()).rejects.toThrow(
        'Pulumi engine unavailable',
      );

      expect(logger.warn).toHaveBeenCalledWith('DriftService.getDrift: failed to compute drift', {
        error: 'Pulumi engine unavailable',
      });
    });
  });
});
