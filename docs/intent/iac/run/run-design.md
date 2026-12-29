---
parent: iac
prefix: IAC-RUN
---

# IaC Run Lifecycle

## Context and Design Philosophy

Every Pulumi preview, up and destroy the operator starts from the desktop app is tracked as a *run*: a `runId`, a durable `RunRecord` in the runs table, a captured log, and (for apply and destroy) a durable apply lock that keeps two runs from mutating the same stack at once. This leaf owns that lifecycle and the operator screens that drive and inspect it: the IaC page (plan, approve, apply, destroy), Run History, and run detail with rollback.

The run vocabulary predates Pulumi. `RunKind` is still `plan | apply | destroy` and a Pulumi `preview` is recorded as `plan`, an `up` as `apply` (`app/packages/shared/src/runs.ts:3-14`). `RunStatus` is `success | failed | aborted` and is never set directly: it is derived from the exit code by `deriveRunStatus` (`runs.ts:205-210`). There is no `pending` status because a record is only written once a run has finished (`runs.ts:16-24`); the one exception is the apply pre-flight marker described below.

What this leaf owns:

- The run-record and apply-lock contract (`shared/src/runs.ts`, `shared/src/errors.ts`, `shared/src/changeSummary.ts`) and its DynamoDB + S3 implementation (`cloud-aws/src/AwsRunRecordStore.ts`).
- The desktop-main services that write and read it (`RunService`, `RunRecordService`, `LockClearConfirmationGate`) and the two IPC controllers that expose it (`iac.controller.ts`, `iac-runs.controller.ts`).
- The renderer pages, hooks and components for plan/apply/destroy, history, run detail and rollback.

What it deliberately does not own:

- **The gates themselves.** The 8-step apply gate, preview, destroy token, rollback restore-then-plan, partial-apply detection, env redaction and Pulumi backend lock recovery physically live in `PulumiService.ts`, owned by `iac/engine`. This leaf specifies what those gates must guarantee to a run; `iac/engine` specifies how Pulumi is driven.
- **The resources being deployed.** That is `iac/program`.
- **The configuration being rolled back to.** Version listing and `restoreRawConfig` belong to `deployment-config`; this leaf only owns the rollback gates and the `rolledBackFrom` provenance.
- **The bridge and the composition root.** `window.hyveon.iac.*`, `SELF_BRIDGED_PATTERNS` and payload validation belong to `operator-app/ipc-bridge`; binding `RUN_RECORD_STORE` (with its pre-apply table-name fallback, `cloud-provider.module.ts:174-175`) belongs to `operator-app/desktop-shell`.

CLAUDE.md invariants that live here:

- **The desktop app has no HTTP transport.** Every run channel is an Electron IPC `@MessagePattern`; streaming channels are self-bridged (`desktop-main/src/ipc-main-bridge.ts:27-37`). `errors.ts:53-55` still speaks of an "HTTP layer" returning `409 Conflict`; that comment is stale.
- **Every IPC handler logs on entry** (`.claude/rules/logging.md`): each handler in both controllers starts with `logger.debug('IacController: <pattern> invoked')` (for example `iac.controller.ts:720`).
- **`@hyveon/shared`'s barrel stays free of new AWS SDK imports.** `runs.ts` is pure types and pure functions; all SDK use is in `AwsRunRecordStore`.

## Run Record and Storage

A run exists in two places with different lifetimes, and the code reads from each deliberately.

| Store | Where | Written by | Read by |
|---|---|---|---|
| Local `run.json` + log | `<runsDir>/<runId>/` on the operator's machine | `PulumiService.writeRunRecord` (`iac/engine`) | `iac.runs.get` (`iac-runs.controller.ts:224`), `iac.runs.logs` replay (`:257-313`), rollback confirm's version lookup (`iac.controller.ts:1264`) |
| DynamoDB runs table | `pk = RUN`, `sk = <startedAt>#<runId>` (`runs.ts:190-192`, `AwsRunRecordStore.ts:23`) | `RunRecordService.persist` / `writePreflightMarker` / `approveRun` | apply gate lookup, `iac.runs.list`, history, run detail, rollback resolve |
| S3 run log | `runs/<runId>.log` in the configuration bucket (`AwsRunRecordStore.ts:57-59`) | `persist` when the log exceeds 350 KiB (`RunRecordService.ts:103`, `:343-356`) | `iac.runs.logUrl` presigned GET, 1 h default (`AwsRunRecordStore.ts:47`, `:401-407`) |

The runs table is created by the AWS SDK at wizard-bootstrap time, not by Pulumi (`RunRecordService.ts:1-6`). Its name is resolved per call by `resolveRunsTableName` (`runs-table-name.ts`), shared by `RunRecordService` and `RunService`: stack outputs first, then `resolvePreApplyRunsTableName` reading the persisted deployment config, so the very first plan/apply cycle on a fresh install can persist records and take the durable lock.

### RunRecord fields

| Field | Set by | Notes |
|---|---|---|
| `sk`, `runId`, `kind`, `status`, `startedAt`, `completedAt`, `exitCode` | `persist` (`RunRecordService.ts:361-368`) | `status` always `deriveRunStatus(exitCode)`; `exitCode: null` means aborted. |
| `configVersionId`, `planHash`, `engineVersion` | `persist`, `writePreflightMarker` | The apply gate compares all three against reality (`PulumiService.ts:1877-1892`). |
| `approvedBy`, `approvedAt` | `approveRun` only (`RunRecordService.ts:634-638`) | Plan records only; approver is the local OS username, resolved server-side (`iac.controller.ts:1359-1361`). |
| `logInline` xor `logS3Key` | `persist` | Mutually exclusive by construction (`RunRecordService.ts:328-357`). |
| `rolledBackFrom` | `persist` from the rollback plan | Provenance only; no separate run kind (`runs.ts:88-97`). |
| `changeSummary` | `persist` | `{}` means "summary event missed", not "no changes" (`changeSummary.ts:46-54`). |
| `partialApply` | `persist`, `writePreflightMarker` | Additive flag instead of a fourth `RunStatus`, because `status` is the `status-index` GSI hash key (`runs.ts:128-161`). `AwsRunRecordStore.putRecord` writes it and `toRunRecord` reads it, so history, run detail and the apply gate all see it. |

Because the store round-trips `partialApply`, the pre-flight marker reads back as `aborted` with `partialApply: true`: the apply gate refuses a retry with `PulumiPartialApplyRetryBlockedError`, and the history and detail "partial" badge renders (`run-history-row.component.tsx:45`, `iac-run-detail.page.tsx:201`; `IAC-RUN-STORE-007`, `IAC-RUN-PART-004`).

### Persistence semantics

`persist` is best-effort by design: every failure (unreadable log file, S3 offload, `putRecord`) is logged at `warn` with the normalised error message and swallowed so a history write can never fail a Pulumi run that succeeded (`RunRecordService.ts:14-18`, `:330-386`). Its `finally` always releases the apply lock for the same `runId` (`:387-389`), which is how apply and destroy release their lock. Plan never acquires the durable lock, so its `persist` call performs a harmless release: the in-memory check misses and the conditional delete on `runId` is swallowed (`RunService.ts:225-246`, `AwsRunRecordStore.ts:485-501`).

`writePreflightMarker` is the opposite: fail-closed. It writes `kind: 'apply', status: 'aborted', exitCode: null, partialApply: true` under the same `sk` the settlement will later use, before `stack.up()`, and throws on any failure so the apply aborts instead of running unmarked (`RunRecordService.ts:392-475`). It bypasses `persist` on purpose, because `persist`'s `finally` would release the lock the apply has just taken (`:426-432`).

`approveRun` reads the record by `runId`, requires `kind === 'plan'` and `status === 'success'`, and rewrites the whole item with `approvedBy`/`approvedAt` via a `PutCommand` (`RunRecordService.ts:604-651`, `AwsRunRecordStore.ts:185-209`). The record is spread into the put and the store round-trips every `RunRecord` field, so approval preserves everything else on the item, `partialApply` included (`IAC-RUN-STORE-008`). The put is unconditional; making it conditional is an open question.

### Lookup and listing

`getRecordByRunId` queries the whole `pk = RUN` partition newest-first with a `FilterExpression` on `runId`, paging until a match (`AwsRunRecordStore.ts:232-252`). Because an apply shares its plan's `runId` (`PulumiService.ts:2126`) and is started later, the newest match for an applied plan is the apply record; this is what makes the gate see `kind !== 'plan'` after an apply attempt.

`listRuns` clamps `limit` to `[1, 100]`, default 25 (`RunRecordService.ts:105-131`). Unfiltered it queries the base table with an `sk < before` cursor; with a status filter it queries the `status-index` GSI (hash `status`, range `startedAt`) and rebuilds the GSI `ExclusiveStartKey` from the cursor `sk` (`AwsRunRecordStore.ts:295-326`). The GSI key condition is written `#status = :status` with `ExpressionAttributeNames`, because `status` is a DynamoDB reserved word (`IAC-RUN-HIST-004`). Kind filtering is applied client-side to the fetched page (`iac-history.page.tsx:29-30`), an accepted trade-off at this project's run volume: kind is not indexed, so a kind-filtered page can render fewer rows than the page size, and the cursor still pages correctly; a kind GSI is worth adding only if volume grows. Run detail resolves its record by `runId` through the `iac.runs.record` channel, which calls `RunRecordService.getByRunId` (`getRecordByRunId` on the store), so a run of any age opens (`IAC-RUN-DETL-004`).

## Apply Lock

`RunService` owns one apply lock with two layers (`RunService.ts:1-22`).

1. **In-memory `currentLock`.** `createRun` checks and sets it synchronously, before its first `await`, so two calls in the same process are serialised by the JS event loop without a mutex (`RunService.ts:160-177`).
2. **Durable `LOCK/CURRENT` item** in the runs table, resolved through the same stack-outputs-then-deployment-config table lookup as `RunRecordService` (`runs-table-name.ts`), acquired with `attribute_not_exists(pk) OR expiresAt < :now` (`AwsRunRecordStore.ts:422-447`). On `ConditionalCheckFailedException` the store reads the holder and throws `RunLockHeldError(holder)`; `createRun` rolls back its in-memory lock and rethrows (`RunService.ts:181-193`). The lock item has no `status` attribute, so it stays out of the `status-index` GSI.

The lock lives `DEFAULT_LOCK_TTL_MS` = 1 h (`RunService.ts:40`), long enough for the longest expected apply while bounding how long a crashed run can wedge it (`RunService.ts:32-39`). Expiry is evaluated lazily by `isRunLockExpired` (`runs.ts:250-252`); nothing sweeps the item.

Which operations take which lock:

| Operation | Workspace guard (`operationInFlight`, in-process) | Durable apply lock (`RunService.createRun`) |
|---|---|---|
| plan (`preview`) | yes (`PulumiService.ts:1475-1490`) | no |
| apply (`up`) | yes, set only after gate step 8 (`:2165`) | yes, gate step 8 (`:2105`) |
| destroy | yes (`:3007`) | yes, after the token check (`:2959`) |
| rollback confirm | yes, `'rollback'` (`:3595`) | no |

Plan never takes the durable lock (`IAC-RUN-LOCK-007`; `docs/docs/app/iac.md:200-201`). The rollback requirement (`IAC-RUN-RBK-006`) holds only the in-process `operationInFlight` guard across restore and plan, not the durable lock.

**Fresh install.** `createRun`, `releaseRun` and the durable lock lookup resolve the runs table through `resolveRunsTableName` (`desktop-main/src/services/runs-table-name.ts`), the same chain `RunRecordService` uses: stack outputs first, then the table name derived from the persisted deployment config. The table exists from bootstrap, before any apply, so the first apply on a fresh install holds the durable lock. The first-run wizard's bootstrap step creates the table under the name derived from the default project name (`wizard.controller.ts:325`); when a persisted config resolves to a name whose table does not exist, `createRun` fails closed with the store's error rather than falling back to the in-memory lock, so a run never proceeds without the exclusivity the durable lock gives. Only when no table name resolves at all is the durable layer skipped and the in-memory lock alone enforces exclusivity (`IAC-RUN-LOCK-009`; `iac-design.md`, decision 4).

**Lock across a restart.** `RunService.getHeldLock` resolves the lock in memory, then durably, and ignores an expired one. `iac.runs.get` reports a run as `running` when it matches that lock and has no persisted record (a record exists only once the run settled, so a settled run whose durable release failed reports its real status instead of waiting out the TTL), so an unexpired durable lock a restarted app never released keeps reading as running until the operator clears it or its TTL passes (`IAC-RUN-LOCK-010`). That is the safe reading: the lock still blocks new applies, so the UI must not show the run as finished.

### Operator lock recovery

A stuck lock surfaces reactively: only after an apply or destroy submission is refused with `RunLockHeldError`, whose holder the ack carries as `runLock` (`iac.controller.ts:838`, `:994`) and the busy banner renders with a "Clear lock and retry" action (`submission-banners.component.tsx:322`). Recovery is two calls:

| Channel | Service call | Contract |
|---|---|---|
| `iac.runs.lock.clear.mintToken` (`iac-runs.controller.ts:373`) | `RunService.mintLockClearConfirmationToken(expectedRunId)` (`RunService.ts:312-325`) | Refuses with `RunLockChangedError` if the held lock is no longer the one the operator saw. |
| `iac.runs.lock.clear` (`iac-runs.controller.ts:406`) | `RunService.clearLock(token)` (`RunService.ts:371-376`) | Token must be fresh (5 min, `:49`), unconsumed, and still bound to the current `runId`; then reuses `releaseRun`. |

The token logic is `LockClearConfirmationGate<string>` bound on `runId` (`RunService.ts:113-116`): one pending token per process, a new mint supersedes the old, a failed assert never consumes, a success consumes (`LockClearConfirmationGate.ts:57-110`). `PulumiService` uses the same gate for the Pulumi backend lock and for the destroy token: two `LockClearConfirmationGate<PulumiTargetBinding>` instances, one shared target binding (state bucket, region, stack, project) and one rejection-logging helper (`IAC-RUN-DSTR-014`).

## Run Submission and Streaming

### IPC surface

| Channel | Bridge | Ack / result | Owner |
|---|---|---|---|
| `iac.plan` | self-bridged | `{ started, runId? , error?, conflict?, staleLock? }` (`iac.controller.ts:715-795`) | `IacController` |
| `iac.approve` | generic | `{ approved, approvedBy?, approvedAt?, error? }` (`:1104-1141`) | `IacController` |
| `iac.apply` | self-bridged | as plan, plus `runLock` on `RunLockHeldError` (`:815-923`) | `IacController` |
| `iac.destroy.mintToken`, `iac.destroy` | generic, self-bridged | token string; ack as apply (`:941`, `:971-1065`) | `IacController` |
| `iac.rollback.resolve` | generic | target version + best-effort diff (`:1162`) | `IacController` |
| `iac.rollback.confirm` | self-bridged | `{ confirmed, versionId?, planRunId?, error? }` after the whole plan (`:1219-1300`) | `IacController` |
| `iac.lock.clear.mintToken`, `iac.lock.clear` | generic | Pulumi backend lock recovery (`:953`, `:1332`) | `IacController` (logic in `iac/engine`; specified here by `IAC-RUN-LCLR-009` to `-012`) |
| `iac.run.cancel` | generic | `{ cancelled: true }` for a run this session is driving; `{ cancelled: false, reason: 'not_running' }` for any other `runId`; `{ cancelled: false, error }` for a malformed payload; never throws (`IAC-RUN-CANCEL-002`, `-003`) | `IacController` |
| `iac.output` | generic | stack outputs; `force` accepted and ignored (`:1076-1088`) | `IacController` |
| `iac.runs.get` | generic | `{ found, status: RunDetailStatus, record }` from local `run.json`, `running` while the run holds the apply lock in memory or durably and has no persisted record (`iac-runs.controller.ts:208-250`) | `IacRunsController` |
| `iac.runs.logs` | self-bridged | `{ streamId }`, then `iac.runs.logs.chunk` / `.end` (`:257-313`) | `IacRunsController` |
| `iac.runs.list`, `iac.runs.record`, `iac.runs.logUrl` | generic | `RunPageResult`; `{ found, record }` for one run by `runId`; presigned URL | `IacRunsController` |

Every mutating channel returns an immediate ack. A refused submission is modelled in the ack (`started: false` plus `conflict`, `staleLock` or `runLock`), not thrown, so the renderer can choose the right banner. `conflict` is populated identically for the in-process busy refusal and for `RunLockHeldError` (`iac.controller.ts:838-848`).

### Streaming as it actually works

The controller's plan, apply and destroy handlers each pull the service generator's first step before acking, then hand it to one shared loop (`IacController.pumpRunStream`, with `trackRun` for the window-destroyed abort wiring) that sends every chunk on a fixed `iac.<op>.chunk` channel and a terminal message on `iac.<op>.end` (`IAC-RUN-IPC-004`, `IAC-RUN-IPC-008`). **Nothing subscribes to those channels.** The preload says so (`desktop-preload/src/hyveon-api.ts:2333-2339`) and neither preload nor `web/src` references them. The loop therefore functions only as the generator's driver; operator-visible output comes from `iac.runs.logs`, which replays the run's buffered output from `PulumiService.streamRunOutput` and follows it live, giving reattach-after-reload for free (Decisions & Alternatives: Renderer output path). `iac.rollback.confirm.chunk` is likewise unsubscribed, which its own comment acknowledges (`iac.controller.ts:44-55`).

### Running games at apply

Two kinds of apply break a game that is running, because ECS sets a task's security groups at launch and AWS will not delete a group in use (`docs/intent/iac/program/program-design.md`, "Per-game security groups"). Before it takes the durable lock, the apply gate refuses while an affected game is `starting` or `running`, names each such game, and asks the operator to stop it and apply again. The approved plan stays valid within its approval window.

| Stack being applied to | Affected games | Without the refusal |
|---|---|---|
| Has outputs but no `gameSecurityGroupIds` (last applied before per-game groups) | Every deployed game | Players can lose the connection mid-session, and the game stays unreachable until it is restarted |
| Has `gameSecurityGroupIds` | Games in that map that the configuration no longer declares | The apply retries the group deletion for up to 15 minutes, then fails part-way |

A stack with no outputs has no games to check. If the outputs of a stack that has been updated cannot be read, the gate refuses: the affected games are unknown, and the apply needs the same state anyway. If a game's status cannot be read, the gate logs a warning and proceeds, because a failed ECS read must not block an apply that repairs the stack. A game started after the check passes is not caught; the durable lock does not cover game starts. If the first per-game apply fails part-way, the outputs can still lack `gameSecurityGroupIds` while the shared group is already empty; a game started then is unreachable. To recover, the operator stops that game, runs a fresh plan and apply, and starts it again: the gate refuses while it runs, and an apply never attaches the new group to a task that is already running.

### Operator cancel

`iac.run.cancel {runId}` looks the `runId` up in the controller's `activePlans`, `activeApplies` and `activeDestroys` maps and fires the matching `AbortController`, the same abort a destroyed window fires. From there the engine's escalating-cancellation path stops the operation (`IAC-ENGINE-LIFE-003`, `-004`, `-006`) and `PulumiService` settles the run record as `aborted` and releases the durable apply lock (`IAC-RUN-DSTR-010`), so cancel adds no persistence path of its own. `pumpRunStream` then sends one terminal message with `exitCode: null` and `aborted: true`, and deregisters the run.

Race and ownership edges, each decided by the maps being the single source of truth for "this session is driving the run":

| Case | Outcome |
|---|---|
| Cancel races completion | A run still in the map is acked `cancelled: true`; if the service had already settled, the abort is a no-op and the record keeps its real status. The renderer reads the final status from `iac.runs.get`, never from the ack. |
| Double cancel | The second call finds the run still registered and resolves `cancelled: true` again; aborting an aborted controller has no effect. |
| Cancel after settle, unknown id, or a run from a previous app session | Not in any map, so `{ cancelled: false, reason: 'not_running' }` with no record or lock touched. A durable lock left by a previous session is recovered only through the lock-clear flow (`IAC-RUN-LCLR-*`, `IAC-ENGINE-LOCK-*`). |
| Cancel during the apply approval window | Approval is a record write, not a run, so there is nothing to cancel; the page offers Cancel only once a run is streaming. |
| Cancel during the apply gate | The run is registered after the gate passes and the ack is sent, so a cancel before then resolves `not_running`; the gate is short and holds no engine process. |

Cancelling an apply or destroy can leave partial state, so the page confirms first (`IAC-RUN-CANCEL-006`); a plan changes nothing and cancels at once. The partial-apply banner and `partialApply` marker already cover an aborted apply (`IAC-RUN-PART-*`).

### Renderer state machine

`useIacRun(kind)` is instantiated three times on `IacPage`, once per operation (`use-iac-run.hook.ts:162-181`). Each instance holds `runId`, terminal `status`, `record`, and the `conflict` / `staleLock` / `runLock` / `submitError` banner state; `submit` resets all of them (including `record`, so a stale `partialApply` cannot flash) before calling the channel (`:146-158`, `:166-174`). When the log stream ends it calls `iac.runs.get` once and treats `found: false` as an error for every kind (`:199-215`).

The operator-visible lifecycle, with `RunDetailStatus` from `computeRunDetailStatus` (`runs.ts:280-346`):

```
plan submitted ── running ──▶ success ──▶ awaiting_approval ──approve──▶ approved (15 min window)
      │                        │                                              │
      │                        └▶ failed / aborted                            └─apply(planHash)──▶ running ──▶ success | failed | aborted (+partialApply)
      └▶ refused (conflict | staleLock)                                                 └▶ refused (gate error | conflict | runLock | staleLock)
```

`running` is computed from the held lock, in memory or durable (`iac-runs.controller.ts:219`), so after an app restart a run still holding the durable lock keeps showing as running. `awaiting_approval` depends on `planArtifactExists`; `runs.ts:309-321` notes nothing deletes the artifact, so the transition out of it relies on the apply overwriting the local `run.json` with `kind: 'apply'`. The same comment still calls the artifact `.tfplan`.

The approval countdown uses `APPROVAL_WINDOW_MS` and `isApprovalExpired` from `@hyveon/shared`, the same definitions the apply gate enforces; the authoritative check is server-side, gate step 4 (`PulumiService.ts:2066`) (`IAC-RUN-APPR-006`).

### Rollback flow

Rollback is offered on apply rows in Run History (`run-history-row.component.tsx:56`). `iac.rollback.resolve` names the target version (read-only); `iac.rollback.confirm` runs `PulumiService.confirmRollback`, which under the `'rollback'` workspace guard restores the historic configuration as a new head and then runs a full preview tagged `rolledBackFrom: applyRunId` (`PulumiService.ts:3656-3727`). If that plan fails after the restore, the orphaned restore is recorded and surfaced (`:3708-3723`), meeting the "never leave an unreviewed head" rule (`IAC-RUN-RBK-007`).

On a confirmed ack the history page navigates to `/iac` with `{ configVersionId, rolledBackFrom, planRunId }` (`iac-history.page.tsx`) and `IacPage` adopts that plan (`useIacRun.adopt`) to stream its log, load its record and offer approval. A rollback therefore produces exactly one tagged plan record, the one the operator approves (`IAC-RUN-RBK-010`).

## Test Shape

Unit tests cover the services, store and controllers directly (`RunService.test.ts`, `RunRecordService.test.ts`, `AwsRunRecordStore.test.ts`, both controller tests). The Playwright tier-2 integration specs run the real controllers against a DI stub that replaces `PulumiService` wholesale (`web/e2e/integration-specs/iac-apply-gates.spec.ts:30-41`), so they verify ack shaping, not the gate arithmetic or the destroy token bookkeeping, which are unit-tested in `PulumiService.apply.test.ts` and `PulumiService.destroy.test.ts` (real-`PulumiService` coverage in the tier-2 harness is a non-goal; see Decisions & Alternatives). `LockClearConfirmationGate` has its own co-located unit test.

## Decisions & Alternatives

| Decision | Chosen | Alternatives Considered | Rationale |
|---|---|---|---|
| Run vocabulary | Keep `plan/apply/destroy` after the Pulumi move | Rename to `preview/up/destroy` | Avoids a data migration of persisted records and GSI keys (`runs.ts:3-13`); `[inferred]` beyond the comment's statement that it was "deliberately not renamed". |
| Status source of truth | Derive `status` from `exitCode` | Set status explicitly per call site | `status` "can't drift out of sync" with the exit code (`runs.ts:194-197`). |
| Partial apply representation | Additive `partialApply` flag | A fourth `RunStatus` value | `RunStatus` is the GSI hash key, so widening it is an infra change (`runs.ts:135-139`). |
| Two-layer apply lock | Synchronous in-memory lock + conditional-put DynamoDB item | In-memory only; DynamoDB only | In-memory gives race-free same-process exclusion without a mutex; DynamoDB adds restart durability and multi-process safety (`RunService.ts:1-22`). |
| Durable lock on a fresh install | `RunService` resolves the runs table through the same pre-apply fallback as `RunRecordService`, so the first apply holds the durable lock (`IAC-RUN-LOCK-009`) | First apply on a fresh install guarded by the in-memory lock only | The table exists from bootstrap, before any apply (`RunRecordService.ts:1-6`), so the reason `RunService.ts:16-21` gives for skipping the durable lock ("table not deployed") does not hold; one name resolution for every reader keeps `iac-design.md` decision 4 true on a fresh install. |
| Lock shown across a restart | `iac.runs.get` reports `running` for any unexpired lock, durable or in memory, until cleared or expired (`IAC-RUN-LOCK-010`) | Report only in-memory locks; drop a durable lock on startup | The durable lock still blocks new applies after a restart, so showing the run as finished would contradict the refusal the operator then meets; the existing TTL and the confirmed clear are the recovery paths. |
| Lock expiry | 1 h TTL evaluated lazily | Heartbeat/renewal; DynamoDB TTL attribute | Bounds a crashed run's wedge without a background process (`RunService.ts:32-39`); alternatives `[inferred]`, none evidenced. |
| Persistence failure policy | `persist` best-effort, marker fail-closed | Both throw; both swallow | History must never fail a good run (`RunRecordService.ts:14-18`); the marker exists to block blind retries so it must not be skipped (`:392-438`). |
| Log storage | Inline at or below 350 KiB, else S3 | Always S3; always inline | Stays under DynamoDB's 400 KB item limit with headroom (`RunRecordService.ts:95-103`); always-S3 alternative `[inferred]`. |
| Run listing | Base-table partition for all, `status-index` GSI for status, kind client-side | Scan; a kind GSI | No scan and no new index at this run volume. All records share one partition key with a `startedAt#runId` sort key, so a newest-first query needs no scan; a status filter switches to the `status-index` GSI. A not-configured table resolves to an empty page. Kind is not indexed, so a kind-filtered page can render fewer rows than the page size; the cursor still pages correctly, and a kind GSI is revisited only if volume grows. |
| Renderer output path | `iac.runs.logs` replay+follow | Per-operation chunk bridges in preload | Reuses the service's buffering and survives reload; per-operation chunk bridges in preload would duplicate buffering the service already owns and lose reattach-after-reload. The per-op channels were kept in the controller anyway. |
| Run-detail log ladder | Local replay, then `logInline`, then presigned S3 URL | Always read from DynamoDB/S3 | A wiped `runsDir` degrades gracefully; only a secret-free presigned URL crosses the bridge, resolved server-side by a plain-invoke channel. |
| One plan per rollback | The plan `confirmRollback` already runs is the rollback's only plan; the ack returns its `planRunId` and the page adopts it (`IAC-RUN-RBK-010`) | Drop the in-service plan and let the renderer plan; keep both | Restore and plan stay one guarded unit under the `'rollback'` workspace guard (`IAC-RUN-RBK-006`, `IAC-RUN-RBK-007`), and the operator no longer sees an orphaned first plan stuck in `awaiting_approval`. |
| Rollback model | Restore as new head, then a normal tagged plan through all gates | Plan directly against the historic version; a `rollback` run kind | History stays append-only and the stale-config gate keeps working unchanged. Rolling back apply run `R` resolves the configuration version live before `R` from the complete version history, writes those bytes as a new head, and passes the new version id to the plan; planning directly against the historic version would leave head and applied state divergent and break the stale-config gate's invariant. A missing historic version fails the read before any write. `rolledBackFrom` is an optional field on the run record, so a rollback is an ordinary plan/apply pair with provenance and old records simply lack it. Restoring the head and then failing to plan leaves the head changed, which is accepted: the restore is a versioned, auditable write, the next plan picks it up, and the confirmation dialog states that rollback rewrites the head first. |
| Run detail lookup | `iac.runs.record` resolves one record by `runId` | Scan the newest 200 records of `iac.runs.list` client-side | A scan renders older runs as not found; a by-id read has no cutoff and reuses `getRecordByRunId`. |
| Confirmation tokens | Destroy and Pulumi lock-clear tokens share one `LockClearConfirmationGate` implementation and target binding (`IAC-RUN-DSTR-014`) | A hand-rolled single-use destroy token beside the gate | Same mint, supersede, expiry, binding and consume semantics for two guards; one implementation to keep correct (`.claude/rules/duplication.md`). |
| Destroy confirmation | Server-minted single-use token + typed phrase in UI | UI phrase only | The UI check is defence in depth, never the only barrier, because destroy is catastrophic if the gate regresses. The token gate lives in the service (single-use, expiring, minted server-side), so the renderer mints a token over IPC and submits the streaming destroy with it; the typed phrase is validated in the renderer before minting. |
| Applies that would break a running game | Refuse, naming the games to stop | Apply and document the interruption; stop the games automatically; ask for confirmation in the UI | The operator has to restart those games anyway, so stopping first costs nothing extra and picks the moment for them. Stopping a server from an apply could cost players unsaved progress. A confirmation would still let a removed game's apply fail part-way |
| Lock-clear discovery | Reactive, only after a `RunLockHeldError` refusal | Proactive `iac.runs.lockStatus` channel | Mirrors the Pulumi-lock banner precedent; proactive deferred: a status channel would show a wedged lock on page load, but adds a channel with no precedent, and an operator with a wedged lock sees nothing wrong until their next submission. The clear action is offered only for lock-held refusals, not for the in-process workspace guard, since the latter means this process is genuinely busy and there is nothing to clear. |
| Lock-clear token binding | Bound to the held `runId`, own 5 min TTL | Bound to "a lock exists"; share Pulumi's TTL constant | A delayed confirm must never clear a different run's lock; the two locks tune independently. Binding matters because between mint and confirm the original run could finish and a new legitimate run acquire the lock; a stale token then fails and requires a fresh mint. The clear itself reuses `releaseRun` unchanged, including its graceful degradation to TTL self-heal on a transient DynamoDB failure. Clearing a lock that still backs a live run in a different process would allow a second concurrent apply; the confirmation dialog names holder, kind and age to mitigate this, as the Pulumi-lock flow does. |
| Integration coverage of the gates | Not a goal: the tier-2 harness never runs the real `PulumiService`; the gate arithmetic and destroy token bookkeeping are covered by `PulumiService.apply.test.ts`, `PulumiService.destroy.test.ts` and `IAC-RUN-GATE-012` (lock ordering) | Run the real `PulumiService` inside the tier-2 harness (two specs asserting gate arithmetic and token bookkeeping through the controllers) | Such specs contradict `IAC-RUN-ITEST-001` and `IAC-RUN-ITEST-002`: the harness replaces `PulumiService` with a scriptable stub on purpose (no engine, no AWS), and the real behaviour is already unit-tested where it lives. Rejected rather than deferred: a real-engine-free `PulumiService` seam would duplicate the unit tests, not add coverage |
| Operator cancel channel | One `iac.run.cancel {runId}` channel resolving a modelled `cancelled` ack, firing the existing per-run `AbortController` | `iac.plan.cancel`, `iac.apply.cancel`, `iac.destroy.cancel` channels; a `stack.cancel()` call | `runId`s are unique across operations, so one channel needs no operation tag; the abort path already settles the record and releases the lock; `stack.cancel()` is reserved for confirmed lock clearing (`iac/engine` design, Cancellation) |
| Approver identity | Local OS username resolved server-side | Caller-supplied identity | An IPC caller cannot spoof the approver (`iac.controller.ts:1097-1099`). |

## Open Questions & Future Decisions

### Resolved

1. ✅ Rollback is restore-as-new-head plus one tagged plan, not a new run kind (Decisions & Alternatives: Rollback model, One plan per rollback).
2. ✅ Stuck run locks are recovered reactively, with a `runId`-bound confirmation token reusing `releaseRun` (Decisions & Alternatives: Lock-clear discovery, Lock-clear token binding).
3. ✅ Kind filtering stays client-side unless run volume grows (Decisions & Alternatives: Run listing).
4. ✅ `RunService` resolves the runs table through the same pre-apply fallback as `RunRecordService`, so the first apply on a fresh install holds the durable lock (`IAC-RUN-LOCK-009`; `iac-design.md`, decision 4).
5. ✅ `AwsRunRecordStore` round-trips `partialApply`, and the status-filtered `listRuns` query escapes `status` (`IAC-RUN-STORE-007`, `IAC-RUN-HIST-004`).
6. ✅ The destroy token runs on `LockClearConfirmationGate`, which has its own test (`IAC-RUN-DSTR-014`, `IAC-RUN-LCLR-008`).
7. ✅ The IaC page imports the approval window from `@hyveon/shared` (`IAC-RUN-APPR-006`).
8. ✅ Run detail resolves a record by id (`IAC-RUN-DETL-004`), and `iac.runs.get` reports a run held across a restart as running (`IAC-RUN-LOCK-010`).
9. ✅ The tier-2 harness stubs `PulumiService` by design; the gate and token behaviour is covered by unit tests, and real-`PulumiService` integration coverage is a documented non-goal.

### Deferred

1. Should `iac.rollback.confirm` stream its plan to the renderer, or should `iac.rollback.confirm.chunk` be removed (`iac.controller.ts:44-56`)?
2. The `iac.plan/apply/destroy` `.chunk`/`.end` sends have no subscriber (`hyveon-api.ts:2333-2339`). Remove them? The controller loops are already one helper; the matching chunk setup in `PulumiService` is still three near-identical blocks, owned by `iac/engine`.
3. Should destroy output pass through `redactEnvironmentValues` like preview and apply (`PulumiService.ts:1672`, `:2374` vs `:3102-3113`)? Whether destroy output carries env values is unobserved.
4. Should `getRecordByRunId` stop paging the whole partition with a filter (`AwsRunRecordStore.ts:232-252`)?
5. Should rollback confirm take the durable apply lock, as the rollback requirement's original "shared operation lock" wording implies, or is the in-process `operationInFlight` guard enough? Plan does not take it (`IAC-RUN-LOCK-007`).
6. `approveRun` rewrites the whole item unconditionally (`RunRecordService.ts`). Should it be a conditional update so a concurrent settlement or second approval cannot be overwritten?
7. Should `iac.output` drop its ignored `force` field (`iac.controller.ts:1076-1088`)?
8. Should `RunRecord` gain an initiator field for history (the original design left it open: only the lock carries an initiator today)?
9. Stale vocabulary to clean: issue number at `RunService.ts:3`, `.tfplan` in `runs.ts:310-315`, "HTTP layer ... 409" in `errors.ts:53-55`.

## References

- Arrow doc: `docs/arrows/iac/run.md`
- EARS specs: `docs/intent/iac/run/run-specs.md`
- Operator docs: `docs/docs/app/iac.md`, `docs/docs/components/management-app.md`, `docs/docs/components/integration-tests.md`
- Neighbouring leaf designs: `docs/intent/iac/engine/engine-design.md`, `docs/intent/iac/program/program-design.md`, `docs/intent/deployment-config/deployment-config-design.md`, `docs/intent/operator-app/ipc-bridge/ipc-bridge-design.md`, `docs/intent/operator-app/desktop-shell/desktop-shell-design.md`
