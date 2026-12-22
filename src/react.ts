import { useCallback, useEffect, useRef, useState } from "react";
import { SSEClient, type SSEClientOptions } from "./client.js";
import type { SSEError } from "./errors.js";
import {
  createSharedSSEClient,
  deriveShareKey,
  type SharedSSEClientConfig,
  type SharedSSEClientHandle,
} from "./share.js";
import type {
  SSEEventMap,
  SSEGapInfo,
  SSEMessage,
  SSEResumeInfo,
  SSEStatus,
  Unsubscribe,
} from "./types.js";

type Binder<E extends object> = (source: Pick<SSEClient<E>, "on" | "onGap" | "onResume">) => Unsubscribe;

/** Options for React `useSSE`. */
export interface UseSSEOptions extends SSEClientOptions {
  /**
   * Readiness gate, defaults to `true`. While `false`, no request is made and
   * `status` stays `"idle"`.
   */
  enabled?: boolean;
}

/** Return value of React `useSSE`. */
export interface UseSSEReturn<E extends object = SSEEventMap> {
  /** Underlying client, `null` while disabled or before effect mount. */
  client: SSEClient<E> | null;
  status: SSEStatus;
  lastEvent: SSEMessage | null;
  error: SSEError | null;
  start: () => void;
  stop: () => void;
  restart: () => void;
  /** Subscribe to an event name; survives reconnects and cleans up on unmount. */
  on: SSEClient<E>["on"];
  /** Subscribe to gap reports; cleans up on unmount. */
  onGap: (handler: (info: SSEGapInfo) => void) => Unsubscribe;
  /** Subscribe to resume reports; cleans up on unmount. */
  onResume: (handler: (info: SSEResumeInfo) => void) => Unsubscribe;
}

/**
 * Thin React adapter for `SSEClient`.
 *
 * Inline option objects are safe for the subscription fields: the connection is keyed by
 * `deriveShareKey` (`url`, `method`, `body`, `events`, `resume.dedupe`, `subscriptionKey`),
 * so re-renders do not tear down and reopen the stream unless the subscription actually changes.
 * Other options (`parse`, `retry`, `request.headers`, `stream`, `limits`) are read when the
 * client is created; remount or change the subscription key to apply new values.
 *
 * Call `on` / `onGap` / `onResume` from `useEffect` (with the returned cleanup), not during
 * render. Hooks are forwarded to the latest render's closures.
 *
 * ```tsx
 * const { status, lastEvent } = useSSE<{ ALARM: Alarm }>({
 *   url: "/api/push/subscribe",
 *   request: { body: { topics: ["alarm"] } },
 *   parse: JSON.parse,
 * });
 * ```
 */
export function useSSE<E extends object = SSEEventMap>(
  options: UseSSEOptions,
): UseSSEReturn<E> {
  const { enabled = true, ...clientOptions } = options;
  const subscriptionKey = enabled && clientOptions.url ? deriveShareKey(clientOptions) : null;

  const [status, setStatus] = useState<SSEStatus>("idle");
  const [lastEvent, setLastEvent] = useState<SSEMessage | null>(null);
  const [error, setError] = useState<SSEError | null>(null);
  const [client, setClient] = useState<SSEClient<E> | null>(null);

  const optionsRef = useRef(clientOptions);
  optionsRef.current = clientOptions;

  const clientRef = useRef<SSEClient<E> | null>(null);
  const bindersRef = useRef<Set<Binder<E>>>(new Set());
  const boundRef = useRef<Map<Binder<E>, Unsubscribe>>(new Map());

  const bind = useCallback((binder: Binder<E>): Unsubscribe => {
    bindersRef.current.add(binder);
    const current = clientRef.current;
    if (current && !boundRef.current.has(binder)) {
      boundRef.current.set(binder, binder(current));
    }
    return () => {
      bindersRef.current.delete(binder);
      const off = boundRef.current.get(binder);
      if (off) {
        boundRef.current.delete(binder);
        off();
      }
    };
  }, []);

  useEffect(() => {
    if (!subscriptionKey) {
      clientRef.current = null;
      setClient(null);
      setStatus("idle");
      return;
    }

    let active = true;
    const latest = optionsRef.current;

    const instance = new SSEClient<E>({
      ...latest,
      autoStart: false,
      hooks: {
        // Read every hook from the latest render so inline callbacks do not go
        // stale when the subscription key stays the same.
        open: (response) => optionsRef.current.hooks?.open?.(response),
        close: (reason, err) => optionsRef.current.hooks?.close?.(reason, err),
        gap: (info) => optionsRef.current.hooks?.gap?.(info),
        resume: (info) => optionsRef.current.hooks?.resume?.(info),
        handlerError: (err) => optionsRef.current.hooks?.handlerError?.(err),
        status: (next) => {
          if (active) setStatus(next);
          optionsRef.current.hooks?.status?.(next);
        },
        error: (err, attempt) => {
          if (active) setError(err);
          optionsRef.current.hooks?.error?.(err, attempt);
        },
        message: (message) => {
          if (active) setLastEvent(message);
          optionsRef.current.hooks?.message?.(message);
        },
      },
    });

    clientRef.current = instance;
    setClient(instance);
    setError(null);

    for (const binder of bindersRef.current) {
      boundRef.current.set(binder, binder(instance));
    }

    if (latest.autoStart !== false) {
      instance.start();
    }

    return () => {
      active = false;
      for (const off of boundRef.current.values()) {
        off();
      }
      boundRef.current.clear();
      clientRef.current = null;
      instance.close();
    };
  }, [subscriptionKey]);

  const start = useCallback(() => {
    setError(null);
    clientRef.current?.start();
  }, []);

  const stop = useCallback(() => {
    clientRef.current?.close();
  }, []);

  const restart = useCallback(() => {
    clientRef.current?.restart();
  }, []);

  const on = useCallback(
    ((event: string, handler: (data: unknown, message: SSEMessage) => void) =>
      bind((source) => source.on(event, handler))) as SSEClient<E>["on"],
    [bind],
  );

  const onGap = useCallback(
    (handler: (info: SSEGapInfo) => void) => bind((source) => source.onGap(handler)),
    [bind],
  );

  const onResume = useCallback(
    (handler: (info: SSEResumeInfo) => void) => bind((source) => source.onResume(handler)),
    [bind],
  );

  return {
    client,
    status,
    lastEvent,
    error,
    start,
    stop,
    restart,
    on,
    onGap,
    onResume,
  };
}

/** Options for React `useSharedSSE`. */
export interface UseSharedSSEOptions extends SharedSSEClientConfig {
  /** Subscription description; pass `null` or `undefined` to pause consuming. */
  subscription?: SSEClientOptions | null;
  /** Readiness gate, defaults to `true`. */
  enabled?: boolean;
}

/** Return value of React `useSharedSSE`. */
export interface UseSharedSSEReturn<E extends object = SSEEventMap> {
  client: SSEClient<E> | null;
  status: SSEStatus;
  lastEvent: SSEMessage | null;
  error: SSEError | null;
  key: string | null;
  start: () => void;
  stop: () => void;
  restart: () => void;
  on: SSEClient<E>["on"];
  onGap: (handler: (info: SSEGapInfo) => void) => Unsubscribe;
  onResume: (handler: (info: SSEResumeInfo) => void) => Unsubscribe;
}

/**
 * React adapter around `createSharedSSEClient`.
 *
 * Multiple components describing the same subscription share one HTTP connection.
 * Setting `grace` (e.g. `grace: 5_000`) also absorbs React 18+ StrictMode double-mounts
 * and route transitions without tearing down and reopening the stream.
 *
 * Subscription fields (`url`, `method`, `body`, `events`, `resume.dedupe`,
 * `subscriptionKey`) drive reconfiguration; if `body` is a function, pass
 * `subscriptionKey` because key derivation never invokes it. Register event
 * listeners from `useEffect` with the returned cleanup.
 *
 * ```tsx
 * const { status, lastEvent } = useSharedSSE({
 *   grace: 5_000,
 *   subscription: { url: "/api/push", request: { body: { floorId } } },
 * });
 * ```
 */
export function useSharedSSE<E extends object = SSEEventMap>(
  options: UseSharedSSEOptions = {},
): UseSharedSSEReturn<E> {
  const { subscription, enabled = true, grace, keyOf, create } = options;
  const computeKey = keyOf ?? ((opts: SSEClientOptions) => deriveShareKey(opts));
  const subscriptionKey = enabled && subscription?.url ? computeKey(subscription) : null;

  const [status, setStatus] = useState<SSEStatus>("idle");
  const [lastEvent, setLastEvent] = useState<SSEMessage | null>(null);
  const [error, setError] = useState<SSEError | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [client, setClient] = useState<SSEClient<E> | null>(null);

  const subscriptionRef = useRef(subscription);
  subscriptionRef.current = subscription;

  const configRef = useRef<SharedSSEClientConfig>({ grace, keyOf, create });
  configRef.current = { grace, keyOf, create };

  const handleRef = useRef<SharedSSEClientHandle<E> | null>(null);
  const bindersRef = useRef<Set<Binder<E>>>(new Set());
  const boundRef = useRef<Map<Binder<E>, Unsubscribe>>(new Map());

  const bind = useCallback((binder: Binder<E>): Unsubscribe => {
    bindersRef.current.add(binder);
    const current = handleRef.current;
    if (current && !boundRef.current.has(binder)) {
      boundRef.current.set(binder, binder(current));
    }
    return () => {
      bindersRef.current.delete(binder);
      const off = boundRef.current.get(binder);
      if (off) {
        boundRef.current.delete(binder);
        off();
      }
    };
  }, []);

  // Create and release the shared handle on mount/unmount.
  useEffect(() => {
    let active = true;
    const handle = createSharedSSEClient<E>(configRef.current);
    handleRef.current = handle;

    const offStatus = handle.onStatus((next) => {
      if (active) setStatus(next);
    });
    const offError = handle.onError((err) => {
      if (active) setError(err);
    });
    const offMessage = handle.onMessage((message) => {
      if (active) setLastEvent(message);
    });

    for (const binder of bindersRef.current) {
      boundRef.current.set(binder, binder(handle));
    }

    return () => {
      active = false;
      offStatus();
      offError();
      offMessage();
      for (const off of boundRef.current.values()) {
        off();
      }
      boundRef.current.clear();
      handleRef.current = null;
      handle.release();
    };
  }, []);

  // Point the handle at the active subscription whenever its key changes.
  useEffect(() => {
    const handle = handleRef.current;
    if (!handle) {
      return;
    }
    if (!subscriptionKey || !subscriptionRef.current) {
      handle.close();
      setKey(null);
      setClient(null);
      setStatus("idle");
      return;
    }
    const applied = handle.configure(subscriptionRef.current);
    setKey(applied);
    setClient(handle.client);
    setError(null);
    setStatus(handle.status);
  }, [subscriptionKey]);

  const start = useCallback(() => {
    const handle = handleRef.current;
    if (!handle) {
      return;
    }
    setError(null);
    if (!handle.configured && subscriptionRef.current?.url && enabled) {
      const applied = handle.configure(subscriptionRef.current);
      setKey(applied);
      setClient(handle.client);
    }
    handle.client?.start();
  }, [enabled]);

  const stop = useCallback(() => {
    const handle = handleRef.current;
    if (!handle) {
      return;
    }
    handle.close();
    setKey(null);
    setClient(null);
    setStatus("idle");
  }, []);

  const restart = useCallback(() => {
    const handle = handleRef.current;
    if (!handle) {
      return;
    }
    if (!handle.configured) {
      start();
      return;
    }
    handle.restart();
  }, [start]);

  const on = useCallback(
    ((event: string, handler: (data: unknown, message: SSEMessage) => void) =>
      bind((source) => source.on(event, handler))) as SSEClient<E>["on"],
    [bind],
  );

  const onGap = useCallback(
    (handler: (info: SSEGapInfo) => void) => bind((source) => source.onGap(handler)),
    [bind],
  );

  const onResume = useCallback(
    (handler: (info: SSEResumeInfo) => void) => bind((source) => source.onResume(handler)),
    [bind],
  );

  return {
    client,
    status,
    lastEvent,
    error,
    key,
    start,
    stop,
    restart,
    on,
    onGap,
    onResume,
  };
}
