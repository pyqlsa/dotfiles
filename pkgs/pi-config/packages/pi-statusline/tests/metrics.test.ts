import { describe, expect, test } from "bun:test";

import {
  cacheKey,
  computeUsageTotals,
  createRenderCache,
  getRenderCache,
  modelKey,
  type BranchEntryLike,
  type SessionManagerLike,
} from "../src/metrics.ts";

const assistant = (usage: Partial<BranchEntryLike["message"]>): BranchEntryLike => ({
  type: "message",
  message: { role: "assistant", usage },
});

describe("computeUsageTotals", () => {
  test("sums assistant message usage", () => {
    const entries: BranchEntryLike[] = [
      assistant({ input: 100, output: 10, cacheRead: 50, cacheWrite: 5 }),
      assistant({ input: 200, output: 20, cacheRead: 60, cacheWrite: 0 }),
    ];
    const totals = computeUsageTotals(entries);
    expect(totals.input).toBe(300);
    expect(totals.output).toBe(30);
    expect(totals.cacheRead).toBe(110);
    expect(totals.cacheWrite).toBe(5);
  });

  test("counts usage entries, toolResult usage, compaction and branch_summary usage", () => {
    const entries: BranchEntryLike[] = [
      { type: "usage", usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 } },
      { type: "message", message: { role: "toolResult", usage: { input: 0, output: 5, cacheRead: 0, cacheWrite: 0 } } },
      { type: "compaction", usage: { input: 1000, output: 50, cacheRead: 0, cacheWrite: 0 } },
      { type: "branch_summary", usage: { input: 500, output: 25, cacheRead: 0, cacheWrite: 0 } },
    ];
    const totals = computeUsageTotals(entries);
    expect(totals.input).toBe(1510);
    expect(totals.output).toBe(81);
  });

  test("latest cache hit rate comes from the LAST assistant message", () => {
    const entries: BranchEntryLike[] = [
      assistant({ input: 0, output: 1, cacheRead: 100, cacheWrite: 0 }), // 100% hit
      assistant({ input: 50, output: 1, cacheRead: 50, cacheWrite: 0 }), // 50% hit
    ];
    const totals = computeUsageTotals(entries);
    expect(totals.latestCacheHitRate).toBeCloseTo(50);
  });

  test("cache hit rate undefined when latest prompt tokens are zero", () => {
    const entries: BranchEntryLike[] = [
      assistant({ input: 0, output: 1, cacheRead: 100, cacheWrite: 0 }),
      assistant({ input: 0, output: 1, cacheRead: 0, cacheWrite: 0 }),
    ];
    expect(computeUsageTotals(entries).latestCacheHitRate).toBeUndefined();
  });

  test("ignores user messages and malformed entries", () => {
    const entries: BranchEntryLike[] = [
      { type: "message", message: { role: "user" } },
      { type: "message" },
      { type: "custom" },
      assistant({ input: 5, output: 1, cacheRead: 0, cacheWrite: 0 }),
    ];
    const totals = computeUsageTotals(entries);
    expect(totals.input).toBe(5);
  });

  test("missing usage fields count as zero", () => {
    const totals = computeUsageTotals([assistant({})]);
    expect(totals).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      latestCacheHitRate: undefined,
      hasUsage: true, // a usage object was observed (all fields zero)
    });
  });

  test("hasUsage is false until a usage observation exists", () => {
    // Fresh session: only a user message persisted.
    const totals = computeUsageTotals([{ type: "message", message: { role: "user" } }]);
    expect(totals.hasUsage).toBe(false);
    expect(totals.input).toBe(0);
    expect(totals.output).toBe(0);
  });

  test("hasUsage is true for usage entries without assistant messages", () => {
    const totals = computeUsageTotals([
      { type: "usage", usage: { input: 0, output: 0, cacheRead: 100, cacheWrite: 0 } },
    ]);
    expect(totals.hasUsage).toBe(true);
    expect(totals.cacheRead).toBe(100);
  });
});

describe("modelKey / cacheKey", () => {
  test("modelKey includes id and context window", () => {
    expect(modelKey({ id: "m", contextWindow: 1000 })).toBe("m|1000");
    expect(modelKey(undefined)).toBe("none");
  });

  test("cacheKey combines session state and model key", () => {
    const sm = { getSessionId: () => "s", getLeafId: () => "l" };
    expect(cacheKey(sm, "m|1000")).toBe("s|l|m|1000");
  });
});

describe("getRenderCache", () => {
  function fakeSessionManager(entries: BranchEntryLike[], leafId = "leaf-1"): SessionManagerLike {
    return {
      getBranch: () => entries,
      getSessionId: () => "session-1",
      getLeafId: () => leafId,
    };
  }

  const context = { tokens: 1000, contextWindow: 100000, percent: 1 };

  test("computes and caches totals + context", () => {
    let calls = 0;
    const sm: SessionManagerLike = {
      getBranch: () => {
        calls++;
        return [assistant({ input: 10, output: 1, cacheRead: 0, cacheWrite: 0 })];
      },
      getSessionId: () => "s",
      getLeafId: () => "l",
    };
    let cache = createRenderCache();
    cache = getRenderCache(cache, sm, "m|1", context);
    cache = getRenderCache(cache, sm, "m|1", context);
    expect(calls).toBe(1); // second call served from cache
    expect(cache.totals?.input).toBe(10);
    expect(cache.context).toBe(context);
  });

  test("invalidates when a message is persisted (leaf moves)", () => {
    let calls = 0;
    // Append-only session: persisting a message moves the leaf.
    const makeSm = (leaf: string, count: number): SessionManagerLike => ({
      getBranch: () => {
        calls++;
        return Array.from({ length: count }, () => assistant({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }));
      },
      getSessionId: () => "s",
      getLeafId: () => leaf,
    });
    let cache = createRenderCache();
    cache = getRenderCache(cache, makeSm("leaf-1", 1), "m|1", context);
    cache = getRenderCache(cache, makeSm("leaf-2", 2), "m|1", context);
    expect(calls).toBe(2);
    expect(cache.totals?.input).toBe(2);
  });

  test("invalidates when the model changes", () => {
    let calls = 0;
    const sm: SessionManagerLike = {
      getBranch: () => {
        calls++;
        return [assistant({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 })];
      },
      getSessionId: () => "s",
      getLeafId: () => "l",
    };
    let cache = createRenderCache();
    cache = getRenderCache(cache, sm, "m1|100", context);
    cache = getRenderCache(cache, sm, "m2|200", context);
    expect(calls).toBe(2);
  });

  test("invalidates when the leaf changes (branch switch)", () => {
    let calls = 0;
    const makeSm = (leaf: string): SessionManagerLike => ({
      getBranch: () => {
        calls++;
        return [assistant({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0 })];
      },
      getSessionId: () => "s",
      getLeafId: () => leaf,
    });
    let cache = createRenderCache();
    cache = getRenderCache(cache, makeSm("leaf-a"), "m|1", context);
    cache = getRenderCache(cache, makeSm("leaf-b"), "m|1", context);
    expect(calls).toBe(2);
  });
});
