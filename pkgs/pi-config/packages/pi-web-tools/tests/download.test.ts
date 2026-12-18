import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  autoName,
  downloadOne,
  downloadUrls,
  fileNameError,
  formatDownloadResults,
  resolveDownloadOptions,
  summarizeDownloadResults,
  type DownloadOptions,
} from "../src/download.ts";

// 1000 bytes with a recognizable pattern.
const FILE_BYTES = Buffer.from(
  Array.from({ length: 1000 }, (_, i) => i % 251),
);

const HUG_SIZE = 200 * 1024; // 200 KB, delivered chunked (no Content-Length)

let server: Server;
let origin: string;
let outRoot: string;
const hitCounts = new Map<string, number>();

function hit(path: string): number {
  const n = (hitCounts.get(path) ?? 0) + 1;
  hitCounts.set(path, n);
  return n;
}

function fileResponse(res: (status: number, headers?: Record<string, string>, body?: Buffer) => void): void {
  res(200, { "Content-Type": "application/octet-stream" }, FILE_BYTES);
}

beforeAll(async () => {
  outRoot = await mkdtemp(join(tmpdir(), "pi-web-tools-download-"));
  server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    hit(path);
    const send = (
      status: number,
      headers: Record<string, string> = { "Content-Type": "application/octet-stream" },
      body: Buffer | undefined = FILE_BYTES,
    ) => {
      res.writeHead(status, headers);
      res.end(body);
    };

    switch (path) {
      case "/":
      case "/files/report.pdf":
      case "/no-ext":
        if (path === "/files/report.pdf") {
          send(200, { "Content-Type": "application/pdf" });
        } else if (path === "/no-ext") {
          send(200, { "Content-Type": "application/json" }, Buffer.from('{"a":1}'));
        } else {
          send(200);
        }
        return;
      case "/big-cl":
        // Declared size lies large: the cap must trigger before any body.
        send(200, { "Content-Type": "application/octet-stream", "Content-Length": "999999999" });
        return;
      case "/huge": {
        // Chunked: node omits Content-Length when writing incrementally.
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        const chunk = Buffer.alloc(10 * 1024, 7);
        for (let i = 0; i < HUG_SIZE / chunk.length; i++) {
          res.write(chunk);
        }
        res.end();
        return;
      }
      case "/reset-once":
        if (hitCounts.get("/reset-once") === 1) {
          // Headers + partial body, then drop the connection mid-stream.
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.write(Buffer.alloc(10, 1));
          res.destroy();
        } else {
          send(200);
        }
        return;
      case "/missing":
        send(404, { "Content-Type": "text/plain" }, Buffer.from("nope"));
        return;
      case "/always-500":
        send(500);
        return;
      case "/flaky":
        if (hitCounts.get("/flaky") === 1) send(500);
        else fileResponse(send);
        return;
      case "/rate-limited":
        if (hitCounts.get("/rate-limited") === 1) send(429);
        else fileResponse(send);
        return;
      case "/always-429":
        send(429);
        return;
      default:
        send(404);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(outRoot, { recursive: true, force: true });
});

const noSleep = async () => {};

function opts(dir: string, extra?: Partial<DownloadOptions>): DownloadOptions {
  return {
    outputDir: dir,
    maxBytes: 50_000_000,
    numRetries: 3,
    timeoutMs: 5_000,
    userAgent: "pi-web-tools-dl-test/1.0",
    sleep: noSleep,
    ...extra,
  };
}

const dir = (name: string) => join(outRoot, name);
const listDir = async (d: string): Promise<string[]> => {
  try {
    return await readdir(d);
  } catch {
    return [];
  }
};

describe("downloadOne: success and naming", () => {
  test("writes exact bytes and reports file, bytes and content type", async () => {
    const d = dir("basic");
    const result = await downloadOne(`${origin}/files/report.pdf`, opts(d));
    expect(result.error).toBeUndefined();
    expect(result.file).toBe(join(d, "127.0.0.1_files_report.pdf"));
    expect(result.bytes).toBe(1000);
    expect(result.contentType).toBe("application/pdf");
    expect(result.finalUrl).toBe(`${origin}/files/report.pdf`);
    expect(result.retry_count).toBe(0);
    expect((await readFile(join(d, "127.0.0.1_files_report.pdf"))).equals(FILE_BYTES)).toBe(true);
  });

  test("auto-names a root URL as <host>_index", async () => {
    const d = dir("root");
    const result = await downloadOne(origin, opts(d));
    expect(result.file).toBe(join(d, "127.0.0.1_index"));
  });

  test("appends a Content-Type extension when the path has none", async () => {
    const d = dir("ct-ext");
    const result = await downloadOne(`${origin}/no-ext`, opts(d));
    expect(result.file).toBe(join(d, "127.0.0.1_no-ext.json"));
  });

  test("a per-URL fileName override is honored (nested dirs created)", async () => {
    const d = dir("override");
    const result = await downloadOne(
      { url: `${origin}/files/report.pdf`, fileName: "sub/dir/f.txt" },
      opts(d),
    );
    expect(result.file).toBe(join(d, "sub/dir/f.txt"));
    expect((await readFile(join(d, "sub/dir/f.txt"))).equals(FILE_BYTES)).toBe(true);
  });

  test("empty fileName override falls back to the auto-name", async () => {
    const d = dir("empty-name");
    const result = await downloadOne(
      { url: `${origin}/files/report.pdf`, fileName: "" },
      opts(d),
    );
    expect(result.file).toBe(join(d, "127.0.0.1_files_report.pdf"));
  });

  test("collisions within a batch are suffixed -1", async () => {
    const d = dir("collision-batch");
    const results = await downloadUrls(
      [`${origin}/files/report.pdf`, `${origin}/files/report.pdf`],
      opts(d),
    );
    expect(results[0].file).toBe(join(d, "127.0.0.1_files_report.pdf"));
    expect(results[1].file).toBe(join(d, "127.0.0.1_files_report-1.pdf"));
  });

  test("a same-name file from a previous batch is suffixed -1", async () => {
    const d = dir("collision-across");
    const first = await downloadUrls([`${origin}/files/report.pdf`], opts(d));
    const second = await downloadUrls([`${origin}/files/report.pdf`], opts(d));
    expect(first[0].file).toBe(join(d, "127.0.0.1_files_report.pdf"));
    expect(second[0].file).toBe(join(d, "127.0.0.1_files_report-1.pdf"));
  });
});

describe("downloadOne: fileName validation", () => {
  test("absolute paths are rejected before any fetch", async () => {
    hitCounts.set("/files/report.pdf", 0);
    const result = await downloadOne(
      { url: `${origin}/files/report.pdf`, fileName: "/etc/evil" },
      opts(dir("abs")),
    );
    expect(result.error).toBe("Invalid fileName (must be relative to outputDir): /etc/evil");
    expect(result.retry_count).toBe(0);
    expect(hitCounts.get("/files/report.pdf")).toBe(0);
  });

  test(".. segments are rejected before any fetch", async () => {
    hitCounts.set("/files/report.pdf", 0);
    const result = await downloadOne(
      { url: `${origin}/files/report.pdf`, fileName: "sub/../evil" },
      opts(dir("dotdot")),
    );
    expect(result.error).toBe("Invalid fileName (must not contain ..): sub/../evil");
    expect(hitCounts.get("/files/report.pdf")).toBe(0);
  });

  test("fileNameError accepts plain names", () => {
    expect(fileNameError(undefined)).toBeUndefined();
    expect(fileNameError("")).toBeUndefined();
    expect(fileNameError("plain.pdf")).toBeUndefined();
    expect(fileNameError("a/b/c.txt")).toBeUndefined();
  });
});

describe("downloadOne: retry policy", () => {
  test("does not retry definitive 4xx (404)", async () => {
    hitCounts.set("/missing", 0);
    const result = await downloadOne(`${origin}/missing`, opts(dir("404")));
    expect(result.error).toBe("HTTP 404 (not retried)");
    expect(result.retry_count).toBe(0);
    expect(hitCounts.get("/missing")).toBe(1);
  });

  test("exhausts retries on 500", async () => {
    const sleeps: number[] = [];
    const result = await downloadOne(`${origin}/always-500`, opts(dir("500"), {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    }));
    expect(result.error).toBe("Failed after 3 attempts: HTTP 500");
    expect(result.retry_count).toBe(3);
    expect(hitCounts.get("/always-500")).toBe(3);
    expect(sleeps).toEqual([1000, 2000]);
  });

  test("retries 500 then succeeds", async () => {
    hitCounts.set("/flaky", 0);
    const result = await downloadOne(`${origin}/flaky`, opts(dir("flaky")));
    expect(result.error).toBeUndefined();
    expect(result.retry_count).toBe(1);
    expect(hitCounts.get("/flaky")).toBe(2);
  });

  test("waits 15s on 429, then succeeds on the retry", async () => {
    hitCounts.set("/rate-limited", 0);
    const sleeps: number[] = [];
    const result = await downloadOne(
      `${origin}/rate-limited`,
      opts(dir("429"), { sleep: async (ms) => sleeps.push(ms) }),
    );
    expect(result.error).toBeUndefined();
    expect(result.retry_count).toBe(1);
    expect(sleeps).toEqual([15_000]);
  });

  test("retries a mid-stream connection failure", async () => {
    hitCounts.set("/reset-once", 0);
    const result = await downloadOne(`${origin}/reset-once`, opts(dir("reset")));
    expect(result.error).toBeUndefined();
    expect(result.retry_count).toBe(1);
    expect(hitCounts.get("/reset-once")).toBe(2);
  });

  test("stops immediately on caller abort", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await downloadOne(`${origin}/files/report.pdf`, opts(dir("abort")), controller.signal);
    expect(result.error).toBe("Aborted");
  });
});

describe("downloadOne: byte cap", () => {
  test("Content-Length over the cap: no download, no retry, no file", async () => {
    hitCounts.set("/big-cl", 0);
    const d = dir("cl-cap");
    const result = await downloadOne(`${origin}/big-cl`, opts(d, { maxBytes: 500 }));
    expect(result.error).toBe("Content-Length 999999999 exceeds maxBytes 500");
    expect(result.retry_count).toBe(0);
    expect(hitCounts.get("/big-cl")).toBe(1);
    expect(await listDir(d)).toEqual([]);
  });

  test("mid-stream overflow aborts and leaves no partial file", async () => {
    const d = dir("stream-cap");
    const result = await downloadOne(`${origin}/huge`, opts(d, { maxBytes: 50_000 }));
    expect(result.error).toBe("Aborted download: exceeds maxBytes 50000");
    expect(result.file).toBeUndefined();
    expect(await listDir(d)).toEqual([]);
  });

  test("a stream exactly at the cap is kept", async () => {
    const d = dir("exact-cap");
    const result = await downloadOne(`${origin}/files/report.pdf`, opts(d, { maxBytes: 1000 }));
    expect(result.error).toBeUndefined();
    expect(result.bytes).toBe(1000);
  });
});

describe("downloadUrls", () => {
  test("records remaining URLs as Aborted once the caller signal fires", async () => {
    const controller = new AbortController();
    const results = await downloadUrls(
      [`${origin}/files/report.pdf`, `${origin}/files/report.pdf`],
      opts(dir("batch-abort")),
      controller.signal,
    );
    expect(results.every((r) => r.file)).toBe(true);

    controller.abort();
    const aborted = await downloadUrls([`${origin}/files/report.pdf`], opts(dir("batch-abort")), controller.signal);
    expect(aborted[0].error).toBe("Aborted");
  });

  test("one failure does not poison the batch", async () => {
    const results = await downloadUrls(
      [`${origin}/missing`, `${origin}/files/report.pdf`],
      opts(dir("mixed")),
    );
    expect(results[0].error).toBe("HTTP 404 (not retried)");
    expect(results[1].file).toBe(join(dir("mixed"), "127.0.0.1_files_report.pdf"));
  });
});

describe("autoName", () => {
  test("host_path with extension from the path", () => {
    expect(autoName("https://example.com/files/report.pdf", "application/pdf")).toBe(
      "example.com_files_report.pdf",
    );
  });

  test("root path becomes index", () => {
    expect(autoName("https://example.com/", "application/octet-stream")).toBe(
      "example.com_index",
    );
  });

  test("root path with text/html gets an html extension", () => {
    expect(autoName("https://example.com/", "text/html; charset=utf-8")).toBe(
      "example.com_index.html",
    );
  });

  test("Content-Type map supplies the extension when the path has none", () => {
    expect(autoName("https://example.com/export", "application/pdf")).toBe("example.com_export.pdf");
    expect(autoName("https://example.com/export", "image/jpeg")).toBe("example.com_export.jpg");
    expect(autoName("https://example.com/export", "application/octet-stream")).toBe(
      "example.com_export",
    );
    expect(autoName("https://example.com/export", "text/html; charset=utf-8")).toBe(
      "example.com_export.html",
    );
    expect(autoName("https://example.com/export", "text/plain")).toBe("example.com_export.txt");
    expect(autoName("https://example.com/export", "image/svg+xml")).toBe(
      "example.com_export.svg",
    );
  });

  test("content type parameters are ignored", () => {
    expect(autoName("https://example.com/export", "application/pdf; charset=binary")).toBe(
      "example.com_export.pdf",
    );
  });

  test("no www stripping, no query string", () => {
    expect(autoName("https://www.example.com/a?b=c", null)).toBe("www.example.com_a");
  });

  test("special characters become underscore, runs collapsed", () => {
    // ! ( ) are legal raw in URLs; each maps to _ and the run collapses.
    expect(autoName("https://example.com/a!(b).pdf", null)).toBe("example.com_a_b_.pdf");
  });

  test("percent-encoded characters are sanitized as-is", () => {
    expect(autoName("https://example.com/my%20report.pdf", null)).toBe(
      "example.com_my_20report.pdf",
    );
  });

  test("IP hostname dots are not mistaken for an extension", () => {
    expect(autoName("http://127.0.0.1/no-ext", "application/json")).toBe(
      "127.0.0.1_no-ext.json",
    );
  });

  test("long stems are truncated to 150 chars before the extension", () => {
    const name = autoName(`https://example.com/${"x".repeat(300)}.pdf`, null);
    expect(name).toBe(`example.com_${"x".repeat(138)}.pdf`);
    expect(name.length).toBe(154);
  });
});

describe("resolveDownloadOptions", () => {
  test("built-ins only when nothing is given", () => {
    expect(resolveDownloadOptions({}, undefined)).toEqual({
      outputDir: "downloads",
      maxBytes: 50_000_000,
      numRetries: 3,
      timeoutMs: 120_000,
      userAgent: "pi-web-tools-web-download/1.0",
    });
  });

  test("call > config > built-in precedence", () => {
    const resolved = resolveDownloadOptions(
      { maxBytes: 1000 },
      { defaults: { outputDir: "dl", maxBytes: 1_000_000, numRetries: 1, timeoutMs: 300_000, userAgent: "x/1.0" } },
    );
    expect(resolved.outputDir).toBe("dl");
    expect(resolved.maxBytes).toBe(1000); // call wins
    expect(resolved.numRetries).toBe(1);
    expect(resolved.timeoutMs).toBe(300_000);
    expect(resolved.userAgent).toBe("x/1.0");
  });

  test("invalid config values fall back to built-ins with a warning", () => {
    const origWarn = console.warn;
    const warns: string[] = [];
    console.warn = (msg: unknown) => warns.push(String(msg));
    try {
      const resolved = resolveDownloadOptions(
        {},
        { defaults: { maxBytes: 0, numRetries: 99, outputDir: 42, userAgent: "" } },
      );
      expect(resolved.maxBytes).toBe(50_000_000);
      expect(resolved.numRetries).toBe(3);
      expect(resolved.outputDir).toBe("downloads");
      expect(resolved.userAgent).toBe("pi-web-tools-web-download/1.0");
      expect(warns).toHaveLength(4);
    } finally {
      console.warn = origWarn;
    }
  });
});

describe("summarizeDownloadResults", () => {
  test("counts successes, failures and retries", () => {
    const summary = summarizeDownloadResults([
      { url: "a", file: "a", bytes: 1, retry_count: 0 },
      { url: "b", error: "boom", retry_count: 2 },
      { url: "c", file: "c", bytes: 1, retry_count: 1 },
    ]);
    expect(summary).toEqual({ successCount: 2, failedCount: 1, totalRetries: 3 });
  });
});

describe("formatDownloadResults", () => {
  test("formats the report", () => {
    const items = ["https://example.com/files/report.pdf", "https://example.com/missing"];
    const text = formatDownloadResults(items, [
      {
        url: "https://example.com/files/report.pdf",
        finalUrl: "https://cdn.example.com/files/report.pdf",
        file: "downloads/example.com_files_report.pdf",
        bytes: 123456,
        contentType: "application/pdf",
        retry_count: 0,
      },
      { url: "https://example.com/missing", error: "HTTP 404 (not retried)", retry_count: 0 },
    ]);
    expect(text).toBe(
      [
        "== Web Download Results ==",
        "Total URLs: 2",
        "Successful: 1",
        "Failed: 1",
        "Total retries: 0",
        "",
        "--- Result 1 ---",
        "URL: https://example.com/files/report.pdf",
        "Final URL: https://cdn.example.com/files/report.pdf",
        "File: downloads/example.com_files_report.pdf",
        "Bytes: 123456",
        "Content-Type: application/pdf",
        "",
        "-".repeat(50),
        "",
        "--- Result 2 ---",
        "URL: https://example.com/missing",
        "Error: HTTP 404 (not retried)",
        "",
        "-".repeat(50),
        "",
      ].join("\n"),
    );
  });
});
