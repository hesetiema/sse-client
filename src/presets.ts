import { jsonParse } from "./decode.js";
import type { SSEClientOptions } from "./options.js";

type PresetDefaults = Omit<SSEClientOptions, "url">;

function mergePreset(defaults: PresetDefaults, options: SSEClientOptions): SSEClientOptions {
  const retry =
    typeof options.retry === "function"
      ? options.retry
      : defaults.retry || options.retry
        ? {
            ...(typeof defaults.retry === "object" ? defaults.retry : undefined),
            ...options.retry,
          }
        : undefined;

  return {
    ...defaults,
    ...options,
    request: defaults.request || options.request ? { ...defaults.request, ...options.request } : undefined,
    resume: defaults.resume || options.resume ? { ...defaults.resume, ...options.resume } : undefined,
    retry,
    stream: defaults.stream || options.stream ? { ...defaults.stream, ...options.stream } : undefined,
    limits: defaults.limits || options.limits ? { ...defaults.limits, ...options.limits } : undefined,
    hooks: defaults.hooks || options.hooks ? { ...defaults.hooks, ...options.hooks } : undefined,
  };
}

/**
 * Scenario QoS presets inspired by ROS 2 / DDS QoS profiles.
 *
 * Each preset returns a regular `SSEClientOptions` object where caller-supplied
 * fields always override the preset defaults, so it works with `new SSEClient()`,
 * `createSharedSSEClient()`, `createMultiTabSSE()`, `useSSE()` and `useSharedSSE()`.
 */
export const presets = {
  /**
   * IoT telemetry / live dashboards (latest-value wins).
   * - `jsonParse` decoder
   * - No dedupe overhead (duplicates are harmless for latest-value points)
   * - Drops oversized frames instead of tearing down the stream
   * - Yields every 50 events to keep the UI responsive
   * - 10s connect timeout, 45s idle watchdog
   */
  telemetry(options: SSEClientOptions): SSEClientOptions {
    return mergePreset(
      {
        parse: jsonParse,
        resume: { dedupe: false },
        stream: {
          connectTimeout: 10_000,
          idleTimeout: 45_000,
          reconnectOnEnd: true,
        },
        limits: {
          overflowPolicy: "drop",
          yieldEvery: 50,
        },
      },
      options,
    );
  },

  /**
   * Alarms, audit trails and log streams (no silent loss, no duplicates).
   * - `jsonParse` decoder
   * - Persists `Last-Event-ID` across reloads + bounded dedupe window
   * - Strict content-type & protocol overflow (`"close"`) so loss is never silent
   * - 10s connect timeout, 45s idle watchdog
   */
  reliable(options: SSEClientOptions): SSEClientOptions {
    return mergePreset(
      {
        parse: jsonParse,
        resume: {
          persist: true,
          dedupe: true,
        },
        stream: {
          connectTimeout: 10_000,
          idleTimeout: 45_000,
          reconnectOnEnd: true,
          strictContentType: true,
        },
        limits: {
          overflowPolicy: "close",
        },
      },
      options,
    );
  },

  /**
   * AI / LLM token streaming (OpenAI-style `[DONE]` sentinel).
   * - `jsonParse` decoder
   * - Bounded dedupe so replayed tokens are never duplicated in output
   * - Stops cleanly on `[DONE]` or normal server close (`reconnectOnEnd: false`)
   * - Bounded fast retries (`max: 3`), 15s connect timeout, 60s idle watchdog
   */
  llm(options: SSEClientOptions): SSEClientOptions {
    return mergePreset(
      {
        parse: jsonParse,
        resume: { dedupe: true },
        stream: {
          endSignal: "[DONE]",
          reconnectOnEnd: false,
          connectTimeout: 15_000,
          idleTimeout: 60_000,
        },
        retry: {
          max: 3,
          baseDelay: 500,
          maxDelay: 5_000,
        },
      },
      options,
    );
  },
} as const;
