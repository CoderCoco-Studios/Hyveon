# IaC Infrastructure Program Specs

EARS requirements for prefix `IAC-PROGRAM`, the leaf described in `docs/intent/iac/program/program-design.md`.

## Workspace and Packaging

- [x] **IAC-PROGRAM-WS-001**: The infrastructure definition shall live in the `@hyveon/infra` npm workspace as TypeScript, exported through `createInfraProgram` from `app/packages/infra/src/index.ts` (`index.ts`, `program.ts:565`).
- [x] **IAC-PROGRAM-WS-002**: When the desktop app is packaged, the infrastructure program shall be carried as a dependency of `@hyveon/desktop-main` inside the application bundle, so a preview needs no infrastructure source files outside the bundle (`desktop-main/package.json:26`, `PulumiService.ts:19`).
- [x] **IAC-PROGRAM-WS-003**: When `npm run app:lint` and `npm run app:test` run from the repo root, both shall include the `@hyveon/infra` workspace (`app/eslint.config.js` lints `app/`; `app/vitest.config.ts:61-62` collects `packages/**/*.test.ts`).
- [x] **IAC-PROGRAM-WS-004**: The infrastructure program shall be an inline Pulumi Automation API `PulumiFn` closure whose body is `defineAll` followed by `buildStackOutputs`, declaring every resource inside the closure and none at module scope (`program.ts:565-570`). (observed)
- [x] **IAC-PROGRAM-WS-005**: The infrastructure program shall take the Lambda bundle directory as a required machine-local `lambdaBundlesDir` option outside `DeploymentConfig`, with no default anywhere in `@hyveon/infra` (`program.ts:42-63`, `lambdas.ts:16-30`). (observed)
- [x] **IAC-PROGRAM-WS-006**: The `@hyveon/infra` build output shall exclude test-only helpers under `src/testing/` (`infra/tsconfig.json` excludes `src/testing` alongside `src/**/*.test.ts`; `buildOutput.test.ts` lists the compiled files).

## Composition and Providers

- [x] **IAC-PROGRAM-COMP-001**: If `DeploymentConfig.hostedZoneName` is empty after trimming whitespace, then the infrastructure program shall fail before declaring any resource with an error telling the operator to set the hosted zone name (`program.ts:163-168`). (observed)
- [x] **IAC-PROGRAM-COMP-002**: The infrastructure program shall declare every regional resource against one explicit `aws` provider for `config.awsRegion`, never Pulumi's ambient default provider (`program.ts:170-173`, `program.ts:184-339`). (observed)
- [x] **IAC-PROGRAM-COMP-003**: The infrastructure program shall declare a second `aws-us-east-1` provider and use it only for the Discord-domain ACM certificate and its validation resource (`program.ts:175-182`, `discordDomain.ts:117-150`). (observed)
- [x] **IAC-PROGRAM-COMP-004**: Both infrastructure-program providers shall apply the fixed default tag `Project=hyveon` to every resource, independent of `config.projectName` (`program.ts:40`, `program.ts:170-182`). (observed)
- [x] **IAC-PROGRAM-COMP-005**: The infrastructure program shall declare IAM roles before the Lambda functions and IAM inline policies after them, so the interactions policy can reference the followup function ARN (`program.ts:201-205`, `program.ts:315-327`, `iam.ts:8-22`). (observed)

## Per-Game Fan-Out

- [x] **IAC-PROGRAM-FANOUT-001**: The infrastructure program shall derive every per-game resource (task definition, `/ecs/{game}-server` log group, FileBrowser log group, per-volume EFS access point, Caddy certificate access point for HTTPS games, efs-seeder role, function and invocation for games with `file_seeds`, and security-group ingress) by iterating `DeploymentConfig.gameServers`, with no per-game hand-written resource (`ecs.ts:184-347`, `efs.ts:116-161`, `iam.ts:371-378`, `lambdas.ts:738-786`, `escapes.ts:236-262`, `securityGroups.ts:289-305`).
- [x] **IAC-PROGRAM-FANOUT-002**: When an entry is added to `DeploymentConfig.gameServers`, a preview of the infrastructure program shall report that game's full per-game resource set with no source edit (`ecs.ts:184-347`, `efs.ts:116-161`).
- [x] **IAC-PROGRAM-FANOUT-003**: When an entry is removed from `DeploymentConfig.gameServers`, a preview of the infrastructure program shall report deletion of exactly that game's per-game resources, because each is keyed by the game name (`ecs.ts:187`, `ecs.ts:336`, `efs.ts:119`).
- [x] **IAC-PROGRAM-FANOUT-004**: The infrastructure program and the desktop app shall consume the same `DeploymentConfig` and `GameServerConfig` types imported from `@hyveon/shared`, so a shape change fails type-checking in both (`program.ts:21`).

## Network

- [x] **IAC-PROGRAM-NET-001**: The infrastructure program shall declare one VPC on `config.vpcCidr` with DNS support and hostnames enabled, an internet gateway, and exactly two public subnets carved as `/8`-bit extensions of `vpcCidr` with `mapPublicIpOnLaunch` (`network.ts:46`, `network.ts:100-136`). (observed)
- [x] **IAC-PROGRAM-NET-002**: The infrastructure program shall route both public subnets to `0.0.0.0/0` through the internet gateway via one route table and shall declare no NAT gateway (`network.ts:140-160`). (observed)
- [x] **IAC-PROGRAM-NET-003**: While at least one game declares `healthCheck.auth.secretArn`, the infrastructure program shall declare one Secrets Manager interface VPC endpoint for the service `com.amazonaws.{region}.secretsmanager`.
- [x] **IAC-PROGRAM-NET-004**: While no game declares `healthCheck.auth.secretArn`, the infrastructure program shall declare no Secrets Manager interface VPC endpoint.
- [x] **IAC-PROGRAM-NET-005**: The Secrets Manager interface VPC endpoint shall occupy only the subnet at index 0 of the infrastructure program's declared public-subnet list.
- [x] **IAC-PROGRAM-NET-006**: The Secrets Manager interface VPC endpoint shall have private DNS enabled, relying on the VPC DNS support and DNS hostnames settings required by `IAC-PROGRAM-NET-001`.

## Security Groups

- [x] **IAC-PROGRAM-SG-001**: Each game's security group shall allow `0.0.0.0/0` ingress for each of that game's ports whose `visibility` is `public` or omitted, and shall carry no ingress for another game's ports.
- [x] **IAC-PROGRAM-SG-002**: Where a game port is declared `visibility: 'internal'`, that game's security group shall scope the port's ingress to the VPC CIDR block, and the infrastructure program shall look the CIDR up only while some game declares such a port.
- [x] **IAC-PROGRAM-SG-003**: If a game port carries an unrecognised `visibility` value, then that game's security group shall grant it no ingress at all.
- [x] **IAC-PROGRAM-SG-004**: When a game port declares protocol `icmp`, that game's security group shall represent it as an ICMP rule with `fromPort` set to the ICMP type and `toPort: -1`.
- [x] **IAC-PROGRAM-SG-005**: Where a game has `https: true`, that game's security group shall allow `0.0.0.0/0` ingress on 443/tcp and 80/tcp.
- [x] **IAC-PROGRAM-SG-006**: Where a game does not have `https: true` and declares neither 443/tcp nor 80/tcp, its security group shall contain no ingress on them, whether or not another game has `https: true`.
- [x] **IAC-PROGRAM-SG-007**: An HTTPS game's security group shall grant no public or VPC-wide ingress on that game's `webPort` over tcp, even when a tcp `ports` entry equals it.
- [x] **IAC-PROGRAM-SG-008**: When an HTTPS game declares additional `ports` entries, its security group shall ingress them like any other game's ports, honouring each entry's `visibility`.
- [x] **IAC-PROGRAM-SG-009**: The game-servers, file-manager and EFS security groups shall carry open egress, and the game-servers and file-manager groups shall each declare an explicit empty ingress list so an apply revokes any rule an earlier version left on them.
- [x] **IAC-PROGRAM-SG-010**: The EFS security group shall allow NFS 2049/tcp ingress from the game-servers and file-manager groups, and additionally from the efs-seeder group where one exists (`securityGroups.ts:346-375`). (observed)
- [x] **IAC-PROGRAM-SG-011**: Where at least one game declares `file_seeds`, the infrastructure program shall declare an efs-seeder security group with no in-line egress and a standalone egress rule allowing only NFS 2049/tcp to the EFS group (`securityGroups.ts:325-341`, `securityGroups.ts:379-391`). (observed)
- [x] **IAC-PROGRAM-SG-012**: Where at least one game declares a `healthCheck`, the infrastructure program shall declare a health-check security group with one standalone egress rule per distinct health-check port to the game-servers group, and each opted-in game's security group shall admit the health-check group on that game's health-check port only.
- [x] **IAC-PROGRAM-SG-013**: Each infrastructure-program security group shall declare its rules either all in-line or all as standalone `SecurityGroupRule` resources, never both (`securityGroups.ts:17-36`). (observed)
- [x] **IAC-PROGRAM-SG-014**: While at least one game declares `healthCheck.auth.secretArn`, the infrastructure program shall declare a Secrets Manager endpoint security group attached to the Secrets Manager interface VPC endpoint.
- [x] **IAC-PROGRAM-SG-015**: The Secrets Manager endpoint security group shall admit ingress only on TCP 443 from `config.vpcCidr`.
- [x] **IAC-PROGRAM-SG-016**: The Secrets Manager endpoint security group shall carry no egress rule.
- [x] **IAC-PROGRAM-SG-017**: While at least one game declares `healthCheck.auth.secretArn`, the health-check security group shall carry one standalone TCP 443 egress rule toward the Secrets Manager endpoint security group.
- [x] **IAC-PROGRAM-SG-018**: While no game declares `healthCheck.auth.secretArn`, the infrastructure program shall declare no Secrets Manager endpoint security group.
- [x] **IAC-PROGRAM-SG-019**: While no game declares `healthCheck.auth.secretArn`, the health-check security group shall carry no TCP 443 egress rule.
- [x] **IAC-PROGRAM-SG-020**: The Secrets Manager endpoint security group's TCP 443 ingress rule shall be a standalone `SecurityGroupRule` resource.
- [x] **IAC-PROGRAM-SG-021**: The infrastructure program shall declare exactly one security group per game in `DeploymentConfig.gameServers`, with the logical name `${projectName}-game-${game}-sg`, so no game name can collide with a stack-wide security group.
- [x] **IAC-PROGRAM-SG-022**: Where a game has no port, HTTPS or health-check ingress, its security group shall declare an explicit empty ingress list, so removing a game's last port revokes its rule.
- [x] **IAC-PROGRAM-SG-023**: The infrastructure program shall keep the game-servers security group's logical name, `namePrefix` and description equal to those of stacks deployed before per-game groups, so an apply updates the group in place instead of replacing it.
- [x] **IAC-PROGRAM-SG-024**: The infrastructure program shall declare no security-group rule on another group whose source or target is a game's own security group.
- [x] **IAC-PROGRAM-SG-025**: A game security group's description shall depend on nothing but the game name, so editing a game's configuration never replaces its group.

## IAM

- [x] **IAC-PROGRAM-IAM-001**: The infrastructure program shall declare one ECS task-execution role with `AmazonECSTaskExecutionRolePolicy` attached and shall set it as every game task definition's execution role (`iam.ts:327-343`, `ecs.ts:341`). (observed)
- [x] **IAC-PROGRAM-IAM-002**: Game-server task definitions shall carry no task role, so containers get no AWS credentials of their own and need none for ACME (`ecs.ts:333-346`).
- [x] **IAC-PROGRAM-IAM-003**: The infrastructure program shall declare one role and one inline policy each for the watchdog, followup, interactions and dns-updater Lambdas (`iam.ts:346-368`, `iam.ts:423-538`). (observed)
- [x] **IAC-PROGRAM-IAM-004**: The interactions Lambda policy shall grant only `dynamodb:GetItem` on the Discord table, `secretsmanager:GetSecretValue` on the public-key secret, and `lambda:InvokeFunction` on the followup function (`iam.ts:500-516`). (observed)
- [x] **IAC-PROGRAM-IAM-005**: The watchdog Lambda policy shall grant ECS task list, describe, stop, tag and tag-read actions so watchdog idle state lives in ECS task tags, and shall grant no DynamoDB or SSM access (`iam.ts:445-466`).
- [x] **IAC-PROGRAM-IAM-006**: Where the health-check Lambda exists, the watchdog Lambda policy shall grant `lambda:InvokeFunction` on that function only, as an identity-policy grant with no resource-based permission (`iam.ts:455-457`, `lambdas.ts:554-563`). (observed)
- [x] **IAC-PROGRAM-IAM-007**: Where a game declares `file_seeds`, the infrastructure program shall declare that game's efs-seeder role and an inline policy granting logs, VPC ENI and `elasticfilesystem:ClientMount`/`ClientWrite` on the shared file system (`iam.ts:371-378`, `iam.ts:548-570`). (observed)
- [x] **IAC-PROGRAM-IAM-008**: The infrastructure program shall declare a FileBrowser scheduler role trusted by `scheduler.amazonaws.com` whose policy grants only `ecs:StopTask` on tasks in the deployed cluster (`iam.ts:381-385`, `iam.ts:576-593`). (observed)
- [x] **IAC-PROGRAM-IAM-009**: Where at least one game declares a `healthCheck`, the infrastructure program shall declare one shared health-check role with one inline policy (`iam.ts:388-396`, `iam.ts:602-628`). (observed)
- [x] **IAC-PROGRAM-IAM-010**: No infrastructure-program IAM statement shall grant `elasticloadbalancing` actions (`iam.ts:423-641`).
- [x] **IAC-PROGRAM-IAM-011**: Where any game's health check declares `auth.secretArn`, the health-check policy shall grant `secretsmanager:GetSecretValue` on those ARNs only (`iam.ts:602-628`). (observed)
- [x] **IAC-PROGRAM-IAM-012**: The health-check policy shall grant no action in the `ecs:` namespace.
- [x] **IAC-PROGRAM-IAM-013**: While no game declares `healthCheck.auth.secretArn`, the health-check policy shall contain no statement granting a `secretsmanager:` action (`iam.ts:627-629`). (observed)

## EFS

- [x] **IAC-PROGRAM-EFS-001**: The infrastructure program shall declare one encrypted EFS file system named `${projectName}-saves` and one mount target per public subnet guarded by the EFS security group (`efs.ts:93-113`). (observed)
- [x] **IAC-PROGRAM-EFS-002**: The infrastructure program shall declare one EFS access point per `(game, volume)` pair, keyed by `accessPointKey` (`{game}/{volume.name}`, see `IAC-PROGRAM-EFS-004`), rooted at `/{game}/{volume.name}` with POSIX uid and gid 1000 and mode 0755 (`efs.ts`). (observed)
- [x] **IAC-PROGRAM-EFS-003**: For each game with `https: true`, the infrastructure program shall declare a dedicated certificate access point (logical name `${game}-caddy-data`, tag `${game}-certs`) rooted at the isolated directory `/{game}/caddy-data` (`efs.ts:141-161`).
- [x] **IAC-PROGRAM-EFS-004**: The access-point key for a `(game, volume)` pair shall be derived by one shared helper, `accessPointKey` in `efs.ts`, and shall be collision-free across games: the key is `{game}/{volume}`, and `/` cannot appear in a game or volume name, so game `a-b` volume `c` and game `a` volume `b-c` stay distinct (`ecs.ts`, `lambdas.ts` and `program.ts` import the helper). Each access point shall also carry a Pulumi alias to its legacy `${game}-${volume.name}` logical name, so the rename does not delete and recreate the access point a running task has mounted, except where that legacy name is shared by another pair or equals a certificate access point's `${game}-caddy-data` name (those pairs are replaced).

## ECS Task Definitions

- [x] **IAC-PROGRAM-ECS-001**: The infrastructure program shall declare one ECS cluster with the `containerInsights` setting `enabled`.
- [x] **IAC-PROGRAM-ECS-002**: The infrastructure program shall declare `aws.ecs.TaskDefinition` resources only and shall never declare an `aws.ecs.Service` (`ecs.ts:153-160`, `ecs.ts:333-346`).
- [x] **IAC-PROGRAM-ECS-003**: For each game, the infrastructure program shall declare a `{game}-server` task definition with `awsvpc` networking, `FARGATE` compatibility, and `cpu` and `memory` taken from the game config (`ecs.ts:333-346`). (observed)
- [x] **IAC-PROGRAM-ECS-004**: For each game, the infrastructure program shall declare a `/ecs/{game}-server` log group and a FileBrowser log group, each with 7-day retention (`ecs.ts:182-207`, `logGroups.ts:12`). (observed)
- [x] **IAC-PROGRAM-ECS-005**: Each game task definition shall mount every declared volume read-write at its `container_path` through its access point with transit encryption enabled (`ecs.ts:210-221`, `ecs.ts:252-256`). (observed)
- [x] **IAC-PROGRAM-ECS-006**: Each game container shall map every non-ICMP ingress port, plus `webPort` for an HTTPS game, and shall represent ICMP entries only in the security group (`ecs.ts:265-278`). (observed)
- [x] **IAC-PROGRAM-ECS-007**: Every container in a game task definition shall log to that game's `/ecs/{game}-server` log group with a distinct stream prefix (`ecs` for the game, `caddy` for the sidecar, `hostname-shim` for the init container) (`ecs.ts:292`, `ecs.ts:319`, `ecs.ts:328`). (observed)
- [x] **IAC-PROGRAM-ECS-008**: If a game has `https: true` but no `webPort` when the task definition is built, then the infrastructure program shall fail naming the game and directing reads through `DeploymentConfigService` (`ecs.ts:139-145`). (observed)

## In-Task TLS (Caddy Sidecar)

- [x] **IAC-PROGRAM-TLS-001**: For each game with `https: true`, the infrastructure program shall add an `essential` container named `caddy` mapping 443/tcp and 80/tcp and running `caddy reverse-proxy --from {game}.{zone} --to localhost:{webPort}`, where `{zone}` is the hosted zone name with trailing dots stripped (`ecs.ts:301-321`).
- [x] **IAC-PROGRAM-TLS-002**: The Caddy sidecar shall use the official `caddy` image pinned to an exact version (`CADDY_IMAGE` in `ecs.ts`, an exact `X.Y.Z-alpine` tag).
- [x] **IAC-PROGRAM-TLS-003**: For each game with `https: true`, the Caddy sidecar shall mount that game's certificate access point read-write at `/data`, and no other container shall mount it (`ecs.ts:223-235`, `ecs.ts:312-318`).
- [x] **IAC-PROGRAM-TLS-004**: For a game whose `https` is false or omitted, the task definition shall contain no Caddy sidecar, no 443/80 port mapping and no certificate volume (`ecs.ts:205`, `ecs.ts:223`, `ecs.ts:302`).
- [x] **IAC-PROGRAM-TLS-005**: When an operator sets `https: true` and a `webPort` on an existing game, the sidecar, certificate access point and 443/80 ingress shall all follow from that config edit alone (`ecs.ts:301-321`, `efs.ts:141-161`, `securityGroups.ts:193-203`).
- [x] **IAC-PROGRAM-TLS-006**: The Caddy sidecar shall obtain certificates for `{game}.{zone}` over ACME with the stock image, no ECR repository and no task role, relying on Caddy's built-in retry while the update-dns record propagates (`ecs.ts:305-311`, `ecs.ts:333-346`; retry behaviour is Caddy's own, `[inferred]`, not exercised by tests).
- [x] **IAC-PROGRAM-TLS-007**: When an HTTPS game task restarts while its certificate is valid, the Caddy sidecar shall reuse the certificate and ACME account key persisted on the certificate access point rather than placing a new order (`efs.ts:141-161`, `ecs.ts:312-318`; runtime reuse is `[inferred]` from Caddy's `/data` storage).
- [x] **IAC-PROGRAM-TLS-008**: The infrastructure program shall declare no load balancer, listener, target group or ALB security group, and `StackOutputs` shall expose no ALB DNS name or ACM certificate ARN (`infra/src` has no `aws.lb`/`aws.alb` resource; `shared/src/stackOutputs.ts:39-174`).
- [x] **IAC-PROGRAM-TLS-009**: The infrastructure program shall declare no ACM certificate for any game hostname; the only ACM certificate it declares is the `discord.{zone}` certificate in us-east-1 for the Discord CloudFront domain (`discordDomain.ts:117-150`).
- [x] **IAC-PROGRAM-TLS-010**: While an HTTPS game task is stopped, the infrastructure program shall leave no HTTPS-related resource billing hourly; only the certificate access point and its few KB of EFS storage remain (`efs.ts:141-161`, no ELB resources).

## Environment Tokens and Boot Wrapper

- [x] **IAC-PROGRAM-TOKEN-001**: When building a game's task definition, the infrastructure program shall replace each `${hyveon.network.public-address}` occurrence in that game's environment values with `{game}.{zone}`, leaving no token in the resolved variable (`ecs.ts:118-137`, `ecs.ts:245`).
- [x] **IAC-PROGRAM-TOKEN-002**: If the hosted zone name is empty after normalisation, then preview and apply shall fail before any resource is declared with an error naming `hostedZoneName` (this covers every game whose environment uses `${hyveon.network.public-address}`), and `defineEcs` shall itself refuse an empty zone for such a game with an error naming the game and the token (`program.ts` `defineAll`, `ecs.ts` `resolveGameEnvironment`).
- [x] **IAC-PROGRAM-TOKEN-003**: When any of a game's environment values contains `${hyveon.network.public-ipv4}`, the infrastructure program shall set that game container's `entryPoint` to a generated `/bin/sh -c` wrapper and leave the raw token in the container environment for the wrapper to substitute at boot (`ecs.ts:247-249`, `ecs.ts:281-289`).
- [x] **IAC-PROGRAM-TOKEN-004**: When a game declares a non-empty `command`, the infrastructure program shall pass it through as the game container's `command`, whether or not any token is used (`ecs.ts:290`).
- [x] **IAC-PROGRAM-TOKEN-005**: The generated ipv4 boot wrapper shall retry public-IPv4 discovery up to 30 times, accept only a dotted quad of four octets each at most 255, exit non-zero if discovery fails, then export the token-bearing variables shell-quoted and `exec` the configured command (`envTokenWrapper.ts:64-97`). (observed)
- [x] **IAC-PROGRAM-TOKEN-006**: If the ipv4 token is used with an empty `command`, or a token-bearing variable name is not a valid shell identifier, then building the boot wrapper shall fail (`envTokenWrapper.ts:51-62`). (observed)
- [x] **IAC-PROGRAM-TOKEN-007**: For a game whose environment contains no `${hyveon.*}` tokens and that declares no `command`, the infrastructure program shall produce a game container definition identical to the pre-token output (`ecs.ts:126-128`, `ecs.ts:280-290`).

## Pinned Hostname

- [x] **IAC-PROGRAM-HOST-001**: When a game declares `pinnedHostname`, the infrastructure program shall add to that game's task definition only a volume `{game}-hostname-shim` with no EFS configuration (`ecs.ts:238-243`, `hostnameShim.ts`).
- [x] **IAC-PROGRAM-HOST-002**: When a game declares `pinnedHostname`, the infrastructure program shall add a non-essential `hostname-shim` container on the pinned image `public.ecr.aws/docker/library/busybox:1.38.0` that mounts the shim volume read-write at `/hyveon/hostname-shim` and writes `hostname-shim.js`, a CommonJS module replacing `require('node:os').hostname` with a function returning the configured value (`hostnameShim.ts:15`, `hostnameShim.ts:42-70`, `ecs.ts:323-331`).
- [x] **IAC-PROGRAM-HOST-003**: When a game declares `pinnedHostname`, its game container shall `dependsOn` the `hostname-shim` container with condition `SUCCESS` and mount the shim volume read-only at `/hyveon/hostname-shim` (`ecs.ts:257-262`, `ecs.ts:295-297`).
- [x] **IAC-PROGRAM-HOST-004**: The pinned-hostname feature shall declare no resource outside the game's task definition and shall leave the Caddy sidecar definition unchanged (`ecs.ts:238-331`).
- [x] **IAC-PROGRAM-HOST-005**: For a game without `pinnedHostname`, the task definition shall contain no `hostname-shim` container, volume, mount or `NODE_OPTIONS` entry (`ecs.ts:239`, `ecs.ts:246`, `ecs.ts:257`, `ecs.ts:295`, `ecs.ts:323`).
- [x] **IAC-PROGRAM-HOST-006**: When a game declares `pinnedHostname` and no `NODE_OPTIONS`, the game container environment shall gain `NODE_OPTIONS=--require=/hyveon/hostname-shim/hostname-shim.js` (`hostnameShim.ts:84-86`).
- [x] **IAC-PROGRAM-HOST-007**: When a game declares `pinnedHostname` and its own `NODE_OPTIONS`, the single `NODE_OPTIONS` entry shall be the shim `--require` flag, a space, then the operator's value after token resolution (`hostnameShim.ts:87-92`, `ecs.ts:245-246`).
- [x] **IAC-PROGRAM-HOST-008**: When a game declares `pinnedHostname`, a `command` and an ipv4-token environment value, the game container shall keep the generated `/bin/sh -c` wrapper and still carry the merged `NODE_OPTIONS` entry (`ecs.ts:246-249`, `ecs.ts:281-289`).

## Lambda Wiring

- [x] **IAC-PROGRAM-LAMBDA-001**: The infrastructure program shall always declare the interactions, followup, watchdog and dns-updater Lambda functions, and shall declare the health-check function and per-game efs-seeder functions only conditionally (`lambdas.ts:439-724`, `lambdas.ts:554`, `lambdas.ts:738`). (observed)
- [x] **IAC-PROGRAM-LAMBDA-002**: Every infrastructure-program Lambda function shall use handler `handler.handler` and code from a single-entry archive holding that package's prebuilt `dist/handler.cjs` under `lambdaBundlesDir`, without invoking a container runtime (`lambdas.ts:62`, `lambdas.ts:234-247`).
- [x] **IAC-PROGRAM-LAMBDA-003**: Every infrastructure-program Lambda environment map that carries the region shall name it `AWS_REGION_`, never the runtime-reserved `AWS_REGION` (`lambdas.ts:451`, `lambdas.ts:483`, `lambdas.ts:577`, `lambdas.ts:603`, `lambdas.ts:672`, `lambdas.ts:774`). (observed)
- [x] **IAC-PROGRAM-LAMBDA-004**: The interactions Lambda shall be exposed by a Function URL with `authorizationType: NONE`, CORS origin `https://discord.com` and method POST, plus separate public `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction` grants (`lambdas.ts:498-541`). (observed)
- [x] **IAC-PROGRAM-LAMBDA-005**: The watchdog Lambda shall be triggered by an EventBridge `rate(N minute|minutes)` schedule where N is `watchdogIntervalMinutes`, with the singular unit when N is 1 (`lambdas.ts:618-636`). (observed)
- [x] **IAC-PROGRAM-LAMBDA-006**: The dns-updater Lambda shall be triggered by an EventBridge rule on `ECS Task State Change` events for this cluster with `lastStatus` `RUNNING` or `STOPPED`, the same path for HTTPS and non-HTTPS games (`lambdas.ts:686-712`).
- [x] **IAC-PROGRAM-LAMBDA-007**: The update-dns and watchdog Lambda wiring shall carry no `ALB_TARGET_GROUPS` or `HTTPS_GAMES` environment variable (`lambdas.ts:596-607`, `lambdas.ts:666-677`).
- [x] **IAC-PROGRAM-LAMBDA-008**: The followup Lambda environment shall carry `TABLE_NAME`, `ECS_CLUSTER`, comma-joined public `SUBNET_IDS`, the game-servers `SECURITY_GROUP_ID`, `GAME_SECURITY_GROUP_IDS` (JSON, game name to that game's security group id), `DOMAIN_NAME`, `GAME_NAMES`, `CONNECT_MESSAGES` and `GAME_PORTS` (`lambdas.ts:449-460`). (observed)
- [x] **IAC-PROGRAM-LAMBDA-009**: The watchdog Lambda environment shall carry `ECS_CLUSTER`, `GAME_NAMES`, `IDLE_CHECKS`, `MIN_BYTES_PER_SECOND`, `CHECK_WINDOW_MINUTES`, `HEALTH_CHECKS` and `HEALTH_CHECK_FUNCTION_NAME`, the last empty when no health-check function exists.
- [x] **IAC-PROGRAM-LAMBDA-010**: The dns-updater Lambda environment shall carry `HOSTED_ZONE_ID`, `DOMAIN_NAME`, `GAME_NAMES`, `DNS_TTL`, `TABLE_NAME`, `CONNECT_MESSAGES` and `GAME_PORTS` (`lambdas.ts:666-677`). (observed)
- [x] **IAC-PROGRAM-LAMBDA-011**: Where the health-check Lambda exists, its environment shall carry `AWS_REGION_` and `VPC_CIDR` (the deployment's `vpcCidr`) as its only variables.
- [x] **IAC-PROGRAM-LAMBDA-012**: Where at least one game declares `healthCheck.auth.secretArn`, the health-check Lambda's subnet and security-group placement shall give it a TCP 443 network path to the Secrets Manager interface VPC endpoint.
- [x] **IAC-PROGRAM-LAMBDA-013**: Where a game declares `file_seeds`, its efs-seeder Lambda shall run in the public subnets with the efs-seeder security group, mount the game's first volume access point at `/mnt/efs`, and depend on its log group and every EFS mount target (`lambdas.ts:738-784`). (observed)
- [x] **IAC-PROGRAM-LAMBDA-014**: Where at least one game declares `file_seeds` or `healthCheck`, `defineLambdas` shall reject a missing efs-seeder or health-check security-group id before constructing any resource (`lambdas.ts:423-435`). (observed)
- [x] **IAC-PROGRAM-LAMBDA-015**: Every infrastructure-program Lambda log group shall be `/aws/lambda/{projectName}-{suffix}` with 7-day retention (`logGroups.ts:12`, `logGroups.ts:27-43`). (observed)
- [x] **IAC-PROGRAM-LAMBDA-016**: Every infrastructure-program Lambda function shall depend on its own log group so Lambda never auto-creates the group without retention (`lambdas.ts` declares each log group before its function and passes it in `dependsOn`).
- [x] **IAC-PROGRAM-LAMBDA-017**: Where the health-check Lambda exists, its `vpcConfig` shall list both public subnets (`lambdas.ts:573-576`). (observed)

## Lambda Environment Wire Format

- [x] **IAC-PROGRAM-ENV-001**: The `GAME_NAMES` value baked into Lambda environments shall be the game names sorted and comma-joined (`lambdas.ts:257-259`). (observed)
- [x] **IAC-PROGRAM-ENV-002**: The `CONNECT_MESSAGES` and `HEALTH_CHECKS` values baked into Lambda environments shall be JSON objects in sorted-key order, omitting games with no `connect_message` or no `healthCheck` respectively (`lambdas.ts:277-286`, `lambdas.ts:350-359`). (observed)
- [x] **IAC-PROGRAM-ENV-003**: The `GAME_PORTS` value baked into Lambda environments shall map each HTTPS game to the `HTTPS_CONNECT_PORT` marker and each other game to its first public non-ICMP port, falling back to its first non-ICMP port, and shall omit games with no non-ICMP port (`lambdas.ts:321-336`). (observed)
- [x] **IAC-PROGRAM-ENV-004**: When a Lambda calls `requireEnv` for an unset or empty variable, it shall throw `Missing required env var <name>` (`shared/src/env.ts:17-20`). (observed)
- [x] **IAC-PROGRAM-ENV-005**: When a Lambda reads `GAME_NAMES` through `gameNamesFromEnv`, it shall split on commas, trim, and drop empty entries, returning an empty list when the variable is unset (`shared/src/env.ts:28`). (observed)
- [x] **IAC-PROGRAM-ENV-006**: If a JSON-valued Lambda environment variable is unset, malformed, or of the wrong object or array shape, then `parseJsonEnv` shall log a warning naming the variable and return the caller's fallback (`shared/src/envJson.ts:22`). (observed)
- [x] **IAC-PROGRAM-ENV-007**: `familyToGameMap` shall map each `{game}-server` task-definition family to its game name in a prototype-less object (`shared/src/env.ts:64`). (observed)

## Data Tables and Discord Seed Rows

- [x] **IAC-PROGRAM-DATA-001**: The infrastructure program shall declare a pay-per-request `${projectName}-discord` table keyed `pk`/`sk` with TTL on `expiresAt` and point-in-time recovery disabled (`dynamodb.ts:111-126`). (observed)
- [x] **IAC-PROGRAM-DATA-002**: The infrastructure program shall declare a pay-per-request audit table keyed `pk`/`sk`, named from `auditTableName` or a project-prefixed default, with point-in-time recovery enabled (`dynamodb.ts:128-145`). (observed)
- [x] **IAC-PROGRAM-DATA-003**: The infrastructure program shall not declare the runs table, which `BootstrapService.ensureRunsTable` creates before the first apply (`dynamodb.ts:6-28`, `program.ts:8-10`). (observed)
- [x] **IAC-PROGRAM-DATA-004**: Where any of `baseAllowedGuilds`, `baseAdminUserIds` or `baseAdminRoleIds` is non-empty, the infrastructure program shall declare a `BASE#discord` row recomputed from those lists on every apply (`escapes.ts:119-146`). (observed)
- [x] **IAC-PROGRAM-DATA-005**: Where `discordApplicationId` is non-empty, the infrastructure program shall declare a `CONFIG#discord` seed row written once and excluded from later reconciliation with `ignoreChanges: ['item']` (`escapes.ts:92-94`, `escapes.ts:148-170`). (observed)

## Secrets

- [x] **IAC-PROGRAM-SECRET-001**: The infrastructure program's configuration inputs shall accept no bot token, signing key or other credential (`program.ts:42-63`, `shared/src/deploymentConfig.ts:18-21`).
- [x] **IAC-PROGRAM-SECRET-002**: When deployed to a fresh account, the infrastructure program shall create the Discord bot-token, Discord public-key and FileBrowser credential secrets with `recoveryWindowInDays: 0` and a `placeholder` initial version (`secrets.ts:73`, `secrets.ts:107-161`).
- [x] **IAC-PROGRAM-SECRET-003**: Every infrastructure-program secret version shall be create-only via `ignoreChanges: ['secretString']`, so a later preview reports no change and a re-deploy never resets a value the app has written (`secrets.ts:89-91`, `secrets.ts:117-161`).
- [x] **IAC-PROGRAM-SECRET-004**: When the operator configures Discord credentials, the real values shall reach Secrets Manager only over the app's SDK path and never appear in infrastructure state, because the program carries only the placeholder (`secrets.ts:8-21`, `shared/src/deploymentConfig.ts:18-21`).

## DNS and Discord Domain

- [x] **IAC-PROGRAM-DNS-001**: The infrastructure program shall look up the public hosted zone by name and shall declare no per-game Route 53 record, leaving the update-dns Lambda as the sole writer of game records (`route53.ts:62-69`).
- [x] **IAC-PROGRAM-DNS-002**: The infrastructure program shall declare, as the only static Route 53 records, the Discord ACM validation record and the `discord.{zone}` A and AAAA aliases to the CloudFront distribution (`discordDomain.ts:131-140`, `discordDomain.ts:199-219`). (observed)
- [x] **IAC-PROGRAM-DNS-003**: The infrastructure program shall front the interactions Function URL with a CloudFront distribution on alias `discord.{zone}` using HTTPS-only origin, caching disabled, `PriceClass_100`, IPv6, and the validated us-east-1 certificate with SNI and TLSv1.2_2021 (`discordDomain.ts:154-196`). (observed)
- [x] **IAC-PROGRAM-DNS-004**: The infrastructure program shall normalise `hostedZoneName` once (trim and strip trailing dots) and use that value for the zone lookup, every derived hostname and the `domainName` output (`normalizeHostedZoneName` in `hostedZoneName.ts`, called by `defineAll` and `buildStackOutputs`; a name that is blank or only dots is rejected as empty).

## Stack Outputs

- [x] **IAC-PROGRAM-OUT-001**: The infrastructure program shall return as stack outputs every `StackOutputs` field, including cluster, subnet and security-group identifiers, Discord table and secret ARNs, interactions invoke URL and runs table name, and the build shall fail if `StackOutputs` gains a field the program does not return (`program.ts:383-391`, `program.ts:510-532`).
- [x] **IAC-PROGRAM-OUT-002**: The infrastructure program shall return resource-derived outputs as unresolved `pulumi.Output` values so the engine keeps their dependency edges (`program.ts:360-373`). (observed)
- [x] **IAC-PROGRAM-OUT-003**: The `interactionsInvokeUrl` and `discordInteractionsUrl` outputs shall both resolve to `https://discord.{zone}/` from the alias record name, never the raw Function URL (`program.ts:508`, `program.ts:528-529`). (observed)
- [x] **IAC-PROGRAM-OUT-004**: The `runsTableName` output shall be computed by `resolveRunsTableName(projectName, runsTableName)` rather than read from a resource (`program.ts:524`). (observed)
- [x] **IAC-PROGRAM-OUT-005**: The `gameNames` output shall be the sorted game names, and `appliedGameServers` shall echo `config.gameServers` unredacted, leaving redaction to consumers (`program.ts:11-15`, `program.ts:521`, `program.ts:530`). (observed)
- [x] **IAC-PROGRAM-OUT-006**: If a game has no volumes or no matching access point when outputs are built, then the infrastructure program shall fail naming the game (`program.ts:481-502`). (observed)
- [x] **IAC-PROGRAM-OUT-007**: Where a game declares more than one volume, the stack outputs shall expose every volume's access point as `efsVolumeAccessPoints` (game name to volume name to access point id), while `efsAccessPoints` keeps only each game's first volume. (observed: `program.ts:480-502,518-519`, `shared/src/stackOutputs.ts:85-89`; was a gap at `2822efd1`)
- [x] **IAC-PROGRAM-OUT-008**: When the app needs deployed infrastructure identifiers, it shall read them from the stack's outputs rather than a state file, and a stack with no outputs or an unreadable backend shall resolve to "not deployed yet" without throwing (implemented by `iac/engine`, `PulumiService.ts:979-1039`).
- [x] **IAC-PROGRAM-OUT-009**: The infrastructure program shall return `gameSecurityGroupIds`, mapping every game in the applied configuration to its own security group id, and shall keep `securityGroupId` as the game-servers group id.

## EFS Seeding During Apply

- [x] **IAC-PROGRAM-SEED-001**: Where a game declares `file_seeds`, the infrastructure program shall declare an `aws.lambda.Invocation` of that game's efs-seeder with input `{ game, seeds, container_path }` and an explicit `dependsOn` on the game's efs-seeder policy (`escapes.ts:99-103`, `escapes.ts:229-262`). (observed)
- [x] **IAC-PROGRAM-SEED-002**: The efs-seeder invocation shall be re-run when the SHA-256 hash of the game's `file_seeds` changes (`escapes.ts:213-215`, `escapes.ts:256`). (observed)
- [D] **IAC-PROGRAM-SEED-003**: The efs-seeder invocation trigger shall also change when the seeded volume's `container_path` changes (deferred: re-running the seeder overwrites seeded files an operator edited, so the trigger stays a hash of `file_seeds` alone).
- [x] **IAC-PROGRAM-SEED-004**: Where a game declares `file_seeds`, the game-server validator shall reject any seed whose path is not a clean path (no `.`, `..` or empty segments) strictly under the first volume's `container_path`, with an error naming the seed and that path (a seed equal to the volume root is rejected; a single trailing slash is tolerated as the seeder tolerates it), because the efs-seeder mounts only the first volume (`lambdas.ts:747-773`, `escapes.ts:249`, `shared/src/gameServerValidator.ts`). (observed)
- [x] **IAC-PROGRAM-SEED-005**: If an efs-seeder function has no matching game entry or seeder policy, then the infrastructure program shall fail naming the game (`escapes.ts:236-247`). (observed)

## Lambda Runtime and Bundling

- [x] **IAC-PROGRAM-RUNTIME-001**: Every Lambda function the infrastructure program declares, always-on or conditional, shall use the single `LAMBDA_RUNTIME` constant, whose value is `nodejs24.x` (`lambdas.ts:59`, `lambdas.ts:445`, `lambdas.ts:477`, `lambdas.ts:567`, `lambdas.ts:591`, `lambdas.ts:658`, `lambdas.ts:760`).
- [x] **IAC-PROGRAM-RUNTIME-002**: No infrastructure-program Lambda resource shall declare `nodejs20.x` or any other deprecated runtime identifier (`infra/src` non-test sources reference only `LAMBDA_RUNTIME`).
- [x] **IAC-PROGRAM-RUNTIME-004**: The shared Lambda bundler shall emit `dist/handler.cjs` as a minified CommonJS bundle with esbuild `target` naming the same Node major as `LAMBDA_RUNTIME` (`lambda/buildLambda.mjs:12-27`, `buildLambda.mjs:20`, `lambdas.ts:59`).
- [x] **IAC-PROGRAM-RUNTIME-005**: The interactions, followup, watchdog, update-dns and health-check bundles shall mark `@aws-sdk/*` external and so execute against the runtime-provided SDK, while the efs-seeder bundle shall include its SDK (`lambda/*/esbuild.config.mjs:3`).
- [x] **IAC-PROGRAM-RUNTIME-006**: The shared Lambda bundler shall resolve its entry and output paths relative to the package rather than the process cwd and shall not emit a sourcemap that is never deployed (`buildLambda({ packageDir })` in `lambda/buildLambda.mjs`; each package passes `import.meta.dirname`).
