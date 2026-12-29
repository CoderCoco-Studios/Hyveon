---
parent: iac
prefix: IAC-PROGRAM
---

# IaC Infrastructure Program

## Context and Design Philosophy

The infrastructure program is the single description of every AWS resource Hyveon owns. It is an inline Pulumi Automation API program in `@hyveon/infra`: `createInfraProgram(config, options)` returns a `PulumiFn` closure whose whole body is `defineAll` followed by `buildStackOutputs` (`app/packages/infra/src/program.ts:556-561`). The closure turns one `DeploymentConfig` into a resource graph and returns the `StackOutputs` the desktop app reads back to find what it built.

It exists so that a game is one map entry. Every per-game resource (task definition, log groups, EFS access points, Caddy certificate storage, efs-seeder function, security-group rules) is produced by iterating `config.gameServers`, the `DeploymentConfig.gameServers` single source of truth named in CLAUDE.md. Nothing in this leaf is per-game hand-written.

What it owns:

- The resource graph and its dependency order (`program.ts:155-357`).
- The `StackOutputs` contract (`app/packages/shared/src/stackOutputs.ts:39-168`) and its compile-time completeness check (`program.ts:390`).
- The environment wire format each Lambda receives, and the Lambda-side parsers for it (`app/packages/shared/src/env.ts:16-64`, `app/packages/shared/src/envJson.ts:22`).
- The shared Lambda bundler that produces the `dist/handler.cjs` artefacts this program zips (`app/packages/lambda/buildLambda.mjs:12-27`, `lambdas.ts:232-245`).

What it deliberately does not own:

- Running the program. `iac/engine` provisions the Pulumi engine, backend and passphrase and calls `createInfraProgram` from `PulumiService`; `iac/run` owns the preview/approve/apply lifecycle and the run record.
- The `DeploymentConfig` type, its persistence as `deployment-config.json` and its read-time normalisers (`deployment-config` leaf). This program trusts what it is given; `ecs.ts:140-145` throws if an `https: true` game arrives without `webPort`, because only the normalising read path fills it.
- What a game is (`game-server` leaf), including the env-token catalogue and `ingressPorts` it calls.
- Lambda handler behaviour. `discord-bot`, `game-runtime/task-and-dns`, `game-runtime/watchdog`, `game-runtime/health-check` and `helper-task` own their handlers; this leaf owns only their roles, env, triggers and network placement.
- The runs table. `BootstrapService.ensureRunsTable` creates it over the SDK before the first apply; `dynamodb.ts:6-28` documents the schema for parity only, and the `runsTableName` output is computed from config, not read off a resource (`program.ts:516`).
- Per-game DNS records, which the update-dns Lambda writes.

CLAUDE.md invariants that live here:

| Invariant | Where the program enforces it |
|---|---|
| No persistent ECS Service | `ecs.ts` declares `aws.ecs.TaskDefinition` only (`ecs.ts:21-25`, `ecs.ts:333-346`) |
| DNS records are Lambda-managed | `route53.ts` declares zero `aws.route53.Record` resources, only `getZoneOutput` (`route53.ts:8-21`, `route53.ts:65`); the Discord custom domain's three static records are the documented exception (`discordDomain.ts:14-20`) |
| TLS terminates in-task via Caddy | Caddy sidecar per HTTPS game (`ecs.ts:301-321`); no ALB or target group anywhere. The Discord ACM certificate (`discordDomain.ts:117-150`) sits outside the invariant's literal wording; see Deferred |
| Lambda env vars use `AWS_REGION_` | Every function's env map (`lambdas.ts:443,474,568,594,663,765`) |
| `Project=hyveon` tag on everything | Provider `defaultTags`, fixed and independent of `projectName` (`program.ts:40`, `program.ts:170-182`) |
| Secrets never reach the stack | Placeholder secret versions with `ignoreChanges: ['secretString']` (`secrets.ts:8-21`, `secrets.ts:89-91`) |

## Composition and Dependency Order

`defineAll` is the composition root. It validates `hostedZoneName` is non-empty after trimming (`program.ts:163-168`), constructs two providers, then calls each resource-area definer and threads earlier outputs into later ones. It is synchronous and returns live resource handles so tests can await them (`program.ts:121-131`). Every definer receives the provider explicitly rather than relying on Pulumi's default provider (`program.ts:138-145`).

| Step | Definer | Consumes | Source |
|---|---|---|---|
| 1 | regional `aws` provider, `aws-us-east-1` provider | `config.awsRegion` | `program.ts:170-182` |
| 2 | `defineNetwork` | `vpcCidr` | `program.ts:184-188` |
| 3 | `defineSecurityGroups` | VPC id, `gameServers` | `program.ts:190-195` |
| 4 | `defineIamRoles` | `gameServers` (static trust policies only) | `program.ts:201-205` |
| 5 | `defineEfs` | subnets, EFS SG | `program.ts:207-213` |
| 6 | `defineEcs` | EFS access points, execution role ARN | `program.ts:215-223` |
| 7 | `defineDynamoDb`, `defineSecrets` | config only | `program.ts:237-246` |
| 8 | `defineRoute53` | trimmed zone name | `program.ts:249-252` |
| 9 | `defineDiscordTableItems` | Discord table | `program.ts:258-266` |
| 10 | `defineLambdas` | roles, subnets, SGs, cluster, EFS, tables, secret ARN, zone id, `lambdaBundlesDir` | `program.ts:272-294` |
| 11 | `defineDiscordDomain` | interactions Function URL, zone id, both providers | `program.ts:300-307` |
| 12 | `defineIamPolicies` | roles plus function ARNs from step 10 | `program.ts:314-326` |
| 13 | `defineEfsSeederInvocations` | seeder functions, seeder policies | `program.ts:332-338` |

Two orderings are load-bearing. IAM is split into roles and policies because the followup Lambda needs its role ARN before it exists, while the interactions policy needs the followup function's ARN after it exists (`iam.ts:8-22`). The consequence is that policies attach strictly after functions, so the efs-seeder invocation carries an explicit `dependsOn` on its policy (`escapes.ts:17-21`, `escapes.ts:102`); without it the seeder could run before it may mount EFS. Within `defineLambdas`, the followup and health-check functions are declared before the functions whose env names them (`lambdas.ts:431-485`, `lambdas.ts:545-600`).

`lambdaBundlesDir` is a machine-local input kept out of `DeploymentConfig` because the config is portable across machines and a filesystem path is not (`program.ts:42-63`). It has no default anywhere in the package because a repo-relative default would resolve inside a checkout but not inside the electron-vite bundle (`lambdas.ts:16-30`). `PulumiService` resolves it.

## Resource Areas and the Per-Game Fan-Out

| Area | Always declared | Per game | Conditional | Source |
|---|---|---|---|---|
| Network | VPC, IGW, two public subnets (`/24` carved from `vpcCidr`, `mapPublicIpOnLaunch`), one route table to `0.0.0.0/0`, two associations; no NAT | none | Secrets Manager interface VPC endpoint in the first public subnet (subnet 0), private DNS enabled, when any game declares `healthCheck.auth` | `network.ts:46`, `network.ts:96-163`, `secretsEndpoint.ts` |
| Security groups | game-servers SG (open egress, no ingress), file-manager SG (no ingress), EFS SG (NFS 2049 from game-servers and file-manager) | one game SG holding that game's whole ingress: its ports, 443/80 if it is HTTPS, and its health-check port from the health-check SG | internal-visibility ports scoped to the VPC CIDR; efs-seeder SG when any game has `file_seeds`; health-check SG when any game has `healthCheck`; Secrets Manager endpoint SG when any game declares `healthCheck.auth` | `securityGroups.ts:244-457` |
| IAM | task-execution role with `AmazonECSTaskExecutionRolePolicy`; watchdog, followup, interactions, dns-updater roles and inline policies; FileBrowser scheduler role | efs-seeder role and policy per game with `file_seeds` | single shared health-check role and policy | `iam.ts:322-398`, `iam.ts:423-641` |
| EFS | one encrypted file system `${projectName}-saves`, one mount target per public subnet | one access point per `(game, volume)` at `/{game}/{volume}`, uid/gid 1000 | one `{game}-caddy-data` access point per HTTPS game | `efs.ts:89-164` |
| ECS | cluster with Container Insights enabled | `/ecs/{game}-server` log group, FileBrowser log group, `{game}-server` Fargate task definition | Caddy sidecar, ipv4 boot wrapper, hostname-shim init container | `ecs.ts:163-351` |
| Lambda | interactions (+ Function URL), followup, watchdog (+ rate rule), dns-updater (+ ECS task-state rule) | efs-seeder function per game with `file_seeds` | health-check function | `lambdas.ts:378-777` |
| DynamoDB | `${projectName}-discord` (TTL on `expiresAt`, PITR off), audit table (PITR on) | none | `BASE#discord` and `CONFIG#discord` seed rows | `dynamodb.ts:111-142`, `escapes.ts:115-175` |
| Secrets Manager | bot token, public key, FileBrowser credential; each with a placeholder version, `recoveryWindowInDays: 0` | none | none | `secrets.ts:107-161` |
| Route 53 | hosted-zone lookup only | none | none | `route53.ts:62-69` |
| Discord domain | ACM certificate (us-east-1) and validation record, CloudFront distribution in front of the Function URL, A and AAAA aliases | none | none | `discordDomain.ts:117-216` |

### The task definition

Each `{game}-server` task definition is `awsvpc` / `FARGATE` with `cpu` and `memory` from the game config and only an execution role; no task role is set (`ecs.ts:333-346`). The container list is built conditionally:

- The game container maps `webPort` (HTTPS games) plus every non-ICMP ingress port; ICMP is represented only in the security group because ECS port mappings reject it (`ecs.ts:265-278`).
- `${hyveon.network.public-address}` tokens are substituted with `{game}.{zone}` at build time (`ecs.ts:118-137`). `${hyveon.network.public-ipv4}` tokens are left in place and the container's entry point is replaced with a `/bin/sh` wrapper that discovers the public IPv4 at start, validates it as a dotted quad, re-exports the token-bearing variables and execs the original command (`ecs.ts:280-290`, `envTokenWrapper.ts:47-98`).
- HTTPS games get an `essential` Caddy container running `caddy reverse-proxy --from {game}.{zone} --to localhost:{webPort}`, publishing 443/80 and mounting the `{game}-caddy-data` access point at `/data` (`ecs.ts:301-321`). The image is pinned to an exact `X.Y.Z-alpine` tag through one constant, `CADDY_IMAGE` (`ecs.ts`).
- A `pinnedHostname` adds a non-essential busybox init container (`public.ecr.aws/docker/library/busybox:1.38.0`, `hostnameShim.ts:15`) on a task-ephemeral volume, makes the game container `dependsOn` it with `SUCCESS`, and merges a preload into `NODE_OPTIONS` (`ecs.ts:240-262`, `ecs.ts:295-297`, `ecs.ts:323-331`, `hostnameShim.ts:56-93`).

All containers log to the game's one log group with distinct stream prefixes (`ecs`, `caddy`, `hostname-shim`), which is why the log group is declared beside the task definition (`ecs.ts:11-19`).

### Shared keys

The access-point key is the join between EFS, ECS, Lambda and outputs, derived once by `accessPointKey` in `efs.ts` as `{game}/{volume}` (`/` cannot appear in a game or volume name, so keys never collide across games). The Caddy access point's logical name `${game}-caddy-data` (`efs.ts`) no longer shares the access-point key namespace, but the Caddy task volume name (`ecs.ts`) is `${game}-caddy-data`, the same shape as a game volume `caddy-data`'s task volume name; the validator reserves the `hostname-shim` volume name (`app/packages/shared/src/gameServerValidator.ts:71-72`) but not `caddy-data`. A first-volume-only convention is also built in: the efs-seeder mounts `volumes[0]` (`lambdas.ts:738-764`), its invocation passes `volumes[0].container_path` (`escapes.ts:249`), and the `efsAccessPoints` output keys each game to its first volume (`program.ts:475-495`). `embed-file-browser` (unmerged) targets the multi-volume case.

### Per-game security groups

A game task carries two security groups, and AWS allows the union of their rules:

| Group | Holds | Why it is separate |
|---|---|---|
| Game-servers SG, one for the stack (`securityGroupId` output) | Open egress and an explicit empty ingress list | Identifies "any game task" to the groups that need it: the EFS SG admits NFS from it and the health-check SG's egress rules target it, so neither grows with the number of games |
| Game SG, one per game (`gameSecurityGroupIds` output) | All ingress for that game, in-line, and no egress | Its rules reach only that game's task, so no game's ports can open another's |

Nothing references a game SG as a rule source or target, so removing a game deletes its group without first untangling another group's rules.

Three naming constraints apply:

- The game SG's logical name is `${projectName}-game-${game}-sg`. Without the `game-` segment, games named `efs`, `filemgr`, `efs-seeder`, `health-check` or `secrets-endpoint` would collide with the stack's own groups.
- The game-servers SG keeps its logical name, `namePrefix` and description text, although the description still says it allows game ports. AWS cannot change a group's name or description, so an edit replaces the group, and AWS refuses to delete the old one while a running task uses it.
- A game SG's description is fixed text plus the game name, never anything editable such as ports, for the same reason.

ECS sets a task's groups when it launches, so a group change reaches a running game only at its next start. Two applies would therefore hurt a running game, and the apply gate refuses both (`docs/intent/iac/run/run-design.md`, "Running games at apply"): the first apply that gives a stack per-game groups, which empties the game-servers SG that running tasks rely on for ingress, and an apply that removes a running game, whose SG cannot be deleted.

### Security-group rule style

Groups declare their rules either fully in-line or fully as standalone `SecurityGroupRule`s, never both, because mixing the two on one group makes the provider fight itself (`securityGroups.ts:19-38`). The per-game and EFS groups are in-line; the efs-seeder and health-check groups carry no in-line egress and get standalone rules scoped to the EFS SG (NFS) and the game-servers SG (per health-check port) respectively (`securityGroups.ts:405-446`). Health-check ingress on a game's SG is sourced from the health-check SG, not the internet, and covers only that game's declared port (`securityGroups.ts:304-313`). While any game declares `healthCheck.auth`, the health-check SG carries one more standalone rule, TCP 443 egress to the Secrets Manager endpoint SG, and the endpoint SG's only rule is standalone TCP 443 ingress from `vpcCidr`, so any VPC client that private DNS routes to the endpoint can reach it; the endpoint SG has no egress, since an interface endpoint initiates no connections. While no game declares `healthCheck.auth`, neither the endpoint SG nor the 443 rule exists, and the health-check policy carries no `secretsmanager:` statement rather than one with an empty resource list. The endpoint occupies index 0 of the declared public-subnet list, and its private DNS relies on the VPC's DNS support and hostnames settings (`IAC-PROGRAM-NET-001`).

## Lambda Wiring and Environment Contract

Every function uses `runtime: nodejs24.x` and handler `handler.handler` from one constant each (`lambdas.ts:58-62`), with code as a single-entry archive holding `handler.cjs` (`lambdas.ts:243-245`). The `nodejs24.x` choice and the single constant are recorded in Decisions & Alternatives (Lambda runtime). Map-valued env vars are JSON, and every game-iterating builder sorts keys so the baked value is deterministic (`lambdas.ts:255-352`).

| Function | Trigger | Network | Env keys | Source |
|---|---|---|---|---|
| followup | invoked by interactions (`iam.ts:511`) | none | `AWS_REGION_`, `TABLE_NAME`, `ECS_CLUSTER`, `SUBNET_IDS`, `SECURITY_GROUP_ID`, `GAME_SECURITY_GROUP_IDS`, `DOMAIN_NAME`, `GAME_NAMES`, `CONNECT_MESSAGES`, `GAME_PORTS` | `lambdas.ts:431-457` |
| interactions | Function URL, `authorizationType: NONE`, CORS `https://discord.com` POST; both `InvokeFunctionUrl` and `InvokeFunction` public grants | none | `AWS_REGION_`, `TABLE_NAME`, `DISCORD_PUBLIC_KEY_SECRET_ARN`, `FOLLOWUP_LAMBDA_NAME`, `GAME_NAMES`, `HOSTED_ZONE_NAME` | `lambdas.ts:462-532` |
| health-check | invoked by watchdog via an identity-policy grant, no resource permission | public subnets, health-check SG; reaches Secrets Manager only through the conditional interface endpoint | `AWS_REGION_` and `VPC_CIDR` only | `lambdas.ts:545-572`, `iam.ts:455-457` |
| watchdog | EventBridge `rate(N minutes)` from `watchdogIntervalMinutes` | none | `ECS_CLUSTER`, `GAME_NAMES`, `IDLE_CHECKS`, `MIN_BYTES_PER_SECOND`, `CHECK_WINDOW_MINUTES`, `AWS_REGION_`, `HEALTH_CHECKS`, `HEALTH_CHECK_FUNCTION_NAME` | `lambdas.ts:576-641` |
| dns-updater | EventBridge `ECS Task State Change` on this cluster, `lastStatus` `RUNNING` or `STOPPED` | none | `HOSTED_ZONE_ID`, `DOMAIN_NAME`, `GAME_NAMES`, `DNS_TTL`, `AWS_REGION_`, `TABLE_NAME`, `CONNECT_MESSAGES`, `GAME_PORTS` | `lambdas.ts:643-715` |
| efs-seeder (per game) | `aws.lambda.Invocation` during apply, re-run when `seedsHash` of `file_seeds` changes (a `container_path` change alone does not re-seed) | public subnets, efs-seeder SG, access point at `/mnt/efs` | `AWS_REGION_` | `lambdas.ts:729-775`, `escapes.ts:229-262` |

`GAME_PORTS` maps each game to its first public non-ICMP container port, or the `HTTPS_CONNECT_PORT` marker for HTTPS games, and omits games with no connectable port (`lambdas.ts:314-329`). `HEALTH_CHECKS` carries each game's full `healthCheck` declaration (`lambdas.ts:343-352`). `defineLambdas` validates up front that the conditional SG ids are present whenever their roles exist, before any resource is constructed, so a misuse never leaves half-registered mock resources (`lambdas.ts:415-427`).

The health-check function's network contract is set by `game-runtime/health-check` (`health-check-design.md`, Decisions: "VPC placement and AWS API reachability"); this leaf provisions it. The function sits in the public subnets, where a Lambda ENI gets no public IP and there is no NAT gateway, so its only paths are to game tasks on the declared health-check ports and, while any game declares `healthCheck.auth`, to the Secrets Manager interface endpoint on TCP 443. It makes no ECS call, because the watchdog passes the task's private IP in the invoke payload, so its policy carries no `ecs:*` action and its env carries no cluster name. The endpoint and its SG are gated on the same derived set of declared `auth.secretArn` values that adds the `secretsmanager:GetSecretValue` statement to the health-check policy (`iam.ts:602-610`), so the endpoint exists exactly when the policy can use it. The function does not `dependsOn` the endpoint: a check that runs before the endpoint is ready fails its secret fetch and is fail-active.

Log groups go through `lambdaLogGroup` with 7-day retention (`logGroups.ts:12`, `logGroups.ts:27-43`). Every function, always-on or conditional, declares its log group first and depends on it, so Lambda never auto-creates the group without retention.

## Stack Outputs and Create-Only State

`buildStackOutputs` returns `StackOutputValues`, the same field set as `StackOutputs`, with resource-derived fields left as `pulumi.Output` so the Automation API resolves them and keeps dependency edges (`program.ts:359-389`). `extends Record<keyof StackOutputs, unknown>` fails the build if a `StackOutputs` field has no entry here, in one direction only (`program.ts:382-390`).

| Output | Derived from | Note |
|---|---|---|
| `awsRegion`, `gameNames`, `appliedGameServers` | config echo | `gameNames` sorted (`program.ts:513`); `appliedGameServers` is not `pulumi.secret`, so consumers redact (`program.ts:11-15`) |
| `domainName` | `config.hostedZoneName` | untrimmed, unlike the zone lookup (`program.ts:163`, `program.ts:512`) |
| `ecsClusterName`, `ecsClusterArn`, `subnetIds`, `securityGroupId`, `fileManagerSecurityGroupId`, `efsFileSystemId` | resources | `program.ts:504-509` |
| `gameSecurityGroupIds` | game name to that game's SG id | every game in the applied config; absent from a stack last applied before the output existed, which readers must tell apart from an empty map |
| `efsAccessPoints` | first volume's access point per game | throws if a game has no volumes or an access point is missing (`program.ts:478-494`); value is `volumes[0]`'s id (`:493`) |
| `efsVolumeAccessPoints` | game name to volume name to access point id, every volume of every game | same loop and same throws (`program.ts:477-494,511`); consumed by the helper task's mount layout |
| `discordTableName`, `auditTableName` | resolved table names | `program.ts:514-515` |
| `runsTableName` | `resolveRunsTableName(projectName, runsTableName)` | not a resource (`program.ts:516`) |
| secret ARNs, `fileBrowserSchedulerRoleArn` | resources | `program.ts:517-520` |
| `interactionsInvokeUrl`, `discordInteractionsUrl` | `https://discord.{zone}/` from the alias record name | identical by design, never the raw Function URL (`program.ts:441-455`, `program.ts:500`) |

Three resource kinds are written once and then excluded from reconciliation so the app's own SDK writes survive a re-deploy: the three secret versions (`ignoreChanges: ['secretString']`, `secrets.ts:89-91`), and the `CONFIG#discord` seed row (`ignoreChanges: ['item']`, `escapes.ts:92-94`, `escapes.ts:170`). The `BASE#discord` row is the opposite: recomputed from `baseAllowedGuilds`, `baseAdminUserIds` and `baseAdminRoleIds` on every apply as an immutable floor (`escapes.ts:10-15`). It is declared only when any of the three lists is non-empty, and `CONFIG#discord` only when `discordApplicationId` is non-empty (`escapes.ts:119-150`). Slash-command registration has no Pulumi analogue because it would need the bot token as an input (`escapes.ts:23-27`).

## Decisions & Alternatives

| Decision | Chosen | Alternatives Considered | Rationale |
|---|---|---|---|
| IaC tool | Pulumi with `@pulumi/aws` in TypeScript | CDK for Terraform, AWS CDK, auto-downloaded OpenTofu with HCL | CDK for Terraform is archived upstream (HashiCorp archived `terraform-cdk` on 2025-12-10) and never removed the binary requirement, since it synthesised JSON and shelled out to `terraform`. AWS CDK would remove every binary but closes the multi-cloud door: Google Cloud Deployment Manager is being shut down and its replacement is managed Terraform, so choosing CDK commits the project to two IaC systems and two state models. Pulumi is the only option that is multi-cloud, imports natively into TypeScript and exposes a programmatic engine. Auto-downloaded OpenTofu keeps all the HCL for a fraction of the cost, but retains the HCL-handling layer and the lossy config round-trip; it is the fallback if the Electron-packaging risks of the inline program ever prove fatal |
| Program form | Inline `PulumiFn` closure | `workDir` project on disk | A `workDir` needs a writable `Pulumi.yaml` and `node_modules`, hostile to asar, and would be editable infra source in `userData`, the class of load-bearing local file the app refuses to have: the operator surface is the app, and a hand-edited file can silently diverge from what the app believes is deployed. Inline needs nothing on disk because provider SDKs resolve through the app's own module graph. The program's lifecycle must stay fully contained in the closure, since work outside it is unsafe |
| Secret material | Placeholder versions with `ignoreChanges`; app writes real values over the SDK | Accept Discord secrets as program inputs | Removes the one route by which a real token could reach state: the genuinely confidential values are the Discord bot token and the FileBrowser credential hash. The Discord public key is not confidential (the interactions handler only uses it for Ed25519 signature verification); it is stored in Secrets Manager as a delivery choice so the Lambdas read all Discord configuration from one place. The app writes all three to Secrets Manager over the SDK, so making the SDK the only path also removes a duplicate configuration input (`secrets.ts:8-21`) |
| HTTPS | Caddy sidecar, `essential`, certs on a dedicated EFS access point | ALB + ACM, nginx + certbot, Traefik, DNS-01 | Cost model and zero-config issuance; essential avoids an unreachable billing task; persistence avoids Let's Encrypt duplicate-cert limits (5 duplicate certificates per week, which a frequently restarted game would exhaust, since every task start is otherwise a fresh ACME order). HTTP-01 and TLS-ALPN-01 are used rather than DNS-01 because DNS-01 needs a custom `caddy-dns/route53` build (an image pipeline) plus Route 53 write access on the task role, a large surface for a propagation-timing problem Caddy's issuance retry already absorbs; DNS-01 stays the fallback if HTTP-01 proves flaky. The sidecar is configured by the one-line `caddy reverse-proxy --from <host> --to localhost:<port>` command on the official `caddy:2` image, not a Caddyfile on EFS, which would add a config-distribution problem the requirement does not need. `essential` is chosen because the game's raw port has no public ingress, so a dead proxy means an unreachable game; stopping the task flows into the normal STOPPED and DNS-delete cleanup instead of leaving a billing zombie. Keeping the ALB and recreating it around task lifecycle was rejected: provisioning takes minutes and fights the scale-to-zero event flow |
| Lambda runtime | `nodejs24.x` through one `LAMBDA_RUNTIME` constant | `nodejs22.x`; per-function literals | Longer support window, matches dev/CI Node; one constant prevents drift. Node 22 is supported until 30 April 2027 and Node 24 until 30 April 2028, so 22 would buy nine months before the same work recurs, and no provider upgrade is forced either way. The bundles mark `@aws-sdk/*` external, so the AWS SDK is whichever the runtime image bakes in; a runtime move therefore needs live invocation checks (a Discord command, a task start and stop for DNS, a watchdog cycle), not only a preview |
| IAM layout | Roles and policies split into two definers | One `defineIam` | No single call satisfies both directions of the followup/interactions ARN dependency (`iam.ts:8-22`) |
| Provider wiring | Explicit `provider` into every definer; fixed `Project: hyveon` default tags; separate us-east-1 provider only for ACM | Ambient default provider; tag from `projectName` | Region and tags traceable per resource; CloudFront requires us-east-1 certificates (`program.ts:34-40`, `program.ts:133-145`, `discordDomain.ts:22-29`) |
| Discord ingress URL | CloudFront + ACM + Route 53 aliases on `discord.{zone}` | Raw Function URL | Function URLs cannot be Route 53 alias targets (`discordDomain.ts:4-11`); why a stable custom domain is wanted at all is `[inferred]` to be a URL that survives function replacement |
| Runs table | Created by bootstrap over the SDK, name computed from config | Pulumi-managed table | The apply gate needs the table before the first apply has ever succeeded (`dynamodb.ts:6-19`) |
| Lambda bundle location | Required `lambdaBundlesDir` option, no default | `import.meta.url`-relative default | A relative default breaks only inside the packaged app, which unit tests do not exercise (`lambdas.ts:16-30`) |
| Network | Two fixed public subnets, public IPs, no NAT | Private subnets with NAT; configurable subnet count | `[inferred]` NAT carries a fixed hourly cost that contradicts scale-to-zero; the count is fixed because raising it replaces subnets and mount targets (`network.ts:38-46`). The only VPC endpoint is the conditional Secrets Manager endpoint for health-check credentials, whose rationale is owned by `health-check-design.md` (Decisions: "VPC placement and AWS API reachability") |
| Health checks and seeding footprint | Conditional resources gated on the IAM role existing; the health-check Secrets Manager endpoint gated on the declared `auth.secretArn` set the health-check policy is built from | Always-on functions; an endpoint declared with every health-check function | Zero footprint when unused, and branching on the role keeps function and policy from drifting from the role (`iam.ts:51-58`, `lambdas.ts:545-554`); the endpoint bills hourly, so it exists only while a declared credential needs it |
| Game ingress isolation | Each task carries the shared game-servers SG (egress and identity) plus its own game SG (ingress) | One SG for all games; only a per-game SG with no shared one; standalone rules on one SG | One group unions every game's ports, so one game's public port is public for all. Per-game groups alone would need every game listed in the EFS SG's ingress and the health-check SG's egress, which meets the default quota of 60 rules per group per direction as games are added, and would delete the existing shared group, which AWS refuses while a task uses it. Rule style does not change the union. Security groups are free, and a task may carry five |
| Endpoint definer | `defineSecretsEndpoint` in `secretsEndpoint.ts`, called by `defineAll` after `defineSecurityGroups`, owning the endpoint, its security group, the standalone ingress rule and the health-check group's 443 egress rule | Inside `defineNetwork`; inside `defineSecurityGroups` | It needs the subnet ids (`defineNetwork`) and the health-check security group id (`defineSecurityGroups`), so it cannot run inside the first and would bloat the second. The endpoint security group follows the all-standalone convention of the efs-seeder and health-check groups: no inline `ingress` or `egress`, one standalone ingress rule, no egress rule |
| Per-game seeder execution | Synchronous `aws.lambda.Invocation` keyed on a hash of `file_seeds` | Seeding from the app after apply | `[inferred]` keeps seeding inside the apply so a deploy leaves volumes populated; rerun semantics documented at `escapes.ts:17-21` |
| Secret-preservation test | The unit suite asserts `ignoreChanges: ['secretString']` is passed (`secrets.test.ts`); no write-redeploy-assert test | A test that writes real values, re-deploys and asserts survival | Rejected, not deferred: the secret value never enters Pulumi state and `ignoreChanges` semantics are Pulumi's own, so a live write-redeploy test would exercise the Pulumi provider rather than this program. `IAC-PROGRAM-SECRET-003` and `IAC-PROGRAM-SECRET-004` cover what this program contributes (the `ignoreChanges` option and keeping values out of state) |
| Access-point key | `{game}/{volume}` from `accessPointKey` in `efs.ts`, aliased from the legacy `{game}-{volume}` name where that name is unique | `{game}-{volume}` re-derived at each site | Game names may contain `-`, so a `-` join collides (game `a-b` volume `c` against game `a` volume `b-c`); `/` cannot appear in either name. One helper keeps EFS, ECS, the seeder and the outputs on the same key. The new logical name is a new Pulumi URN, so each access point carries `aliases: [{ name: '{game}-{volume}' }]` to keep the old resource: without it every game-volume access point is created anew and the old one deleted at the end of the update, which cuts the NFS mount of a running game task or file-manager helper mid-session (the data is safe, since the file system and `rootDirectory` are unchanged). Pulumi rejects two resources of one type sharing an alias, so a pair is skipped and replaced instead when its legacy name is shared with another pair (game `a-b` volume `c` against game `a` volume `b-c`) or equals a certificate access point's `{game}-caddy-data` name |
| Caddy image | `caddy:2.11.9-alpine`, one named constant (`ecs.ts`) | The floating `caddy:2-alpine` tag | An exact tag keeps task definitions reproducible, as for the busybox init container; the tag is the registry's latest `X.Y.Z-alpine` at the time it was pinned and is bumped deliberately |
| Hosted-zone normalisation | `normalizeHostedZoneName` (trim, then strip trailing dots) applied once in `defineAll` and `buildStackOutputs` | Each consumer trimming or stripping for itself | One value for the zone lookup, derived hostnames and the `domainName` output; a blank or dots-only name fails fast as empty, which also makes the per-game token-without-zone error in `defineEcs` defence in depth rather than the primary check. `IAC-PROGRAM-TOKEN-002` was stale (it described a per-game error at preview that the code never produced) and now states the behaviour the code has: the generic `hostedZoneName` error at preview and apply |
| Seeder trigger inputs | The `triggers` hash covers `file_seeds` alone, exactly as before; a `container_path` change does not re-seed (`IAC-PROGRAM-SEED-003`, deferred) | Hashing `file_seeds` with `container_path`, shipped with an operator warning | Any change to the trigger map changes `seedsHash` for every game that declares `file_seeds`, so the next apply re-runs every efs-seeder once, and the handler writes each seed with `flag: 'w'`, overwriting files the operator edited through the file manager (`gameServerConfig.ts` documents seeds as re-applying only when seed content changes). That one-time overwrite of operator data is not acceptable, and a warning does not undo it. A seeded marker or content hash stored on EFS so a re-run never overwrites an edited file, or an explicit per-seed overwrite flag, would un-defer it |
| Env wire format | JSON maps and CSV in Lambda env, parsed by `@hyveon/shared/env` | DynamoDB or SSM lookups at invoke | `[inferred]` no extra read on the start/stop critical path and nothing to keep in sync outside the stack |
| Container Insights | Enabled on the cluster (standard observability) | Disabled; enhanced observability | The watchdog's traffic measurement reads Container Insights `NetworkRxBytes` per task family (`watchdog-design.md`, "CloudWatch heuristic"); with the setting off it gets no data and never stops an idle game. Standard observability already publishes the family-level metric; enhanced adds per-task and per-container metrics the watchdog does not need. Cost accrues only while tasks run. |
| Pinned-hostname delivery | A non-essential busybox init container writes the shim into a task-ephemeral volume; the game container `dependsOn` it with `SUCCESS` and mounts the volume read-only | `file_seeds` onto EFS; an inline `--import=data:` ESM shim; a custom image | The volume is regenerated identically on every start and nothing persists or touches save data, all inside the existing per-game loop with ECS guaranteeing the ordering. `file_seeds` would put Hyveon code in operator save data, need a suitable volume, and leave removed seeds behind. The inline ESM shim needs no extra container but is unverified, quoting-sensitive, and needs `syncBuiltinESMExports()` for named builtin imports, so it stays a candidate follow-up spike. A custom image is out because Hyveon never builds images. If the init container fails (image-pull outage, registry throttling) the game container never starts, so nothing half-starts without the shim. The cause of a failure before the init container starts (image pull) is the stopped-task reason, since no process exists to write a log; the `hostname-shim` log stream carries the cause only of failures after it starts |
| Init-container image | `public.ecr.aws/docker/library/busybox:1.38.0`, one named constant (`hostnameShim.ts:15`) | `alpine`; the Caddy image; Docker Hub `busybox`; a floating tag | About 2 MB with `/bin/sh` and `base64` present, so nothing else is needed. The ECR Public mirror avoids Docker Hub anonymous pull-rate limits, and an exact tag keeps task definitions reproducible. `alpine` is larger for no gain, and the Caddy image exists only on HTTPS games. It adds no new egress, since tasks already pull public images over the same public-subnet path. The cost is about a second and 2 MB per start for opted-in games only, and the pin goes stale like any other, so the single constant is re-checked against the registry whenever it is touched |
| Shim ownership and generation | `hostnameShim.ts` in the infra package owns the shim source, its base64 encoding, the init-container builder and the `NODE_OPTIONS` merge; `@hyveon/shared` owns only the hostname pattern, its description and the mount-path constant | Shim bytes in `@hyveon/shared`; a heredoc in the container command; also rewriting `process.env.HOSTNAME` | Infra is the only consumer of the bytes, and putting them in shared would pull infra-only content into the renderer and Lambda bundles. Shared must carry the mount path because the validator reserves it, and the constants stay plain so the barrel gains no AWS imports. Base64 means no shell quoting is ever involved, whereas a heredoc carries quoting hazards. The shim embeds the hostname with `JSON.stringify` and replaces only `os.hostname()`, because rewriting `process.env.HOSTNAME` is unneeded and would mask the real host |
| `NODE_OPTIONS` conflict | After environment-token resolution, merge: prepend `--require=<shim>` to an existing `NODE_OPTIONS` value, otherwise append a new entry, so exactly one entry reaches the container | Reject the combination with a validation error; append the shim last | Node images commonly need `NODE_OPTIONS` (heap size and similar), so rejecting forces a choice between the license and the operator's flags. Merging after token resolution leaves token semantics unchanged, and an ipv4 token in the operator's value survives for the boot wrapper. Shim-first means an operator flag that errors cannot prevent the shim from loading, and it is easier to spot in the console. An operator who still carries a hand-set `--require` shim ends up with two, and the later one wins, which is harmless only while both hostnames match |
| Lambda bundle build coverage | `build:lambdas` in `app/package.json` lists every Lambda package by hand, and the program zips each package's prebuilt `dist/handler.cjs` | Discover Lambda packages by glob; have the program build bundles itself | Accepted risk: a new Lambda package missing from that list, or a skipped `build:lambdas`, surfaces only when the program reads the missing `handler.cjs` at preview or apply time, never at typecheck or in unit tests, because Pulumi's mocked resource registration never touches the filesystem. Every entry point that reaches an apply (`desktop:dev`, `desktop:run`, `desktop:package`) therefore runs the build first, and adding a Lambda package means adding it to that list in the same change |

## Open Questions & Future Decisions

### Resolved

1. ✅ Pulumi over CDK/CDKTF/OpenTofu, inline program, and secrets kept out of state (Decisions & Alternatives: IaC tool, Program form, Secret material).
2. ✅ Caddy sidecar with HTTP-01/TLS-ALPN-01, `essential`, certs persisted on EFS (Decisions & Alternatives: HTTPS).
3. ✅ `nodejs24.x` through one constant (Decisions & Alternatives: Lambda runtime).
4. ✅ Exact Caddy image pin, one hosted-zone normalisation, log-group `dependsOn` for every function, one collision-free access-point key, `src/testing/` excluded from the build, a package-anchored Lambda bundler without a sourcemap, and no write-redeploy secret test (Decisions & Alternatives: Caddy image, Hosted-zone normalisation, Seeder trigger inputs, Access-point key, Secret-preservation test).
5. ✅ Health-check Lambda reachability: no ECS access and no cluster name, since the watchdog passes the task's private IP; Secrets Manager through a conditional interface endpoint in subnet 0, with the function's `vpcConfig` left on both subnets (Decisions & Alternatives: Network, Health checks and seeding footprint, Endpoint definer; `health-check-design.md`, Decisions: "VPC placement and AWS API reachability").

### Deferred

1. Is first-volume-only seeding a hard limit or a gap? The stack outputs now carry every volume (`efsVolumeAccessPoints`, `program.ts:477-494,511`), but the seeder mount (`lambdas.ts:738-764`) and its invocation input (`escapes.ts:249`) still use `volumes[0]`, and `efsAccessPoints` keeps the first-volume shape (`program.ts:493`). Can `efsAccessPoints` be retired once no consumer reads it?
2. Should the runtime requirement's enumeration of functions list efs-seeder as conditional rather than always-provisioned (`lambdas.ts:729`, `iam.ts:222-226`) and locate the esbuild `target` in `buildLambda.mjs:20`?
3. Does the "no ACM certificate" invariant need an explicit Discord-domain carve-out in CLAUDE.md and the TLS requirements (IAC-PROGRAM-TLS-008, IAC-PROGRAM-TLS-009)? (`discordDomain.ts:117-150`)
4. Should `HOSTED_ZONE_NAME` be dropped from interactions (`lambdas.ts:479`), and CloudFront's allowed methods narrowed to match the POST-only Function URL CORS? (`discordDomain.ts:178`, `lambdas.ts:496`)
5. Should `caddy-data` become a reserved volume name for HTTPS games? A volume named `caddy-data` on an HTTPS game would share its task volume name with the Caddy sidecar's `${game}-caddy-data` volume `[inferred]`.
6. Stale doc comments: "five Lambda functions" and "five inline IAM policies" (`program.ts:106,109`), "one EFS-seeder function per configured game" (`lambdas.ts:3-5`), "the two Discord secrets" (`secrets.ts:95`), and pointers to an "HCL→Pulumi address table" that does not exist (`lambdas.ts:64`, `escapes.ts:35`, `iam.ts:29`). Sweep them along with the remaining HCL/legacy-tool references in `infra/src`.
7. Sweep disagreement: code comments here say five Lambdas while CLAUDE.md and the packages say six. Primary owner is `operator-app/infra-logs`; this leaf only needs its own comments fixed.
8. Should game-server task definitions carry a task role? None is set (`ecs.ts:333-346`), so containers have no AWS credentials of their own; whether any game or the Caddy sidecar ever needs one is unexplained.
9. Should the Discord table enable point-in-time recovery like the audit table? (`dynamodb.ts:123` versus `dynamodb.ts:142`) The rationale for the difference is not recorded.

## References

- Arrow doc: `docs/arrows/iac/program.md`
- EARS specs: `docs/intent/iac/program/program-specs.md`, prefix `IAC-PROGRAM`
- Work still in flight against this leaf is tracked in the arrow doc
- Project docs: `docs/docs/components/infra.md`, `docs/docs/components/lambdas.md`, `docs/docs/architecture.md`
- Neighbouring leaf designs: `docs/intent/iac/engine/engine-design.md`, `docs/intent/iac/run/run-design.md`, `docs/intent/deployment-config/deployment-config-design.md`, `docs/intent/game-server/game-server-design.md`, `docs/intent/helper-task/helper-task-design.md`, `docs/intent/discord-bot/discord-bot-design.md`, `docs/intent/game-runtime/health-check/health-check-design.md`
