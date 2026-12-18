/**
 * pi-web-tools extension: registers searxng_search, web_fetch and web_download.
 *
 * Thin layer over ../src (pi-free): pi imports, tool schemas, and result
 * plumbing live here; the core is tested directly in ../tests.
 *
 * Per-call parameters are optional everywhere; each tool resolves its
 * effective options as call param > packageSettings defaults > built-in
 * (see src/config.ts).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getPluginConfig } from "pi-config-utils";

import type { LooseToolConfig } from "../src/config.ts";
import {
  DEFAULT_SEARXNG_NUM_RETRIES,
  DEFAULT_SEARXNG_NUM_RESULTS,
  DEFAULT_SEARXNG_UA,
  SEARXNG_QUALIFIED_TOOL_NAME,
  resolveSearxngOptions,
  searchSearxng,
} from "../src/searxng.ts";
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_MAX_CHARS,
  DEFAULT_NUM_RETRIES,
  DEFAULT_WEB_FETCH_UA,
  WEB_FETCH_QUALIFIED_TOOL_NAME,
  fetchUrls,
  formatFetchResults,
  resolveFetchOptions,
  summarizeFetchResults,
} from "../src/fetch.ts";
import {
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_MAX_BYTES,
  DEFAULT_NUM_RETRIES as DEFAULT_DOWNLOAD_NUM_RETRIES,
  DEFAULT_OUTPUT_DIR,
  DEFAULT_WEB_DOWNLOAD_UA,
  WEB_DOWNLOAD_QUALIFIED_TOOL_NAME,
  downloadUrls,
  formatDownloadResults,
  resolveDownloadOptions,
  summarizeDownloadResults,
  type DownloadUrlItem,
} from "../src/download.ts";

const BROWSER_UA_EXAMPLE =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const errorMessage = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "searxng_search",
    label: "SearXNG Search",
    description: "Search the web using SearXNG",
    promptSnippet: "Search the web for information",
    promptGuidelines: [
      "Use searxng_search when you need up-to-date information from the internet.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "The search query" }),
      condense: Type.Optional(
        Type.Boolean({
          description:
            "If true, returns a condensed, readable list of results. If false, returns raw JSON.",
          default: true,
        }),
      ),
      numResults: Type.Optional(
        Type.Integer({
          description:
            `Number of results to return (default: ${DEFAULT_SEARXNG_NUM_RESULTS}, max: 100). Applies to both the condensed list and the raw results[] array.`,
          minimum: 1,
          maximum: 100,
          default: DEFAULT_SEARXNG_NUM_RESULTS,
        }),
      ),
      numRetries: Type.Optional(
        Type.Integer({
          description:
            `Total attempts (default: ${DEFAULT_SEARXNG_NUM_RETRIES}). Retries 429/5xx and network errors; other 4xx are not retried.`,
          minimum: 0,
          maximum: 10,
          default: DEFAULT_SEARXNG_NUM_RETRIES,
        }),
      ),
      userAgent: Type.Optional(
        Type.String({
          description: `User-Agent header to use (default: ${DEFAULT_SEARXNG_UA}). Some sites behave differently when using a browser-like (or more creative) User-Agent.`,
          examples: [BROWSER_UA_EXAMPLE, DEFAULT_SEARXNG_UA],
        }),
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const pluginConfig = await getPluginConfig<LooseToolConfig & { baseUrl?: string }>(
        "tools",
        SEARXNG_QUALIFIED_TOOL_NAME,
      );
      const baseUrl = pluginConfig?.baseUrl;

      if (!baseUrl) {
        return {
          content: [
            {
              type: "text",
              text:
                `Error: SearXNG base_url is not configured.\n` +
                `Please set it in your settings.json (under 'packageSettings.tools.${SEARXNG_QUALIFIED_TOOL_NAME}.baseUrl').`,
            },
          ],
          details: { error: "MISSING_CONFIG" },
        };
      }

      const resolved = resolveSearxngOptions(params, pluginConfig);

      onUpdate?.({
        content: [{ type: "text", text: `Searching for "${params.query}"...` }],
        details: {},
      });

      try {
        const text = await searchSearxng(resolved, { baseUrl }, signal);
        return {
          content: [{ type: "text", text }],
          details: {
            query: params.query,
            format: resolved.condense ? "condensed" : "json",
            base_url: baseUrl,
          },
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error during search: ${errorMessage(error)}` }],
          details: { error: errorMessage(error), base_url: baseUrl },
        };
      }
    },
  });

  pi.registerTool({
    name: "web_fetch",
    label: "Web Fetch",
    description:
      "Fetch URLs and return readable text (Markdown, links preserved) into context. HTML only. " +
      "raw=true returns the raw body for text content types (text/*, JSON, XML, YAML, +json/+xml); " +
      "binary content types are rejected — use web_download for them and for saving files to disk.",
    promptSnippet: "Fetch web pages as readable text",
    promptGuidelines: [
      "Use web_fetch to read web pages; text is Markdown with links preserved.",
      "When content is truncated, continue with the suggested offset instead of re-fetching.",
      "Use raw=true to read non-HTML text payloads (JSON, XML, plain text) into context; binary types need web_download.",
      "Use web_download to save a page or file to disk.",
    ],
    parameters: Type.Object({
      urls: Type.Array(
        Type.String({
          format: "uri",
          description: "A URL to fetch",
        }),
        {
          description: "List of URLs to fetch",
          minItems: 1,
          maxItems: 20,
        },
      ),
      numRetries: Type.Optional(
        Type.Integer({
          description:
            `Total attempts per URL (default: ${DEFAULT_NUM_RETRIES}). Retries 429/5xx and network errors; other 4xx are not retried.`,
          minimum: 0,
          maximum: 10,
          default: DEFAULT_NUM_RETRIES,
        }),
      ),
      maxChars: Type.Optional(
        Type.Integer({
          description: `Maximum characters of text returned per page (default: ${DEFAULT_MAX_CHARS})`,
          minimum: 100,
          default: DEFAULT_MAX_CHARS,
        }),
      ),
      offset: Type.Optional(
        Type.Integer({
          description:
            "Start character index into the page text, for continuing after a truncated result (default: 0)",
          minimum: 0,
          default: 0,
        }),
      ),
      raw: Type.Optional(
        Type.Boolean({
          description:
            "If true, returns the raw body instead of extracted text (text content types only; binary content types are rejected)",
          default: false,
        }),
      ),
      timeoutMs: Type.Optional(
        Type.Integer({
          description: `Per-request timeout in milliseconds (default: ${DEFAULT_FETCH_TIMEOUT_MS})`,
          minimum: 1,
          default: DEFAULT_FETCH_TIMEOUT_MS,
        }),
      ),
      userAgent: Type.Optional(
        Type.String({
          description: `User-Agent header to use (default: ${DEFAULT_WEB_FETCH_UA}). Some sites behave differently when using a browser-like (or more creative) User-Agent.`,
          examples: [BROWSER_UA_EXAMPLE, DEFAULT_WEB_FETCH_UA],
        }),
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const urls = params.urls;
      if (urls.length === 0) {
        return {
          content: [{ type: "text", text: "Error: No URLs provided." }],
          details: { error: "NO_URLS" },
        };
      }

      const pluginConfig = await getPluginConfig<LooseToolConfig>(
        "tools",
        WEB_FETCH_QUALIFIED_TOOL_NAME,
      );
      const resolved = resolveFetchOptions(params, pluginConfig);

      onUpdate?.({
        content: [
          {
            type: "text",
            text: `Fetching ${urls.length} URL(s) with up to ${resolved.numRetries} attempts each...`,
          },
        ],
        details: {},
      });

      try {
        const results = await fetchUrls(
          urls.map((u) => u.trim()),
          resolved,
          signal,
        );
        const summary = summarizeFetchResults(results);

        return {
          content: [{ type: "text", text: formatFetchResults(urls, results) }],
          details: {
            totalUrls: urls.length,
            ...summary,
            urls: urls.map((url, i) => ({
              url,
              success: !!results[i]?.text,
              totalChars: results[i]?.totalChars,
              error: results[i]?.error,
            })),
          },
        };
      } catch (error) {
        return {
          content: [
            { type: "text", text: `Error during web fetch: ${errorMessage(error)}` },
          ],
          details: { error: errorMessage(error) },
        };
      }
    },
  });

  pi.registerTool({
    name: "web_download",
    label: "Web Download",
    description:
      "Download URLs to files (any content type, e.g. HTML, PDF, images). Writes to " +
      `outputDir (default: ${DEFAULT_OUTPUT_DIR}/ under the working directory) and returns ` +
      "only a summary per URL (final URL, path, bytes, content type). " +
      "For reading page text into context, use web_fetch.",
    promptSnippet: "Download URLs to files",
    promptGuidelines: [
      "Use web_download to save files (PDFs, images, archives, large pages) to disk instead of pulling content into context.",
      "Name a downloaded file with the fileName field of a urls item; names are relative to outputDir.",
      "Check the summary: per-URL errors (HTTP, size cap, write failures) are reported there.",
    ],
    parameters: Type.Object({
      urls: Type.Array(
        Type.Union([
          Type.String({
            format: "uri",
            description: "A URL to download",
          }),
          Type.Object(
            {
              url: Type.String({ format: "uri", description: "A URL to download" }),
              fileName: Type.Optional(
                Type.String({
                  description:
                    "Name (relative to outputDir, nested paths allowed) to save the file as; omit to auto-name from the URL",
                }),
              ),
            },
            { description: "A URL to download with an explicit file name" },
          ),
        ]),
        {
          description: "List of URLs to download (optionally with per-URL file names)",
          minItems: 1,
          maxItems: 20,
        },
      ),
      outputDir: Type.Optional(
        Type.String({
          description: `Directory to write files to, relative to the working directory or absolute (default: ${DEFAULT_OUTPUT_DIR})`,
          default: DEFAULT_OUTPUT_DIR,
        }),
      ),
      maxBytes: Type.Optional(
        Type.Integer({
          description: `Maximum bytes to download per URL (default: ${DEFAULT_MAX_BYTES})`,
          minimum: 1,
          default: DEFAULT_MAX_BYTES,
        }),
      ),
      numRetries: Type.Optional(
        Type.Integer({
          description:
            `Total attempts per URL (default: ${DEFAULT_DOWNLOAD_NUM_RETRIES}). Retries 429/5xx and network errors; other 4xx are not retried.`,
          minimum: 0,
          maximum: 10,
          default: DEFAULT_DOWNLOAD_NUM_RETRIES,
        }),
      ),
      timeoutMs: Type.Optional(
        Type.Integer({
          description: `Per-request timeout in milliseconds (default: ${DEFAULT_DOWNLOAD_TIMEOUT_MS})`,
          minimum: 1,
          default: DEFAULT_DOWNLOAD_TIMEOUT_MS,
        }),
      ),
      userAgent: Type.Optional(
        Type.String({
          description: `User-Agent header to use (default: ${DEFAULT_WEB_DOWNLOAD_UA}). Some sites behave differently when using a browser-like (or more creative) User-Agent.`,
          examples: [BROWSER_UA_EXAMPLE, DEFAULT_WEB_DOWNLOAD_UA],
        }),
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const items: DownloadUrlItem[] = params.urls;
      if (items.length === 0) {
        return {
          content: [{ type: "text", text: "Error: No URLs provided." }],
          details: { error: "NO_URLS" },
        };
      }

      const pluginConfig = await getPluginConfig<LooseToolConfig>(
        "tools",
        WEB_DOWNLOAD_QUALIFIED_TOOL_NAME,
      );
      const resolved = resolveDownloadOptions(params, pluginConfig);

      onUpdate?.({
        content: [
          {
            type: "text",
            text: `Downloading ${items.length} URL(s) with up to ${resolved.numRetries} attempts each...`,
          },
        ],
        details: {},
      });

      try {
        const results = await downloadUrls(items, resolved, signal);
        const summary = summarizeDownloadResults(results);

        return {
          content: [{ type: "text", text: formatDownloadResults(items, results) }],
          details: {
            totalUrls: items.length,
            ...summary,
            urls: items.map((item, i) => ({
              url: typeof item === "string" ? item : item.url,
              success: !!results[i]?.file,
              file: results[i]?.file,
              bytes: results[i]?.bytes,
              error: results[i]?.error,
            })),
          },
        };
      } catch (error) {
        return {
          content: [
            { type: "text", text: `Error during download: ${errorMessage(error)}` },
          ],
          details: { error: errorMessage(error) },
        };
      }
    },
  });
}
