import { afterEach, describe, expect, it, vi } from "vitest";
import { Watchdog } from "./watchdog.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("Watchdog", () => {
  it("restarts the idle timer on every armIdle call", () => {
    vi.useFakeTimers();
    const onIdle = vi.fn();
    const watchdog = new Watchdog({
      idleTimeout: 1000,
      rotateInterval: 0,
      onIdle,
      onRotate: vi.fn(),
    });

    watchdog.armIdle();
    vi.advanceTimersByTime(700);
    watchdog.armIdle();
    vi.advanceTimersByTime(700);
    expect(onIdle).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("fires rotate once after rotateInterval and supports clear()", () => {
    vi.useFakeTimers();
    const onIdle = vi.fn();
    const onRotate = vi.fn();
    const watchdog = new Watchdog({
      idleTimeout: 500,
      rotateInterval: 2000,
      onIdle,
      onRotate,
    });

    watchdog.armIdle();
    watchdog.armRotate();
    watchdog.clearIdle();

    vi.advanceTimersByTime(2000);
    expect(onIdle).not.toHaveBeenCalled();
    expect(onRotate).toHaveBeenCalledTimes(1);

    watchdog.armIdle();
    watchdog.armRotate();
    watchdog.clear();

    vi.advanceTimersByTime(5000);
    expect(onIdle).not.toHaveBeenCalled();
    expect(onRotate).toHaveBeenCalledTimes(1);
  });

  it("does nothing when timeouts are 0", () => {
    vi.useFakeTimers();
    const onIdle = vi.fn();
    const onRotate = vi.fn();
    const watchdog = new Watchdog({
      idleTimeout: 0,
      rotateInterval: 0,
      onIdle,
      onRotate,
    });

    watchdog.armIdle();
    watchdog.armRotate();
    vi.advanceTimersByTime(60_000);

    expect(onIdle).not.toHaveBeenCalled();
    expect(onRotate).not.toHaveBeenCalled();
  });
});
