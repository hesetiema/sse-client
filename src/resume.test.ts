import { afterEach, describe, expect, it, vi } from "vitest";
import { SSEClient } from "./client";
import { deriveResumeKey, type ResumeStorage } from "./resume";

const encoder = new TextEncoder();

/** A stream that emits the given chunks and then blocks until the request is aborted. */
function openResponse(init: RequestInit, chunks: string[] = []): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      init.signal?.addEventListener("abort", () => {
        try {
          controller.error(new DOMException("aborted", "AbortError"));
        } catch {
          // the stream may already be closed
        }
      });
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function memoryStorage(): ResumeStorage & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resume point", () => {
  it("seeds the first request from resumeFrom", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(openResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new SSEClient({ url: "/s", resume: { from: "42" } });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const headers = fetchMock.mock.calls[0]![1].headers as Headers;
    expect(headers.get("Last-Event-ID")).toBe("42");
    client.close();
  });

  it("picks the stored point up on the next page load", async () => {
    const storage = memoryStorage();
    storage.setItem("alarm", "100");
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(openResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new SSEClient({
      url: "/s",
      resume: { persist: "alarm", storage },
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const headers = fetchMock.mock.calls[0]![1].headers as Headers;
    expect(headers.get("Last-Event-ID")).toBe("100");
    client.close();
  });

  it("an explicit resumeFrom wins over the stored point", async () => {
    const storage = memoryStorage();
    storage.setItem("alarm", "stale");
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(openResponse(init)),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new SSEClient({
      url: "/s",
      resume: { from: "fresh", persist: "alarm", storage },
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const headers = fetchMock.mock.calls[0]![1].headers as Headers;
    expect(headers.get("Last-Event-ID")).toBe("fresh");
    client.close();
  });

  it("coalesces writes and flushes the last id on close", async () => {
    const storage = memoryStorage();
    const setItem = vi.spyOn(storage, "setItem");
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) =>
        Promise.resolve(
          openResponse(init, [
            "id: 1\ndata: a\n\n",
            "id: 2\ndata: b\n\n",
            "id: 3\ndata: c\n\n",
          ]),
        ),
      ),
    );

    const client = new SSEClient({ url: "/s", resume: { persist: "alarm", storage } });
    await vi.waitFor(() => expect(client.lastEventId).toBe("3"));

    // Three events, one write at most: persistence must not be per message.
    expect(setItem.mock.calls.length).toBeLessThanOrEqual(1);
    expect(storage.entries.get("alarm")).toBeUndefined();

    client.close();
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(storage.entries.get("alarm")).toBe("3");
  });

  it("derives a stable key when persistKey is true", async () => {
    const storage = memoryStorage();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) =>
        Promise.resolve(openResponse(init, ["id: 5\ndata: a\n\n"])),
      ),
    );
    const make = (autoStart: boolean) =>
      new SSEClient({
        url: "/s",
        request: { body: { topics: ["a"] } },
        resume: { persist: true, storage },
        autoStart,
      });

    const first = make(true);
    await vi.waitFor(() => expect(first.lastEventId).toBe("5"));
    first.close();
    // Both instances must agree on the key, which is what makes the second page
    // load resume where the first stopped.
    const second = make(false);
    expect(second.lastEventId).toBe("5");
    expect([...storage.entries.keys()][0]).toContain("sse-client:resume:");

    first.close();
    second.close();
  });

  it("works without a storage (SSR, sandboxed iframe)", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) =>
      Promise.resolve(openResponse(init, ["id: 9\ndata: x\n\n"])),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new SSEClient({ url: "/s", resume: { persist: "alarm", storage: null } });
    await vi.waitFor(() => expect(client.lastEventId).toBe("9"));
    client.close();
    expect(client.closed).toBe(true);
  });

  it("deriveResumeKey sorts keys and never invokes body factories", () => {
    const a = deriveResumeKey({ url: "/s", body: { b: 2, a: 1 } });
    const b = deriveResumeKey({ url: "/s", body: { a: 1, b: 2 } });
    expect(a).toBe(b);

    let calls = 0;
    const body = () => {
      calls += 1;
      return { a: 1 };
    };
    expect(() => deriveResumeKey({ url: "/s", body })).toThrow(/subscriptionKey/);
    expect(calls).toBe(0);

    const keyed = deriveResumeKey({ url: "/s", body, subscriptionKey: "token" });
    const keyedAgain = deriveResumeKey({ url: "/s", body, subscriptionKey: "token" });
    const other = deriveResumeKey({ url: "/s", body, subscriptionKey: "other" });
    expect(calls).toBe(0);
    expect(keyed).toBe(keyedAgain);
    expect(other).not.toBe(keyed);
  });
});
