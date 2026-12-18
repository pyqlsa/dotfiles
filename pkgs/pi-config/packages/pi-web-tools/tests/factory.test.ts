/**
 * Integration tests for the real extension entrypoint (extensions/index.ts)
 * with a stub pi: registration, schemas, and execute() glue. Config comes
 * from a real temporary settings.json via PI_CODING_AGENT_DIR; the tools
 * talk to local HTTP servers.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import extensionFactory from "../extensions/index.ts";

type RegisteredTool = {
  name: string;
  label?: string;
  description?: string;
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((p: { content: { type: string; text: string }[]; details?: unknown }) => void) | undefined,
    ctx: unknown,
  ) => Promise<{ content: { type: string; text: string }[]; details: unknown }>;
};

const registered: RegisteredTool[] = [];
const stubPi = {
  registerTool: (tool: RegisteredTool) => {
    registered.push(tool);
  },
};

extensionFactory(stubPi as never);

const textOf = (r: { content: { type: string; text: string }[] }): string =>
  r.content.map((c) => c.text).join("");

// --- local servers -------------------------------------------------------

const SEARXNG_FIXTURE = {
  query: "test query",
  results: [
    { title: "One", url: "https://one.example.com", content: "first" },
    { title: "Two", url: "https://two.example.com", content: "second" },
    { title: "Three", url: "https://three.example.com", content: "third" },
  ],
};

const PAGE_HTML = `<!DOCTYPE html>
<html>
  <head><title>Factory Test Page</title></head>
  <body>
    <p>Factory test body copy that is long enough to clear the
    fifty-character meaningful-content threshold comfortably.</p>
  </body>
</html>`;

const LONG_HTML = `<html><head><title>Long Factory Page</title></head><body><p>${"lorem ipsum dolor sit amet ".repeat(150)}</p></body></html>`;

const LINKED_HTML = `<!DOCTYPE html>
<html>
  <head><title>Linked Factory Page</title></head>
  <body>
    <p>See <a href="https://ext.example.com/page">the external page</a> or
    <a href="/plain">the local one</a> for more. Mail <a href="mailto:x@example.com">us</a>.</p>
  </body>
</html>`;

const BINARY = Buffer.from(Array.from({ length: 500 }, (_, i) => i % 251));

let searxngServer: Server;
let htmlServer: Server;
let searxngBaseUrl: string;
let htmlOrigin: string;

let searxngHits = 0;
let searxngStatus = (_n: number) => 200;
let lastSearxngRequest: { url: string; userAgent: string } | undefined;

beforeAll(async () => {
  searxngServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/search") {
      res.writeHead(404);
      res.end();
      return;
    }
    searxngHits += 1;
    lastSearxngRequest = { url: req.url ?? "", userAgent: req.headers["user-agent"] ?? "" };
    const status = searxngStatus(searxngHits);
    if (status !== 200) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end("nope");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(SEARXNG_FIXTURE));
  });

  htmlServer = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/long") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(LONG_HTML);
    } else if (path === "/linked") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(LINKED_HTML);
    } else if (path === "/file.bin") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(BINARY);
    } else if (path === "/plain") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(PAGE_HTML);
    } else {
      res.writeHead(404, { "Content-Type": "text/html" });
      res.end("not found");
    }
  });

  await Promise.all([
    new Promise<void>((r) => searxngServer.listen(0, "127.0.0.1", r)),
    new Promise<void>((r) => htmlServer.listen(0, "127.0.0.1", r)),
  ]);
  searxngBaseUrl = `http://127.0.0.1:${(searxngServer.address() as AddressInfo).port}/search`;
  htmlOrigin = `http://127.0.0.1:${(htmlServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await Promise.all([
    new Promise<void>((r) => searxngServer.close(() => r())),
    new Promise<void>((r) => htmlServer.close(() => r())),
  ]);
});

// --- settings.json via PI_CODING_AGENT_DIR --------------------------------

let agentDir: string;
let downloadRoot: string;
const prevEnv = process.env.PI_CODING_AGENT_DIR;

beforeAll(async () => {
  agentDir = await mkdtemp(join(tmpdir(), "pi-web-tools-factory-"));
  downloadRoot = await mkdtemp(join(tmpdir(), "pi-web-tools-factory-dl-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterAll(async () => {
  if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevEnv;
  await rm(agentDir, { recursive: true, force: true });
  await rm(downloadRoot, { recursive: true, force: true });
});

async function writeSettings(tools: Record<string, unknown>): Promise<void> {
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ packageSettings: { tools } }),
  );
}

const noSettings = () => writeSettings({});

// --- registration ---------------------------------------------------------

describe("registration", () => {
  test("registers exactly the three pi-web-tools tools", () => {
    expect(registered.map((t) => t.name).sort()).toEqual([
      "searxng_search",
      "web_download",
      "web_fetch",
    ]);
  });

  test("searxng_search declares its parameters", () => {
    const tool = registered.find((t) => t.name === "searxng_search");
    const props = (tool?.parameters as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(props).sort()).toEqual([
      "condense",
      "numResults",
      "numRetries",
      "query",
      "userAgent",
    ]);
    expect((props.query as { type: string }).type).toBe("string");
  });

  test("web_fetch declares its parameters", () => {
    const tool = registered.find((t) => t.name === "web_fetch");
    const props = (tool?.parameters as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(props).sort()).toEqual([
      "maxChars",
      "numRetries",
      "offset",
      "raw",
      "timeoutMs",
      "urls",
      "userAgent",
    ]);
    expect((props.urls as { type: string }).type).toBe("array");
    expect((props.maxChars as { default: number }).default).toBe(15000);
  });

  test("web_download declares its parameters, urls a string|object union", () => {
    const tool = registered.find((t) => t.name === "web_download");
    const props = (tool?.parameters as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(props).sort()).toEqual([
      "maxBytes",
      "numRetries",
      "outputDir",
      "timeoutMs",
      "urls",
      "userAgent",
    ]);
    const urls = props.urls as {
      type: string;
      items: { anyOf: { type: string }[] };
    };
    expect(urls.type).toBe("array");
    expect(urls.items.anyOf.map((s) => s.type).sort()).toEqual(["object", "string"]);
  });
});

// --- searxng_search execute() --------------------------------------------

describe("searxng_search execute()", () => {
  test("runs a search end-to-end against the configured baseUrl", async () => {
    await writeSettings({ "local:pi-web-tools:searxng_search": { baseUrl: searxngBaseUrl } });
    const tool = registered.find((t) => t.name === "searxng_search")!;
    const updates: string[] = [];
    const result = await tool.execute(
      "call-1",
      { query: "test query", condense: true, numResults: 10 },
      undefined,
      (p) => updates.push(p.content[0].text),
      {},
    );

    expect(textOf(result)).toBe(
      "1. [One](https://one.example.com) - first\n\n" +
        "2. [Two](https://two.example.com) - second\n\n" +
        "3. [Three](https://three.example.com) - third",
    );
    expect(result.details).toEqual({
      query: "test query",
      format: "condensed",
      base_url: searxngBaseUrl,
    });
    expect(updates).toEqual(['Searching for "test query"...']);
  });

  test("returns raw JSON when condense is false", async () => {
    const tool = registered.find((t) => t.name === "searxng_search")!;
    const result = await tool.execute(
      "call-2",
      { query: "test query", condense: false },
      undefined,
      undefined,
      {},
    );
    expect(JSON.parse(textOf(result))).toEqual(SEARXNG_FIXTURE);
    expect((result.details as { format: string }).format).toBe("json");
  });

  test("reports a helpful error when baseUrl is not configured", async () => {
    await noSettings();
    const tool = registered.find((t) => t.name === "searxng_search")!;
    const result = await tool.execute("call-3", { query: "test query" }, undefined, undefined, {});
    expect(textOf(result)).toContain("SearXNG base_url is not configured");
    expect(textOf(result)).toContain("packageSettings.tools.local:pi-web-tools:searxng_search.baseUrl");
    expect(result.details).toEqual({ error: "MISSING_CONFIG" });
  });

  test("surfaces network errors as tool errors", async () => {
    await writeSettings({
      "local:pi-web-tools:searxng_search": {
        baseUrl: "http://127.0.0.1:1/search", // nothing listens here
      },
    });
    const tool = registered.find((t) => t.name === "searxng_search")!;
    const result = await tool.execute(
      "call-4",
      { query: "test query", numRetries: 1 },
      undefined,
      undefined,
      {},
    );
    expect(textOf(result)).toContain("Error during search:");
    expect(textOf(result)).toContain("Search failed after 1 attempts:");
    expect((result.details as { error: string }).error).toBeTruthy();
  });

  test("honors configured defaults (numResults, userAgent)", async () => {
    await writeSettings({
      "local:pi-web-tools:searxng_search": {
        baseUrl: searxngBaseUrl,
        defaults: { numResults: 2, userAgent: "cfg-agent/1.0" },
      },
    });
    const tool = registered.find((t) => t.name === "searxng_search")!;
    const result = await tool.execute("call-5", { query: "test query" }, undefined, undefined, {});
    expect(textOf(result)).not.toContain("three.example.com"); // sliced to 2
    expect(lastSearxngRequest?.url).toContain("count=2");
    expect(lastSearxngRequest?.userAgent).toBe("cfg-agent/1.0");
  });

  test("does not retry 404 (single hit)", async () => {
    await writeSettings({ "local:pi-web-tools:searxng_search": { baseUrl: searxngBaseUrl } });
    searxngHits = 0;
    searxngStatus = () => 404;
    const tool = registered.find((t) => t.name === "searxng_search")!;
    const result = await tool.execute("call-6", { query: "test query" }, undefined, undefined, {});
    searxngStatus = () => 200;
    expect(textOf(result)).toContain("Search failed with status 404 (not retried)");
    expect(searxngHits).toBe(1);
  });

  test("retries 500 then succeeds", async () => {
    await writeSettings({ "local:pi-web-tools:searxng_search": { baseUrl: searxngBaseUrl } });
    searxngHits = 0;
    searxngStatus = (n) => (n === 1 ? 500 : 200);
    const tool = registered.find((t) => t.name === "searxng_search")!;
    // Real 1s backoff between the two attempts — the only slow test here.
    const result = await tool.execute(
      "call-7",
      { query: "test query", numRetries: 2 },
      undefined,
      undefined,
      {},
    );
    searxngStatus = () => 200;
    expect(searxngHits).toBe(2);
    expect(textOf(result)).toContain("1. [One](https://one.example.com)");
  });
});

// --- web_fetch execute() ---------------------------------------------------

describe("web_fetch execute()", () => {
  test("fetches a URL and formats the report", async () => {
    await noSettings();
    const tool = registered.find((t) => t.name === "web_fetch")!;
    const updates: string[] = [];
    const result = await tool.execute(
      "call-8",
      { urls: [`${htmlOrigin}/plain`], numRetries: 2 },
      undefined,
      (p) => updates.push(p.content[0].text),
      {},
    );

    const text = textOf(result);
    expect(text).toContain("== Web Fetch Results ==");
    expect(text).toContain("Total URLs: 1");
    expect(text).toContain("Successful: 1");
    expect(text).toContain("Title: Factory Test Page");
    expect(text).toContain(
      "Factory test body copy that is long enough to clear the fifty-character meaningful-content threshold comfortably.",
    );
    const details = result.details as {
      totalUrls: number;
      successCount: number;
      failedCount: number;
      urls: { url: string; success: boolean; totalChars?: number; error?: string }[];
    };
    expect(details.totalUrls).toBe(1);
    expect(details.successCount).toBe(1);
    expect(details.failedCount).toBe(0);
    expect(details.urls[0].success).toBe(true);
    expect(typeof details.urls[0].totalChars).toBe("number");
    expect(updates).toEqual(["Fetching 1 URL(s) with up to 2 attempts each..."]);
  });

  test("emits Markdown links, resolving relative hrefs against the page URL", async () => {
    await noSettings();
    const tool = registered.find((t) => t.name === "web_fetch")!;
    const result = await tool.execute(
      "call-9",
      { urls: [`${htmlOrigin}/linked`] },
      undefined,
      undefined,
      {},
    );
    const text = textOf(result);
    expect(text).toContain("[the external page](https://ext.example.com/page)");
    expect(text).toContain(`[the local one](${htmlOrigin}/plain)`);
    expect(text).toContain("Mail us.");
  });

  test("truncates with a marker and continues via offset", async () => {
    await noSettings();
    const tool = registered.find((t) => t.name === "web_fetch")!;

    const first = await tool.execute(
      "call-10",
      { urls: [`${htmlOrigin}/long`], maxChars: 300 },
      undefined,
      undefined,
      {},
    );
    const details1 = first.details as {
      urls: { totalChars?: number }[];
    };
    const total = details1.urls[0].totalChars!;
    expect(total).toBeGreaterThan(300);
    const firstText = textOf(first);
    expect(firstText).toContain(
      `[TRUNCATED: 300 of ${total} chars; use offset=300 to continue]`,
    );

    const second = await tool.execute(
      "call-11",
      { urls: [`${htmlOrigin}/long`], maxChars: 300, offset: 300 },
      undefined,
      undefined,
      {},
    );
    const secondText = textOf(second);
    expect(secondText).toContain(
      `[TRUNCATED: 300 of ${total} chars from offset 300; use offset=600 to continue]`,
    );
  });

  test("raw=true returns the raw HTML body", async () => {
    await noSettings();
    const tool = registered.find((t) => t.name === "web_fetch")!;
    const result = await tool.execute(
      "call-12",
      { urls: [`${htmlOrigin}/plain`], raw: true },
      undefined,
      undefined,
      {},
    );
    const text = textOf(result);
    expect(text).toContain("<!DOCTYPE html>");
    expect(text).not.toContain("Title: Factory Test Page");
  });

  test("reports 404 as not retried", async () => {
    await noSettings();
    const tool = registered.find((t) => t.name === "web_fetch")!;
    const result = await tool.execute(
      "call-13",
      { urls: [`${htmlOrigin}/definitely-missing`], numRetries: 3 },
      undefined,
      undefined,
      {},
    );
    const text = textOf(result);
    expect(text).toContain("Failed: 1");
    expect(text).toContain("Error: HTTP 404 (not retried)");
  });

  test("honors a configured maxChars", async () => {
    await writeSettings({
      "local:pi-web-tools:web_fetch": {
        defaults: { maxChars: 100 },
      },
    });
    const tool = registered.find((t) => t.name === "web_fetch")!;
    const result = await tool.execute(
      "call-14",
      { urls: [`${htmlOrigin}/long`] },
      undefined,
      undefined,
      {},
    );
    expect(textOf(result)).toContain("; use offset=100 to continue]");
  });

  test("honors a configured links mode off (no link markup)", async () => {
    await writeSettings({
      "local:pi-web-tools:web_fetch": {
        links: { mode: "off" },
      },
    });
    const tool = registered.find((t) => t.name === "web_fetch")!;
    const result = await tool.execute(
      "call-15",
      { urls: [`${htmlOrigin}/linked`] },
      undefined,
      undefined,
      {},
    );
    const text = textOf(result);
    expect(text).toContain("See the external page or the local one for more. Mail us.");
    expect(text).not.toContain("](http");
  });
});

// --- web_download execute() --------------------------------------------------

describe("web_download execute()", () => {
  const dlDir = (name: string) => join(downloadRoot, name);

  test("downloads a file and reports the summary", async () => {
    await noSettings();
    const d = dlDir("basic");
    const tool = registered.find((t) => t.name === "web_download")!;
    const updates: string[] = [];
    const result = await tool.execute(
      "call-16",
      { urls: [`${htmlOrigin}/file.bin`], outputDir: d },
      undefined,
      (p) => updates.push(p.content[0].text),
      {},
    );

    const text = textOf(result);
    expect(text).toContain("== Web Download Results ==");
    expect(text).toContain("Successful: 1");
    expect(text).toContain(`File: ${join(d, "127.0.0.1_file.bin")}`);
    expect(text).toContain("Bytes: 500");
    expect(text).toContain("Content-Type: application/octet-stream");
    expect((await readFile(join(d, "127.0.0.1_file.bin"))).equals(BINARY)).toBe(true);
    expect(updates).toEqual(["Downloading 1 URL(s) with up to 3 attempts each..."]);
  });

  test("honors a per-URL fileName object item", async () => {
    await noSettings();
    const d = dlDir("named");
    const tool = registered.find((t) => t.name === "web_download")!;
    const result = await tool.execute(
      "call-16",
      {
        urls: [{ url: `${htmlOrigin}/file.bin`, fileName: "custom.bin" }],
        outputDir: d,
      },
      undefined,
      undefined,
      {},
    );
    expect(textOf(result)).toContain(`File: ${join(d, "custom.bin")}`);
    expect((await readFile(join(d, "custom.bin"))).equals(BINARY)).toBe(true);
  });

  test("rejects an absolute fileName before any download", async () => {
    await noSettings();
    const d = dlDir("abs");
    const tool = registered.find((t) => t.name === "web_download")!;
    const result = await tool.execute(
      "call-17",
      {
        urls: [{ url: `${htmlOrigin}/file.bin`, fileName: "/etc/evil" }],
        outputDir: d,
      },
      undefined,
      undefined,
      {},
    );
    expect(textOf(result)).toContain("Invalid fileName (must be relative to outputDir): /etc/evil");
    expect(textOf(result)).toContain("Failed: 1");
  });

  test("reports 404 as not retried", async () => {
    await noSettings();
    const d = dlDir("404");
    const tool = registered.find((t) => t.name === "web_download")!;
    const result = await tool.execute(
      "call-18",
      { urls: [`${htmlOrigin}/definitely-missing`], outputDir: d, numRetries: 3 },
      undefined,
      undefined,
      {},
    );
    const text = textOf(result);
    expect(text).toContain("Failed: 1");
    expect(text).toContain("Error: HTTP 404 (not retried)");
  });

  test("honors a configured outputDir", async () => {
    const d = dlDir("configured");
    await writeSettings({
      "local:pi-web-tools:web_download": {
        defaults: { outputDir: d, userAgent: "cfg-dl/1.0" },
      },
    });
    const tool = registered.find((t) => t.name === "web_download")!;
    const result = await tool.execute(
      "call-19",
      { urls: [`${htmlOrigin}/file.bin`] },
      undefined,
      undefined,
      {},
    );
    expect(textOf(result)).toContain(`File: ${join(d, "127.0.0.1_file.bin")}`);
    expect((await readFile(join(d, "127.0.0.1_file.bin"))).equals(BINARY)).toBe(true);
  });
});
