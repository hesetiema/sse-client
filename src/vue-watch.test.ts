import { afterEach, describe, expect, it, vi } from "vitest";

// Vue 3.5 returns a callable with a `.stop` method; the peer range also allows
// versions whose `watchEffect` returns a plain `{ stop() }` handle. This file
// covers that second shape by mocking only `watchEffect`.
const { stop } = vi.hoisted(() => ({ stop: vi.fn() }));

vi.mock("vue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vue")>();
  return {
    ...actual,
    watchEffect: () => ({ stop }),
  };
});

import { useSSE } from "./vue";

afterEach(() => {
  stop.mockClear();
});

describe("watchEffect handle compatibility", () => {
  it("disposes a watcher that only exposes stop()", () => {
    const view = useSSE({
      url: "/s",
      immediate: false,
      when: () => false,
    });

    view.dispose();
    expect(stop).toHaveBeenCalledTimes(1);

    // dispose() is idempotent: the watcher is stopped once.
    view.dispose();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
