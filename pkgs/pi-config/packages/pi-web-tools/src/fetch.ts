/**
 * Web fetch core: fetch pages, extract readable text (Markdown links),
 * return a window of it into context. Continuation is stateless: the
 * model resumes with the `offset` suggested by the truncation marker.
 * raw=true returns the raw body of a text content type instead of
 * extracted text (binary content types are rejected; use web_download).
 *
 * fetch manages Accept-Encoding/Connection itself; unlabeled gzip bodies
 * are handled by http.decodeBody().
 */

import {
  decodeBody,
  fetchErrorMessage,
  isRetryableStatus,
  retryBackoffMs,
  withTimeout,
  type FetchLike,
} from "./http.ts";
import { extractHtml, type LinkPolicy } from "./extract.ts";
import {
  configNumber,
  configString,
  resolveLinkPolicy,
  type LooseToolConfig,
} from "./config.ts";

export const WEB_FETCH_QUALIFIED_TOOL_NAME = "local:pi-web-tools:web_fetch";
export const DEFAULT_WEB_FETCH_UA = "pi-web-tools-web-fetch/1.0";
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_CHARS = 15_000;
export const DEFAULT_NUM_RETRIES = 3;

/** Minimum extracted length for a page to count as successful. */
export const MIN_MEANINGFUL_CHARS = 50;

/** Text-y application/* types beyond the text/* prefix. */
const TEXTUAL_APPLICATION_TYPES: ReadonlySet<string> = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/yaml",
  "application/x-yaml",
  "application/x-www-form-urlencoded",
]);

/**
 * True when a content type carries text: text/*, the +json/+xml
 * structured syntax suffixes (RFC 6839), a small list of text-y
 * application/* types, and a missing/empty label (unlabeled is not a
 * binary signal). All image/* is binary (including image/svg+xml, despite
 * its XML suffix); binary structured suffixes (cbor, proto) do not count.
 */
export function isTextualContentType(
  contentType: string | null | undefined,
): boolean {
  const base = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (base === "") return true;
  if (base.startsWith("image/")) return false;
  return (
    base.startsWith("text/") ||
    base.endsWith("+json") ||
    base.endsWith("+xml") ||
    TEXTUAL_APPLICATION_TYPES.has(base)
  );
}

/** Raw (unresolved) call arguments, as validated by the tool schema. */
export type FetchArgs = {
  numRetries?: number;
  maxChars?: number;
  /** Start character index into the full text. Default 0. */
  offset?: number;
  /**
   * Return the raw body instead of extracted text. Text content types only
   * (see isTextualContentType); binary types are rejected. Default false.
   */
  raw?: boolean;
  timeoutMs?: number;
  userAgent?: string;
};

export type FetchOptions = {
  /** Total attempts per URL. */
  numRetries: number;
  /** Maximum characters of text returned per page (per call window). */
  maxChars: number;
  /** Start character index into the full text. */
  offset: number;
  /** Raw HTML instead of extracted text. */
  raw: boolean;
  userAgent: string;
  /** Per-request timeout. Default 30s. */
  timeoutMs?: number;
  /** Anchor rendering for extracted text. */
  linkPolicy?: LinkPolicy;
  /** Injectable for tests. Defaults to global fetch. */
  fetchImpl?: FetchLike;
  /** Injectable sleep for backoff; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
};

export type FetchResult = {
  url: string;
  title?: string;
  text?: string;
  /** Full text length (extracted, or raw body) before offset/maxChars. */
  totalChars?: number;
  /** Raw mode only: response Content-Type ("" when the header is absent). */
  contentType?: string;
  error?: string;
  retry_count: number;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Merge the three option layers (call params > packageSettings defaults >
 * built-ins) into a ready-to-use FetchOptions. Config values are validated
 * fail-soft (see config.ts); call params are trusted (schema-validated).
 */
export function resolveFetchOptions(
  args: FetchArgs,
  cfg: LooseToolConfig | null | undefined,
): FetchOptions {
  return {
    numRetries:
      args.numRetries ??
      configNumber(cfg, "numRetries", DEFAULT_NUM_RETRIES, { min: 0, max: 10 }),
    maxChars:
      args.maxChars ?? configNumber(cfg, "maxChars", DEFAULT_MAX_CHARS, { min: 100 }),
    offset: args.offset ?? 0,
    raw: args.raw ?? false,
    timeoutMs:
      args.timeoutMs ??
      configNumber(cfg, "timeoutMs", DEFAULT_FETCH_TIMEOUT_MS, { min: 1 }),
    userAgent: args.userAgent ?? configString(cfg, "userAgent", DEFAULT_WEB_FETCH_UA),
    linkPolicy: resolveLinkPolicy(cfg),
  };
}

/**
 * The truncation marker line, appended after the returned slice when more
 * content remains beyond it.
 */
export function truncationMarker(
  windowChars: number,
  totalChars: number,
  offset: number,
): string {
  const next = offset + windowChars;
  const from = offset > 0 ? ` from offset ${offset}` : "";
  return `[TRUNCATED: ${windowChars} of ${totalChars} chars${from}; use offset=${next} to continue]`;
}

/**
 * Fetch and extract one URL, applying the retry policy. Never throws for
 * per-URL failures; returns a result with `error` set instead.
 */
export async function fetchOne(
  url: string,
  opts: FetchOptions,
  signal?: AbortSignal,
): Promise<FetchResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const sleep = opts.sleep ?? defaultSleep;
  const offset = Math.max(0, opts.offset | 0);
  let lastError = "";
  let lastStatus: number | undefined;

  for (let attempt = 1; attempt <= opts.numRetries; attempt++) {
    lastStatus = undefined;
    try {
      let res: Response;
      try {
        res = await fetchImpl(url, {
          headers: {
            "User-Agent": opts.userAgent,
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
          },
          signal: withTimeout(signal, timeoutMs),
        });
      } catch (err) {
        if (signal?.aborted) {
          return { url, error: "Aborted", retry_count: attempt - 1 };
        }
        throw new Error(fetchErrorMessage(err));
      }

      if (res.status !== 200) {
        if (!isRetryableStatus(res.status)) {
          // Definitive 4xx: retrying will not change the outcome.
          return {
            url,
            error: `HTTP ${res.status} (not retried)`,
            retry_count: attempt - 1,
          };
        }
        lastStatus = res.status;
        throw new Error(`HTTP ${res.status}`);
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (opts.raw) {
        if (!isTextualContentType(contentType)) {
          // Binary: retrying will not help; downloads are the binary path.
          return {
            url,
            error: `Non-text content type: ${contentType} (use web_download for binary payloads)`,
            retry_count: attempt - 1,
          };
        }
      } else if (!contentType.includes("text/html")) {
        // Not HTML: retrying will not help.
        return {
          url,
          error:
            `Non-HTML content type: ${contentType} ` +
            "(use raw=true for text content, or web_download for files)",
          retry_count: attempt - 1,
        };
      }

      const html = decodeBody(new Uint8Array(await res.arrayBuffer()));

      let title: string | undefined;
      let full: string;
      if (opts.raw) {
        full = html;
      } else {
        const extracted = extractHtml(html, url, opts.linkPolicy);
        title = extracted.title;
        full = extracted.text;
        if (full.length <= MIN_MEANINGFUL_CHARS) {
          throw new Error("No meaningful content extracted");
        }
      }

      if (offset >= full.length) {
        return {
          url,
          ...(title !== undefined ? { title } : {}),
          error: `Offset ${offset} exceeds content length ${full.length}`,
          retry_count: attempt - 1,
        };
      }

      const window = full.slice(offset, offset + opts.maxChars);
      const remaining = full.length - offset - window.length;
      const text =
        remaining > 0
          ? `${window}\n${truncationMarker(window.length, full.length, offset)}`
          : window;

      return {
        url,
        ...(title !== undefined ? { title } : {}),
        ...(opts.raw ? { contentType } : {}),
        text,
        totalChars: full.length,
        retry_count: attempt - 1,
      };
    } catch (err) {
      if (signal?.aborted) {
        return { url, error: "Aborted", retry_count: attempt - 1 };
      }
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt < opts.numRetries) {
        await sleep(retryBackoffMs(attempt - 1, lastStatus));
      }
    }
  }

  return {
    url,
    error: `Failed after ${opts.numRetries} attempts: ${lastError}`,
    retry_count: opts.numRetries,
  };
}

/** Fetch URLs sequentially; one result per URL, in order. */
export async function fetchUrls(
  urls: string[],
  opts: FetchOptions,
  signal?: AbortSignal,
): Promise<FetchResult[]> {
  const results: FetchResult[] = [];
  for (const url of urls) {
    if (signal?.aborted) {
      results.push({ url, error: "Aborted", retry_count: 0 });
      continue;
    }
    results.push(await fetchOne(url, opts, signal));
  }
  return results;
}

export type FetchSummary = {
  successCount: number;
  failedCount: number;
  totalRetries: number;
};

/** Aggregate stats over fetch results. */
export function summarizeFetchResults(results: FetchResult[]): FetchSummary {
  return {
    successCount: results.filter((r) => r.text).length,
    failedCount: results.filter((r) => r.error).length,
    totalRetries: results.reduce((sum, r) => sum + (r.retry_count || 0), 0),
  };
}

/** Format fetch results for the model. */
export function formatFetchResults(
  urls: string[],
  results: FetchResult[],
): string {
  const summary = summarizeFetchResults(results);

  const lines: string[] = [
    "== Web Fetch Results ==",
    `Total URLs: ${urls.length}`,
    `Successful: ${summary.successCount}`,
    `Failed: ${summary.failedCount}`,
    `Total retries: ${summary.totalRetries}`,
    "",
  ];

  for (const [i, result] of results.entries()) {
    lines.push(`--- Result ${i + 1} ---`);
    lines.push(`URL: ${result.url}`);

    if (result.contentType !== undefined) {
      lines.push(`Content-Type: ${result.contentType || "(none)"}`);
    }

    if (result.title) {
      lines.push(`Title: ${result.title}`);
    }

    if (result.retry_count > 0) {
      lines.push(`Retries: ${result.retry_count}`);
    }

    if (result.error) {
      lines.push(`Error: ${result.error}`);
    } else if (result.text) {
      lines.push("");
      lines.push("Content:");
      lines.push(result.text);
    }

    lines.push("");
    lines.push("-".repeat(50));
    lines.push("");
  }

  return lines.join("\n");
}
