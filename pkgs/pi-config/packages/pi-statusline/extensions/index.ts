/**
 * pi-statusline extension: replaces pi's built-in interactive footer with a
 * custom two-line status line (plan: plans/pi-statusline-plan.md).
 *
 * Line 1: cwd (branch) • session name
 * Line 2: session stats, context bar/percent/tokens, compaction, tokens/sec
 *         (left) ... (provider) model • effort (right)
 * Extension statuses from other extensions are appended below, mirroring
 * the built-in footer.
 *
 * Thin layer over ../src (pi-free): all metrics/formatting/layout live in
 * src/ and are unit-tested directly in ../tests. This file only wires pi
 * events, mounts the footer component, applies theme colors, and guards
 * mode/lifecycle (plan §3.1).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

import { DEFAULT_OPTIONS, loadOptions, type StatuslineOptions } from "../src/config.ts";
import {
  formatCacheStats,
  formatCompactionSegment,
  formatContextSegments,
  formatLocationSegments,
  formatModelSegments,
  formatTokenTotals,
  formatTpsSegment,
  sanitizeStatusText,
  type CompactionSettings,
  type ContextUsage,
} from "../src/format.ts";
import { layoutStatsLine, type Segment, type ThemeColor } from "../src/layout.ts";
import {
  createRenderCache,
  getRenderCache,
  modelKey,
  type RenderCache,
} from "../src/metrics.ts";
import {
  addLiveDelta,
  createSpeedState,
  finishResponse,
  getSpeedSnapshot,
  liveSnapshot,
  startResponse,
  type SpeedState,
} from "../src/speed.ts";

/** Render throttle for streaming updates (statusline-pi pattern, plan §3.1). */
const SPEED_RENDER_THROTTLE_MS = 250;
/** TTL for the compaction-settings cache (pi.getSettings() clones; R5). */
const COMPACTION_SETTINGS_TTL_MS = 2000;
/** Context bar width in cells. */
const BAR_WIDTH = 20;

interface CompactionCache {
  value: CompactionSettings | undefined;
  expiresAt: number;
}

interface StreamingAssistantLike {
  role: string;
  usage?: { output?: number };
  content?: Array<{ type: string; text?: string; thinking?: string; arguments?: unknown }>;
  stopReason?: string;
}

interface StreamEventLike {
  type: string;
  delta?: string;
}

export default function (pi: ExtensionAPI) {
  let options: StatuslineOptions = DEFAULT_OPTIONS;
  /** Session-only override from /statusline; undefined follows options.enabled (Q15). */
  let sessionEnabled: boolean | undefined;

  let speedState: SpeedState = createSpeedState();
  let renderCache: RenderCache = createRenderCache();
  let compactionCache: CompactionCache = { value: undefined, expiresAt: 0 };

  let footerVersion = 0;
  let renderRequested: (() => void) | undefined;
  let renderGeneration = 0;
  let lastSpeedRender = 0;
  let mounted = false;

  const bumpVersion = (): void => {
    footerVersion += 1;
  };

  const requestRender = (): void => {
    renderRequested?.();
  };

  const requestThrottledRender = (): void => {
    const now = Date.now();
    if (now - lastSpeedRender < SPEED_RENDER_THROTTLE_MS) return;
    lastSpeedRender = now;
    bumpVersion();
    requestRender();
  };

  const effectiveEnabled = (): boolean => sessionEnabled ?? options.enabled;

  function getCompactionSettings(): CompactionSettings {
    const now = Date.now();
    if (compactionCache.value !== undefined && now < compactionCache.expiresAt) {
      return compactionCache.value;
    }
    let value: CompactionSettings = { enabled: true, reserveTokens: undefined, keepRecentTokens: undefined };
    try {
      const settings = pi.getSettings() as { compaction?: Record<string, unknown> } | undefined;
      const compaction = settings?.compaction;
      if (compaction !== null && typeof compaction === "object") {
        value = {
          enabled: compaction.enabled !== false,
          reserveTokens: typeof compaction.reserveTokens === "number" ? compaction.reserveTokens : undefined,
          keepRecentTokens:
            typeof compaction.keepRecentTokens === "number" ? compaction.keepRecentTokens : undefined,
        };
      }
    } catch {
      // Fail-soft: keep defaults (built-in footer defaults to enabled).
    }
    compactionCache = { value, expiresAt: now + COMPACTION_SETTINGS_TTL_MS };
    return value;
  }

  function renderFooterLines(
    ctx: ExtensionContext,
    theme: { fg: (color: string, text: string) => string },
    footerData: {
      getGitBranch?: () => string | null;
      getExtensionStatuses?: () => Map<string, string>;
      getAvailableProviderCount?: () => number;
    },
    width: number,
  ): string[] {
    const mKey = modelKey(ctx.model);
    const contextUsage: ContextUsage | undefined = ctx.getContextUsage?.();
    renderCache = getRenderCache(renderCache, ctx.sessionManager, mKey, contextUsage);
    const totals = renderCache.totals!;

    // Line 1: cwd (branch) • session name
    const branch = footerData.getGitBranch?.() ?? null;
    const sessionName = ctx.sessionManager.getSessionName?.();
    const location = formatLocationSegments(ctx.cwd, process.env.HOME, branch, sessionName, {
      showSessionName: options.showSessionName,
    });
    const line1 = truncateToWidth(theme.fg("dim", location.text), width, theme.fg("dim", "..."));

    // Line 2 left: stats -> context -> compaction -> tps (committed order).
    // Every enabled section is always rendered; stats without enough data
    // yet show `--` placeholders (tps convention) instead of omitting the
    // segment — no jarring appear/disappear between turns.
    const left: Segment[] = [];
    if (options.showTokenTotals) {
      left.push(formatTokenTotals(totals.input, totals.output, totals.hasUsage));
    }
    if (options.showCacheHit) {
      // Built-in parity: cache reads/writes + hit rate in one section.
      left.push(
        formatCacheStats(totals.cacheRead, totals.cacheWrite, totals.latestCacheHitRate, totals.hasUsage),
      );
    }
    // Defensive: getContextUsage() is undefined only in pathological states;
    // render the post-compaction-style placeholder against the model window.
    const contextSegs: ContextUsage = renderCache.context ?? {
      tokens: null,
      contextWindow: ctx.model?.contextWindow ?? 0,
      percent: null,
    };
    left.push(...formatContextSegments(contextSegs, { showBar: options.showContextBar, barWidth: BAR_WIDTH }));
    left.push(formatCompactionSegment(getCompactionSettings(), options.showCompactionReserves));
    if (options.showTps) {
      left.push(
        formatTpsSegment(getSpeedSnapshot(speedState.completed, liveSnapshot(speedState, Date.now()))),
      );
    }

    // Line 2 right: (provider) model • effort (provider only with >1 provider, built-in rule).
    const providerCount = footerData.getAvailableProviderCount?.() ?? 0;
    const thinkingLevel = pi.getThinkingLevel?.();
    const right = formatModelSegments(ctx.model, thinkingLevel, { showProvider: providerCount > 1 });

    const spans = layoutStatsLine(left, right, width);
    const styledLeft = spans
      .map((span) => (span.color ? theme.fg(span.color as ThemeColor, span.text) : span.text))
      .join("");
    const line2 = truncateToWidth(styledLeft, width);

    const lines = [line1, line2];

    // Extension statuses from other extensions (built-in parity).
    const statuses = footerData.getExtensionStatuses?.();
    if (statuses && statuses.size > 0) {
      const statusLine = Array.from(statuses.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, text]) => sanitizeStatusText(text))
        .join(" ");
      lines.push(truncateToWidth(statusLine, width, theme.fg("dim", "...")));
    }
    return lines;
  }

  function mount(ctx: ExtensionContext): void {
    renderGeneration += 1;
    const generation = renderGeneration;
    mounted = true;

    ctx.ui.setFooter((tui, theme, footerData) => {
      const unsubscribeBranch = footerData.onBranchChange?.(() => {
        if (generation !== renderGeneration) return;
        bumpVersion();
        tui.requestRender();
      });

      renderRequested = () => {
        if (generation === renderGeneration) tui.requestRender();
      };

      let cachedLines: { version: number; width: number; lines: string[] } | undefined;

      return {
        dispose() {
          unsubscribeBranch?.();
          if (renderGeneration === generation) renderRequested = undefined;
          mounted = false;
        },
        invalidate() {
          cachedLines = undefined;
        },
        render(width: number): string[] {
          try {
            if (cachedLines !== undefined && cachedLines.version === footerVersion && cachedLines.width === width) {
              return cachedLines.lines;
            }
            const lines = renderFooterLines(ctx, theme, footerData, width);
            cachedLines = { version: footerVersion, width, lines };
            return lines;
          } catch {
            // Defensive: a footer bug must never take down the TUI (plan §3.1.9).
            return [theme.fg("dim", "(pi-statusline render error)")];
          }
        },
      };
    });
  }

  function unmount(ctx: ExtensionContext): void {
    renderGeneration += 1;
    mounted = false;
    renderRequested = undefined;
    if (ctx.hasUI) ctx.ui.setFooter(undefined);
  }

  // --- Lifecycle ---

  pi.on("session_start", async (_event, ctx) => {
    options = await loadOptions();
    sessionEnabled = undefined; // session state follows config on every start (Q15)
    speedState = createSpeedState();
    renderCache = createRenderCache();
    compactionCache = { value: undefined, expiresAt: 0 };
    // setFooter is a component factory: TUI-only (RPC ignores factories,
    // JSON/print have no UI — docs/extensions.md § Mode Behavior).
    if (ctx.mode === "tui" && options.enabled) mount(ctx);
  });

  pi.on("session_shutdown", async () => {
    // pi tears down extension UI itself (resetExtensionUI); just reset state.
    renderGeneration += 1;
    mounted = false;
    renderRequested = undefined;
    speedState = createSpeedState();
    renderCache = createRenderCache();
  });

  // --- Model / effort ---

  pi.on("model_select", async () => {
    // Speed is per-model/per-effort (plan §0 D3).
    speedState = createSpeedState();
    renderCache = createRenderCache();
    bumpVersion();
    requestRender();
  });

  pi.on("thinking_level_select", async () => {
    speedState = createSpeedState();
    bumpVersion();
    requestRender();
  });

  // --- Streaming / tps ---

  pi.on("message_start", async (event, _ctx) => {
    if ((event.message as StreamingAssistantLike).role !== "assistant") return;
    speedState = startResponse(speedState, Date.now());
    bumpVersion();
    requestRender();
  });

  pi.on("message_update", async (event, _ctx) => {
    if ((event.message as StreamingAssistantLike).role !== "assistant") return;
    if (speedState.responseStartMs === undefined) return;
    const streamEvent = event.assistantMessageEvent as StreamEventLike | undefined;
    if (!streamEvent || typeof streamEvent.delta !== "string") return;
    if (
      streamEvent.type !== "text_delta" &&
      streamEvent.type !== "thinking_delta" &&
      streamEvent.type !== "toolcall_delta"
    ) {
      return;
    }
    speedState = addLiveDelta(speedState, streamEvent.delta);
    requestThrottledRender();
  });

  pi.on("message_end", async (event, _ctx) => {
    const message = event.message as StreamingAssistantLike;
    if (message.role === "assistant") {
      speedState = finishResponse(speedState, message, Date.now());
    }
    // Entry count changed (assistant/toolResult persisted): rebuild totals.
    renderCache = createRenderCache();
    bumpVersion();
    requestRender();
  });

  // --- Session structure ---

  pi.on("session_compact", async () => {
    renderCache = createRenderCache();
    bumpVersion();
    requestRender();
  });

  pi.on("session_tree", async () => {
    renderCache = createRenderCache();
    bumpVersion();
    requestRender();
  });

  pi.on("session_info_changed", async () => {
    bumpVersion();
    requestRender();
  });

  // --- Commands ---

  pi.registerCommand("statusline", {
    description: "Toggle the pi-statusline custom footer (current session only)",
    handler: async (args, ctx) => {
      const command = typeof args === "string" ? args.trim().toLowerCase() : "";
      if (command !== "" && command !== "on" && command !== "off" && command !== "toggle") {
        ctx.ui.notify("Usage: /statusline [on|off|toggle]", "error");
        return;
      }
      const next = command === "" ? !effectiveEnabled() : command === "on";
      if (next && ctx.mode !== "tui") {
        ctx.ui.notify("pi-statusline requires interactive mode", "error");
        return;
      }
      sessionEnabled = next;
      if (next) {
        if (!mounted) mount(ctx);
      } else if (mounted) {
        unmount(ctx);
      }
      ctx.ui.notify(`pi-statusline ${next ? "enabled" : "disabled"} (this session only)`, "info");
    },
  });
}
