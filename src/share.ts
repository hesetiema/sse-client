import type { ConnectionSubscriptions } from "./emitter.js";
import { SSEClient, type SSEClientOptions } from "./client.js";
import { resolveDedupeLimit } from "./cursor.js";
import { hashKey, stringifyForKey } from "./hash.js";
import { normalizeOptions } from "./options.js";
import type {
  SSEEventMap,
  SSEGapInfo,
  SSEMessage,
  SSEStatus,
  Unsubscribe,
} from "./types.js";

type AnyClient = SSEClient<SSEEventMap>;
type ClientFactory = (options: SSEClientOptions) => AnyClient;
type Binder = (client: AnyClient) => Unsubscribe;

interface SharedEntry {
  key: string;
  client: AnyClient;
  refs: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const registry = new Map<string, SharedEntry>();

const noop = () => {};

// ---------------------------------------------------------------------------
// Key derivation
// ---------------------------------------------------------------------------

interface KeyOptions {
  /**
   * Compare arrays as sets, so `["a","b"]` and `["b","a"]` share a connection
   * (default true). Subscription payloads are usually id lists, where order
   * carries no meaning; pass false when it does.
   */
  sortArrays?: boolean;
}

/**
 * Derive a stable share key from the subscription itself, so two callers that
 * describe the same subscription land on the same connection without agreeing
 * on a hand-written key.
 *
 * Only what reaches the server (url, method, body) and what changes what a
 * consumer receives (event allow-list) is compared. Decoders and other callbacks
 * cannot be compared, so pass an explicit key when two consumers need the same
 * subscription parsed differently.
 *
 * A `body` factory is never invoked here: async factories cannot be read
 * synchronously, and a signed or timestamped payload would produce a new key on
 * every render. When `request.body` is a function, pass `subscriptionKey` (or a
 * custom `keyOf` / `channel` at the layer that shares the connection).
 *
 * Grouped and flat spellings normalise to the same key, which is what lets the
 * two forms share a connection during the deprecation window.
 */
export function deriveShareKey(options: SSEClientOptions, keyOptions: KeyOptions = {}): string {
  const sortArrays = keyOptions.sortArrays ?? true;
  const resolved = normalizeOptions(options);
  const hasBodyFactory = typeof resolved.body === "function";
  if (hasBodyFactory && !resolved.subscriptionKey) {
    throw new Error(
      "[sse-client] cannot derive a share key from a body factory; pass subscriptionKey " +
        "(or a custom keyOf / channel). Keys never invoke body() so async and signed payloads stay stable",
    );
  }
  const payload: Record<string, unknown> = {
    url: resolved.url,
    method: resolved.method ?? "POST",
    body: hasBodyFactory ? null : (resolved.body ?? null),
    events: resolved.events ?? null,
    // Also changes what a consumer receives: a deduping consumer must not end
    // up behind a connection that never suppresses anything.
    dedupe: resolveDedupeLimit(resolved.dedupe),
  };
  if (resolved.subscriptionKey !== undefined) {
    payload.subscriptionKey = resolved.subscriptionKey;
  }
  return hashKey(stringifyForKey(payload, sortArrays));
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

function acquireEntry(key: string, create: () => AnyClient): SharedEntry {
  const existing = registry.get(key);
  if (existing) {
    existing.refs += 1;
    if (existing.timer) {
      clearTimeout(existing.timer);
      existing.timer = null;
    }
    return existing;
  }
  const entry: SharedEntry = { key, client: create(), refs: 1, timer: null };
  registry.set(key, entry);
  return entry;
}

/**
 * @param immediate drop the connection right away (the subscription changed);
 *   otherwise keep it for `grace` ms so a remount does not reconnect.
 */
function releaseEntry(entry: SharedEntry, immediate: boolean, grace: number): void {
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs > 0) {
    return;
  }
  if (immediate || grace <= 0) {
    destroyEntry(entry);
    return;
  }
  if (entry.timer) {
    return;
  }
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (entry.refs > 0) {
      return;
    }
    destroyEntry(entry);
  }, grace);
}

function destroyEntry(entry: SharedEntry): void {
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  if (registry.get(entry.key) === entry) {
    registry.delete(entry.key);
  }
  entry.client.close();
}

/** Close and drop every shared connection (mainly for tests and teardown). */
export function closeAllSharedSSEClients(): void {
  for (const entry of [...new Set(registry.values())]) {
    destroyEntry(entry);
  }
  registry.clear();
}

/** Number of live shared connections, useful for tests and diagnostics. */
export function getSharedSSEClientCount(): number {
  return registry.size;
}

/** Live connections with their reference counts, useful for diagnostics. */
export function getSharedSSEClients(): { key: string; refs: number }[] {
  return [...registry].map(([key, entry]) => ({ key, refs: entry.refs }));
}

// ---------------------------------------------------------------------------
// Reconfigurable handle
// ---------------------------------------------------------------------------

/** Options for `createSharedSSEClient`. */
export interface SharedSSEClientConfig {
  /**
   * How long an unreferenced connection stays open, in milliseconds (default 0:
   * close at once). Set it to a few seconds when components remount on every
   * route change, so the connection survives the gap instead of reconnecting.
   */
  grace?: number;
  /** Custom key derivation, defaults to `deriveShareKey`. */
  keyOf?: (options: SSEClientOptions) => string;
  /** Client factory, defaults to `(options) => new SSEClient(options)`. */
  create?: ClientFactory;
}

/**
 * A consumer's view of a shared connection.
 *
 * The point of a handle (rather than a bare client) is that the *subscription*
 * is allowed to change: filters, floors, tenants and time ranges all mean
 * "unsubscribe from A, subscribe to B". Doing that on a shared client would
 * reconfigure the connection for everybody else using it, so the handle keeps
 * the listener bookkeeping and moves it to the matching connection instead.
 *
 * ```ts
 * const handle = createSharedSSEClient({ grace: 5000 });
 * handle.on("IOT", (payload) => store.apply(payload)); // buffered: no connection yet
 * handle.configure({ url, body: [{ floorId }] });      // reuse or open the matching one
 * handle.configure({ url, body: [{ floorId: next }] });// switch connections, peers untouched
 * onScopeDispose(() => handle.release());              // refcount, not a hard close
 * ```
 */
export interface SharedSSEClientHandle<E extends object = SSEEventMap>
  extends ConnectionSubscriptions<E> {
  /** Key of the current subscription, `null` before the first `configure`. */
  readonly key: string | null;
  /** Underlying client, `null` before the first `configure`. */
  readonly client: SSEClient<E> | null;
  /** Connection state; `idle` while unconfigured. */
  readonly status: SSEStatus;
  /** Whether `configure` has been called with a URL. */
  readonly configured: boolean;
  /**
   * Point the handle at the subscription described by `options`.
   *
   * Same key: nothing happens (no reconnect). Different key: listeners move to
   * the matching connection, which is reused when somebody already holds it.
   * Empty options stop the subscription but keep the handle usable.
   */
  configure: (options?: SSEClientOptions) => string | null;
  /** Stop consuming: release the reference and drop listeners until the next `configure`. */
  close: () => void;
  /** Reconnect the current connection while keeping `lastEventId`. */
  restart: () => void;
  /** Replace the resume point used by the next connection on the current client. */
  setResumePoint: (id: string) => void;
  /** Return the reference for good; idempotent. */
  release: () => void;
}

/**
 * Create a handle for a shared connection that can be pointed at different
 * subscriptions over its lifetime. Nothing connects until `configure` is called,
 * so listeners can be registered first — the usual order in component setup.
 */
export function createSharedSSEClient<E extends object = SSEEventMap>(
  config: SharedSSEClientConfig = {},
): SharedSSEClientHandle<E> {
  const grace = Math.max(0, config.grace ?? 0);
  const keyOf = config.keyOf ?? ((options: SSEClientOptions) => deriveShareKey(options));
  const create: ClientFactory =
    config.create ?? ((options) => new SSEClient(options) as unknown as AnyClient);

  let entry: SharedEntry | null = null;
  /** Registered listeners, re-attached whenever the underlying client changes. */
  const binders = new Set<Binder>();
  const bound = new Map<Binder, Unsubscribe>();
  let released = false;
  let disposed = false;

  const currentClient = () => entry?.client ?? null;

  const attach = (binder: Binder) => {
    const current = currentClient();
    if (!current || bound.has(binder)) {
      return;
    }
    bound.set(binder, binder(current));
  };

  const detachAll = () => {
    for (const off of bound.values()) {
      try {
        off();
      } catch {
        // A client may already be closed; unbinding must stay best-effort.
      }
    }
    bound.clear();
  };

  const listen = (binder: Binder): Unsubscribe => {
    if (disposed) {
      return noop;
    }
    binders.add(binder);
    attach(binder);
    return () => {
      const off = bound.get(binder);
      bound.delete(binder);
      binders.delete(binder);
      off?.();
    };
  };

  const configure = (options?: SSEClientOptions): string | null => {
    if (disposed) {
      return null;
    }
    if (!options?.url) {
      close();
      return null;
    }
    const key = keyOf(options);
    if (entry && entry.key === key) {
      return key;
    }

    // Move the listeners off the old client before the connection may be closed.
    detachAll();
    const previous = entry;
    entry = acquireEntry(key, () => create(options));
    for (const binder of binders) {
      attach(binder);
    }
    if (previous) {
      // A subscription change is not a remount: keeping the old link would park
      // an unused connection until the grace period expires.
      releaseEntry(previous, true, 0);
    }
    return key;
  };

  const close = () => {
    if (disposed) {
      return;
    }
    detachAll();
    const previous = entry;
    entry = null;
    if (previous) {
      releaseEntry(previous, false, grace);
    }
  };

  const release = () => {
    if (released) {
      return;
    }
    released = true;
    close();
    binders.clear();
    disposed = true;
  };

  const on = (event: string, handler: (data: unknown, message: SSEMessage) => void) =>
    listen((client) => client.on(event, handler));

  const onceEvent = (event: string, handler: (data: unknown, message: SSEMessage) => void) => {
    const off = on(event, (data, message) => {
      off();
      handler(data, message);
    });
    return off;
  };

  /** Bind one lifecycle channel through the handle, so it follows the client across `configure()`. */
  const channel =
    <H>(attach: (client: AnyClient, handler: H) => Unsubscribe) =>
    (handler: H): Unsubscribe =>
      listen((client) => attach(client, handler));

  const onGap = channel<(info: SSEGapInfo) => void>((client, handler) => client.onGap(handler));

  return {
    get key() {
      return entry?.key ?? null;
    },
    get client() {
      return currentClient() as unknown as SSEClient<E> | null;
    },
    get status() {
      return entry?.client.status ?? "idle";
    },
    get configured() {
      return entry !== null;
    },
    configure,
    close,
    restart: () => {
      currentClient()?.restart();
    },
    setResumePoint: (id: string) => {
      currentClient()?.setResumePoint(id);
    },
    release,
    on: on as unknown as SharedSSEClientHandle<E>["on"],
    once: onceEvent as unknown as SharedSSEClientHandle<E>["once"],
    onMessage: channel((client, handler) => client.onMessage(handler)),
    onStatus: channel((client, handler) => client.onStatus(handler)),
    onError: channel((client, handler) => client.onError(handler)),
    onOpen: channel((client, handler) => client.onOpen(handler)),
    onClose: channel((client, handler) => client.onClose(handler)),
    onGap,
    onResume: channel((client, handler) => client.onResume(handler)),
  };
}

