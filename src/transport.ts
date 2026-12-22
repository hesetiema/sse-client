import { SSEError, isRetryableStatus } from "./errors.js";
import type { ResolvedSSEClientOptions } from "./options.js";

const EVENT_STREAM_CONTENT_TYPE = "text/event-stream";

/**
 * HTTP side of the client: build a request, validate the response, read the body.
 * It knows nothing about retries, ids or events; it either returns a streamable
 * `Response` or throws an `SSEError` that says whether trying again can help.
 */
export class Transport {
  constructor(private readonly options: ResolvedSSEClientOptions) {}

  /**
   * Open one connection and validate it (throws on failure).
   *
   * @param resumeId read after the headers resolved, so a resume point set while a
   *   token refresh was pending is the one that is sent.
   */
  async open(signal: AbortSignal, resumeId: () => string): Promise<Response> {
    const { method = "POST", fetch: fetchImpl, connectTimeout = 0 } = this.options;
    const timeoutMs = connectTimeout > 0 ? connectTimeout : 0;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let effectiveSignal = signal;
    let cleanupAbort: (() => void) | null = null;

    if (timeoutMs > 0) {
      const controller = new AbortController();
      effectiveSignal = controller.signal;
      if (signal.aborted) {
        controller.abort();
      } else {
        const onOuterAbort = () => controller.abort();
        signal.addEventListener("abort", onOuterAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener("abort", onOuterAbort);
      }
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }

    try {
      // Recomputed per attempt (sync or async): a body factory is how filters,
      // signed payloads or instance ids change without rebuilding the client.
      const body = await resolveBodyOption(this.options.body);
      const init: RequestInit = {
        method,
        headers: await this.headers(resumeId),
        body: method === "GET" || body === undefined ? undefined : serializeBody(body),
        signal: effectiveSignal,
        cache: "no-store",
        credentials: this.options.credentials ?? "same-origin",
      };

      const response = fetchImpl
        ? await fetchImpl(this.options.url, init)
        : await fetch(this.options.url, init);

      if (!response.ok) {
        throw new SSEError(`SSE request failed: HTTP ${response.status}`, {
          kind: "http",
          status: response.status,
          retryable: isRetryableStatus(response.status),
          // A 429/503 usually knows better than the backoff curve when to come back.
          retryAfter: parseRetryAfter(response.headers.get("retry-after")),
        });
      }
      if (this.options.strictContentType !== false) {
        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        if (!contentType.startsWith(EVENT_STREAM_CONTENT_TYPE)) {
          // Two usual causes: a gateway/auth page returned HTML, or the backend
          // did not declare produces.
          throw new SSEError(
            `SSE response content-type is not ${EVENT_STREAM_CONTENT_TYPE} (got "${contentType || "(empty)"}")`,
            { kind: "protocol", status: response.status, retryable: false },
          );
        }
      }
      streamBody(response);
      return response;
    } catch (error) {
      if (timedOut && !signal.aborted) {
        throw new SSEError(`SSE connect timeout after ${timeoutMs}ms`, {
          kind: "timeout",
          retryable: true,
          cause: error,
        });
      }
      throw error;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      cleanupAbort?.();
    }
  }

  private async headers(resumeId: () => string): Promise<Headers> {
    const { headers, method = "POST" } = this.options;
    const extra = typeof headers === "function" ? await headers() : headers;
    const resolved = new Headers(extra);
    if (!resolved.has("Accept")) {
      resolved.set("Accept", EVENT_STREAM_CONTENT_TYPE);
    }
    if (method !== "GET" && !resolved.has("Content-Type")) {
      resolved.set("Content-Type", "application/json");
    }
    const id = resumeId();
    if (id) {
      resolved.set("Last-Event-ID", id);
    }
    return resolved;
  }
}

function streamBody(response: Response): ReadableStream<Uint8Array> {
  if (!response.body) {
    throw new SSEError("Streaming is not supported in this environment (response.body is null)", {
      kind: "protocol",
      status: response.status,
      retryable: false,
    });
  }
  return response.body;
}

/**
 * Read a response body as text until it ends. `chunk` may return a promise (the
 * client uses that to yield to the event loop); it is only awaited when it does.
 */
export async function pump(
  response: Response,
  sink: { chunk(text: string): void | Promise<void>; end(text: string): void },
): Promise<void> {
  const reader = streamBody(response).getReader();
  // Streaming decode so multi-byte characters split across chunks survive.
  const decoder = new TextDecoder("utf-8");
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const pending = sink.chunk(decoder.decode(value, { stream: true }));
      if (pending) {
        await pending;
      }
    }
    sink.end(decoder.decode());
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // releaseLock can throw after an abort; that is fine.
    }
  }
}

/** Release a candidate stream the client decided not to adopt. */
export async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The body may already be locked, aborted or fully read; nothing to release then.
  }
}

/** Resolve a body factory (sync or async); static values pass through untouched. */
export function resolveBodyOption(body: unknown): unknown {
  return typeof body === "function" ? (body as () => unknown)() : body;
}

/**
 * Resolve a body option synchronously for key derivation (`deriveResumeKey`, `deriveShareKey`).
 * If a factory returns a Promise, attach a no-op rejection handler and fall back to `undefined`
 * so async body factories never cause unhandled rejections during synchronous key calculation.
 */
export function resolveBodyOptionSync(body: unknown): unknown {
  if (typeof body === "function" && body.constructor?.name === "AsyncFunction") {
    return undefined;
  }
  const value = resolveBodyOption(body);
  if (value && (typeof value === "object" || typeof value === "function") && "then" in value) {
    const thenable = value as PromiseLike<unknown>;
    if (typeof thenable.then === "function") {
      void Promise.resolve(thenable).catch(() => undefined);
      return undefined;
    }
  }
  return value;
}

/** Strings / Blob / FormData pass through, everything else becomes JSON. */
function serializeBody(body: unknown): BodyInit {
  if (typeof body === "string" || body instanceof Blob || body instanceof FormData) {
    return body;
  }
  return JSON.stringify(body);
}

/**
 * `Retry-After` is either delta-seconds (`120`) or an HTTP date
 * (`Wed, 21 Oct 2015 07:28:00 GMT`); both become a delay in milliseconds.
 */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) {
    return undefined;
  }
  return Math.max(0, at - Date.now());
}
