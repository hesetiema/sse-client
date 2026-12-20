import { describe, expect, it, vi } from "vitest";
import { Emitter, StreamBus } from "./emitter.js";
import { SSEError } from "./errors.js";
import type { SSEMessage } from "./types.js";

const message = (event: string, data: unknown = "x"): SSEMessage => ({
  id: "1",
  event,
  data,
  raw: String(data),
  receivedAt: 0,
});

describe("Emitter", () => {
  it("delivers in subscription order and supports unsubscribe", () => {
    const emitter = new Emitter<{ tick: [number] }>(() => {});
    const calls: string[] = [];

    const offA = emitter.on("tick", (n) => calls.push(`a:${n}`));
    emitter.on("tick", (n) => calls.push(`b:${n}`));

    emitter.emit("tick", 1);
    offA();
    emitter.emit("tick", 2);

    expect(calls).toEqual(["a:1", "b:1", "b:2"]);
  });

  it("snapshots handlers so unsubscribing during emit does not skip others", () => {
    const emitter = new Emitter<{ tick: [number] }>(() => {});
    const calls: string[] = [];

    const offFirst = emitter.on("tick", () => {
      calls.push("first");
      offFirst();
    });
    emitter.on("tick", () => calls.push("second"));

    emitter.emit("tick", 1);
    emitter.emit("tick", 2);

    expect(calls).toEqual(["first", "second", "second"]);
  });

  it("reports throwing handlers and continues delivering to the rest", () => {
    const report = vi.fn();
    const emitter = new Emitter<{ tick: [number] }>(report);
    const boom = new Error("boom");
    const after = vi.fn();

    emitter.on("tick", () => {
      throw boom;
    });
    emitter.on("tick", after);

    emitter.emit("tick", 42);

    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(boom);
    expect(after).toHaveBeenCalledWith(42);
  });

  it("clear removes all handlers", () => {
    const emitter = new Emitter<{ a: []; b: [] }>(() => {});
    const fnA = vi.fn();
    const fnB = vi.fn();

    emitter.on("a", fnA);
    emitter.on("b", fnB);
    emitter.clear();

    emitter.emit("a");
    emitter.emit("b");

    expect(fnA).not.toHaveBeenCalled();
    expect(fnB).not.toHaveBeenCalled();
  });
});

describe("StreamBus", () => {
  it("dispatches to message hooks, then named handlers, then wildcard", () => {
    const bus = new StreamBus<{ A: number }>(() => {});
    const order: string[] = [];

    bus.onMessage(() => order.push("message"));
    bus.on("A", (data) => order.push(`named:${data}`));
    bus.on("*", (data, msg) => order.push(`*:${msg.event}:${data}`));

    bus.dispatch(message("A", 7));

    expect(order).toEqual(["message", "named:7", "*:A:7"]);
  });

  it("does not deliver an event literally named '*' twice", () => {
    const bus = new StreamBus(() => {});
    const wild = vi.fn();

    bus.on("*", wild);
    bus.dispatch(message("*", "payload"));

    expect(wild).toHaveBeenCalledTimes(1);
  });

  it("once delivers only once and can be unsubscribed before firing", () => {
    const bus = new StreamBus<{ A: string; B: string }>(() => {});
    const receivedA: string[] = [];
    const receivedB: string[] = [];

    bus.once("A", (data) => receivedA.push(data));
    const offB = bus.once("B", (data) => receivedB.push(data));
    offB();

    bus.dispatch(message("A", "1"));
    bus.dispatch(message("A", "2"));
    bus.dispatch(message("B", "1"));

    expect(receivedA).toEqual(["1"]);
    expect(receivedB).toEqual([]);
  });

  it("delivers gap/close lifecycle events and clears lifecycle + named handlers", () => {
    const bus = new StreamBus(() => {});
    const onGap = vi.fn();
    const onClose = vi.fn();
    const onEvent = vi.fn();

    bus.onGap(onGap);
    bus.onClose(onClose);
    bus.on("A", onEvent);

    const err = new SSEError("fail", { kind: "network", retryable: true });
    bus.emit("gap", { reason: "reconnect", lastId: "3", attempt: 1 });
    bus.emit("close", "error", err);

    expect(onGap).toHaveBeenCalledWith({ reason: "reconnect", lastId: "3", attempt: 1 });
    expect(onClose).toHaveBeenCalledWith("error", err);

    bus.clear();
    bus.emit("gap", { reason: "drop", lastId: "4", attempt: 2 });
    bus.dispatch(message("A", 1));

    expect(onGap).toHaveBeenCalledTimes(1);
    expect(onEvent).not.toHaveBeenCalled();
  });
});
