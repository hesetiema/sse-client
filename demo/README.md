# Integration demo

English · [简体中文](./README.zh-CN.md)

Unit tests use mocks. This folder checks the client against the real thing: a real
browser, a real Nginx and a real streaming server.

| File | Purpose |
| --- | --- |
| `server.mjs` | Dependency-free SSE server on `127.0.0.1:8787`: Bearer auth, `Last-Event-ID` resume, 16 scenarios |
| `index.html` + `main.js` | Browser console: pick endpoint and scenario, tweak every client option, watch memory. EN / 中文 |
| `smoke.mjs` | Headless check of direct, gateway and resume paths; exit code for CI |
| `browser-discovery.mjs` | Finds Chrome / Edge / Chromium across Windows, macOS and Linux (`CHROME_PATH` / `EDGE_PATH` override, `DEMO_BROWSERS` filters) |
| `browser-matrix.mjs` | Drives real Chrome / Edge through 20 scenarios (CDP, no Playwright) |
| `consumers-check.mjs` | Drives the four [consumer examples](./consumers/README.md) in Chrome / Edge |
| `memory-probe.mjs` | Floods the stream and measures heap before and after GC |
| `nginx.conf` / `nginx.docker.conf` | Gateway on 8081 (correct) and 8082 (deliberately broken) |

## Quick start

```bash
pnpm build          # the pages import dist/
pnpm demo:server
```

Open <http://127.0.0.1:8787/demo/index.html> and click **Connect**. Only testing the server
with curl? Skip `pnpm build`.

## Which check for which concern

| Concern | Run |
| --- | --- |
| No alarm may be lost (resume) | `pnpm demo:smoke` — resumes from `Last-Event-ID: 5` and expects id 6 |
| Is my gateway configured right? | `pnpm demo:smoke` with Nginx running — compares 8081 and 8082 |
| Background tabs, flaky networks | `pnpm demo:matrix` |
| Memory under high-frequency data | `pnpm demo:memory` |
| Page stalls on large bursts | `pnpm demo:memory --handler=1 --yield=20` |
| Token expiry | Console: scenario `error401` + "Refresh token on 401, then retry" |

## Nginx

Docker (easiest on Windows):

```bash
HOST=0.0.0.0 pnpm demo:server        # PowerShell: $env:HOST='0.0.0.0'; pnpm demo:server
docker run --rm -p 8081:8081 -p 8082:8082 \
  -v "${PWD}/demo/nginx.docker.conf:/etc/nginx/nginx.conf:ro" nginx:alpine
```

Mount it as `/etc/nginx/nginx.conf` — it is a full config, and `conf.d/` rejects it.

Local Nginx, from the repo root: `nginx -p demo -c nginx.conf` (add `-s stop` to stop).

| Endpoint | Behaviour |
| --- | --- |
| `:8787` | Direct, no gateway — the baseline |
| `:8081` | `proxy_buffering off`, `gzip off` — should match the baseline |
| `:8082` | Connects, but nothing arrives |

8082 combines three common mistakes, each of which can stall SSE:

1. `proxy_http_version 1.0` — the gateway can only flush when its buffer is full;
2. `proxy_buffering on` with large buffers;
3. `gzip on` for `text/event-stream` — compression buffers too.

On nginx 1.29, `proxy_buffering on` alone still lets small frames through, which is why
the three are combined. To test the gzip path with curl, add `--compressed`.

## Scenarios

Pass `?scenario=<name>` to `/subscribe`, or pick it in the console.

| Scenario | What should happen | Tests |
| --- | --- | --- |
| `normal` | Events at each interval, increasing ids, intact UTF-8 | Basic streaming |
| `chunked` | Each frame split into 3 writes, mid-character; still clean | Streaming decoder |
| `heartbeat` | Only heartbeats: `idleTimeout=1000` reconnects, `6000` stays open | Heartbeat vs watchdog |
| `silent` | Nothing at all: `idleTimeout=3000` reconnects after 3 s | Dead connections |
| `end` | Server ends the stream: reconnects, or `closed` if `reconnectOnEnd` is off | `reconnectOnEnd` |
| `done` | `data: [DONE]` closes cleanly | `endSignal` |
| `retry-field` | Reconnects about 2 s after the drop | Server `retry:` |
| `huge` | A 2 MB message: `protocol` error; with "Drop oversized messages instead of closing" only that message is lost | `maxBufferSize`, `overflowPolicy` |
| `no-blank-line` | An event that never ends: `protocol` error past 1 MB | Buffer cap |
| `slow` | Headers arrive after 3 s | Slow handshake |
| `accel` | Sends `X-Accel-Buffering: no`, which un-breaks 8082 | Upstream override |
| `html` | 200 with `text/html`: `protocol` error, one request only | Gateway login page |
| `error500` | Backoff, then `closed` when the console's `maxRetry` is used up | Backoff, retry limit |
| `error401` | One request, then `closed`; heals with "Refresh token on 401, then retry" | Terminal errors, `retry` |
| `flood` | `burst` events every `interval`, sustained | Long-lived high load |
| `burst` | `burst` events (default 2000 ≈ 400 KB) in one write | One large chunk |

## Automated checks

```bash
pnpm build && pnpm demo:smoke        # PASS/FAIL + exit code

# needs the server (and Nginx, for the gateway cases) running
pnpm demo:matrix                     # Chrome + Edge, 20 scenarios each
pnpm demo:matrix --only=edge
pnpm demo:consumers                  # the four consumer pages
node demo/browser-matrix.mjs --shots=D:\shots   # screenshots (default %TEMP%\sse-matrix)
```

Each matrix case asserts the "What should happen" column above, plus offline recovery,
background suspend/resume and a client created while the tab is hidden. `consumers-check`
covers leader/follower failover, F5 resume, 401 self-healing, tenant switching and the ring
buffer under load.

Last run: Chrome 155 / Edge 155 — matrix 40/40, consumer pages 20/20.

CI runs `pnpm demo:matrix` and `pnpm demo:consumers` in the `browser` job
(`ubuntu-latest`, headless Google Chrome + Nginx, `DEMO_BROWSERS=chrome`); set `CHROME_PATH`
to point the scripts at a specific browser or Chromium build, or `DEMO_BROWSERS`
(comma-separated `chrome` / `edge`) to choose which installed browsers run.

Limits:

- Chromium only; Safari and iOS need a real device (see below).
- Headless browsers cannot truly hide a tab, so the background cases fake `document.hidden`;
  the `visibilitychange` handling itself is real.

### Manual checklist (per browser / WebView)

- [ ] `normal` streams live, UTF-8 intact
- [ ] With `pauseWhenHidden`, background the tab for 5 minutes, return: streaming resumes
- [ ] Cut the network for 10 s: recovers by itself, `lastEventId` kept
- [ ] Revoke the token: heals with the refresh option, otherwise stops after one request
- [ ] `idleTimeout` + `heartbeat` does not kill a healthy connection
- [ ] Rotation (`rotateInterval=30000` in the console) loses no events
- [ ] 8082 stalls while 8081 works — the gateway is the cause, not the client
- [ ] Closing the page closes the connection on the server

## Memory and long tasks

```bash
pnpm demo:memory                                       # 10 × 1 KB every 20 ms, 60 s
pnpm demo:memory --seconds=30 --burst=50 --size=8192   # heavy: ≈ 12 MB/s
```

The probe forces a GC before reading the heap — only the after-GC number tells buffering
from leaking. Results (Chrome 155 headless, one tab):

| Run | Data received | Peak heap | After GC | DOM nodes |
| --- | --- | --- | --- | --- |
| 10 × 1 KB / 20 ms, 60 s | 16 MB | 1.7 MB | 0.9 MB | unchanged |
| 50 × 8 KB / 20 ms, 30 s | 368 MB | 4.6 MB | 0.8 MB | unchanged |
| One 2000-event chunk | 0.2 MB | 1.9 MB | 0.8 MB | unchanged |

368 MB through the connection, back to baseline after GC: the client keeps no history.
If a real tab grows to gigabytes, the usual causes are outside the library — the app
storing every message, DevTools' Network panel recording every frame, or a hidden tab
still writing to state (`pauseWhenHidden` off). Force a GC in DevTools before trusting
`performance.memory`.

**`yieldEvery`** — 2000 events in one chunk, 1 ms of work per event:

```bash
pnpm demo:memory --seconds=12 --interval=50 --burst=25 --size=512 --handler=1 --yield=0
pnpm demo:memory --seconds=12 --interval=50 --burst=25 --size=512 --handler=1 --yield=20
```

| `yieldEvery` | Longest main-thread block | Total time |
| --- | --- | --- |
| `0` | 1467 ms | 2032 ms |
| `20` | 117 ms | 2046 ms |

Same total work, but the longest freeze drops 12×. Slicing does not make things faster; it
only prevents one long freeze.

Other flags: `--only=chrome|edge`, `--lang=zh`, `--shots=<dir>`, `--json=<file>`.

## Notes

- Local use only: plain HTTP with `Access-Control-Allow-Origin: *`.
- Pages import `dist/`; rebuild after changing `src/`.
- Tokens live in server memory and reset on restart; pages fetch new ones automatically.
