/**
 * Web download core: stream URLs to disk with a byte cap and return only a
 * summary; the file itself stays out of context. Any content type is
 * accepted; binary bytes are written as-is (no decodeBody).
 *
 * The streaming cap is required, not optional: chunked responses may lack
 * Content-Length. Under Bun, aborting the fetch while iterating res.body
 * makes the for-await loop re-throw AbortError, so the loop is wrapped and
 * only the cap-induced abort is swallowed.
 */

import { access, mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import {
  fetchErrorMessage,
  isRetryableStatus,
  retryBackoffMs,
  type FetchLike,
} from "./http.ts";
import {
  configNumber,
  configString,
  type LooseToolConfig,
} from "./config.ts";

export const WEB_DOWNLOAD_QUALIFIED_TOOL_NAME = "local:pi-web-tools:web_download";
export const DEFAULT_WEB_DOWNLOAD_UA = "pi-web-tools-web-download/1.0";
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_BYTES = 50_000_000;
export const DEFAULT_NUM_RETRIES = 3;
export const DEFAULT_OUTPUT_DIR = "downloads";

/** Auto-named stems are truncated to this many chars (before the extension). */
const MAX_NAME_CHARS = 150;

/** Content-Type -> extension for auto-names when the path has no extension. */
const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
  "application/pdf": ".pdf",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "application/json": ".json",
  "application/xml": ".xml",
  "text/xml": ".xml",
  "application/zip": ".zip",
  "application/gzip": ".gz",
  "application/x-gzip": ".gz",
  "application/x-7z-compressed": ".7z",
  "text/html": ".html",
  "text/plain": ".txt",
  "image/svg+xml": ".svg",
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** One urls[] entry: a plain URL, or a URL with a per-URL file name. */
export type DownloadUrlItem = string | { url: string; fileName?: string };

/** Raw (unresolved) call arguments, as validated by the tool schema. */
export type DownloadArgs = {
  outputDir?: string;
  maxBytes?: number;
  numRetries?: number;
  timeoutMs?: number;
  userAgent?: string;
};

export type DownloadOptions = {
  /** Where files go; relative to cwd or absolute. Created if missing. */
  outputDir: string;
  /** Maximum bytes per download (streaming cap). */
  maxBytes: number;
  /** Total attempts per URL. */
  numRetries: number;
  /** Per-request timeout. */
  timeoutMs: number;
  userAgent: string;
  /** Injectable for tests. Defaults to global fetch. */
  fetchImpl?: FetchLike;
  /** Injectable sleep for backoff; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
};

export type DownloadResult = {
  url: string;
  finalUrl?: string;
  /** Path of the written file (relative to cwd when outputDir was). */
  file?: string;
  bytes?: number;
  contentType?: string;
  error?: string;
  retry_count: number;
};

/**
 * Merge the three option layers (call params > packageSettings defaults >
 * built-ins) into a ready-to-use DownloadOptions. Config values are
 * validated fail-soft (see config.ts); call params are trusted
 * (schema-validated).
 */
export function resolveDownloadOptions(
  args: DownloadArgs,
  cfg: LooseToolConfig | null | undefined,
): DownloadOptions {
  return {
    outputDir: args.outputDir ?? configString(cfg, "outputDir", DEFAULT_OUTPUT_DIR),
    maxBytes: args.maxBytes ?? configNumber(cfg, "maxBytes", DEFAULT_MAX_BYTES, { min: 1 }),
    numRetries:
      args.numRetries ??
      configNumber(cfg, "numRetries", DEFAULT_NUM_RETRIES, { min: 0, max: 10 }),
    timeoutMs:
      args.timeoutMs ??
      configNumber(cfg, "timeoutMs", DEFAULT_DOWNLOAD_TIMEOUT_MS, { min: 1 }),
    userAgent: args.userAgent ?? configString(cfg, "userAgent", DEFAULT_WEB_DOWNLOAD_UA),
  };
}

/** Replace every char outside [A-Za-z0-9._-] with _, collapsing runs. */
function sanitizeNamePart(s: string): string {
  let out = "";
  for (const ch of s) {
    out += /[A-Za-z0-9._-]/.test(ch) ? ch : "_";
  }
  return out.replace(/_{2,}/g, "_");
}

/**
 * Auto-name: `<host>_<sanitized path>`, e.g.
 * https://example.com/files/report.pdf -> example.com_files_report.pdf.
 * The extension comes from the last path segment when present (so IP
 * hostname dots are never mistaken for it), else the Content-Type map;
 * the stem is truncated to MAX_NAME_CHARS before the extension.
 */
export function autoName(finalUrl: string, contentType: string | null): string {
  const u = new URL(finalUrl);
  const host = sanitizeNamePart(u.hostname);
  const rawPath = u.pathname === "/" ? "" : u.pathname.replace(/^\//, "");
  // Sanitization is a 1:1 char mapping, so the extension position found in
  // the raw last path segment holds in the sanitized name.
  const lastSeg = rawPath === "" ? "" : rawPath.split("/").pop()!;
  const dot = lastSeg.lastIndexOf(".");
  const pathHasExt = dot > 0 && !lastSeg.endsWith(".");
  const pathPart = rawPath === "" ? "index" : sanitizeNamePart(rawPath);
  let stem = `${host}_${pathPart}`.replace(/_{2,}/g, "_");
  let ext = "";
  if (pathHasExt) {
    ext = sanitizeNamePart(lastSeg).slice(dot);
    stem = stem.slice(0, stem.length - ext.length);
  } else {
    const ct = (contentType ?? "").split(";")[0].trim().toLowerCase();
    ext = CONTENT_TYPE_EXTENSIONS[ct] ?? "";
  }
  return `${stem.slice(0, MAX_NAME_CHARS)}${ext}`;
}

/**
 * Validate a per-URL fileName override. Returns an error message, or
 * undefined when the name is acceptable (or absent, which means auto-name).
 * Names are relative to outputDir; absolute paths and .. segments are
 * rejected before any fetch.
 */
export function fileNameError(fileName: string | undefined): string | undefined {
  if (fileName === undefined || fileName === "") return undefined;
  if (isAbsolute(fileName)) {
    return `Invalid fileName (must be relative to outputDir): ${fileName}`;
  }
  if (fileName.split(/[\\/]/).some((seg) => seg === "..")) {
    return `Invalid fileName (must not contain ..): ${fileName}`;
  }
  return undefined;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * A name that is neither used earlier in this batch nor already on disk;
 * collisions get a -1, -2, ... suffix before the extension.
 */
async function findUniqueName(
  absDir: string,
  base: string,
  used: Set<string>,
): Promise<string> {
  const dot = base.lastIndexOf(".");
  const hasExt = dot > 0 && !base.endsWith(".");
  const stem = hasExt ? base.slice(0, dot) : base;
  const ext = hasExt ? base.slice(dot) : "";
  let candidate = base;
  let i = 1;
  for (;;) {
    if (!used.has(candidate) && !(await pathExists(join(absDir, candidate)))) {
      used.add(candidate);
      return candidate;
    }
    candidate = `${stem}-${i}${ext}`;
    i += 1;
  }
}

/**
 * Download one URL to a file, applying the retry policy and the byte cap.
 * Never throws for per-URL failures; returns a result with `error` set
 * instead. A file is written only after a clean, capped stream completes —
 * no partial files are left behind.
 */
export async function downloadOne(
  item: DownloadUrlItem,
  opts: DownloadOptions,
  signal?: AbortSignal,
  usedNames?: Set<string>,
): Promise<DownloadResult> {
  const url = typeof item === "string" ? item : item.url;
  const override = typeof item === "string" ? undefined : item.fileName;

  const invalidName = fileNameError(override);
  if (invalidName) {
    return { url, error: invalidName, retry_count: 0 };
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;

  const absDir = isAbsolute(opts.outputDir)
    ? opts.outputDir
    : join(process.cwd(), opts.outputDir);
  try {
    await mkdir(absDir, { recursive: true });
  } catch (err) {
    return {
      url,
      error: `Cannot create outputDir: ${(err as Error).message}`,
      retry_count: 0,
    };
  }

  let lastError = "";
  let lastStatus: number | undefined;

  for (let attempt = 1; attempt <= opts.numRetries; attempt++) {
    lastStatus = undefined;

    // Fresh per attempt: a cap-induced abort must not leak into a retry.
    const ac = new AbortController();
    if (signal) {
      signal.addEventListener("abort", () => ac.abort(), { once: true });
    }
    const timeout = AbortSignal.timeout(opts.timeoutMs);
    const reqSignal = signal
      ? AbortSignal.any([ac.signal, signal, timeout])
      : AbortSignal.any([ac.signal, timeout]);

    let res: Response | undefined;
    try {
      res = await fetchImpl(url, {
        headers: { "User-Agent": opts.userAgent, Accept: "*/*" },
        signal: reqSignal,
      });
    } catch (err) {
      if (signal?.aborted) {
        return { url, error: "Aborted", retry_count: attempt - 1 };
      }
      lastError = fetchErrorMessage(err);
    }

    if (res) {
      if (res.status !== 200) {
        if (!isRetryableStatus(res.status)) {
          return {
            url,
            finalUrl: res.url || undefined,
            error: `HTTP ${res.status} (not retried)`,
            retry_count: attempt - 1,
          };
        }
        lastError = `HTTP ${res.status}`;
        lastStatus = res.status;
        res = undefined;
      }
    }

    if (res) {
      // Declared size already over the cap: no download, no retry.
      const declared = Number(res.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > opts.maxBytes) {
        return {
          url,
          finalUrl: res.url || undefined,
          error: `Content-Length ${declared} exceeds maxBytes ${opts.maxBytes}`,
          retry_count: attempt - 1,
        };
      }
    }

    if (res) {
      const chunks: Uint8Array[] = [];
      let received = 0;
      let capped = false;
      try {
        const body = res.body;
        if (body) {
          for await (const chunk of body) {
            const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            received += u8.byteLength;
            if (received > opts.maxBytes) {
              capped = true;
              ac.abort();
              break;
            }
            chunks.push(u8);
          }
        }
      } catch {
        if (!capped) {
          if (signal?.aborted) {
            return {
              url,
              finalUrl: res.url || undefined,
              error: "Aborted",
              retry_count: attempt - 1,
            };
          }
          lastError = "mid-stream failure";
          res = undefined;
        }
      }

      if (capped) {
        return {
          url,
          finalUrl: res.url || undefined,
          error: `Aborted download: exceeds maxBytes ${opts.maxBytes}`,
          retry_count: attempt - 1,
        };
      }

      if (res !== undefined) {
        const contentType = res.headers.get("content-type") ?? "";
        const base =
          override && override !== "" ? override : autoName(res.url || url, contentType);
        try {
          const name = await findUniqueName(absDir, base, usedNames ?? new Set());
          const absFile = join(absDir, name);
          // fileName overrides may carry nested paths: create the parent.
          await mkdir(join(absFile, ".."), { recursive: true });
          const filePath = join(opts.outputDir, name);
          await writeFile(absFile, Buffer.concat(chunks.map((c) => Buffer.from(c))));
          return {
            url,
            finalUrl: res.url || undefined,
            file: filePath,
            bytes: received,
            ...(contentType ? { contentType } : {}),
            retry_count: attempt - 1,
          };
        } catch (err) {
          return {
            url,
            finalUrl: res.url || undefined,
            error: `Error writing file: ${(err as Error).message}`,
            retry_count: attempt - 1,
          };
        }
      }
    }

    if (attempt < opts.numRetries) {
      await sleep(retryBackoffMs(attempt - 1, lastStatus));
    }
  }

  return {
    url,
    error: `Failed after ${opts.numRetries} attempts: ${lastError}`,
    retry_count: opts.numRetries,
  };
}

/** Download URL items sequentially; one result per item, in order. */
export async function downloadUrls(
  items: DownloadUrlItem[],
  opts: DownloadOptions,
  signal?: AbortSignal,
): Promise<DownloadResult[]> {
  const results: DownloadResult[] = [];
  const usedNames = new Set<string>();
  for (const item of items) {
    const url = typeof item === "string" ? item : item.url;
    if (signal?.aborted) {
      results.push({ url, error: "Aborted", retry_count: 0 });
      continue;
    }
    results.push(await downloadOne(item, opts, signal, usedNames));
  }
  return results;
}

export type DownloadSummary = {
  successCount: number;
  failedCount: number;
  totalRetries: number;
};

/** Aggregate stats over download results. */
export function summarizeDownloadResults(results: DownloadResult[]): DownloadSummary {
  return {
    successCount: results.filter((r) => r.file).length,
    failedCount: results.filter((r) => r.error).length,
    totalRetries: results.reduce((sum, r) => sum + (r.retry_count || 0), 0),
  };
}

/** Format download results for the model (summary only — no file content). */
export function formatDownloadResults(
  items: DownloadUrlItem[],
  results: DownloadResult[],
): string {
  const summary = summarizeDownloadResults(results);

  const lines: string[] = [
    "== Web Download Results ==",
    `Total URLs: ${items.length}`,
    `Successful: ${summary.successCount}`,
    `Failed: ${summary.failedCount}`,
    `Total retries: ${summary.totalRetries}`,
    "",
  ];

  for (const [i, result] of results.entries()) {
    lines.push(`--- Result ${i + 1} ---`);
    lines.push(`URL: ${result.url}`);

    if (result.finalUrl && result.finalUrl !== result.url) {
      lines.push(`Final URL: ${result.finalUrl}`);
    }

    if (result.retry_count > 0) {
      lines.push(`Retries: ${result.retry_count}`);
    }

    if (result.error) {
      lines.push(`Error: ${result.error}`);
    } else if (result.file) {
      lines.push(`File: ${result.file}`);
      lines.push(`Bytes: ${result.bytes}`);
      if (result.contentType) {
        lines.push(`Content-Type: ${result.contentType}`);
      }
    }

    lines.push("");
    lines.push("-".repeat(50));
    lines.push("");
  }

  return lines.join("\n");
}
