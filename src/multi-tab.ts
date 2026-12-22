import { SSEClient, type SSEClientOptions } from "./client.js";
import { Emitter, StreamBus, type StreamSubscriptions } from "./emitter.js";
import { SSEError, type SSEErrorKind } from "./errors.js";
import { deriveShareKey } from "./share.js";
import type {
  SSECloseReason,
  SSEEventMap,
  SSEGapInfo,
  SSEMessage,
  SSEResumeInfo,
  SSEStatus,
  Unsubscribe,
} from "./types.js";

/** This tab's part in the shared connection. */
export type MultiTabRole =
  /** Waiting for the leader lock. */
  | "pending"
  /** Owns the connection and relays what it receives to the other tabs. */
  | "leader"
  /** Receives relayed messages; owns no connection. */
  | "follower"
  /** Multi-tab sharing is unavailable (no Web Locks or no BroadcastChannel): own connection. */
  | "solo";

export interface MultiTabSSEOptions extends SSEClientOptions {
  /**
   * Broadcast channel name. Tabs that use the same name share one connection.
   * Defaults to a key derived with `deriveShareKey` (`url`, `method`, `body`,
   * `events`, `resume.dedupe`, `subscriptionKey`), so two different subscriptions
   * in the same browser never collide. With a `body` factory, pass
   * `subscriptionKey` or set `channel` explicitly.
   */
  channel?: string;
}

/** Runs `hold` while this tab owns the leader lock; resolves when ownership ends. */
export type LockRequester = (name: string, hold: () => Promise<void>) => Promise<void>;

/** Minimal `BroadcastChannel` surface, so tests can inject a fake. */
export interface BroadcastChannelLike {
  postMessage: (value: unknown) => void;
  close: () => void;
  onmessage: ((event: MessageEvent) => void) | null;
}

/** Replaceable platform pieces, mainly for tests. */
export interface MultiTabSSEDeps {
  /** Leader election; defaults to Web Locks. `null` makes the tab `solo`. */
  requestLock?: LockRequester | null;
  /** Relay channel; defaults to `new BroadcastChannel(name)`. `null` makes the tab `solo`. */
  createChannel?: ((name: string) => BroadcastChannelLike | null) | null;
}

/**
 * One connection for every tab of the same app.
 *
 * Five tabs of a dashboard otherwise hold five HTTP connections to the same
 * stream (HTTP/1.1 allows six per origin), make the server fan out five times,
 * and each keeps its own `Last-Event-ID`. Here the tab that wins the Web Lock
 * connects and relays messages over a `BroadcastChannel`; the others receive the
 * same `SSEMessage` objects and replay them to their own subscribers.
 *
 * ```ts
 * const sse = createMultiTabSSE({ url: "/api/push", request: { body: { topics: ["iot"] } } });
 * sse.on("IOT", (point) => store.apply(point)); // every tab, one connection
 * ```
 *
 * Failover: a follower's lock request is already queued, so when the leader tab
 * closes the next one becomes leader and resumes from the last id it saw — the
 * gap is whatever the server produced between the two, which is exactly what
 * `Last-Event-ID` is for.
 *
 * Limitations, all deliberate:
 * - No Web Locks support (or no `BroadcastChannel`) → every tab connects on its
 *   own, identical to `new SSEClient(options)`, instead of a fragile fallback
 *   protocol that can split-brain.
 * - `parse` must return structured-cloneable data (JSON does); a payload that
 *   cannot be cloned is delivered to the leader only.
 * - `onOpen` fires on the leader only: a `Response` cannot be relayed.
 *
 * Subscriptions are the shared `StreamSubscriptions` surface, the same one
 * `SSEClient` and `createSharedSSEClient` expose.
 */
export interface MultiTabSSE<E extends object = SSEEventMap> extends StreamSubscriptions<E> {
  readonly role: MultiTabRole;
  readonly status: SSEStatus;
  /** Resume point observed in this tab, relayed or owned. */
  readonly lastEventId: string;
  /** Real client on `leader`/`solo`, `null` on a follower. */
  readonly client: SSEClient<E> | null;
  /** Role changes, e.g. a follower being promoted when the leader tab goes away. */
  onRole: (handler: (role: MultiTabRole) => void) => Unsubscribe;
  /** Start the connection on the tab that owns it; a no-op elsewhere. */
  start: () => void;
  /** Stop for this tab: releases the lock or the relay subscription. */
  close: () => void;
}

type SerializedError = {
  message: string;
  kind: SSEErrorKind;
  status?: number;
  retryable: boolean;
};

const serializeError = (error: SSEError): SerializedError => ({
  message: error.message,
  kind: error.kind,
  status: error.status,
  retryable: error.retryable,
});

const deserializeError = (error: SerializedError): SSEError =>
  new SSEError(error.message, {
    kind: error.kind,
    status: error.status,
    retryable: error.retryable,
  });

type Envelope =
  | { k: "message"; m: SSEMessage }
  | { k: "status"; s: SSEStatus }
  | { k: "error"; e: SerializedError; a?: number }
  | { k: "close"; r: SSECloseReason; e?: SerializedError }
  | { k: "gap"; g: SSEGapInfo }
  | { k: "resume"; r: SSEResumeInfo };

export function createMultiTabSSE<E extends object = SSEEventMap>(
  options: MultiTabSSEOptions,
  deps: MultiTabSSEDeps = {},
): MultiTabSSE<E> {
  const { channel: channelOption, ...clientOptions } = options;
  const userHooks = clientOptions.hooks ?? {};
  const reportHandlerError = (error: unknown) => {
    if (userHooks.handlerError) {
      userHooks.handlerError(error);
      return;
    }
    console.error("[sse-client] a callback threw", error);
  };

  // ---------------------------------------------------------------------------
  // Local bus: identical for leader, follower and solo, so `on()` never depends
  // on which role this tab happens to hold. It is the same bus `SSEClient` uses.
  // ---------------------------------------------------------------------------

  const bus = new StreamBus<E>(reportHandlerError);
  const roles = new Emitter<{ role: [MultiTabRole] }>(reportHandlerError);

  let status: SSEStatus = "idle";
  let lastId = clientOptions.resume?.from ?? "";

  const emitMessage = (message: SSEMessage): void => {
    if (message.id) {
      lastId = message.id;
    }
    bus.dispatch(message);
  };

  const emitStatus = (next: SSEStatus): void => {
    if (status === next) {
      return;
    }
    status = next;
    bus.emit("status", next);
  };

  const emitError = (error: SSEError, attempt: number): void => bus.emit("error", error, attempt);
  const emitClose = (reason: SSECloseReason, error?: SSEError): void =>
    bus.emit("close", reason, error);
  const emitGap = (info: SSEGapInfo): void => bus.emit("gap", info);
  const emitResume = (info: SSEResumeInfo): void => bus.emit("resume", info);

  if (userHooks.message) bus.onMessage(userHooks.message);
  if (userHooks.status) bus.onStatus(userHooks.status);
  if (userHooks.error) bus.onError(userHooks.error);
  if (userHooks.close) bus.onClose(userHooks.close);
  if (userHooks.gap) bus.onGap(userHooks.gap);
  if (userHooks.resume) bus.onResume(userHooks.resume);

  // ---------------------------------------------------------------------------
  // Platform pieces
  // ---------------------------------------------------------------------------

  const channelName = channelOption ?? `sse-client:${deriveShareKey(clientOptions)}`;

  const locks = typeof navigator !== "undefined" ? (navigator.locks ?? null) : null;
  const requestLock =
    deps.requestLock !== undefined
      ? deps.requestLock
      : locks
        ? // The DOM signature infers `Promise<Promise<void>>` when the callback is
          // itself async; the lock is released when that inner promise settles.
          (name: string, hold: () => Promise<void>) =>
            locks.request(name, () => hold()) as unknown as Promise<void>
        : null;

  const createChannel =
    deps.createChannel !== undefined
      ? deps.createChannel
      : typeof BroadcastChannel === "undefined"
        ? null
        : (name: string) => new BroadcastChannel(name) as unknown as BroadcastChannelLike;

  const canShare = Boolean(requestLock && createChannel);

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  let role: MultiTabRole = "pending";
  /** Whether this tab has ever been a follower, i.e. a promotion is really a takeover. */
  let everFollower = false;

  const setRole = (next: MultiTabRole): void => {
    if (role === next) {
      return;
    }
    if (next === "follower") {
      everFollower = true;
    }
    role = next;
    roles.emit("role", next);
  };

  /**
   * The application's intent, independent of who owns the connection right now.
   * A promoted follower keeps running because `wanted` was already true, while a
   * tab created with `autoStart: false` still waits for `start()`.
   */
  let wanted = clientOptions.autoStart !== false;
  let client: SSEClient<E> | null = null;
  let channel: BroadcastChannelLike | null = null;
  let releaseLock: (() => void) | null = null;
  let closed = false;
  let cloneWarned = false;

  const post = (envelope: Envelope): void => {
    if (!channel) {
      return;
    }
    try {
      channel.postMessage(envelope);
    } catch (error) {
      // A payload that cannot be structured-cloned would throw on every message;
      // warn once and keep the leader's local delivery working.
      if (!cloneWarned) {
        cloneWarned = true;
        reportHandlerError(error);
      }
    }
  };

  const detachClient = (): void => {
    client?.close();
    client = null;
  };

  const becomeLeader = (): void => {
    if (closed) {
      return;
    }
    detachClient();
    setRole("leader");
    client = new SSEClient<E>({
      ...clientOptions,
      // Resume from what the tab saw before taking over, which is the point of
      // the relay: the new leader does not restart from the server's "now".
      resume: { ...clientOptions.resume, from: lastId || clientOptions.resume?.from },
      autoStart: false,
      hooks: {
        open: userHooks.open,
        handlerError: userHooks.handlerError,
        status: (next) => {
          emitStatus(next);
          post({ k: "status", s: next });
        },
        error: (error, attempt) => {
          emitError(error, attempt);
          post({ k: "error", e: serializeError(error), a: attempt });
        },
        message: (message) => {
          emitMessage(message);
          post({ k: "message", m: message });
        },
        close: (reason, error) => {
          emitClose(reason, error);
          post(error ? { k: "close", r: reason, e: serializeError(error) } : { k: "close", r: reason });
        },
        gap: (info) => {
          emitGap(info);
          post({ k: "gap", g: info });
        },
        resume: (info) => {
          emitResume(info);
          post({ k: "resume", r: info });
        },
      },
    });
    // Taking over means nobody was connected until this tab got the lock: the
    // window is real, and the app has to decide whether to refetch a snapshot.
    if (everFollower && lastId) {
      emitGap({ reason: "promote", lastId, attempt: 0 });
    }
    if (wanted) {
      client.start();
    }
  };

  const becomeSolo = (): void => {
    if (closed || role === "leader" || role === "solo") {
      return;
    }
    setRole("solo");
    client = new SSEClient<E>({
      ...clientOptions,
      autoStart: false,
      hooks: {
        open: userHooks.open,
        handlerError: userHooks.handlerError,
        status: emitStatus,
        error: emitError,
        message: emitMessage,
        close: emitClose,
        gap: emitGap,
        resume: emitResume,
      },
    });
    if (wanted) {
      client.start();
    }
  };

  const handleEnvelope = (envelope: Envelope): void => {
    switch (envelope.k) {
      case "message":
        emitMessage(envelope.m);
        break;
      case "status":
        emitStatus(envelope.s);
        break;
      case "error":
        emitError(deserializeError(envelope.e), envelope.a ?? 0);
        break;
      case "close":
        emitClose(envelope.r, envelope.e ? deserializeError(envelope.e) : undefined);
        break;
      case "gap":
        emitGap(envelope.g);
        break;
      case "resume":
        emitResume(envelope.r);
        break;
    }
  };

  // ---------------------------------------------------------------------------
  // Election
  // ---------------------------------------------------------------------------

  if (canShare && createChannel && requestLock) {
    channel = createChannel(channelName);
    if (channel) {
      channel.onmessage = (event: MessageEvent) => handleEnvelope(event.data as Envelope);
      // Until the lock is granted this tab is a peer, not a leader. Contention is
      // resolved a tick later, so a tab that wins the race flips to `leader`.
      setRole("follower");
      void requestLock(channelName, async () => {
        if (closed) {
          return;
        }
        becomeLeader();
        await new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
      }).catch((error: unknown) => {
        // Election is an optimisation; a broken lock manager must not cost the
        // tab its stream.
        reportHandlerError(error);
        role = "pending";
        becomeSolo();
      });
    } else {
      becomeSolo();
    }
  } else {
    becomeSolo();
  }

  return {
    get role() {
      return role;
    },
    get status() {
      return status;
    },
    get lastEventId() {
      return lastId;
    },
    get client() {
      return client;
    },
    on: bus.on,
    once: bus.once,
    onMessage: bus.onMessage,
    onStatus: bus.onStatus,
    onError: bus.onError,
    onClose: bus.onClose,
    onGap: bus.onGap,
    onResume: bus.onResume,
    onRole: (handler) => roles.on("role", handler),
    start() {
      wanted = true;
      client?.start();
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      wanted = false;
      detachClient();
      channel?.close();
      channel = null;
      releaseLock?.();
      releaseLock = null;
      bus.clear();
      roles.clear();
    },
  };
}
