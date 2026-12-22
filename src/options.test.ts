import { afterEach, describe, expect, it, vi } from "vitest";
import { SSEClient } from "./client";
import { normalizeOptions } from "./options";
import { deriveShareKey } from "./share";

const encoder = new TextEncoder();

/** Live response: stays open until the request is aborted. */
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
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("request options", () => {
  it("defaults credentials to same-origin and accepts an override", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => Promise.resolve(hangingResponse(init)));
    vi.stubGlobal("fetch", fetchMock);

    const client = new SSEClient({ url: "/s" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect((fetchMock.mock.calls[0][1] as RequestInit).credentials).toBe("same-origin");
    client.close();

    const crossOrigin = new SSEClient({ url: "/s", request: { credentials: "include" } });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect((fetchMock.mock.calls[1][1] as RequestInit).credentials).toBe("include");
    crossOrigin.close();
  });

  it("re-evaluates a body factory on every reconnect", async () => {
    let floorId = "F1";
    const bodies: unknown[] = [];
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Promise.resolve(hangingResponse(init));
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new SSEClient({ url: "/s", request: { body: () => [{ floorId }] } });
    await vi.waitFor(() => expect(bodies.length).toBe(1));
    expect(bodies[0]).toEqual([{ floorId: "F1" }]);

    floorId = "F2";
    client.restart();
    await vi.waitFor(() => expect(bodies.length).toBe(2));
    expect(bodies[1]).toEqual([{ floorId: "F2" }]);
    client.close();
  });

  it("supports an async body factory and re-evaluates it on reconnect", async () => {
    let token = "t1";
    const bodies: unknown[] = [];
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Promise.resolve(hangingResponse(init));
    });
    vi.stubGlobal("fetch", fetchMock);

    let calls = 0;
    const bodyFactory = async () => {
      calls += 1;
      return { token };
    };
    const client = new SSEClient({
      url: "/s",
      request: { body: bodyFactory },
      resume: { persist: true },
      subscriptionKey: "token-stream",
    });
    await vi.waitFor(() => expect(bodies.length).toBe(1));
    expect(bodies[0]).toEqual({ token: "t1" });
    // Key derivation never invokes the body factory, async or not.
    expect(calls).toBe(1);

    token = "t2";
    client.restart();
    await vi.waitFor(() => expect(bodies.length).toBe(2));
    expect(bodies[1]).toEqual({ token: "t2" });
    expect(calls).toBe(2);
    client.close();
  });

  it("requires an explicit key when persist: true meets a body factory", () => {
    expect(
      () =>
        new SSEClient({
          url: "/s",
          request: { body: async () => ({ token: "t" }) },
          resume: { persist: true },
        }),
    ).toThrow(/resume\.persist.*subscriptionKey/);
  });

  it("aborts and retries when connectTimeout expires before headers arrive", async () => {
    let attempt = 0;
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }
      return Promise.resolve(hangingResponse(init, ["data: ok\n\n"]));
    });
    vi.stubGlobal("fetch", fetchMock);

    const errors: Array<{ kind: string; retryable: boolean }> = [];
    const received: unknown[] = [];
    const client = new SSEClient({
      url: "/s",
      stream: { connectTimeout: 30 },
      retry: { baseDelay: 5 },
      hooks: {
        error: (err) => errors.push({ kind: err.kind, retryable: err.retryable }),
        message: (msg) => received.push(msg.data),
      },
    });

    await vi.waitFor(() => expect(received).toEqual(["ok"]));
    client.close();

    expect(errors).toEqual([{ kind: "timeout", retryable: true }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not report timeout when closed before connectTimeout fires", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const errors: string[] = [];
    const client = new SSEClient({
      url: "/s",
      stream: { connectTimeout: 200 },
      hooks: { error: (err) => errors.push(err.kind) },
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    client.close();
    await client.done;

    expect(errors).toEqual([]);
  });

  it("reads the same settings from the request group", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => Promise.resolve(hangingResponse(init)));
    vi.stubGlobal("fetch", fetchMock);

    const client = new SSEClient({
      url: "/s",
      request: {
        body: { topics: ["alarm"] },
        credentials: "include",
        headers: { "x-demo": "1" },
      },
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.credentials).toBe("include");
    expect(init.body).toBe(JSON.stringify({ topics: ["alarm"] }));
    expect(new Headers(init.headers as HeadersInit).get("x-demo")).toBe("1");
    client.close();
  });
});

describe("option groups", () => {
  it("flattens every group into the single spelling the internals use", () => {
    const body = () => [{ floorId: "F1" }];
    const status = () => undefined;

    const flat = normalizeOptions({
      url: "/s",
      request: { method: "GET", body, credentials: "include", headers: { a: "b" } },
      parse: JSON.parse,
      resume: { from: "7", persist: "alarm", storage: null },
      retry: { max: 3, baseDelay: 250, maxDelay: 1_000, stableAfter: 5_000 },
      stream: {
        connectTimeout: 5_000,
        idleTimeout: 12_000,
        rotate: { interval: 60_000, mode: "overlap", timeout: 2_000 },
        pauseWhenHidden: true,
        endSignal: "[DONE]",
        events: ["ALARM"],
        reconnectOnEnd: false,
        strictContentType: false,
      },
      limits: { maxBufferSize: 2_048, overflowPolicy: "drop", yieldEvery: 20 },
      hooks: { status, gap: () => undefined },
      autoStart: false,
    });

    expect(flat).toMatchObject({
      url: "/s",
      method: "GET",
      credentials: "include",
      resumeFrom: "7",
      persistKey: "alarm",
      persistStorage: null,
      maxRetry: 3,
      retryBaseDelay: 250,
      retryMaxDelay: 1_000,
      stableAfter: 5_000,
      connectTimeout: 5_000,
      idleTimeout: 12_000,
      rotateInterval: 60_000,
      rotateMode: "overlap",
      rotateTimeout: 2_000,
      pauseWhenHidden: true,
      endSignal: "[DONE]",
      events: ["ALARM"],
      reconnectOnEnd: false,
      strictContentType: false,
      maxBufferSize: 2_048,
      overflowPolicy: "drop",
      yieldEvery: 20,
      autoStart: false,
    });
    expect(flat.body).toBe(body);
    expect(flat.parse).toBe(JSON.parse);
    expect(flat.onStatus).toBe(status);
    expect(flat.retry).toBeUndefined();
  });

  it("accepts a rotation interval as a number", () => {
    expect(normalizeOptions({ url: "/s", stream: { rotate: 30_000 } }).rotateInterval).toBe(30_000);
  });

  it("keeps a policy function in retry", () => {
    const policy = () => 100;
    const flat = normalizeOptions({ url: "/s", retry: policy });
    expect(flat.retry).toBe(policy);
    expect(flat.maxRetry).toBeUndefined();
  });
});

describe("plugins", () => {
  it("runs plugins, keeps them isolated and tears them down on close", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => Promise.resolve(hangingResponse(init)));
    vi.stubGlobal("fetch", fetchMock);

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const teardown = vi.fn();
    const seen: string[] = [];
    const client = new SSEClient({ url: "/s" });

    client.use(instance => {
      seen.push(instance.status);
      instance.onStatus(status => seen.push(status));
      return teardown;
    });
    // A broken plugin must not prevent the connection.
    client.use(() => {
      throw new Error("broken plugin");
    });

    await vi.waitFor(() => expect(client.status).toBe("open"));
    client.close();

    expect(seen[0]).toBe("connecting");
    expect(seen).toContain("open");
    expect(teardown).toHaveBeenCalledTimes(1);
    consoleError.mockRestore();
  });

  it("routes plugin failures through onHandlerError instead of the console", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => Promise.resolve(hangingResponse(init)));
    vi.stubGlobal("fetch", fetchMock);

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const onHandlerError = vi.fn();
    const client = new SSEClient({ url: "/s", hooks: { handlerError: onHandlerError } });

    client.use(() => {
      throw new Error("setup boom");
    });
    client.use(() => () => {
      throw new Error("teardown boom");
    });

    await vi.waitFor(() => expect(client.status).toBe("open"));
    client.close();

    expect(onHandlerError).toHaveBeenCalledTimes(2);
    expect(onHandlerError.mock.calls.map(([error]) => (error as Error).message)).toEqual([
      "setup boom",
      "teardown boom",
    ]);
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe("share keys", () => {
  it("ignores what does not reach the server and treats dedupe aliases as equal", () => {
    const base = deriveShareKey({ url: "/s", request: { body: { a: 1 } } });

    // Nothing on the wire changes, so the decoder must not split the connection.
    const withParse = deriveShareKey({ url: "/s", request: { body: { a: 1 } }, parse: JSON.parse });
    expect(withParse).toBe(base);

    // Bounded dedupe: `true` and `{ maxSize: 10_000 }` resolve to the same cap.
    const dedupeBool = deriveShareKey({ url: "/s", resume: { dedupe: true } });
    const dedupeDefaultObj = deriveShareKey({ url: "/s", resume: { dedupe: { maxSize: 10_000 } } });
    const dedupeSmall = deriveShareKey({ url: "/s", resume: { dedupe: { maxSize: 100 } } });
    expect(dedupeDefaultObj).toBe(dedupeBool);
    expect(dedupeSmall).not.toBe(dedupeBool);
  });

  it("never invokes body factories and requires subscriptionKey instead", () => {
    let calls = 0;
    const body = () => {
      calls += 1;
      return { a: 1 };
    };

    expect(() => deriveShareKey({ url: "/s", request: { body } })).toThrow(/subscriptionKey/);
    expect(calls).toBe(0);

    const first = deriveShareKey({
      url: "/s",
      request: { body },
      subscriptionKey: "floor:F1",
    });
    const second = deriveShareKey({
      url: "/s",
      request: { body: async () => ({ signed: "nonce-1" }) },
      subscriptionKey: "floor:F1",
    });
    const other = deriveShareKey({
      url: "/s",
      request: { body },
      subscriptionKey: "floor:F2",
    });
    expect(calls).toBe(0);
    expect(first).toBe(second);
    expect(other).not.toBe(first);

    const base = deriveShareKey({ url: "/s", request: { body: { a: 1 } } });
    const keyed = deriveShareKey({
      url: "/s",
      request: { body: { a: 1 } },
      subscriptionKey: "extra",
    });
    expect(keyed).not.toBe(base);
  });
});
