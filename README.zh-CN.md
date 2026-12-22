# @songfreedom/sse-client

[English](https://github.com/hesetiema/sse-client/blob/main/README.md) · 简体中文

[![npm version](https://img.shields.io/npm/v/%40songfreedom%2Fsse-client)](https://www.npmjs.com/package/@songfreedom/sse-client)
[![license](https://img.shields.io/npm/l/%40songfreedom%2Fsse-client)](https://github.com/hesetiema/sse-client/blob/main/LICENSE)
[![minzip size](https://img.shields.io/bundlephobia/minzip/%40songfreedom%2Fsse-client)](https://bundlephobia.com/package/@songfreedom/sse-client)

一个小巧、零依赖的浏览器及 Node 18+ Server-Sent Events (SSE) 客户端：基于 `fetch`（可发 POST 请求体、可带鉴权请求头），
支持 `for await` 按需读取（消费不过来时可自动暂停读取）、断线自动重连并用 `Last-Event-ID` 续传、太久没数据自动判定假死并重连，
以及在多个组件或多个标签页之间共享同一条连接——实时监控看板和 AI 逐字对话都适用。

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

## 为什么不用 `EventSource`？

| 方案 | 问题 |
| --- | --- |
| 原生 `EventSource` | 不能自定义请求头（带不了 token）、只支持 GET、不能带请求体、重连不可控 |
| [`@microsoft/fetch-event-source`](https://github.com/Azure/fetch-event-source) | 已停止更新（npm 最后一次发布是 2021 年的 2.0.1）。非 2xx 要手动拒绝，否则无限重连；重试间隔固定；不保存 `Last-Event-ID` |

核心客户端 min+gzip 约 8.3 kB（主入口全部导出约 10.6 kB），只依赖 `fetch` 和 `ReadableStream`。

## 目录

- [安装](#安装)
- [快速上手](#快速上手)
- [该用哪个 API？](#该用哪个-api)
- [常用写法](#常用写法)
- [API 参考](#api-参考)
  - [流消费方式：推送、拉取与慢消费处理](#流消费方式推送拉取与慢消费处理)
- [不丢事件：gap 与 resume](#不丢事件gap-与-resume)
- [服务端需要做什么](#服务端需要做什么)
- [示例与演示](#示例与演示)
- [开发](#开发)

## 安装

```bash
pnpm add @songfreedom/sse-client
# 使用 Vue 入口时：vue 是可选的 peer 依赖
pnpm add @songfreedom/sse-client vue
# 使用 React 入口时：react 是可选的 peer 依赖
pnpm add @songfreedom/sse-client react
```

支持所有现代浏览器，以及 Node 18+（SSR、测试）。

| 导入路径 | 内容 |
| --- | --- |
| `@songfreedom/sse-client` | `SSEClient`、`presets`、共享连接工具、batcher、ring buffer、解析器 |
| `@songfreedom/sse-client/vue` | `useSSE`、`useSharedSSE` |
| `@songfreedom/sse-client/react` | `useSSE`、`useSharedSSE` |
| `@songfreedom/sse-client/multi-tab` | `createMultiTabSSE`（单独入口，不用就不会打进包里） |
| `@songfreedom/sse-client/testing` | `createMockSSEFetch` 及仅供测试的注册表工具 |

## 快速上手

### 原生 TypeScript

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
    headers: () => authHeaders(),    // 每次（重）连前重新取
  },
  parse: (raw) => JSON.parse(raw),
  stream: { idleTimeout: 45_000 },   // 服务端每 15s 一次心跳
});

const off = client.on("ALARM", (alarm) => {
  console.log(alarm.deviceId);       // 类型为 Events["ALARM"]
});

// 之后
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
onUnmounted(dispose); // 必须，原因见下
</script>
```

- **自己调用 `dispose()`。** 当应用和本库加载了不同副本的 Vue（qiankun 等微前端很常见），
  基于作用域的自动清理会静默失效，导致连接泄漏。
- **数据没准备好时用 `when`。** `when()` 返回 false 时不发请求，`status` 保持 `idle`。
  `when` 和 `body` 函数里读到的 ref 都会被追踪：

  ```ts
  const { status } = useSSE({
    url: "/api/push",
    when: () => !!instanceId.value,
    request: { body: () => ({ instanceId: instanceId.value }) },
  });
  ```

- **多组件共享连接**请用 `useSharedSSE`（见 [Vue](#vue)）。

### React

```tsx
import { useSharedSSE } from "@songfreedom/sse-client/react";

function AlarmBadge({ tenantId }: { tenantId: string }) {
  const { status, lastEvent } = useSharedSSE({
    grace: 5_000, // 组件卸载后先保留连接 5 秒，避免刚切走页面又马上重连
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

- 每次渲染直接写内联对象没关系：只要 `url`、`method`、`body` 等实际请求参数没变，就不会误触发重连。
- 在 React 18+ 开发模式（StrictMode）下，组件会“挂载 → 卸载 → 再挂载”一次；把 `grace` 设为大于 `0` 就能避免连接被无谓断开。详见 [React](#react)。

## 该用哪个 API？

先问自己：重复的是什么——消费者、订阅，还是标签页？

| 场景 | 用法 |
| --- | --- |
| 一个消费者、订阅固定 | `new SSEClient(options)`，用完 `close()` |
| 多个组件共享同一连接（固定或可变订阅） | `createSharedSSEClient()` |
| Vue / React 组件 | `/vue` 或 `/react` 中的 `useSSE()` / `useSharedSSE()` |
| 流式拉取 / 背压控制 | `for await (const msg of client)` 或 `client.messages({ overflowPolicy: "pause" })` |
| 同一个流开在**多个标签页** | `/multi-tab` 中的 `createMultiTabSSE()` |
| 同一页面多处监听，还想知道“当前最新值” | `client.fanout()` |
| 要保留历史，或控制重绘频率 | `createRingBuffer()` + `createBatcher()` |
| 只想旁路观察（埋点、日志） | `client.use(plugin)` |

容易踩的坑：

- **注意区分两个 `overflowPolicy`。** `limits.overflowPolicy`（`"close" | "drop"`）处理的是解析层
  **单条 SSE 帧超长**；`client.messages({ overflowPolicy })`（`"drop-oldest" | "drop-newest" | "pause"`）
  处理的是慢消费者 `for await` **队列溢出**。
- **共享连接只有一个 `parse`。** 共享 key 由 `url`、`method`、`body`、`events`、
  `resume.dedupe` 和 `subscriptionKey` 决定；谁先创建客户端，就用谁的 `parse`。解码方式不同，就用不同的 key。
- **`body` 工厂不会被 key 派生调用。** 共享连接、`resume.persist: true`、React/Vue hooks 和
  `multi-tab` 都需要稳定的订阅标识，但不能为此执行用户代码（异步工厂无法同步读取，带签名的请求体每次调用都不同）。
  `request.body` 是函数时，请传 `subscriptionKey`（如 `floor:${floorId}`），或改用字符串形式的
  `resume.persist` / `keyOf` / `channel`。不传时会抛出明确错误，而不是悄悄把不同订阅并到同一条连接
  （0.3.0 及更早会调用同步工厂，并把所有异步工厂折叠成同一个 key）。
- **`presets.reliable` 会开启 `resume.persist: true`**，因此和 `body` 工厂一起用时同样需要
  `subscriptionKey`（或字符串形式的 `resume.persist`）。
- **`grace` 只在“没人监听了”的时候起作用。** 它指最后一个组件 `close()` 或卸载后再保留连接几秒（方便快速切回页面时直接复用）。如果订阅参数本身变了（比如切换筛选条件），还是会立刻重连——所以滑块这类高频输入要先防抖。
- **`fanout()` 只保留每个事件的最新值**，不保留历史。
- **ring buffer 存的是最近 N 条，不是最近 N 秒。**
- **`multi-tab` 依赖 Web Locks 和 `BroadcastChannel`。** 缺任何一个，每个标签页就各自建连
  （角色为 `solo`）。故意不做降级协议。
- **插件只在 `use()` 时运行一次。** 它的清理函数只在 `close()` 时执行，不会随
  `stop()` / `start()` 反复执行。

## 常用写法

### 401 时刷新 token

默认情况下 401、403、404 会直接停止。自定义 `retry` 函数能看到每一次失败，并自己决定延迟：

```ts
new SSEClient({
  url,
  request: { headers: () => authHeaders() }, // 重试时自动带上新 token
  retry: async ({ error, attempt }) => {
    if (error?.status === 401) {
      await refreshToken();
      return 0;                              // 立即重试
    }
    return attempt > 5 ? false : Math.min(30_000, 500 * 2 ** attempt);
  },
});
```

### 可能丢数据后的补救

```ts
const client = new SSEClient({
  url,
  resume: { persist: true },                 // 刷新页面也能续传
  hooks: {
    gap: async () => {
      const snapshot = await fetchSnapshot();
      render(snapshot);
      client.setResumePoint(snapshot.id);    // 下一次连接从这里开始
    },
  },
});
```

详见[不丢事件](#不丢事件gap-与-resume)。

### 高频数据不卡页面

```ts
const ring = createRingBuffer<Point>({ capacity: 2_000 });
const batcher = createBatcher({
  key: (p: Point) => p.deviceId,             // 每台设备只留最新值
  interval: 300,
  onFlush: (points) => { points.forEach((p) => ring.push(p)); redraw(ring.toArray()); },
});

const client = new SSEClient({ url, parse: JSON.parse, limits: { yieldEvery: 20 } });
client.on("POINT", (p) => batcher.push(p));
```

`yieldEvery` 防止一个超大 chunk 长时间占住主线程；batcher 限制写状态的频率；ring buffer
限制内存。完整示例见 [`demo/consumers/point-board/`](https://github.com/hesetiema/sse-client/blob/main/demo/consumers/point-board/main.js)。

### AI / LLM 逐字流（与场景预设）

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

// 一条一条读取；如果页面渲染忙不过来，会自动暂停读取，不会把内存撑爆。
// 调用 ac.abort() 即可停止生成。
for await (const msg of client.messages({
  signal: ac.signal,
  maxQueueSize: 64,
  overflowPolicy: "pause",
  closeOnReturn: true,
})) {
  appendToken(msg.data);
}
```

`presets.llm` 默认帮你配好了这些细节：

- 用 `jsonParse` 解析 JSON；万一某条不是 JSON，自动保留原始文本不报错。
- 记住最近 `10,000` 条消息 ID（`dedupe: true`），重连时即使服务端重发了上一个词，也不会重复显示。
- 收到 `"[DONE]"` 或服务端正常发完就停止（`reconnectOnEnd: false`），不会傻乎乎一直重连。
- 最多重试 3 次（等待间隔 `500 ms` → `5 s`），连接超过 `15s` 没响应或中途 `60s` 没数据就会判定超时失败。
- 如果用户刷新页面后想从头回放一次还在进行中的 AI 任务，可以配合 [`createJoinClient`](#从头回放一次运行)。

内置三种开箱即用的场景预设，你自己传的参数永远会覆盖预设默认值（直接用于 `new SSEClient()`、`createSharedSSEClient()`、`createMultiTabSSE()`、`useSSE()` 和 `useSharedSSE()` 都可以）：

| 预设 | 适用场景 | 默认配置 |
| --- | --- | --- |
| `presets.telemetry(opts)` | IoT 测点 / 实时大屏（只关心最新值） | `jsonParse`、`dedupe: false`、`overflowPolicy: "drop"`、`yieldEvery: 50`、`connectTimeout: 10s`、`idleTimeout: 45s`、`reconnectOnEnd: true` |
| `presets.reliable(opts)` | 告警 / 审计 / 日志流（不能丢、不能重） | `jsonParse`、`persist: true`、`dedupe: true`、`overflowPolicy: "close"`、`strictContentType: true`、`connectTimeout: 10s`、`idleTimeout: 45s`、`reconnectOnEnd: true` |
| `presets.llm(opts)` | AI / LLM 逐字流式输出 | `jsonParse`、`dedupe: true`、`endSignal: "[DONE]"`、`reconnectOnEnd: false`、`retry: { max: 3, baseDelay: 500, maxDelay: 5s }`、`connectTimeout: 15s`、`idleTimeout: 60s` |

预设按分组浅合并：你传的字段覆盖该分组的默认值，没传的保持预设值。想显式关掉重试可传
`retry: () => false`。`presets.reliable` 会开启 `resume.persist: true`，所以配合 `body` 工厂时需要
`subscriptionKey`（见上文踩坑说明）。

## API 参考

### `new SSEClient(options)`

只有 `url` 必填，其余选项按作用分组。

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `url` | — | 请求地址，含网关前缀和查询参数 |
| `parse` | 原样返回 | 载荷解码函数。导出的 `jsonParse` 在不是 JSON 时退回原始文本 |
| `subscriptionKey` | — | 显式的订阅标识，参与 `deriveShareKey` / `deriveResumeKey`。`request.body` 是函数时必填；请保持稳定，并把会影响订阅的条件包含进去 |
| `autoStart` | `true` | 构造时立即连接 |
| **`request`** | | |
| `request.method` | `"POST"` | `"GET"` 或 `"POST"` |
| `request.body` | — | 按 JSON 发送；字符串、`Blob`、`FormData` 原样发送。传同步或异步函数则每次（重）连前重新求值，请保持无副作用。key 派生不会调用它：配合共享、持久化或 hooks 时请传 `subscriptionKey` |
| `request.headers` | — | 对象，或每次（重）连前调用的（可异步）函数 |
| `request.credentials` | `"same-origin"` | 跨域且用 cookie 鉴权时设为 `"include"` |
| `request.fetch` | 全局 `fetch` | 自定义传输 |
| **`resume`** | | |
| `resume.from` | — | 第一次请求使用的 `Last-Event-ID` |
| `resume.persist` | — | 跨刷新保存续传位点。`true` 自动生成存储 key（`body` 是函数时需配合 `subscriptionKey`），字符串则直接作为 key。每秒最多写一次 |
| `resume.storage` | `sessionStorage` | `persist` 的存储位置；`null` 表示禁用 |
| `resume.dedupe` | `false` | 丢弃已投递过 id 的事件。`true` 默认使用 10,000 条的 FIFO 有界窗口；可传 `{ maxSize }` 调整上限（或 `{ maxSize: Infinity }`）。逐字输出或日志流建议开启；最新值流不必开 |
| **`retry`** | | 传函数 `(ctx) => 毫秒 \| false` 时，下面几项不再生效 |
| `retry.max` | `Infinity` | 最大重试次数 |
| `retry.baseDelay` | `1000` | 首次重试延迟（ms） |
| `retry.maxDelay` | `30000` | 退避上限（ms） |
| `retry.stableAfter` | `10000` | 连接存活超过该时长，重试计数清零 |
| **`stream`** | | |
| `stream.connectTimeout` | `0`（关） | 建连超时（ms）：超过该时间仍未收到响应头则中止并重试（`SSEError.kind === "timeout"`） |
| `stream.idleTimeout` | `0`（关） | 这么久没收到任何字节就重连。建议设为心跳间隔的 3 倍左右 |
| `stream.rotate` | `0`（关） | 定时重连：毫秒数或 `{ interval, mode, timeout }`。`mode: "overlap"` 先建新连接再断旧连接，不留空档 |
| `stream.pauseWhenHidden` | `false` | 标签页隐藏时断开 |
| `stream.endSignal` | — | 表示“结束”的 `data` 值，如 `"[DONE]"` |
| `stream.events` | — | 只投递这些事件名 |
| `stream.reconnectOnEnd` | `true` | 服务端正常结束时是否重连 |
| `stream.strictContentType` | `true` | 拒绝非 `text/event-stream` 的响应（可识别网关返回的 HTML 登录页） |
| **`limits`** | | |
| `limits.maxBufferSize` | 1 MB | 单条消息的最大长度（字符数） |
| `limits.overflowPolicy` | `"close"` | 消息超长时：`"close"` 以 `protocol` 错误停止；`"drop"` 跳过该条并报告 gap |
| `limits.yieldEvery` | `0` | 每处理 N 个事件让出一次主线程（1–500 较合适） |
| **`hooks`** | | `open`、`message`、`status`、`error`、`close`、`gap`、`resume`、`handlerError`，与对应的 `onXxx()` 方法等价 |

**属性：** `status`（`idle` · `connecting` · `open` · `reconnecting` · `closed`）、`closed`、
`attempts`、`lastEventId`、`url`、`done`（客户端关闭时 resolve 的 Promise），以及三个计数器——
`dropped`（被跳过的超长消息）、`invalidIds`（被拒绝的 id，见[id 必须能原样传回](#id-必须能原样传回)）、
`duplicates`（被 `dedupe` 去掉的重放）。

**方法：**

| 方法 | 说明 |
| --- | --- |
| `on(event, handler)` | 订阅某个事件名（`"*"` 表示全部），返回取消订阅函数 |
| `once(event, handler)` | 只接收一次 |
| `onMessage` `onStatus` `onError` `onOpen` `onClose` `onGap` `onResume` | 生命周期监听（与 `hooks` 等价） |
| `start()` | 连接。紧跟在 `close()` 之后调用也能生效 |
| `close()` | 断开并停止重连 |
| `restart()` | 重连，保留 `lastEventId` |
| `setResumePoint(id)` | 设置**下一次**连接使用的 `Last-Event-ID` |
| `messages(options?)` / `[Symbol.asyncIterator]()` | `for await` 异步迭代消费。支持 `signal`、`maxQueueSize`、`overflowPolicy`（`"drop-oldest"` 遥测最新值优先、`"drop-newest"` 日志保留头部、`"pause"` 暂停 `ReadableStream` 读取并将背压传导至 TCP 层）、`closeOnReturn` |
| `fanout()` | 一条 `"*"` 监听转发给多个消费者，并记住每个事件的最新值，晚挂载的组件无需干等即可渲染（不留历史）：`on()`、`latest(event)`、`latestAll()`、`count()`、`dispose()` |
| `use(plugin)` | 立即执行 `plugin(client)`；若返回函数，则在 `close()` 时执行 |

### 流消费方式：推送、拉取与慢消费处理

按你希望怎么接收消息来选就行：

- **推送（事件回调）：** `client.on(event, handler)` / `once()` / `onMessage()`——来一条处理一条，适合告警、看板等实时界面。
- **共享最新值（`fanout`）：** `client.fanout()` 只监听一次连接，然后分发给页面里多个模块，并记住每个事件的最新值，晚挂载的组件一上来就能显示内容（不留历史）。
- **拉取（`for await`）：** `for await (const msg of client)` 或 `client.messages(options)`——一条一条按顺序拿，适合 AI 逐字渲染，或者处理速度可能慢于服务端推送的异步任务。

`client.messages(options)` 支持：`signal`（`AbortSignal`）、`maxQueueSize`（默认 `Infinity`）、`overflowPolicy`（默认 `"drop-oldest"`）和 `closeOnReturn`（默认 `false`，`break` 退出循环时不会影响同一连接上的其他监听者）。

> **背压边界**
> - `maxQueueSize` 默认是 `Infinity`：不设上限时，`"drop-oldest"` / `"drop-newest"` 永远不会丢弃，`"pause"` 也永远不会触发。
> - `"pause"` 暂停的是**整个客户端**的响应流读取，同一 client 上的其他监听者和迭代器也会一起等待。暂停期间空闲心跳检测会被挂起：如果消费者一直不消费也不调用 `return()`，连接可以一直挂着且不会触发心跳超时。需要按消费者独立背压时，请用独立 client，并保证循环会通过 `signal` 或 `return()` 退出。
> - `for await` 默认 `closeOnReturn: false`：`break` / 提前 `return()` 只停止当前迭代器，不会关闭共享连接。需要迭代器负责关闭时传 `closeOnReturn: true`。

如果设置了 `maxQueueSize`，而你的代码消费速度跟不上服务端发送速度：

| `messages({ overflowPolicy })` | 怎么处理 | 适用场景 |
| --- | --- | --- |
| `"drop-oldest"`（默认） | 丢掉排队最久的消息，给新消息腾位置 | 实时测点 / 仪表盘（只关心最新值） |
| `"drop-newest"` | 队列满了就暂时丢掉新来的消息 | 日志 / 审计（优先保住最前面那批） |
| `"pause"` | 先暂停从网络读取，等你的循环处理完再继续读（也就是常说的“背压”） | AI 逐字流或任何不能丢消息的场景 |

> 提示：这和 `limits.overflowPolicy`（`"close" | "drop"`）不是一回事——后者只在**单条 SSE 消息**超过 `limits.maxBufferSize` 时起作用。

### 错误

`SSEError.kind`：

| `kind` | 原因 | 默认是否重试 |
| --- | --- | --- |
| `http` | 非 2xx 响应（`error.status`） | 仅 408、425、429、5xx |
| `network` | DNS 失败、连接被重置等 | 是 |
| `timeout` | 触发 `stream.connectTimeout`（建连超时） | 是 |
| `heartbeat` | 触发 `idleTimeout` | 是 |
| `protocol` | content-type 不对、消息超长、响应体不可读 | 否 |
| `aborted` | 标签页隐藏、断网、手动关闭 | 否 |
| `retry-exhausted` | 达到 `retry.max` | 否 |

响应带 `Retry-After` 头时，`error.retryAfter`（毫秒）会被设置，内置退避按它等待
（限制在 200 ms 到 `retry.maxDelay` 之间）。

### 共享连接

```ts
const sse = createSharedSSEClient({ grace: 5_000 });
sse.on("POINT", apply);                                // release() 时自动清理，切换订阅后依然有效
watch(tenantId, (id) => sse.configure({ url, request: { body: { tenantId: id } } }), { immediate: true });
onScopeDispose(() => sse.release());
```

`createSharedSSEClient` 返回的句柄：

| 调用 | 效果 |
| --- | --- |
| `configure(options)` | 切到对应的连接（已存在就复用）。key 没变则什么都不做 |
| `configure()` | 停止消费，句柄仍可继续使用 |
| `close()` | 解绑监听并释放引用；之后 `configure` 会重新挂上 |
| `restart()` / `setResumePoint(id)` | 转发给当前连接 |
| `on()` / `once()` / `onGap()` / `onResume()` | 跨订阅切换保持有效，`release()` 时自动清理 |
| `release()` | 彻底释放 |

切换后 `sse.client` 可能换成另一个实例——每次现取，不要缓存；`onGap` / `onResume`
也要注册在句柄上，而不是 client 上。配置项：`grace`（最后一个使用方 `close()` 后保留连接的毫秒数，
避免路由切换时刚断又马上重连，默认 0；切 key 时不生效）、`keyOf`（默认 `deriveShareKey`）、`create`。

`deriveShareKey(options)` 根据 `url`、`method`、`body`、`events`、`resume.dedupe` 和
`subscriptionKey` 生成稳定的 key。对象的键会排序，数组按集合比较。它**不会调用** `body`
工厂——`body` 是函数时请传 `subscriptionKey`（或覆盖 `keyOf`），否则会直接抛错，避免把不相关的订阅并到同一条连接。

### Vue

| | `useSSE(options)` | `useSharedSSE(options)` |
| --- | --- | --- |
| 适用 | 单个组件、订阅固定 | 多组件共享连接（固定或可变订阅） |
| 选项 | 客户端选项 + `immediate`、`when` | `subscription: () => options \| null`（响应式）、`when`、`grace`、`keyOf` |
| 返回 | `status`、`lastEvent`、`error`（ref），`client`、`on`、`onGap`、`onResume`、`start`、`stop`、`restart`、`dispose` | 同左，另有 `key`（ref）和 `configure()`；`client` 可能为 `null` |

两者都不保存消息历史，需要时配合 `createRingBuffer`。`stop()` 后仍可再次使用，`dispose()`
则彻底结束。`subscription` 返回 `null` 即停止消费。（Vue 用 `when` + `dispose()`；React 用
`enabled` + effect 清理。Vue 的 `subscription` 里如果 `body` 是函数且需要共享或持久化，也要加 `subscriptionKey`。）

```ts
const floor = ref("F1");
const { status, dispose } = useSharedSSE({
  grace: 5_000,
  subscription: () => ({ url: "/api/push", request: { body: { floorId: floor.value } } }),
});
onUnmounted(dispose);
```

### React

从 `@songfreedom/sse-client/react` 导入（`react >= 18` 可选 peer 依赖）：

| | `useSSE(options)` | `useSharedSSE(options)` |
| --- | --- | --- |
| 适用 | 单个组件独立连接 | 多组件共享连接（把 `grace` 设为大于 `0`，组件卸载后先保留连接一会，避免路由切换和 React 开发模式二次挂载时反复重连） |
| 选项 | 客户端选项 + `enabled` | `subscription`（`SSEClientOptions \| null`）、`enabled`、`grace`、`keyOf`、`create` |
| 返回 | `status`、`lastEvent`、`error`、`client`、`on`、`onGap`、`onResume`、`start`、`stop`、`restart` | 同左，另有 `key` |

内部通过 `deriveShareKey` 计算订阅 key，组件重渲染时传入内联对象不会误触发重连。

React 与 Vue 入口都导出 `useSSE` / `useSharedSSE`，但约定不同：

| | Vue（`/vue`） | React（`/react`） |
| --- | --- | --- |
| 开关 | `when`（响应式值 / getter） | `enabled`（布尔值） |
| 共享订阅 | `subscription: () => options \| null` | `subscription: options \| null` |
| 清理 | `dispose()`（如 `onUnmounted`） | 卸载时自动清理 |
| 停止消费 | `subscription()` 返回 `null` | `subscription={null}` 或 `enabled: false` |
| 切换订阅 | 响应式 getter 重新执行 `configure()` | 内联选项里的 key 字段触发重新配置 |
| 监听器 | 在返回对象上调用 `on` / `onGap` / `onResume` | 放进 `useEffect` 并返回清理函数 |
| 开发模式二次挂载 | — | `useSharedSSE` + `grace > 0` 吸收 StrictMode |

- 开关是 `enabled`（不是 `when`），卸载时自动清理（不需要 `dispose()`）。
- 只有 key 相关字段（`url`、`method`、`body`、`events`、`resume.dedupe`、`subscriptionKey`）会触发重新配置。
  其余选项（`parse`、`request.headers`、`retry`、`stream`、`limits`）在创建客户端时读取一次；要生效需重新挂载或改变 key。
  `useSSE` 的 `hooks` 始终读取最新一次渲染的闭包；`useSharedSSE` 里 `subscription` 中的 `hooks` 在共享客户端创建（或 key 变化）时读取。
- `on`、`onGap`、`onResume` 要放在 `useEffect` 里并返回取消订阅函数；在渲染期调用会每次渲染多挂一个监听，且只到卸载时才清理。
- `body` 是函数时必须传 `subscriptionKey`；key 派生不会调用 `body()`。该函数应通过 ref/store 读取会变化的
  状态（它随客户端创建而固定），或者把变化的值放进 `subscriptionKey` 让客户端重建。
- StrictMode 开发模式二次挂载会让 `useSSE` 断开再重连；在意的话用 `useSharedSSE` 加 `grace`。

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

### 多标签页

```ts
import { createMultiTabSSE } from "@songfreedom/sse-client/multi-tab";

const sse = createMultiTabSSE({ url: "/api/push", request: { body: { topics: ["iot"] } } });
sse.on("IOT", apply);                     // 每个标签页都会收到，总共只有一条连接
sse.onRole((role) => console.log(role));  // pending | leader | follower | solo
```

各标签页竞争同一把 Web Lock（`navigator.locks`）：抢到的 leader 建连，并通过
`BroadcastChannel` 把消息转发给其他标签页。leader 关闭后，下一个标签页从它最后看到的 id 接管，
并报告 `reason: "promote"` 的 gap；环境缺少任一 API 时各自建连（`solo`）。载荷必须可被结构化克隆
（JSON 没问题）。`channel` 可覆盖默认频道名（默认通过 `deriveShareKey` 生成；`body` 是函数时请传
`subscriptionKey` 或显式 `channel`）。

### 从头回放一次运行

`Last-Event-ID` 只能表达“从 X 之后继续”，而新打开的页面需要“从头开始”。`createJoinClient`
通过一个独立的只读 `GET` 读完整个运行，再把位置交给实时连接：

```ts
const { done } = createJoinClient({ url: "/api/chat", join: { runId }, parse: JSON.parse });
live.setResumePoint(await done);   // 回放的最后一个 id（服务端没发 id 时为 ""）
```

它发送 `GET ?offset=-1&runId=…`，不带请求体、不带 `Last-Event-ID`，结束后不重连，也不持久化。
`join.params` 可改查询参数名，`join.startOffset` 可改 `-1`，`deriveJoinUrl(url, join)`
只生成 URL。

### 基础构件

| 函数 | 用途 |
| --- | --- |
| `createBatcher({ key, onFlush, interval?, maxPending?, chunkSize?, leading? })` | 按 key 合并更新，每 `interval` 毫秒（默认 300）输出每个 key 的最新值。`maxPending` 限制内存，`chunkSize` 拆分大批量，`leading` 让空闲后的第一条立即送达 |
| `createRingBuffer({ capacity })` | 定长历史：`push`、`at`、`last`、`toArray`、`into(array)`、`clear`、`evicted` |
| `createSSEMessageStream({ parse })` | 标准 `TransformStream`：字节 → `SSEMessage` |
| `createSSEParser({ onEvent })` | 底层帧解析器，调用 `feed(text)` 喂数据 |
| `jsonParse` | 解析失败时保留原始文本的 `JSON.parse` |
| `isValidEventId(id)` | 判断 id 能否经 `Last-Event-ID` 原样传回 |

### 测试

```ts
import { createMockSSEFetch } from "@songfreedom/sse-client/testing";

const mock = createMockSSEFetch({ script: [{ event: "ALARM", data: { level: "high" }, id: "1" }] });
const client = new SSEClient({ url: "/x", request: { fetch: mock.fetch } });
```

`script` 可以是以重试次数为参数的函数，因此无需服务器就能复现重连、续传和挂死的网关
（`hang: true`）。`mock.calls` 记录了每次请求。

### 类型

```ts
interface SSEMessage<T = unknown> {
  id: string;          // 省略时沿用上一个事件的 id
  event: string;       // 服务端没发 `event:` 时为 "message"
  data: T;             // parse() 的结果
  raw: string;
  receivedAt: number;
}
```

`SSEGapInfo` 为 `{ reason, lastId, attempt }`；`SSEResumeInfo` 为
`{ lastId, firstId, skipped, continuous, attempt }`（含义见下文）。

### 从 0.3 迁移

0.4.0 起，key 派生不再执行用户代码：

- `deriveShareKey` 和 `deriveResumeKey` 不再调用 `request.body` 工厂。如果你使用 `body` 函数，并且同时用到共享连接、
  `resume.persist: true`、React/Vue hooks 或 `multi-tab`，请加 `subscriptionKey`（或给 `resume.persist` /
  `keyOf` / `channel` 传显式字符串）。此前同步工厂会影响 key（且 React 每次渲染都会重新执行），异步工厂则会产出
  同一个 key，把不相关的订阅并到一条连接上。
- 其他选项结构未变。`presets` 是新增能力；不涉及 key 派生的 `body` 函数用法保持原样。

### 从 0.2 迁移

0.3.0 移除了已弃用的扁平选项与旧辅助 API，只保留分组写法；连接行为本身没有变化。

| 已移除 | 改用 |
| --- | --- |
| `method`、`body`、`headers`、`credentials`、`fetch` | `request: { method, body, headers, credentials, fetch }` |
| `resumeFrom`、`persistKey`、`persistStorage` | `resume: { from, persist, storage }` |
| `idleTimeout`、`rotateInterval`、`rotateMode`、`rotateTimeout` | `stream: { idleTimeout, rotate: { interval, mode, timeout } }` |
| `pauseWhenHidden`、`endSignal`、`events`、`reconnectOnEnd`、`strictContentType` | 移到 `stream` 下的同名字段 |
| `maxRetry`、`retryBaseDelay`、`retryMaxDelay`、`stableAfter` | `retry: { max, baseDelay, maxDelay, stableAfter }` |
| `maxBufferSize`、`overflowPolicy`、`yieldEvery` | `limits: { maxBufferSize, overflowPolicy, yieldEvery }` |
| `onOpen`、`onMessage`、`onStatus`、`onError`、`onClose`、`onResume`、`onHandlerError` | 移到 `hooks` 下的同名字段 |
| `onSuspectGap` | `hooks: { gap }` 或 `client.onGap()` |
| `acquireSSEClient`、`SharedSSEHandle` | `createSharedSSEClient`、`SharedSSEClientHandle` |
| `useSharedSSEClient` | `createSharedSSEClient`（原生）或 `useSharedSSE()`（Vue） |
| `useSSE({ shared })` | `useSharedSSE()` |

从 0.1 直接升级？`flags` 和 `onOverflow` 在 0.2 已移除：查询参数直接写进 `url`；
超长消息请看 `dropped` 或 `reason: "drop"` 的 `hooks.gap`。

## 不丢事件：gap 与 resume

| 信号 | 何时触发 | 用来做什么 |
| --- | --- | --- |
| `hooks.gap` / `onGap` | **无法证明**数据连续时，每次事故触发一次 | **采取行动**：重拉快照，再 `setResumePoint(snapshot.id)` |
| `hooks.resume` / `onResume` | 带 `Last-Event-ID` 的请求收到第一个事件时 | **记录**：日志与监控 |

`gap.reason` 的取值：`reconnect`（连接断了）、`resume`（标签页或网络恢复）、`rotate`
（`restart` 模式的轮转）、`drop`（跳过了超长消息）、`promote`（其他标签页接管）、`id`
（服务端发来不可用的 id）。

`resume` 报告 `skipped = firstId − lastId`：`1` 表示无缝衔接，`0` 表示服务端重放了最后一条，
大于 `1` 表示有事件缺失（`continuous: false`）。id 不是整数时这两个字段都是 `undefined`——
客户端不做猜测。

两条规则：

- **在 `gap` 里补救，不要在 `resume` 里补救。** `resume` 在第一条新事件到达时才触发，此时再拉快照，
  会用旧数据覆盖新数据。
- **`setResumePoint` 只影响下一次连接**，不会改动当前连接。

如果服务端根本不发 `id:`，就无从续传，两个信号都不会触发（`drop` 除外）。

### id 必须能原样传回

id 会通过 `Last-Event-ID` 请求头传回服务端，还可能存进 `sessionStorage`。空字符串、含
`\r`、`\n`、`\0`，或首尾带空格的 id，传回来时会变样。因此客户端会**拒绝**这类 id：消息照常投递，
但续传位点保持不变，`invalidIds` 加一，并报告 `reason: "id"` 的 gap。`setResumePoint` 和
从存储读出的值也会经过同样的检查。

## 服务端需要做什么

**传输**

- 响应头设为 `Content-Type: text/event-stream`。
- 不要缓冲或压缩：`proxy_buffering off; proxy_cache off; gzip off;`。
- 每 15–30 秒发一次心跳注释（`: ping\n\n`），很多负载均衡器 60 秒无数据就会断开。配合 `idleTimeout` 使用。

**id**——续传有意义的前提：

1. id 要能通过 `isValidEventId`。
2. 每个事件一个唯一的 id。
3. **先存储，再发送。** id 的含义是“到这里为止都已保存”；否则客户端重连时会请求一个已经不存在的事件。
4. 严格从 `Last-Event-ID` **之后**开始发送；否则请让客户端开启 `resume.dedupe`。

**断开不等于取消。** 标签页隐藏、断网、刷新都会中断请求。任务应继续执行并写入日志，只有用户明确取消才停止。

**快照接口**（gap 后使用）要立即返回当前已存储的数据——没有就返回空，不要等新数据。

**新打开的页面**需要一个只读回放接口，如 `GET ?offset=-1&runId=…`，且不会启动新任务
（见 [`createJoinClient`](#从头回放一次运行)）。

## 示例与演示

- [`demo/consumers/`](https://github.com/hesetiema/sse-client/blob/main/demo/consumers/README.zh-CN.md)——四个小应用：告警中心、测点看板、多标签页、Vue 共享订阅。
- [`demo/`](https://github.com/hesetiema/sse-client/blob/main/demo/README.zh-CN.md)——包含 16 种故障场景的测试服务器、Nginx 配置（正确与错误各一份）、
  浏览器自动化测试和内存探针。

```bash
pnpm build && pnpm demo:server
# 打开 http://127.0.0.1:8787/demo/index.html
```

## 开发

```bash
pnpm install
pnpm test        # vitest
pnpm coverage    # 带覆盖率阈值
pnpm typecheck
pnpm lint
pnpm build       # 输出到 dist/
```

CI 会在 Node 18/20/22 上运行上述检查，并额外有一个 Linux `browser` job：启动演示服务与
Nginx，在无头 Chrome/Chromium 中运行 `pnpm demo:smoke`、`pnpm demo:matrix` 与
`pnpm demo:consumers`。详见 [`demo/README.zh-CN.md`](https://github.com/hesetiema/sse-client/blob/main/demo/README.zh-CN.md)。

## 许可证

[MIT](https://github.com/hesetiema/sse-client/blob/main/LICENSE)
