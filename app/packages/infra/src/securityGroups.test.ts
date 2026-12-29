import * as aws from '@pulumi/aws';
import type { GameServerConfig, GameServerPort } from '@hyveon/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { defineSecurityGroups, internalGamePorts, publicGamePorts } from './securityGroups.js';
import { FIXTURE_GAME_SERVERS } from './testing/fixtures.js';
import { installPulumiMocks, promiseOf, type RecordedResource } from './testing/pulumiMocks.js';

/** Resolves every security group `defineSecurityGroups` declares (including one per game and the conditional `efsSeeder`, when present), guaranteeing the mock recorder has captured everything before assertions run — see `pulumiMocks.ts`'s file doc. */
async function runDefineSecurityGroups(
  args: Parameters<typeof defineSecurityGroups>[0],
): Promise<ReturnType<typeof defineSecurityGroups>> {
  const result = defineSecurityGroups(args);
  await Promise.all([
    promiseOf(result.gameServers.id),
    ...Object.values(result.games).map((group) => promiseOf(group.id)),
    promiseOf(result.fileManager.id),
    promiseOf(result.efs.id),
    ...(result.efsSeeder ? [promiseOf(result.efsSeeder.id)] : []),
    ...(result.efsSeederEgressRule ? [promiseOf(result.efsSeederEgressRule.id)] : []),
    ...(result.healthCheck ? [promiseOf(result.healthCheck.id)] : []),
    ...result.healthCheckEgressRules.map((rule) => promiseOf(rule.id)),
  ]);
  return result;
}

/** A `gameServers` map extending {@link FIXTURE_GAME_SERVERS} with one game (`echo`) declaring a `healthCheck` on port 8211. */
const GAME_SERVERS_WITH_HEALTH_CHECK: Record<string, GameServerConfig> = {
  ...FIXTURE_GAME_SERVERS,
  echo: {
    image: 'example/echo:latest',
    cpu: 1024,
    memory: 2048,
    ports: [{ container: 8211, protocol: 'tcp' }],
    volumes: [{ name: 'saves', container_path: '/data' }],
    healthCheck: {
      kind: 'http',
      scheme: 'http',
      port: 8211,
      path: '/status',
      method: 'GET',
      timeoutMs: 2000,
      activeWhen: { jsonPath: 'players.online', operator: 'greaterThan', value: 0 },
    },
  },
};

/** Builds a minimal valid game, overridden field by field. */
function buildGame(overrides: Partial<GameServerConfig> = {}): GameServerConfig {
  return {
    image: 'example/game:latest',
    cpu: 1024,
    memory: 2048,
    ports: [],
    volumes: [{ name: 'saves', container_path: '/data' }],
    ...overrides,
  };
}

/** One in-line ingress rule as recorded by the Pulumi mocks. */
interface RecordedIngress {
  description: string;
  fromPort: number;
  toPort: number;
  protocol: string;
  cidrBlocks?: string[];
  securityGroups?: string[];
}

/** The in-line ingress rules of `game`'s own security group. */
function gameIngress(resources: RecordedResource[], game: string): RecordedIngress[] {
  return findByName(resources, `hyveon-game-${game}-sg`).inputs.ingress as RecordedIngress[];
}

/** Finds the single recorded resource with the given Pulumi logical name, failing loudly if there isn't exactly one. */
function findByName(resources: RecordedResource[], name: string): RecordedResource {
  const matches = resources.filter((resource) => resource.name === name);
  if (matches.length !== 1) {
    throw new Error(`expected exactly one recorded resource named "${name}", found ${matches.length}`);
  }
  return matches[0];
}

describe('publicGamePorts', () => {
  it('should return ports whose visibility is omitted or public, and no others', () => {
    expect(
      publicGamePorts(
        buildGame({
          ports: [
            { container: 25565, protocol: 'tcp' },
            { container: 25566, protocol: 'tcp', visibility: 'public' },
            { container: 8212, protocol: 'tcp', visibility: 'internal' },
          ],
        }),
      ),
    ).toEqual([
      { port: 25565, protocol: 'tcp' },
      { port: 25566, protocol: 'tcp' },
    ]);
  });

  // @spec IAC-PROGRAM-SG-007
  it('should include an https game\'s extra ports but never a tcp entry equal to its webPort', () => {
    expect(
      publicGamePorts(
        buildGame({
          https: true,
          webPort: 30000,
          ports: [
            { container: 30000, protocol: 'tcp' },
            { container: 30001, protocol: 'udp' },
          ],
        }),
      ),
    ).toEqual([{ port: 30001, protocol: 'udp' }]);
  });

  it('should collapse a pair the game repeats into one entry', () => {
    const port: GameServerPort = { container: 7777, protocol: 'udp' };
    expect(publicGamePorts(buildGame({ ports: [port, { ...port }] }))).toEqual([{ port: 7777, protocol: 'udp' }]);
  });
});

describe('internalGamePorts', () => {
  it('should return only ports declared visibility: "internal", for https games too', () => {
    expect(
      internalGamePorts(
        buildGame({
          https: true,
          webPort: 30000,
          ports: [
            { container: 25565, protocol: 'tcp' },
            { container: 8212, protocol: 'tcp', visibility: 'internal' },
          ],
        }),
      ),
    ).toEqual([{ port: 8212, protocol: 'tcp' }]);
  });
});

describe('defineSecurityGroups', () => {
  let mocks: ReturnType<typeof installPulumiMocks>;

  beforeEach(() => {
    mocks = installPulumiMocks();
  });

  // @spec IAC-PROGRAM-SG-009, IAC-PROGRAM-SG-023
  it('should keep the game-servers group identity unchanged and give it open egress with an explicit empty ingress list', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers: FIXTURE_GAME_SERVERS, vpcId: 'vpc-mock', provider });

    const sg = findByName(mocks.resources, 'hyveon-sg');
    expect(sg.type).toBe('aws:ec2/securityGroup:SecurityGroup');
    expect(sg.inputs).toMatchObject({
      namePrefix: 'hyveon-sg-',
      description: 'Game server tasks - allows all configured game ports inbound',
      vpcId: 'vpc-mock',
      tags: { Name: 'hyveon-sg' },
      ingress: [],
      egress: [{ fromPort: 0, toPort: 0, protocol: '-1', cidrBlocks: ['0.0.0.0/0'] }],
    });
  });

  // @spec IAC-PROGRAM-SG-021, IAC-PROGRAM-SG-025
  it('should declare exactly one security group per game, named and described by the game name alone, with no egress', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const result = await runDefineSecurityGroups({ projectName: 'hyveon', gameServers: FIXTURE_GAME_SERVERS, vpcId: 'vpc-mock', provider });

    expect(Object.keys(result.games).sort()).toEqual(['alpha', 'bravo', 'charlie', 'delta']);
    for (const game of Object.keys(FIXTURE_GAME_SERVERS)) {
      const sg = findByName(mocks.resources, `hyveon-game-${game}-sg`);
      expect(sg.type).toBe('aws:ec2/securityGroup:SecurityGroup');
      expect(sg.inputs).toMatchObject({
        namePrefix: `hyveon-game-${game}-sg-`,
        description: `Inbound rules for game server ${game}`,
        vpcId: 'vpc-mock',
        tags: { Name: `hyveon-game-${game}-sg` },
      });
      expect(sg.inputs.egress).toBeUndefined();
    }
  });

  // @spec IAC-PROGRAM-SG-021
  it('should not collide with a stack-wide group when a game is named after one', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const gameServers = { efs: buildGame(), filemgr: buildGame(), 'health-check': buildGame() };
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers, vpcId: 'vpc-mock', provider });

    const names = mocks.resources.filter((resource) => resource.type === 'aws:ec2/securityGroup:SecurityGroup').map((resource) => resource.name);
    expect(new Set(names).size).toBe(names.length);
  });

  // @spec IAC-PROGRAM-SG-001, IAC-PROGRAM-SG-005, IAC-PROGRAM-SG-006, IAC-PROGRAM-SG-007
  it('should give each game only its own ports, and 443/80 only to the https game', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers: FIXTURE_GAME_SERVERS, vpcId: 'vpc-mock', provider });

    const tcp25565 = { description: 'Game port 25565/tcp', fromPort: 25565, toPort: 25565, protocol: 'tcp', cidrBlocks: ['0.0.0.0/0'] };
    expect(gameIngress(mocks.resources, 'alpha')).toEqual([tcp25565]);
    expect(gameIngress(mocks.resources, 'bravo')).toEqual([tcp25565]);
    expect(gameIngress(mocks.resources, 'charlie')).toEqual([
      { description: 'Game port 7777/udp', fromPort: 7777, toPort: 7777, protocol: 'udp', cidrBlocks: ['0.0.0.0/0'] },
    ]);
    expect(gameIngress(mocks.resources, 'delta')).toEqual(
      [443, 80].map((port) => ({
        description: `Caddy sidecar (HTTPS/ACME) port ${port}/tcp`,
        fromPort: port,
        toPort: port,
        protocol: 'tcp',
        cidrBlocks: ['0.0.0.0/0'],
      })),
    );
  });

  // @spec IAC-PROGRAM-SG-022
  it('should declare an explicit empty ingress list for a game with nothing to open', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers: { bare: buildGame() }, vpcId: 'vpc-mock', provider });

    expect(findByName(mocks.resources, 'hyveon-game-bare-sg').inputs.ingress).toEqual([]);
  });

  // @spec IAC-PROGRAM-SG-003
  it('should grant a port with an unrecognized visibility value no ingress at all', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const typo: GameServerPort = JSON.parse('{"container":8212,"protocol":"tcp","visibility":"vpc-only"}');
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers: { typo: buildGame({ ports: [typo] }) }, vpcId: 'vpc-mock', provider });

    expect(gameIngress(mocks.resources, 'typo')).toEqual([]);
  });

  // @spec IAC-PROGRAM-SG-024
  it('should reference no game security group from any other group or standalone rule', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const result = await runDefineSecurityGroups({
      projectName: 'hyveon',
      gameServers: GAME_SERVERS_WITH_HEALTH_CHECK,
      vpcId: 'vpc-mock',
      provider,
    });

    const gameGroupIds = await Promise.all(Object.values(result.games).map((group) => promiseOf(group.id)));
    const inputs = JSON.stringify(mocks.resources.map((resource) => resource.inputs));
    expect(gameGroupIds.filter((id) => inputs.includes(`"${id}"`))).toEqual([]);
  });

  // @spec IAC-PROGRAM-SG-002
  // @spec GAME-PORT-003
  it('should ingress a visibility: "internal" port from the VPC CIDR block instead of the open internet', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const gameServers = { echo: buildGame({ ports: [{ container: 8212, protocol: 'tcp', visibility: 'internal' }] }) };
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers, vpcId: 'vpc-mock', provider });

    expect(gameIngress(mocks.resources, 'echo')).toEqual([
      { description: 'Game port 8212/tcp (internal)', fromPort: 8212, toPort: 8212, protocol: 'tcp', cidrBlocks: ['10.0.0.0/16'] },
    ]);
    expect(mocks.calls.filter((call) => call.token === 'aws:ec2/getVpc:getVpc')).toHaveLength(1);
  });

  // @spec IAC-PROGRAM-SG-002
  it('should not look up the VPC CIDR block at all when no game declares an internal-visibility port', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers: FIXTURE_GAME_SERVERS, vpcId: 'vpc-mock', provider });

    expect(mocks.calls.some((call) => call.token === 'aws:ec2/getVpc:getVpc')).toBe(false);
  });

  // @spec IAC-PROGRAM-SG-006
  // @spec GAME-PORT-006
  it('should follow a non-https game\'s own visibility on 443 and 80 while another game is https', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const gameServers = {
      ...FIXTURE_GAME_SERVERS,
      echo: buildGame({ ports: [{ container: 443, protocol: 'tcp', visibility: 'internal' }] }),
    };
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers, vpcId: 'vpc-mock', provider });

    const ingress = gameIngress(mocks.resources, 'echo');
    expect(ingress).toHaveLength(1);
    expect(ingress[0]).toMatchObject({ fromPort: 443, cidrBlocks: ['10.0.0.0/16'] });
  });

  // @spec IAC-PROGRAM-SG-009
  // @spec HELPER-REACH-001
  it('should declare the file-manager security group with no ingress rules', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    await runDefineSecurityGroups({
      projectName: 'hyveon',
      gameServers: FIXTURE_GAME_SERVERS,
      vpcId: 'vpc-mock',
      provider,
    });

    const sg = findByName(mocks.resources, 'hyveon-filemgr-sg');
    expect(sg.type).toBe('aws:ec2/securityGroup:SecurityGroup');
    expect(sg.inputs.namePrefix).toBe('hyveon-filemgr-sg-');
    expect(sg.inputs.description).toContain('operator IP only');
    expect(sg.inputs.vpcId).toBe('vpc-mock');
    expect(sg.inputs.ingress).toEqual([]);
    expect(sg.inputs.egress).toEqual([{ fromPort: 0, toPort: 0, protocol: '-1', cidrBlocks: ['0.0.0.0/0'] }]);
    expect(sg.inputs.tags).toEqual({ Name: 'hyveon-filemgr-sg' });
  });

  // @spec IAC-PROGRAM-SG-010
  it('should declare the efs security group with NFS ingress from the game-servers and file-manager groups only, and no efsSeeder group, when no game declares file_seeds', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const result = await runDefineSecurityGroups({
      projectName: 'hyveon',
      gameServers: FIXTURE_GAME_SERVERS,
      vpcId: 'vpc-mock',
      provider,
    });

    expect(result.efsSeeder).toBeUndefined();
    expect(mocks.resources.some((resource) => resource.name === 'hyveon-efs-seeder-sg')).toBe(false);

    const sg = findByName(mocks.resources, 'hyveon-efs-sg');
    expect(sg.type).toBe('aws:ec2/securityGroup:SecurityGroup');
    expect(sg.inputs.namePrefix).toBe('hyveon-efs-sg-');
    expect(sg.inputs.vpcId).toBe('vpc-mock');
    expect(sg.inputs.tags).toEqual({ Name: 'hyveon-efs-sg' });

    // Exactly one ingress rule (NFS from game_servers + file_manager) — no
    // seeder-sourced entry when no game declares file_seeds.
    expect(sg.inputs.ingress).toEqual([
      {
        description: 'NFS from game servers',
        fromPort: 2049,
        toPort: 2049,
        protocol: 'tcp',
        securityGroups: [await promiseOf(result.gameServers.id), await promiseOf(result.fileManager.id)],
      },
    ]);
    expect(sg.inputs.egress).toEqual([{ fromPort: 0, toPort: 0, protocol: '-1', cidrBlocks: ['0.0.0.0/0'] }]);
  });

  // @spec IAC-PROGRAM-SG-010, IAC-PROGRAM-SG-011
  it('should declare the shared efs_seeder security group and a second in-line efs ingress entry sourced from it when a game declares file_seeds', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const gameServers: Record<string, GameServerConfig> = {
      ...FIXTURE_GAME_SERVERS,
      echo: {
        image: 'example/echo:latest',
        cpu: 1024,
        memory: 2048,
        ports: [{ container: 1234, protocol: 'tcp' }],
        volumes: [{ name: 'saves', container_path: '/data' }],
        file_seeds: [{ path: '/data/config.yml', content: 'foo: bar' }],
      },
    };
    const result = await runDefineSecurityGroups({ projectName: 'hyveon', gameServers, vpcId: 'vpc-mock', provider });

    expect(result.efsSeeder).toBeDefined();
    const seederSg = findByName(mocks.resources, 'hyveon-efs-seeder-sg');
    expect(seederSg.type).toBe('aws:ec2/securityGroup:SecurityGroup');
    expect(seederSg.inputs.namePrefix).toBe('hyveon-efs-seeder-sg-v2-');
    expect(seederSg.inputs.vpcId).toBe('vpc-mock');
    expect(seederSg.inputs.description).toBe('EFS seeder Lambdas — outbound NFS to EFS only');
    // No inline egress on the seeder group itself — its one egress need is a
    // standalone `SecurityGroupRule`, asserted in its own test below.
    expect(seederSg.inputs.egress).toBeUndefined();

    // The seeder's INGRESS-side rule (into `efs`) must still be a second
    // in-line entry in `efs`'s own `ingress` array, never a standalone rule
    // on `efs` itself — see this file's doc for why mixing the two on the
    // SAME group is unsafe. This is a distinct concern from the seeder
    // group's own standalone EGRESS rule, asserted below.
    const efsSg = findByName(mocks.resources, 'hyveon-efs-sg');
    expect(efsSg.inputs.ingress).toEqual([
      {
        description: 'NFS from game servers',
        fromPort: 2049,
        toPort: 2049,
        protocol: 'tcp',
        securityGroups: [await promiseOf(result.gameServers.id), await promiseOf(result.fileManager.id)],
      },
      {
        description: 'NFS from EFS seeder Lambdas',
        fromPort: 2049,
        toPort: 2049,
        protocol: 'tcp',
        securityGroups: [await promiseOf(result.efsSeeder?.id ?? Promise.reject(new Error('expected an efsSeeder security group')))],
      },
    ]);
  });

  // @spec IAC-PROGRAM-SG-011, IAC-PROGRAM-SG-013
  it('should scope the efs_seeder security group egress to NFS-only against the efs security group via a standalone rule, when a game declares file_seeds', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const gameServers: Record<string, GameServerConfig> = {
      ...FIXTURE_GAME_SERVERS,
      echo: {
        image: 'example/echo:latest',
        cpu: 1024,
        memory: 2048,
        ports: [{ container: 1234, protocol: 'tcp' }],
        volumes: [{ name: 'saves', container_path: '/data' }],
        file_seeds: [{ path: '/data/config.yml', content: 'foo: bar' }],
      },
    };
    const result = await runDefineSecurityGroups({ projectName: 'hyveon', gameServers, vpcId: 'vpc-mock', provider });

    expect(result.efsSeederEgressRule).toBeDefined();
    const rule = findByName(mocks.resources, 'hyveon-efs-seeder-egress');
    expect(rule.type).toBe('aws:ec2/securityGroupRule:SecurityGroupRule');
    expect(rule.inputs.type).toBe('egress');
    expect(rule.inputs.fromPort).toBe(2049);
    expect(rule.inputs.toPort).toBe(2049);
    expect(rule.inputs.protocol).toBe('tcp');
    expect(rule.inputs.securityGroupId).toBe(await promiseOf(result.efsSeeder!.id));
    expect(rule.inputs.sourceSecurityGroupId).toBe(await promiseOf(result.efs.id));

    // Exactly one standalone SecurityGroupRule in the whole graph — the
    // seeder's own egress. Its ingress-side counterpart into `efs` stays a
    // second in-line entry in `efs`'s own array (asserted above), never a
    // second standalone rule.
    expect(mocks.resources.filter((resource) => resource.type === 'aws:ec2/securityGroupRule:SecurityGroupRule')).toHaveLength(1);
  });

  it('should declare no efsSeederEgressRule when no game declares file_seeds', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const result = await runDefineSecurityGroups({ projectName: 'hyveon', gameServers: FIXTURE_GAME_SERVERS, vpcId: 'vpc-mock', provider });

    expect(result.efsSeederEgressRule).toBeUndefined();
    expect(mocks.resources.some((resource) => resource.type === 'aws:ec2/securityGroupRule:SecurityGroupRule')).toBe(false);
  });

  // @spec IAC-PROGRAM-SG-004
  // @spec GAME-PORT-011
  it('should declare an icmp ingress rule with toPort -1 and no separate host port, sourced from the open internet for a public entry', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const gameServers: Record<string, GameServerConfig> = {
      echo: {
        image: 'example/echo:latest',
        cpu: 1024,
        memory: 2048,
        ports: [{ container: 8, protocol: 'icmp' }],
        volumes: [{ name: 'saves', container_path: '/data' }],
      },
    };
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers, vpcId: 'vpc-mock', provider });

    expect(gameIngress(mocks.resources, 'echo')).toEqual([
      { description: 'ICMP type 8', fromPort: 8, toPort: -1, protocol: 'icmp', cidrBlocks: ['0.0.0.0/0'] },
    ]);
  });

  it('should source an internal-visibility icmp ingress rule from the VPC CIDR block, matching tcp/udp internal rules', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const gameServers: Record<string, GameServerConfig> = {
      echo: {
        image: 'example/echo:latest',
        cpu: 1024,
        memory: 2048,
        ports: [{ container: 8, protocol: 'icmp', visibility: 'internal' }],
        volumes: [{ name: 'saves', container_path: '/data' }],
      },
    };
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers, vpcId: 'vpc-mock', provider });

    expect(gameIngress(mocks.resources, 'echo')).toEqual([
      { description: 'ICMP type 8 (internal)', fromPort: 8, toPort: -1, protocol: 'icmp', cidrBlocks: ['10.0.0.0/16'] },
    ]);
  });

  // @spec IAC-PROGRAM-SG-001
  // @spec GAME-PORT-003
  it('should keep a port public for one game and VPC-only for another that declares the same port', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const gameServers = {
      vein: buildGame({ ports: [{ container: 7777, protocol: 'udp' }] }),
      satisfactory: buildGame({ ports: [{ container: 7777, protocol: 'udp', visibility: 'internal' }] }),
    };
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers, vpcId: 'vpc-mock', provider });

    expect(gameIngress(mocks.resources, 'vein').map((rule) => rule.cidrBlocks)).toEqual([['0.0.0.0/0']]);
    expect(gameIngress(mocks.resources, 'satisfactory').map((rule) => rule.cidrBlocks)).toEqual([['10.0.0.0/16']]);
  });

  // @spec GAME-PORT-012
  it('should emit the same icmp type on each declaring game\'s own group', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const ping: GameServerPort = { container: 8, protocol: 'icmp' };
    const gameServers = { echo: buildGame({ ports: [ping] }), foxtrot: buildGame({ ports: [ping] }) };
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers, vpcId: 'vpc-mock', provider });

    const rule = { description: 'ICMP type 8', fromPort: 8, toPort: -1, protocol: 'icmp', cidrBlocks: ['0.0.0.0/0'] };
    expect(gameIngress(mocks.resources, 'echo')).toEqual([rule]);
    expect(gameIngress(mocks.resources, 'foxtrot')).toEqual([rule]);
  });

  it('should build the icmp ingress shape for a case-variant "ICMP" protocol too', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const gameServers: Record<string, GameServerConfig> = {
      echo: {
        image: 'example/echo:latest',
        cpu: 1024,
        memory: 2048,
        ports: [{ container: 8, protocol: 'ICMP' }],
        volumes: [{ name: 'saves', container_path: '/data' }],
      },
    };
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers, vpcId: 'vpc-mock', provider });

    expect(gameIngress(mocks.resources, 'echo')).toEqual([
      { description: 'ICMP type 8', fromPort: 8, toPort: -1, protocol: 'icmp', cidrBlocks: ['0.0.0.0/0'] },
    ]);
  });

  // @spec RT-HEALTH-PROV-001
  it('should declare no health-check security group or egress rules when no game declares healthCheck', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const result = await runDefineSecurityGroups({
      projectName: 'hyveon',
      gameServers: FIXTURE_GAME_SERVERS,
      vpcId: 'vpc-mock',
      provider,
    });

    expect(result.healthCheck).toBeUndefined();
    expect(result.healthCheckEgressRules).toEqual([]);
    expect(mocks.resources.some((resource) => resource.name === 'hyveon-health-check-sg')).toBe(false);
  });

  // @spec IAC-PROGRAM-SG-012, IAC-PROGRAM-SG-013
  // @spec RT-HEALTH-PROV-002, RT-HEALTH-NET-001, RT-HEALTH-NET-006
  it('should declare the health-check security group with no inline egress, and a matching ingress entry on that game\'s group only, when a game declares healthCheck', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const result = await runDefineSecurityGroups({
      projectName: 'hyveon',
      gameServers: GAME_SERVERS_WITH_HEALTH_CHECK,
      vpcId: 'vpc-mock',
      provider,
    });

    expect(result.healthCheck).toBeDefined();
    const healthCheckSg = findByName(mocks.resources, 'hyveon-health-check-sg');
    expect(healthCheckSg.type).toBe('aws:ec2/securityGroup:SecurityGroup');
    expect(healthCheckSg.inputs.namePrefix).toBe('hyveon-health-check-sg-');
    expect(healthCheckSg.inputs.vpcId).toBe('vpc-mock');
    // No inline egress — its egress need is a standalone `SecurityGroupRule`, asserted below.
    expect(healthCheckSg.inputs.egress).toBeUndefined();

    const healthCheckRules = (game: string) => gameIngress(mocks.resources, game).filter((rule) => rule.securityGroups);
    expect(healthCheckRules('echo')).toEqual([
      {
        description: 'Health-check Lambda — port 8211/tcp',
        fromPort: 8211,
        toPort: 8211,
        protocol: 'tcp',
        securityGroups: [await promiseOf(result.healthCheck!.id)],
      },
    ]);
    for (const game of Object.keys(FIXTURE_GAME_SERVERS)) {
      expect(healthCheckRules(game)).toEqual([]);
    }
  });

  // @spec IAC-PROGRAM-SG-007, IAC-PROGRAM-SG-008
  // @spec GAME-PORT-003, GAME-PORT-004
  it('should ingress https extras by visibility, give webPort none, and open 443/80 for each https game', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const gameServers = {
      web1: buildGame({ https: true, webPort: 30000, ports: [{ container: 30001, protocol: 'udp' }] }),
      web2: buildGame({ https: true, webPort: 30010, ports: [{ container: 8212, protocol: 'tcp', visibility: 'internal' }] }),
    };
    await runDefineSecurityGroups({ projectName: 'hyveon', gameServers, vpcId: 'vpc-mock', provider });

    const shape = (game: string) => gameIngress(mocks.resources, game).map((rule) => [rule.fromPort, rule.protocol, rule.cidrBlocks]);
    expect(shape('web1')).toEqual([
      [30001, 'udp', ['0.0.0.0/0']],
      [443, 'tcp', ['0.0.0.0/0']],
      [80, 'tcp', ['0.0.0.0/0']],
    ]);
    expect(shape('web2')).toEqual([
      [8212, 'tcp', ['10.0.0.0/16']],
      [443, 'tcp', ['0.0.0.0/0']],
      [80, 'tcp', ['0.0.0.0/0']],
    ]);
  });

  // @spec RT-HEALTH-NET-001, RT-HEALTH-NET-006
  it('should add only the health-check Lambda source rule when an https game health-checks its webPort', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const gameServers: Record<string, GameServerConfig> = {
      web: {
        image: 'example/web:latest',
        cpu: 1024,
        memory: 2048,
        https: true,
        webPort: 30000,
        ports: [],
        volumes: [{ name: 'saves', container_path: '/data' }],
        healthCheck: {
          kind: 'http',
          scheme: 'http',
          port: 30000,
          path: '/api/status',
          method: 'GET',
          timeoutMs: 2000,
          activeWhen: { jsonPath: 'users', operator: 'greaterThan', value: 0 },
        },
      },
    };
    const result = await runDefineSecurityGroups({ projectName: 'hyveon', gameServers, vpcId: 'vpc-mock', provider });

    const ingress = gameIngress(mocks.resources, 'web');
    const rules = ingress.filter((rule) => rule.fromPort === 30000);
    expect(rules).toHaveLength(1);
    expect(rules[0].cidrBlocks).toBeUndefined();
    expect(rules[0].securityGroups).toEqual([await promiseOf(result.healthCheck!.id)]);
  });

  // @spec IAC-PROGRAM-SG-012
  // @spec RT-HEALTH-NET-001
  it('should scope the health-check security group egress to declared ports only, via a standalone rule per port', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const result = await runDefineSecurityGroups({
      projectName: 'hyveon',
      gameServers: GAME_SERVERS_WITH_HEALTH_CHECK,
      vpcId: 'vpc-mock',
      provider,
    });

    expect(result.healthCheckEgressRules).toHaveLength(1);
    const rule = findByName(mocks.resources, 'hyveon-health-check-egress-8211');
    expect(rule.type).toBe('aws:ec2/securityGroupRule:SecurityGroupRule');
    expect(rule.inputs.type).toBe('egress');
    expect(rule.inputs.fromPort).toBe(8211);
    expect(rule.inputs.toPort).toBe(8211);
    expect(rule.inputs.protocol).toBe('tcp');
    expect(rule.inputs.securityGroupId).toBe(await promiseOf(result.healthCheck!.id));
    expect(rule.inputs.sourceSecurityGroupId).toBe(await promiseOf(result.gameServers.id));
  });

  // @spec RT-HEALTH-NET-001
  it('should declare only one egress rule per distinct health-check port across multiple games', async () => {
    const provider = new aws.Provider('aws', { region: 'us-east-1' });
    const gameServers: Record<string, GameServerConfig> = {
      ...GAME_SERVERS_WITH_HEALTH_CHECK,
      foxtrot: {
        image: 'example/foxtrot:latest',
        cpu: 1024,
        memory: 2048,
        ports: [{ container: 8211, protocol: 'tcp' }],
        volumes: [{ name: 'saves', container_path: '/data' }],
        healthCheck: { ...GAME_SERVERS_WITH_HEALTH_CHECK.echo.healthCheck! },
      },
    };
    const result = await runDefineSecurityGroups({ projectName: 'hyveon', gameServers, vpcId: 'vpc-mock', provider });

    expect(result.healthCheckEgressRules).toHaveLength(1);
    expect(
      mocks.resources.filter((resource) => resource.type === 'aws:ec2/securityGroupRule:SecurityGroupRule'),
    ).toHaveLength(1);
  });
});
