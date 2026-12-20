import type { SSEStatus } from "./types.js";

export type SuspendReason = "hidden" | "offline";

/**
 * Why the running attempt is being aborted. One slot instead of a flag per
 * reason: the loop reads it once when the attempt unwinds, and a suspend always
 * wins over a rotation or a watchdog firing at the same moment.
 */
export type AbortCause = "suspend" | "rotate" | "handover" | "idle";

/**
 * The connection's state, in one place.
 *
 * Public status transitions (`closed` is terminal until `reopen()`):
 *
 * ```
 * idle ──▶ connecting ──▶ open ──▶ reconnecting ──▶ open …
 *   ▲          │            │            │
 *   └──────────┴─ suspend ──┴────────────┘      any ──▶ closed ──(start)──▶ idle
 * ```
 *
 * Orthogonal to the status are `suspended` (hidden page / offline: the loop
 * parks instead of reconnecting) and `finished` (the client was closed for good).
 */
export class ConnectionState {
  status: SSEStatus = "idle";
  finished = false;
  suspended: SuspendReason | null = null;
  private cause: AbortCause | null = null;

  /** Move to `next`; returns whether the status actually changed. */
  transition(next: SSEStatus): boolean {
    if (this.status === next) {
      return false;
    }
    this.status = next;
    return true;
  }

  /** Park the loop. Returns false when already finished or parked. */
  suspend(reason: SuspendReason): boolean {
    if (this.finished || this.suspended) {
      return false;
    }
    this.suspended = reason;
    this.cause = "suspend";
    return true;
  }

  wake(): void {
    this.suspended = null;
  }

  /** Mark the client closed for good. Returns false when it already was. */
  finish(): boolean {
    if (this.finished) {
      return false;
    }
    this.finished = true;
    return true;
  }

  /** Record why the attempt is about to be aborted; a pending suspend is never overridden. */
  abortWith(cause: AbortCause): void {
    if (this.cause !== "suspend") {
      this.cause = cause;
    }
  }

  takeCause(): AbortCause | null {
    const cause = this.cause;
    this.cause = null;
    return cause;
  }

  /** Forget a stale cause; with an argument, only that one. */
  clearCause(only?: AbortCause): void {
    if (only === undefined || this.cause === only) {
      this.cause = null;
    }
  }

  /** Leave the closed state for a fresh lifecycle (status is untouched: the next transition reports it). */
  reopen(): void {
    this.finished = false;
    this.suspended = null;
    this.cause = null;
  }
}
