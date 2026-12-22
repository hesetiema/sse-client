# Consumer examples

English · [简体中文](./README.zh-CN.md)

Four small, runnable apps showing how business code uses the client. No frontend build;
they talk to `demo/server.mjs`.

```bash
pnpm build && pnpm demo:server
# open http://127.0.0.1:8787/demo/consumers/<folder>/index.html
```

| Folder | Scenario | Uses | Try this |
| --- | --- | --- | --- |
| `alarm-center/` | Alarm list where no event may be lost | `SSEClient`, header function, custom `retry`, `resume.persist`, `hooks.gap` / `hooks.resume` | Press F5 while connected: it resumes and logs `skipped=1` (a clean continuation). Then `POST /auth/revoke` on the server and watch the 401 heal itself |
| `point-board/` | High-frequency dashboard with flat memory | `createBatcher` (throttle updates), `fanout()` (share latest values), `createRingBuffer` (keep last N items), `yieldEvery` (avoid blocking the UI) | Pick `burst`, set the batch size to 2000, compare `yieldEvery` 0 and 20 |
| `multi-tab/` | Big screen opened in several tabs | `createMultiTabSSE` | Open it in two tabs: one `leader`, one `follower`, one connection. Close the leader and watch the takeover |
| `vue-shared/` | Vue components, switching tenants | `useSharedSSE`, `subscription` getter, `grace` (keep connection open briefly after unmount) | Switch tenants: the share key changes and the old connection is released |

`shared/` holds the token helper and the config panel; it is not an example itself.

## Config panel

Each page has a panel at the top. Changing a field rebuilds the connection after 300 ms;
**恢复默认** resets the values, **重新连接** reconnects with the current ones. Values are
kept in `sessionStorage`, so they survive a reload.

| Page | Fields |
| --- | --- |
| `alarm-center` | scenario, interval, `idleTimeout`, remember resume point, start position |
| `point-board` | scenario, interval, events per batch, payload bytes, `yieldEvery` |
| `multi-tab` | scenario, interval, `idleTimeout` — use the same values in every tab |
| `vue-shared` | scenario, interval, `idleTimeout` — these are refs, so editing them changes the share key |

Worth noticing:

- `alarm-center` stores the resume point per subscription: switching the scenario starts
  fresh instead of "resuming" a different stream.
- `point-board` keeps its ring buffer when the config changes; only the connection is
  rebuilt, so the chart is not wiped.
- `vue-shared` shares within one tab. For one connection across tabs, use `multi-tab/`.
