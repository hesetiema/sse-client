# AGENTS.md — maintainer guide

This repository is a zero-runtime-dependency TypeScript SSE library published as
`@songfreedom/sse-client`. Read `llms.txt` for the API summary and `README.md` /
`README.zh-CN.md` for user-facing docs. This file records the invariants and the
checklist that must hold when you change code.

## Commands

| Command | What it checks |
| --- | --- |
| `pnpm typecheck` | `tsc -p tsconfig.json --noEmit` (excludes `*.test.ts`) |
| `pnpm lint` | ESLint flat config (TypeScript + Prettier compatibility) |
| `pnpm test` | Vitest, Node environment; `src/react-dom.test.ts` opts into jsdom |
| `pnpm coverage` | Vitest coverage; thresholds live in `vitest.config.ts` |
| `pnpm build` | `tsc -p tsconfig.build.json` + `node scripts/build-package.mjs` → `dist/` |
| `pnpm demo:smoke` | Headless HTTP checks against `node demo/server.mjs` |
| `pnpm demo:matrix` | Real Chromium/Edge CDP scenario matrix (needs server + built `dist/`) |
| `pnpm demo:consumers` | Real browser check of `demo/consumers/*` |

CI (`.github/workflows/ci.yml`) runs verify on Node 18/20/22; coverage, smoke and
the browser jobs run on the Node 20 leg. The browser job runs `demo:matrix` and
`demo:consumers` with a headless Chromium discovered via `CHROME_PATH` / PATH.

## Module map & dependency direction

```
types / errors / id / hash / decode / options
        ↓
parser / resume / retry / state / watchdog / lifecycle / backpressure / transport / iterable
        ↓
client / share / multi-tab / fanout / batch / ring / stream / join / presets
        ↓
vue / react
```

Entry points (see `package.json#exports`): `.` (`src/index.ts`), `./vue`, `./react`,
`./multi-tab`, `./testing`. `src/multi-tab.ts` is deliberately not re-exported from
the root so its Web Locks / BroadcastChannel code never lands in a single-tab bundle.
There must be no cycles between modules.

| Module | Responsibility |
| --- | --- |
| `options.ts` | Grouped options → flat `ResolvedSSEClientOptions`; never changes key derivation |
| `client.ts` | Connection loop orchestration only; delegates transport, retry, cursor, watchdog, lifecycle, backpressure |
| `backpressure.ts` | Pause-waiter registry + idle-watchdog suspend/resume around `"pause"` consumers |
| `stream.ts` / `iterable.ts` | `TransformStream` adapter and `for await` iterator with queue policies |
| `share.ts` | Share-key derivation (never calls `body()`) + refcounted shared registry |
| `multi-tab.ts` | Web Locks leader election + BroadcastChannel relay |
| `vue.ts` / `react.ts` | Thin framework adapters over `SSEClient` / `createSharedSSEClient` |
| `testing.ts` | `createMockSSEFetch` + shared registry inspection for tests |

## Non-negotiable invariants

1. **No user code during key derivation.** `deriveShareKey` / `deriveResumeKey` must
   never invoke `request.body`, and must throw if a body factory is used without
   `subscriptionKey` / explicit string key. This prevents async/signed payloads from
   merging unrelated subscriptions.
2. **Single abort cause.** `ConnectionState` holds one `AbortCause` slot; `suspend`
   always wins over `rotate` / `handover` / `idle` (`machine.abortWith(...)`). Do not
   add independent boolean flags for abort races.
3. **Gap vs resume are different signals.** `gap` means "continuity cannot be proven"
   (or data was dropped); `resume` means "the server actually continued from the id we
   sent". Non-integer ids yield `skipped: undefined`, never a guess.
4. **One dispatch implementation.** subscriptions go through `StreamBus` / `Emitter`
   or the shared handle's listener maps; do not add a new ad-hoc callback fan-out.
5. **Never call user `body` during key derivation**, never swallow `AbortError` as a
   normal close, and keep `suspended` (hidden tab / offline) distinguishable from `idle`.
6. **React listeners are effect-bound.** `useSSE`/`useSharedSSE` must not subscribe
   during render; `hooks` must read from the latest render closure. Key fields:
   `url`, `method`, `body`, `events`, `resume.dedupe`, `subscriptionKey`.
7. **Vue disposal is explicit** outside component setup; `when` is the gate; `dispose()`
   is idempotent.
8. **`multi-tab` degrades to `solo`** when Web Locks or BroadcastChannel is missing —
   never fall back to a lock-free relay.

## Definition of done for a change

- [ ] `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm coverage`, `pnpm build` pass.
- [ ] New behaviour has behavioural tests (not just line coverage); bug fixes add a
      regression test. Coverage thresholds are a floor, not a target to game.
- [ ] Browser-visible behaviour updates `README.md` **and** `README.zh-CN.md`; API map
      updates `llms.txt`; user-visible changes add an entry under `CHANGELOG.md`
      (Keep a Changelog format, `Added` / `Changed` / `Fixed` / `Removed`).
- [ ] Breaking changes bump the minor version while 0.x and include a migration section
      in both READMEs plus `CHANGELOG.md`; never silently remove options.
- [ ] No `@deprecated` aliases added without a removal version and a test covering the
      replacement path.
- [ ] New source files use `.js` extensions in relative imports (ESM + Bundler resolution).
- [ ] No UTF-8 BOM or mojibake in `src/` or docs.

## Publishing checklist

1. Confirm `git status` is clean and tests are green on the current HEAD.
2. Bump `package.json` version; add the `CHANGELOG.md` section with the date.
3. Update both READMEs' size claims if bundle size moved (`pnpm build` and inspect
   `dist/` sizes or re-run an esbuild min+gzip probe).
4. Run `pnpm publish:npm` (builds first; publishes `dist/`).
5. Tag `vX.Y.Z` and push the tag. Do not hand-edit `dist/` — it is generated.
