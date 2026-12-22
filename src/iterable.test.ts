import { afterEach, describe, expect, it, vi } from "vitest";
import { SSEClient } from "./client";
import { SSEError } from "./errors";

const encoder = new TextEncoder();

function sseResponse(body: string): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(body));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function controlledResponse() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
    },
  });
  const response = new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
  return {
    response,
    push: (chunk: string) => ctrl.enqueue(encoder.encode(chunk)),
    close: () => ctrl.close(),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AsyncIterable (client.messages / Symbol.asyncIterator)", () => {
  it("streams messages via for-await and ends cleanly on endSignal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(sseResponse("id: 1\ndata: a\n\nid: 2\ndata: b\n\ndata: [DONE]\n\n")),
      ),
    );

    const client = new SSEClient({
      url: "/s",
      stream: { endSignal: "[DONE]", reconnectOnEnd: false },
      autoStart: false,
    });
    const iter = client[Symbol.asyncIterator]();
    client.start();

    const received: string[] = [];
    for await (const msg of iter) {
      received.push(`${msg.id}:${msg.data}`);
    }

    expect(received).toEqual(["1:a", "2:b"]);
    expect(client.closed).toBe(true);
  });

  it("drains queued messages and rejects with SSEError on terminal failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("unauthorized", { status: 401 }))),
    );

    const client = new SSEClient({ url: "/s", autoStart: false });
    const iter = client.messages();
    client.start();

    await expect(iter.next()).rejects.toBeInstanceOf(SSEError);
    // Subsequent next() after rejecting completes cleanly.
    await expect(iter.next()).resolves.toEqual({ value: undefined, done: true });
  });

  it("drops oldest buffered messages when maxQueueSize is exceeded", async () => {
    const { response, push, close } = controlledResponse();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(response)));

    const client = new SSEClient({
      url: "/s",
      stream: { reconnectOnEnd: false },
      autoStart: false,
    });
    const iter = client.messages({ maxQueueSize: 2 });
    client.start();

    await vi.waitFor(() => expect(client.status).toBe("open"));
    push("id: 1\ndata: a\n\nid: 2\ndata: b\n\nid: 3\ndata: c\n\nid: 4\ndata: d\n\n");
    close();
    await client.done;

    const received: unknown[] = [];
    for await (const msg of iter) {
      received.push(msg.data);
    }
    expect(received).toEqual(["c", "d"]);
  });

  it("cleans up on early break and respects closeOnReturn", async () => {
    const { response, push } = controlledResponse();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(response)));

    const client = new SSEClient({ url: "/s", autoStart: false });
    const iter1 = client.messages();
    const iter2 = client.messages({ closeOnReturn: true });
    client.start();

    await vi.waitFor(() => expect(client.status).toBe("open"));
    push("data: first\n\ndata: second\n\n");

    for await (const msg of iter1) {
      expect(msg.data).toBe("first");
      break;
    }
    // Default closeOnReturn is false: client stays open.
    expect(client.closed).toBe(false);

    for await (const msg of iter2) {
      expect(msg.data).toBe("first");
      break;
    }
    expect(client.closed).toBe(true);
  });

  it("stops iterating when AbortSignal aborts or throw() is called", async () => {
    const { response } = controlledResponse();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(response)));

    const client = new SSEClient({ url: "/s", autoStart: false });
    const ac = new AbortController();
    const iter = client.messages({ signal: ac.signal });
    client.start();

    await vi.waitFor(() => expect(client.status).toBe("open"));
    const pending = iter.next();
    ac.abort();
    await expect(pending).resolves.toEqual({ value: undefined, done: true });
    expect(client.closed).toBe(false);

    // Pre-aborted signal with closeOnReturn closes the client immediately.
    const preAborted = new AbortController();
    preAborted.abort();
    const iterClosed = client.messages({ signal: preAborted.signal, closeOnReturn: true });
    await expect(iterClosed.next()).resolves.toEqual({ value: undefined, done: true });
    expect(client.closed).toBe(true);

    // throw() propagates the error and cleans up.
    const iterThrow = client.messages();
    await expect(iterThrow.throw!(new Error("boom"))).rejects.toThrow("boom");
  });

  it("preserves the head of the stream under overflowPolicy: 'drop-newest'", async () => {
    const { response, push, close } = controlledResponse();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(response)));

    const client = new SSEClient({
      url: "/s",
      stream: { reconnectOnEnd: false },
      autoStart: false,
    });
    const iter = client.messages({ maxQueueSize: 2, overflowPolicy: "drop-newest" });
    client.start();

    await vi.waitFor(() => expect(client.status).toBe("open"));
    push("id: 1\ndata: a\n\nid: 2\ndata: b\n\nid: 3\ndata: c\n\nid: 4\ndata: d\n\n");
    close();
    await client.done;

    const received: unknown[] = [];
    for await (const msg of iter) {
      received.push(msg.data);
    }
    expect(received).toEqual(["a", "b"]);
  });

  it("propagates backpressure to ReadableStream pull() under overflowPolicy: 'pause'", async () => {
    const chunks = ["id: 1\ndata: m1\n\n", "id: 2\ndata: m2\n\n", "id: 3\ndata: m3\n\n"];
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const next = chunks[pulls];
          pulls += 1;
          if (next !== undefined) {
            controller.enqueue(encoder.encode(next));
          } else {
            controller.close();
          }
        },
      },
      // highWaterMark: 0 ensures pull() is called strictly on demand when reader.read() runs.
      { highWaterMark: 0 },
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        ),
      ),
    );

    const client = new SSEClient({
      url: "/s",
      stream: { reconnectOnEnd: false },
      autoStart: false,
    });
    const iter = client.messages({ maxQueueSize: 1, overflowPolicy: "pause" });
    client.start();

    // First chunk fills maxQueueSize=1, so pump() pauses before pulling chunk 2.
    await vi.waitFor(() => expect(pulls).toBe(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(pulls).toBe(1);

    // Consuming m1 releases backpressure and lets pump() pull chunk 2.
    const r1 = await iter.next();
    expect(r1.done).toBe(false);
    expect(r1.value?.data).toBe("m1");

    await vi.waitFor(() => expect(pulls).toBe(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(pulls).toBe(2);

    // Drain remaining messages: nothing is dropped.
    const r2 = await iter.next();
    const r3 = await iter.next();
    const r4 = await iter.next();
    expect(r2.value?.data).toBe("m2");
    expect(r3.value?.data).toBe("m3");
    expect(r4.done).toBe(true);
    await client.done;
  });

  it("unblocks a paused ReadableStream cleanly when client.close() is called", async () => {
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(encoder.encode("data: tick\n\n"));
        },
      },
      { highWaterMark: 0 },
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          }),
        ),
      ),
    );

    const client = new SSEClient({ url: "/s", autoStart: false });
    const iter = client.messages({ maxQueueSize: 1, overflowPolicy: "pause" });
    client.start();

    await vi.waitFor(() => expect(client.status).toBe("open"));
    await new Promise((r) => setTimeout(r, 20));

    client.close();
    await client.done;
    expect(client.closed).toBe(true);
    // Already-buffered item drains, then finishes cleanly.
    const first = await iter.next();
    expect(first.value?.data).toBe("tick");
    await expect(iter.next()).resolves.toEqual({ value: undefined, done: true });
  });
});
