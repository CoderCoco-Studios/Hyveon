import { describe, it, expect } from 'vitest';
import type { DriftEntry, GameServer } from '@hyveon/shared';
import { mergeGameLists } from './mergeGameLists.js';
import { gameServer as buildGameServer } from '../testing/deployment-config.fixture.js';

describe('mergeGameLists', () => {
  // @spec CONFIG-DRIFT-010
  it('should carry environment changes onto the drift finding', () => {
    const environmentChanges = [{ name: 'AUTOSAVE_INTERVAL', declared: '300' }];
    const drift: DriftEntry = { game: 'rust', kind: 'config_drift', changedFields: ['environment'], environmentChanges };

    const [entry] = mergeGameLists([buildGameServer('rust')], ['rust'], [drift]);

    expect(entry?.drift).toEqual({ kind: 'config_drift', changedFields: ['environment'], environmentChanges });
  });

  it('should mark a game declared-only when it appears only in the deployment config', () => {
    const palworld = buildGameServer('palworld');

    const result = mergeGameLists([palworld], []);

    expect(result).toEqual([{ name: 'palworld', declared: true, deployed: false, config: palworld }]);
  });

  it('should mark a game deployed-only when it appears only in tfstate', () => {
    const result = mergeGameLists([], ['minecraft']);

    expect(result).toEqual([{ name: 'minecraft', declared: false, deployed: true }]);
  });

  it('should mark a game as both declared and deployed when it appears in both sources', () => {
    const valheim = buildGameServer('valheim');

    const result = mergeGameLists([valheim], ['valheim']);

    expect(result).toEqual([{ name: 'valheim', declared: true, deployed: true, config: valheim }]);
  });

  // @spec GAME-MODEL-003
  it('should merge a mix of declared-only, deployed-only, and both entries without duplicates', () => {
    const declaredOnly = buildGameServer('ark');
    const both = buildGameServer('rust');

    const result = mergeGameLists([declaredOnly, both], ['rust', 'terraria']);

    expect(result).toHaveLength(3);
    expect(result).toEqual(
      expect.arrayContaining([
        { name: 'ark', declared: true, deployed: false, config: declaredOnly },
        { name: 'rust', declared: true, deployed: true, config: both },
        { name: 'terraria', declared: false, deployed: true },
      ]),
    );
  });

  it('should return an empty array when both inputs are empty', () => {
    expect(mergeGameLists([], [])).toEqual([]);
  });

  // @spec GAME-MODEL-004
  it('should order results as declared entries first (in declared-config order), then deployed-only entries (in tfstate order)', () => {
    const ark = buildGameServer('ark');
    const rust = buildGameServer('rust');

    const result = mergeGameLists([ark, rust], ['zomboid', 'rust', 'terraria']);

    expect(result).toEqual([
      { name: 'ark', declared: true, deployed: false, config: ark },
      { name: 'rust', declared: true, deployed: true, config: rust },
      { name: 'zomboid', declared: false, deployed: true },
      { name: 'terraria', declared: false, deployed: true },
    ]);
  });

  it('should attach a matching config_drift entry to a declared+deployed game', () => {
    const rust = buildGameServer('rust');
    const driftEntries: DriftEntry[] = [{ game: 'rust', kind: 'config_drift', changedFields: ['image', 'cpu'] }];

    const result = mergeGameLists([rust], ['rust'], driftEntries);

    expect(result).toEqual([
      {
        name: 'rust',
        declared: true,
        deployed: true,
        config: rust,
        drift: { kind: 'config_drift', changedFields: ['image', 'cpu'] },
      },
    ]);
  });

  it('should leave drift undefined when no drift entry matches the game', () => {
    const rust = buildGameServer('rust');

    const result = mergeGameLists([rust], ['rust'], [{ game: 'other-game', kind: 'config_drift', changedFields: ['cpu'] }]);

    expect(result).toEqual([{ name: 'rust', declared: true, deployed: true, config: rust, drift: undefined }]);
  });

  it('should attach a matching pending_create/pending_delete drift entry to the corresponding entry', () => {
    const ark = buildGameServer('ark');
    const driftEntries: DriftEntry[] = [
      { game: 'ark', kind: 'pending_create' },
      { game: 'terraria', kind: 'pending_delete' },
    ];

    const result = mergeGameLists([ark], ['terraria'], driftEntries);

    expect(result).toEqual([
      { name: 'ark', declared: true, deployed: false, config: ark, drift: { kind: 'pending_create', changedFields: undefined } },
      { name: 'terraria', declared: false, deployed: true, drift: { kind: 'pending_delete', changedFields: undefined } },
    ]);
  });

  it('should default drift entries to empty when the third argument is omitted', () => {
    const rust = buildGameServer('rust');

    const result = mergeGameLists([rust], ['rust']);

    expect(result).toEqual([{ name: 'rust', declared: true, deployed: true, config: rust, drift: undefined }]);
  });

  // @spec RT-HEALTH-REDACT-001
  // @spec GAME-MODEL-002
  it('should redact a declared game\'s health-check credential to secretSet, never the ARN, before it reaches the caller', () => {
    const secretArn = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:palworld-token-AbCdEf';
    const palworld: GameServer = {
      ...buildGameServer('palworld'),
      healthCheck: {
        kind: 'http',
        scheme: 'http',
        port: 8211,
        path: '/status',
        method: 'GET',
        timeoutMs: 2000,
        auth: { secretArn },
        activeWhen: { jsonPath: 'players.online', operator: 'greaterThan', value: 0 },
      },
    };

    const result = mergeGameLists([palworld], []);

    expect(result[0]!.config?.healthCheck).toEqual({
      kind: 'http',
      scheme: 'http',
      port: 8211,
      path: '/status',
      method: 'GET',
      timeoutMs: 2000,
      activeWhen: { jsonPath: 'players.online', operator: 'greaterThan', value: 0 },
      secretSet: true,
      authType: 'raw',
    });
    expect(JSON.stringify(result)).not.toContain(secretArn);
  });
});
