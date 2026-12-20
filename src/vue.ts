import { ref, shallowRef, watchEffect, type Ref, type ShallowRef } from "vue";
import { SSEClient, type SSEClientOptions } from "./client.js";
import type { SSEError } from "./errors.js";
import { createSharedSSEClient, type SharedSSEClientConfig } from "./share.js";
import type {
  SSEEventMap,
  SSEGapInfo,
  SSEMessage,
  SSEResumeInfo,
  SSEStatus,
  Unsubscribe,
} from "./types.js";

/** Shared subscription + ref scaffolding used by both `useSSE` and `useSharedSSE`. */
interface VueSSEScope<E extends object> {
  status: Ref<SSEStatus>;
  lastEvent: ShallowRef<SSEMessage | null>;
  error: ShallowRef<SSEError | null>;
  isDisposed: () => boolean;
  on: SSEClient<E>["on"];
  onGap: (handler: (info: SSEGapInfo) => void) => Unsubscribe;
  onResume: (handler: (info: SSEResumeInfo) => void) => Unsubscribe;
  setWatcher: (watcher: unknown) => void;
  dispose: () => void;
}

function createVueScope<E extends object>(
  source: Pick<SSEClient<E>, "on" | "onGap" | "onResume">,
  onDispose: () => void,
  initialStatus: SSEStatus = "idle",
): VueSSEScope<E> {
  const status = ref<SSEStatus>(initialStatus);
  const lastEvent = shallowRef<SSEMessage | null>(null);
  const error = shallowRef<SSEError | null>(null);
  const offs = new Set<Unsubscribe>();
  let disposed = false;
  let stopWatch: (() => void) | null = null;

  const track = (off: Unsubscribe): Unsubscribe => {
    if (disposed) {
      off();
      return off;
    }
    offs.add(off);
    return () => {
      offs.delete(off);
      off();
    };
  };

  const on: SSEClient<E>["on"] = ((event: string, handler: (...args: unknown[]) => void) =>
    track(
      source.on(event, handler as (data: unknown, message: SSEMessage) => void),
    )) as SSEClient<E>["on"];

  return {
    status,
    lastEvent,
    error,
    isDisposed: () => disposed,
    on,
    onGap: (handler) => track(source.onGap(handler)),
    onResume: (handler) => track(source.onResume(handler)),
    setWatcher: (watcher) => {
      stopWatch = () => stopWatcher(watcher);
    },
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      stopWatch?.();
      stopWatch = null;
      for (const off of [...offs]) {
        off();
      }
      offs.clear();
      onDispose();
    },
  };
}

/** Options for `useSSE`. */
export interface UseSSEOptions extends SSEClientOptions {
  /** Connect immediately, defaults to true. */
  immediate?: boolean;
  /**
   * Readiness gate: while it returns false nothing is requested; when it turns
   * true the subscription starts, when it turns false the connection stops.
   *
   * This is what keeps a detail page from opening a throwaway subscription while
   * the route params / instance id are still loading:
   * `when: () => !!floorId.value`. Reactive values read inside are tracked.
   */
  when?: () => boolean;
}

/** Return value of `useSSE`. */
export interface UseSSEReturn<E extends object = SSEEventMap> {
  /** Underlying client, use it to subscribe to specific event names or plugins. */
  client: SSEClient<E>;
  /** Connection state, ready to bind to the UI. */
  status: Ref<SSEStatus>;
  /** Most recent message, updated synchronously. */
  lastEvent: ShallowRef<SSEMessage | null>;
  /** Most recent connection error. */
  error: ShallowRef<SSEError | null>;
  start: () => void;
  /** Stop the connection but keep the composable usable (`start()` reopens it). */
  stop: () => void;
  /** Reconnect while keeping `lastEventId` so the server can resume. */
  restart: () => void;
  /** Subscribe to an event name; the subscription lives until `dispose()`. */
  on: SSEClient<E>["on"];
  /** Subscribe to gap reports; cleaned up on `dispose()`. */
  onGap: (handler: (info: SSEGapInfo) => void) => Unsubscribe;
  /** Subscribe to resume reports; cleaned up on `dispose()`. */
  onResume: (handler: (info: SSEResumeInfo) => void) => Unsubscribe;
  /**
   * Unsubscribe everything this composable registered and close the connection.
   * Idempotent.
   *
   * Cleanup is explicit on purpose: `getCurrentScope()` silently returns
   * `undefined` when the app and the library resolve different copies of Vue
   * (qiankun sub-apps, dedupe disabled), which turns automatic cleanup into a
   * silent connection leak. Call `dispose()` from `onUnmounted`.
   */
  dispose: () => void;
}

/**
 * Thin Vue adapter: connection state as refs, event subscription shortcuts and an
 * explicit `dispose()`. No message history.
 *
 * ```ts
 * const ring = createRingBuffer<Point>({ capacity: 2_000 });
 *
 * const { dispose } = useSSE({
 *   url: "/api/push",
 *   parse: jsonParse,
 *   hooks: { message: (message) => ring.push(message.data as Point) },
 * });
 * onUnmounted(dispose);
 * ```
 *
 * ```ts
 * const { status, lastEvent, on, dispose } = useSSE<{ ALARM: Alarm }>({
 *   url: "/api/push/subscribe",
 *   request: { body: { topics: ["alarm"] } },
 *   parse: (raw) => JSON.parse(raw),
 * });
 * on("ALARM", (alarm) => console.log(alarm.level));
 * onUnmounted(dispose);
 * ```
 */
export function useSSE<E extends object = SSEEventMap>(
  options: UseSSEOptions,
): UseSSEReturn<E> {
  const { immediate = true, when, ...clientOptions } = options;
  const userHooks = clientOptions.hooks ?? {};

  const client = new SSEClient<E>({
    ...clientOptions,
    autoStart: false,
    hooks: {
      ...userHooks,
      status: (next) => {
        scope.status.value = next;
        userHooks.status?.(next);
      },
      error: (err, attempt) => {
        scope.error.value = err;
        userHooks.error?.(err, attempt);
      },
      message: (message) => {
        // One object, O(1): the cheap half of "show me what just arrived".
        scope.lastEvent.value = message;
        userHooks.message?.(message);
      },
    },
  });

  const scope = createVueScope<E>(client, () => client.close());

  const start = () => {
    scope.error.value = null;
    client.start();
  };

  const stop = () => {
    client.close();
  };

  const restart = () => {
    client.restart();
  };

  if (when) {
    // `watchEffect` also runs immediately, so a ready gate opens on setup and a
    // closed gate never issues a request at all.
    scope.setWatcher(
      watchEffect(() => {
        if (when()) {
          start();
        } else if (client.status !== "idle") {
          // A gate that never opened must not look like a closed stream: `close()` is
          // terminal for the client, this pause is not.
          stop();
          scope.status.value = "idle";
        }
      }),
    );
  } else if (immediate) {
    start();
  }

  return {
    client,
    status: scope.status,
    lastEvent: scope.lastEvent,
    error: scope.error,
    start,
    stop,
    restart,
    on: scope.on,
    onGap: scope.onGap,
    onResume: scope.onResume,
    dispose: scope.dispose,
  };
}

/** Options for `useSharedSSE`. */
export interface UseSharedSSEOptions extends SharedSSEClientConfig {
  /**
   * Reactive subscription description: every reactive value it reads is tracked.
   * Return `null` or `undefined` to stop consuming.
   */
  subscription?: () => SSEClientOptions | null | undefined;
  /**
   * Readiness gate for `subscription`: while it returns false nothing is
   * consumed, and the current reference is released. Turning it back on re-applies
   * `subscription()`.
   */
  when?: () => boolean;
}

/** Return value of `useSharedSSE`. */
export interface UseSharedSSEReturn<E extends object = SSEEventMap> {
  status: Ref<SSEStatus>;
  lastEvent: ShallowRef<SSEMessage | null>;
  error: ShallowRef<SSEError | null>;
  /** Key of the current subscription, `null` while not consuming. */
  key: Ref<string | null>;
  /** Live client, `null` before the first `configure` or after `stop()`. */
  readonly client: SSEClient<E> | null;
  on: SSEClient<E>["on"];
  /** Subscribe to gap reports; survives subscription switches and cleans up on `dispose()`. */
  onGap: (handler: (info: SSEGapInfo) => void) => Unsubscribe;
  /** Subscribe to resume reports; survives subscription switches and cleans up on `dispose()`. */
  onResume: (handler: (info: SSEResumeInfo) => void) => Unsubscribe;
  /**
   * Point at a subscription manually; `null` stops consuming. The `subscription`
   * getter wins on its next change.
   */
  configure: (options?: SSEClientOptions | null) => string | null;
  start: () => void;
  stop: () => void;
  restart: () => void;
  dispose: () => void;
}

/**
 * Reactive wrapper around `createSharedSSEClient`.
 *
 * The handle is framework-agnostic on purpose; this composable adds the two
 * things a component actually needs: refs instead of getters, and a
 * `subscription` getter that is re-read whenever what it depends on changes.
 *
 * ```ts
 * const floor = ref("F1");
 * const { status, lastEvent, dispose } = useSharedSSE({
 *   grace: 5_000,
 *   subscription: () => ({ url: "/api/push", request: { body: [{ floorId: floor.value }] } }),
 * });
 * onUnmounted(dispose);
 * ```
 */
export function useSharedSSE<E extends object = SSEEventMap>(
  options: UseSharedSSEOptions = {},
): UseSharedSSEReturn<E> {
  const { subscription, when, ...config } = options;
  const handle = createSharedSSEClient<E>(config);
  const key = ref<string | null>(null);

  const scope = createVueScope<E>(
    handle,
    () => {
      handle.release();
      scope.status.value = "closed";
    },
    handle.status,
  );

  handle.onStatus((next) => {
    scope.status.value = next;
  });
  handle.onError((err) => {
    scope.error.value = err;
  });
  handle.onMessage((message) => {
    scope.lastEvent.value = message;
  });

  const configure = (next?: SSEClientOptions | null): string | null => {
    if (scope.isDisposed()) {
      return null;
    }
    if (!next?.url) {
      handle.close();
      key.value = null;
      scope.status.value = "idle";
      return null;
    }
    const applied = handle.configure(next);
    key.value = applied;
    scope.error.value = null;
    return applied;
  };

  if (subscription || when) {
    // `watchEffect` also runs immediately, so the first subscription is applied
    // during setup, before the component renders.
    scope.setWatcher(
      watchEffect(() => {
        // Gate first: an unready subscription must not open a throwaway connection.
        if (when && !when()) {
          configure(null);
          return;
        }
        if (subscription) {
          configure(subscription());
        }
      }),
    );
  }

  const start = () => {
    if (scope.isDisposed()) {
      return;
    }
    scope.error.value = null;
    if (!handle.configured && subscription && (!when || when())) {
      configure(subscription());
    }
    handle.client?.start();
  };

  const stop = () => {
    handle.close();
    key.value = null;
    scope.status.value = "idle";
  };

  const restart = () => {
    if (!handle.configured) {
      start();
      return;
    }
    handle.client?.restart();
  };

  return {
    status: scope.status,
    lastEvent: scope.lastEvent,
    error: scope.error,
    key,
    get client() {
      return handle.client;
    },
    on: scope.on,
    onGap: scope.onGap,
    onResume: scope.onResume,
    configure,
    start,
    stop,
    restart,
    dispose: scope.dispose,
  };
}

/**
 * Stop a watcher across Vue 3 versions: 3.3/3.4 return a callable, 3.5 returns an
 * object with `stop()`. The peer range allows both, so neither form can be assumed.
 */
function stopWatcher(handle: unknown): void {
  if (typeof handle === "function") {
    (handle as () => void)();
    return;
  }
  (handle as { stop?: () => void }).stop?.();
}
