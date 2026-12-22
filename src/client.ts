import { SSEError, toSSEError } from "./errors.js";
import { StreamBus, type ConnectionSubscriptions } from "./emitter.js";
import { ResumeCursor } from "./cursor.js";
import { createFanout, type SseFanout } from "./fanout.js";
import {
  createMessageIterator,
  type BackpressureWaiter,
  type SSEMessagesOptions,
} from "./iterable.js";
import { Lifecycle } from "./lifecycle.js";
import {
  normalizeOptions,
  type ResolvedSSEClientOptions,
  type SSEClientOptions,
} from "./options.js";
import {
  DEFAULT_MAX_BUFFER_SIZE,
  createSSEParser,
  type ParsedEvent,
  type SSEParser,
} from "./parser.js";
import { deriveResumeKey, resolveResumeStorage } from "./resume.js";
import { RetryController } from "./retry.js";
import { ConnectionState, type SuspendReason } from "./state.js";
import { Watchdog } from "./watchdog.js";
import { Transport, discardBody, pump, resolveBodyOptionSync } from "./transport.js";
import type {
  SSECloseReason,
  SSEEventMap,
  SSEGapInfo,
  SSEGapReason,
  SSEMessage,
  SSEResumeInfo,
  SSEStatus,
  Unsubscribe,
} from "./types.js";

/**
 * A plugin attaches cross-cutting behaviour to a client — metrics, logging,
 * tracing, gap accounting — without every caller rebuilding the same wrapper.
 *
 * The return value, when it is a function, runs once when the client closes.
 */
export type SsePlugin<E extends object = SSEEventMap> = (client: SSEClient<E>) => void | Unsubscribe;

export type { BackpressurePolicy, SSEMessagesOptions } from "./iterable.js";
export type {
  FetchLike,
  RetryContext,
  RetryPolicy,
  SSEClientOptions,
} from "./options.js";

/** Default time budget for an overlap rotation candidate. */
const DEFAULT_ROTATE_TIMEOUT = 30_000;

/**
 * Server-Sent Events client.
 *
 * - Built on `fetch` + `ReadableStream`, so custom headers and POST bodies work
 * - Reconnects automatically (exponential backoff with jitter); terminal errors
 *   such as 401 stop immediately
 * - Resumes with `Last-Event-ID`
 * - Routes events by name to multiple subscribers, so one connection serves many components
 * - Idle watchdog, proactive rotation, offline/background suspension, shared
 *   connections (see `createSharedSSEClient`)
 *
 * The class itself only orchestrates the connection loop. The parts live apart:
 * `ConnectionState` (status, suspension, why an attempt was aborted), `Transport`
 * (request/response), `RetryController` (attempts and delays), `ResumeCursor`
 * (ids, dedupe, persistence), `Lifecycle` (browser signals) and `StreamBus`
 * (subscriptions).
 */
export class SSEClient<E extends object = SSEEventMap> implements ConnectionSubscriptions<E> {
  /** Grouped options, flattened once by `normalizeOptions`. */
  private readonly options: ResolvedSSEClientOptions;
  private readonly parser: SSEParser;
  private readonly eventFilter: Set<string> | null;
  private readonly bus: StreamBus<E>;
  private readonly machine = new ConnectionState();
  private readonly cursor: ResumeCursor;
  private readonly retry: RetryController;
  private readonly transport: Transport;
  private readonly lifecycle: Lifecycle;
  /** Memoised so repeated `fanout()` calls share one `"*"` subscription. */
  private fanoutInstance: SseFanout | null = null;
  private readonly pluginTeardowns = new Set<Unsubscribe>();
  private readonly backpressureWaiters = new Set<BackpressureWaiter>();

  /** Whether the connection loop is on the stack (it outlives `close()` until it unwinds). */
  private running = false;
  /** Set by `start()` while the old loop is still unwinding. */
  private pendingRestart = false;
  private probing = false;
  /** Overlap rotation: the candidate connection is accepted and waits for the loop to adopt it. */
  private preparedAttempt: { response: Response; controller: AbortController } | null = null;
  private probeController: AbortController | null = null;
  private readonly watchdog: Watchdog;
  private cancelController = new AbortController();
  private attemptController: AbortController | null = null;
  private runPromise: Promise<void> | null = null;
  private resumeWaiter: (() => void) | null = null;

  /** Last seen drop count, so each new drop reports one gap instead of one per chunk. */
  private lastDropped = 0;
  /** Set once a gap is reported; cleared when a connection opens again. */
  private gapReported = false;

  constructor(options: SSEClientOptions) {
    if (!options?.url) {
      throw new Error("[sse-client] missing required option: url");
    }
    const resolved = normalizeOptions(options);
    this.options = resolved;
    this.bus = new StreamBus<E>((error) => this.reportHandlerError(error));
    this.transport = new Transport(resolved);
    this.retry = new RetryController({
      policy: resolved.retry,
      maxRetry: resolved.maxRetry,
      baseDelay: resolved.retryBaseDelay,
      maxDelay: resolved.retryMaxDelay,
      stableAfter: resolved.stableAfter,
    });

    const key = resolved.persistKey
      ? typeof resolved.persistKey === "string"
        ? resolved.persistKey
        : deriveResumeKey({
            url: resolved.url,
            method: resolved.method,
            body: resolveBodyOptionSync(resolved.body),
          })
      : null;
    this.cursor = new ResumeCursor(
      {
        from: resolved.resumeFrom,
        key,
        storage: key ? resolveResumeStorage(resolved.persistStorage) : null,
        dedupe: resolved.dedupe ?? false,
      },
      {
        invalid: () =>
          this.bus.emit("gap", {
            reason: "id",
            lastId: this.cursor.lastEventId,
            attempt: this.retry.attempt,
          }),
        resumed: (lastId, firstId) => this.reportResume(lastId, firstId),
      },
    );

    this.watchdog = new Watchdog({
      idleTimeout: resolved.idleTimeout ?? 0,
      rotateInterval: resolved.rotateInterval ?? 0,
      onIdle: () => {
        this.machine.abortWith("idle");
        this.attemptController?.abort();
      },
      onRotate: () => {
        if (this.options.rotateMode === "overlap") {
          void this.rotateOverlap();
          return;
        }
        // `restart` closes first and leans on `Last-Event-ID`; `overlap` promises no
        // gap, so only the restart path is worth warning about.
        this.reportGap("rotate");
        this.machine.abortWith("rotate");
        this.attemptController?.abort();
      },
    });

    this.lifecycle = new Lifecycle({
      pauseWhenHidden: resolved.pauseWhenHidden === true,
      persists: this.cursor.persists,
      suspended: () => this.machine.suspended,
      suspend: (reason) => this.suspend(reason),
      resume: () => this.resume(),
      flush: () => this.cursor.flush(),
    });

    this.parser = createSSEParser({
      maxBufferSize: resolved.maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE,
      overflowPolicy: resolved.overflowPolicy ?? "close",
      onEvent: (event) => this.handleParsedEvent(event),
      onRetry: (delay) => this.retry.hint(delay),
    });
    this.eventFilter = resolved.events?.length ? new Set(resolved.events) : null;
    if (resolved.onMessage) this.onMessage(resolved.onMessage);
    if (resolved.onStatus) this.onStatus(resolved.onStatus);
    if (resolved.onError) this.onError(resolved.onError);
    if (resolved.onOpen) this.onOpen(resolved.onOpen);
    if (resolved.onClose) this.onClose(resolved.onClose);
    if (resolved.onGap) this.onGap(resolved.onGap);
    if (resolved.onResume) this.onResume(resolved.onResume);
    if (resolved.autoStart !== false) {
      this.start();
    }
  }

  /** Current state. */
  get status(): SSEStatus {
    return this.machine.status;
  }

  /** Whether the client is finally closed and will not reconnect. */
  get closed(): boolean {
    return this.machine.finished;
  }

  /** Consecutive retry count; resets once a connection proves stable. */
  get attempts(): number {
    return this.retry.attempt;
  }

  /** Latest event id, sent back as `Last-Event-ID` on reconnect. */
  get lastEventId(): string {
    return this.cursor.lastEventId;
  }

  /** URL the client requests. */
  get url(): string {
    return this.options.url;
  }

  /** Messages discarded under `overflowPolicy: "drop"` so far. */
  get dropped(): number {
    return this.parser.dropped;
  }

  /** Ids refused because they cannot survive a `Last-Event-ID` round trip. */
  get invalidIds(): number {
    return this.cursor.invalidIds;
  }

  /** Events suppressed as replays under `resume.dedupe`. */
  get duplicates(): number {
    return this.cursor.duplicates;
  }

  /** Resolves when the connection terminates (closed or retries exhausted). Never rejects. */
  get done(): Promise<void> {
    return this.runPromise ?? Promise.resolve();
  }

  /** Open the connection. No-op while already running or suspended. */
  start(): this {
    if (this.running) {
      // `close()` aborts the attempt, but `running` only clears once the loop has
      // unwound. Queueing the start is what makes `stop(); start();` work instead
      // of silently leaving the client closed.
      if (this.machine.finished) {
        this.pendingRestart = true;
      }
      return this;
    }
    if (this.machine.finished) {
      this.reset();
    }
    // A suspended loop (offline, hidden page) is woken by resume(), not by start().
    if (this.machine.suspended) {
      return this;
    }
    // Bind the lifecycle listeners before the hidden-page check: a client
    // constructed while the page is hidden (WebView preload, background tab)
    // must still hear the visibilitychange event that resumes it later.
    this.lifecycle.bind();
    // Do not request anything while the page is hidden; wait for visibilitychange.
    if (this.lifecycle.hidden) {
      this.machine.suspended = "hidden";
      this.setState("idle");
      return this;
    }
    this.running = true;
    this.runPromise = this.connect()
      .catch((error: unknown) => {
        // Safety net: a throwing callback must not become an unhandled rejection.
        this.finish("error", toSSEError(error));
      })
      .finally(() => {
        this.running = false;
        // Only now is it safe to start again: the old loop has fully exited.
        if (this.pendingRestart && this.machine.finished) {
          this.pendingRestart = false;
          this.start();
        }
      });
    return this;
  }

  /** Close the connection and stop reconnecting. */
  close(): void {
    // An explicit close must win over a queued restart.
    this.pendingRestart = false;
    if (this.machine.finished) {
      return;
    }
    this.finish("user");
  }

  /**
   * Replace the resume point used by the next connection.
   *
   * The usual caller is an `onGap` handler: refetch a snapshot, then hand its id
   * to the client so the reconnect asks the server to continue from there. The
   * running stream is left untouched — rewinding `Last-Event-ID` mid-stream would
   * desynchronise the parser instead of healing the gap.
   */
  setResumePoint(id: string): void {
    this.cursor.propose(id);
  }

  /** Reconnect after closing, keeping `lastEventId` so the server can resume. */
  restart(): this {
    this.close();
    // `start()` queues itself when the loop has not unwound yet, and the resume
    // state survives because only `reset()` clears it.
    return this.start();
  }

  /** Subscribe to one event name; returns an unsubscribe function. */
  on<K extends Extract<keyof E, string>>(
    event: K,
    handler: (data: E[K], message: SSEMessage) => void,
  ): Unsubscribe;
  /** Subscribe to every message by passing `"*"`. */
  on(event: "*", handler: (data: unknown, message: SSEMessage) => void): Unsubscribe;
  on(event: string, handler: (data: unknown, message: SSEMessage) => void): Unsubscribe;
  on(event: string, handler: (data: unknown, message: SSEMessage) => void): Unsubscribe {
    return this.bus.on(event, handler);
  }

  /** Subscribe to one event name for a single delivery. */
  once<K extends Extract<keyof E, string>>(
    event: K,
    handler: (data: E[K], message: SSEMessage) => void,
  ): Unsubscribe;
  once(event: "*", handler: (data: unknown, message: SSEMessage) => void): Unsubscribe;
  once(event: string, handler: (data: unknown, message: SSEMessage) => void): Unsubscribe;
  once(event: string, handler: (data: unknown, message: SSEMessage) => void): Unsubscribe {
    return this.bus.once(event, handler);
  }

  /** Subscribe to every message regardless of event name. */
  onMessage(handler: (message: SSEMessage) => void): Unsubscribe {
    return this.bus.onMessage(handler);
  }

  onStatus(handler: (status: SSEStatus) => void): Unsubscribe {
    return this.bus.onStatus(handler);
  }

  onError(handler: (error: SSEError, attempt: number) => void): Unsubscribe {
    return this.bus.onError(handler);
  }

  onOpen(handler: (response: Response) => void): Unsubscribe {
    return this.bus.onOpen(handler);
  }

  onClose(handler: (reason: SSECloseReason, error?: SSEError) => void): Unsubscribe {
    return this.bus.onClose(handler);
  }

  /** Subscribe to "the stream may have skipped data" reports (same as `hooks.gap`). */
  onGap(handler: (info: SSEGapInfo) => void): Unsubscribe {
    return this.bus.onGap(handler);
  }

  /** Subscribe to resume verification reports (see `onResume`). */
  onResume(handler: (info: SSEResumeInfo) => void): Unsubscribe {
    return this.bus.onResume(handler);
  }

  /**
   * Consume messages as an `AsyncIterableIterator` (`for await (const msg of client.messages())`).
   *
   * Drains buffered messages before finishing when the stream closes; rejects with the
   * terminal `SSEError` when the connection ends due to an error.
   */
  messages(options?: SSEMessagesOptions): AsyncIterableIterator<SSEMessage> {
    return createMessageIterator(
      {
        get closed() {
          return this._client.closed;
        },
        _client: this,
        onMessage: (handler) => this.onMessage(handler),
        onClose: (handler) => this.onClose(handler),
        close: () => this.close(),
        registerBackpressure: (waiter) => {
          this.backpressureWaiters.add(waiter);
          return () => {
            this.backpressureWaiters.delete(waiter);
          };
        },
      } as Parameters<typeof createMessageIterator>[0] & { _client: SSEClient<E> },
      options,
    );
  }

  /** Enables `for await (const msg of client)` directly on the client instance. */
  [Symbol.asyncIterator](): AsyncIterableIterator<SSEMessage> {
    return this.messages();
  }

  /**
   * Fan-out view over this connection: one `"*"` subscription, many consumers,
   * each with its own unsubscribe, plus a latest-value snapshot per event.
   *
   * ```ts
   * const feed = client.fanout();
   * feed.on("IOT_DATA_CHANGE", apply);
   * feed.latest("IOT_DATA_CHANGE"); // -> most recent payload
   * ```
   *
   * Memoised: repeated calls return the same instance.
   */
  fanout(): SseFanout {
    this.fanoutInstance ??= createFanout(
      { on: (event, handler) => this.bus.on(event, handler as never) },
      { onHandlerError: this.options.onHandlerError },
    );
    return this.fanoutInstance;
  }

  /**
   * Attach a plugin (metrics, logging, gap accounting). Runs immediately; a
   * throwing plugin is reported and skipped so it cannot break the stream.
   * A returned function runs once on close.
   */
  use(plugin: SsePlugin<E>): this {
    if (this.machine.finished) {
      return this;
    }
    try {
      const teardown = plugin(this);
      if (typeof teardown === "function") {
        this.pluginTeardowns.add(teardown);
      }
    } catch (error) {
      this.reportPluginError(error, "setup");
    }
    return this;
  }

  // ---------------------------------------------------------------------------
  // Connection loop
  // ---------------------------------------------------------------------------

  private reset(): void {
    this.machine.reopen();
    this.retry.reset();
    this.gapReported = false;
    this.probing = false;
    this.discardPreparedAttempt();
    this.pendingRestart = false;
    this.watchdog.clear();
    this.cancelController = new AbortController();
    this.attemptController = null;
    this.cursor.reset();
    this.parser.reset();
  }

  private async connect(): Promise<void> {
    const machine = this.machine;
    while (!machine.finished) {
      if (machine.suspended) {
        // Do not reconnect while suspended; wait for resume() to wake us up.
        await this.waitForResume();
        continue;
      }

      const startedAt = Date.now();
      // Cleared per attempt: a suspend that happened while the loop was sleeping
      // must not be mistaken for a failure of this attempt.
      machine.clearCause();
      this.setState(this.retry.attempt === 0 ? "connecting" : "reconnecting");

      // An overlap rotation leaves an accepted candidate behind: adopt its controller so
      // closing or suspending the client also aborts the connection that replaced the old one.
      const prepared = this.preparedAttempt;
      this.preparedAttempt = null;
      this.attemptController = prepared?.controller ?? new AbortController();
      const signal = this.attemptController.signal;

      let failure: SSEError | null = null;
      try {
        await this.openOnce(signal, prepared?.response);
      } catch (error) {
        failure = toSSEError(error);
      }

      this.watchdog.clear();
      if (machine.finished) {
        return;
      }
      // A suspend (offline, hidden page) aborts the running attempt. `resume()` may
      // already have woken the machine before this rejection is observed, so the
      // recorded cause is checked as well; otherwise an interrupted attempt looks
      // like a terminal error and closes the client for good.
      const cause = machine.takeCause();
      if (machine.suspended || cause === "suspend") {
        this.setState("idle");
        continue;
      }

      // Proactive rotation: reconnect immediately, keeping lastEventId and skipping backoff.
      // In overlap mode the abort comes from handing the stream over, which is not a failure.
      if (cause === "rotate" || cause === "handover") {
        this.retry.attempt = 0;
        continue;
      }

      // An idle timeout is a retryable network error, so a missing heartbeat
      // cannot leave a zombie connection behind.
      if (cause === "idle") {
        failure = new SSEError("SSE idle timeout, reconnecting", {
          kind: "heartbeat",
          retryable: true,
        });
      }

      const elapsed = Date.now() - startedAt;
      const attempt = this.retry.settle(elapsed);

      if (failure) {
        this.bus.emit("error", failure, attempt);
      }

      if (!failure && this.options.reconnectOnEnd === false) {
        this.finish("end");
        return;
      }

      const delay = await this.retry.decide({
        attempt,
        error: failure ?? undefined,
        elapsed,
      });
      if (delay === false) {
        this.finish(failure ? "error" : "end", failure ?? undefined);
        return;
      }

      // Report before sleeping: the handler may refetch a snapshot and call
      // `setResumePoint`, which then applies to the attempt that is about to open.
      this.reportGap("reconnect");
      this.setState("reconnecting");
      await this.sleep(delay);
    }
  }

  /**
   * Open one connection and read it until the stream ends (throws on failure).
   *
   * @param prepared an already accepted candidate from an overlap rotation: it replaces the
   *   request, so the switch costs no reconnect gap.
   */
  private async openOnce(signal: AbortSignal, prepared?: Response): Promise<void> {
    const response = prepared ?? (await this.transport.open(signal, () => this.cursor.take()));

    this.setState("open");
    // A fresh connection starts a new episode: the next gap is worth reporting again.
    this.gapReported = false;
    // If this request carried a resume point, the first identified event decides
    // whether the server continued from it or silently started at "now".
    this.cursor.connected();
    this.watchdog.armRotate();
    this.bus.emit("open", response);

    this.parser.reset();
    this.watchdog.armIdle();
    const yieldEvery = this.options.yieldEvery ?? 0;

    try {
      await pump(response, {
        chunk: (text) => {
          this.watchdog.armIdle();
          this.parser.feed(text, yieldEvery);
          // With a budget the parser stops mid-chunk: yield, then continue. This is
          // what keeps a chunk carrying thousands of events out of a single task.
          if (this.parser.stalled) {
            return this.drainStalled(signal, yieldEvery);
          }
          this.reportOverflow();
          return this.waitForBackpressure(signal) ?? undefined;
        },
        end: (text) => {
          this.parser.feed(text);
          this.reportOverflow();
        },
      });
    } finally {
      this.watchdog.clear();
    }
  }

  private async drainStalled(signal: AbortSignal, yieldEvery: number): Promise<void> {
    while (this.parser.stalled) {
      await this.yieldToEventLoop(signal);
      this.parser.feed("", yieldEvery);
      this.reportOverflow();
      const pause = this.waitForBackpressure(signal);
      if (pause) {
        await pause;
      }
    }
    this.reportOverflow();
    const pause = this.waitForBackpressure(signal);
    if (pause) {
      await pause;
    }
  }

  /**
   * When any `messages({ overflowPolicy: "pause" })` consumer is full, pause
   * `pump()` before the next `reader.read()` so backpressure propagates naturally
   * through `ReadableStream` to the TCP receive window.
   */
  private waitForBackpressure(signal: AbortSignal): Promise<void> | null {
    if (!this.backpressureWaiters.size) {
      return null;
    }
    const pending: Promise<void>[] = [];
    for (const waiter of this.backpressureWaiters) {
      const promise = waiter();
      if (promise) {
        pending.push(promise);
      }
    }
    if (!pending.length) {
      return null;
    }
    // A deliberately paused consumer must not trigger the idle heartbeat watchdog.
    this.watchdog.clearIdle();
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException("The operation was aborted.", "AbortError"));
        return;
      }
      const onAbort = () => {
        reject(new DOMException("The operation was aborted.", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      Promise.all(pending).then(() => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(new DOMException("The operation was aborted.", "AbortError"));
          return;
        }
        this.watchdog.armIdle();
        resolve();
      });
    });
  }

  /**
   * Hand control back to the page between parser budget slices. `scheduler.yield()`
   * keeps the work at the front of the queue; setTimeout is the fallback, and an
   * abort during the pause is reported exactly like an abort inside `reader.read()`.
   */
  private async yieldToEventLoop(signal: AbortSignal): Promise<void> {
    const schedulerLike = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
    if (typeof schedulerLike?.yield === "function") {
      await schedulerLike.yield();
    } else {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    if (signal.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
  }

  // ---------------------------------------------------------------------------
  // Events and reports
  // ---------------------------------------------------------------------------

  /** Report discarded messages, and turn an overflow into a terminal error under the "close" policy. */
  private reportOverflow(): void {
    if (this.parser.dropped !== this.lastDropped) {
      // `dropped` is the counter; the loss itself is reported as a gap, which is
      // the signal that survives sharing and multi-tab relaying.
      this.lastDropped = this.parser.dropped;
      this.reportGap("drop");
    }
    if (this.parser.overflowed) {
      // The server never terminates a line, or a single message is huge;
      // reconnecting would not help.
      throw new SSEError("SSE buffer size limit exceeded, connection reset", {
        kind: "protocol",
        retryable: false,
      });
    }
  }

  /**
   * Tell listeners the stream may have skipped data. At most once per episode:
   * the flag clears when a connection opens, so a ten-minute outage with retries
   * every 30s produces one report, not twenty.
   */
  private reportGap(reason: SSEGapReason): void {
    // Without a resume point there is nothing to continue from, but a dropped
    // message is data loss either way, so that reason is always reported.
    if (reason !== "drop" && !this.cursor.lastEventId) {
      return;
    }
    if (this.gapReported) {
      return;
    }
    this.gapReported = true;
    this.bus.emit("gap", {
      reason,
      lastId: this.cursor.lastEventId,
      attempt: this.retry.attempt,
    });
  }

  /** Compare the first id of the new stream with the resume point that was sent. */
  private reportResume(lastId: string, firstId: string): void {
    const from = toIntegerId(lastId);
    const to = toIntegerId(firstId);
    const skipped = from === null || to === null ? undefined : to - from;
    this.bus.emit("resume", {
      lastId,
      firstId,
      skipped,
      // 0 replays the last event, 1 is a perfect continuation; anything above is a
      // hole, and negatives are duplicates the server sent twice.
      continuous: skipped === undefined ? undefined : skipped <= 1,
      attempt: this.retry.attempt,
    });
  }

  private handleParsedEvent(event: ParsedEvent): void {
    // Check the end sentinel before parsing: `[DONE]` is not valid JSON and
    // would make the parser throw.
    if (this.options.endSignal !== undefined && event.data === this.options.endSignal) {
      this.finish("end");
      return;
    }
    let data: unknown = event.data;
    if (this.options.parse) {
      try {
        data = this.options.parse(event.data);
      } catch (error) {
        this.reportHandlerError(error);
        return;
      }
    }
    const id = this.cursor.accept(event.id);
    if (id === null) {
      // A replay under `resume.dedupe`: for a token stream a second dispatch is a
      // duplicated word in the output, so it is dropped here rather than reported.
      return;
    }
    const name = event.event || "message";
    // Filter after updating the id so the resume position never moves backwards.
    if (this.eventFilter && !this.eventFilter.has(name)) {
      return;
    }
    this.bus.dispatch({
      id,
      event: name,
      data,
      raw: event.data,
      receivedAt: Date.now(),
    });
  }

  private reportHandlerError(error: unknown): void {
    if (this.options.onHandlerError) {
      this.options.onHandlerError(error);
      return;
    }
    console.error("[sse-client] a callback threw", error);
  }

  /**
   * Plugin failures follow the same contract as a throwing handler: `onHandlerError`
   * when the caller supplied one, `console.error` only as the last resort.
   */
  private reportPluginError(error: unknown, phase: "setup" | "teardown"): void {
    if (this.options.onHandlerError) {
      this.options.onHandlerError(error);
      return;
    }
    console.error(`[sse-client] plugin ${phase} failed`, error);
  }

  private setState(next: SSEStatus): void {
    if (this.machine.transition(next)) {
      this.bus.emit("status", next);
    }
  }

  // ---------------------------------------------------------------------------
  // Waiting and timers
  // ---------------------------------------------------------------------------

  private sleep(delay: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.machine.finished) {
        resolve();
        return;
      }
      const onCancel = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.cancelController.signal.removeEventListener("abort", onCancel);
        resolve();
      }, delay);
      this.cancelController.signal.addEventListener("abort", onCancel, { once: true });
    });
  }

  private waitForResume(): Promise<void> {
    if (this.machine.finished) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      // Only resume() / finish() wake this up, so the loop never exits while suspended.
      this.resumeWaiter = resolve;
    });
  }

  /**
   * Overlap rotation: request the next connection while the current one keeps streaming, and
   * take it over only once it is accepted.
   *
   * The switch is the abort plus the prepared response: the loop unwinds the old attempt and
   * adopts the candidate instead of opening a third one. Everything the server wrote in
   * between waits in the candidate's stream buffer, so no event is lost and none is replayed.
   */
  private async rotateOverlap(): Promise<void> {
    const machine = this.machine;
    if (this.probing || machine.finished || machine.suspended || this.preparedAttempt) {
      return;
    }
    this.probing = true;
    const controller = new AbortController();
    this.probeController = controller;
    const timeout = this.options.rotateTimeout ?? DEFAULT_ROTATE_TIMEOUT;
    const timer = setTimeout(() => controller.abort(), timeout);

    try {
      const response = await this.transport.open(controller.signal, () => this.cursor.take());
      const current = this.attemptController;
      if (machine.finished || machine.suspended || !current) {
        // Nothing to hand the candidate over to: release it instead of parking a stream.
        await discardBody(response);
        return;
      }
      this.preparedAttempt = { response, controller };
      machine.abortWith("handover");
      current.abort();
    } catch (error) {
      // A candidate that cannot be opened says nothing about the stream that is running:
      // keep it and try again on the next tick instead of trading it for a broken connection.
      const probeError = toSSEError(error);
      if (!machine.finished && !machine.suspended && probeError.kind !== "aborted") {
        this.bus.emit("error", probeError, this.retry.attempt);
        this.watchdog.armRotate();
      }
    } finally {
      clearTimeout(timer);
      this.probeController = null;
      this.probing = false;
    }
  }

  /** Drop a candidate the loop never adopted (close, restart, reset). */
  private discardPreparedAttempt(): void {
    const prepared = this.preparedAttempt;
    this.preparedAttempt = null;
    this.machine.clearCause("handover");
    if (!prepared) {
      return;
    }
    prepared.controller.abort();
    void discardBody(prepared.response);
  }

  // ---------------------------------------------------------------------------
  // Offline / background handling and shutdown
  // ---------------------------------------------------------------------------

  private suspend(reason: SuspendReason): void {
    if (!this.machine.suspend(reason)) {
      return;
    }
    // The page may be frozen from here on: persist before anything else.
    this.cursor.flush();
    this.watchdog.clear();
    this.probeController?.abort();
    this.probeController = null;
    this.discardPreparedAttempt();
    this.attemptController?.abort();
    this.setState("idle");
  }

  private resume(): void {
    if (this.machine.finished) {
      return;
    }
    // The connection was aborted at suspend time, so anything produced since then
    // is unaccounted for.
    this.reportGap("resume");
    this.machine.wake();
    this.retry.attempt = 0;
    if (this.running) {
      this.resumeWaiter?.();
      this.resumeWaiter = null;
      return;
    }
    this.start();
  }

  private finish(reason: SSECloseReason, error?: SSEError): void {
    if (!this.machine.finish()) {
      return;
    }
    this.cursor.flush();
    this.watchdog.clear();
    this.probeController?.abort();
    this.probeController = null;
    this.discardPreparedAttempt();
    this.lifecycle.unbind();
    this.cancelController.abort();
    this.attemptController?.abort();
    // Wake the connection loop in case it is waiting on a suspended state.
    this.resumeWaiter?.();
    this.resumeWaiter = null;
    this.setState("closed");
    this.bus.emit("close", reason, error);
    // Release plugin resources: they would outlive the stream otherwise, which is
    // exactly the leak plugins are supposed to prevent. The fan-out is left alone
    // so consumers can still read `latest()` after the stream ended.
    this.pluginTeardowns.forEach((teardown) => {
      try {
        teardown();
      } catch (teardownError) {
        this.reportPluginError(teardownError, "teardown");
      }
    });
    this.pluginTeardowns.clear();
  }
}

/**
 * Parse an event id as an integer, or `null`.
 *
 * SSE ids are opaque strings — the spec never says they are ordered — so this is
 * only a best-effort reading, and `onResume` leaves `skipped` undefined when it
 * fails instead of inventing a comparison.
 */
function toIntegerId(id: string): number | null {
  if (!/^-?\d+$/.test(id)) {
    return null;
  }
  const value = Number(id);
  return Number.isSafeInteger(value) ? value : null;
}
