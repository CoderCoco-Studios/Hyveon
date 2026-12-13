# CLAUDE.md

This file holds **workflow rules and invariants only**. It deliberately does not
describe how the system works — that lives in the LID design tree (`docs/high-level-design.md`, `docs/intent/`) and in `docs/docs/`, which are
kept current and are the source of truth. Read the relevant design doc and EARS specs before
working in an area rather than relying on a summary here.

## Where to look before starting work

| You need | Read |
|----------|------|
| Big-picture design intent | `docs/high-level-design.md` |
| What a component must do and why (design, decisions, requirements) | `docs/intent/<node>/<node>-design.md` and the EARS specs beside it, `<node>-specs.md` |
| Which segments exist, their status, and what is blocked or open | `docs/arrows/index.yaml`, then the detail doc at the path each entry declares (`detail:`) — leaf segments under `docs/arrows/`, grouping nodes (`iac`, `game-runtime`, `operator-app`) under `docs/intent/` |
| Big picture + invariants | `docs/docs/architecture.md` |
| The Pulumi infra program's files, resources, and state backend | `docs/docs/components/infra.md` |
| The six Lambda packages (four always-on, two conditional) and the `/server-start` critical path | `docs/docs/components/lambdas.md` |
| Nest modules, IPC channels, services, renderer layout | `docs/docs/components/management-app.md` |
| The operator UI, page by page (dashboard, games, infrastructure, discord, logs, settings, costs, audit, first-run wizard) | `docs/docs/app/` |
| Installing / distributing the packaged app | `docs/docs/install.md` |
| Test harnesses, mock seams, fixtures, and the jsdom component/routed-page conventions | `docs/docs/components/integration-tests.md` |
| Writing or updating anything under `docs/docs/**` | the `write-docs` skill (`.claude/skills/write-docs/`), which drafts through `docs-writer` and reviews through the three `docs-*` evaluator agents |
| User-facing docs for the CoderCoco Studios Mintlify site | `mintlify/` — MDX pages with `title` and `description` frontmatter; `mintlify/docs.json` holds navigation only (the parent site owns theme, colors and branding) |
| AWS IAM deploy policy (`HyveonDeployAll`) — single source of truth | `docs/docs/setup.md` |
| Setup walkthrough / operator guides | `docs/docs/setup.md`, `docs/docs/guides/` |
| Copilot review tuning | `.github/copilot-instructions.md` |
| PR creation command | `.claude/commands/pr.md` |
| TypeScript coding conventions | `.claude/rules/typescript-conventions.md` |
| Test-writing conventions (naming, tiers, Playwright, jsdom) | `.claude/rules/testing-conventions.md` |
| Comment brevity/placement rules | `.claude/rules/comment-conciseness.md` |

Workflow: the `linked-intent-dev` skill walks every code change down the arrow (HLD → LLD → EARS → tests → code) with an inspection after each phase; the `arrow-maintenance` skill audits and navigates `docs/arrows/`; `node bin/coherence-check.mjs` is the deterministic spec-to-code check.
Anything that changes required behaviour starts at the design doc and its EARS specs, not at the code (see `.claude/rules/lid-routing.md`).

## Commands

Single **npm-workspaces** tree rooted at the repo root. Workspaces: `app`,
`@hyveon/shared`, `@hyveon/cloud-aws`, `@hyveon/desktop-main`,
`@hyveon/desktop-preload`, `@hyveon/infra`, `@hyveon/web`, and six Lambda
packages under `app/packages/lambda/*`.

```bash
npm install                     # install every workspace (run from repo root)

npm run desktop:dev             # Electron dev mode: renderer HMR, auto-restart main+preload
npm run app:build                # compile shared → infra → cloud-aws → desktop-main → desktop-preload → web
npm run desktop:build           # electron-vite build → out/main, out/preload, out/renderer
npm run app:start                # launch the built app (requires desktop:build first)
npm run desktop:run              # one-shot: app:build → app:build:lambdas → desktop:build → app:start
npm run desktop:package         # electron-builder installers → release/ (Win NSIS, macOS DMG, Linux AppImage)

npm run app:build:lambdas        # bundle all six Lambda packages (REQUIRED before the first infra apply)
npm run icons:generate           # regenerate app icons + favicons from build/icon*.svg (outputs are committed)

npm run app:lint                 # eslint (flat config at app/eslint.config.js)
npm run app:lint:fix
npm run app:typecheck            # full cross-workspace tsc pass, including @hyveon/infra
npm run app:test                 # vitest, all workspaces
npm run app:test:watch
npm run app:test:coverage
npm run app:test:e2e             # Playwright tier 1 (chromium + electron projects)
npm run app:test:integration     # Playwright tier 2 (in-process Nest DI container)
```

There is no CLI-based IaC step — AWS is provisioned entirely by
`app/packages/infra`, a Pulumi Automation API program driven entirely from
inside the packaged app (`PulumiService`); there is no host-installed
`pulumi` binary either — the app provisions its own pinned engine. See
[Infra program](docs/docs/components/infra.md).

All AWS resources are tagged `Project=hyveon`; activate the `Project` tag in AWS
Billing → Cost allocation tags for Cost Explorer breakdowns.

## Invariants that hurt to break

Full explanations in `docs/docs/architecture.md`; the short list is here because
these are easy to violate while making an otherwise reasonable change.

- **No persistent ECS Service.** Tasks are started on demand via `RunTask`/`StopTask`
  against `{game}-server` task definitions. A long-running Service destroys the
  core cost model.
- **`DeploymentConfig.gameServers` is the single source of truth.** It's persisted as
  the JSON object `deployment-config.json` in the operator's S3 configuration bucket
  (`DeploymentConfigService`). Adding a game means adding one map entry — every per-game resource
  in `app/packages/infra` fans out from that one object.
- **DNS records are Lambda-managed, never infra-program-managed.** `@hyveon/lambda-update-dns`
  UPSERTs on `RUNNING` and DELETEs on `STOPPED`; a Pulumi-owned per-game record would fight it.
  (The infra program's `route53.ts` declares zero resources for this reason — only a
  hosted-zone lookup.)
- **TLS terminates in-task via a Caddy sidecar.** There is no ALB, target group, or ACM
  certificate anywhere in the stack (`IAC-PROGRAM-TLS-*` in `docs/intent/iac/program/program-specs.md`).
- **Watchdog state lives in ECS task tags**, not DynamoDB or SSM.
- **Lambda env vars use `AWS_REGION_`** (trailing underscore) — `AWS_REGION` is reserved
  by the Lambda runtime.
- **Discord is fully serverless**: no discord.js, no gateway connection, no bot process.
  Register commands **per guild only** — global registration leaks to every guild.
- **`canRun()` lives in `@hyveon/shared`** and is imported verbatim by both the desktop app
  and the Lambdas. Exactly one copy; never fork the permission logic.
- **Secrets never reach the renderer.** Redacted shapes expose `botTokenSet` / `publicKeySet`
  booleans, never values.
- **The desktop app has no HTTP transport.** `desktop-main` is an Electron IPC microservice;
  there is no bearer token and no API server (`APP-IPC-XPORT-*` in `docs/intent/operator-app/ipc-bridge/ipc-bridge-specs.md`).
- **`@hyveon/shared`'s barrel (`shared/src/index.ts`) stays free of AWS SDK imports beyond what it already carries.** It's bundled into every Lambda *and* imported by the renderer. New AWS-touching helpers go in a subpath module (`shared/src/aws/*.ts`) and are deep-imported — never added to the barrel, which already pulls `@aws-sdk/client-dynamodb` and `@aws-sdk/client-secrets-manager` into anything that imports it. Prefer structural parameter types over SDK type imports where possible.

## Markdown formatting

- **No hard line wrap.** Write one sentence or paragraph per line and let the renderer
  (GitHub, Docusaurus, editor soft-wrap) handle line breaks. Manual wraps at ~80 columns
  cause ragged reflow and noisy diffs (a one-word edit rewraps the whole paragraph) in
  content that's read rendered, not as a fixed-width text file — this file, `docs/docs/**`,
  `docs/intent/**`, `docs/arrows/**`, PR/issue bodies.
- Applies to prose only — code blocks, tables, and existing wrapped text don't need
  reflowing on unrelated edits.

TypeScript coding conventions live in `.claude/rules/typescript-conventions.md`;
test-writing conventions (naming, tiers, Playwright, jsdom) live in
`.claude/rules/testing-conventions.md` — both auto-load by file-glob scope, no need to
open them by hand when editing matching files.

## Before opening a PR

Run these locally — do not rely on CI to find it first, and do not claim a change works
without having run the relevant command and seen it pass:

1. `npm run app:lint` — clean.
2. `npm run app:typecheck` — clean.
3. `npm run app:test` — full unit suite green.
4. `npm run app:test:integration` when controllers, services, or the Pulumi orchestration changed.
5. `npm run app:test:e2e` when the renderer, preload bridge, or IPC surface changed.

Then confirm documentation is current **in the same PR**:

- **`docs/`** — update every page the change touches (`docs/docs/architecture.md`,
  `docs/docs/components/*`, `docs/docs/app/*`, `docs/docs/setup.md`, `docs/docs/guides/*`).
  A behaviour change with no docs update is an incomplete PR. Use the `write-docs` skill —
  it maps the diff to the pages that own it and reviews the result through the `docs-*`
  evaluator agents, which is more reliable than hand-picking pages from memory.
- **`mintlify/`** — user docs for the CoderCoco Studios site are MDX under `mintlify/`. Keep `mintlify/docs.json` limited to `navigation`, and run `npx mint broken-links` from `mintlify/` before committing. Preview with `npm run docs:preview` from the repo root — plain `mint dev` inside `mintlify/` fails because the navigation-only `docs.json` has no `theme` or `name`.
- **LID arrow** — if required behaviour changed, the change was cascaded down the arrow in the same PR: the owning LLD in `docs/intent/` is updated, its EARS lines in `<node>-specs.md` are added or edited and carry the right marker (`[x]` implemented, `[ ]` active gap, `[D]` deferred), the tests and code cite them with `@spec`, and the segment's doc in `docs/arrows/` still matches.
  Run `npm run lid:check` (`node bin/coherence-check.mjs --strict`) and confirm it exits 0.
  The check shells out to `grep` and exits 2 if it is missing, so `grep` must be on `PATH` (Git Bash or WSL on Windows).
- **Deployment-config fields** — there is no five-file checklist any more; the old one
  existed because the previous IaC tooling required each variable declared
  redundantly across several files and threaded through a module boundary by
  hand. A TypeScript type has no such duplication. Adding a field to
  `DeploymentConfig`/`GameServerConfig` (`@hyveon/shared`) means:
  1. The type itself, in `@hyveon/shared`.
  2. Wherever `app/packages/infra` needs to consume it (the relevant `defineX()` function).
  3. The add/edit-game wizard in `@hyveon/web`, if it's operator-editable.
  4. `docs/docs/components/infra.md` — the file/resource table, if the field changes what
     gets provisioned.

## Git & PR workflow

`main` is protected — direct pushes are blocked. Every change goes through a PR, including
trivial chores. Tracked-file changes require a worktree created through Pane (`runpane` / the
`pane` skill) — never edit the main checkout. A hook (`guard-main-checkout`) blocks edits and
`git add|commit|merge|rebase|reset` there, and `guard-redirect-to-pane` blocks `EnterWorktree`
and raw `git worktree add`; see `.claude/rules/worktree.md`. Exception: isolated subagents may
use the harness-managed `Agent({ isolation: "worktree" })` (per `.claude/rules/worktree.md`);
the main-checkout restriction still applies.

- **Always use `/pr`** to open pull requests — it validates the title before calling the API.
- **PR titles MUST be Conventional Commits.** We squash-merge, so the title becomes the commit
  subject on `main` verbatim. Format `<type>(<scope>): <imperative summary>` where `<type>` is
  one of `feat|fix|refactor|docs|test|chore|perf|build|ci|style`; keep it under ~70 chars.
  Pre-flight regex: `^(feat|fix|refactor|docs|test|chore|perf|build|ci|style)(\([^)]+\))?: .+$`.
- **Put `Closes #N` as the first line of the PR body** when the PR resolves an issue.

## PR review workflow

Judge each suggestion on its merits.

- **Fix** if genuinely buggy, insecure, crashing, or logically wrong.
- **Decline** if stylistic, naming, "consider…", or a minor nit — reply with a concrete reason,
  then resolve.
- **Ask** (`AskUserQuestion`) if ambiguous or architecturally significant. Never silently dismiss.
- **Stop pushing** once a round is all nitpicks — reply, resolve, and move on.

Every thread ends in an explicit Fix or Decline with a reply (fix + SHA, or the reason) and is
resolved via `mcp__plugin_github_github__pull_request_review_write` (`method: "resolve_thread"`).
Never leave a noncommittal "tracking this".

## LID
- Mode: Full
- Version: 1.4.2

## Linked-Intent Development (MANDATORY)

**Consult the `linked-intent-dev` skill for changes that require LID** — changes that alter specified behaviour or contracts. Those changes flow through the arrow of intent in one direction:

```
HLD → LLDs → EARS → Tests → Code
```

- **Changes that require LID**: consult the `linked-intent-dev` skill if your harness provides it; otherwise read `docs/lid/workflow.md` before making changes, and if it is missing and `## LID` records no decline, offer the user once to add it from https://raw.githubusercontent.com/jszmajda/lid/v1.4.2/plugins/linked-intent-dev/skills/update-lid/references/workflow-doc.md (on decline, add `- Workflow doc: declined` to `## LID`). The workflow in one line: HLD check → LLD → EARS specs → edge audit → failing tests first → code — inspected at each phase.
- **Bug fixes**: start at the owning design/spec level — find where behavior diverged from intent and cascade from there. No short-circuit.
- **Direct-PR changes skip the arrow**: the categories in `.claude/rules/lid-routing.md` (typo, docs-only, config tweak that does not alter specified behaviour, test backfill, linter tweak, non-breaking dependency upgrade).

Each phase's output is inspected — by the user or an inspector they name — before the next begins; ambiguous spec readings go back to the user. **Docs carry current intent, written to be read cold** — write each doc as if authored fresh today, from current intent alone: no narration of how it changed, no meaning that needs the conversation that produced it, no rebuttals to questions only a past discussion raised. Rationale, considered alternatives, and constraints a fresh author would independently write stay; record rejected alternatives and why in the LLD's Decisions & Alternatives table, not as asides in body prose.

**Memory vs. intent.** Before saving durable project knowledge to agent or tool memory, test whether it is project *intent* — would a fresh agent, in any tool, next session, need it to build this system correctly? If yes, record it in the arrow (HLD / LLD / EARS / decision doc), which travels and cascades — not in private, per-tool memory, where intent escapes the arrow. Knowledge about the user or how they like to work stays in memory.

### Navigation

| What you need | Where to look |
|---|---|
| High-level design | `docs/high-level-design.md` |
| Design tree (sub-HLDs, LLDs, their specs) | `docs/intent/` — one folder per node |
| EARS specs | beside each design doc as `{node}-specs.md` in the node's folder under `docs/intent/` |
| Decision docs | `docs/decisions/` (project-level) and `docs/intent/<segment>/decisions/` |
| Arrow of intent overlay | `docs/arrows/index.yaml` and per-segment docs in `docs/arrows/` |

### Terminology

- **HLD**: High-Level Design — single project-level doc at `docs/high-level-design.md`.
- **LLD**: Low-Level Design — detailed component design doc in `docs/intent/`. The design layer is a recursive tree: the root is the HLD, leaf LLDs own EARS, and a component deep enough to outgrow one doc becomes a sub-HLD (HLD-shaped, owns no EARS) with children beneath it. "HLD" and "LLD" are roles by position; depth-2 (one HLD over flat leaf LLDs) is the default.
- **EARS**: Easy Approach to Requirements Syntax — structured one-line requirements beside each design doc as `{node}-specs.md` in the node's folder under `docs/intent/`. IDs are path-concatenated — the root-to-leaf path of the owning segment plus a number — so a prefix grep gathers a subtree. Markers: `[x]` implemented, `[ ]` active gap, `[D]` deferred.
- **Arrow**: the unidirectional chain from vision to code (HLD → LLDs → EARS → Tests → Code). Strictly a DAG of intent.
- **Arrow segment**: the territory owned by one leaf LLD — the LLD itself plus the specs, tests, and code that cite its EARS IDs. The boundary is the leaf prefix. Within-segment cascade is free; across-segment cascade pauses.
- **Cascade**: propagating a change downstream through the arrow so adjacent levels stay coherent.

### Code annotations

Annotate code and tests with `@spec` comments citing EARS IDs:

```
// @spec AUTH-UI-001, AUTH-UI-002
```

Place the annotation at the *entry point of the behavior's implementation graph* — the topmost function or module owning the specified behavior, not every helper. When a behavior spans multiple subsystems (UI + API + database, for example), annotate at the entry point in each subsystem. Tests follow the same rule: annotate the test that directly exercises the spec, not every inner assertion.

## LID Tooling

Declare project-local helper scripts LID-related skills should invoke instead of their in-prompt fallbacks. When present, the listed scripts are authoritative for the deterministic checks they perform. When absent or empty, skills fall back to performing the checks in-prompt.

- **Coherence check**: `bin/coherence-check.mjs` — the arrow-maintenance reference implementation (v1.4.2) with two local changes: a failed `grep` scan aborts with exit code 2 instead of reporting a clean result, and `--strict` exits 1 on reverse-orphan `@spec` IDs or missing arrow detail docs (default stays report-only, exit 0); run `node bin/coherence-check.mjs` (or `npm run lid:check`, which passes `--strict`) from the repo root.
