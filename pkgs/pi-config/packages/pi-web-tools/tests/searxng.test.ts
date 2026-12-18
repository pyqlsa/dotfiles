import { describe, expect, test } from "bun:test";

import {
  buildSearxngUrl,
  formatSearxngResult,
  resolveSearxngOptions,
  searchSearxng,
  type SearxngSearchParams,
} from "../src/searxng.ts";
import type { FetchLike } from "../src/http.ts";

const FIXTURE: Record<string, unknown> = {
  query: "nix bun",
  results: [
    {
      title: "Result One",
      url: "https://one.example.com",
      content: "First  snippet\nwith newline",
    },
    {
      title: "Result Two",
      url: "https://two.example.com",
      content: "Second snippet",
    },
    {
      url: "https://three.example.com",
      content: "Missing title field",
    },
  ],
  suggestions: ["nix", "bun"],
};

function jsonFetch(body: unknown, opts?: { status?: number }): FetchLike {
  return (async (_url: string, _init?: RequestInit) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status: opts?.status ?? 200,
      headers: { "Content-Type": "application/json" },
    })) as FetchLike;
}

function recordingFetch(
  body: unknown,
  statusFor?: (n: number) => number,
): {
  fetchImpl: FetchLike;
  calls: { url: string; init?: RequestInit }[];
} {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const status = statusFor ? statusFor(calls.length) : 200;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as FetchLike;
  return { fetchImpl, calls };
}

const baseParams: SearxngSearchParams = {
  query: "nix bun",
  condense: true,
  numResults: 10,
  userAgent: "test-agent/1.0",
  numRetries: 3,
};

const noSleep = async () => {};

describe("buildSearxngUrl", () => {
  test("appends query params after the base url", () => {
    expect(buildSearxngUrl("https://srx.example.com/search", "nix bun", 10)).toBe(
      "https://srx.example.com/search?q=nix+bun&format=json&pageno=1&count=10",
    );
  });

  test("encodes special characters", () => {
    const url = buildSearxngUrl("https://srx.example.com/search", "a & b=c", 5);
    expect(url).toContain("q=a+%26+b%3Dc");
  });
});

describe("formatSearxngResult", () => {
  test("formats an entry with title, url and snippet", () => {
    expect(
      formatSearxngResult(1, {
        title: "Result One",
        url: "https://one.example.com",
        content: "First  snippet\nwith newline",
      }),
    ).toBe("1. [Result One](https://one.example.com) - First  snippet with newline");
  });

  test("falls back to 'No title' and empty url", () => {
    expect(formatSearxngResult(3, { content: "hi" })).toBe("3. [No title]() - hi");
  });

  test("omits the ' - ' separator when the snippet is empty", () => {
    expect(
      formatSearxngResult(2, { title: "Result Two", url: "https://two.example.com" }),
    ).toBe("2. [Result Two](https://two.example.com)");
    expect(
      formatSearxngResult(4, {
        title: "Blank",
        url: "https://b.example.com",
        content: "   ",
      }),
    ).toBe("4. [Blank](https://b.example.com)");
  });
});

describe("searchSearxng (condensed)", () => {
  test("returns the condensed list, blank line between results", async () => {
    const text = await searchSearxng(baseParams, {
      baseUrl: "https://srx.example.com/search",
      fetchImpl: jsonFetch(FIXTURE),
    });
    expect(text).toBe(
      [
        "1. [Result One](https://one.example.com) - First  snippet with newline",
        "2. [Result Two](https://two.example.com) - Second snippet",
        "3. [No title](https://three.example.com) - Missing title field",
      ].join("\n\n"),
    );
  });

  test("sends the documented headers", async () => {
    const { fetchImpl, calls } = recordingFetch({ results: [] });
    await searchSearxng(baseParams, {
      baseUrl: "https://srx.example.com/search",
      fetchImpl,
    });
    expect(calls).toHaveLength(1);
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers["User-Agent"]).toBe("test-agent/1.0");
    expect(headers["Accept"]).toBe("application/json");
  });

  test("returns 'No results found.' for an empty result set", async () => {
    const text = await searchSearxng(baseParams, {
      baseUrl: "https://srx.example.com/search",
      fetchImpl: jsonFetch({ results: [] }),
    });
    expect(text).toBe("No results found.");
  });

  test("slices results to numResults", async () => {
    const text = await searchSearxng(
      { ...baseParams, numResults: 2 },
      { baseUrl: "https://srx.example.com/search", fetchImpl: jsonFetch(FIXTURE) },
    );
    expect(text).toContain("1. [Result One]");
    expect(text).toContain("2. [Result Two]");
    expect(text).not.toContain("three.example.com");
  });

  test("omits the snippet separator for empty snippets", async () => {
    const body = {
      results: [
        { title: "No Snip", url: "https://a.example.com" },
        { title: "Blank", url: "https://b.example.com", content: "  \n " },
        { title: "With", url: "https://c.example.com", content: "s" },
      ],
    };
    const text = await searchSearxng(baseParams, {
      baseUrl: "https://srx.example.com/search",
      fetchImpl: jsonFetch(body),
    });
    expect(text).toBe(
      [
        "1. [No Snip](https://a.example.com)",
        "2. [Blank](https://b.example.com)",
        "3. [With](https://c.example.com) - s",
      ].join("\n\n"),
    );
  });
});

describe("searchSearxng (raw json)", () => {
  test("returns pretty-printed raw JSON", async () => {
    const text = await searchSearxng(
      { ...baseParams, condense: false },
      { baseUrl: "https://srx.example.com/search", fetchImpl: jsonFetch(FIXTURE) },
    );
    expect(text).toBe(JSON.stringify(FIXTURE, null, 2));
  });

  test("is unchanged when numResults covers the whole payload", async () => {
    // FIXTURE has 3 results; baseParams numResults is 10.
    const text = await searchSearxng(
      { ...baseParams, condense: false },
      { baseUrl: "https://srx.example.com/search", fetchImpl: jsonFetch(FIXTURE) },
    );
    expect(JSON.parse(text).results).toHaveLength(3);
  });

  test("trims results[] to numResults, preserving other keys", async () => {
    const body = {
      query: "nix",
      results: [1, 2, 3, 4, 5].map((i) => ({
        title: `R${i}`,
        url: `https://r${i}.example.com`,
        content: `s${i}`,
      })),
      suggestions: ["nix"],
      unresponsive_engines: ["ddg"],
    };
    const text = await searchSearxng(
      { ...baseParams, condense: false, numResults: 2 },
      { baseUrl: "https://srx.example.com/search", fetchImpl: jsonFetch(body) },
    );
    const parsed = JSON.parse(text);
    expect(parsed.results).toEqual([
      { title: "R1", url: "https://r1.example.com", content: "s1" },
      { title: "R2", url: "https://r2.example.com", content: "s2" },
    ]);
    expect(parsed.suggestions).toEqual(["nix"]);
    expect(parsed.unresponsive_engines).toEqual(["ddg"]);
    expect(parsed.query).toBe("nix");
  });
});

describe("searchSearxng failures", () => {
  test("exhausts retries on 500 and reports the last error", async () => {
    const sleeps: number[] = [];
    await expect(
      searchSearxng({ ...baseParams, numRetries: 2 }, {
        baseUrl: "https://srx.example.com/search",
        fetchImpl: jsonFetch("nope", { status: 500 }),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    ).rejects.toThrow("Search failed after 2 attempts: HTTP 500");
    expect(sleeps).toEqual([1000]);
  });

  test("does not retry definitive 4xx (404)", async () => {
    const { fetchImpl, calls } = recordingFetch("nope", () => 404);
    await expect(
      searchSearxng({ ...baseParams, numRetries: 3 }, {
        baseUrl: "https://srx.example.com/search",
        fetchImpl,
        sleep: noSleep,
      }),
    ).rejects.toThrow("Search failed with status 404 (not retried)");
    expect(calls).toHaveLength(1);
  });

  test("waits 15s on 429, then succeeds on the retry", async () => {
    const sleeps: number[] = [];
    const { fetchImpl, calls } = recordingFetch(FIXTURE, (n) => (n === 1 ? 429 : 200));
    const text = await searchSearxng(baseParams, {
      baseUrl: "https://srx.example.com/search",
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([15_000]);
    expect(text).toContain("1. [Result One]");
  });

  test("exhausts retries on 429 with 15s waits", async () => {
    const sleeps: number[] = [];
    const { fetchImpl } = recordingFetch("nope", () => 429);
    await expect(
      searchSearxng({ ...baseParams, numRetries: 2 }, {
        baseUrl: "https://srx.example.com/search",
        fetchImpl,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    ).rejects.toThrow("Search failed after 2 attempts: HTTP 429");
    expect(sleeps).toEqual([15_000]);
  });

  test("retries 500 then succeeds on the second attempt", async () => {
    const sleeps: number[] = [];
    const { fetchImpl } = recordingFetch(FIXTURE, (n) => (n === 1 ? 500 : 200));
    const text = await searchSearxng({ ...baseParams, numRetries: 3 }, {
      baseUrl: "https://srx.example.com/search",
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(sleeps).toEqual([1000]);
    expect(text).toContain("1. [Result One]");
  });

  test("reports a friendly error on network failure", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("fetch failed");
    }) as FetchLike;
    await expect(
      searchSearxng({ ...baseParams, numRetries: 1 }, {
        baseUrl: "https://srx.example.com/search",
        fetchImpl,
        sleep: noSleep,
      }),
    ).rejects.toThrow("Search failed after 1 attempts: fetch failed");
  });

  test("reports a timeout when the request exceeds the limit", async () => {
    // A fetch that only resolves when its signal aborts.
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal;
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      });
      throw new Error("unreachable");
    }) as FetchLike;
    await expect(
      searchSearxng({ ...baseParams, numRetries: 1 }, {
        baseUrl: "https://srx.example.com/search",
        fetchImpl,
        timeoutMs: 20,
        sleep: noSleep,
      }),
    ).rejects.toThrow("Search failed after 1 attempts: timed out");
  });

  test("throws on invalid JSON", async () => {
    const fetchImpl = (async () =>
      new Response("<html>not json</html>", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as FetchLike;
    await expect(
      searchSearxng(baseParams, {
        baseUrl: "https://srx.example.com/search",
        fetchImpl,
      }),
    ).rejects.toThrow("invalid JSON from SearXNG");
  });

  test("surfaces caller aborts as 'Aborted'", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = (async () => {
      throw new Error("should not be reached");
    }) as FetchLike;
    await expect(
      searchSearxng(baseParams, {
        baseUrl: "https://srx.example.com/search",
        fetchImpl,
      }, controller.signal),
    ).rejects.toThrow("Aborted");
  });
});

describe("resolveSearxngOptions", () => {
  test("built-ins only when nothing is given", () => {
    expect(resolveSearxngOptions({ query: "q" }, undefined)).toEqual({
      query: "q",
      condense: true,
      numResults: 10,
      numRetries: 3,
      userAgent: "pi-web-tools-searxng/1.0",
    });
  });

  test("call > config > built-in precedence", () => {
    const resolved = resolveSearxngOptions(
      { query: "q", numResults: 5 },
      { defaults: { numResults: 8, numRetries: 1, userAgent: "x/1.0" } },
    );
    expect(resolved.numResults).toBe(5); // call wins
    expect(resolved.numRetries).toBe(1); // config
    expect(resolved.userAgent).toBe("x/1.0"); // config
    expect(resolved.condense).toBe(true); // built-in
  });

  test("invalid config values fall back to built-ins with a warning", () => {
    const origWarn = console.warn;
    const warns: string[] = [];
    console.warn = (msg: unknown) => warns.push(String(msg));
    try {
      const resolved = resolveSearxngOptions(
        { query: "q" },
        { defaults: { numResults: 0, numRetries: 99, userAgent: "" } },
      );
      expect(resolved.numResults).toBe(10);
      expect(resolved.numRetries).toBe(3);
      expect(resolved.userAgent).toBe("pi-web-tools-searxng/1.0");
      expect(warns).toHaveLength(3);
    } finally {
      console.warn = origWarn;
    }
  });
});
