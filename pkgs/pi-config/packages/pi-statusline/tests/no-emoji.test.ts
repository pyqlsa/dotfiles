/**
 * Enforces the no-emoji rule (plan §0 Design Rules / Q16): no emoji code
 * points may appear in anything this extension renders. Samples realistic
 * rendered output from every formatter and asserts the ban; also asserts
 * the allowed non-emoji glyphs are present, so an over-broad ban cannot
 * silently pass.
 */

import { describe, expect, test } from "bun:test";

import {
  formatCacheStats,
  formatCompactionSegment,
  formatContextBar,
  formatContextSegments,
  formatLocationSegments,
  formatModelSegments,
  formatTokenTotals,
  formatTpsSegment,
} from "../src/format.ts";
import { layoutStatsLine, type Segment } from "../src/layout.ts";
import { getSpeedSnapshot, addCompletedResponse, createEmptyAggregate } from "../src/speed.ts";

/**
 * Emoji ranges that must never appear. Deliberately excludes:
 * - U+2190-U+21FF arrows (↑ ↓ → — text presentation, used by the built-in footer)
 * - U+2580-U+259F block elements (█ ░ — the context bar)
 * - U+00B7 middle dot, U+2022 bullet, U+2026 ellipsis
 */
const EMOJI_PATTERN =
  /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{1F1E6}-\u{1F1FF}]/u;

describe("no-emoji rule", () => {
  test("sampled rendered output contains no emoji codepoints", () => {
    const segments: Segment[] = [
      formatTokenTotals(123456, 7890, true),
      formatTokenTotals(0, 0, false),
      formatCacheStats(2600, 1200, 99.94, true),
      formatCacheStats(0, 0, undefined, false),
      ...formatContextSegments({ tokens: 90000, contextWindow: 262144, percent: 34.3 }, { showBar: true }),
      ...formatContextSegments({ tokens: null, contextWindow: 262144, percent: null }, { showBar: true }),
      formatCompactionSegment({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, true),
      formatCompactionSegment({ enabled: false, reserveTokens: undefined, keepRecentTokens: undefined }, true),
      formatTpsSegment(getSpeedSnapshot(addCompletedResponse(createEmptyAggregate(), 1000, 20000))),
      formatTpsSegment(getSpeedSnapshot(createEmptyAggregate(), { outputTokens: 10, durationMs: 1000 })),
      ...formatModelSegments(
        { id: "unsloth--Qwen4-35B-A4B", provider: "local", reasoning: true },
        "high",
        { showProvider: true },
      ),
      ...formatModelSegments({ id: "plain-model", provider: "p", reasoning: false }, "off", { showProvider: false }),
      formatLocationSegments("/home/user/repos/dotfiles.git", "/home/user", "main", "my-session", {
        showSessionName: true,
      }),
      formatLocationSegments("/tmp", undefined, "detached", undefined, { showSessionName: true }),
    ];

    const rendered = layoutStatsLine(segments, segments, 200)
      .map((s) => s.text)
      .join("")
      + segments.map((s) => s.text).join(" ");

    expect(EMOJI_PATTERN.test(rendered)).toBe(false);
    // Sanity: the render actually contains our glyphs (guards against empty fixtures).
    expect(rendered).toContain("\u2191"); // ↑
    expect(rendered).toContain("\u2193"); // ↓
    expect(rendered).toContain("\u2588"); // █
    expect(rendered).toContain("\u2591"); // ░
    expect(rendered).toContain("\u00b7"); // ·
    expect(rendered).toContain("\u2022"); // •
  });

  test("the emoji pattern itself catches representative emoji", () => {
    // Guards the guard: these must all match the ban pattern.
    for (const emoji of ["\u{1F4C1}", "\u{1F9E0}", "\u26A0\uFE0F", "\u2705", "\u2B06\uFE0F", "\u{1F3F4}\u{E007}"]) {
      expect(EMOJI_PATTERN.test(emoji)).toBe(true);
    }
    // And the allowed glyphs must not match.
    for (const allowed of ["\u2191", "\u2193", "\u2588", "\u2591", "\u00b7", "\u2022", "\u2026", "A", " ", "42"]) {
      expect(EMOJI_PATTERN.test(allowed)).toBe(false);
    }
  });

  test("context bar is built only from block glyphs", () => {
    for (let percent = 0; percent <= 100; percent += 7) {
      const bar = formatContextBar(percent, 20);
      expect(EMOJI_PATTERN.test(bar)).toBe(false);
      expect(/^[█░]*$/.test(bar)).toBe(true);
    }
  });
});
