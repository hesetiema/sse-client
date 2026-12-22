// @vitest-environment jsdom
import { act, createElement, StrictMode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSharedSSE, useSSE, type UseSharedSSEReturn, type UseSSEReturn } from "./react";
import { closeAllSharedSSEClients, getSharedSSEClientCount } from "./share";
import type { SSEEventMap } from "./types";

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

function eventChunk(id: number, level: string): string {
  return `id: ${id}\nevent: ALARM\ndata: {"level":"${level}"}\n\n`;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  closeAllSharedSSEClients();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

async function unmount(): Promise<void> {
  await act(async () => {
    root.unmount();
  });
  container.remove();
}

describe("React DOM integration", () => {
  it("useSSE re-renders, subscription switch, enabled gate, and unmount cleanup with real React", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      const floor = JSON.parse(String(init.body ?? "{}")).floor as string | undefined;
      return Promise.resolve(
        hangingResponse(init, [eventChunk(1, floor ?? "none")]),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    let latest!: UseSSEReturn<{ ALARM: { level: string } }>;
    const received: string[] = [];

    function App({ floor, enabled = true }: { floor: string; enabled?: boolean }) {
      const view = useSSE<{ ALARM: { level: string } }>({
        url: "/api/push",
        enabled,
        subscriptionKey: `floor:${floor}`,
        request: { body: () => ({ floor }) },
        parse: JSON.parse,
      });
      latest = view;
      const { on, status } = view;
      useEffect(() => on("ALARM", (alarm) => received.push((alarm as { level: string }).level)), [on]);
      return createElement("div", { "data-status": status }, status);
    }

    const render = async (props: { floor: string; enabled?: boolean }) => {
      await act(async () => {
        root.render(createElement(App, props));
      });
      await act(async () => {
        await vi.waitFor(() => expect(latest?.status).toBe(props.enabled === false ? "idle" : "open"));
      });
    };

    await render({ floor: "F1" });
    await vi.waitFor(() => expect(received).toEqual(["F1"]));
    expect(container.textContent).toBe("open");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstClient = latest.client;

    // Same subscription: inline options and a new body closure must not reconnect.
    await render({ floor: "F1" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(latest.client).toBe(firstClient);

    // Different subscriptionKey: old client closes, a new one opens.
    await render({ floor: "F2" });
    await vi.waitFor(() => expect(received).toEqual(["F1", "F2"]));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(latest.client).not.toBe(firstClient);
    expect(firstClient?.closed).toBe(true);

    // Gate off: no client while disabled.
    await render({ floor: "F2", enabled: false });
    expect(latest.client).toBeNull();

    // Gate back on reconnects.
    await render({ floor: "F2" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const active = latest.client;
    expect(active?.closed).toBe(false);

    await unmount();
    await vi.waitFor(() => expect(active?.closed).toBe(true));
  });

  it("useSharedSSE shares one connection across components and survives StrictMode double-mount with grace", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init, [eventChunk(1, "high")])),
    );
    vi.stubGlobal("fetch", fetchMock);

    const seen: string[] = [];
    let latest!: UseSharedSSEReturn<{ ALARM: { level: string } }>;

    function Panel({ floor }: { floor: string }) {
      const view = useSharedSSE<{ ALARM: { level: string } }>({
        grace: 1_000,
        subscription: {
          url: "/api/iot",
          subscriptionKey: `floor:${floor}`,
          request: { body: () => ({ floor }) },
          parse: JSON.parse,
        },
      });
      latest = view;
      const { on, status } = view;
      useEffect(() => on("ALARM", (alarm) => seen.push((alarm as { level: string }).level)), [on]);
      return createElement("span", null, status);
    }

    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(Panel, { floor: "F1" })));
    });
    await act(async () => {
      await vi.waitFor(() => expect(latest?.status).toBe("open"));
    });
    await vi.waitFor(() => expect(seen).toEqual(["high"]));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getSharedSSEClientCount()).toBe(1);
    const shared = latest.client;

    // A second component with the same subscription reuses the connection.
    await act(async () => {
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(Panel, { floor: "F1" }),
          createElement(Panel, { floor: "F1" }),
        ),
      );
    });
    expect(latest.client).toBe(shared);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await unmount();
    // Two StrictMode consumers gone: refcount reaches zero and grace keeps the
    // connection alive briefly instead of closing immediately.
    expect(getSharedSSEClientCount()).toBe(1);
  });

  it("passes the latest hooks closure without reconnecting on inline hooks", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const closed: string[] = [];
    let latest!: UseSSEReturn<SSEEventMap>;

    function App({ tag }: { tag: string }) {
      const view = useSSE({
        url: "/api/push",
        hooks: { close: () => closed.push(tag) },
      });
      latest = view;
      return null;
    }

    await act(async () => {
      root.render(createElement(App, { tag: "first" }));
    });
    await act(async () => {
      await vi.waitFor(() => expect(latest?.status).toBe("open"));
    });

    await act(async () => {
      root.render(createElement(App, { tag: "second" }));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      latest.stop();
    });
    await vi.waitFor(() => expect(closed).toEqual(["second"]));
    await unmount();
  });
});
