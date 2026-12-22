import { isValidEventId } from "./id.js";
import type { DedupeOptions } from "./options.js";
import { readResumePoint, writeResumePoint, type ResumeStorage } from "./resume.js";

/** At most one resume-point write per second, no matter how fast the stream is. */
const PERSIST_THROTTLE = 1000;

/** Default cap on retained event ids when `resume.dedupe` is enabled. */
export const DEFAULT_DEDUPE_MAX_SIZE = 10_000;

/** Resolve `resume.dedupe` into a numeric cap (`0` means disabled). */
export function resolveDedupeLimit(dedupe: boolean | DedupeOptions | undefined): number {
  if (!dedupe) {
    return 0;
  }
  if (dedupe === true) {
    return DEFAULT_DEDUPE_MAX_SIZE;
  }
  const maxSize = dedupe.maxSize ?? DEFAULT_DEDUPE_MAX_SIZE;
  if (maxSize === Infinity) {
    return Infinity;
  }
  return Math.max(1, Math.floor(maxSize));
}

export interface CursorSettings {
  /** Explicit resume point for the first request; wins over what storage holds. */
  from?: string;
  /** Storage key, `null` when persistence is off. */
  key: string | null;
  storage: ResumeStorage | null;
  dedupe: boolean | DedupeOptions;
}

export interface CursorHooks {
  /** An id the cursor cannot carry was refused (reported once per cursor). */
  invalid(): void;
  /** First identified event after a request that sent `lastId`. */
  resumed(lastId: string, firstId: string): void;
}

/**
 * Where the stream is: the id sent back as `Last-Event-ID`, the checks around
 * it (validity, replay suppression, resume verification) and its persistence.
 */
export class ResumeCursor {
  private id = "";
  /** Requested by `propose`, applied by the next request. */
  private pending: string | null = null;
  private invalidCount = 0;
  private invalidReported = false;
  private duplicateCount = 0;
  /** Bounded FIFO window of already-dispatched ids; only filled when `dedupe` is on. */
  private readonly seen = new Set<string>();
  private readonly maxSeen: number;
  private checkPending = false;
  private checkFrom = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;

  constructor(
    private readonly settings: CursorSettings,
    private readonly hooks: CursorHooks,
  ) {
    this.maxSeen = resolveDedupeLimit(settings.dedupe);
    const seeded = settings.from ?? readResumePoint(settings.storage, settings.key ?? "");
    // A point that cannot be echoed back would break every reconnect, so it is
    // dropped instead of sent; the counter is the only trace.
    if (seeded && isValidEventId(seeded)) {
      this.id = seeded;
    } else if (seeded) {
      this.invalidCount += 1;
    }
  }

  get lastEventId(): string {
    return this.id;
  }

  get invalidIds(): number {
    return this.invalidCount;
  }

  get duplicates(): number {
    return this.duplicateCount;
  }

  get persists(): boolean {
    return this.settings.storage !== null;
  }

  /** Request a new resume point for the next connection; refuses ids that cannot round-trip. */
  propose(id: string): void {
    if (!isValidEventId(id)) {
      this.invalidCount += 1;
      this.reportInvalid();
      return;
    }
    this.pending = id;
  }

  /**
   * Called as a request is built: a point set while a stream was running replaces
   * the current one only now, so an in-flight stream is never rewound.
   */
  take(): string {
    if (this.pending !== null) {
      this.id = this.pending;
      this.pending = null;
      this.schedulePersist();
    }
    return this.id;
  }

  /** A connection opened: if it carried a resume point, its first id decides whether it was honoured. */
  connected(): void {
    if (this.id) {
      this.checkPending = true;
      this.checkFrom = this.id;
    }
  }

  /**
   * Admit the id of an inbound event. Returns the id the message is delivered
   * under, or `null` when it is a suppressed replay.
   */
  accept(rawId: string): string | null {
    // An unmatchable id never reaches `Last-Event-ID` or storage; the message is
    // still delivered under the previous id because only its position is in doubt.
    let eventId = rawId;
    if (eventId && !isValidEventId(eventId)) {
      this.invalidCount += 1;
      this.reportInvalid();
      eventId = "";
    }
    // Verified before dedupe: the check is about what the server said.
    if (this.checkPending && eventId) {
      this.checkPending = false;
      const from = this.checkFrom;
      this.checkFrom = "";
      this.hooks.resumed(from, eventId);
    }
    if (eventId) {
      if (this.maxSeen > 0) {
        if (this.seen.has(eventId)) {
          this.duplicateCount += 1;
          return null;
        }
        this.seen.add(eventId);
        if (this.seen.size > this.maxSeen) {
          const oldest = this.seen.values().next();
          if (!oldest.done) {
            this.seen.delete(oldest.value);
          }
        }
      }
      if (eventId !== this.id) {
        this.id = eventId;
        this.schedulePersist();
      }
    }
    return eventId || this.id;
  }

  /** A reopen is a new lifecycle: replay bookkeeping must not suppress what is asked for again. */
  reset(): void {
    this.checkPending = false;
    this.checkFrom = "";
    this.seen.clear();
    this.invalidReported = false;
  }

  /** Write the pending resume point to storage, if it changed. */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty) {
      return;
    }
    this.dirty = false;
    writeResumePoint(this.settings.storage, this.settings.key ?? "", this.id);
  }

  private reportInvalid(): void {
    if (this.invalidReported) {
      return;
    }
    this.invalidReported = true;
    this.hooks.invalid();
  }

  /** Coalesce writes: one synchronous storage write per message would hurt a fast stream. */
  private schedulePersist(): void {
    if (!this.settings.storage) {
      return;
    }
    this.dirty = true;
    if (this.timer) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, PERSIST_THROTTLE);
  }
}
