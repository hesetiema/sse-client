import type { BackpressureWaiter } from "./iterable.js";

/** Watchdog hooks called around a backpressure pause. */
export interface BackpressureHooks {
  /** A paused consumer must not trigger the idle heartbeat watchdog. */
  suspendIdle(): void;
  /** Reading resumed: let the idle watchdog measure silence again. */
  resumeIdle(): void;
}

/**
 * Coordinates `messages({ overflowPolicy: "pause" })` consumers with the client's
 * read loop. A paused iterator registers a waiter; before the next `reader.read()`
 * the loop calls `wait(signal)`, which suspends the idle watchdog and resolves only
 * when every registered waiter has drained (or rejects if the attempt aborts).
 *
 * The controller owns no timers or streams: the client wires the watchdog hooks
 * and passes the current attempt's signal.
 */
export class BackpressureController {
  private readonly waiters = new Set<BackpressureWaiter>();

  constructor(private readonly hooks: BackpressureHooks) {}

  /** Register a waiter (returns an unsubscribe function). */
  register(waiter: BackpressureWaiter): () => void {
    this.waiters.add(waiter);
    return () => {
      this.waiters.delete(waiter);
    };
  }

  /**
   * Wait for every paused consumer to drain. Returns `null` when nothing is paused
   * so callers can `return this.backpressure.wait(signal) ?? undefined`.
   */
  wait(signal: AbortSignal): Promise<void> | null {
    if (!this.waiters.size) {
      return null;
    }
    const pending: Promise<void>[] = [];
    for (const waiter of this.waiters) {
      const promise = waiter();
      if (promise) {
        pending.push(promise);
      }
    }
    if (!pending.length) {
      return null;
    }
    this.hooks.suspendIdle();
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException("The operation was aborted.", "AbortError"));
        return;
      }
      const onAbort = () => {
        reject(new DOMException("The operation was aborted.", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void Promise.all(pending).then(() => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(new DOMException("The operation was aborted.", "AbortError"));
          return;
        }
        this.hooks.resumeIdle();
        resolve();
      });
    });
  }
}
