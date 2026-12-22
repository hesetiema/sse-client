import { describe, expect, it } from "vitest";
import { jsonParse } from "./decode";
import { presets } from "./presets";

describe("presets", () => {
  it("builds telemetry defaults and lets caller options override them", () => {
    const base = presets.telemetry({ url: "/api/iot" });
    expect(base.url).toBe("/api/iot");
    expect(base.parse).toBe(jsonParse);
    expect(base.resume).toEqual({ dedupe: false });
    expect(base.stream).toEqual({
      connectTimeout: 10_000,
      idleTimeout: 45_000,
      reconnectOnEnd: true,
    });
    expect(base.limits).toEqual({ overflowPolicy: "drop", yieldEvery: 50 });

    const overridden = presets.telemetry({
      url: "/api/iot",
      stream: { idleTimeout: 20_000 },
      limits: { yieldEvery: 10 },
      request: { body: { floor: "F1" } },
    });
    expect(overridden.stream).toEqual({
      connectTimeout: 10_000,
      idleTimeout: 20_000,
      reconnectOnEnd: true,
    });
    expect(overridden.limits).toEqual({ overflowPolicy: "drop", yieldEvery: 10 });
    expect(overridden.request).toEqual({ body: { floor: "F1" } });
  });

  it("builds reliable defaults with persistence, dedupe, and strict protocol handling", () => {
    const opts = presets.reliable({
      url: "/api/alarms",
      hooks: { gap: () => undefined },
    });
    expect(opts.parse).toBe(jsonParse);
    expect(opts.resume).toEqual({ persist: true, dedupe: true });
    expect(opts.stream).toEqual({
      connectTimeout: 10_000,
      idleTimeout: 45_000,
      reconnectOnEnd: true,
      strictContentType: true,
    });
    expect(opts.limits).toEqual({ overflowPolicy: "close" });
    expect(opts.hooks?.gap).toBeTypeOf("function");
  });

  it("builds llm defaults and preserves custom retry policy functions", () => {
    const base = presets.llm({ url: "/api/chat", request: { body: { prompt: "hi" } } });
    expect(base.parse).toBe(jsonParse);
    expect(base.resume).toEqual({ dedupe: true });
    expect(base.stream).toEqual({
      endSignal: "[DONE]",
      reconnectOnEnd: false,
      connectTimeout: 15_000,
      idleTimeout: 60_000,
    });
    expect(base.retry).toEqual({ max: 3, baseDelay: 500, maxDelay: 5_000 });

    // Object retry merges with preset knobs.
    const merged = presets.llm({ url: "/api/chat", retry: { max: 5 } });
    expect(merged.retry).toEqual({ max: 5, baseDelay: 500, maxDelay: 5_000 });

    // Function retry replaces preset knobs completely.
    const policy = () => 100;
    const custom = presets.llm({ url: "/api/chat", retry: policy });
    expect(custom.retry).toBe(policy);
  });
});
