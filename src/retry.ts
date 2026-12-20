import type { RetryContext, RetryPolicy } from "./options.js";

/** Prevents tight reconnect loops when the server drops the connection immediately. */
export const MIN_RETRY_DELAY = 200;

export interface RetrySettings {
  /** Custom policy; owns the delay completely when present. */
  policy?: RetryPolicy;
  maxRetry?: number;
  baseDelay?: number;
  maxDelay?: number;
  stableAfter?: number;
}

/**
 * Reconnect accounting and delay decisions, independent of any transport.
 *
 * Delay precedence: custom policy, else `Retry-After` on the failed response,
 * else the stream's `retry:` field, else exponential backoff with ±20% jitter.
 * Both server hints are clamped so a broken header cannot park the client for a day.
 */
export class RetryController {
  /** Consecutive retry count; resets once a connection proves stable. */
  attempt = 0;
  private serverDelay: number | undefined;

  constructor(private readonly settings: RetrySettings) {}

  /** The `retry:` field of the stream. */
  hint(delay: number): void {
    this.serverDelay = delay;
  }

  reset(): void {
    this.attempt = 0;
    this.serverDelay = undefined;
  }

  /** Count a finished attempt that lived `elapsed` ms; returns the new attempt number. */
  settle(elapsed: number): number {
    // A connection that lived long enough means the failure was transient.
    if (elapsed >= (this.settings.stableAfter ?? 10_000)) {
      this.attempt = 0;
    }
    this.attempt += 1;
    return this.attempt;
  }

  async decide(context: RetryContext): Promise<number | false> {
    if (this.settings.policy) {
      return await this.settings.policy(context);
    }
    if (context.error && !context.error.retryable) {
      return false;
    }
    if (context.attempt > (this.settings.maxRetry ?? Infinity)) {
      return false;
    }
    return this.backoff(context.attempt, context.error?.retryAfter);
  }

  private backoff(attempt: number, retryAfter?: number): number {
    const maxDelay = this.settings.maxDelay ?? 30_000;
    const hinted = retryAfter ?? this.serverDelay;
    if (hinted !== undefined) {
      return Math.max(Math.min(hinted, maxDelay), MIN_RETRY_DELAY);
    }
    const exponential = Math.min(maxDelay, (this.settings.baseDelay ?? 1000) * 2 ** (attempt - 1));
    const jittered = Math.round(exponential * (0.8 + Math.random() * 0.4));
    return Math.max(jittered, MIN_RETRY_DELAY);
  }
}
