import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { deflateSync, gzipSync } from "node:zlib";

import {
  formatFetchResults,
  fetchOne,
  fetchUrls,
  isTextualContentType,
  resolveFetchOptions,
  summarizeFetchResults,
  truncationMarker,
  type FetchOptions,
} from "../src/fetch.ts";
import { isRetryableStatus, retryBackoffMs } from "../src/http.ts";

const MEANINGFUL_PARAGRAPH =
  "This page has a paragraph of body copy that is definitely long " +
  "enough to clear the fifty-character meaningful-content threshold.";

const GOOD_HTML = `<!DOCTYPE html>
<html>
  <head><title>Good Page &amp; Friends</title></head>
  <body>
    <nav>skip the menu</nav>
    <article><p>${MEANINGFUL_PARAGRAPH}</p></article>
    <footer>skip the footer</footer>
  </body>
</html>`;

const LINKED_HTML = (origin: string) => `<!DOCTYPE html>
<html>
  <head><title>Linked Page</title></head>
  <body>
    <p>Visit <a href="https://ext.example.com/page">the external page</a> or
    <a href="/good">the local one</a> for more. Mail <a href="mailto:x@example.com">us</a>.</p>
  </body>
</html>`;

type Handler = (req: { url?: string; headers: IncomingHttpHeaders }) => {
  status?: number;
  body: string | Buffer;
  /** null: send no headers at all (no Content-Type). */
  headers?: Record<string, string> | null;
};

let server: Server;
let origin: string;
const hitCounts = new Map<string, number>();

function hit(path: string): number {
  const n = (hitCounts.get(path) ?? 0) + 1;
  hitCounts.set(path, n);
  return n;
}

const routes: Record<string, Handler> = {
  // Plain identity HTML.
  "/good": () => ({ body: GOOD_HTML, headers: { "Content-Type": "text/html; charset=utf-8" } }),

  // Labeled gzip (fetch decodes this automatically).
  "/good-gzip": () => ({
    body: gzipSync(GOOD_HTML),
    headers: { "Content-Type": "text/html", "Content-Encoding": "gzip" },
  }),

  // Unlabeled gzip: magic bytes only (the decodeBody fallback path).
  "/good-gzip-unlabeled": () => ({
    body: gzipSync(GOOD_HTML),
    headers: { "Content-Type": "text/html" },
  }),

  // Labeled deflate.
  "/good-deflate": () => ({
    body: deflateSync(GOOD_HTML),
    headers: { "Content-Type": "text/html", "Content-Encoding": "deflate" },
  }),

  // Text, not HTML.
  "/json": () => ({ body: '{"hello":"world"}', headers: { "Content-Type": "application/json" } }),

  // Text, not HTML, with parameters.
  "/text-plain": () => ({
    body: "just some plain text, not a web page at all, no tags whatsoever here.",
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  }),

  // No Content-Type header at all.
  "/no-ct": () => ({ body: "unlabeled response body", headers: null }),

  // Binary: image.
  "/png": () => ({ body: "fake-png-bytes", headers: { "Content-Type": "image/png" } }),

  // Binary: octet-stream.
  "/octet": () => ({
    body: "octet-bytes",
    headers: { "Content-Type": "application/octet-stream" },
  }),

  // Fails with 500 on the first hit, succeeds after.
  // (The generic hit-counting runs before the handler, so the first request
  // sees a count of 1.)
  "/flaky": () =>
    hitCounts.get("/flaky") === 1
      ? { status: 500, body: "internal error", headers: { "Content-Type": "text/html" } }
      : { body: GOOD_HTML, headers: { "Content-Type": "text/html" } },

  // Always 500.
  "/always-500": () => ({ status: 500, body: "nope", headers: { "Content-Type": "text/html" } }),

  // Always 404.
  "/not-found": () => ({ status: 404, body: "nope", headers: { "Content-Type": "text/html" } }),

  // Fails with 429 on the first hit, succeeds after.
  "/rate-limited": () =>
    hitCounts.get("/rate-limited") === 1
      ? { status: 429, body: "slow down", headers: { "Content-Type": "text/html" } }
      : { body: GOOD_HTML, headers: { "Content-Type": "text/html" } },

  // Always 429.
  "/always-429": () => ({ status: 429, body: "slow down", headers: { "Content-Type": "text/html" } }),

  // HTML but too little text to be meaningful.
  "/tiny": () => ({ body: "<html><head><title>tiny</title></head><body>hi</body></html>", headers: { "Content-Type": "text/html" } }),

  // Very long text, for the maxChars cap and offset tests.
  "/long": () => ({
    body: `<html><head><title>Long Page</title></head><body><p>${"lorem ipsum dolor sit amet ".repeat(500)}</p></body></html>`,
    headers: { "Content-Type": "text/html" },
  }),

  // Anchors: external absolute, site-relative, mailto.
  "/linked": () => ({ body: LINKED_HTML(origin), headers: { "Content-Type": "text/html" } }),
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const handler = routes[path];
    if (!handler) {
      res.writeHead(404, { "Content-Type": "text/html" });
      res.end("not found");
      return;
    }
    hit(path);
    const out = handler({ url: req.url, headers: req.headers });
    res.writeHead(
      out.status ?? 200,
      out.headers === null ? {} : out.headers ?? { "Content-Type": "text/html" },
    );
    res.end(out.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const opts: FetchOptions = {
  numRetries: 3,
  maxChars: 15_000,
  offset: 0,
  raw: false,
  userAgent: "pi-web-tools-test/1.0",
  sleep: async () => {},
};

describe("isTextualContentType", () => {
  test("text/* is textual", () => {
    expect(isTextualContentType("text/html")).toBe(true);
    expect(isTextualContentType("text/plain; charset=utf-8")).toBe(true);
    expect(isTextualContentType("TEXT/CSV")).toBe(true);
  });

  test("+json/+xml structured suffixes are textual", () => {
    expect(isTextualContentType("application/problem+json")).toBe(true);
    expect(isTextualContentType("application/schema+json; charset=utf-8")).toBe(true);
    expect(isTextualContentType("application/atom+xml")).toBe(true);
  });

  test("text-y application/* types are textual", () => {
    expect(isTextualContentType("application/json")).toBe(true);
    expect(isTextualContentType("Application/JSON; charset=utf-8")).toBe(true);
    expect(isTextualContentType("application/xml")).toBe(true);
    expect(isTextualContentType("application/javascript")).toBe(true);
    expect(isTextualContentType("application/typescript")).toBe(true);
    expect(isTextualContentType("application/yaml")).toBe(true);
    expect(isTextualContentType("application/x-yaml")).toBe(true);
    expect(isTextualContentType("application/x-www-form-urlencoded")).toBe(true);
  });

  test("missing or empty labels are textual (unlabeled is not a binary signal)", () => {
    expect(isTextualContentType("")).toBe(true);
    expect(isTextualContentType("   ")).toBe(true);
    expect(isTextualContentType(null)).toBe(true);
    expect(isTextualContentType(undefined)).toBe(true);
  });

  test("binary types are not textual", () => {
    expect(isTextualContentType("image/png")).toBe(false);
    // All image/* is binary, even with an XML suffix.
    expect(isTextualContentType("image/svg+xml")).toBe(false);
    expect(isTextualContentType("video/mp4")).toBe(false);
    expect(isTextualContentType("audio/mpeg")).toBe(false);
    expect(isTextualContentType("application/octet-stream")).toBe(false);
    expect(isTextualContentType("application/zip")).toBe(false);
    expect(isTextualContentType("application/pdf")).toBe(false);
    // Binary structured suffixes do not count.
    expect(isTextualContentType("application/cbor")).toBe(false);
    expect(isTextualContentType("application/proto")).toBe(false);
  });
});

describe("fetchOne: success paths", () => {
  test("extracts title and text from plain HTML", async () => {
    const result = await fetchOne(`${origin}/good`, opts);
    expect(result.error).toBeUndefined();
    expect(result.title).toBe("Good Page & Friends");
    expect(result.text).toContain(MEANINGFUL_PARAGRAPH);
    expect(result.text).not.toContain("skip the menu");
    expect(result.retry_count).toBe(0);
  });

  test("handles labeled gzip", async () => {
    const result = await fetchOne(`${origin}/good-gzip`, opts);
    expect(result.error).toBeUndefined();
    expect(result.text).toContain(MEANINGFUL_PARAGRAPH);
  });

  test("handles unlabeled gzip via the magic-byte fallback", async () => {
    const result = await fetchOne(`${origin}/good-gzip-unlabeled`, opts);
    expect(result.error).toBeUndefined();
    expect(result.text).toContain(MEANINGFUL_PARAGRAPH);
  });

  test("handles labeled deflate", async () => {
    const result = await fetchOne(`${origin}/good-deflate`, opts);
    expect(result.error).toBeUndefined();
    expect(result.text).toContain(MEANINGFUL_PARAGRAPH);
  });

  test("sends the expected headers", async () => {
    let seenUA: string | undefined;
    let seenAccept: string | undefined;
    const probe = createServer((req, res) => {
      seenUA = req.headers["user-agent"];
      seenAccept = req.headers["accept"];
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(GOOD_HTML);
    });
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const probeOrigin = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`;
    try {
      await fetchOne(`${probeOrigin}/`, opts);
    } finally {
      await new Promise<void>((resolve) => probe.close(() => resolve()));
    }
    expect(seenUA).toBe("pi-web-tools-test/1.0");
    expect(seenAccept).toBe("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
  });

  test("emits Markdown links, resolving relative hrefs against the page URL", async () => {
    const result = await fetchOne(`${origin}/linked`, opts);
    expect(result.error).toBeUndefined();
    expect(result.text).toBe(
      `Visit [the external page](https://ext.example.com/page) or ` +
        `[the local one](${origin}/good) for more. Mail us.`,
    );
  });
});

describe("fetchOne: retry policy", () => {
  test("retries 500s and records the retry count", async () => {
    hitCounts.set("/flaky", 0);
    const result = await fetchOne(`${origin}/flaky`, opts);
    expect(result.error).toBeUndefined();
    expect(result.retry_count).toBe(1);
    expect(hitCounts.get("/flaky")).toBe(2);
  });

  test("does not retry non-HTML content types", async () => {
    hitCounts.set("/json", 0);
    const result = await fetchOne(`${origin}/json`, opts);
    expect(result.error).toBe(
      "Non-HTML content type: application/json (use raw=true for text content, or web_download for files)",
    );
    expect(result.retry_count).toBe(0);
    expect(hitCounts.get("/json")).toBe(1);
  });

  test("exhausts retries and reports the last error", async () => {
    const sleeps: number[] = [];
    const result = await fetchOne(`${origin}/always-500`, {
      ...opts,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(result.text).toBeUndefined();
    expect(result.retry_count).toBe(3);
    expect(result.error).toBe("Failed after 3 attempts: HTTP 500");
    expect(sleeps).toEqual([1000, 2000]);
  });

  test("does not retry definitive 4xx (404)", async () => {
    hitCounts.set("/not-found", 0);
    const result = await fetchOne(`${origin}/not-found`, opts);
    expect(result.error).toBe("HTTP 404 (not retried)");
    expect(result.retry_count).toBe(0);
    expect(hitCounts.get("/not-found")).toBe(1);
  });

  test("waits 15s on 429, then succeeds on the retry", async () => {
    hitCounts.set("/rate-limited", 0);
    const sleeps: number[] = [];
    const result = await fetchOne(`${origin}/rate-limited`, {
      ...opts,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.retry_count).toBe(1);
    expect(hitCounts.get("/rate-limited")).toBe(2);
    expect(sleeps).toEqual([15_000]);
  });

  test("exhausts retries on 429 with 15s waits", async () => {
    const sleeps: number[] = [];
    const result = await fetchOne(`${origin}/always-429`, {
      ...opts,
      numRetries: 2,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(result.error).toBe("Failed after 2 attempts: HTTP 429");
    expect(sleeps).toEqual([15_000]);
  });

  test("500 backoff stays exponential (1s, 2s, 4s...)", () => {
    expect(retryBackoffMs(0, 500)).toBe(1000);
    expect(retryBackoffMs(1, 500)).toBe(2000);
    expect(retryBackoffMs(2, 500)).toBe(4000);
    expect(retryBackoffMs(3, 500)).toBe(5000);
    expect(retryBackoffMs(10, 500)).toBe(5000);
  });

  test("429 always backs off 15s, regardless of attempt", () => {
    expect(retryBackoffMs(0, 429)).toBe(15_000);
    expect(retryBackoffMs(3, 429)).toBe(15_000);
  });

  test("isRetryableStatus: 429 and 5xx only", () => {
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(500)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(404)).toBe(false);
    expect(isRetryableStatus(405)).toBe(false);
    expect(isRetryableStatus(410)).toBe(false);
    expect(isRetryableStatus(200)).toBe(false);
  });

  test("treats pages without enough content as failures and retries", async () => {
    const result = await fetchOne(`${origin}/tiny`, { ...opts, numRetries: 2 });
    expect(result.text).toBeUndefined();
    expect(result.retry_count).toBe(2);
    expect(result.error).toBe("Failed after 2 attempts: No meaningful content extracted");
  });
});

describe("resolveFetchOptions", () => {
  test("built-ins only when nothing is given", () => {
    expect(resolveFetchOptions({}, undefined)).toEqual({
      numRetries: 3,
      maxChars: 15_000,
      offset: 0,
      raw: false,
      timeoutMs: 30_000,
      userAgent: "pi-web-tools-web-fetch/1.0",
      linkPolicy: { mode: "markdown", schemes: ["http", "https"] },
    });
  });

  test("config defaults override built-ins when the call param is absent", () => {
    const resolved = resolveFetchOptions(
      { maxChars: 5_000 },
      { defaults: { maxChars: 20_000, numRetries: 2, timeoutMs: 45_000, userAgent: "x/1.0" } },
    );
    expect(resolved.maxChars).toBe(5_000); // call wins
    expect(resolved.numRetries).toBe(2); // config
    expect(resolved.timeoutMs).toBe(45_000); // config
    expect(resolved.userAgent).toBe("x/1.0"); // config
  });

  test("invalid config values fall back to built-ins with a warning", () => {
    const origWarn = console.warn;
    const warns: string[] = [];
    console.warn = (msg: unknown) => warns.push(String(msg));
    try {
      const resolved = resolveFetchOptions(
        {},
        {
          defaults: {
            maxChars: "big", // wrong type
            numRetries: 99, // out of bounds
            timeoutMs: -5, // out of bounds
            userAgent: 42, // wrong type
          },
        },
      );
      expect(resolved.maxChars).toBe(15_000);
      expect(resolved.numRetries).toBe(3);
      expect(resolved.timeoutMs).toBe(30_000);
      expect(resolved.userAgent).toBe("pi-web-tools-web-fetch/1.0");
      expect(warns).toHaveLength(4);
    } finally {
      console.warn = origWarn;
    }
  });

  test("links config: custom schemes, mode off, empty schemes, invalid values", () => {
    expect(
      resolveFetchOptions({}, { links: { schemes: ["Http", "ftp"] } }).linkPolicy,
    ).toEqual({ mode: "markdown", schemes: ["http", "ftp"] });

    expect(
      resolveFetchOptions({}, { links: { mode: "off" } }).linkPolicy,
    ).toEqual({ mode: "off", schemes: ["http", "https"] });

    expect(
      resolveFetchOptions({}, { links: { schemes: [] } }).linkPolicy,
    ).toEqual({ mode: "markdown", schemes: [] });

    const origWarn = console.warn;
    const warns: string[] = [];
    console.warn = (msg: unknown) => warns.push(String(msg));
    try {
      const resolved = resolveFetchOptions(
        {},
        { links: { mode: "sometimes", schemes: ["http", 5] } },
      );
      expect(resolved.linkPolicy).toEqual({ mode: "markdown", schemes: ["http", "https"] });
      expect(warns).toHaveLength(2);
    } finally {
      console.warn = origWarn;
    }
  });
});

describe("fetchOne: truncation, offset and raw", () => {
  test("no marker when the window covers the full text", async () => {
    const result = await fetchOne(`${origin}/good`, opts);
    expect(result.text).not.toContain("[TRUNCATED");
    expect(result.totalChars).toBe(result.text!.length);
  });

  test("caps the window at maxChars and appends the truncation marker", async () => {
    const result = await fetchOne(`${origin}/long`, { ...opts, maxChars: 200 });
    expect(result.totalChars).toBeGreaterThan(200);
    const text = result.text!;
    // First line is the 200-char window; the last line is the marker.
    const lines = text.split("\n");
    expect(lines[0]).toHaveLength(200);
    const marker = lines[lines.length - 1];
    expect(marker).toBe(
      `[TRUNCATED: 200 of ${result.totalChars} chars; use offset=200 to continue]`,
    );
  });

  test("marker carries the source offset when continuing", () => {
    expect(truncationMarker(200, 1000, 800)).toBe(
      "[TRUNCATED: 200 of 1000 chars from offset 800; use offset=1000 to continue]",
    );
  });

  test("offset continuation: chunk 1 + chunk 2 reconstruct the start of the page", async () => {
    const full = await fetchOne(`${origin}/long`, { ...opts, maxChars: 100_000 });
    const windowSize = 500;
    const chunk1 = await fetchOne(`${origin}/long`, { ...opts, maxChars: windowSize });
    const chunk2 = await fetchOne(`${origin}/long`, {
      ...opts,
      maxChars: windowSize,
      offset: windowSize,
    });
    const w1 = chunk1.text!.slice(0, windowSize);
    const w2 = chunk2.text!.slice(0, windowSize);
    expect(full.text).toBe(`${w1}${w2}${full.text!.slice(2 * windowSize)}`);
    expect(chunk2.text).toContain(`use offset=${2 * windowSize} to continue`);
  });

  test("offset == totalChars is an error carrying the content length", async () => {
    const full = await fetchOne(`${origin}/long`, { ...opts, maxChars: 100_000 });
    const total = full.totalChars!;
    const result = await fetchOne(`${origin}/long`, { ...opts, offset: total });
    expect(result.text).toBeUndefined();
    expect(result.error).toBe(`Offset ${total} exceeds content length ${total}`);
  });

  test("offset > totalChars is an error carrying the content length", async () => {
    const full = await fetchOne(`${origin}/long`, { ...opts, maxChars: 100_000 });
    const total = full.totalChars!;
    const result = await fetchOne(`${origin}/long`, { ...opts, offset: total + 7 });
    expect(result.error).toBe(`Offset ${total + 7} exceeds content length ${total}`);
  });

  test("raw=true returns the raw HTML body (no extraction, no title)", async () => {
    const result = await fetchOne(`${origin}/good`, { ...opts, raw: true });
    expect(result.error).toBeUndefined();
    expect(result.title).toBeUndefined();
    expect(result.text).toBe(GOOD_HTML);
    expect(result.totalChars).toBe(GOOD_HTML.length);
  });

  test("raw=true still applies the maxChars window and marker", async () => {
    const result = await fetchOne(`${origin}/good`, { ...opts, raw: true, maxChars: 50 });
    const window = GOOD_HTML.slice(0, 50);
    const marker = `[TRUNCATED: 50 of ${GOOD_HTML.length} chars; use offset=50 to continue]`;
    expect(result.text).toBe(`${window}\n${marker}`);
  });

  test("raw=true returns non-HTML text bodies (JSON)", async () => {
    const result = await fetchOne(`${origin}/json`, { ...opts, raw: true });
    expect(result.error).toBeUndefined();
    expect(result.text).toBe('{"hello":"world"}');
    expect(result.contentType).toBe("application/json");
  });

  test("raw=true returns text/plain bodies", async () => {
    const result = await fetchOne(`${origin}/text-plain`, { ...opts, raw: true });
    expect(result.error).toBeUndefined();
    expect(result.text).toBe(
      "just some plain text, not a web page at all, no tags whatsoever here.",
    );
    expect(result.contentType).toBe("text/plain; charset=utf-8");
  });

  test("raw=true accepts unlabeled responses", async () => {
    const result = await fetchOne(`${origin}/no-ct`, { ...opts, raw: true });
    expect(result.error).toBeUndefined();
    expect(result.text).toBe("unlabeled response body");
    expect(result.contentType).toBe("");
  });

  test("raw=true rejects binary content types without retrying", async () => {
    hitCounts.set("/png", 0);
    const result = await fetchOne(`${origin}/png`, { ...opts, raw: true });
    expect(result.text).toBeUndefined();
    expect(result.error).toBe(
      "Non-text content type: image/png (use web_download for binary payloads)",
    );
    expect(result.retry_count).toBe(0);
    expect(hitCounts.get("/png")).toBe(1);
  });

  test("raw=true rejects application/octet-stream", async () => {
    const result = await fetchOne(`${origin}/octet`, { ...opts, raw: true });
    expect(result.error).toBe(
      "Non-text content type: application/octet-stream (use web_download for binary payloads)",
    );
  });

  test("non-raw rejects text/plain (raw mode is required)", async () => {
    const result = await fetchOne(`${origin}/text-plain`, opts);
    expect(result.error).toBe(
      "Non-HTML content type: text/plain; charset=utf-8 (use raw=true for text content, or web_download for files)",
    );
  });

  test("raw=true skips the meaningful-content threshold", async () => {
    const result = await fetchOne(`${origin}/tiny`, { ...opts, raw: true });
    expect(result.error).toBeUndefined();
    expect(result.text).toBe("<html><head><title>tiny</title></head><body>hi</body></html>");
  });
});

describe("fetchOne: aborts", () => {
  test("stops immediately on caller abort", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await fetchOne(`${origin}/good`, opts, controller.signal);
    expect(result.error).toBe("Aborted");
  });
});

describe("fetchUrls", () => {
  test("processes URLs sequentially and preserves order", async () => {
    hitCounts.set("/flaky", 0);
    const results = await fetchUrls(
      [`${origin}/json`, `${origin}/flaky`, `${origin}/good`],
      opts,
    );
    expect(results.map((r) => r.url)).toEqual([
      `${origin}/json`,
      `${origin}/flaky`,
      `${origin}/good`,
    ]);
    expect(results[0].error).toBe(
      "Non-HTML content type: application/json (use raw=true for text content, or web_download for files)",
    );
    expect(results[1].text).toContain(MEANINGFUL_PARAGRAPH);
    expect(results[2].text).toContain(MEANINGFUL_PARAGRAPH);
  });

  test("records remaining URLs as Aborted once the caller signal fires", async () => {
    const controller = new AbortController();
    const results = await fetchUrls(
      [`${origin}/good`, `${origin}/good`],
      opts,
      controller.signal,
    );
    // Nothing was aborted before the loop started; both succeed.
    expect(results.every((r) => r.text)).toBe(true);

    controller.abort();
    const aborted = await fetchUrls([`${origin}/good`], opts, controller.signal);
    expect(aborted[0].error).toBe("Aborted");
  });
});

describe("summarizeFetchResults", () => {
  test("counts successes, failures and retries", () => {
    const summary = summarizeFetchResults([
      { url: "a", text: "x", retry_count: 0 },
      { url: "b", error: "boom", retry_count: 2 },
      { url: "c", text: "y", retry_count: 1 },
    ]);
    expect(summary).toEqual({ successCount: 2, failedCount: 1, totalRetries: 3 });
  });
});

describe("formatFetchResults", () => {
  test("formats the report", () => {
    const urls = ["https://a.example.com", "https://b.example.com"];
    const text = formatFetchResults(urls, [
      {
        url: "https://a.example.com",
        title: "Page A",
        text: "Some content that is definitely more than fifty characters long.",
        totalChars: 71,
        retry_count: 1,
      },
      { url: "https://b.example.com", error: "Failed after 3 attempts: HTTP 500", retry_count: 3 },
    ]);
    expect(text).toBe(
      [
        "== Web Fetch Results ==",
        "Total URLs: 2",
        "Successful: 1",
        "Failed: 1",
        "Total retries: 4",
        "",
        "--- Result 1 ---",
        "URL: https://a.example.com",
        "Title: Page A",
        "Retries: 1",
        "",
        "Content:",
        "Some content that is definitely more than fifty characters long.",
        "",
        "-".repeat(50),
        "",
        "--- Result 2 ---",
        "URL: https://b.example.com",
        "Retries: 3",
        "Error: Failed after 3 attempts: HTTP 500",
        "",
        "-".repeat(50),
        "",
      ].join("\n"),
    );
  });

  test("raw results carry a Content-Type line ((none) when absent)", () => {
    const text = formatFetchResults(
      ["https://api.example.com", "https://n.example.com"],
      [
        {
          url: "https://api.example.com",
          text: '{"a":1}',
          totalChars: 7,
          contentType: "application/json",
          retry_count: 0,
        },
        {
          url: "https://n.example.com",
          text: "body",
          totalChars: 4,
          contentType: "",
          retry_count: 0,
        },
      ],
    );
    expect(text).toBe(
      [
        "== Web Fetch Results ==",
        "Total URLs: 2",
        "Successful: 2",
        "Failed: 0",
        "Total retries: 0",
        "",
        "--- Result 1 ---",
        "URL: https://api.example.com",
        "Content-Type: application/json",
        "",
        "Content:",
        '{"a":1}',
        "",
        "-".repeat(50),
        "",
        "--- Result 2 ---",
        "URL: https://n.example.com",
        "Content-Type: (none)",
        "",
        "Content:",
        "body",
        "",
        "-".repeat(50),
        "",
      ].join("\n"),
    );
  });
});
