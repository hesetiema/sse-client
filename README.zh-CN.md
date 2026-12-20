# @songfreedom/sse-client

[English](https://github.com/hesetiema/sse-client/blob/main/README.md) · 简体中文

[![npm version](https://img.shields.io/npm/v/%40songfreedom%2Fsse-client)](https://www.npmjs.com/package/@songfreedom/sse-client)
[![license](https://img.shields.io/npm/l/%40songfreedom%2Fsse-client)](https://github.com/hesetiema/sse-client/blob/main/LICENSE)
[![minzip size](https://img.shields.io/bundlephobia/minzip/%40songfreedom%2Fsse-client)](https://bundlephobia.com/package/@songfreedom/sse-client)

一个小巧、零依赖的浏览器端 Server-Sent Events 客户端：基于 `fetch` 传输，带类型的事件分发，
断线自动重连并用 `Last-Event-ID` 续传，空闲看门狗，以及跨组件、跨标签页共享连接。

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
| [`@microsoft/fetch-event-source`](https://github.com/Azure/fetch-event-source) | 已归档。非 2xx 要手动拒绝，否则无限重连；重试间隔固定；不保存 `Last-Event-ID` |

核心客户端 min+gzip 约 6 kB（主入口全部导出约 9 kB），只依赖 `fetch` 和 `ReadableStream`。

## 目录

- [安装](#安装)
- [快速上手](#快速上手)
- [该用哪个 API？](#该用哪个-api)
- [常用写法](#常用写法)
- [API 参考](#api-参考)
- [不丢事件：gap 与 resume](#不丢事件gap-与-resume)
- [服务端需要做什么](#服务端需要做什么)
- [示例与演示](#示例与演示)
- [开发](#开发)

## 安装

```bash
pnpm add @songfreedom/sse-client
# 使用 Vue 入口时：vue 是可选的 peer 依赖
pnpm add @songfreedom/sse-client vue
```

支持所有现代浏览器，以及 Node 18+（SSR、测试）。

| 导入路径 | 内容 |
| --- | --- |
| `@songfreedom/sse-client` | `SSEClient`、共享连接工具、batcher、ring buffer、解析器 |
| `@songfreedom/sse-client/vue` | `useSSE`、`useSharedSSE` |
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

## 该用哪个 API？

先问自己：重复的是什么——消费者、订阅，还是标签页？

| 场景 | 用法 |
| --- | --- |
| 一个消费者、订阅固定 | `new SSEClient(options)`，用完 `close()` |
| 多个组件共享同一连接（固定或可变订阅） | `createSharedSSEClient()` |
| Vue 组件 | `useSSE()` / `useSharedSSE()` |
| 同一个流开在**多个标签页** | `/multi-tab` 中的 `createMultiTabSSE()` |
| 同一页面多处监听，还想知道“当前最新值” | `client.fanout()` |
| 要保留历史，或控制重绘频率 | `createRingBuffer()` + `createBatcher()` |
| 只想旁路观察（埋点、日志） | `client.use(plugin)` |

容易踩的坑：

- **共享连接只有一个 `parse`。** 共享 key 由 `url`、`method`、`body`、`events` 和
  `resume.dedupe` 决定；谁先创建客户端，就用谁的 `parse`。解码方式不同，就用不同的 key。
- **`grace` 不管订阅切换。** 它只在最后一次 `close()` 后延迟关闭连接（适合路由切换）。
  key 一变就会重连，所以滑块这类高频输入要先防抖。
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

### AI / 逐字输出的流

```ts
new SSEClient({
  url: "/api/chat",
  request: { body: { prompt } },
  stream: { endSignal: "[DONE]", reconnectOnEnd: false },
  resume: { dedupe: true },                  // 重放的字会直接显示出来，需去重
});
```

## API 参考

### `new SSEClient(options)`

只有 `url` 必填，其余选项按作用分组。

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `url` | — | 请求地址，含网关前缀和查询参数 |
| `parse` | 原样返回 | 载荷解码函数。导出的 `jsonParse` 在不是 JSON 时退回原始文本 |
| `autoStart` | `true` | 构造时立即连接 |
| **`request`** | | |
| `request.method` | `"POST"` | `"GET"` 或 `"POST"` |
| `request.body` | — | 按 JSON 发送；字符串、`Blob`、`FormData` 原样发送。传函数则每次（重）连前重新求值，请保持无副作用 |
| `request.headers` | — | 对象，或每次（重）连前调用的（可异步）函数 |
| `request.credentials` | `"same-origin"` | 跨域且用 cookie 鉴权时设为 `"include"` |
| `request.fetch` | 全局 `fetch` | 自定义传输 |
| **`resume`** | | |
| `resume.from` | — | 第一次请求使用的 `Last-Event-ID` |
| `resume.persist` | — | 跨刷新保存续传位点。`true` 自动生成存储 key，字符串则直接作为 key。每秒最多写一次 |
| `resume.storage` | `sessionStorage` | `persist` 的存储位置；`null` 表示禁用 |
| `resume.dedupe` | `false` | 丢弃已投递过 id 的事件（防止重连时服务端重发最后一条导致重复）。逐字输出或日志流建议开启；“只关心最新值”的流不必开（记录 id 会占内存） |
| **`retry`** | | 传函数 `(ctx) => 毫秒 \| false` 时，下面几项不再生效 |
| `retry.max` | `Infinity` | 最大重试次数 |
| `retry.baseDelay` | `1000` | 首次重试延迟（ms） |
| `retry.maxDelay` | `30000` | 退避上限（ms） |
| `retry.stableAfter` | `10000` | 连接存活超过该时长，重试计数清零 |
| **`stream`** | | |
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
| `fanout()` | 一条 `"*"` 监听转发给多个消费者，并记住每个事件的最新值，晚挂载的组件无需干等即可渲染（不留历史）：`on()`、`latest(event)`、`latestAll()`、`count()`、`dispose()` |
| `use(plugin)` | 立即执行 `plugin(client)`；若返回函数，则在 `close()` 时执行 |

### 错误

`SSEError.kind`：

| `kind` | 原因 | 默认是否重试 |
| --- | --- | --- |
| `http` | 非 2xx 响应（`error.status`） | 仅 408、425、429、5xx |
| `network` | DNS 失败、连接被重置等 | 是 |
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

`deriveShareKey(options)` 根据 `url`、`method`、`body`（函数会先调用）、`events` 和
`resume.dedupe` 生成稳定的 key。对象的键会排序，数组按集合比较。

### Vue

| | `useSSE(options)` | `useSharedSSE(options)` |
| --- | --- | --- |
| 适用 | 单个组件、订阅固定 | 多组件共享连接（固定或可变订阅） |
| 选项 | 客户端选项 + `immediate`、`when` | `subscription: () => options \| null`（响应式）、`when`、`grace`、`keyOf` |
| 返回 | `status`、`lastEvent`、`error`（ref），`client`、`on`、`onGap`、`onResume`、`start`、`stop`、`restart`、`dispose` | 同左，另有 `key`（ref）和 `configure()`；`client` 可能为 `null` |

两者都不保存消息历史，需要时配合 `createRingBuffer`。`stop()` 后仍可再次使用，`dispose()`
则彻底结束。`subscription` 返回 `null` 即停止消费。

```ts
const floor = ref("F1");
const { status, dispose } = useSharedSSE({
  grace: 5_000,
  subscription: () => ({ url: "/api/push", request: { body: { floorId: floor.value } } }),
});
onUnmounted(dispose);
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
（JSON 没问题）。`channel` 可覆盖默认频道名（默认通过 `deriveShareKey` 生成）。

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

## 许可证

[MIT](https://github.com/hesetiema/sse-client/blob/main/LICENSE)
