import type { SSEError } from "./errors.js";
import type { SSECloseReason, SSEMessage, Unsubscribe } from "./types.js";

/**
 * Queue overflow policy for slow `AsyncIterable` consumers when `maxQueueSize` is set:
 * - `"drop-oldest"`: evict the oldest buffered message so latest telemetry wins (default).
 * - `"drop-newest"`: discard incoming messages so the head of a log/audit sequence is kept.
 * - `"pause"`: keep all messages and suspend pulling from the underlying `ReadableStream`
 *   until the consumer drains the queue, propagating backpressure down to the TCP layer.
 */
export type BackpressurePolicy = "drop-oldest" | "drop-newest" | "pause";

/** Options for `client.messages(options)`. */
export interface SSEMessagesOptions {
  /** Stop iterating when this signal aborts (without closing the client unless `closeOnReturn` is true). */
  signal?: AbortSignal;
  /**
   * Maximum buffered messages waiting for a slow consumer (defaults to `Infinity`).
   * Behaviour when full is governed by `overflowPolicy`.
   */
  maxQueueSize?: number;
  /**
   * What happens when `maxQueueSize` is reached, defaults to `"drop-oldest"`.
   * Use `"drop-newest"` or `"pause"` for logs/audit streams where the head must not be lost.
   */
  overflowPolicy?: BackpressurePolicy;
  /**
   * Close the underlying client when the iterator exits early (`break`, `return()`,
   * `throw()`, or `signal` abort). Defaults to `false` so other listeners on the
   * same client are not disturbed.
   */
  closeOnReturn?: boolean;
}

/** Internal hook registered by `"pause"` iterators so `pump()` awaits drain before reading more bytes. */
export type BackpressureWaiter = () => Promise<void> | null;

/** Minimal surface `createMessageIterator` needs from `SSEClient`. */
export interface MessageIterableSource {
  readonly closed: boolean;
  onMessage(handler: (message: SSEMessage) => void): Unsubscribe;
  onClose(handler: (reason: SSECloseReason, error?: SSEError) => void): Unsubscribe;
  close(): void;
  /** Optional backpressure registration used by `overflowPolicy: "pause"`. */
  registerBackpressure?(waiter: BackpressureWaiter): Unsubscribe;
}

interface Waiter {
  resolve: (result: IteratorResult<SSEMessage>) => void;
  reject: (error: unknown) => void;
}

/**
 * Turn push-based `onMessage` / `onClose` callbacks into a standard
 * `AsyncIterableIterator<SSEMessage>` for `for await (const msg of client)`.
 */
export function createMessageIterator(
  source: MessageIterableSource,
  options: SSEMessagesOptions = {},
): AsyncIterableIterator<SSEMessage> {
  const maxQueueSize =
    options.maxQueueSize === undefined || options.maxQueueSize === Infinity
      ? Infinity
      : Math.max(1, Math.floor(options.maxQueueSize));
  const overflowPolicy: BackpressurePolicy = options.overflowPolicy ?? "drop-oldest";
  const closeOnReturn = options.closeOnReturn === true;
  const signal = options.signal;

  const queue: SSEMessage[] = [];
  const waiters: Waiter[] = [];
  let finished = source.closed || signal?.aborted === true;
  let terminalError: SSEError | undefined;
  let unsubscribed = false;

  let offMessage: Unsubscribe | null = null;
  let offClose: Unsubscribe | null = null;
  let offBackpressure: Unsubscribe | null = null;

  // Backpressure gate for `overflowPolicy: "pause"`: held open while `queue.length >= maxQueueSize`.
  let drainPromise: Promise<void> | null = null;
  let resolveDrain: (() => void) | null = null;

  const pauseStream = () => {
    if (!drainPromise) {
      drainPromise = new Promise<void>((resolve) => {
        resolveDrain = resolve;
      });
    }
  };

  const releaseStream = () => {
    if (resolveDrain) {
      const release = resolveDrain;
      resolveDrain = null;
      drainPromise = null;
      release();
    }
  };

  const unsubscribe = () => {
    if (unsubscribed) {
      return;
    }
    unsubscribed = true;
    offMessage?.();
    offMessage = null;
    offClose?.();
    offClose = null;
    offBackpressure?.();
    offBackpressure = null;
    signal?.removeEventListener("abort", onAbort);
    releaseStream();
  };

  const settleWaiters = () => {
    while (waiters.length > 0) {
      const waiter = waiters.shift()!;
      if (terminalError) {
        const err = terminalError;
        terminalError = undefined;
        waiter.reject(err);
      } else {
        waiter.resolve({ value: undefined, done: true });
      }
    }
  };

  const stopEarly = () => {
    finished = true;
    terminalError = undefined;
    queue.length = 0;
    unsubscribe();
    if (closeOnReturn && !source.closed) {
      source.close();
    }
    settleWaiters();
  };

  const onAbort = () => {
    stopEarly();
  };

  if (!finished) {
    if (overflowPolicy === "pause" && maxQueueSize < Infinity && source.registerBackpressure) {
      offBackpressure = source.registerBackpressure(() => drainPromise);
    }

    offMessage = source.onMessage((message) => {
      if (finished) {
        return;
      }
      const waiter = waiters.shift();
      if (waiter) {
        waiter.resolve({ value: message, done: false });
        return;
      }
      if (queue.length >= maxQueueSize) {
        if (overflowPolicy === "drop-newest") {
          return;
        }
        if (overflowPolicy === "drop-oldest") {
          queue.push(message);
          while (queue.length > maxQueueSize) {
            queue.shift();
          }
          return;
        }
        // `pause`: retain the message (already parsed from the current chunk) and
        // pause further `reader.read()` calls until the consumer drains below the cap.
        queue.push(message);
        pauseStream();
        return;
      }
      queue.push(message);
      if (overflowPolicy === "pause" && queue.length >= maxQueueSize) {
        pauseStream();
      }
    });

    offClose = source.onClose((reason, error) => {
      finished = true;
      if (reason === "error" && error) {
        terminalError = error;
      }
      unsubscribe();
      settleWaiters();
    });

    signal?.addEventListener("abort", onAbort, { once: true });
  } else if (signal?.aborted && closeOnReturn && !source.closed) {
    source.close();
  }

  const iterator: AsyncIterableIterator<SSEMessage> = {
    [Symbol.asyncIterator]() {
      return iterator;
    },
    next(): Promise<IteratorResult<SSEMessage>> {
      if (queue.length > 0) {
        const value = queue.shift()!;
        if (drainPromise && queue.length < maxQueueSize) {
          releaseStream();
        }
        return Promise.resolve({ value, done: false });
      }
      if (finished) {
        if (terminalError) {
          const err = terminalError;
          terminalError = undefined;
          return Promise.reject(err);
        }
        return Promise.resolve({ value: undefined, done: true });
      }
      return new Promise<IteratorResult<SSEMessage>>((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },
    return(): Promise<IteratorResult<SSEMessage>> {
      stopEarly();
      return Promise.resolve({ value: undefined, done: true });
    },
    throw(error?: unknown): Promise<IteratorResult<SSEMessage>> {
      stopEarly();
      return Promise.reject(error);
    },
  };

  return iterator;
}
