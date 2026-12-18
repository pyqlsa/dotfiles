/**
 * Shared HTTP helpers. Built on global fetch (provided by the Bun runtime
 * pi executes in, and by `bun test`); the implementation is injectable for
 * tests.
 */

import { gunzipSync } from "node:zlib";

/** A fetch-compatible function, injectable for tests. */
export type FetchLike = typeof fetch;

/** Combine a caller abort signal with a per-request timeout. */
export function withTimeout(
  caller: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timeout]) : timeout;
}

/**
 * Decode a response body to text. fetch already decodes labeled
 * gzip/deflate/br; this handles unlabeled gzip (magic bytes, no
 * Content-Encoding) and falls back to raw UTF-8 on gunzip failure.
 */
export function decodeBody(buf: Uint8Array): string {
  if (buf.byteLength > 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      buf = new Uint8Array(gunzipSync(Buffer.from(buf)));
    } catch {
      // Fall through and decode the raw bytes.
    }
  }
  return new TextDecoder("utf-8").decode(buf);
}

/**
 * Statuses worth retrying: rate limits and server-side failures.
 * Other 4xx are definitive (404, 405, 410, ...) and never retried.
 */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * Backoff before the next attempt. `attempt` is the 0-based index of the
 * failed attempt (1s, 2s, 4s, capped at 5s); 429 always waits 15s, since
 * rate-limit windows are longer than a request cycle.
 */
export function retryBackoffMs(attempt: number, status?: number): number {
  if (status === 429) return 15_000;
  return Math.min(1000 * 2 ** attempt, 5000);
}

/**
 * Short message for a fetch/network failure. Timeouts surface as AbortError
 * directly or as the cause of TypeError("fetch failed"); caller-initiated
 * aborts are checked against the caller's signal before this is consulted.
 */
export function fetchErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "AbortError") {
      return "timed out";
    }
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.name === "AbortError") {
      return "timed out";
    }
    return err.message;
  }
  return String(err);
}
