# 消费侧示例

[English](./README.md) · 简体中文

四个可直接运行的小应用，演示业务代码如何使用本客户端。无需前端构建，连接的是 `demo/server.mjs`。

```bash
pnpm build && pnpm demo:server
# 打开 http://127.0.0.1:8787/demo/consumers/<目录>/index.html
```

| 目录 | 场景 | 用到的 API | 试试看 |
| --- | --- | --- | --- |
| `alarm-center/` | 告警列表，一条都不能丢 | `SSEClient`、函数式请求头、自定义 `retry`、`resume.persist`、`hooks.gap` / `hooks.resume` | 连接中按 F5：自动续传，日志显示 `skipped=1`（无缝衔接）。再对服务端 `POST /auth/revoke`，观察 401 自愈 |
| `point-board/` | 高频看板，内存保持平稳 | `createBatcher`（合并刷新）、`fanout()`（共享最新值）、`createRingBuffer`（只留最近 N 条）、`yieldEvery`（防卡顿） | 选 `burst`，每批条数设为 2000，对比 `yieldEvery` 为 0 和 20 |
| `multi-tab/` | 大屏在多个标签页打开 | `createMultiTabSSE` | 在两个标签页打开：一个 `leader`、一个 `follower`，只有一条连接。关掉 leader，观察接管 |
| `vue-shared/` | Vue 多组件、切换租户 | `useSharedSSE`、`subscription` getter、`grace`（卸载后延迟断开） | 切换租户：共享 key 改变，旧连接被释放 |

`shared/` 存放 token 工具和配置面板，本身不是示例。

## 配置面板

每个页面顶部都有面板。修改字段 300 ms 后重建连接；**恢复默认** 还原默认值，**重新连接**
按当前值重连。配置保存在 `sessionStorage` 中，刷新后仍在。

| 页面 | 字段 |
| --- | --- |
| `alarm-center` | 场景、间隔、`idleTimeout`、跨刷新记住位点、起始位点 |
| `point-board` | 场景、间隔、每批条数、单条字节、`yieldEvery` |
| `multi-tab` | 场景、间隔、`idleTimeout`——各标签页请保持一致 |
| `vue-shared` | 场景、间隔、`idleTimeout`——它们是 ref，修改会改变共享 key |

值得留意：

- `alarm-center` 按订阅分别保存续传位点：切换场景会从头开始，而不是“续传”另一条流。
- `point-board` 修改配置时保留 ring buffer，只重建连接，所以图表不会被清空。
- `vue-shared` 只在单个标签页内共享。要跨标签页只用一条连接，请看 `multi-tab/`。
