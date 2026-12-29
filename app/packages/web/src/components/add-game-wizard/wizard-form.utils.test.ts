import { describe, it, expect } from 'vitest';
import {
  createEmptyWizardDraft,
  draftFromGameServer,
  draftToPayload,
  stepForIssuePath,
  validateWizardDraft,
  validateIdentityStep,
  validateResourcesStep,
  validateNetworkingStep,
  validateStorageStep,
  validateReviewStep,
  validateEnvironmentStep,
  canAdvance,
  type WizardDraft,
  type WizardDraftHealthCheck,
} from './wizard-form.utils.js';
import type { RedactedGameServer } from '../../api.service.js';

/** Builds a fully-valid draft; override any fields per test. */
function makeValidDraft(overrides: Partial<WizardDraft> = {}): WizardDraft {
  return {
    ...createEmptyWizardDraft(),
    name: 'minecraft',
    image: 'itzg/minecraft-server',
    cpu: 1024,
    memory: 2048,
    ports: [{ container: 25565, protocol: 'tcp', visibility: 'public' }],
    volumes: [{ name: 'data', container_path: '/data' }],
    ...overrides,
  };
}

/** Builds a minimal existing declared GameServer entry (redacted, as read back from the IPC boundary); override any fields per test. */
function makeExistingGame(overrides: Partial<RedactedGameServer> = {}): RedactedGameServer {
  return {
    name: 'valheim',
    image: 'lloesche/valheim-server',
    cpu: 1024,
    memory: 2048,
    ports: [{ container: 2456, protocol: 'udp' }],
    volumes: [{ name: 'data', container_path: '/data' }],
    ...overrides,
  };
}

describe('createEmptyWizardDraft', () => {
  it('should return a blank draft with empty strings, default 1 vCPU / 2 GiB cpu/memory, a default data volume, and empty arrays', () => {
    expect(createEmptyWizardDraft()).toEqual({
      name: '',
      image: '',
      connect_message: '',
      cpu: 1024,
      memory: 2048,
      ports: [],
      volumes: [{ name: 'data', container_path: '/data' }],
      file_seeds: [],
      environment: [],
      command: [],
      https: false,
      webPort: null,
      healthCheck: {
        enabled: false,
        scheme: 'http',
        port: null,
        path: '',
        method: 'GET',
        timeoutMs: 2000,
        jsonPath: '',
        operator: 'equals',
        value: '',
        authType: 'none',
        secretArn: '',
        username: '',
        password: '',
        token: '',
        secretSet: false,
      },
    });
  });
});

// @spec GAME-HTTPS-013
describe('stepForIssuePath', () => {
  it.each([
    ['name', 'identity'],
    ['image', 'identity'],
    ['connect_message', 'identity'],
    ['cpu', 'resources'],
    ['memory', 'resources'],
    ['ports', 'networking'],
    ['ports[0]', 'networking'],
    ['ports[1]', 'networking'],
    ['ports[1].protocol', 'networking'],
    ['volumes', 'storage'],
    ['volumes[0].container_path', 'storage'],
    ['file_seeds', 'storage'],
    ['file_seeds[0].path', 'storage'],
  ] as const)('should map path %s to the %s step', (path, step) => {
    expect(stepForIssuePath(path)).toBe(step);
  });

  it('should fall back to the review step for an unrecognized field family', () => {
    expect(stepForIssuePath('somethingUnknown')).toBe('review');
  });

  it('should route an environment[0].name issue to the environment step', () => {
    expect(stepForIssuePath('environment[0].name')).toBe('environment');
  });

  it('should map command issues to the environment step', () => {
    expect(stepForIssuePath('command')).toBe('environment');
    expect(stepForIssuePath('command[0]')).toBe('environment');
  });

  it('should map pinnedHostname issues to the environment step', () => {
    expect(stepForIssuePath('pinnedHostname')).toBe('environment');
  });
});

describe('validateWizardDraft', () => {
  it('should return no issues for a fully valid draft', () => {
    expect(validateWizardDraft(makeValidDraft(), [])).toEqual([]);
  });
});

describe('validateIdentityStep', () => {
  it('should flag a blank name as required', () => {
    const issues = validateIdentityStep(makeValidDraft({ name: '' }), []);
    expect(issues).toContainEqual({ path: 'name', message: 'Name is required.' });
  });

  // @spec GAME-VALID-007
  it('should flag a name containing invalid characters', () => {
    const issues = validateIdentityStep(makeValidDraft({ name: 'my game!' }), []);
    expect(issues.some((issue) => issue.path === 'name')).toBe(true);
  });

  it('should flag a name that collides with an already-declared game', () => {
    const issues = validateIdentityStep(makeValidDraft({ name: 'valheim' }), [makeExistingGame({ name: 'valheim' })]);
    expect(issues.some((issue) => issue.path === 'name' && issue.message.includes('already exists'))).toBe(true);
  });

  // @spec GAME-VALID-008
  it("should NOT flag a legacy, non-DNS-safe name (e.g. containing an underscore) in 'edit' mode", () => {
    // Regression test for the client/server validation-rule divergence: an
    // already-declared game's name is immutable (edit forms render it
    // read-only), so 'edit' mode must skip name validation entirely rather
    // than re-running the create-time DNS-safe pattern against a legacy
    // name that predates it.
    const issues = validateIdentityStep(makeValidDraft({ name: 'My_Legacy_Server' }), [], 'edit');
    expect(issues.some((issue) => issue.path === 'name')).toBe(false);
  });

  it("should still flag the same invalid name in the default 'create' mode", () => {
    const issues = validateIdentityStep(makeValidDraft({ name: 'My_Legacy_Server' }), []);
    expect(issues.some((issue) => issue.path === 'name')).toBe(true);
  });

  // @spec GAME-VALID-009
  it('should flag a blank image', () => {
    const issues = validateIdentityStep(makeValidDraft({ image: '' }), []);
    expect(issues.some((issue) => issue.path === 'image')).toBe(true);
  });

  it('should flag an unknown connect_message placeholder', () => {
    const issues = validateIdentityStep(makeValidDraft({ connect_message: 'Connect via {password}' }), []);
    expect(issues.some((issue) => issue.path === 'connect_message')).toBe(true);
  });

  it('should flag an unknown connect_message placeholder even when cpu/memory/volumes are still unset', () => {
    // Regression test: on a fresh Identity step, cpu/memory are null and
    // volumes is empty, so validateGameServer's structural schema parse
    // fails before it ever reaches its own connect_message check. The
    // wizard must still catch a bad placeholder here rather than letting
    // Next stay enabled and only surfacing (or not surfacing) the problem
    // at Review.
    const issues = validateIdentityStep(
      makeValidDraft({ connect_message: 'Connect via {password}', cpu: null, memory: null, volumes: [] }),
      [],
    );
    expect(issues.some((issue) => issue.path === 'connect_message')).toBe(true);
  });

  it('should pass a clean identity step', () => {
    expect(validateIdentityStep(makeValidDraft(), [])).toEqual([]);
  });

  it('should not report resources/networking/storage issues even when those fields are invalid', () => {
    const issues = validateIdentityStep(makeValidDraft({ cpu: null, ports: [], volumes: [] }), []);
    expect(issues).toEqual([]);
  });
});

describe('validateResourcesStep', () => {
  it('should flag a missing cpu', () => {
    const issues = validateResourcesStep(makeValidDraft({ cpu: null }), []);
    expect(issues.some((issue) => issue.path === 'cpu')).toBe(true);
  });

  it('should flag a missing memory', () => {
    const issues = validateResourcesStep(makeValidDraft({ memory: null }), []);
    expect(issues.some((issue) => issue.path === 'memory')).toBe(true);
  });

  it('should flag a memory value that is not a valid Fargate pairing for the chosen cpu', () => {
    const issues = validateResourcesStep(makeValidDraft({ cpu: 256, memory: 1536 }), []);
    expect(issues.some((issue) => issue.path === 'memory')).toBe(true);
  });

  it('should flag a cpu value outside the supported Fargate tiers', () => {
    const issues = validateResourcesStep(makeValidDraft({ cpu: 100, memory: 512 }), []);
    expect(issues.some((issue) => issue.path === 'cpu')).toBe(true);
  });

  it('should pass a clean resources step', () => {
    expect(validateResourcesStep(makeValidDraft(), [])).toEqual([]);
  });
});

describe('validateNetworkingStep', () => {
  it('should flag two ports within the draft that collide on container/protocol', () => {
    const issues = validateNetworkingStep(
      makeValidDraft({
        ports: [
          { container: 25565, protocol: 'tcp', visibility: 'public' },
          { container: 25565, protocol: 'TCP', visibility: 'public' },
        ],
      }),
      [],
    );
    expect(issues.some((issue) => issue.path === 'ports[1]')).toBe(true);
  });

  it('should flag a port that is the webPort of an already-declared game (cross-game rule)', () => {
    const existing = makeExistingGame({ name: 'valheim', https: true, webPort: 25565, ports: [] });
    const issues = validateNetworkingStep(
      makeValidDraft({ name: 'minecraft', ports: [{ container: 25565, protocol: 'tcp', visibility: 'public' }] }),
      [existing],
    );
    expect(issues.some((issue) => issue.path === 'ports[0]' && issue.message.includes('valheim'))).toBe(true);
  });

  // @spec GAME-PORT-005
  it('should not flag a port that an already-declared game also uses', () => {
    const existing = makeExistingGame({ name: 'valheim', ports: [{ container: 25565, protocol: 'tcp', visibility: 'internal' }] });
    const issues = validateNetworkingStep(
      makeValidDraft({ name: 'minecraft', ports: [{ container: 25565, protocol: 'tcp', visibility: 'public' }] }),
      [existing],
    );
    expect(issues).toEqual([]);
  });

  it('should not flag a self-collision when re-validating an already-declared game under its own name', () => {
    const existing = makeExistingGame({ name: 'minecraft', ports: [{ container: 25565, protocol: 'tcp' }] });
    const issues = validateNetworkingStep(
      makeValidDraft({ name: 'minecraft', ports: [{ container: 25565, protocol: 'tcp', visibility: 'public' }] }),
      [existing],
    );
    expect(issues).toEqual([]);
  });

  it('should pass a clean networking step', () => {
    expect(validateNetworkingStep(makeValidDraft(), [])).toEqual([]);
  });

  // @spec GAME-PORT-013
  it('should flag an icmp row with container 300 as outside the 0-255 ICMP type range, with no duplicate issue at that path', () => {
    // Regression: validateWizardDraft must drop the shared validator's duplicate range issue at this path.
    const issues = validateNetworkingStep(
      makeValidDraft({ ports: [{ container: 300, protocol: 'icmp', visibility: 'public' }] }),
      [],
    );
    expect(issues).toEqual([{ path: 'ports[0].container', message: 'ICMP type must be an integer between 0 and 255' }]);
  });

  it('should pass a clean icmp row with container 8', () => {
    const issues = validateNetworkingStep(
      makeValidDraft({ ports: [{ container: 8, protocol: 'icmp', visibility: 'public' }] }),
      [],
    );
    expect(issues).toEqual([]);
  });

  it('should not report identity/resources/storage issues even when those fields are invalid', () => {
    const issues = validateNetworkingStep(makeValidDraft({ name: '', cpu: null, volumes: [] }), []);
    expect(issues).toEqual([]);
  });

  it('should flag a missing https webPort even while volumes is still empty (wizard Networking-before-Storage ordering)', () => {
    // Regression: on a fresh wizard, Networking is reached before Storage
    // supplies `volumes`, so the structural schema parse always fails on
    // the empty volumes array. The HTTPS rules must not be silently
    // skipped as a result — they only depend on `ports`/`https`/`webPort`.
    const issues = validateNetworkingStep(
      makeValidDraft({ https: true, ports: [{ container: 8080, protocol: 'udp', visibility: 'public' }], volumes: [] }),
      [],
    );
    expect(issues.some((issue) => issue.path === 'webPort')).toBe(true);
  });

  it('should flag an https game with no webPort even while volumes is still empty', () => {
    const issues = validateNetworkingStep(makeValidDraft({ https: true, ports: [], volumes: [] }), []);
    expect(issues.some((issue) => issue.path === 'webPort' && issue.message.includes('must declare webPort'))).toBe(true);
  });
});

describe('validateNetworkingStep — web port', () => {
  it('should flag a null webPort on an https draft at webPort', () => {
    const issues = validateNetworkingStep(makeValidDraft({ https: true, webPort: null, ports: [] }), []);
    expect(issues.filter((issue) => issue.path === 'webPort')).toHaveLength(1);
  });

  it('should accept an https draft with a webPort and no additional ports', () => {
    expect(validateNetworkingStep(makeValidDraft({ https: true, webPort: 30000, ports: [] }), [])).toEqual([]);
  });

  it('should accept an https draft whose first additional port is udp', () => {
    const ports = [{ container: 30001, protocol: 'udp', visibility: 'public' as const }];
    expect(validateNetworkingStep(makeValidDraft({ https: true, webPort: 30000, ports }), [])).toEqual([]);
  });

  it.each([80, 443])('should flag reserved webPort %i at webPort', (webPort) => {
    const issues = validateNetworkingStep(makeValidDraft({ https: true, webPort }), []);
    expect(issues.some((issue) => issue.path === 'webPort' && issue.message.includes('reserved'))).toBe(true);
  });

  it('should flag an additional tcp port that duplicates the webPort at that row', () => {
    const ports = [{ container: 30000, protocol: 'tcp', visibility: 'public' as const }];
    const issues = validateNetworkingStep(makeValidDraft({ https: true, webPort: 30000, ports }), []);
    expect(issues.some((issue) => issue.path === 'ports[0]')).toBe(true);
  });

  it('should ignore a leftover webPort once https is turned off', () => {
    expect(validateNetworkingStep(makeValidDraft({ https: false, webPort: 30000 }), [])).toEqual([]);
  });
});

// @spec GAME-HTTPS-012
describe('webPort draft conversion', () => {
  it('should carry webPort into the payload only while https is on', () => {
    expect(draftToPayload(makeValidDraft({ https: true, webPort: 30000 })).config.webPort).toBe(30000);
    expect('webPort' in draftToPayload(makeValidDraft({ https: false, webPort: 30000 })).config).toBe(false);
  });

  it('should seed the draft webPort from the declared game, null when absent', () => {
    expect(draftFromGameServer(makeExistingGame({ https: true, webPort: 8080, ports: [] })).webPort).toBe(8080);
    expect(draftFromGameServer(makeExistingGame()).webPort).toBeNull();
  });
});

describe('draftFromGameServer health-check scheme', () => {
  // @spec RT-HEALTH-VALID-010
  it('should load a saved health check that still declares https with the scheme set to http', () => {
    const healthCheck = {
      kind: 'http' as const,
      scheme: 'https',
      port: 2456,
      path: '/status',
      method: 'GET' as const,
      timeoutMs: 2000,
      activeWhen: { jsonPath: 'ok', operator: 'exists' as const },
    };
    // @ts-expect-error a saved game from before http-only can still carry 'https'
    const game: RedactedGameServer = makeExistingGame({ healthCheck });

    expect(draftFromGameServer(game).healthCheck).toMatchObject({ enabled: true, scheme: 'http', port: 2456 });
  });
});

describe('draftFromGameServer port protocol', () => {
  it('should lowercase a stored upper-case protocol so it matches the select options', () => {
    const game = makeExistingGame({ ports: [{ container: 25565, protocol: 'TCP' as 'tcp' }] });

    expect(draftFromGameServer(game).ports[0]?.protocol).toBe('tcp');
  });
});

describe('validateStorageStep', () => {
  it('should flag an empty volumes array (volumes-min-1 rule)', () => {
    const issues = validateStorageStep(makeValidDraft({ volumes: [] }), []);
    expect(issues.some((issue) => issue.path === 'volumes')).toBe(true);
  });

  it('should flag a relative volumes[].container_path', () => {
    const issues = validateStorageStep(makeValidDraft({ volumes: [{ name: 'data', container_path: 'data' }] }), []);
    expect(issues.some((issue) => issue.path === 'volumes[0].container_path')).toBe(true);
  });

  it('should flag a relative file_seeds[].path', () => {
    const issues = validateStorageStep(
      makeValidDraft({ file_seeds: [{ path: 'config.yml', content: 'foo: bar', content_base64: '', mode: '' }] }),
      [],
    );
    expect(issues.some((issue) => issue.path === 'file_seeds[0].path')).toBe(true);
  });

  it('should pass a clean storage step', () => {
    expect(validateStorageStep(makeValidDraft(), [])).toEqual([]);
  });
});

describe('validateReviewStep', () => {
  it('should aggregate issues from every step', () => {
    // `name` (checked outside the shared schema) and `volumes` (a zod
    // structural failure) are both evaluated regardless of whether the rest
    // of the entry parses, so combining them here proves aggregation works
    // across the "always runs" and "schema-gated" halves of validateWizardDraft.
    const issues = validateReviewStep(makeValidDraft({ name: '', volumes: [] }), []);
    expect(issues.some((issue) => issue.path === 'name')).toBe(true);
    expect(issues.some((issue) => issue.path === 'volumes')).toBe(true);
  });

  it('should surface exactly one issue for an out-of-range icmp container, not a duplicate from the shared validator', () => {
    // review-step.component.tsx renders this list as one bullet per issue, so a duplicate would show twice.
    const issues = validateReviewStep(
      makeValidDraft({ ports: [{ container: 300, protocol: 'icmp', visibility: 'public' }] }),
      [],
    );
    expect(issues.filter((issue) => issue.path === 'ports[0].container')).toEqual([
      { path: 'ports[0].container', message: 'ICMP type must be an integer between 0 and 255' },
    ]);
  });

  it('should pass a clean review step', () => {
    expect(validateReviewStep(makeValidDraft(), [])).toEqual([]);
  });
});

describe('draftFromGameServer / draftToPayload round-trip', () => {
  it('should round-trip a fully-populated GameServer through draftFromGameServer and back through draftToPayload', () => {
    const game = makeExistingGame({
      name: 'minecraft',
      image: 'itzg/minecraft-server',
      cpu: 1024,
      memory: 2048,
      ports: [{ container: 25565, protocol: 'tcp' }],
      volumes: [{ name: 'data', container_path: '/data' }],
      connect_message: 'Connect at {ip}:{port}',
      file_seeds: [{ path: '/data/config.yml', content: 'foo: bar', content_base64: 'Zm9v', mode: '0644' }],
      https: true,
      webPort: 30000,
    });

    const draft = draftFromGameServer(game);
    const payload = draftToPayload(draft);

    expect(payload).toEqual({
      name: game.name,
      config: {
        image: game.image,
        cpu: game.cpu,
        memory: game.memory,
        ports: game.ports,
        volumes: game.volumes,
        connect_message: game.connect_message,
        file_seeds: game.file_seeds,
        https: true,
        webPort: 30000,
      },
    });
  });

  it('should round-trip a minimal GameServer (no connect_message/file_seeds) with those fields left undefined', () => {
    const game = makeExistingGame({ name: 'valheim' });

    const draft = draftFromGameServer(game);
    const payload = draftToPayload(draft);

    expect(payload).toEqual({
      name: game.name,
      config: {
        image: game.image,
        cpu: game.cpu,
        memory: game.memory,
        ports: game.ports,
        volumes: game.volumes,
        connect_message: undefined,
        file_seeds: undefined,
        https: false,
      },
    });
  });

  it('should produce a draft with empty-string fallbacks for optional GameServer fields that are unset', () => {
    const game = makeExistingGame({ name: 'valheim', connect_message: undefined, file_seeds: undefined });

    expect(draftFromGameServer(game)).toEqual({
      name: game.name,
      image: game.image,
      connect_message: '',
      cpu: game.cpu,
      memory: game.memory,
      ports: game.ports.map((port) => ({ ...port, visibility: 'public' })),
      volumes: game.volumes,
      file_seeds: [],
      environment: [],
      command: [],
      https: false,
      webPort: null,
      healthCheck: {
        enabled: false,
        scheme: 'http',
        port: null,
        path: '',
        method: 'GET',
        timeoutMs: 2000,
        jsonPath: '',
        operator: 'equals',
        value: '',
        authType: 'none',
        secretArn: '',
        username: '',
        password: '',
        token: '',
        secretSet: false,
      },
    });
  });

  it.each([
    ['raw' as const, 'raw' as const],
    ['basic' as const, 'basic' as const],
    ['bearer' as const, 'bearer' as const],
  ])('should restore authType %s from the redacted authType on a configured credential', (persistedType, expectedAuthType) => {
    const game = makeExistingGame({
      name: 'palworld',
      healthCheck: {
        kind: 'http',
        scheme: 'http',
        port: 8211,
        path: '/status',
        method: 'GET',
        timeoutMs: 2000,
        jsonPath: '',
        operator: 'equals',
        activeWhen: { jsonPath: '', operator: 'equals' },
        secretSet: true,
        authType: persistedType,
      } as unknown as RedactedGameServer['healthCheck'],
    });

    const draft = draftFromGameServer(game);

    expect(draft.healthCheck.authType).toBe(expectedAuthType);
  });

  it('should fall back to "raw" authType when secretSet but no authType is present (legacy redacted shape)', () => {
    const game = makeExistingGame({
      name: 'palworld',
      healthCheck: {
        kind: 'http',
        scheme: 'http',
        port: 8211,
        path: '/status',
        method: 'GET',
        timeoutMs: 2000,
        activeWhen: { jsonPath: '', operator: 'equals' },
        secretSet: true,
      } as unknown as RedactedGameServer['healthCheck'],
    });

    const draft = draftFromGameServer(game);

    expect(draft.healthCheck.authType).toBe('raw');
  });

  // @spec GAME-ENV-004
  it('should map environment rows from a GameServer onto the draft', () => {
    const draft = draftFromGameServer({
      name: 'mygame',
      image: 'itzg/minecraft-server',
      cpu: 1024,
      memory: 2048,
      ports: [],
      volumes: [{ name: 'data', container_path: '/data' }],
      environment: [{ name: 'EULA', value: 'TRUE' }],
    });
    expect(draft.environment).toEqual([{ name: 'EULA', value: 'TRUE' }]);
  });

  it('should default environment to an empty array when the GameServer has none declared', () => {
    const draft = draftFromGameServer({
      name: 'mygame',
      image: 'itzg/minecraft-server',
      cpu: 1024,
      memory: 2048,
      ports: [],
      volumes: [{ name: 'data', container_path: '/data' }],
    });
    expect(draft.environment).toEqual([]);
  });

  // @spec GAME-ENV-003
  it('should include environment rows in the create payload when present', () => {
    const draft = { ...createEmptyWizardDraft(), environment: [{ name: 'EULA', value: 'TRUE' }] };
    expect(draftToPayload(draft).config.environment).toEqual([{ name: 'EULA', value: 'TRUE' }]);
  });

  // @spec GAME-ENV-003
  it('should omit environment from the create payload when empty', () => {
    const draft = createEmptyWizardDraft();
    expect(draftToPayload(draft).config.environment).toBeUndefined();
  });

  it('should round-trip command through draftFromGameServer and draftToPayload', () => {
    const draft = draftFromGameServer(makeExistingGame({ command: ['/start.sh', '--port', '8211'] }));
    expect(draft.command).toEqual(['/start.sh', '--port', '8211']);
    expect(draftToPayload(draft).config.command).toEqual(['/start.sh', '--port', '8211']);
  });

  it('should omit an empty command from the proposed entry and payload', () => {
    const draft = createEmptyWizardDraft();
    expect(draftToPayload({ ...draft, name: 'g', image: 'img', cpu: 1024, memory: 2048 }).config.command).toBeUndefined();
  });

  // @spec GAME-HOST-012
  it('should omit pinnedHostname from the payload when the switch is off', () => {
    const payload = draftToPayload(makeValidDraft({ pinnedHostname: undefined }));
    expect('pinnedHostname' in payload.config).toBe(false);
  });

  it('should round-trip an underscore pinnedHostname through draftFromGameServer and draftToPayload', () => {
    const draft = draftFromGameServer(makeExistingGame({ pinnedHostname: 'my_foundry_host' }));
    expect(draft.pinnedHostname).toBe('my_foundry_host');
    expect(draftToPayload(draft).config.pinnedHostname).toBe('my_foundry_host');
  });

  it('should pass an empty pinnedHostname through to the payload so validation blocks it instead of dropping it', () => {
    expect(draftToPayload(makeValidDraft({ pinnedHostname: '' })).config.pinnedHostname).toBe('');
  });

  it('should not add pinnedHostname to the payload of an untouched edit of a game that never had it', () => {
    const payload = draftToPayload(draftFromGameServer(makeExistingGame()));
    expect('pinnedHostname' in payload.config).toBe(false);
  });

  it('should default https to false when the declared GameServer omits the flag', () => {
    const game = makeExistingGame({ name: 'valheim', https: undefined });

    const draft = draftFromGameServer(game);
    expect(draft.https).toBe(false);

    const payload = draftToPayload(draft);
    expect(payload.config.https).toBe(false);
  });

  it('should coerce a non-boolean parsed https value (an unevaluated hcl2json expression) to false', () => {
    // `@cdktf/hcl2json` doesn't evaluate expressions, so a hand-written
    // `https = length(x) > 0 ? true : false` parses back as a string. The
    // draft must show false rather than a truthy checkbox (design D6).
    const game = makeExistingGame({
      name: 'valheim',
      https: 'length(x) > 0 ? true : false',
    } as unknown as Partial<RedactedGameServer>);

    const draft = draftFromGameServer(game);
    expect(draft.https).toBe(false);
  });
});

// @spec GAME-PORT-008
describe('port visibility round-trip', () => {
  it('should read visibility "internal" from a declared game via draftFromGameServer', () => {
    const game = {
      name: 'palworld',
      image: 'example/palworld:latest',
      cpu: 1024,
      memory: 2048,
      ports: [
        { container: 8211, protocol: 'udp', visibility: 'public' as const },
        { container: 8212, protocol: 'tcp', visibility: 'internal' as const },
      ],
      volumes: [{ name: 'saves', container_path: '/data' }],
    } as Partial<RedactedGameServer> as RedactedGameServer;
    const draft = draftFromGameServer(game);
    expect(draft.ports).toEqual([
      { container: 8211, protocol: 'udp', visibility: 'public' },
      { container: 8212, protocol: 'tcp', visibility: 'internal' },
    ]);
  });

  it('should default visibility to "public" when reading a declared port with visibility omitted', () => {
    const game = {
      name: 'palworld',
      image: 'example/palworld:latest',
      cpu: 1024,
      memory: 2048,
      ports: [{ container: 8211, protocol: 'udp' }],
      volumes: [{ name: 'saves', container_path: '/data' }],
    } as Partial<RedactedGameServer> as RedactedGameServer;
    const draft = draftFromGameServer(game);
    expect(draft.ports).toEqual([{ container: 8211, protocol: 'udp', visibility: 'public' }]);
  });

  it('should submit visibility "internal" as-is and omit visibility entirely for "public" ports in draftToPayload', () => {
    const draft = {
      ...createEmptyWizardDraft(),
      name: 'palworld',
      image: 'example/palworld:latest',
      cpu: 1024,
      memory: 2048,
      ports: [
        { container: 8211, protocol: 'udp', visibility: 'public' as const },
        { container: 8212, protocol: 'tcp', visibility: 'internal' as const },
      ],
      volumes: [{ name: 'saves', container_path: '/data' }],
    };
    const payload = draftToPayload(draft);
    expect(payload.config.ports).toEqual([
      { container: 8211, protocol: 'udp' },
      { container: 8212, protocol: 'tcp', visibility: 'internal' },
    ]);
  });
});

describe('health-check auth draft conversion', () => {
  /** Builds a draft with an enabled health check; override any `healthCheck` field per test. */
  function draftWithHealthCheck(overrides: Partial<WizardDraftHealthCheck> = {}): WizardDraft {
    const draft = createEmptyWizardDraft();
    return {
      ...draft,
      ports: [{ container: 25565, protocol: 'tcp', visibility: 'public' as const }],
      healthCheck: {
        ...draft.healthCheck,
        enabled: true,
        port: 25565,
        path: '/status',
        jsonPath: 'players.online',
        operator: 'exists',
        authType: 'none',
        username: '',
        password: '',
        token: '',
        ...overrides,
      },
    };
  }

  it('should submit auth: undefined when authType is "none" and no credential was previously set', () => {
    const payload = draftToPayload(draftWithHealthCheck());
    expect(payload.config.healthCheck?.auth).toBeUndefined();
  });

  it('should submit auth: null when authType is "none" and a credential was previously set (explicit clear)', () => {
    const payload = draftToPayload(draftWithHealthCheck({ secretSet: true }));
    expect(payload.config.healthCheck?.auth).toBeNull();
  });

  it('should submit a raw auth write-input when authType is "raw" with a non-blank secretArn', () => {
    const payload = draftToPayload(
      draftWithHealthCheck({ authType: 'raw', secretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:foo-AbCdEf' }),
    );
    expect(payload.config.healthCheck?.auth).toEqual({
      type: 'raw',
      secretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:foo-AbCdEf',
    });
  });

  it('should submit a basic auth write-input when authType is "basic" with username and password', () => {
    const payload = draftToPayload(draftWithHealthCheck({ authType: 'basic', username: 'admin', password: 'hunter2' }));
    expect(payload.config.healthCheck?.auth).toEqual({ type: 'basic', username: 'admin', password: 'hunter2' });
  });

  it('should submit a bearer auth write-input when authType is "bearer" with a token', () => {
    const payload = draftToPayload(draftWithHealthCheck({ authType: 'bearer', token: 'sk-abc123' }));
    expect(payload.config.healthCheck?.auth).toEqual({ type: 'bearer', token: 'sk-abc123' });
  });

  // @spec RT-HEALTH-REDACT-002
  it('should submit auth: undefined when authType is "basic" but both fields are blank (edit, unchanged)', () => {
    const payload = draftToPayload(draftWithHealthCheck({ authType: 'basic', username: '', password: '', secretSet: true }));
    expect(payload.config.healthCheck?.auth).toBeUndefined();
  });

  it('should flag a missing password on the networking step when authType is "basic" with only a username', () => {
    const issues = validateNetworkingStep(draftWithHealthCheck({ authType: 'basic', username: 'admin' }), []);
    expect(issues.some((i) => i.path === 'healthCheck.auth.password')).toBe(true);
  });

  it('should raise no networking-step issues when authType is "none" and a credential was previously set (explicit clear)', () => {
    // Regression test: toStructuralHealthCheckPreview must strip a `null`
    // auth (explicit clear) the same way it strips `basic`/`bearer`, not
    // just treat it as "keep as-is" alongside `undefined`. Before the fix,
    // the structural preview kept `auth: null` attached, which
    // validateGameServer's schema (auth as an optional object) rejects —
    // silently blocking the wizard's Next/Submit button for this case.
    const issues = validateNetworkingStep(draftWithHealthCheck({ authType: 'none', secretSet: true }), []);
    expect(issues).toEqual([]);
  });
});

describe('validateEnvironmentStep — token validation', () => {
  it('should block the environment step on an unknown ${hyveon.*} token in a value', () => {
    const issues = validateEnvironmentStep(
      makeValidDraft({ environment: [{ name: 'HOST', value: '${hyveon.network.public-adress}' }] }),
      [],
    );
    expect(issues.some((issue) => issue.path === 'environment[0].value' && issue.message.startsWith('Unknown token'))).toBe(
      true,
    );
    expect(canAdvance('environment', makeValidDraft({ environment: [{ name: 'HOST', value: '${hyveon.network.public-adress}' }] }), [])).toBe(
      false,
    );
  });

  it('should block the environment step when the public-ipv4 token is used without a command', () => {
    const issues = validateEnvironmentStep(
      makeValidDraft({ environment: [{ name: 'SERVER_IP', value: '${hyveon.network.public-ipv4}' }], command: [] }),
      [],
    );
    expect(issues.some((issue) => issue.path === 'command' && issue.message.startsWith('command is required'))).toBe(
      true,
    );
  });

  it('should pass the environment step when the public-ipv4 token is paired with a command', () => {
    const issues = validateEnvironmentStep(
      makeValidDraft({
        environment: [{ name: 'SERVER_IP', value: '${hyveon.network.public-ipv4}' }],
        command: ['/start.sh'],
      }),
      [],
    );
    expect(issues).toEqual([]);
  });
});

// @spec GAME-HOST-014
describe('validateEnvironmentStep — pinned hostname', () => {
  it('should surface the shared validation message at pinnedHostname for an invalid value and block advancing', () => {
    const draft = makeValidDraft({ pinnedHostname: 'foundry host' });
    const issues = validateEnvironmentStep(draft, []);
    expect(issues).toEqual([
      expect.objectContaining({ path: 'pinnedHostname', message: expect.stringContaining('pinnedHostname must be') }),
    ]);
    expect(canAdvance('environment', draft, [])).toBe(false);
  });

  it('should report an empty pinnedHostname rather than silently saving it', () => {
    const issues = validateEnvironmentStep(makeValidDraft({ pinnedHostname: '' }), []);
    expect(issues.some((issue) => issue.path === 'pinnedHostname')).toBe(true);
  });

  it('should pass the environment step for a valid pinnedHostname and when the switch is off', () => {
    expect(validateEnvironmentStep(makeValidDraft({ pinnedHostname: 'my_foundry_host' }), [])).toEqual([]);
    expect(validateEnvironmentStep(makeValidDraft({ pinnedHostname: undefined }), [])).toEqual([]);
  });
});

// @spec GAME-WIZ-002
describe('canAdvance', () => {
  it('should return true for a step with no outstanding issues', () => {
    expect(canAdvance('resources', makeValidDraft(), [])).toBe(true);
  });

  it('should return false for a step with an outstanding issue', () => {
    expect(canAdvance('resources', makeValidDraft({ cpu: null }), [])).toBe(false);
  });
});
