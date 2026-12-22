# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] — 2026-12-22

### Added

- React entry (`@songfreedom/sse-client/react`): `useSSE` (with an `enabled` gate) and
  `useSharedSSE` (`subscription`, `enabled`, `grace`, `keyOf`, `create`). Both clean up on
  unmount; `useSSE` forwards `hooks` to the latest render.
- `client.messages(options)` and `client[Symbol.asyncIterator]()` for `for await` consumption:
  `signal`, `maxQueueSize`, `overflowPolicy` (`"drop-oldest" | "drop-newest" | "pause"`) and
  `closeOnReturn`. `"pause"` suspends reading the response stream so backpressure reaches the
  transport.
- `presets` (`telemetry`, `reliable`, `llm`) that merge grouped defaults with caller options.
- `stream.connectTimeout`: abort and retry with `SSEError.kind === "timeout"` when response
  headers do not arrive in time.
- `resume.dedupe` accepts `{ maxSize }` for a bounded FIFO window (`DedupeOptions`; default
  10,000 ids).
- `SSEClientOptions.subscriptionKey`: explicit subscription identity for key derivation when
  `request.body` is a function.
- Async `request.body` factories are awaited on every (re)connect.

### Changed

- **Key derivation no longer invokes `request.body` factories.** `deriveShareKey` and
  `deriveResumeKey` treat a function body as opaque: with a body factory, pass
  `subscriptionKey` (or an explicit string `resume.persist` / `keyOf` / `channel`), otherwise
  they throw with a clear message. This prevents async factories from collapsing unrelated
  subscriptions onto one share/resume key, and prevents signed or timestamped factories from
  producing a new key on every render.
- React `useSSE` reads `open`, `close`, `gap`, `resume` and `handlerError` from the latest
  render instead of the mount-time closures.
- Coverage gates raised to 89% statements/lines, 90% branches and 93% functions; documentation
  covers the backpressure caveats, React/Vue differences and the 0.3 → 0.4 key-derivation
  migration.
- Documentation corrected: measured bundle sizes (~8.3 kB core, ~10.6 kB main entry) and the
  maintenance status of `@microsoft/fetch-event-source`.
- Extracted backpressure coordination into `BackpressureController` (`src/backpressure.ts`);
  `client.messages()` no longer uses a typed internal field cast.
- Added real `react-dom` + jsdom integration tests (inline re-renders, key switch, `enabled`
  gate, StrictMode double-mount with shared `grace`, cleanup), preset merge branch tests, and
  raised coverage floors to 90% statements/lines, 92% branches and 93% functions.
- Added `llms.txt` (compact API map for coding agents) and `AGENTS.md` (maintainer invariants,
  checks and publishing checklist); added Vue vs React comparison tables to both READMEs.
- Browser demo scripts now discover Chrome / Edge / Chromium across Windows, macOS and Linux
  (`CHROME_PATH` / `EDGE_PATH` overrides); CI runs the headless demo smoke, 20-scenario browser
  matrix and consumer examples in a dedicated Linux browser job with Nginx.

### Fixed

- `deriveShareKey` / `deriveResumeKey` no longer produce the same key for any two async body
  factories, and no longer execute side-effectful factories during render or constructor key
  calculation.

## [0.3.0] — 2026-12-21

Breaking API cleanup and internal modularisation.

### Removed

- Removed all `@deprecated` flat option aliases from `SSEClientOptions`; use the grouped
  options (`request`, `resume`, `retry`, `stream`, `limits`, `hooks`).
- Removed deprecated helpers and aliases: `acquireSSEClient`, `SharedSSEHandle`,
  `useSharedSSEClient`, `onSuspectGap`, and `useSSE({ shared })`. Use
  `createSharedSSEClient`, `onGap` / `hooks.gap`, and `useSharedSSE` instead.

### Changed

- Internal refactor of `SSEClient` into focused modules: `ConnectionState` (explicit status
  and single `AbortCause` slot), `Transport` (HTTP request/response validation and body
  pumping), `RetryController`, `ResumeCursor`, `Lifecycle`, `Watchdog`, and `StreamBus` /
  `Emitter`.
- `createMultiTabSSE` and `createSharedSSEClient` now share the `StreamSubscriptions` /
  `ConnectionSubscriptions` interfaces and `StreamBus` delivery semantics with `SSEClient`.
- Extracted `createVueScope` in `vue.ts` so `useSSE` and `useSharedSSE` share ref,
  subscription tracking, and teardown logic; removed `useSharedSSEImpl`.
- Switched `share.test.ts` and `vue.test.ts` off white-box `.bus.dispatch` calls and added
  unit tests for `emitter`, `state`, `retry`, `cursor`, `watchdog`, and `decode`.

### Fixed

- Suspending a client while an idle timeout or rotation fires no longer leaves a stale flag
  that could be misread on the next attempt; `suspend` now takes precedence in the single
  `AbortCause` slot.
- Discarding an overlap-rotation candidate clears only the `handover` cause instead of
  clearing unrelated abort causes.
- `createMultiTabSSE` now forwards the `error` argument to `onClose` listeners and the
  `attempt` count to `onError` listeners on both the leader and follower tabs.

## [0.2.1] — 2026-12-20

Safer resume points, and a way for a freshly opened page to replay a run from the start.

### Added

- `isValidEventId(id)`: an id must be non-empty, free of `\r`/`\n`/`\0`, and free of
  leading/trailing whitespace to survive the `Last-Event-ID` round trip. Exported so a
  server and its tests use the same rule.
- Inbound ids are validated **before** they are accepted. An unmatchable id no longer
  advances the resume point: the message is still delivered under the previous id, the
  event is counted in `invalidIds`, and `hooks.gap` reports it once with `reason: "id"`.
  The report has its own slot, so a contract violation early in the stream cannot mask the
  `reconnect` gap that follows it.
- `resume.dedupe`: suppress events whose id was already delivered, across reconnects. Off by
  default — the client reports inclusive replays through `hooks.resume` (`skipped === 0`)
  instead of dropping them. Counted in `duplicates`.
- `createJoinClient()` / `deriveJoinUrl()` / `JOIN_START_OFFSET`: a read-only `GET` replay of
  a run from its first event, for a new tab or a reload. It sends no `Last-Event-ID`, does not
  reconnect past the end, and resolves `done` with the tail id to hand to `setResumePoint`.
- README: a "What the server must do" section — unique ids, store before sending,
  disconnect ≠ cancel, the read-only replay route, and snapshot semantics.
- `createSharedSSEClient` (renamed from `useSharedSSEClient`), plus `once()`, `restart()`,
  `setResumePoint()` and `onGap()` on the shared handle.
- `onGap()` on `SSEClient`, `createSharedSSEClient`, `createMultiTabSSE`, `useSSE` and
  `useSharedSSE` (plus `onResume()` on `useSSE` / `useSharedSSE` and `once()` on
  `createMultiTabSSE`).

### Changed

- `setResumePoint(id)` refuses an id that cannot be echoed back (keeping the previous point
  and counting it) instead of installing it and breaking the next connection.
- A resume point restored from storage through the same check: a poisoned
  `sessionStorage` entry is dropped rather than reused on every reconnect.
- Documentation rewritten to be shorter and task-oriented: install, quick start, a
  "which API" table, recipes (401 refresh, gap recovery, high-frequency data, token
  streams), then the reference. The data-pipeline overview was removed as out of scope.

### Deprecated

- `acquireSSEClient`: use `createSharedSSEClient` instead — it manages listener cleanup on
  `release()` and covers both fixed and changing subscriptions.
- `useSharedSSEClient`: renamed to `createSharedSSEClient` to avoid confusion with Vue
  composables.
- `onSuspectGap`: renamed to `onGap` to match `hooks.gap`.
- `useSSE({ shared })`: use `useSharedSSE` when sharing connections across Vue components.

### Fixed

- `createMultiTabSSE` now reads the grouped `resume.from` option into `lastEventId`,
  derives its default channel name via `deriveShareKey` (`url`, `method`, `body`, `events`,
  `resume.dedupe`) so tabs with different POST bodies on the same URL do not collide, and
  clears `resumeHandlers` on `close()`.
- `deriveResumeKey` now shares deterministic key serialization with `deriveShareKey`
  (sorting object keys and resolving `body` factories).

## [0.2.0] — 2026-10-27

Options grouped into six sections instead of 38 top-level fields; sharing helpers moved
to explicit entry points.

### Added

- `client.fanout()`: one `"*"` subscription behind many consumers, each with its own
  unsubscribe, plus a latest-payload snapshot per event name.
- `client.use(plugin)`: cross-cutting behaviour (metrics, logging, gap accounting) attached
  once; a returned function runs on close.
- `body` accepts a factory, re-evaluated before every (re)connect, so a subscription can
  follow reactive filters without rebuilding the client.
- `credentials` (defaults to `"same-origin"`).
- Readiness gate `when` for `useSSE` / `useSharedSSE`: no request is issued while it
  returns false, and the connection is released when it shuts.
- `@songfreedom/sse-client/testing`: `createMockSSEFetch` drives reconnects, resume, hung
  gateways and rotation in-process, without a server or a test runner dependency.
- `demo/consumers-check.mjs` (`pnpm demo:consumers`): drives the four consumer examples in a
  real browser — leader/follower split and takeover, F5 resume, 401 self-heal, tenant switch,
  ring buffer under pressure, and a config edit landing as a rebuild / new share key. These
  pages had no automated coverage before.
- The consumer example pages can be driven from the browser: a shared config panel
  (`demo/consumers/shared/panel.js`) exposes scenario, interval, `idleTimeout`,
  `yieldEvery` and friends, applies edits after 300ms by rebuilding the connection, and
  keeps the values in `sessionStorage`.
- `demo/browser-matrix.mjs` now covers every fault scenario in `demo/server.mjs`: 11 → 20
  cases, adding heartbeat + `idleTimeout`, the `retry:` field, an unterminated event hitting
  the buffer cap, slow headers, `200 + text/html`, `500` backoff exhaustion, terminal `401`
  and the `accel` upstream escape hatch.

### Changed

- `deriveShareKey` resolves a `body` factory, so two filter values never share a connection
  by accident.
- A plugin that throws is reported through `onHandlerError` like any other callback;
  `console.error` remains the fallback when no handler is configured.
- `useSSE({ when })` reports `idle` while the gate is shut instead of `closed`, matching
  the shared flavour — a pause is not the end of the stream.
- Options are grouped by what they affect — `request`, `resume`, `retry`, `stream`,
  `limits`, `hooks` — instead of 38 top-level fields. The flat spelling still works
  (deprecated, one minor version) and a grouped value wins when both are set, so adoption
  can be incremental per call site.
- `createMultiTabSSE` is only importable from `./multi-tab`. Re-exporting it from `.` put
  the election and relay code in every bundle, including the ones that never share across
  tabs.
- The shared-registry helpers (`getSharedSSEClients`, `getSharedSSEClientCount`,
  `closeAllSharedSSEClients`) moved from `.` to `./testing`: they exist for tests and
  teardown, not for application code.
- Documentation is organised by decision instead of by API: a selection table for every way in
  (with what each one costs), a one-page continuity model that separates
  `hooks.gap` from `hooks.resume`, and a "use when / not for" line on every recipe.

### Removed

- `flags`: put the query string into `url` instead. It was only appended to the request
  and folded into the share key, so nothing else changes.
- `onOverflow` (the option, the method, and the same member on `useSharedSSEClient` and
  `createMultiTabSSE`). A dropped message is a continuity problem: it is reported through
  `hooks.gap` / `onSuspectGap` with `reason: "drop"`, and `dropped` keeps the count.

### Fixed

- The browser matrix's `silent` case returned an interpolated string where a boolean was
  expected, so it could never fail; it now asserts the `heartbeat` error and a retry.
- The mock wrote a multi-line payload as one `data:` line, ending the field early and
  dropping the rest.
- The mock lost custom headers when they were passed as a `Headers` instance or tuples,
  and kept a cancelled stream's controller alive.

## [0.1.4] — 2026-10-27

Reconnects now report whether any events were missed.

### Added

- **Resume verification**: `onResume` / `SSEResumeInfo` report how far the new stream
  jumped after a reconnect (`lastId`, `firstId`, `skipped`, `continuous`). `skipped` and
  `continuous` stay `undefined` for opaque ids instead of guessing an order the spec
  never promised.
- **Gap signal**: `onSuspectGap` / `SSEGapInfo` / `SSEGapReason` fire once per episode when
  the client cannot prove continuity (`reconnect`, `resume`, `rotate`, `drop`, `promote`).
- **Cross-reload resume**: `resumeFrom` seeds the first `Last-Event-ID`; `persistKey` /
  `persistStorage` keep `lastEventId` in storage (throttled to 1/s, flushed on close and
  `pagehide`).
- **Gap-free rotation**: `rotateMode: "overlap"` opens the replacement while the current
  stream keeps flowing and takes it over only once it is accepted; `rotateTimeout` bounds
  the wait. A rejected candidate is reported through `onError` and leaves the running
  connection untouched.
- `setResumePoint(id)` replaces the resume point used by the **next** connection, so an
  `onSuspectGap` handler can heal the gap without desynchronising the live parser.
- **`Retry-After` support**: an `http` error carries `retryAfter` (ms), and the built-in
  backoff uses it — clamped between 200ms and `retryMaxDelay` — instead of the exponential
  curve. Custom `retry` policies can read the same field.
- **New `./multi-tab` entry**: `createMultiTabSSE` elects one leader tab (Web Locks by
  default), relays events over `BroadcastChannel`, reports `onRole`, and emits
  `reason: "promote"` when a follower takes over with a resume point it did not own.
- **Shared connections**: `acquireSSEClient`, `useSharedSSEClient` (re-configurable
  handle with reference counting and an optional `grace`), `deriveShareKey`,
  `getSharedSSEClients`, `getSharedSSEClientCount`, `closeAllSharedSSEClients`.
- **Vue adapters**: `useSSE` (with `shared` mode) and `useSharedSSE` (reactive
  `subscription` getter), both with explicit `dispose()`.
- **Building blocks**: `createRingBuffer` for fixed-capacity history, `jsonParse` for a
  decoder that keeps unparsable frames, `deriveResumeKey` / `RESUME_KEY_PREFIX`.

### Changed

- `useSharedSSEClient` returns a handle whose `configure()` can move a consumer to another
  subscription without cutting peers off, and whose listeners are re-attached whenever the
  underlying client changes.
- `SSEClient.on()` keeps payload types inferred from the event map, including `on("*")`.

### Fixed

- `start()` called while a `close()` is still unwinding now queues itself, so
  `stop(); start();` in the same tick actually reconnects instead of doing nothing.

## [0.1.3] — 2026-10-26

### Added

- `yieldEvery`: parse at most N events per task, then yield to the event loop, so a burst
  no longer blocks input and paint.
- `maxBufferSize` and `overflowPolicy: "close" | "drop"`: an oversized message either ends
  the stream with a terminal `protocol` error or is discarded while streaming continues
  (`dropped` counts them).
- Bounded batching window in `createBatcher`.

### Fixed

- Resumed clients reconnected after a suspend instead of staying suspended.
- `restart()` issued while the previous read loop was still unwinding is honoured.

## [0.1.2] — 2026-10-23

### Changed

- Repository metadata points at GitHub; publish flow documented.

## [0.1.0] — 2026-10-23

### Added

- First release: `fetch`-based SSE transport, typed event routing, reconnect with
  `Last-Event-ID` resume, idle watchdog, scheduled rotation, pluggable retry policy and
  the optional Vue 3 entry point.

[Unreleased]: https://github.com/hesetiema/sse-client/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/hesetiema/sse-client/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/hesetiema/sse-client/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/hesetiema/sse-client/compare/v0.1.4...v0.2.0
[0.1.4]: https://github.com/hesetiema/sse-client/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/hesetiema/sse-client/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/hesetiema/sse-client/compare/v0.1.0...v0.1.2
[0.1.0]: https://github.com/hesetiema/sse-client/releases/tag/v0.1.0
