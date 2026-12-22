import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAllSharedSSEClients, getSharedSSEClientCount } from "./share";

// Minimal deterministic React hook runtime so we can test hooks (including
// StrictMode double-mount) in Vitest's Node environment without jsdom.
interface EffectSlot {
  deps?: unknown[];
  cleanup?: (() => void) | void;
  effect: () => void | (() => void);
  pending: boolean;
}

interface HookInstance {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: unknown; deps?: unknown[] }>;
  effects: EffectSlot[];
}

let activeInstance: HookInstance | null = null;
let stateIdx = 0;
let refIdx = 0;
let cbIdx = 0;
let effIdx = 0;

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next || prev.length !== next.length) {
    return true;
  }
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) {
      return true;
    }
  }
  return false;
}

vi.mock("react", () => ({
  useState: (initial: unknown) => {
    const inst = activeInstance!;
    const idx = stateIdx++;
    if (!(idx in inst.states)) {
      inst.states[idx] = typeof initial === "function" ? (initial as () => unknown)() : initial;
    }
    const setState = (next: unknown) => {
      inst.states[idx] =
        typeof next === "function" ? (next as (prev: unknown) => unknown)(inst.states[idx]) : next;
    };
    return [inst.states[idx], setState];
  },
  useRef: (initial: unknown) => {
    const inst = activeInstance!;
    const idx = refIdx++;
    if (!(idx in inst.refs)) {
      inst.refs[idx] = { current: initial };
    }
    return inst.refs[idx];
  },
  useCallback: (fn: unknown, deps?: unknown[]) => {
    const inst = activeInstance!;
    const idx = cbIdx++;
    const prev = inst.callbacks[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      inst.callbacks[idx] = { fn, deps };
    }
    return inst.callbacks[idx]!.fn;
  },
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
    const inst = activeInstance!;
    const idx = effIdx++;
    const prev = inst.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      inst.effects[idx] = {
        deps,
        cleanup: prev?.cleanup,
        effect,
        pending: true,
      };
    }
  },
}));

import { useSharedSSE, useSSE } from "./react";

function mountHook<P, R>(hook: (props: P) => R, initialProps: P) {
  const inst: HookInstance = { states: [], refs: [], callbacks: [], effects: [] };
  let props = initialProps;
  let result!: R;

  const render = (nextProps: P = props) => {
    props = nextProps;
    activeInstance = inst;
    stateIdx = 0;
    refIdx = 0;
    cbIdx = 0;
    effIdx = 0;
    result = hook(props);
    activeInstance = null;

    for (const slot of inst.effects) {
      if (slot.pending) {
        slot.pending = false;
        slot.cleanup?.();
        slot.cleanup = slot.effect();
      }
    }
    return result;
  };

  const unmount = () => {
    for (const slot of inst.effects) {
      slot.cleanup?.();
      slot.cleanup = undefined;
    }
  };

  render(initialProps);

  return {
    get current() {
      return render(props);
    },
    rerender: render,
    unmount,
  };
}

const encoder = new TextEncoder();

function hangingResponse(init: RequestInit, initial: string[] = []): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of initial) {
        controller.enqueue(encoder.encode(chunk));
      }
      init.signal?.addEventListener("abort", () => {
        try {
          controller.error(new DOMException("aborted", "AbortError"));
        } catch {
          // already closed
        }
      });
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  closeAllSharedSSEClients();
});

describe("React useSSE", () => {
  it("connects, delivers events, ignores re-renders with identical subscription, and closes on unmount", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init, ['event: ALARM\ndata: {"level":"high"}\n\n'])),
    );
    vi.stubGlobal("fetch", fetchMock);

    const alarms: unknown[] = [];
    const h = mountHook(
      (props: { floor: string; enabled?: boolean }) =>
        useSSE<{ ALARM: { level: string } }>({
          url: "/api/push",
          enabled: props.enabled,
          request: { body: { floor: props.floor } },
          parse: JSON.parse,
        }),
      { floor: "F1", enabled: true },
    );

    const off = h.current.on("ALARM", (alarm) => alarms.push(alarm));
    await vi.waitFor(() => expect(h.current.status).toBe("open"));
    await vi.waitFor(() => expect(h.current.lastEvent?.event).toBe("ALARM"));

    // Re-rendering with a new inline object literal for the same floor must NOT reconnect.
    h.rerender({ floor: "F1", enabled: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Changing subscription body opens a new connection.
    h.rerender({ floor: "F2", enabled: true });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    // Disabling via enabled: false closes and resets to idle.
    h.rerender({ floor: "F2", enabled: false });
    expect(h.current.status).toBe("idle");
    expect(h.current.client).toBeNull();

    // Re-enabling opens again, and start/stop/restart work.
    h.rerender({ floor: "F2", enabled: true });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    h.current.restart();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    h.current.stop();
    expect(h.current.status).toBe("closed");
    h.current.start();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5));

    off();
    h.unmount();
    expect(alarms.length).toBeGreaterThanOrEqual(1);
  });

  it("exposes errors, onGap, and onResume", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("denied", { status: 401 }))),
    );

    const h = mountHook(() => useSSE({ url: "/api/push" }), undefined);
    const offGap = h.current.onGap(() => undefined);
    const offResume = h.current.onResume(() => undefined);

    await vi.waitFor(() => expect(h.current.error?.status).toBe(401));

    offGap();
    offResume();
    h.unmount();
  });

  it("forwards hooks to the latest render closure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) =>
        Promise.resolve(hangingResponse(init)),
      ),
    );

    const closed: string[] = [];
    const h = mountHook(
      (props: { tag: string }) =>
        useSSE({
          url: "/api/push",
          hooks: { close: () => closed.push(props.tag) },
        }),
      { tag: "first" },
    );
    await vi.waitFor(() => expect(h.current.status).toBe("open"));

    h.rerender({ tag: "second" });
    h.current.stop();
    await vi.waitFor(() => expect(closed).toEqual(["second"]));
    h.unmount();
  });

  it("requires subscriptionKey for a body factory without invoking it during key derivation", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    let bodyCalls = 0;
    const h = mountHook(
      (props: { nonce: string }) =>
        useSSE({
          url: "/api/push",
          subscriptionKey: "alarm-stream",
          request: {
            body: () => {
              bodyCalls += 1;
              return { topics: ["alarm"], nonce: props.nonce };
            },
          },
        }),
      { nonce: "n1" },
    );
    await vi.waitFor(() => expect(h.current.status).toBe("open"));
    expect(bodyCalls).toBe(1);

    // Same subscription key: re-render keeps the connection and does not call body().
    h.rerender({ nonce: "n2" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bodyCalls).toBe(1);
    h.unmount();

    expect(() =>
      mountHook(
        () =>
          useSSE<{ A: string }>({
            url: "/api/push",
            request: { body: async () => ({ topics: ["alarm"] }) },
          }),
        undefined,
      ),
    ).toThrow(/subscriptionKey/);
  });
});

describe("React useSharedSSE", () => {
  it("shares one connection across components and absorbs StrictMode remount with grace", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init, ['event: POINT\ndata: {"v":42}\n\n'])),
    );
    vi.stubGlobal("fetch", fetchMock);

    const sub = { url: "/api/iot", request: { body: { floor: "F1" } }, parse: JSON.parse };

    // Simulate React 18+ StrictMode: mount -> unmount -> immediate remount.
    const first = mountHook(() => useSharedSSE({ grace: 500, subscription: sub }), undefined);
    await vi.waitFor(() => expect(first.current.status).toBe("open"));
    const firstClient = first.current.client;
    first.unmount();

    // Still alive in the grace window.
    expect(getSharedSSEClientCount()).toBe(1);

    const second = mountHook(() => useSharedSSE({ grace: 500, subscription: sub }), undefined);
    expect(second.current.client).toBe(firstClient);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second concurrent consumer shares the same connection.
    const peer = mountHook(() => useSharedSSE({ grace: 500, subscription: sub }), undefined);
    expect(peer.current.client).toBe(firstClient);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const off = peer.current.on("POINT", () => undefined);
    const offGap = peer.current.onGap(() => undefined);
    const offResume = peer.current.onResume(() => undefined);

    peer.current.stop();
    expect(peer.current.status).toBe("idle");
    peer.current.restart();
    expect(peer.current.client).toBe(firstClient);

    off();
    offGap();
    offResume();
    peer.unmount();
    second.unmount();
  });

  it("handles disabled/null subscriptions cleanly", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const h = mountHook(
      (props: { enabled: boolean }) =>
        useSharedSSE({
          enabled: props.enabled,
          subscription: { url: "/api/iot" },
        }),
      { enabled: false },
    );

    expect(h.current.status).toBe("idle");
    expect(h.current.key).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    h.rerender({ enabled: true });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(h.current.key).toBeTruthy();

    h.rerender({ enabled: false });
    expect(h.current.status).toBe("idle");
    expect(h.current.key).toBeNull();

    h.unmount();
  });
});
