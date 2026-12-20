/**
 * Segment formatters for pi-statusline (plan §4).
 *
 * Pure functions returning plain-text segments with optional theme color
 * names; ANSI is applied by the extension layer via pi's Theme. Formatting
 * mirrors the built-in pi footer where the plan calls for parity
 * (formatTokens, cwd abbreviation, cache-hit rule, color bands) — all
 * verified against the pi 1.10.0 bundle (plan §2.2).
 */

import { isAbsolute, relative, resolve, sep } from "node:path";

import type { Segment, ThemeColor } from "./layout.ts";
import { formatTokensPerSecond, type SpeedSnapshot } from "./speed.ts";

/** Shape of ctx.getContextUsage() (verified in the pi 1.10.0 binary). */
export interface ContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface CompactionSettings {
  enabled: boolean;
  reserveTokens: number | undefined;
  keepRecentTokens: number | undefined;
}

/**
 * Token count formatting — exact mirror of the built-in footer's
 * formatTokens (pi 1.10.0): <1000 raw, <10k one-decimal k, <1M rounded k,
 * <10M one-decimal M, else rounded M.
 */
export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 1e4) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1e6) return `${Math.round(count / 1000)}k`;
  if (count < 1e7) return `${(count / 1e6).toFixed(1)}M`;
  return `${Math.round(count / 1e6)}M`;
}

/**
 * cwd abbreviation — mirror of the built-in formatCwdForFooter: abbreviate
 * to ~ only when the cwd is truly inside home (guards the sibling-prefix
 * pitfall fixed upstream in badlogic/pi-mono#4878).
 */
export function formatCwdForFooter(cwd: string, home: string | undefined): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  const isInsideHome =
    relativeToHome === "" ||
    (relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));
  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

/** Built-in color bands for context pressure: warning >70%, error >90%. */
export function contextColor(percent: number | null): ThemeColor | undefined {
  if (percent === null) return undefined;
  if (percent > 90) return "error";
  if (percent > 70) return "warning";
  return undefined;
}

/**
 * Context bar: fixed-width block glyphs (█░, non-emoji per the no-emoji
 * rule). Returns "" when percent is unknown (post-compaction) so the caller
 * can omit the segment.
 */
export function formatContextBar(percent: number | null, width = 20): string {
  if (percent === null || !Number.isFinite(percent)) return "";
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  return "\u2588".repeat(filled) + "\u2591".repeat(width - filled);
}

/**
 * Context segments. The bar (when enabled) and the percent+tokens readout
 * are one group: the readout is marked `grouped` so the layout omits the
 * ` | ` section separator between them (and restores it if the bar is
 * dropped on narrow terminals). Both share the pressure color.
 * Post-compaction (percent null) shows the built-in `?/<window>` state
 * until the next assistant usage arrives.
 */
export function formatContextSegments(
  usage: ContextUsage,
  opts: { showBar: boolean; barWidth?: number },
): Segment[] {
  const windowStr = formatTokens(usage.contextWindow);
  const color = contextColor(usage.percent);
  const segments: Segment[] = [];

  if (opts.showBar) {
    const bar = formatContextBar(usage.percent, opts.barWidth ?? 20);
    if (bar) segments.push({ text: bar, color, droppable: true, priority: 1 });
  }

  if (usage.percent !== null && usage.tokens !== null) {
    segments.push({
      text: `${usage.percent.toFixed(1)}% (${formatTokens(usage.tokens)}/${windowStr})`,
      color,
      grouped: true,
    });
  } else {
    segments.push({ text: `?/${windowStr}`, color, grouped: true });
  }
  return segments;
}

/**
 * Compaction segment (plan §0 D4 option ii): `auto·16k/20k` when enabled
 * with reserves shown, bare `auto` otherwise, `manual` when auto-compaction
 * is disabled (compaction then only happens via /compact).
 */
export function formatCompactionSegment(
  settings: CompactionSettings,
  showReserves: boolean,
): Segment {
  if (!settings.enabled) return { text: "manual", color: "dim" };
  if (
    showReserves &&
    settings.reserveTokens !== undefined &&
    settings.keepRecentTokens !== undefined
  ) {
    return {
      text: `auto\u00b7${formatTokens(settings.reserveTokens)}/${formatTokens(settings.keepRecentTokens)}`,
      color: "dim",
    };
  }
  return { text: "auto", color: "dim" };
}

/**
 * Placeholder for a stat that cannot be computed yet. Mirrors the tps
 * segment's `--` convention: every enabled section is always rendered; the
 * placeholder stands in until the stat has enough data.
 */
export const STAT_PLACEHOLDER = "--";

/**
 * Session token totals: ↑input ↓output. Always rendered when enabled.
 * Without any usage observation yet (`hasUsage === false`, e.g. a fresh
 * session) both components show the placeholder; once usage exists the real
 * values show — including genuine zeros (a fully-cached prompt has input=0).
 */
export function formatTokenTotals(input: number, output: number, hasUsage: boolean): Segment {
  const inStr = hasUsage ? formatTokens(input) : STAT_PLACEHOLDER;
  const outStr = hasUsage ? formatTokens(output) : STAT_PLACEHOLDER;
  return { text: `\u2191${inStr} \u2193${outStr}`, color: "dim", droppable: true, priority: 3 };
}

/**
 * Cache stats section, built-in order (pi 1.10.0 footer: `R<reads>
 * W<writes> CH<rate>%`, rate last). Always rendered when enabled.
 * Without usage observations yet every value is a placeholder (`R-- W--
 * CH--%`); genuine zeros render as `0` once usage exists (e.g. a provider
 * without caching). The hit rate stays `--` when not computable (latest
 * assistant message has zero prompt tokens).
 */
export function formatCacheStats(
  cacheRead: number,
  cacheWrite: number,
  hitRatePercent: number | undefined,
  hasUsage: boolean,
): Segment {
  const reads = hasUsage ? formatTokens(cacheRead) : STAT_PLACEHOLDER;
  const writes = hasUsage ? formatTokens(cacheWrite) : STAT_PLACEHOLDER;
  const rate = hitRatePercent === undefined ? STAT_PLACEHOLDER : hitRatePercent.toFixed(1);
  return { text: `R${reads} W${writes} CH${rate}%`, color: "dim", droppable: true, priority: 2 };
}

/**
 * Tokens/sec segment (plan §0 D3): `-- tps` until data exists; trailing
 * ellipsis while a response streams. Kept dim (no speed judgment bands —
 * local inference rates vary too much for success/warning/error semantics).
 */
export function formatTpsSegment(snapshot: SpeedSnapshot): Segment {
  const rate = formatTokensPerSecond(snapshot.tokensPerSecond);
  const suffix = snapshot.inProgress ? "\u2026" : "";
  return { text: `${rate} tps${suffix}`, color: "dim" };
}

/**
 * Right-aligned model segment: `(provider) model • effort`. Provider only
 * when multiple providers are available (built-in rule); effort only for
 * reasoning models, with `off` shown explicitly (plan §0 wireframe note).
 */
export function formatModelSegments(
  model: { id: string; provider?: string; reasoning?: boolean } | undefined,
  thinkingLevel: string | undefined,
  opts: { showProvider: boolean },
): Segment[] {
  if (!model) return [{ text: "no-model", color: "dim" }];
  const segments: Segment[] = [];
  if (opts.showProvider && model.provider) {
    segments.push({ text: `(${model.provider})`, color: "dim" });
  }
  let right = model.id;
  if (model.reasoning) {
    right += ` \u2022 ${thinkingLevel ?? "off"}`;
  }
  segments.push({ text: right });
  return segments;
}

/**
 * Line 1: cwd + ` (branch)` when in a repo + `• sessionName` when named
 * (built-in parity; session name gated by showSessionName).
 */
export function formatLocationSegments(
  cwd: string,
  home: string | undefined,
  branch: string | null | undefined,
  sessionName: string | undefined,
  opts: { showSessionName: boolean },
): Segment {
  let pwd = formatCwdForFooter(cwd, home);
  if (branch) pwd = `${pwd} (${branch})`;
  if (opts.showSessionName && sessionName) pwd = `${pwd} \u2022 ${sessionName}`;
  return { text: pwd, color: "dim" };
}

/** Mirror of the built-in footer's extension-status sanitization. */
export function sanitizeStatusText(text: string): string {
  return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}
