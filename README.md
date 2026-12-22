# @songfreedom/sse-client

English · [简体中文](https://github.com/hesetiema/sse-client/blob/main/README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/%40songfreedom%2Fsse-client)](https://www.npmjs.com/package/@songfreedom/sse-client)
[![license](https://img.shields.io/npm/l/%40songfreedom%2Fsse-client)](https://github.com/hesetiema/sse-client/blob/main/LICENSE)
[![minzip size](https://img.shields.io/bundlephobia/minzip/%40songfreedom%2Fsse-client)](https://bundlephobia.com/package/@songfreedom/sse-client)

A small, dependency-free Server-Sent Events (SSE) client for browsers and Node 18+:
uses `fetch` (so you can send POST bodies and auth headers), supports `for await`
reading that slows down automatically when your code can't keep up, reconnects with
`Last-Event-ID` resume, detects silent/stuck connections, and shares one connection
across components or tabs — great for both live dashboards and AI chat streaming.

```ts
import { SSEClient } from "@songfreedom/sse-client";

const client = new SSEClient({
  url: "/api/push/subscribe",
  request: {
    body: { topics: ["alarm"] },
    headers: () => ({ authorization: `Bearer ${getToken()}` }),
  },
  parse: (raw) => JSON.parse(raw),
});

client.on("ALARM", (alarm) => console.log(alarm.level));
```

## Why not `EventSource`?

| Option | Problem |
| --- | --- |
| Native `EventSource` | No custom headers (so no auth token), GET only, no request body, no control over reconnects |
| [`@microsoft/fetch-event-source`](https://github.com/Azure/fetch-event-source) | Effectively unmaintained (last npm release 2.0.1 in 2021). Non-2xx responses must be rejected by hand or it reconnects forever; fixed retry interval; does not keep `Last-Event-ID` |

The core client is about 8.3 kB min+gzip (about 10.6 kB for everything in the main entry).
It needs only `fetch` and `ReadableStream`.

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [Which API do I need?](#which-api-do-i-need)
- [Recipes](#recipes)
- [API reference](#api-reference)
  - [Consuming streams: push, pull & slow consumers](#consuming-streams-push-pull--slow-consumers)
- [Not losing events: gap vs resume](#not-losing-events-gap-vs-resume)
- [What the server must do](#what-the-server-must-do)
- [Examples and demo](#examples-and-demo)
- [Development](#development)

## Install

```bash
pnpm add @songfreedom/sse-client
# Vue entry: vue is an optional peer dependency
pnpm add @songfreedom/sse-client vue
# React entry: react is an optional peer dependency
pnpm add @songfreedom/sse-client react
```

Works in every evergreen browser, and in Node 18+ (SSR, tests).

| Import path | Contains |
| --- | --- |
| `@songfreedom/sse-client` | `SSEClient`, `presets`, sharing helpers, batcher, ring buffer, parser |
| `@songfreedom/sse-client/vue` | `useSSE`, `useSharedSSE` |
| `@songfreedom/sse-client/react` | `useSSE`, `useSharedSSE` |
| `@songfreedom/sse-client/multi-tab` | `createMultiTabSSE` (kept separate so it is not bundled unless used) |
| `@songfreedom/sse-client/testing` | `createMockSSEFetch` and test-only registry helpers |

## Quick start

### Plain TypeScript

```ts
import { SSEClient } from "@songfreedom/sse-client";

interface Events {
  ALARM: { level: "high" | "low"; deviceId: string };
  POINT: { objectId: string; value: string };
}

const client = new SSEClient<Events>({
  url: "/api/sse/subscribe",
  request: {
    body: { topics: ["alarm"] },
    headers: () => authHeaders(),    // re-read before every (re)connect
  },
  parse: (raw) => JSON.parse(raw),
  stream: { idleTimeout: 45_000 },   // server heartbeats every 15s
});

const off = client.on("ALARM", (alarm) => {
  console.log(alarm.deviceId);       // typed as Events["ALARM"]
});

// later
off();
client.close();
```

### Vue 3

```vue
<script setup lang="ts">
import { onUnmounted } from "vue";
import { useSSE } from "@songfreedom/sse-client/vue";

const { status, lastEvent, on, dispose } = useSSE<{ ALARM: { level: string } }>({
  url: "/api/push/alarm",
  request: { body: { topics: ["alarm"] } },
  parse: (raw) => JSON.parse(raw),
});

on("ALARM", (alarm) => console.log(alarm.level));
onUnmounted(dispose); // required, see below
</script>
```

- **Call `dispose()` yourself.** Automatic scope cleanup silently fails when the app and
  the library load different copies of Vue (common in micro-frontends such as qiankun),
  which leaks the connection.
- **Wait for data with `when`.** While `when()` returns false no request is sent, and
  `status` stays `idle`. Refs read inside `when` and a `body` factory are tracked:

  ```ts
  const { status } = useSSE({
    url: "/api/push",
    when: () => !!instanceId.value,
    request: { body: () => ({ instanceId: instanceId.value }) },
  });
  ```

- **Share a connection across components** with `useSharedSSE` (see [Vue](#vue)).

### React

```tsx
import { useSharedSSE } from "@songfreedom/sse-client/react";

function AlarmBadge({ tenantId }: { tenantId: string }) {
  const { status, lastEvent } = useSharedSSE({
    grace: 5_000, // stay connected 5s after unmount so route switches don't immediately reconnect
    enabled: Boolean(tenantId),
    subscription: {
      url: "/api/push/alarm",
      request: { body: { tenantId } },
      parse: JSON.parse,
    },
  });
  return <span>{status}: {JSON.stringify(lastEvent?.data)}</span>;
}
```

- Passing a new inline object on every render is fine: the library only reconnects when the actual subscription (`url`, `method`, `body`, etc.) changes.
- In React 18+ development mode (StrictMode), React mounts → unmounts → remounts components; keeping `grace` above `0` stops that from tearing down the connection. See [React](#react).

## Which API do I need?

Ask what is being duplicated: the consumer, the subscription, or the tab.

| Situation | Use |
| --- | --- |
| One consumer, fixed subscription | `new SSEClient(options)`, and `close()` when done |
| Several components sharing a connection (fixed or changing subscription) | `createSharedSSEClient()` |
| Vue / React component | `useSSE()` / `useSharedSSE()` from `/vue` or `/react` |
| Pull-based / backpressure stream | `for await (const msg of client)` or `client.messages({ overflowPolicy: "pause" })` |
| Same stream in **several tabs** | `createMultiTabSSE()` from `/multi-tab` |
| Many listeners in one tab, plus "what is the latest value?" | `client.fanout()` |
| Keep history or throttle repaints | `createRingBuffer()` + `createBatcher()` |
| Only observe (metrics, logging) | `client.use(plugin)` |

Easy mistakes:

- **Two different `overflowPolicy` options exist.** `limits.overflowPolicy` (`"close" | "drop"`)
  controls oversized *single SSE frames* at the parser layer; `client.messages({ overflowPolicy })`
  (`"drop-oldest" | "drop-newest" | "pause"`) controls *queue overflow* for a slow `for await`
  consumer.
- **Shared connections share one `parse`.** The share key covers `url`, `method`, `body`,
  `events`, `resume.dedupe` and `subscriptionKey`; whichever consumer creates the client first
  decides `parse`. If two consumers decode differently, give them different keys.
- **`body` factories are never called to derive a key.** Sharing, `resume.persist: true`, the
  React/Vue hooks and `multi-tab` need a stable subscription identity without running user code
  (async factories cannot be read synchronously, and signed payloads change every call). When
  `request.body` is a function, pass `subscriptionKey` (e.g. `floor:${floorId}`), or an explicit
  string `resume.persist` / `keyOf` / `channel`. Without one, key derivation throws a clear error
  instead of silently merging unrelated subscriptions (0.3.0 and earlier did invoke sync factories
  and collapsed async ones onto the same key).
- **`presets.reliable` enables `resume.persist: true`**, so combining it with a `body` factory
  also needs `subscriptionKey` (or a string `resume.persist`).
- **`grace` only delays closing when *nobody* is listening.** It keeps an idle connection open for a few seconds after the last `close()` / unmount (so quick route changes don't reconnect). Changing the subscription itself (like switching a filter) always reconnects right away, so debounce fast inputs like sliders.
- **`fanout()` keeps only the latest value per event**, not history.
- **A ring buffer holds the last N items, not the last N seconds.**
- **`multi-tab` needs Web Locks and `BroadcastChannel`.** Without them each tab simply opens
  its own connection (role `solo`). There is deliberately no fallback protocol.
- **A plugin runs once, at `use()`.** Its cleanup runs only on `close()`, not on every
  `stop()` / `start()`.

## Recipes

### Refresh the token on 401

401, 403 and 404 stop the client by default. A custom `retry` function sees every failure
and decides the delay itself:

```ts
new SSEClient({
  url,
  request: { headers: () => authHeaders() }, // picks up the new token on retry
  retry: async ({ error, attempt }) => {
    if (error?.status === 401) {
      await refreshToken();
      return 0;                              // retry now
    }
    return attempt > 5 ? false : Math.min(30_000, 500 * 2 ** attempt);
  },
});
```

### Recover after a possible gap

```ts
const client = new SSEClient({
  url,
  resume: { persist: true },                 // also survive a page reload
  hooks: {
    gap: async () => {
      const snapshot = await fetchSnapshot();
      render(snapshot);
      client.setResumePoint(snapshot.id);    // used by the next connection
    },
  },
});
```

Details in [Not losing events](#not-losing-events-gap-vs-resume).

### High-frequency data without freezing the page

```ts
const ring = createRingBuffer<Point>({ capacity: 2_000 });
const batcher = createBatcher({
  key: (p: Point) => p.deviceId,             // keep only the latest per device
  interval: 300,
  onFlush: (points) => { points.forEach((p) => ring.push(p)); redraw(ring.toArray()); },
});

const client = new SSEClient({ url, parse: JSON.parse, limits: { yieldEvery: 20 } });
client.on("POINT", (p) => batcher.push(p));
```

`yieldEvery` stops one huge chunk from blocking the main thread; the batcher limits how
often you write to state; the ring buffer caps memory. See
[`demo/consumers/point-board/`](https://github.com/hesetiema/sse-client/blob/main/demo/consumers/point-board/main.js).

### AI / LLM token streams (and ready-made presets)

```ts
import { SSEClient, presets } from "@songfreedom/sse-client";

const ac = new AbortController();
const client = new SSEClient(presets.llm({
  url: "/api/chat",
  request: {
    body: { prompt },
    headers: () => ({ authorization: `Bearer ${getToken()}` }),
  },
}));

// Read tokens one by one; if your UI is busy, reading pauses instead of piling up in memory.
// Call ac.abort() to stop generation cleanly.
for await (const msg of client.messages({
  signal: ac.signal,
  maxQueueSize: 64,
  overflowPolicy: "pause",
  closeOnReturn: true,
})) {
  appendToken(msg.data);
}
```

What `presets.llm` sets up for you automatically:

- Parses JSON payloads (and falls back to raw text if a message isn't JSON).
- Remembers the last `10,000` message IDs (`dedupe: true`) so a reconnect never prints the same token twice.
- Stops cleanly when the server sends `"[DONE]"` or closes the stream (`reconnectOnEnd: false`) instead of reconnecting forever.
- Retries up to 3 times (`500 ms` → `5 s`), with a `15s` connect timeout and a `60s` idle timeout, so a stuck model endpoint fails predictably.
- Need a freshly opened tab to replay an in-progress AI run from the beginning? Use [`createJoinClient`](#replaying-a-run-from-the-start).

Three built-in presets cover the most common cases — anything you pass always overrides the preset defaults (works with `new SSEClient()`, `createSharedSSEClient()`, `createMultiTabSSE()`, `useSSE()` and `useSharedSSE()`):

| Preset | Best for | Defaults |
| --- | --- | --- |
| `presets.telemetry(opts)` | IoT sensors / live dashboards (latest value matters most) | `jsonParse`, `dedupe: false`, `overflowPolicy: "drop"`, `yieldEvery: 50`, `connectTimeout: 10s`, `idleTimeout: 45s`, `reconnectOnEnd: true` |
| `presets.reliable(opts)` | Alarms / audit logs (no silent loss or duplicates) | `jsonParse`, `persist: true`, `dedupe: true`, `overflowPolicy: "close"`, `strictContentType: true`, `connectTimeout: 10s`, `idleTimeout: 45s`, `reconnectOnEnd: true` |
| `presets.llm(opts)` | AI / LLM word-by-word streaming | `jsonParse`, `dedupe: true`, `endSignal: "[DONE]"`, `reconnectOnEnd: false`, `retry: { max: 3, baseDelay: 500, maxDelay: 5s }`, `connectTimeout: 15s`, `idleTimeout: 60s` |

Presets merge grouped options shallowly: anything you pass overrides the same group's defaults, while
untouched fields stay. Pass `retry: () => false` to disable retries explicitly. `presets.reliable`
turns on `resume.persist: true`, so a `body` factory needs `subscriptionKey` (see the caveats above).

## API reference

### `new SSEClient(options)`

Only `url` is required. Options are grouped by what they affect.

| Option | Default | Description |
| --- | --- | --- |
| `url` | — | Request URL, including any gateway prefix and query string |
| `parse` | identity | Payload decoder. `jsonParse` (exported) falls back to the raw text when a frame is not JSON |
| `subscriptionKey` | — | Explicit subscription identity for `deriveShareKey` / `deriveResumeKey`. Required when `request.body` is a function; keep it stable and include whatever changes the subscription |
| `autoStart` | `true` | Connect in the constructor |
| **`request`** | | |
| `request.method` | `"POST"` | `"GET"` or `"POST"` |
| `request.body` | — | Sent as JSON; strings, `Blob` and `FormData` pass through. A sync or async function is re-evaluated before every (re)connect — keep it pure. Key derivation never calls it: add `subscriptionKey` when sharing / persisting / using hooks with a body function |
| `request.headers` | — | Object, or a (possibly async) function re-evaluated before every (re)connect |
| `request.credentials` | `"same-origin"` | Use `"include"` for cross-origin cookie auth |
| `request.fetch` | global `fetch` | Custom transport |
| **`resume`** | | |
| `resume.from` | — | `Last-Event-ID` for the first request |
| `resume.persist` | — | Keep the resume point across reloads. `true` derives a storage key (requires `subscriptionKey` if `body` is a function); a string is used as the key. Writes at most once per second |
| `resume.storage` | `sessionStorage` | Where `persist` writes; `null` disables it |
| `resume.dedupe` | `false` | Suppress events whose id was already delivered. `true` uses a bounded FIFO window of 10,000 ids; pass `{ maxSize }` to tune it (or `{ maxSize: Infinity }`). Turn on for token/log streams; leave off for latest-value streams |
| **`retry`** | | A function `(ctx) => ms \| false` replaces the knobs below |
| `retry.max` | `Infinity` | Maximum retries |
| `retry.baseDelay` | `1000` | First retry delay (ms) |
| `retry.maxDelay` | `30000` | Backoff ceiling (ms) |
| `retry.stableAfter` | `10000` | A connection that lived this long resets the retry count |
| **`stream`** | | |
| `stream.connectTimeout` | `0` (off) | Abort and retry if response headers do not arrive within this many ms (`SSEError.kind === "timeout"`) |
| `stream.idleTimeout` | `0` (off) | Reconnect if no bytes arrive for this long. Use ~3× the heartbeat interval |
| `stream.rotate` | `0` (off) | Reconnect on a schedule: `ms` or `{ interval, mode, timeout }`. `mode: "overlap"` opens the new connection before closing the old one (no gap) |
| `stream.pauseWhenHidden` | `false` | Disconnect while the tab is hidden |
| `stream.endSignal` | — | A `data` value meaning "finished", e.g. `"[DONE]"` |
| `stream.events` | — | Only deliver these event names |
| `stream.reconnectOnEnd` | `true` | Reconnect when the server ends the stream normally |
| `stream.strictContentType` | `true` | Reject responses that are not `text/event-stream` (catches HTML login pages) |
| **`limits`** | | |
| `limits.maxBufferSize` | 1 MB | Largest allowed single message (characters) |
| `limits.overflowPolicy` | `"close"` | Oversized message: `"close"` stops with a `protocol` error; `"drop"` skips it and reports a gap |
| `limits.yieldEvery` | `0` | Yield to the main thread every N events (1–500 is sensible) |
| **`hooks`** | | `open`, `message`, `status`, `error`, `close`, `gap`, `resume`, `handlerError` — same as the `onXxx()` methods |

**Properties:** `status` (`idle` · `connecting` · `open` · `reconnecting` · `closed`),
`closed`, `attempts`, `lastEventId`, `url`, `done` (a promise that resolves when the client
closes), and three counters — `dropped` (oversized messages skipped), `invalidIds` (ids
refused, see [ids](#ids-must-survive-the-round-trip)), `duplicates` (replays removed by
`dedupe`).

**Methods:**

| Method | Description |
| --- | --- |
| `on(event, handler)` | Subscribe to an event name (`"*"` for all); returns an unsubscribe function |
| `once(event, handler)` | Subscribe for one delivery |
| `onMessage` `onStatus` `onError` `onOpen` `onClose` `onGap` `onResume` | Lifecycle listeners (same as `hooks`) |
| `start()` | Connect. Safe to call right after `close()` |
| `close()` | Disconnect and stop reconnecting |
| `restart()` | Reconnect, keeping `lastEventId` |
| `setResumePoint(id)` | Set the `Last-Event-ID` for the **next** connection |
| `messages(options?)` / `[Symbol.asyncIterator]()` | Consume messages with `for await`. Options: `signal`, `maxQueueSize`, `overflowPolicy` (`"drop-oldest"` for telemetry, `"drop-newest"` to keep head of logs, `"pause"` to suspend `ReadableStream` reads and propagate TCP backpressure), `closeOnReturn` |
| `fanout()` | Broadcast one `"*"` listener to many consumers and keep the latest value per event so late-mounting components can render immediately (no history): `on()`, `latest(event)`, `latestAll()`, `count()`, `dispose()` |
| `use(plugin)` | `plugin(client)` runs now; a returned function runs on `close()` |

### Consuming streams: push, pull & slow consumers

Pick how you want to receive messages:

- **Push (callbacks):** `client.on(event, handler)` / `once()` / `onMessage()` — react immediately as events arrive. Good for alarms and live UIs.
- **Shared latest value (`fanout`):** `client.fanout()` listens once and forwards to many parts of the page, remembering the latest value of each event so components mounted later don't start blank (no history).
- **Pull (`for await`):** `for await (const msg of client)` or `client.messages(options)` — process messages one at a time in order. Good for AI token output and async tasks that may be slower than the server.

`client.messages(options)` accepts `signal` (`AbortSignal`), `maxQueueSize` (default `Infinity`), `overflowPolicy` (default `"drop-oldest"`), and `closeOnReturn` (default `false`, so `break`ing out of the loop won't close the connection for other listeners).

> **Backpressure caveats**
> - `maxQueueSize` defaults to `Infinity`: `"drop-oldest"` / `"drop-newest"` never drop anything and `"pause"` never engages until you set a finite cap.
> - `"pause"` stops reading the **whole client's** response stream, so every other listener and iterator on that client waits too. While paused the idle watchdog is suspended: if the consumer never drains or calls `return()`, the connection can stay open without heartbeat-timeout detection. Use a dedicated client when you need per-consumer backpressure, and make sure the loop exits or cancels via `signal`.
> - `for await` defaults to `closeOnReturn: false`: `break` / early `return()` only stops that iterator, not the shared connection. Pass `closeOnReturn: true` when the iterator owns the client.

If you set `maxQueueSize` and your code falls behind the server:

| `messages({ overflowPolicy })` | What happens | Best for |
| --- | --- | --- |
| `"drop-oldest"` *(default)* | Drops the oldest waiting message to keep room for new ones | Live sensors / charts where only the newest value matters |
| `"drop-newest"` | Ignores incoming messages until there's room | Logs / audits where you want to keep the earliest entries |
| `"pause"` | Pauses reading from the network until your loop catches up | AI token streams or anything that must not drop messages |

> Note: this is separate from `limits.overflowPolicy` (`"close" | "drop"`), which only applies when a *single SSE message* is bigger than `limits.maxBufferSize`.

### Errors

`SSEError.kind`:

| `kind` | Cause | Retried by default |
| --- | --- | --- |
| `http` | Non-2xx response (`error.status`) | Only 408, 425, 429, 5xx |
| `network` | DNS failure, reset connection… | Yes |
| `timeout` | `stream.connectTimeout` expired before response headers arrived | Yes |
| `heartbeat` | `idleTimeout` reached | Yes |
| `protocol` | Wrong content type, oversized message, unreadable body | No |
| `aborted` | Hidden tab, offline, manual close | No |
| `retry-exhausted` | `retry.max` reached | No |

If the response has a `Retry-After` header, `error.retryAfter` (ms) is set and the built-in
backoff waits that long (clamped to 200 ms … `retry.maxDelay`).

### Sharing connections

```ts
const sse = createSharedSSEClient({ grace: 5_000 });
sse.on("POINT", apply);                                // cleaned up on release(), kept across switches
watch(tenantId, (id) => sse.configure({ url, request: { body: { tenantId: id } } }), { immediate: true });
onScopeDispose(() => sse.release());
```

`createSharedSSEClient` handle:

| Call | Effect |
| --- | --- |
| `configure(options)` | Switch to the matching connection (reusing one if it exists). Same key → no-op |
| `configure()` | Stop consuming; the handle stays usable |
| `close()` | Detach and drop the reference; `configure` re-attaches later |
| `restart()` / `setResumePoint(id)` | Forwarded to the current connection |
| `on()` / `once()` / `onGap()` / `onResume()` | Listeners that survive switches and clean up on `release()` |
| `release()` | Final cleanup |

`sse.client` can change after a switch — read it each time instead of caching it, and
register `onGap` / `onResume` on the handle, not the client. Config: `grace` (ms to keep
an unused connection alive after the last `close()` so brief route changes don't reconnect,
default 0; does not apply to key switches), `keyOf` (default `deriveShareKey`), `create`.

`deriveShareKey(options)` builds a stable key from `url`, `method`, `body`, `events`,
`resume.dedupe` and `subscriptionKey`. Object keys are sorted; arrays are compared as sets.
It never invokes a `body` factory — pass `subscriptionKey` (or override `keyOf`) when `body`
is a function, otherwise it throws instead of merging unrelated subscriptions.

### Vue

| | `useSSE(options)` | `useSharedSSE(options)` |
| --- | --- | --- |
| Use for | One component, fixed subscription | Shared connection (fixed or changing subscription) |
| Options | Client options + `immediate`, `when` | `subscription: () => options \| null` (reactive), `when`, `grace`, `keyOf` |
| Returns | `status`, `lastEvent`, `error` (refs), `client`, `on`, `onGap`, `onResume`, `start`, `stop`, `restart`, `dispose` | Same, plus `key` (ref) and `configure()`; `client` may be `null` |

Neither keeps message history; combine with `createRingBuffer`. `stop()` keeps the
composable reusable, `dispose()` ends it. Returning `null` from `subscription` stops
consuming. (Vue uses `when` + `dispose()`; React uses `enabled` + effect cleanup. If a
Vue subscription has a `body` function and is shared or persisted, add `subscriptionKey`.)

```ts
const floor = ref("F1");
const { status, dispose } = useSharedSSE({
  grace: 5_000,
  subscription: () => ({ url: "/api/push", request: { body: { floorId: floor.value } } }),
});
onUnmounted(dispose);
```

### React

Import from `@songfreedom/sse-client/react` (`react >= 18` optional peer dependency):

| | `useSSE(options)` | `useSharedSSE(options)` |
| --- | --- | --- |
| Use for | One component, standalone connection | Shared connection across components (with `grace > 0`, keeps the connection alive briefly after unmount so route switches and React dev double-mounts don't reconnect) |
| Options | Client options + `enabled` | `subscription` (`SSEClientOptions \| null`), `enabled`, `grace`, `keyOf`, `create` |
| Returns | `status`, `lastEvent`, `error`, `client`, `on`, `onGap`, `onResume`, `start`, `stop`, `restart` | Same, plus `key` |

Inline option objects are keyed via `deriveShareKey`, so re-renders do not reconnect unless the subscription actually changes.

React rules that differ from the Vue entry (both export `useSSE` / `useSharedSSE`):

| | Vue (`/vue`) | React (`/react`) |
| --- | --- | --- |
| Gate | `when` (reactive value / getter) | `enabled` (boolean) |
| Shared subscription | `subscription: () => options \| null` | `subscription: options \| null` |
| Cleanup | `dispose()` (e.g. `onUnmounted`) | automatic on unmount |
| Stop consuming | `subscription()` returns `null` | `subscription={null}` or `enabled: false` |
| Changing subscription | reactive getter re-runs `configure()` | key fields in inline options trigger reconfigure |
| Listeners | `on` / `onGap` / `onResume` on the returned view | call them in `useEffect` and return the cleanup |
| Dev double-mount | — | `useSharedSSE` + `grace > 0` absorbs StrictMode |

- The gate is `enabled` (not `when`), and cleanup is automatic on unmount (not `dispose()`).
- Only key fields (`url`, `method`, `body`, `events`, `resume.dedupe`, `subscriptionKey`) reconfigure
  the connection. Other options (`parse`, `request.headers`, `retry`, `stream`, `limits`) are read
  when the client is created; remount or change the key to apply new values. `useSSE` forwards its
  `hooks` from the latest render; in `useSharedSSE`, `hooks` inside `subscription` are read when
  the shared client is created (or when its key changes).
- Call `on`, `onGap` and `onResume` from `useEffect` and return the unsubscribe function. Calling
  them during render adds a listener on every render and only cleans up on unmount.
- `body` as a function needs `subscriptionKey`; key derivation never invokes `body()`. The
  factory should read mutable state from a ref/store (it is created with the client), or put the
  changing value into `subscriptionKey` so the client is rebuilt.
- StrictMode development double-mount tears down and reopens `useSSE` (use `useSharedSSE` with
  `grace` when that matters).

```tsx
import { useEffect } from "react";
import { useSharedSSE } from "@songfreedom/sse-client/react";

function FloorPanel({ floorId }: { floorId: string }) {
  const { status, lastEvent, on } = useSharedSSE({
    grace: 5_000,
    enabled: Boolean(floorId),
    subscription: {
      url: "/api/push",
      subscriptionKey: `floor:${floorId}`,
      request: { body: () => ({ floorId }) },
      parse: JSON.parse,
    },
  });
  useEffect(() => on("ALARM", (alarm) => console.log(alarm)), [on]);
  return <div>{status}: {JSON.stringify(lastEvent?.data)}</div>;
}
```

### Multiple tabs

```ts
import { createMultiTabSSE } from "@songfreedom/sse-client/multi-tab";

const sse = createMultiTabSSE({ url: "/api/push", request: { body: { topics: ["iot"] } } });
sse.on("IOT", apply);              // fires in every tab, one connection in total
sse.onRole((role) => console.log(role)); // pending | leader | follower | solo
```

Tabs compete for a Web Lock (`navigator.locks`) so only one tab (the leader) connects
and relays messages to the others over `BroadcastChannel`. When the leader closes, the
next tab takes over from the last id it saw and reports a gap with `reason: "promote"`.
If either API is unavailable, each tab connects on its own (`solo`). Payloads must be
structured-cloneable (JSON is). `channel` overrides the default channel name (derived
with `deriveShareKey`; a body factory needs `subscriptionKey` or an explicit `channel`).

### Replaying a run from the start

`Last-Event-ID` can only say "continue after X". A freshly opened page needs "from the
beginning", so `createJoinClient` reads the run through a separate read-only `GET`, then
hands over to the live client:

```ts
const { done } = createJoinClient({ url: "/api/chat", join: { runId }, parse: JSON.parse });
live.setResumePoint(await done);   // last id of the replay ("" if the server sent none)
```

It sends `GET ?offset=-1&runId=…`, no body, no `Last-Event-ID`, never reconnects after
the end and never persists. `join.params` renames the query parameters,
`join.startOffset` changes `-1`, and `deriveJoinUrl(url, join)` only builds the URL.

### Building blocks

| Function | Purpose |
| --- | --- |
| `createBatcher({ key, onFlush, interval?, maxPending?, chunkSize?, leading? })` | Merge updates by key, flush the latest of each every `interval` ms (default 300). `maxPending` caps memory, `chunkSize` splits large flushes, `leading` delivers the first value of a quiet period immediately |
| `createRingBuffer({ capacity })` | Fixed-size history: `push`, `at`, `last`, `toArray`, `into(array)`, `clear`, `evicted` |
| `createSSEMessageStream({ parse })` | Standard `TransformStream`: bytes → `SSEMessage` |
| `createSSEParser({ onEvent })` | Low-level frame parser; call `feed(text)` |
| `jsonParse` | `JSON.parse` that keeps the raw text on failure |
| `isValidEventId(id)` | Whether an id survives the `Last-Event-ID` round trip |

### Testing

```ts
import { createMockSSEFetch } from "@songfreedom/sse-client/testing";

const mock = createMockSSEFetch({ script: [{ event: "ALARM", data: { level: "high" }, id: "1" }] });
const client = new SSEClient({ url: "/x", request: { fetch: mock.fetch } });
```

`script` can be a function of the attempt number, so reconnects, resume and hung gateways
(`hang: true`) can be reproduced without a server. `mock.calls` records every request.

### Types

```ts
interface SSEMessage<T = unknown> {
  id: string;          // inherited from the previous event when omitted
  event: string;       // "message" when the server sends no `event:` line
  data: T;             // parse() output
  raw: string;
  receivedAt: number;
}
```

`SSEGapInfo` is `{ reason, lastId, attempt }`; `SSEResumeInfo` is
`{ lastId, firstId, skipped, continuous, attempt }` (explained below).

### Migrating from 0.3

0.4.0 makes key derivation stop executing user code:

- `deriveShareKey` and `deriveResumeKey` no longer call `request.body` factories. If you use a
  `body` function together with sharing, `resume.persist: true`, React/Vue hooks or `multi-tab`,
  add `subscriptionKey` (or pass an explicit string key to `resume.persist` / `keyOf` / `channel`).
  Previously a sync factory influenced the key (and was re-run on every React render), while an
  async factory produced the same key as any other async factory, merging unrelated subscriptions.
- No other option shape changed. `presets` are additive; existing `body` functions keep working
  everywhere keys are not derived.

### Migrating from 0.2

0.3.0 removed the deprecated flat options and helpers: only the grouped shape remains.
Connection behaviour itself is unchanged.

| Removed | Use instead |
| --- | --- |
| `method`, `body`, `headers`, `credentials`, `fetch` | `request: { method, body, headers, credentials, fetch }` |
| `resumeFrom`, `persistKey`, `persistStorage` | `resume: { from, persist, storage }` |
| `idleTimeout`, `rotateInterval`, `rotateMode`, `rotateTimeout` | `stream: { idleTimeout, rotate: { interval, mode, timeout } }` |
| `pauseWhenHidden`, `endSignal`, `events`, `reconnectOnEnd`, `strictContentType` | the matching key under `stream` |
| `maxRetry`, `retryBaseDelay`, `retryMaxDelay`, `stableAfter` | `retry: { max, baseDelay, maxDelay, stableAfter }` |
| `maxBufferSize`, `overflowPolicy`, `yieldEvery` | `limits: { maxBufferSize, overflowPolicy, yieldEvery }` |
| `onOpen`, `onMessage`, `onStatus`, `onError`, `onClose`, `onResume`, `onHandlerError` | the matching key under `hooks` |
| `onSuspectGap` | `hooks: { gap }` or `client.onGap()` |
| `acquireSSEClient`, `SharedSSEHandle` | `createSharedSSEClient`, `SharedSSEClientHandle` |
| `useSharedSSEClient` | `createSharedSSEClient` (plain) or `useSharedSSE()` (Vue) |
| `useSSE({ shared })` | `useSharedSSE()` |

Upgrading straight from 0.1? `flags` and `onOverflow` were already removed in 0.2: put
query parameters in `url`, and watch `dropped` or `hooks.gap` with `reason: "drop"`.

## Not losing events: gap vs resume

| Signal | When | Use it to |
| --- | --- | --- |
| `hooks.gap` / `onGap` | Continuity **can't be proven** — once per incident | **Act**: refetch a snapshot, then `setResumePoint(snapshot.id)` |
| `hooks.resume` / `onResume` | First event after a request that sent `Last-Event-ID` | **Report**: logs and metrics |

`gap.reason` is one of: `reconnect` (a connection dropped), `resume` (tab or network came
back), `rotate` (`restart`-mode rotation), `drop` (an oversized message was skipped),
`promote` (another tab took over), `id` (the server sent an unusable id).

`resume` reports `skipped = firstId − lastId`: `1` is a clean continuation, `0` means the
server replayed the last event, more than `1` means events are missing (`continuous: false`).
If ids are not integers both fields are `undefined` — the client does not guess.

Two rules:

- **Heal from `gap`, not from `resume`.** `resume` fires on the first new event; refetching
  then would overwrite fresh data with an older snapshot.
- **`setResumePoint` affects the next connection only**, never the live one.

If the server sends no `id:` lines, there is nothing to resume from and neither signal fires
(except `drop`).

### Ids must survive the round trip

An id travels back in the `Last-Event-ID` header and possibly through `sessionStorage`. An
empty id, one containing `\r`, `\n` or `\0`, or one with leading/trailing spaces would come
back changed. The client therefore **refuses** such ids: the message is still delivered, but
the resume point stays where it was, `invalidIds` increases, and a gap with `reason: "id"` is
reported. `setResumePoint` and stored values go through the same check.

## What the server must do

**Transport**

- Respond with `Content-Type: text/event-stream`.
- Do not buffer or compress the stream: `proxy_buffering off; proxy_cache off; gzip off;`.
- Send a heartbeat comment (`: ping\n\n`) every 15–30 s; many load balancers drop silent
  connections after 60 s. Pair it with `idleTimeout`.

**Ids** — needed for resume to mean anything:

1. Use ids that pass `isValidEventId`.
2. One unique id per event.
3. Store the event **before** sending it. An id promises "everything up to here is
   saved"; otherwise a reconnecting client asks for an event that no longer exists.
4. Send events strictly *after* `Last-Event-ID`, or tell clients to enable `resume.dedupe`.

**Disconnect is not cancel.** Hidden tabs, offline periods and reloads close the request.
Keep the job running and logged; stop it only on an explicit cancel.

**Snapshots** (used after a gap) must return what is stored *now*, immediately — empty
rather than waiting for new data.

**Fresh pages** need a read-only replay route, e.g. `GET ?offset=-1&runId=…`, that does not
start a new job (see [`createJoinClient`](#replaying-a-run-from-the-start)).

## Examples and demo

- [`demo/consumers/`](https://github.com/hesetiema/sse-client/blob/main/demo/consumers/README.md) — four small apps: alarm center, point
  dashboard, multi-tab, Vue shared subscription.
- [`demo/`](https://github.com/hesetiema/sse-client/blob/main/demo/README.md) — a test server with 16 fault scenarios, Nginx configs
  (correct and broken), browser automation and a memory probe.

```bash
pnpm build && pnpm demo:server
# open http://127.0.0.1:8787/demo/index.html
```

## Development

```bash
pnpm install
pnpm test        # vitest
pnpm coverage    # with thresholds
pnpm typecheck
pnpm lint
pnpm build       # dist/
```

CI runs these on Node 18/20/22 plus a Linux `browser` job that starts the demo server and
Nginx, then runs `pnpm demo:smoke`, `pnpm demo:matrix` and `pnpm demo:consumers` in headless
Chrome/Chromium. See [`demo/README.md`](https://github.com/hesetiema/sse-client/blob/main/demo/README.md).

## License

[MIT](https://github.com/hesetiema/sse-client/blob/main/LICENSE)
