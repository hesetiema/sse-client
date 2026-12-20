import { nextTick, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SSEClientOptions } from "./client";
import { createRingBuffer } from "./ring";
import { closeAllSharedSSEClients, getSharedSSEClientCount } from "./share";
import { useSharedSSE, useSSE } from "./vue";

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
          // ignore: the stream may already be closed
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

describe("useSSE", () => {
  it("dispatches messages into refs and dispose() tears everything down", async () => {
    let push: ((chunk: string) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            push = (chunk: string) => {
              try {
                controller.enqueue(encoder.encode(chunk));
              } catch {
                // stream already aborted after dispose
              }
            };
            push('event: A\ndata: {"v":1}\n\n');
            init.signal?.addEventListener("abort", () => {
              try {
                controller.error(new DOMException("aborted", "AbortError"));
              } catch {
                // already closed
              }
            });
          },
        });
        return Promise.resolve(
          new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
        );
      }),
    );

    const received: number[] = [];
    const view = useSSE<{ A: { v: number } }>({
      url: "/s",
      parse: (raw) => JSON.parse(raw),
    });
    view.on("A", (payload) => received.push(payload.v));

    await vi.waitFor(() => expect(view.lastEvent.value?.data).toEqual({ v: 1 }));
    expect(view.status.value).toBe("open");
    expect(view.error.value).toBeNull();
    expect(received).toEqual([1]);

    view.dispose();
    expect(view.client.closed).toBe(true);

    // Anything pushed after dispose() must not reach the handler.
    push?.('event: A\ndata: {"v":2}\n\n');
    await Promise.resolve();
    expect(received).toEqual([1]);
  });

  it("stops without losing the composable, and dispose() is idempotent", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const view = useSSE({ url: "/s" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    view.stop();
    expect(view.client.closed).toBe(true);

    // `start()` queues itself while the aborted loop is still unwinding.
    view.start();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    view.dispose();
    view.dispose();
    expect(view.client.closed).toBe(true);
  });

  it("leaves the view window to the caller", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) =>
        Promise.resolve(hangingResponse(init, ["data: 1\n\ndata: 2\n\ndata: 3\n\n"])),
      ),
    );

    // The documented composition: the hook delivers, the caller decides how much to keep.
    const ring = createRingBuffer<string>({ capacity: 2 });
    const view = useSSE({
      url: "/s",
      hooks: { message: (message) => ring.push(message.data as string) },
    });

    await vi.waitFor(() => expect(ring.length).toBe(2));
    expect(ring.toArray()).toEqual(["2", "3"]);
    expect(ring.evicted).toBe(1);
    expect(view.lastEvent.value?.data).toBe("3");

    view.dispose();
  });

  it("shared: one connection serves two components, and one disposing keeps it", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init, ['event: A\ndata: {"v":1}\n\n'])),
    );
    vi.stubGlobal("fetch", fetchMock);

    const viewA = useSharedSSE<{ A: { v: number } }>({
      subscription: () => ({ url: "/s", parse: (raw) => JSON.parse(raw) }),
    });
    const viewB = useSharedSSE<{ A: { v: number } }>({
      subscription: () => ({ url: "/s", parse: (raw) => JSON.parse(raw) }),
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(getSharedSSEClientCount()).toBe(1);

    await vi.waitFor(() => expect(viewA.lastEvent.value?.data).toEqual({ v: 1 }));
    expect(viewB.lastEvent.value?.data).toEqual({ v: 1 });
    expect(viewB.status.value).toBe("open");

    const shared = viewA.client!;
    viewA.dispose();
    expect(shared.closed).toBe(false);
    expect(getSharedSSEClientCount()).toBe(1);

    viewB.dispose();
    expect(shared.closed).toBe(true);
    expect(getSharedSSEClientCount()).toBe(0);
  });

  it("shared: different subscriptions keep their own connection", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const viewA = useSharedSSE({
      subscription: () => ({ url: "/s", request: { body: [{ floorId: "F1" }] } }),
    });
    const viewB = useSharedSSE({
      subscription: () => ({ url: "/s", request: { body: [{ floorId: "F2" }] } }),
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const clientA = viewA.client!;
    const clientB = viewB.client!;
    expect(clientA).not.toBe(clientB);

    viewA.dispose();
    expect(clientA.closed).toBe(true);
    expect(clientB.closed).toBe(false);
    viewB.dispose();
  });

  it("exposes errors on the ref, forwards them to hooks.error and clears them on start()", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("nope", { status: 401 }))),
    );

    const errors: [string, number][] = [];
    const view = useSSE({
      url: "/s",
      hooks: { error: (err, attempt) => errors.push([err.kind, attempt]) },
    });

    await vi.waitFor(() => expect(view.error.value).not.toBeNull());
    expect(view.error.value?.kind).toBe("http");
    expect(view.error.value?.status).toBe(401);
    expect(errors).toEqual([["http", 1]]);

    view.start();
    expect(view.error.value).toBeNull();

    view.dispose();
  });

  it("defers the first request when immediate is false", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const view = useSSE({ url: "/s", immediate: false });
    await nextTick();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(view.status.value).toBe("idle");

    view.start();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    view.dispose();
  });
});

describe("useSharedSSE", () => {
  it("follows a reactive subscription", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const floor = ref("F1");
    const view = useSharedSSE({
      subscription: () => ({ url: "/s", request: { body: [{ floorId: floor.value }] } }),
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(view.key.value).not.toBeNull();

    floor.value = "F2";
    await nextTick();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    expect((fetchMock.mock.calls[1]![1] as RequestInit).body).toBe(
      JSON.stringify([{ floorId: "F2" }]),
    );

    view.dispose();
    expect(getSharedSSEClientCount()).toBe(0);
  });

  it("ignores changes that do not alter the derived key", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const parser = ref<(raw: string) => unknown>((raw) => JSON.parse(raw));
    const view = useSharedSSE({ subscription: () => ({ url: "/s", parse: parser.value }) });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // `parse` is not part of the key: the same connection keeps serving.
    parser.value = (raw) => raw;
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    view.dispose();
  });

  it("stops consuming when the subscription returns null", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const subscription = ref<SSEClientOptions | null>({ url: "/s" });
    const view = useSharedSSE({ subscription: () => subscription.value });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    subscription.value = null;
    await nextTick();

    expect(view.key.value).toBeNull();
    expect(view.status.value).toBe("idle");
    expect(getSharedSSEClientCount()).toBe(0);

    view.dispose();
  });

  it("can be pointed at a subscription manually", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const view = useSharedSSE();
    expect(view.client).toBeNull();
    expect(view.key.value).toBeNull();

    view.on("IOT", () => {});
    const key = view.configure({ url: "/s", request: { body: [{ floorId: "F1" }] } });

    expect(key).not.toBeNull();
    expect(view.key.value).toBe(key);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    view.dispose();
    expect(getSharedSSEClientCount()).toBe(0);
  });

  it("supports stop, start, restart, onGap, onResume and post-dispose guards", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("id: 1\ndata: a\n\n", {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      )
      .mockImplementation((_url: string, init: RequestInit) =>
        Promise.resolve(hangingResponse(init, ["id: 2\ndata: b\n\n"])),
      );
    vi.stubGlobal("fetch", fetchMock);

    const gaps: string[] = [];
    const resumes: (number | undefined)[] = [];
    const view = useSharedSSE({
      subscription: () => ({ url: "/s", retry: () => 0 }),
    });
    const offGap = view.onGap((info) => gaps.push(info.reason));
    const offResume = view.onResume((info) => resumes.push(info.skipped));

    await vi.waitFor(() => expect(resumes).toEqual([1]));
    expect(gaps).toEqual(["reconnect"]);

    offGap();
    offResume();

    view.stop();
    expect(view.key.value).toBeNull();
    expect(view.status.value).toBe("idle");

    // `restart()` when unconfigured delegates to `start()`.
    view.restart();
    await vi.waitFor(() => expect(view.key.value).not.toBeNull());

    // `restart()` when configured restarts the live client.
    const callsBefore = fetchMock.mock.calls.length;
    view.restart();
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore));

    // After dispose, operations are safe no-ops and idempotent.
    view.dispose();
    view.dispose();
    expect(view.status.value).toBe("closed");
    expect(view.configure({ url: "/s" })).toBeNull();
    view.start();
    view.on("X", () => {})();
  });

  it("exposes connection errors from the shared client on the error ref", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("nope", { status: 401 }))),
    );

    const view = useSharedSSE({
      subscription: () => ({ url: "/s" }),
    });

    await vi.waitFor(() => expect(view.error.value).not.toBeNull());
    expect(view.error.value?.status).toBe(401);

    view.dispose();
  });

  it("start() respects a closed gate and does not configure the handle", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(hangingResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const ready = ref(false);
    const view = useSharedSSE({
      when: () => ready.value,
      subscription: () => ({ url: "/s" }),
    });

    view.start();
    await nextTick();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(view.key.value).toBeNull();
    expect(view.client).toBeNull();

    view.dispose();
  });

  it("useSSE supports onGap, onResume, restart, and user hook chaining", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("id: 10\ndata: first\n\n", {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      )
      .mockImplementation((_url: string, init: RequestInit) =>
        Promise.resolve(hangingResponse(init, ["id: 11\ndata: second\n\n"])),
      );
    vi.stubGlobal("fetch", fetchMock);

    const statuses: string[] = [];
    const errors: string[] = [];
    const messages: string[] = [];
    const gaps: string[] = [];
    const resumes: (number | undefined)[] = [];

    const view = useSSE({
      url: "/s",
      retry: () => 0,
      hooks: {
        status: (s) => statuses.push(s),
        error: (e) => errors.push(e.kind),
        message: (m) => messages.push(m.raw),
      },
    });
    view.onGap((info) => gaps.push(info.reason));
    view.onResume((info) => resumes.push(info.skipped));

    await vi.waitFor(() => expect(resumes).toEqual([1]));
    expect(gaps).toEqual(["reconnect"]);
    expect(messages).toEqual(["first", "second"]);
    expect(statuses).toContain("open");
    expect(errors).toEqual([]);

    const callsBefore = fetchMock.mock.calls.length;
    view.restart();
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(callsBefore));

    view.dispose();
    view.on("X", () => {})();
  });
});

