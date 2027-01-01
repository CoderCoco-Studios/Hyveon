---
parent: operator-app
prefix: APP-LOGS
---

# CloudWatch Log Viewer

## Context and Design Philosophy

Hyveon writes every game server's output to `/ecs/{game}-server` and every fixed Lambda's output to `/aws/lambda/{projectName}-{functionKey}`, both with a seven-day retention declared by the infra program (`app/packages/infra/src/logGroups.ts:4,38`).
Without this leaf, an operator reading those logs would have to leave the app for the AWS Console; closing that gap is the reason the Lambda half exists.
This leaf lets the operator read either kind of log group inside the app: a recent snapshot, a 2-second live tail, a pause buffer, and scroll-driven paging back through retention and forward again.
It deliberately offers no CloudWatch Insights queries or cross-group search, and no log retention, export or download UI.

The leaf owns:

- **The backend reader**: `LogsService` (`app/packages/desktop-main/src/services/LogsService.ts:156`), which talks to CloudWatch Logs directly for snapshots, paging and the Lambda tail, and delegates only the game tail to the `CloudProvider` (`LogsService.ts:199-208`).
- **The IPC surface**: `LogsController` with eight `@MessagePattern` handlers and the per-stream side-channel pump (`app/packages/desktop-main/src/controllers/logs.controller.ts:61,82,106,144,203,225,242,265,289`).
- **The addressable Lambda set**: `LambdaFunctionKey` / `LAMBDA_FUNCTION_KEYS` (`app/packages/shared/src/lambdaFunctionKey.ts:8,20`).
- **The renderer tail engine and its two pages**: `useLogTail` (`app/packages/web/src/hooks/use-log-tail.hook.ts:173`), the `LogTailView` shell (`web/src/components/log-tail-view.component.tsx:97`), `LogsPage` at `/logs` (`web/src/pages/logs.page.tsx:34`) and `InfrastructureLogsPage` at `/logs/infrastructure` (`web/src/pages/infrastructure-logs.page.tsx:42`).
- **Line rendering**: `LogLineList` / `HighlightedLine` (`web/src/components/log-line-display.component.tsx:52,99`) and the ANSI SGR parser (`web/src/lib/ansi.utils.ts:78,147`), which `iac/run` and `operator-app/diagnostics` also consume.

What it deliberately does not own:

- The game live-tail poll loop itself: `AwsCloudProvider.streamWorkloadLogs` (`app/packages/cloud-aws/src/AwsCloudProvider.ts:566-607`) belongs to `game-runtime/task-and-dns`.
- The log groups: declared by `iac/program` (`infra/src/logGroups.ts`, `infra/src/lambdas.ts`, `infra/src/ecs.ts`). This leaf only reads them and never creates, deletes or changes retention.
- `projectName`: read from `DeploymentConfigService.getTopLevelSettings()` (`LogsService.ts:597`), owned by `deployment-config`.
- The `window.hyveon.logs` bridge, `createBufferedStream`, and `SELF_BRIDGED_PATTERNS` (`app/packages/desktop-preload/src/preload.ts:229-260,451-469`; `desktop-main/src/ipc-main-bridge.ts:28-29`), owned by `operator-app/ipc-bridge`.
- The sidebar `Logs` group and the `/logs/infrastructure` route (`web/src/components/app-nav.component.tsx:48-49`, `web/src/app.component.tsx:102`), owned by `operator-app/desktop-shell`.
- The app's own winston log and the Settings diagnostics tail, owned by `operator-app/diagnostics`.

CLAUDE.md invariants that live here:

- **The desktop app has no HTTP transport.** Streams are pushed over `WebContents.send` side channels, not a socket or SSE endpoint (`logs.controller.ts:167-174`).
- **Secrets never reach the renderer.** Handlers log only `game` / `functionKey` identifiers on entry (`logs.controller.ts:66,87,111,208,230,247,271,294`), per `.claude/rules/logging.md` rule 1.
- **`@hyveon/shared`'s barrel stays free of new AWS SDK imports.** `lambdaFunctionKey.ts` is a pure type and array; all CloudWatch SDK use stays in `desktop-main` and `cloud-aws`.

## Log Sources and Group Resolution

| Source | Log group | Resolver | Group missing (`ResourceNotFoundException`) |
|---|---|---|---|
| Game server | `/ecs/{game}-server` | inline string (`LogsService.ts:279,354,392`; `AwsCloudProvider.ts:616`) | No `notFound` hook: snapshot folds it into `Error fetching logs for {game}: …`; paging rethrows (`LogsService.ts:259-262`) |
| Lambda | `/aws/lambda/{projectName}-{functionKey}` | `resolveLambdaLogGroup` (`LogsService.ts:594-604`) | Snapshot returns one `No log group for {key} yet …` line (`:633-636`); paging throws the same text (`:661-664,697-700`); tail yields it once and ends (`:757-760`) |

`resolveLambdaLogGroup` falls back to `DEPLOYMENT_CONFIG_DEFAULTS.projectName` both when the setting is unset and when the read itself fails, logging a `warn` in the second case (`LogsService.ts:595-602`).
This satisfies APP-LOGS-GROUP-002 to APP-LOGS-GROUP-004, but a failed config read silently points the viewer at the `hyveon-*` groups of what may be a differently named deployment.

`LambdaFunctionKey` covers five of the six Lambda packages; `efs-seeder` is excluded because it is per-game, not a single addressable function (`lambdaFunctionKey.ts:1-7`).
The union and `LAMBDA_FUNCTION_KEYS` are written out separately (`lambdaFunctionKey.ts:8-13,20-26`); the comment claims they "can never drift", but nothing derives one from the other, so adding a key to the union without the array would compile `[inferred]`.

A planned VPC flow-log view (not started) would add a third family on the same service: a flow-log resolver mirroring `resolveLambdaLogGroup` plus `getRecent/Older/Newer/streamFlowLogs`.
That would turn today's game/Lambda method pairs into triplets; the design choices behind it are in Decisions & Alternatives, "Planned VPC flow-log view".

## IPC Contract and Stream Lifecycle

| Channel | Payload | Returns | Error behaviour |
|---|---|---|---|
| `logs.get` | `{ game, limit = 50 }` | `{ game } & RecentLogsPage` (`logs.controller.ts:61-69`) | Never throws; failures arrive as a synthetic line |
| `logs.getOlder` | `{ game, beforeTimestamp, limit }` | `OlderLogsPage` `{ lines, atOldest }` | Service rethrows; controller logs `error` and rethrows (`:88-95`) |
| `logs.getNewer` | `{ game, afterTimestamp, limit, excludeEventIds }` | `NewerLogsPage` `{ lines, hasMore }` | Same as above (`:112-119`) |
| `logs.stream` | `game` | `{ streamId }`, then `logs.stream.<id>.chunk` / `.end` | Generator throw logged and sent as `.end { error }` (`:179-188`) |
| `logs.lambda.get` | `{ functionKey, limit = 50 }` | `RecentLogsPage` | Never throws |
| `logs.lambda.getOlder` / `getNewer` | as the game variants, keyed by `functionKey` | `OlderLogsPage` / `NewerLogsPage` | `:248-255,272-279` |
| `logs.lambda.stream` | `functionKey` | `{ streamId }`, then `logs.lambda.stream.<id>.*` | Same as `logs.stream` |

Every line from a snapshot or paging call is a `LogEventLine` `{ message, timestamp, eventId }` (`LogsService.ts:34-56`).
`GetLogEvents` returns no `eventId`, so one is synthesized as `${timestamp}:${message}` (`LogsService.ts:515-519`).
The snapshot path writes `${e.message ?? ''}` (`:326`) while the paging path writes raw `${e.message}` (`:519`), so a message-less event gets two different ids depending on which call delivered it.

The two streaming channels bypass the generic bridge because the handler must mint an id and push follow-up messages (`logs.controller.ts:20-27`).
`onModuleInit` registers both with `ipcMain.handle` only when `process.versions.electron` is set (`:35-51`).
`openStream` (`:144-197`) mints a `randomUUID` stream id, registers a one-shot `.cancel` listener that aborts its own `AbortController`, then fire-and-forgets a loop that forwards each yielded string as a `.chunk`, sends `.end {}` on normal completion or `AbortError`, sends `.end { error }` otherwise, and removes the cancel listener in `finally`.
It aborts and stops forwarding if the `WebContents` is destroyed mid-stream (`:173`).

Live chunks are `LogEventLine` values `{ message, timestamp, eventId }`, the same shape a snapshot or paged line carries.
The preload's `LogChunk` is an alias of `LogEventLine`; it is a different type from the provider-level `LogChunk { message, timestamp: Date }` in `@hyveon/shared`, which `LogsService.streamLogs` converts (timestamp to epoch ms, `eventId` from the shared `synthesizeEventId`).
The Lambda tail builds the same value from each event, and its synthesized informational and `[stream error]` lines are stamped with the current time.
So live-tailed lines order and de-duplicate against paged history by the same identity.

## Backend Fetch Model

### Snapshot

`getRecentFromLogGroup` reads only the single most recently written stream (`DescribeLogStreams` ordered by `LastEventTime`, `limit: 1`) and returns its last `limit` events oldest-first (`LogsService.ts:303-328`).
That matches the requirement to read the most recently written stream (APP-LOGS-SNAP-001).
For a game with an `https` Caddy sidecar, the sidecar logs into the same `/ecs/{game}-server` group under its own prefix (IAC-PROGRAM-ECS-007), so the snapshot may show only one container's lines while the live tail, which filters the whole group, interleaves both `[inferred]`.

### Failure contracts via `withLogGroup`

All six get/page methods run through `withLogGroup` (`LogsService.ts:237-264`), which takes a `kind`:

- `'recent'`: the exact `No log streams found for {label}.` error is returned verbatim as a synthetic line (`:256-257`); any other failure is logged by the per-method hook (`logger.error`, `:284,631`) and folded into `Error fetching logs for {label}: {String(err)}` (`:262`). This is the contract that a failed snapshot returns a single message rather than propagating a raw SDK error (APP-LOGS-SNAP-004).
- `'paging'`: any failure is normalized with `errMessage`, logged at `warn` (`:359,397,660,696`), and rethrown as a plain `Error` (`:261`).
- `notFound` intercepts `ResourceNotFoundException` ahead of both branches: the two recent-snapshot methods return the informational no-log-group line (APP-LOGS-SNAP-005), and the Lambda paging methods throw a plain `Error` with that message.

Synthetic lines carry `Date.now()` as their timestamp (`LogsService.ts:133-136`), so the renderer will later use a fabricated time as a paging boundary if the snapshot was a synthetic message.

### Paging across streams

`fetchAcrossStreams` (`LogsService.ts:466-546`) lists up to `MAX_STREAMS_SCANNED = 50` streams newest-first (`:148,558-582`), then calls `GetLogEvents` stream by stream until `limit` events are accumulated, sorts by timestamp, and trims to the `limit` closest to the boundary.
The TSDoc gives the reasoning (`:407-441`): `'older'` walks newest-to-oldest; `'newer'` walks oldest-to-newest because the events just after a forward boundary often sit in an older, rotated stream.
`excludeEventIds` is consumed as an occurrence-counted multiset so two genuinely distinct cross-stream events sharing one synthesized id are not both dropped (`:430-440,479-482,520-526`), and the per-stream `limit` over-fetches by the excluded count (`:504-507`).
`atOldest` is true only when the trimmed page is empty and stream listing was exhausted below the cap (`:539`), so a group with more than 50 streams never reports the beginning of retention.
`hasMore` is simply "the page filled `limit`" (`:532,544`).

### Two live tails

| Aspect | Game (`AwsCloudProvider.streamWorkloadLogs`) | Lambda (`LogsService.streamLambdaLogs`) |
|---|---|---|
| First `startTime` | `Date.now() - LOG_TAIL_LOOKBACK_MS` (30 s) | `Date.now() - LOG_TAIL_LOOKBACK_MS` (30 s) |
| Page size / paging | `limit: 100`, one call per poll (`:564`) | no limit, drains every `nextToken` with one `startTime` for all pages of a poll (`:739-754`) |
| Cursor advance | `ts + 1` (`:573-575`) | `max(ts)` (`:747-749`) |
| Dedupe key fallback | `` `${ts}-${msg}` `` (`:568`) | `` `${ts}:${msg}` `` (`:744`) |
| Abort | SDK `abortSignal` and `sleepInterruptible` | SDK `abortSignal` and `sleepInterruptible` |
| Poll error | `logger.error` then `[stream error] …` line | `logger.warn` with `functionKey` and log group, then `[stream error] …` line |
| Log group missing | one informational line, one `warn`, then keeps polling with a doubling delay (cap 30 s) | one informational line, then the stream ends |
| Infra not deployed | throws `WorkloadGuardError` before polling (`:554`) | n/a |

The Lambda tail's TSDoc says it copies the game loop's shape and cites a design decision for not sharing it (`LogsService.ts:705-713`); that decision argues only that Lambda naming should not enter the cloud-agnostic `CloudProvider` interface, not that the loops must differ.
Both tails start 30 s before the moment they began, so an event stamped just before the tail started but ingested after the snapshot still arrives, while older retained history is not re-delivered (APP-LOGS-TAIL-005); the overlap is absorbed by `eventId` de-duplication.
The Lambda tail prunes de-duplication ids older than its advancing `startTime`; the game tail's `seen` set grows for the life of a stream, bounded by the `ts + 1` cursor and the 100-event page `[inferred]`.
Both loops use the single `sleepInterruptible` helper in `@hyveon/shared`.

## Renderer Tail Engine

`useLogTail(target, api)` is a page-agnostic state machine over the `LogTailApi` shape `{ get, stream, getOlder, getNewer }` (`use-log-tail.hook.ts:49-62`).
`LogsPage` passes `window.hyveon.logs` directly (`logs.page.tsx:47`); `InfrastructureLogsPage` adapts `window.hyveon.logs.lambda` with `toLogTailApi` (`infrastructure-logs.page.tsx:19-32,45-48`).
Both fall back to `NO_HYVEON_LOG_TAIL_API` when the bridge is absent (`use-log-tail.hook.ts:77-82`).

### Modes and window

| State | Entered by | Live chunks go to | Leaves by |
|---|---|---|---|
| live | target change, `jumpToLatest` | `lines`, trimmed to the newest 300 (`:269-272`) | pause, or scroll near the top |
| paused (live) | Pause button (`:578-581`) | `bufferRef`, capped at 300, oldest dropped (`:261-266`) | Resume flushes the buffer into `lines` (`:586-594`) |
| historical | first `loadOlder` (`:391-402`) | `bufferRef`, same cap | only `jumpToLatest` (the button, or turning autoscroll on), which discards the buffer and re-fetches the snapshot (`:547-576`) |

`WINDOW_SIZE = 300` bounds the loaded window in both directions (`:7-16`): live appends evict from the top, `loadOlder` prepends and evicts from the bottom (`:413-416`), `loadNewer` appends and evicts from the top (`:485-488`).
Backward and forward pages are `PAGE_SIZE = 150` lines, half the window, so a page never evicts the lines the operator is reading.
A live line can arrive after one with a newer timestamp, so `loadOlder` orders the loaded lines by timestamp before evicting; every evicted line is then at or after the newest loaded timestamp, where forward paging resumes.
The page itself stays on top, because its first line is the next backward boundary: a late line sorted above it would make the next page skip the lines between them. A late line that the page also contains is not added twice.

### Scroll handling

`handleScroll` compares each scroll position with the previous one, because a scroll event alone does not say who moved the view: appending, evicting and clearing lines, and the engine's own jump to the bottom, all fire one.

- An upward move that ends above the bottom is the operator's. It turns autoscroll off however small it is, so the next line cannot pull the view back.
- A downward move that ends within 24 px of the bottom turns autoscroll back on in live mode, and triggers `loadNewer` in historical mode.
- An upward move that ends within 50 px of the top triggers `loadOlder`. Being near the top is not enough: a log that has only just begun to overflow is near its top and its bottom at once.

The jump to the bottom runs in a layout effect, in the same task as the commit that added the lines, so no scroll event can observe new lines before the view has followed them.
Chromium's scroll anchoring holds the operator's place when lines are added or evicted above the view, but not at offset 0, so after prepending an older page the engine measures how far the previous top row moved and scrolls by that amount.
Historical mode always has autoscroll off, and turning it on there runs `jumpToLatest`, since following new lines means being live.

On target change the hook clears all state, bumps `windowGenerationRef`, fetches the snapshot, then opens the stream; a snapshot failure shows `Could not load initial logs; trying live stream.` and opens the stream anyway (`:322-358`).
`windowGenerationRef` lets late `loadOlder` / `loadNewer` / `jumpToLatest` responses be dropped after a target switch or jump (`:249-257,406,482,565`).
The stream loop itself is not generation-checked: a stream ended with an error surfaces `Stream ended with error: …` only if it is still the current handle (`:290-300`), and nothing reopens an ended stream.

### Paging cursors

Backward paging uses the oldest loaded line's `timestamp`, else `oldestTimestampRef`, else `Date.now()` (`:403`).
Forward paging uses `deriveForwardCursor`: the newest loaded line's timestamp plus the event ids of every loaded line sharing it, or, with no loaded line, the moment historical mode was entered (`liveInterruptedAtRef`).
Every loaded line carries its CloudWatch `timestamp` and `eventId`, and the footer's `oldest {age}` measures the age of the oldest loaded event from that `timestamp`, not the time since it was received.
`NewerLogsPage.hasMore: false` sets `atNewest`, after which scrolling to the bottom issues no further `getNewer` call; `atNewest` clears when a backward page evicts from the bottom of the window and on a target change or `jumpToLatest`.
A newer page whose window bottom changed while it was in flight (an older page evicted from the bottom) is discarded without setting `atNewest`, because appending it would leave a missing span.
A live line is dropped when its `eventId` matches a loaded snapshot or paged line, since the 30 s tail lookback re-delivers recent events; live lines are never compared with each other, because two live lines sharing the synthesized id are distinct events and the service already de-duplicated them by the real CloudWatch id.
`hasNewer` stays `mode === 'historical'`: it drives the `Jump to latest` control, which with turning autoscroll on is the only way back to live and the signal that live lines are being held in the buffer, even once forward paging has caught up.
Each loaded line also carries a client-assigned numeric `id`, unique within the session and stable while the line stays in the window; it is the row key.
`jumpingToLatest` is returned (`:614`) but no view consumes it.

### View shell and rendering

`LogTailView` renders the header with `PollingIndicator` and `LiveBadge`, the page's picker slot, search, autoscroll toggle, pause button, error banner, `Loading older logs…` and `— Beginning of log retention —` markers, the list, `JumpToLatestButton`, and a footer with line count and pause-buffer count (`log-tail-view.component.tsx:133-216`).
`LiveBadge` reads `Historical` while in historical mode (taking precedence over `Paused`), `Paused` while paused in live mode, and `Live` otherwise; the footer's `buffered N` shows whenever lines are buffered, whether paused or historical.
With `mobileFilters` (game page only), the search input and autoscroll toggle mount in exactly one place: inline on a viewport at or above the `md` breakpoint (`useMediaQuery('(min-width: 768px)')`, which reports desktop where `matchMedia` is absent), or in the drawer below it while `filtersOpen`.
Search highlights matches with `<mark>` across ANSI segment boundaries and never filters lines (`log-line-display.component.tsx:18-31,52-90`); the placeholder says "Search visible buffer…" (`log-tail-view.component.tsx:60`).
ANSI parsing is per line, so colour state does not carry from one line to the next (`ansi.utils.ts:78`).
`LogLineList` keys each row by its entry's `id` and renders rows through a memoised `LogRow`, so prepending older lines keeps every existing row's DOM; callers passing plain strings (the Diagnostics panel) fall back to index keys.

The game page loads game names via `api.games()` (`logs.page.tsx:54`) and preselects a game passed in router state from a game card, falling back to the first game (`:41,59-61`).
The Lambda page defaults to `watchdog` and renders `LAMBDA_FUNCTION_KEYS` as `aria-pressed` buttons (`infrastructure-logs.page.tsx:43,60-70`).

## Decisions & Alternatives

| Decision | Chosen | Alternatives Considered | Rationale |
|---|---|---|---|
| Where Lambda log access lives | Methods on `LogsService`, building the group name inline | A `streamLambdaLogs` on the `CloudProvider` interface | Lambda log naming is AWS-specific and should not leak into the cloud-agnostic interface: `CloudProvider.streamWorkloadLogs` abstracts a game workload, and a `streamLambdaLogs` there would force every future provider to model AWS Lambda log-group naming. `LogsService` already talks to `CloudWatchLogsClient` directly for the same reason |
| How Lambdas are addressed | Fixed `LambdaFunctionKey` union of five suffixes | Runtime `ListFunctions` discovery | Set is fixed by the codebase; a union is compile-time checked at both ends of the IPC contract and needs no `ListFunctions` call, extra IAM permission or error path. A sixth Lambda needs a manual union update in `LogsService` and the picker, which the type safety outweighs |
| Sidebar placement | Always-expanded `Logs` group with `Game Logs` / `Infra Logs` children | Top-level `/logs/lambdas` item; a tab inside `/logs`; a section on `/iac` | Groups both log domains without generic collapsible-nav code; labels avoid colliding with the `Games` / `Infrastructure` links, which would give two same-named links, ambiguous to a screen reader and to locators keyed on accessible name. A tab inside `/logs` would crowd a single-purpose page; a section on `/iac` mixes in a page about provisioning (plan/apply), a different mental model from tailing logs |
| Routes | Keep `/logs` for games, add sibling `/logs/infrastructure` | `/logs/games` plus a redirect | Avoids breaking the bookmarked `/logs` URL, docs screenshots and external links; the symmetric form would need a redirect or a 404 on bare `/logs` |
| Lambda live view | 2 s `FilterLogEvents` poll tail | On-demand fetch only | Same interaction model as the game page; watchdog runs on a schedule every few minutes, so near-live tailing confirms a run just happened; only the selected function is polled, the same call volume as the game tail |
| Sharing the tail state machine | One `useLogTail` hook consumed by both pages | Parallel `useInfraLogTail` copy; a full shared presentational panel | A parallel copy satisfies "looks the same" but not "is the same" and would drift the first time either page's tail behavior changed, so extraction was chosen to keep one source of truth. It is a real refactor of the working `/logs` page, so `logs.page.test.tsx` served as a fixed regression gate that had to pass with zero edits. A shared presentational panel was first rejected as larger than needed because the two pickers differ; it now exists as `LogTailView`, and why it was later added is not recorded |
| Game live tail | Delegate to `CloudProvider.streamWorkloadLogs`; snapshot and paging call CloudWatch directly | All game reads through `CloudProvider` | Depending on the interface keeps the service swappable (`LogsService.ts:164-169`); why snapshot/paging bypass it is stated only for Lambdas (see "Where Lambda log access lives"), for games it is `[inferred]` historical |
| Lambda live tail | Separate loop in `LogsService` | Share the provider's loop | TSDoc cites the interface-boundary decision (`LogsService.ts:710`), which justifies that boundary, not a second loop; divergence appears unintended `[inferred]` |
| Event identity for paging | Synthesized `${timestamp}:${message ?? ''}` id from one helper shared by snapshot, paging and tail, multiset exclusion | `Set` exclusion; per-stream ids | `GetLogEvents` has no `eventId`; a `Set` would drop distinct same-content events across rotated streams (`LogsService.ts:430-440,515-519`) |
| Paging scan bound | Cap of 50 streams per call; `atOldest` only when the scan is exhaustive | Unbounded stream listing | Prevents one page call becoming unbounded CloudWatch requests on groups with years of task restarts (`LogsService.ts:138-147`) |
| Snapshot vs paging failure contract | Snapshot never throws (synthetic line); paging throws a plain `Error` | One contract for both | Snapshot contract is required by APP-LOGS-SNAP-002 to APP-LOGS-SNAP-004; paging throws so the hook can show `Could not load older logs: …` (`use-log-tail.hook.ts:417-420`) `[inferred]` |
| Missing Lambda log group in the tail | Yield one informational line and end the stream | Repeat `[stream error]` every poll | A missing group will not appear while the operator watches; repeating would flood the window (`LogsService.ts:715-721`) |
| Tail start boundary | `Date.now()` minus a fixed 30 s lookback (`LOG_TAIL_LOOKBACK_MS`, shared by both tails), with `eventId` de-duplication absorbing the overlap | Start at `Date.now()`; track ingestion time instead | CloudWatch `FilterLogEvents` filters on the event timestamp, so an event stamped before the tail started but ingested after the snapshot (Lambda ingestion lag is often seconds, plus the snapshot-to-first-poll delay and host clock skew) would never be shown. A larger window replays more snapshot history; 30 s covers typical lag. |
| Live-line de-duplication in the renderer | Compare a live line only with loaded snapshot and paged lines, by `eventId` | Compare against every loaded line; a multiset per id | The overlap the tail lookback creates is always with snapshot or paged lines. The synthesized id is `${timestamp}:${message}`, so two real events in the same millisecond share it; comparing live lines with each other would drop one. |
| Missing game log group in the tail | Yield one informational line, warn once, keep polling with a doubling delay capped at 30 s | End the stream as the Lambda tail does; repeat `[stream error]` every poll | A game's group appears only once its first task logs, so ending would strand a tail opened before the first start, while repeating the error floods the log every 2 s. |
| Stream transport | uuid-scoped `WebContents.send` side channels with a renderer `.cancel` | Single `invoke` reply | `invoke` returns one value only (`logs.controller.ts:167-169`) |
| Live chunk shape | The preload `LogChunk` is the same `LogEventLine` a snapshot or page carries, with the shared synthesized `eventId` | A bare string with the timestamp dropped; a `{ message, timestamp }` pair without an id | Live lines then order and de-duplicate against paged history by one identity, give the footer a real log age, and make the forward cursor and its exclusion list exact. The chunk reuses an existing type, so the stream START/end protocol is untouched |
| Newest-history state | A separate `atNewest` flag from `NewerLogsPage.hasMore: false`; `hasNewer` keeps meaning "historical mode" | Making `hasNewer` false once caught up | `Jump to latest` must stay while historical because live lines are buffered and jumping is the only exit; `atNewest` only stops redundant `getNewer` calls |
| Historical-mode indicator | `LiveBadge` reads `Historical` (over `Paused`) and the footer shows `buffered N` whenever lines are buffered | Keep the badge on `paused` alone | The view is not live in historical mode and live lines are held back, so both indicators must say so |
| Filter controls on mobile | Mount one pair, chosen by a `matchMedia` breakpoint hook | Keep both pairs mounted and hide one with CSS | A hidden pair still mounts duplicate inputs and duplicate accessible controls; `useMediaQuery` defaults to desktop where `matchMedia` is absent |
| Row key | A client-assigned per-line numeric `id` from the engine | `eventId`; array index | The synthesized `eventId` collides for identical same-timestamp events, which would duplicate React keys; the index re-renders every row when older lines are prepended |
| Viewport bound | 300-line window, 300-line buffer dropping oldest | Unbounded list; virtualized list | Bound keeps rendering cheap and eviction directional per mode (`use-log-tail.hook.ts:7-15`); the specific number is `[inferred]` |
| Page size | 150 lines, half the window | A full 300-line window; a larger window | A full-window page evicts every loaded line, so the view skips the whole page and there is nothing to anchor to. Half a window leaves 150 lines of overlap, more than any viewport shows |
| Telling operator scrolls from layout scrolls | Direction of movement between scroll events | Distance from the bottom alone; listening for wheel, touch, key and scrollbar input | Distance alone ignores small upward scrolls and misreads new lines as the operator leaving the bottom. Input listeners need one case per device and still miss scrollbar drags |
| Turning autoscroll on in historical mode | Jump to latest | Tick the box and wait for the operator to jump; disable the box | A ticked box that does not follow looks broken, and the operator has already said they want the newest lines |
| Search | Highlight-only over the loaded window | Filter lines; server-side `filterPattern` | `[inferred]`: keeps context around matches; server-side search was a non-goal |
| Planned VPC flow-log view (not started) | A VPC-level `aws.ec2.FlowLog` with `trafficType: 'ALL'` publishing to a CloudWatch Logs group named `/vpc/${projectName}-flow-logs`; `LogsService` gains a third thin resolver family; records are parsed as a pure transform over `LogEventLine.message` at the controller/renderer boundary; default UI filter is rejected-only; a boolean toggle `vpcFlowLogsEnabled` defaulting to enabled | Per-subnet flow logs; `REJECT`-only capture; an S3 destination; a new service class; retention days or traffic type as operator settings | One VPC-level resource covers every ENI, including ECS task ENIs, and survives subnet changes. `ALL` lets an accepted packet serve as a control case that separates "the network dropped it" from "the game process never answered", the ambiguity that motivated the view; the rejected-only default needs no second log group. CloudWatch matches every other log destination and reuses this leaf's client and paging primitives, whereas S3 would need a second read path. The `/vpc/` prefix cannot collide with a game or Lambda group, keeping the three families distinguishable. The paging engine already needs only a resolved group name, so a fourth thin wrapper beats a duplicated implementation, and keeping `LogsService` protocol-agnostic leaves pipe-delimited record parsing outside it. A boolean toggle matches the rule that a `DeploymentConfig` field exists because an operator needs to set it; retention stays never-expire like the other groups. Risks: CloudWatch bills ingestion per GB regardless of accept or reject, so docs must say so; AWS aggregates records over roughly a minute, so the view states that lag in its copy |

## Open Questions & Future Decisions

### Resolved

1. ✅ Lambda logs go through `LogsService`, not `CloudProvider`.
2. ✅ Lambdas are a fixed five-key union, `efs-seeder` excluded (`lambdaFunctionKey.ts:1-7`).
3. ✅ Both pages share one tail hook.
4. ✅ The log-level filter is gone; the shared tail state machine no longer carries one.

### Deferred

5. Should the game snapshot read across streams (or across containers) so `https` games with a Caddy sidecar show both containers (`LogsService.ts:304-315`)? Record the decision in the EARS either way.
7. `fetchAcrossStreams` throws `No log streams found in {logGroup}.` (`:475`), a different text from the one `withLogGroup` recognizes (`:256,313`). Harmless today on the paging path; should both use one message?
9. Should historical mode auto-return to live once forward paging catches up (`atNewest`)? Today only `jumpToLatest` leaves it.
11. Is `jumpingToLatest` meant to drive a loading state in the view (`use-log-tail.hook.ts:613`)? It has no consumer.
12. Should an ended or errored stream be reopened automatically (`use-log-tail.hook.ts:289-299`)?
13. Should the game tail's `seen` dedupe set be pruned the way the Lambda tail's is (`AwsCloudProvider.ts`)? Today it is bounded only by the `ts + 1` cursor and the 100-event page.
14. When the project-name read fails, should the Lambda viewer show an error instead of silently reading `hyveon-*` groups (`LogsService.ts:599-602`)?
15. Should `LAMBDA_FUNCTION_KEYS` derive the union (or vice versa) so the "can never drift" comment is enforced (`lambdaFunctionKey.ts:15-26`)?
16. Before a VPC flow-log view adds a third resolution family, should the game/Lambda method pairs collapse into one resolver-parameterized set (`LogsService.ts:277,352,385,624,653,684`)?
17. Stale and history-narrating comments: `fetchRange` (`LogsService.ts:518`), "Bug 1" (`:478`), "pre-extraction call sites" (`:218-219,232-233`), the class TSDoc and controller TSDoc that describe only `/ecs/{game}-server` (`:150-154`; `logs.controller.ts:11-15`), and `AwsCloudProvider.ts:39`.
18. Rendering debt: undeclared `--shadow-md` (`jump-to-latest-button.component.tsx:26`); `formatAge` duplicated by `formatAgo` in `polling-indicator.component.tsx:96-102`, which rounds where `formatAge` floors (`use-log-tail.hook.ts:137-145`).
19. Docs and CI say five Lambda *packages* where six exist (`docs/docs/components/management-app.md:14`, `.github/workflows/lint.yml:51`); the five-function wording in code and `docs/docs/app/index.md:111` is correct.
20. If a VPC flow-log view is built and its toggle is later switched off, should the flow-log group be deleted or retained? A group the infra program stops declaring is deleted on the next apply unless it is marked retain-on-delete, which would also need a retention requirement and a docs note for manual cleanup.
21. Sweep disagreement, resolved against the inventory: the `GameStatusProvider` comment in `infrastructure-logs.page.test.tsx:9-11` is accurate because `renderPage` wraps in it (`web/src/test-utils/render-page.utils.tsx:35`). No action unless the test helper changes.

## References

- Arrow doc: `docs/arrows/operator-app/infra-logs.md`
- EARS specs: `docs/intent/operator-app/infra-logs/infra-logs-specs.md`
- Docs pages: `docs/docs/app/logs.md`, `docs/docs/components/management-app.md` (LogsController row), `docs/docs/app/index.md`
- Neighbouring leaf docs: `docs/intent/operator-app/diagnostics/diagnostics-design.md` (consumes `LogLineList` and ANSI parsing); `docs/arrows/operator-app/ipc-bridge.md`, `docs/arrows/operator-app/desktop-shell.md`, and the `game-runtime/task-and-dns`, `iac/program`, `deployment-config` arrow docs (design docs not yet written)
