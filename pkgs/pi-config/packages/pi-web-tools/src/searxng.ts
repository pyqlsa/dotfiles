/**
 * SearXNG search core. Query parameters, URL joining, and the condensed
 * output format match the legacy searxng_cli.py. Failures throw so the tool
 * layer reports them uniformly; the request has a timeout and is retried
 * per the shared policy (see http.retryBackoffMs).
 */

import {
  decodeBody,
  fetchErrorMessage,
  isRetryableStatus,
  retryBackoffMs,
  withTimeout,
  type FetchLike,
} from "./http.ts";
import {
  configNumber,
  configString,
  type LooseToolConfig,
} from "./config.ts";

export const SEARXNG_QUALIFIED_TOOL_NAME = "local:pi-web-tools:searxng_search";
export const DEFAULT_SEARXNG_UA = "pi-web-tools-searxng/1.0";
export const DEFAULT_SEARXNG_TIMEOUT_MS = 30_000;
export const DEFAULT_SEARXNG_NUM_RESULTS = 10;
export const DEFAULT_SEARXNG_NUM_RETRIES = 3;

export type SearxngSearchParams = {
  query: string;
  /** True: condensed readable list. False: raw JSON. */
  condense: boolean;
  numResults: number;
  userAgent: string;
  /** Total attempts. */
  numRetries: number;
};

/** Raw (unresolved) call arguments, as validated by the tool schema. */
export type SearxngSearchArgs = {
  query: string;
  condense?: boolean;
  numResults?: number;
  numRetries?: number;
  userAgent?: string;
};

export type SearxngSearchOptions = {
  /** SearXNG search endpoint, e.g. https://srx.example.com/search */
  baseUrl: string;
  /** Injectable for tests. Defaults to global fetch. */
  fetchImpl?: FetchLike;
  /** Per-request timeout. Default 30s. */
  timeoutMs?: number;
  /** Injectable sleep for backoff; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Merge the three option layers (call params > packageSettings defaults >
 * built-ins) into resolved SearxngSearchParams. Config values are validated
 * fail-soft (see config.ts); call params are trusted (schema-validated).
 */
export function resolveSearxngOptions(
  args: SearxngSearchArgs,
  cfg: LooseToolConfig | null | undefined,
): SearxngSearchParams {
  return {
    query: args.query,
    condense: args.condense ?? true,
    numResults:
      args.numResults ??
      configNumber(cfg, "numResults", DEFAULT_SEARXNG_NUM_RESULTS, { min: 1, max: 100 }),
    numRetries:
      args.numRetries ??
      configNumber(cfg, "numRetries", DEFAULT_SEARXNG_NUM_RETRIES, { min: 0, max: 10 }),
    userAgent: args.userAgent ?? configString(cfg, "userAgent", DEFAULT_SEARXNG_UA),
  };
}

type SearxngResultItem = {
  title?: string;
  url?: string;
  content?: string;
  [key: string]: unknown;
};

type SearxngResponse = {
  results?: SearxngResultItem[];
  [key: string]: unknown;
};

/** Build the request URL; baseUrl is the full search endpoint. */
export function buildSearxngUrl(
  baseUrl: string,
  query: string,
  numResults: number,
): string {
  const params: Record<string, string> = {
    q: query,
    format: "json",
    pageno: "1",
  };
  if (numResults > 0) {
    params["count"] = String(numResults);
  }
  return `${baseUrl}?${new URLSearchParams(params).toString()}`;
}

/**
 * Format one condensed result entry. The snippet is the SearXNG `content`
 * field; the ` - <snippet>` part is omitted when the engine returned none
 * (availability varies by engine).
 */
export function formatSearxngResult(
  index: number,
  result: SearxngResultItem,
): string {
  const title = result.title ?? "No title";
  const url = result.url ?? "";
  const snippet = (result.content ?? "").replace(/\n/g, " ").trim();
  const base = `${index}. [${title}](${url})`;
  return snippet === "" ? base : `${base} - ${snippet}`;
}

/**
 * Run a search and return the model-facing text.
 * Throws on network, HTTP, or parse failure; the message is safe to show as-is.
 *
 * Retries per the shared policy: 429/5xx/network errors are retried (429
 * waits 15s), other 4xx fail immediately, and exhausted retries report the
 * last error.
 */
export async function searchSearxng(
  params: SearxngSearchParams,
  opts: SearxngSearchOptions,
  signal?: AbortSignal,
): Promise<string> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SEARXNG_TIMEOUT_MS;
  const sleep = opts.sleep ?? defaultSleep;
  const url = buildSearxngUrl(opts.baseUrl, params.query, params.numResults);

  let res: Response | undefined;
  let lastError = "";
  let lastStatus: number | undefined;

  for (let attempt = 1; attempt <= params.numRetries; attempt++) {
    lastStatus = undefined;
    try {
      res = await fetchImpl(url, {
        headers: {
          "User-Agent": params.userAgent,
          Accept: "application/json",
        },
        signal: withTimeout(signal, timeoutMs),
      });
    } catch (err) {
      if (signal?.aborted) {
        throw new Error("Aborted");
      }
      lastError = fetchErrorMessage(err);
      res = undefined;
    }

    if (res) {
      if (res.status !== 200) {
        if (!isRetryableStatus(res.status)) {
          throw new Error(`Search failed with status ${res.status} (not retried)`);
        }
        lastError = `HTTP ${res.status}`;
        lastStatus = res.status;
        res = undefined;
      }
    }

    if (res !== undefined) break; // success
    if (attempt < params.numRetries) {
      await sleep(retryBackoffMs(attempt - 1, lastStatus));
    }
  }

  if (res === undefined) {
    throw new Error(`Search failed after ${params.numRetries} attempts: ${lastError}`);
  }

  let data: SearxngResponse;
  try {
    data = JSON.parse(decodeBody(new Uint8Array(await res.arrayBuffer()))) as SearxngResponse;
  } catch (err) {
    throw new Error(`Error: invalid JSON from SearXNG: ${(err as Error).message}`);
  }

  if (!params.condense) {
    // Instances may ignore the `count` request parameter; enforce
    // numResults on the results array client-side. Other top-level keys
    // (answers, suggestions, unresponsive_engines, ...) pass through.
    if (params.numResults > 0 && Array.isArray(data.results)) {
      data.results = data.results.slice(0, params.numResults);
    }
    return JSON.stringify(data, null, 2);
  }

  const results = (data.results ?? []).slice(
    0,
    params.numResults > 0 ? params.numResults : undefined,
  );
  if (results.length === 0) {
    return "No results found.";
  }
  return results.map((r, i) => formatSearxngResult(i + 1, r)).join("\n\n");
}
