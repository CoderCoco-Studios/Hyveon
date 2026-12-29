/**
 * Security-group resources: `game_servers`, one group per game, `file_manager`, `efs`, a conditional `efs_seeder`
 * group for EFS-seeder Lambdas, and a conditional `health-check` group for the health-check Lambda. See
 * `docs/docs/components/infra.md` for the full resource inventory.
 *
 * Every game task carries two groups. `game_servers` is shared: it holds open egress, no ingress, and is the group
 * the EFS and health-check rules name. The game's own group holds all of its ingress and nothing else, so one game's
 * rules never open a port on another. No rule on any other group names a game's own group, so removing a game leaves
 * no reference behind to block deleting its group.
 *
 * `efs_seeder`'s conditional ingress entry is folded directly into `efs`'s
 * own in-line `ingress` array (a second array entry, not a separate
 * resource) — see "Inline vs. standalone rules" below for why.
 * `lambdas.ts`'s EFS-seeder functions take the resulting group's id as a
 * plain input rather than constructing their own.
 *
 * ## Inline vs. standalone rules — do not mix on one group
 *
 * `@pulumi/aws` warns against combining a security group's in-line
 * `ingress`/`egress` arrays with standalone `aws.ec2.SecurityGroupRule`
 * resources targeting that same group — the combination produces rule
 * conflicts, perpetual diffs, and rules getting silently overwritten. `efs`
 * declares its ingress fully in-line, so its seeder entry must stay in-line
 * too. `efsSeederSg` and `healthCheckSg` instead carry NO inline `egress` at
 * all, so their egress needs are met entirely by standalone
 * `SecurityGroupRule`s declared once their target groups exist — with zero
 * inline rules on either group, there is nothing for a standalone rule to
 * conflict with. Every other site needing this reasoning collapses to
 * `// No inline egress — see this file's doc.`
 *
 * `efsSeederSg`'s `namePrefix` carries a `-v2-` suffix: Pulumi's
 * `ingress`/`egress` arguments are attributes-as-blocks, so omitting the old
 * `egress: [openEgress]` block does NOT revoke that all-protocol
 * `0.0.0.0/0` rule on an already-deployed group — only a forced replacement
 * does. **Keep `-v2-`** — removing it un-replaces the group and leaves the
 * open-egress rule live.
 */

import * as aws from '@pulumi/aws';
import type * as pulumi from '@pulumi/pulumi';
import { ingressPorts, isIcmpProtocol, type GameServerConfig } from '@hyveon/shared';
import { gamesWithFileSeeds, gamesWithHealthChecks } from './iam.js';

/** Every resource {@link defineSecurityGroups} declares, keyed by role. */
export interface SecurityGroupResources {
  /** Security group shared by every game server task: open egress, no ingress. */
  gameServers: aws.ec2.SecurityGroup;
  /** Game name → that game's own security group, which holds all of its ingress. One entry per configured game. */
  games: Record<string, aws.ec2.SecurityGroup>;
  /** FileBrowser file-manager task security group. */
  fileManager: aws.ec2.SecurityGroup;
  /**
   * EFS security group — allows NFS (port 2049) from {@link gameServers} and
   * {@link fileManager}, plus a conditional third ingress source,
   * {@link efsSeeder}, when at least one configured game declares
   * `file_seeds`. See this file's doc for why that rule is a second in-line
   * `ingress` array entry, not a separate resource.
   */
  efs: aws.ec2.SecurityGroup;
  /**
   * Shared security group for every EFS-seeder Lambda. `undefined` when no
   * configured game declares `file_seeds`. `lambdas.ts`'s EFS-seeder
   * functions take its `.id` as a plain input rather than constructing their
   * own security group.
   */
  efsSeeder: aws.ec2.SecurityGroup | undefined;
  /**
   * Standalone egress rule scoping {@link efsSeeder}'s outbound NFS traffic
   * to {@link efs} only (port 2049/tcp) — see this file's doc. `undefined`
   * exactly when {@link efsSeeder} is `undefined` (no game declares `file_seeds`).
   */
  efsSeederEgressRule: aws.ec2.SecurityGroupRule | undefined;
  /**
   * Shared security group for the health-check Lambda, conditional on at
   * least one configured game declaring a `healthCheck` (see `iam.ts`'s
   * `gamesWithHealthChecks`). `undefined` when no game opts in, mirroring
   * {@link efsSeeder}'s gate. Carries no inline egress — see this file's
   * doc. Its outbound reach is granted exclusively via
   * {@link healthCheckEgressRules}, one standalone rule per distinct
   * declared health-check port.
   */
  healthCheck: aws.ec2.SecurityGroup | undefined;
  /**
   * Standalone egress rules scoping {@link healthCheck}'s outbound traffic to
   * {@link gameServers}, one per distinct port declared across every opted-in
   * game's `healthCheck.port` — never a blanket rule. Empty when
   * {@link healthCheck} is `undefined`.
   */
  healthCheckEgressRules: aws.ec2.SecurityGroupRule[];
}

/** Arguments {@link defineSecurityGroups} needs to declare the security groups. */
export interface DefineSecurityGroupsArgs {
  /** Project name — every resource name/tag below is `${projectName}-...`. */
  projectName: string;
  /** The configured game-server map (`DeploymentConfig.gameServers`) the per-game groups are derived from by iteration. */
  gameServers: Record<string, GameServerConfig>;
  /** The VPC ID every security group is created in. */
  vpcId: pulumi.Input<string>;
  /** The regional AWS provider every resource is declared against (region + default tags). */
  provider: aws.Provider;
}

/** A container port/protocol pair, ready to become one ingress rule. */
export interface GamePort {
  /** Container port number, or the ICMP type when `protocol` is `"icmp"`. */
  port: number;
  /** Transport protocol (`"tcp"` or `"udp"`), or `"icmp"`. */
  protocol: string;
}

/**
 * The ports of one game that are open to the internet: `visibility` `'public'` or omitted, never `webPort`.
 *
 * @remarks
 * This is an allowlist, not `!== 'internal'`: `deployment-config.json` is read without re-validation, so an
 * unrecognized `visibility` must land in neither this result nor {@link internalGamePorts}'s and get no ingress.
 *
 * @param config - The game to read ports from.
 * @returns The distinct public port/protocol pairs, in declaration order.
 */
export function publicGamePorts(config: GameServerConfig): GamePort[] {
  return gamePortsByVisibility(config, (visibility) => visibility === undefined || visibility === 'public');
}

/**
 * The ports of one game that are reachable from inside the VPC only: `visibility` exactly `'internal'`.
 *
 * @param config - The game to read ports from.
 * @returns The distinct internal port/protocol pairs, in declaration order.
 */
export function internalGamePorts(config: GameServerConfig): GamePort[] {
  return gamePortsByVisibility(config, (visibility) => visibility === 'internal');
}

/** Shared walk behind {@link publicGamePorts}/{@link internalGamePorts}; collapses a pair an unvalidated config repeats, since EC2 rejects duplicate rules. */
function gamePortsByVisibility(
  config: GameServerConfig,
  include: (visibility: 'public' | 'internal' | undefined) => boolean,
): GamePort[] {
  const distinct = new Map<string, GamePort>();
  for (const { container, protocol, visibility } of ingressPorts(config)) {
    if (include(visibility)) {
      distinct.set(`${container}-${protocol}`, { port: container, protocol });
    }
  }
  return [...distinct.values()];
}

/**
 * Builds one inline `ingress` entry for a {@link GamePort}, shared by both the
 * public (`0.0.0.0/0`) and internal (VPC CIDR) rules in
 * {@link gameIngress}. An `icmp` entry has no meaningful "host port"
 * — `port.port` is the ICMP type, not a transport port — so it maps to
 * `toPort: -1` (ICMP wildcard code) instead of repeating `fromPort`, per the
 * spec's "ICMP port declarations" requirement.
 *
 * @param port - The port/protocol pair to build a rule for.
 * @param cidrBlocks - The source CIDR block(s) — `['0.0.0.0/0']` for a public
 *   entry, the VPC's CIDR for an internal one.
 * @param suffix - Appended to the description (`' (internal)'` for internal
 *   entries, `''` for public ones), matching the existing description text exactly.
 * @returns The ingress rule.
 */
function ingressRule(
  port: GamePort,
  cidrBlocks: pulumi.Input<string>[],
  suffix = '',
): pulumi.Input<aws.types.input.ec2.SecurityGroupIngress> {
  return isIcmpProtocol(port.protocol)
    ? { description: `ICMP type ${port.port}${suffix}`, fromPort: port.port, toPort: -1, protocol: 'icmp', cidrBlocks }
    : { description: `Game port ${port.port}/${port.protocol}${suffix}`, fromPort: port.port, toPort: port.port, protocol: port.protocol, cidrBlocks };
}

/**
 * Builds the complete ingress list of one game's own security group: its public ports, its internal ports, 443/80
 * for the in-task Caddy sidecar when it is HTTPS, and its health-check port from the health-check Lambda's group.
 *
 * @param config - The game to build rules for.
 * @param vpcCidrBlocks - Source for internal ports; empty only when no configured game declares one.
 * @param healthCheckSg - The health-check Lambda's group; `undefined` only when no configured game has a `healthCheck`.
 * @returns The ingress rules, empty when the game opens nothing.
 */
function gameIngress(
  config: GameServerConfig,
  vpcCidrBlocks: pulumi.Input<string>[],
  healthCheckSg: aws.ec2.SecurityGroup | undefined,
): pulumi.Input<aws.types.input.ec2.SecurityGroupIngress>[] {
  const ingress = [
    ...publicGamePorts(config).map((port) => ingressRule(port, ['0.0.0.0/0'])),
    ...internalGamePorts(config).map((port) => ingressRule(port, vpcCidrBlocks, ' (internal)')),
  ];
  if (config.https === true) {
    for (const port of [443, 80]) {
      ingress.push({
        description: `Caddy sidecar (HTTPS/ACME) port ${port}/tcp`,
        fromPort: port,
        toPort: port,
        protocol: 'tcp',
        cidrBlocks: ['0.0.0.0/0'],
      });
    }
  }
  if (healthCheckSg && config.healthCheck) {
    const { port } = config.healthCheck;
    ingress.push({
      description: `Health-check Lambda — port ${port}/tcp`,
      fromPort: port,
      toPort: port,
      protocol: 'tcp',
      securityGroups: [healthCheckSg.id],
    });
  }
  return ingress;
}

// @spec IAC-PROGRAM-SG-001, IAC-PROGRAM-SG-002, IAC-PROGRAM-SG-003, IAC-PROGRAM-SG-004, IAC-PROGRAM-SG-005
// @spec IAC-PROGRAM-SG-006, IAC-PROGRAM-SG-007, IAC-PROGRAM-SG-008, IAC-PROGRAM-SG-009, IAC-PROGRAM-SG-010
// @spec IAC-PROGRAM-SG-011, IAC-PROGRAM-SG-012, IAC-PROGRAM-SG-013, IAC-PROGRAM-SG-021, IAC-PROGRAM-SG-022
// @spec IAC-PROGRAM-SG-023, IAC-PROGRAM-SG-024, IAC-PROGRAM-SG-025
// @spec RT-HEALTH-PROV-001, RT-HEALTH-PROV-002, RT-HEALTH-NET-001, RT-HEALTH-NET-006
// @spec GAME-PORT-001, GAME-PORT-003, GAME-PORT-004, GAME-PORT-011, GAME-PORT-012
/**
 * Declares every security group listed in this file's doc. Must be called from inside the Pulumi inline-program closure (see
 * `program.ts`'s {@link createInfraProgram}/`defineAll`), never at module
 * scope.
 *
 * The legacy tool's `lifecycle { create_before_destroy = true }` on `game_servers`
 * and `file_manager` (NOT present on `efs` — the HCL omits it there) is not
 * replicated as an explicit Pulumi option: Pulumi's own default replacement
 * behaviour already creates a group's replacement before deleting the old
 * one (`pulumi.CustomResourceOptions.deleteBeforeReplace` defaults to
 * `false`), so the default already matches the HCL's intent for all three
 * groups regardless.
 *
 * @param args - Naming, config, and provider inputs — see
 *   {@link DefineSecurityGroupsArgs}.
 * @returns The declared resources — see {@link SecurityGroupResources}.
 */
export function defineSecurityGroups(args: DefineSecurityGroupsArgs): SecurityGroupResources {
  const { projectName, gameServers, vpcId, provider } = args;
  const opts: pulumi.CustomResourceOptions = { provider };

  // Looked up only when some game needs it, so other deployments skip an AWS round trip on every preview/apply.
  const needsVpcCidr = Object.values(gameServers).some((config) => internalGamePorts(config).length > 0);
  const vpcCidrBlocks = needsVpcCidr ? [aws.ec2.getVpcOutput({ id: vpcId }, opts).cidrBlock] : [];

  // Declared first so its id is in scope for the per-game ingress below.
  const healthCheckGames = gamesWithHealthChecks(gameServers);
  const healthCheckPorts = [...new Set(Object.values(healthCheckGames).map((config) => config.healthCheck!.port))];

  const healthCheckSg =
    healthCheckPorts.length > 0
      ? new aws.ec2.SecurityGroup(
          `${projectName}-health-check-sg`,
          {
            namePrefix: `${projectName}-health-check-sg-`,
            description: 'Health-check Lambda — outbound to game-server tasks on declared health-check ports only',
            vpcId,
            // No inline egress — see this file's doc.
            tags: { Name: `${projectName}-health-check-sg` },
          },
          opts,
        )
      : undefined;

  const openEgress = {
    fromPort: 0,
    toPort: 0,
    protocol: '-1',
    cidrBlocks: ['0.0.0.0/0'],
  };

  const gameServersSg = new aws.ec2.SecurityGroup(
    `${projectName}-sg`,
    {
      namePrefix: `${projectName}-sg-`,
      // The name and this text are immutable in EC2: changing either replaces a group that running tasks use.
      description: 'Game server tasks - allows all configured game ports inbound',
      vpcId,
      // Explicit empty array (not omitted) so an apply also revokes the game-port rules this group once carried.
      ingress: [],
      egress: [openEgress],
      tags: { Name: `${projectName}-sg` },
    },
    opts,
  );

  // Null prototype, so a legacy game named `__proto__` still becomes an entry.
  const games = Object.create(null) as Record<string, aws.ec2.SecurityGroup>;
  for (const [game, config] of Object.entries(gameServers)) {
    // The `game-` segment keeps a game named e.g. "efs" clear of the stack-wide groups.
    const name = `${projectName}-game-${game}-sg`;
    games[game] = new aws.ec2.SecurityGroup(
      name,
      {
        namePrefix: `${name}-`,
        description: `Inbound rules for game server ${game}`,
        vpcId,
        ingress: gameIngress(config, vpcCidrBlocks, healthCheckSg),
        tags: { Name: name },
      },
      opts,
    );
  }

  // @spec HELPER-REACH-001
  const fileManagerSg = new aws.ec2.SecurityGroup(
    `${projectName}-filemgr-sg`,
    {
      namePrefix: `${projectName}-filemgr-sg-`,
      description: 'FileBrowser tasks - rules added at runtime by the desktop app for the operator IP only',
      vpcId,
      // Explicit empty array (not omitted) so an apply also revokes the legacy 0.0.0.0/0:8080 rule on existing groups.
      ingress: [],
      egress: [openEgress],
      tags: { Name: `${projectName}-filemgr-sg` },
    },
    opts,
  );

  // ── EFS-seeder security group — declared BEFORE `efs`
  // below so its id is in scope for `efs`'s own conditional ingress entry.
  // Same "create_before_destroy" non-replication rationale as the other two
  // groups above (Pulumi's default replacement behaviour already matches
  // the HCL's `lifecycle` block's intent).
  const seederGames = gamesWithFileSeeds(gameServers);
  const hasSeeders = Object.keys(seederGames).length > 0;

  const efsSeederSg = hasSeeders
    ? new aws.ec2.SecurityGroup(
        `${projectName}-efs-seeder-sg`,
        {
          // `-v2-`: keep this suffix — see this file's doc.
          namePrefix: `${projectName}-efs-seeder-sg-v2-`,
          description: 'EFS seeder Lambdas — outbound NFS to EFS only',
          vpcId,
          // No inline egress — see this file's doc.
          tags: { Name: `${projectName}-efs-seeder-sg` },
        },
        opts,
      )
    : undefined;

  // `efs`'s NFS-from-game-servers ingress entry, plus a conditional second
  // entry sourced from `efsSeederSg` — both IN-LINE in this one array. See
  // this file's doc for why a standalone `SecurityGroupRule` for the second
  // entry is NOT used.
  const efsIngress: pulumi.Input<aws.types.input.ec2.SecurityGroupIngress>[] = [
    {
      description: 'NFS from game servers',
      fromPort: 2049,
      toPort: 2049,
      protocol: 'tcp',
      securityGroups: [gameServersSg.id, fileManagerSg.id],
    },
  ];
  if (efsSeederSg) {
    efsIngress.push({
      description: 'NFS from EFS seeder Lambdas',
      fromPort: 2049,
      toPort: 2049,
      protocol: 'tcp',
      securityGroups: [efsSeederSg.id],
    });
  }

  const efsSg = new aws.ec2.SecurityGroup(
    `${projectName}-efs-sg`,
    {
      namePrefix: `${projectName}-efs-sg-`,
      description: 'Allow NFS from game server tasks',
      vpcId,
      ingress: efsIngress,
      egress: [openEgress],
      tags: { Name: `${projectName}-efs-sg` },
    },
    opts,
  );

  // No inline egress — see this file's doc; declared here since it needs `efsSg.id`.
  const efsSeederEgressRule = efsSeederSg
    ? new aws.ec2.SecurityGroupRule(
        `${projectName}-efs-seeder-egress`,
        {
          type: 'egress',
          fromPort: 2049,
          toPort: 2049,
          protocol: 'tcp',
          securityGroupId: efsSeederSg.id,
          sourceSecurityGroupId: efsSg.id,
        },
        opts,
      )
    : undefined;

  // Standalone egress rules for `healthCheckSg` — declared here, after
  // `gameServersSg` exists, since each needs its `.id` as
  // `sourceSecurityGroupId`. One rule per distinct declared health-check
  // port (never a blanket rule), safe as standalone rules for the same
  // "no inline rules to conflict with" reason as `efsSeederEgressRule`.
  const healthCheckEgressRules = healthCheckSg
    ? healthCheckPorts.map(
        (port) =>
          new aws.ec2.SecurityGroupRule(
            `${projectName}-health-check-egress-${port}`,
            {
              type: 'egress',
              fromPort: port,
              toPort: port,
              protocol: 'tcp',
              securityGroupId: healthCheckSg.id,
              sourceSecurityGroupId: gameServersSg.id,
            },
            opts,
          ),
      )
    : [];

  return {
    gameServers: gameServersSg,
    games,
    fileManager: fileManagerSg,
    efs: efsSg,
    efsSeeder: efsSeederSg,
    efsSeederEgressRule,
    healthCheck: healthCheckSg,
    healthCheckEgressRules,
  };
}
