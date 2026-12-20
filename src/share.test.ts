import { afterEach, describe, expect, it, vi } from "vitest";
import type { SSEClient } from "./client";
import { StreamBus } from "./emitter";
import {
  closeAllSharedSSEClients,
  createSharedSSEClient,
  deriveShareKey,
  getSharedSSEClientCount,
} from "./share";
import type { SSEGapInfo, SSEMessage, SSEResumeInfo, SSEStatus } from "./types";

afterEach(() => {
  closeAllSharedSSEClients();
  vi.useRealTimers();
});

const message = (event: string, data: unknown): SSEMessage => ({
  id: "1",
  event,
  data,
  raw: "",
  receivedAt: 0,
});

/** Black-box stub implementing only the public `SSEClient` surface `createSharedSSEClient` uses. */
function fakeClient() {
  const bus = new StreamBus(() => {});
  let closed = false;
  return {
    status: "idle" as SSEStatus,
    get closed() {
      return closed;
    },
    close() {
      closed = true;
    },
    restart: vi.fn(),
    setResumePoint: vi.fn(),
    on: bus.on,
    once: bus.once,
    onMessage: bus.onMessage,
    onStatus: bus.onStatus,
    onError: bus.onError,
    onOpen: bus.onOpen,
    onClose: bus.onClose,
    onGap: bus.onGap,
    onResume: bus.onResume,
    emit(event: string, data: unknown) {
      bus.dispatch(message(event, data));
    },
    emitGap(info: SSEGapInfo) {
      bus.emit("gap", info);
    },
    emitResume(info: SSEResumeInfo) {
      bus.emit("resume", info);
    },
  };
}

type FakeClient = ReturnType<typeof fakeClient>;
const asClient = (stub: FakeClient) => stub as unknown as SSEClient;

function makeFactory() {
  const created: FakeClient[] = [];
  const create = vi.fn(() => {
    const stub = fakeClient();
    created.push(stub);
    return asClient(stub);
  });
  return { created, create };
}

describe("deriveShareKey", () => {
  it("treats arrays as sets and ignores object key order", () => {
    const a = deriveShareKey({ url: "/s", request: { body: [{ ids: [1, 2], type: "X" }] } });
    const b = deriveShareKey({ url: "/s", request: { body: [{ type: "X", ids: [2, 1] }] } });

    expect(a).toBe(b);
  });

  it("keeps different subscriptions apart", () => {
    const a = deriveShareKey({ url: "/s", request: { body: [{ floorId: "F1" }] } });
    const b = deriveShareKey({ url: "/s", request: { body: [{ floorId: "F2" }] } });
    const c = deriveShareKey({ url: "/other", request: { body: [{ floorId: "F1" }] } });

    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
  });

  it("can keep array order significant", () => {
    const a = deriveShareKey({ url: "/s", request: { body: [{ ids: [1, 2] }] } });
    const b = deriveShareKey(
      { url: "/s", request: { body: [{ ids: [2, 1] }] } },
      { sortArrays: false },
    );

    expect(a).not.toBe(b);
    expect(b).toBe(
      deriveShareKey({ url: "/s", request: { body: [{ ids: [2, 1] }] } }, { sortArrays: false }),
    );
  });

  it("separates event allow-lists", () => {
    const a = deriveShareKey({ url: "/s", stream: { events: ["A"] } });
    const b = deriveShareKey({ url: "/s", stream: { events: ["A", "B"] } });

    expect(a).not.toBe(b);
  });
});

describe("createSharedSSEClient", () => {
  it("buffers listeners until configure, then delivers to them", () => {
    const { created, create } = makeFactory();
    const handle = createSharedSSEClient({ create });
    const received: unknown[] = [];

    handle.on("A", (data) => received.push(data));
    expect(handle.configured).toBe(false);
    expect(handle.client).toBeNull();
    expect(handle.status).toBe("idle");
    expect(create).not.toHaveBeenCalled();

    const key = handle.configure({ url: "/s" });
    expect(key).toBe(handle.key);
    expect(handle.configured).toBe(true);

    created[0]!.emit("A", { v: 1 });
    expect(received).toEqual([{ v: 1 }]);
    handle.release();
  });

  it("does nothing when configured twice with the same subscription", () => {
    const { create } = makeFactory();
    const handle = createSharedSSEClient({ create });

    handle.configure({ url: "/s", request: { body: [{ ids: [1, 2] }] } });
    const first = handle.client;
    handle.configure({ url: "/s", request: { body: [{ ids: [2, 1] }] } });

    expect(create).toHaveBeenCalledTimes(1);
    expect(handle.client).toBe(first);
    handle.release();
  });

  it("moves listeners to the new connection and releases the old one", () => {
    const { created, create } = makeFactory();
    const handle = createSharedSSEClient({ create });
    const received: unknown[] = [];

    handle.on("A", (data) => received.push(data));
    handle.configure({ url: "/s", request: { body: [{ floorId: "F1" }] } });
    const first = created[0]!;

    handle.configure({ url: "/s", request: { body: [{ floorId: "F2" }] } });
    const second = created[1]!;

    expect(second).not.toBe(first);
    expect(first.closed).toBe(true);
    expect(getSharedSSEClientCount()).toBe(1);

    first.emit("A", "stale");
    expect(received).toEqual([]);
    second.emit("A", "fresh");
    expect(received).toEqual(["fresh"]);
    handle.release();
  });

  it("moves to an existing connection instead of opening a duplicate", () => {
    const { created, create } = makeFactory();
    const a = createSharedSSEClient({ create });
    const b = createSharedSSEClient({ create });

    a.configure({ url: "/s", request: { body: [{ floorId: "F1" }] } });
    b.configure({ url: "/s", request: { body: [{ floorId: "F1" }] } });
    expect(create).toHaveBeenCalledTimes(1);

    b.configure({ url: "/s", request: { body: [{ floorId: "F2" }] } });
    expect(create).toHaveBeenCalledTimes(2);

    // a is untouched by b's switch: its client is still open and delivering
    expect(created[0]!.closed).toBe(false);
    const received: unknown[] = [];
    a.on("A", (data) => received.push(data));
    created[0]!.emit("A", 1);
    expect(received).toEqual([1]);

    a.release();
    b.release();
  });

  it("keeps the connection open during the grace period", () => {
    vi.useFakeTimers();
    const { create } = makeFactory();
    const first = createSharedSSEClient({ create, grace: 5000 });
    first.configure({ url: "/s" });
    const client = first.client;
    first.release();

    expect(client?.closed).toBe(false);
    expect(getSharedSSEClientCount()).toBe(1);

    vi.advanceTimersByTime(5000);
    expect(client?.closed).toBe(true);
    expect(getSharedSSEClientCount()).toBe(0);
  });

  it("a remount during the grace period reuses the connection", () => {
    vi.useFakeTimers();
    const { create } = makeFactory();
    const first = createSharedSSEClient({ create, grace: 5000 });
    first.configure({ url: "/s" });
    const client = first.client;
    first.release();

    const second = createSharedSSEClient({ create, grace: 5000 });
    second.configure({ url: "/s" });

    expect(create).toHaveBeenCalledTimes(1);
    expect(second.client).toBe(client);
    expect(client?.closed).toBe(false);

    vi.advanceTimersByTime(5000);
    expect(client?.closed).toBe(false);
    second.release();
  });

  it("unsubscribing stops delivery and release is idempotent", () => {
    const { created, create } = makeFactory();
    const handle = createSharedSSEClient({ create });
    const received: unknown[] = [];

    const off = handle.on("A", (data) => received.push(data));
    handle.configure({ url: "/s" });
    created[0]!.emit("A", 1);
    off();
    created[0]!.emit("A", 2);
    expect(received).toEqual([1]);

    const client = created[0]!;
    handle.release();
    handle.release();
    expect(client.closed).toBe(true);
  });

  it("ignores configure and subscriptions after release", () => {
    const { create } = makeFactory();
    const handle = createSharedSSEClient({ create });
    handle.release();

    expect(handle.configure({ url: "/s" })).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(handle.on("A", () => {})).toBeTypeOf("function");
  });

  it("delivers gap and resume reports from the client it ends up on", () => {
    const { created, create } = makeFactory();
    const handle = createSharedSSEClient({ create });
    const gaps: SSEGapInfo[] = [];
    const resumes: SSEResumeInfo[] = [];

    handle.onGap((info) => gaps.push(info));
    handle.onResume((info) => resumes.push(info));

    handle.configure({ url: "/s", request: { body: [{ floorId: "F1" }] } });
    const first = created[0]!;
    first.emitGap({ reason: "reconnect", lastId: "1", attempt: 1 });
    first.emitResume({ lastId: "1", firstId: "2", skipped: 1, continuous: true, attempt: 1 });

    expect(gaps).toEqual([{ reason: "reconnect", lastId: "1", attempt: 1 }]);
    expect(resumes).toEqual([
      { lastId: "1", firstId: "2", skipped: 1, continuous: true, attempt: 1 },
    ]);

    handle.configure({ url: "/s", request: { body: [{ floorId: "F2" }] } });
    const second = created[1]!;
    first.emitGap({ reason: "reconnect", lastId: "2", attempt: 2 });
    second.emitGap({ reason: "resume", lastId: "3", attempt: 0 });

    expect(gaps).toHaveLength(2);
    expect(gaps[1]).toEqual({ reason: "resume", lastId: "3", attempt: 0 });
    handle.release();
  });

  it("close releases the reference but keeps the handle reusable", () => {
    const { created, create } = makeFactory();
    const handle = createSharedSSEClient({ create });
    handle.configure({ url: "/s" });
    const received: unknown[] = [];
    handle.on("A", (data) => received.push(data));

    handle.close();
    expect(handle.configured).toBe(false);
    expect(getSharedSSEClientCount()).toBe(0);

    handle.configure({ url: "/s" });
    created[1]!.emit("A", "again");
    expect(received).toEqual(["again"]);
    handle.release();
  });

  it("supports once, restart and setResumePoint across switches", () => {
    const { created, create } = makeFactory();
    const handle = createSharedSSEClient({ create });
    const received: unknown[] = [];
    handle.once("A", (data) => received.push(data));

    handle.configure({ url: "/s", request: { body: { floor: "F1" } } });
    // Switch before the event arrives: once() must follow the subscription.
    handle.configure({ url: "/s", request: { body: { floor: "F2" } } });
    const second = created[1]!;
    second.emit("A", 1);
    second.emit("A", 2);
    expect(received).toEqual([1]);

    handle.setResumePoint("99");
    handle.restart();
    expect(second.setResumePoint).toHaveBeenCalledWith("99");
    expect(second.restart).toHaveBeenCalledTimes(1);

    handle.release();
  });
});
