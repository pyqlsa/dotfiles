# pi-web-tools

Web search (SearXNG), web fetch, and web download tools for pi, running
in-process. Installed by Nix (`pkgs/pi-config`): the package tree,
`node_modules` included, is built into the store and bind-mounted into the
pi agent directory.

The pi extension (`extensions/index.ts`) only registers the tools; all
networking and HTML extraction lives in `src/` with no pi imports, so the
core is testable with `bun test` without pi installed.

## Tools

### `searxng_search`
- Parameters: `query`, `condense` (default `true`; `false` returns raw
  JSON), `numResults` (default 10, max 100; applies to the condensed list
  and to the raw `results[]` array — instances may ignore the `count`
  request parameter, so the raw array is trimmed client-side), `numRetries`
  (default 3, total attempts), `userAgent`.
- Requires `baseUrl` in the tool's `packageSettings` (see Configuration).
- Condensed lines are `N. [title](url) - snippet`; the snippet is the
  SearXNG result `content` field, and the ` - snippet` part is omitted
  when the engine returns none (availability varies by engine). Ranking
  varies with instance engine health; the raw output's
  `unresponsive_engines` shows which engines are failing.

### `web_fetch`
- Parameters: `urls` (1-20), `numRetries` (default 3, total attempts per
  URL), `maxChars` (default 15000), `offset` (default 0), `raw` (default
  `false`), `timeoutMs` (default 30000), `userAgent`.
- Default mode: HTML only. Extracted text is Markdown: eligible `<a>`
  elements become `[text](href)` (relative hrefs resolved against the page
  URL, `#fragment` stripped). Non-eligible links (other schemes, empty
  text, text == URL) render as plain text.
- `raw=true`: returns the raw body for text content types — `text/*`, the
  `+json`/`+xml` structured suffixes (RFC 6839), a small list of text-y
  `application/*` types (JSON, XML, JS/TS, YAML, form-urlencoded), and a
  missing/empty Content-Type (unlabeled is not a binary signal). Binary
  types (all `image/*` — including `image/svg+xml` —,
  `application/octet-stream`, archives, PDF, ...) fail with a hint to use
  `web_download`. Raw results carry a `Content-Type:` line (`(none)` when
  the header is absent).
- When the returned window is shorter than the full text, a marker is
  appended: `[TRUNCATED: N of M chars; use offset=X to continue]`. Resume
  with `offset: X` instead of re-fetching; the full length is also in the
  tool's `details`.
- An `offset` window is a character cut: it may split an inline Markdown
  token (e.g. a link) at the seam; content is never lost or duplicated.
- A page with fewer than 50 extracted characters (non-`raw`) counts as
  failed; `raw` skips extraction and this check.

### `web_download`
- Parameters: `urls` (1-20; each item is a URL string or
  `{ url, fileName? }` for a per-URL file name), `outputDir` (default
  `downloads`, relative to the working directory or absolute), `maxBytes`
  (default 50,000,000), `numRetries` (default 3), `timeoutMs` (default
  120000), `userAgent`.
- Any content type; bytes stream to disk and only a per-URL summary is
  returned (final URL, path, bytes, content type).
- File names: auto-named `<host>_<path>` (e.g.
  `example.com_files_report.pdf`, root pages `example.com_index.html`),
  extension from the path or a Content-Type map (pdf, jpg, png, gif, webp,
  svg, html, txt, json, xml, zip, gz, 7z); collisions suffixed `-1`, `-2`,
  ...; `fileName` overrides are relative to `outputDir` (nested paths
  created; absolute paths and `..` rejected).
- The `maxBytes` cap applies to the declared `Content-Length` and to the
  streamed body; an over-cap download is aborted and no partial file is
  left behind.

## Retry policy (all tools)
Retries 429/5xx and network errors: backoff 1s, 2s, 4s capped at 5s, 15s
for 429. Other 4xx (404, 405, 410, ...) are definitive and fail
immediately with `HTTP <code> (not retried)`. Non-`text/html` responses
(`web_fetch` default mode), non-text responses (`web_fetch` `raw` mode) and
over-cap downloads (`web_download`) are not retried.

## Configuration
`settings.json` -> `packageSettings.tools.<qualified tool name>`. Every
parameter is optional at call time; the effective value resolves as
call param > `defaults` below > built-in. Invalid config values warn and
fall back to the built-in.

```json
{
  "packageSettings": {
    "tools": {
      "local:pi-web-tools:searxng_search": {
        "baseUrl": "https://srx.example.com/search",
        "defaults": { "numResults": 8, "numRetries": 2, "userAgent": "my-agent/1.0" }
      },
      "local:pi-web-tools:web_fetch": {
        "defaults": { "maxChars": 20000, "timeoutMs": 45000 },
        "links": { "mode": "markdown", "schemes": ["http", "https"] }
      },
      "local:pi-web-tools:web_download": {
        "defaults": { "outputDir": "dl", "maxBytes": 104857600, "timeoutMs": 300000 }
      }
    }
  }
}
```

- `baseUrl` (searxng only, config-only): required; the tool returns an
  error message until set.
- `links` (web_fetch only): `mode` is `"markdown"` (default) or `"off"`
  (plain text, no link markup); `schemes` is the allowlist of link-eligible
  URL schemes (default `["http", "https"]`; empty array links nothing).
- `web_fetch` and `web_download` work with no config at all.

## Technical details
- Runtime: TypeScript on the Bun runtime pi executes in (`fetch`,
  `node:zlib`, `node:fs`, `node:path`); no Python, no subprocesses.
- HTML extraction: parse5. Drops `script`/`style`/`noscript`/`nav`/`footer`/
  `header`/`aside`/`iframe`/`object`/`embed`/`svg` subtrees and elements
  with ad/nav/sidebar-style class words; decodes entities; line breaks at
  block boundaries; punctuation-aware joining (no `", the"` artifacts).
- Compression: fetch decodes labeled gzip/deflate/br; unlabeled gzip bodies
  are handled by a magic-byte fallback (downloads are binary and skip this).
- Default User-Agents: `pi-web-tools-searxng/1.0`, `pi-web-tools-web-fetch/1.0`,
  `pi-web-tools-web-download/1.0`.
- Timeouts: 30s per request for search/fetch, 120s for downloads; the
  caller's abort signal stops in-flight work, including backoff waits.
- Downloads write only under `outputDir` after a clean, capped stream
  completes; the working directory is writable inside the jail.

## Development
See [`../../README.md`](../../README.md) for the workspace workflow (adding
dependencies, regenerating `bun.nix`, running tests).
