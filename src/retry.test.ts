import { afterEach, describe, expect, it, vi } from "vitest";
import { SSEError } from "./errors.js";
import { MIN_RETRY_DELAY, RetryController } from "./retry.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("RetryController", () => {
  it("increments attempts and resets after a stable connection", () => {
    const retry = new RetryController({ stableAfter: 5000 });

    expect(retry.settle(1000)).toBe(1);
    expect(retry.settle(2000)).toBe(2);
    expect(retry.settle(5000)).toBe(1);
    expect(retry.attempt).toBe(1);

    retry.reset();
    expect(retry.attempt).toBe(0);
  });

  it("stops on non-retryable errors and when maxRetry is exceeded", async () => {
    const retry = new RetryController({ maxRetry: 2 });
    const fatal = new SSEError("unauthorized", { kind: "http", status: 401, retryable: false });
    const net = new SSEError("drop", { kind: "network", retryable: true });

    expect(await retry.decide({ attempt: 1, error: fatal, elapsed: 100 })).toBe(false);
    expect(await retry.decide({ attempt: 3, error: net, elapsed: 100 })).toBe(false);
  });

  it("prefers Retry-After over stream retry: hint and clamps both", async () => {
    const retry = new RetryController({ maxDelay: 10_000 });
    retry.hint(3_000);

    const withHeader = new SSEError("rate limited", {
      kind: "http",
      status: 429,
      retryable: true,
      retryAfter: 5_000,
    });
    expect(await retry.decide({ attempt: 1, error: withHeader, elapsed: 0 })).toBe(5_000);

    const tooLarge = new SSEError("rate limited", {
      kind: "http",
      status: 429,
      retryable: true,
      retryAfter: 99_999,
    });
    expect(await retry.decide({ attempt: 1, error: tooLarge, elapsed: 0 })).toBe(10_000);

    const tooSmall = new SSEError("drop", { kind: "network", retryable: true, retryAfter: 10 });
    expect(await retry.decide({ attempt: 1, error: tooSmall, elapsed: 0 })).toBe(MIN_RETRY_DELAY);

    // Without Retry-After, falls back to the stream's `retry:` hint.
    expect(await retry.decide({ attempt: 1, elapsed: 0 })).toBe(3_000);

    // reset() forgets the server hint.
    retry.reset();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    expect(await retry.decide({ attempt: 1, elapsed: 0 })).toBe(1_000);
  });

  it("uses exponential backoff with ±20% jitter", async () => {
    const retry = new RetryController({ baseDelay: 1_000, maxDelay: 30_000 });

    vi.spyOn(Math, "random").mockReturnValue(0);
    expect(await retry.decide({ attempt: 2, elapsed: 0 })).toBe(1_600);

    vi.spyOn(Math, "random").mockReturnValue(1);
    expect(await retry.decide({ attempt: 2, elapsed: 0 })).toBe(2_400);
  });

  it("delegates completely to a custom async retry policy", async () => {
    const policy = vi.fn(async () => 42);
    const retry = new RetryController({ policy, maxRetry: 0 });
    const fatal = new SSEError("unauthorized", { kind: "http", status: 401, retryable: false });

    expect(await retry.decide({ attempt: 5, error: fatal, elapsed: 10 })).toBe(42);
    expect(policy).toHaveBeenCalledWith({ attempt: 5, error: fatal, elapsed: 10 });
  });
});
