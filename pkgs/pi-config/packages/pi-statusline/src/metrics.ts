/**
 * Session metrics state machine for pi-statusline (plan §4).
 *
 * Pure data: everything operates on structural (duck-typed) shapes so the
 * logic is unit-testable without pi. The extension layer passes the real
 * ctx.sessionManager / ctx.getContextUsage() through.
 *
 * Usage totals mirror the built-in footer's accounting (pi 1.10.0 bundle):
 * assistant messages, `usage` entries, toolResult usage, and
 * compaction/branch_summary usage all count; the latest cache-hit rate comes
 * from the most recent assistant message (promptTokens = input + cacheRead +
 * cacheWrite). Totals are cached by (sessionId, leafId, modelKey)
 * — the built-in's cache-key idea — and rebuilt from the ACTIVE BRANCH
 * (docs/extensions.md § State Management: abandoned branches are alternate
 * histories and must not count).
 */

export interface UsageLike {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface BranchEntryLike {
  type: string;
  message?: { role?: string; usage?: Partial<UsageLike> };
  usage?: Partial<UsageLike>;
}

export interface SessionManagerLike {
  getBranch(): BranchEntryLike[];
  getSessionId(): string;
  getLeafId(): string;
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** cacheRead / promptTokens * 100 of the latest assistant message; undefined when unknown. */
  latestCacheHitRate: number | undefined;
  /**
   * True once at least one usage observation has been folded in (assistant
   * message, `usage` entry, toolResult, compaction, or branch_summary).
   * Distinguishes "no data yet" (footer shows `--` placeholders) from
   * "computed zero" (e.g. a fully-cached prompt with input=0).
   */
  hasUsage: boolean;
}

function addUsage(totals: { input: number; output: number; cacheRead: number; cacheWrite: number }, usage: Partial<UsageLike>): void {
  totals.input += usage.input ?? 0;
  totals.output += usage.output ?? 0;
  totals.cacheRead += usage.cacheRead ?? 0;
  totals.cacheWrite += usage.cacheWrite ?? 0;
}

export function computeUsageTotals(entries: BranchEntryLike[]): UsageTotals {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let latestCacheHitRate: number | undefined;
  let hasUsage = false;

  for (const entry of entries) {
    if (entry.type === "usage") {
      if (entry.usage) {
        addUsage(totals, entry.usage);
        hasUsage = true;
      }
    } else if (entry.type === "message") {
      const message = entry.message;
      if (!message) continue;
      if (message.role === "assistant" && message.usage) {
        addUsage(totals, message.usage);
        hasUsage = true;
        // Built-in parity: the LAST assistant message determines the cache
        // hit rate (undefined when its prompt tokens are zero).
        const promptTokens =
          (message.usage.input ?? 0) + (message.usage.cacheRead ?? 0) + (message.usage.cacheWrite ?? 0);
        latestCacheHitRate = promptTokens > 0
          ? ((message.usage.cacheRead ?? 0) / promptTokens) * 100
          : undefined;
      } else if (message.role === "toolResult" && message.usage) {
        addUsage(totals, message.usage);
        hasUsage = true;
      }
    } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
      addUsage(totals, entry.usage);
      hasUsage = true;
    }
  }

  return { ...totals, latestCacheHitRate, hasUsage };
}

/** Model identity used for cache invalidation when the context window changes. */
export function modelKey(model: { id?: string; contextWindow?: number } | undefined): string {
  if (!model) return "none";
  return `${model.id ?? "unknown"}|${model.contextWindow ?? 0}`;
}

/**
 * Cache key: sessionId + leafId + modelKey. The session is append-only, so
 * every persisted append (message_end), compaction, and branch switch moves
 * the leaf; the leaf alone is a sufficient invalidation trigger. (SessionManager
 * has no getEntryCount(); see docs/extensions.md § ctx.sessionManager.)
 */
export function cacheKey(
  sessionManager: Pick<SessionManagerLike, "getSessionId" | "getLeafId">,
  key: string,
): string {
  return `${sessionManager.getSessionId()}|${sessionManager.getLeafId()}|${key}`;
}

export interface RenderCache {
  key: string | undefined;
  totals: UsageTotals | undefined;
  context: import("./format.ts").ContextUsage | undefined;
}

export function createRenderCache(): RenderCache {
  return { key: undefined, totals: undefined, context: undefined };
}

/**
 * Cached usage totals + context snapshot, keyed by branch state. Rebuilt
 * whenever sessionId/leafId/modelKey change (message_end, compaction,
 * /tree, model switch); stable during streaming (built-in parity: context
 * freezes at the last persisted state until the next assistant usage).
 */
export function getRenderCache(
  cache: RenderCache,
  sessionManager: SessionManagerLike,
  key: string,
  contextUsage: import("./format.ts").ContextUsage | undefined,
): RenderCache {
  const fullKey = cacheKey(sessionManager, key);
  if (cache.key === fullKey && cache.totals !== undefined) return cache;
  return {
    key: fullKey,
    totals: computeUsageTotals(sessionManager.getBranch()),
    context: contextUsage,
  };
}
