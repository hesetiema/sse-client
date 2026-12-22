import { describe, expect, it, vi } from "vitest";
import { BackpressureController } from "./backpressure";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("BackpressureController", () => {
  it("returns null when no waiter is paused", () => {
    const hooks = { suspendIdle: vi.fn(), resumeIdle: vi.fn() };
    const controller = new BackpressureController(hooks);
    expect(controller.wait(new AbortController().signal)).toBeNull();

    const off = controller.register(() => null);
    expect(controller.wait(new AbortController().signal)).toBeNull();
    off();

    expect(hooks.suspendIdle).not.toHaveBeenCalled();
    expect(hooks.resumeIdle).not.toHaveBeenCalled();
  });

  it("waits for every registered waiter and resumes the idle watchdog once", async () => {
    const hooks = { suspendIdle: vi.fn(), resumeIdle: vi.fn() };
    const controller = new BackpressureController(hooks);
    const first = deferred();
    const second = deferred();
    const offFirst = controller.register(() => first.promise);
    controller.register(() => null);
    const off = controller.register(() => second.promise);

    const waiting = controller.wait(new AbortController().signal);
    expect(waiting).toBeInstanceOf(Promise);
    expect(hooks.suspendIdle).toHaveBeenCalledTimes(1);
    expect(hooks.resumeIdle).not.toHaveBeenCalled();

    first.resolve();
    await Promise.resolve();
    expect(hooks.resumeIdle).not.toHaveBeenCalled();

    second.resolve();
    await waiting;
    expect(hooks.resumeIdle).toHaveBeenCalledTimes(1);

    // Unregistered waiters are no longer consulted; a waiter returning null does not pause.
    offFirst();
    off();
    expect(controller.wait(new AbortController().signal)).toBeNull();
  });

  it("rejects when the attempt aborts while waiting", async () => {
    const hooks = { suspendIdle: vi.fn(), resumeIdle: vi.fn() };
    const controller = new BackpressureController(hooks);
    const gate = deferred();
    controller.register(() => gate.promise);
    const abort = new AbortController();

    const waiting = controller.wait(abort.signal);
    abort.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });

    // The gate resolving afterwards must not re-arm the idle watchdog.
    gate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(hooks.resumeIdle).not.toHaveBeenCalled();
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const hooks = { suspendIdle: vi.fn(), resumeIdle: vi.fn() };
    const controller = new BackpressureController(hooks);
    controller.register(() => deferred().promise);
    const abort = new AbortController();
    abort.abort();

    await expect(controller.wait(abort.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(hooks.resumeIdle).not.toHaveBeenCalled();
  });
});
