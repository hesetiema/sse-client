import type { SSEError } from "./errors.js";
import type {
  SSECloseReason,
  SSEEventMap,
  SSEGapInfo,
  SSEMessage,
  SSEResumeInfo,
  SSEStatus,
  Unsubscribe,
} from "./types.js";

type AnyHandler = (...args: unknown[]) => void;

/**
 * Typed publish/subscribe with the one delivery contract every layer of the
 * library shares: handlers run in subscription order over a snapshot (so a
 * handler may unsubscribe itself), and a throwing handler is reported instead of
 * breaking the stream or the handlers after it.
 */
export class Emitter<M extends { [K in keyof M]: unknown[] }> {
  private readonly handlers = new Map<keyof M, Set<AnyHandler>>();

  constructor(private readonly report: (error: unknown) => void) {}

  on<K extends keyof M>(key: K, handler: (...args: M[K]) => void): Unsubscribe {
    let set = this.handlers.get(key);
    if (!set) {
      set = new Set();
      this.handlers.set(key, set);
    }
    const current = set;
    const fn = handler as unknown as AnyHandler;
    current.add(fn);
    return () => {
      current.delete(fn);
      if (!current.size && this.handlers.get(key) === current) {
        this.handlers.delete(key);
      }
    };
  }

  emit<K extends keyof M>(key: K, ...args: M[K]): void {
    const set = this.handlers.get(key);
    if (!set) {
      return;
    }
    for (const handler of [...set]) {
      try {
        handler(...args);
      } catch (error) {
        this.report(error);
      }
    }
  }

  clear(): void {
    this.handlers.clear();
  }
}

/** Channels every stream owner (client, multi-tab, shared handle) exposes. */
export interface StreamEvents {
  message: [SSEMessage];
  status: [SSEStatus];
  error: [SSEError, number];
  open: [Response];
  close: [SSECloseReason, SSEError?];
  gap: [SSEGapInfo];
  resume: [SSEResumeInfo];
}

/** Subscribe to one event name; `"*"` receives everything. */
export interface NamedSubscribe<E extends object = SSEEventMap> {
  <K extends Extract<keyof E, string>>(
    event: K,
    handler: (data: E[K], message: SSEMessage) => void,
  ): Unsubscribe;
  (event: "*", handler: (data: unknown, message: SSEMessage) => void): Unsubscribe;
  (event: string, handler: (data: unknown, message: SSEMessage) => void): Unsubscribe;
}

/**
 * The subscription surface shared by `SSEClient`, `createMultiTabSSE` and
 * `createSharedSSEClient`: one definition, so the three cannot drift apart.
 */
export interface StreamSubscriptions<E extends object = SSEEventMap> {
  on: NamedSubscribe<E>;
  once: NamedSubscribe<E>;
  onMessage: (handler: (message: SSEMessage) => void) => Unsubscribe;
  onStatus: (handler: (status: SSEStatus) => void) => Unsubscribe;
  onError: (handler: (error: SSEError, attempt: number) => void) => Unsubscribe;
  onClose: (handler: (reason: SSECloseReason, error?: SSEError) => void) => Unsubscribe;
  /** The stream may not be continuous: a reconnect, a resume, a drop, a takeover. */
  onGap: (handler: (info: SSEGapInfo) => void) => Unsubscribe;
  /** Resume verification: did the server continue from the id that was sent? */
  onResume: (handler: (info: SSEResumeInfo) => void) => Unsubscribe;
}

/** Subscriptions of an owner that holds a real connection (and so sees the response). */
export interface ConnectionSubscriptions<E extends object = SSEEventMap>
  extends StreamSubscriptions<E> {
  onOpen: (handler: (response: Response) => void) => Unsubscribe;
}

/**
 * The bus behind a stream: lifecycle channels plus named-event routing.
 * `SSEClient` and `createMultiTabSSE` both own one, so a message is routed
 * (message hooks, then its name, then `"*"`) identically whichever tab or role
 * produced it.
 */
export class StreamBus<E extends object = SSEEventMap> implements ConnectionSubscriptions<E> {
  readonly channels: Emitter<StreamEvents>;
  private readonly named: Emitter<Record<string, [unknown, SSEMessage]>>;

  constructor(report: (error: unknown) => void) {
    this.channels = new Emitter<StreamEvents>(report);
    this.named = new Emitter<Record<string, [unknown, SSEMessage]>>(report);
  }

  /** Deliver one message to every message hook, then its name, then `"*"`. */
  dispatch(message: SSEMessage): void {
    this.channels.emit("message", message);
    this.named.emit(message.event, message.data, message);
    if (message.event !== "*") {
      this.named.emit("*", message.data, message);
    }
  }

  emit<K extends keyof StreamEvents>(key: K, ...args: StreamEvents[K]): void {
    this.channels.emit(key, ...args);
  }

  clear(): void {
    this.channels.clear();
    this.named.clear();
  }

  on: NamedSubscribe<E> = ((event: string, handler: (data: unknown, message: SSEMessage) => void) =>
    this.named.on(event, handler)) as NamedSubscribe<E>;

  once: NamedSubscribe<E> = ((event: string, handler: (data: unknown, message: SSEMessage) => void) => {
    const off = this.named.on(event, (data, message) => {
      off();
      handler(data, message);
    });
    return off;
  }) as NamedSubscribe<E>;

  onMessage = (handler: (message: SSEMessage) => void): Unsubscribe =>
    this.channels.on("message", handler);
  onStatus = (handler: (status: SSEStatus) => void): Unsubscribe =>
    this.channels.on("status", handler);
  onError = (handler: (error: SSEError, attempt: number) => void): Unsubscribe =>
    this.channels.on("error", handler);
  onOpen = (handler: (response: Response) => void): Unsubscribe =>
    this.channels.on("open", handler);
  onClose = (handler: (reason: SSECloseReason, error?: SSEError) => void): Unsubscribe =>
    this.channels.on("close", handler);
  onGap = (handler: (info: SSEGapInfo) => void): Unsubscribe => this.channels.on("gap", handler);
  onResume = (handler: (info: SSEResumeInfo) => void): Unsubscribe =>
    this.channels.on("resume", handler);
}
