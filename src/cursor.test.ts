import { afterEach, describe, expect, it, vi } from "vitest";
import { ResumeCursor } from "./cursor.js";
import type { ResumeStorage } from "./resume.js";

function memoryStorage(initial: Record<string, string> = {}): ResumeStorage & {
  entries: Map<string, string>;
} {
  const entries = new Map<string, string>(Object.entries(initial));
  return {
    entries,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ResumeCursor", () => {
  it("prefers explicit from over storage and drops invalid seeds", () => {
    const storage = memoryStorage({ k: "stored" });
    const hooks = { invalid: vi.fn(), resumed: vi.fn() };

    const explicit = new ResumeCursor(
      { from: "10", key: "k", storage, dedupe: false },
      hooks,
    );
    expect(explicit.lastEventId).toBe("10");
    expect(explicit.invalidIds).toBe(0);

    const bad = new ResumeCursor(
      { from: "bad\nid", key: "k", storage, dedupe: false },
      hooks,
    );
    expect(bad.lastEventId).toBe("");
    expect(bad.invalidIds).toBe(1);
    expect(hooks.invalid).not.toHaveBeenCalled();
  });

  it("defers propose() until take() and rejects invalid ids", () => {
    const hooks = { invalid: vi.fn(), resumed: vi.fn() };
    const cursor = new ResumeCursor({ key: null, storage: null, dedupe: false }, hooks);

    cursor.accept("1");
    cursor.propose("5");
    expect(cursor.lastEventId).toBe("1");

    cursor.propose("bad\r\nid");
    expect(cursor.invalidIds).toBe(1);
    expect(hooks.invalid).toHaveBeenCalledTimes(1);

    // Invalid proposal did not overwrite the valid pending one.
    expect(cursor.take()).toBe("5");
    expect(cursor.lastEventId).toBe("5");
  });

  it("verifies resume before dedupe and reports invalid inbound ids once", () => {
    const hooks = { invalid: vi.fn(), resumed: vi.fn() };
    const cursor = new ResumeCursor(
      { from: "10", key: null, storage: null, dedupe: true },
      hooks,
    );

    expect(cursor.accept("10")).toBe("10");
    cursor.connected();

    // First invalid inbound id keeps the previous id and reports once.
    expect(cursor.accept("bad\nid")).toBe("10");
    expect(cursor.accept("also\0bad")).toBe("10");
    expect(cursor.invalidIds).toBe(2);
    expect(hooks.invalid).toHaveBeenCalledTimes(1);

    // Replayed id still triggers resume verification, then is suppressed by dedupe.
    expect(cursor.accept("10")).toBeNull();
    expect(hooks.resumed).toHaveBeenCalledWith("10", "10");
    expect(cursor.duplicates).toBe(1);

    // After reset(), the same id is accepted again and invalid reporting re-arms.
    cursor.reset();
    expect(cursor.accept("10")).toBe("10");
    expect(cursor.accept("bad\nid")).toBe("10");
    expect(hooks.invalid).toHaveBeenCalledTimes(2);
  });

  it("throttles persistence writes and flushes immediately on flush()", () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const setItem = vi.spyOn(storage, "setItem");
    const cursor = new ResumeCursor(
      { key: "k", storage, dedupe: false },
      { invalid: vi.fn(), resumed: vi.fn() },
    );

    cursor.accept("1");
    cursor.accept("2");
    expect(setItem).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(setItem).toHaveBeenCalledWith("k", "2");

    cursor.accept("3");
    cursor.flush();
    expect(setItem).toHaveBeenCalledTimes(2);
    expect(setItem).toHaveBeenLastCalledWith("k", "3");
  });
});
