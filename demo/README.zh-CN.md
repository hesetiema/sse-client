# 集成演示

[English](./README.md) · 简体中文

单元测试用的是 mock。这个目录用真实环境检验客户端：真实浏览器、真实 Nginx、真实的流式服务端。

| 文件 | 作用 |
| --- | --- |
| `server.mjs` | 零依赖 SSE 服务端，监听 `127.0.0.1:8787`：Bearer 鉴权、`Last-Event-ID` 续传、16 种场景 |
| `index.html` + `main.js` | 浏览器控制台：切换入口和场景、调整全部客户端选项、观察内存；支持中英文 |
| `smoke.mjs` | 无头冒烟测试，覆盖直连、网关和续传；返回退出码，可接 CI |
| `browser-discovery.mjs` | 跨 Windows / macOS / Linux 查找 Chrome / Edge / Chromium（可用 `CHROME_PATH` / `EDGE_PATH` 覆盖，`DEMO_BROWSERS` 过滤） |
| `browser-matrix.mjs` | 驱动真实 Chrome / Edge 跑 20 个场景（CDP，不依赖 Playwright） |
| `consumers-check.mjs` | 在 Chrome / Edge 中驱动四个[消费侧示例](./consumers/README.zh-CN.md) |
| `memory-probe.mjs` | 向页面灌数据，对比 GC 前后的堆内存 |
| `nginx.conf` / `nginx.docker.conf` | 网关：8081 配置正确，8082 故意配错 |

## 快速开始

```bash
pnpm build          # 页面引用的是 dist/
pnpm demo:server
```

打开 <http://127.0.0.1:8787/demo/index.html>，点击 **连接**。只想用 curl 测服务端的话，可以跳过 `pnpm build`。

## 按关注点选择检查项

| 关注点 | 运行 |
| --- | --- |
| 告警一条都不能丢（续传） | `pnpm demo:smoke`——从 `Last-Event-ID: 5` 续传，期望收到 id 6 |
| 网关配置对不对？ | 启动 Nginx 后运行 `pnpm demo:smoke`，对比 8081 与 8082 |
| 后台标签页、弱网 | `pnpm demo:matrix` |
| 高频数据下的内存 | `pnpm demo:memory` |
| 大批量数据导致页面卡顿 | `pnpm demo:memory --handler=1 --yield=20` |
| token 过期 | 控制台：场景选 `error401`，勾选“401 时自动刷新 token 再重试” |

## Nginx

Docker（Windows 上最省事）：

```bash
HOST=0.0.0.0 pnpm demo:server        # PowerShell: $env:HOST='0.0.0.0'; pnpm demo:server
docker run --rm -p 8081:8081 -p 8082:8082 \
  -v "${PWD}/demo/nginx.docker.conf:/etc/nginx/nginx.conf:ro" nginx:alpine
```

必须挂载为 `/etc/nginx/nginx.conf`——它是完整配置，放进 `conf.d/` 会报错。

本机 Nginx（在仓库根目录执行）：`nginx -p demo -c nginx.conf`（加 `-s stop` 停止）。

| 入口 | 表现 |
| --- | --- |
| `:8787` | 直连，不经网关——作为基准 |
| `:8081` | `proxy_buffering off`、`gzip off`——应与基准一致 |
| `:8082` | 能连上，但收不到数据 |

8082 叠加了三个常见错误，任何一个都可能让 SSE 卡住：

1. `proxy_http_version 1.0`——网关只能等缓冲区满了才转发；
2. `proxy_buffering on` 且缓冲区很大；
3. 对 `text/event-stream` 开启 `gzip`——压缩同样会缓冲。

在 nginx 1.29 上，仅开 `proxy_buffering on` 时小帧仍能通过，所以这里把三者叠加。用 curl
验证 gzip 路径时需加 `--compressed`。

## 场景

给 `/subscribe` 传 `?scenario=<名称>`，或在控制台里选择。

| 场景 | 预期 | 验证点 |
| --- | --- | --- |
| `normal` | 按间隔推送，id 递增，UTF-8 完整 | 基本流式传输 |
| `chunked` | 每帧拆成 3 次写入，从多字节字符中间切开；仍无乱码 | 流式解码 |
| `heartbeat` | 只有心跳：`idleTimeout=1000` 会重连，`6000` 保持连接 | 心跳与看门狗 |
| `silent` | 完全无数据：`idleTimeout=3000` 时 3 秒后重连 | 僵尸连接 |
| `end` | 服务端结束流：自动重连；关闭 `reconnectOnEnd` 则变为 `closed` | `reconnectOnEnd` |
| `done` | `data: [DONE]` 正常关闭 | `endSignal` |
| `retry-field` | 断开约 2 秒后重连 | 服务端 `retry:` |
| `huge` | 2 MB 单条消息：`protocol` 错误；勾选“超限消息丢弃、不断开”则只丢这一条 | `maxBufferSize`、`overflowPolicy` |
| `no-blank-line` | 一个永不结束的事件：超过 1 MB 后 `protocol` 错误 | 缓冲上限 |
| `slow` | 3 秒后才返回响应头 | 慢握手 |
| `accel` | 发送 `X-Accel-Buffering: no`，可绕过 8082 的缓冲 | 上游覆盖 |
| `html` | 200 + `text/html`：`protocol` 错误，只请求一次 | 网关登录页 |
| `error500` | 指数退避，控制台的 `maxRetry` 用完后 `closed` | 退避与重试上限 |
| `error401` | 请求一次后 `closed`；勾选“401 时自动刷新 token 再重试”则自愈 | 终止性错误、`retry` |
| `flood` | 每个 `interval` 推送 `burst` 条，持续进行 | 长时间高负载 |
| `burst` | 一次写入 `burst` 条（默认 2000 条 ≈ 400 KB） | 单个大 chunk |

## 自动化检查

```bash
pnpm build && pnpm demo:smoke        # 输出 PASS/FAIL + 退出码

# 以下需要服务端已启动（网关用例还需要 Nginx）
pnpm demo:matrix                     # Chrome + Edge，各 20 个场景
pnpm demo:matrix --only=edge
pnpm demo:consumers                  # 四个消费侧页面
node demo/browser-matrix.mjs --shots=D:\shots   # 截图目录（默认 %TEMP%\sse-matrix）
```

矩阵中的每个用例校验上表的“预期”列，另外覆盖断网恢复、后台挂起与恢复、在隐藏标签页中创建客户端。
`consumers-check` 覆盖 leader/follower 切换、F5 续传、401 自愈、租户切换，以及高压下的 ring buffer。

最近一次结果：Chrome 155 / Edge 155——矩阵 40/40，消费侧页面 20/20。

CI 的 `browser` job（`ubuntu-latest`，无头 Google Chrome + Nginx，`DEMO_BROWSERS=chrome`）会运行
`pnpm demo:matrix` 与 `pnpm demo:consumers`；可用 `CHROME_PATH` 指定 Chrome 或 Chromium 可执行文件，
或用 `DEMO_BROWSERS`（逗号分隔 `chrome` / `edge`）选择要运行的已安装浏览器。

局限：

- 仅限 Chromium；Safari 和 iOS 需要真机（见下方清单）。
- 无头浏览器无法真正隐藏标签页，后台用例只模拟了 `document.hidden`；`visibilitychange`
  的处理逻辑本身是真实的。

### 手动检查清单（每个浏览器 / WebView 跑一遍）

- [ ] `normal` 实时到达，UTF-8 完整
- [ ] 开启 `pauseWhenHidden`，标签页切到后台 5 分钟后返回：推送恢复
- [ ] 断网 10 秒：自动恢复，`lastEventId` 保留
- [ ] 吊销 token：勾选刷新选项时自愈，否则只请求一次就停止
- [ ] `idleTimeout` + `heartbeat` 不会误杀正常连接
- [ ] 轮转（控制台 `rotateInterval=30000`）不丢事件
- [ ] 8082 卡住而 8081 正常——问题在网关，不在客户端
- [ ] 关闭页面后，服务端看到连接断开

## 内存与长任务

```bash
pnpm demo:memory                                       # 每 20 ms 推 10 × 1 KB，持续 60 秒
pnpm demo:memory --seconds=30 --burst=50 --size=8192   # 高压：约 12 MB/s
```

探针在读取堆内存前会强制 GC——只有 GC 后的数字才能区分“暂存”和“泄漏”。结果（Chrome 155 无头模式，单标签页）：

| 测试 | 接收数据量 | 堆峰值 | GC 后 | DOM 节点 |
| --- | --- | --- | --- | --- |
| 10 × 1 KB / 20 ms，60 秒 | 16 MB | 1.7 MB | 0.9 MB | 不变 |
| 50 × 8 KB / 20 ms，30 秒 | 368 MB | 4.6 MB | 0.8 MB | 不变 |
| 单个 2000 条的 chunk | 0.2 MB | 1.9 MB | 0.8 MB | 不变 |

368 MB 数据流过连接，GC 后回到基线：客户端本身不保留历史。如果真实页面涨到几个 GB，原因通常在库之外——
应用把每条消息都存了下来、DevTools 的 Network 面板记录了每一帧，或者后台标签页仍在写状态
（未开启 `pauseWhenHidden`）。在相信 `performance.memory` 之前，先在 DevTools 里手动触发一次 GC。

**`yieldEvery`**——单个 chunk 2000 条事件，每条处理耗时 1 ms：

```bash
pnpm demo:memory --seconds=12 --interval=50 --burst=25 --size=512 --handler=1 --yield=0
pnpm demo:memory --seconds=12 --interval=50 --burst=25 --size=512 --handler=1 --yield=20
```

| `yieldEvery` | 主线程最长阻塞 | 总耗时 |
| --- | --- | --- |
| `0` | 1467 ms | 2032 ms |
| `20` | 117 ms | 2046 ms |

总工作量相同，但最长卡顿缩短到 1/12。切片不会让处理变快，只是避免一次长时间卡死。

其他参数：`--only=chrome|edge`、`--lang=zh`、`--shots=<目录>`、`--json=<文件>`。

## 注意

- 仅限本地使用：明文 HTTP，且 `Access-Control-Allow-Origin: *`。
- 页面引用 `dist/`，修改 `src/` 后需重新构建。
- token 存在服务端内存中，重启即失效；页面会自动重新获取。
