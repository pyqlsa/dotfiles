import { describe, expect, test } from "bun:test";

import {
  formatCacheStats,
  formatCompactionSegment,
  formatContextBar,
  formatContextSegments,
  formatCwdForFooter,
  formatLocationSegments,
  formatModelSegments,
  formatTokenTotals,
  formatTokens,
  formatTpsSegment,
  sanitizeStatusText,
} from "../src/format.ts";
import { getSpeedSnapshot, addCompletedResponse, createEmptyAggregate } from "../src/speed.ts";

describe("formatTokens (built-in parity)", () => {
  test("boundaries mirror the pi 1.10.0 footer", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1000)).toBe("1.0k");
    expect(formatTokens(9999)).toBe("10.0k");
    expect(formatTokens(10000)).toBe("10k");
    expect(formatTokens(12345)).toBe("12k");
    expect(formatTokens(999999)).toBe("1000k");
    expect(formatTokens(1000000)).toBe("1.0M");
    expect(formatTokens(9999999)).toBe("10.0M");
    expect(formatTokens(10000000)).toBe("10M");
    expect(formatTokens(12345678)).toBe("12M");
  });
});

describe("formatCwdForFooter", () => {
  const home = "/home/user";

  test("abbreviates paths inside home", () => {
    expect(formatCwdForFooter("/home/user/source/repos", home)).toBe("~/source/repos");
  });

  test("home itself becomes ~", () => {
    expect(formatCwdForFooter("/home/user", home)).toBe("~");
  });

  test("keeps full path outside home", () => {
    expect(formatCwdForFooter("/var/tmp", home)).toBe("/var/tmp");
  });

  test("does not abbreviate sibling dirs sharing a prefix (upstream #4878)", () => {
    expect(formatCwdForFooter("/home/user2/project", home)).toBe("/home/user2/project");
  });

  test("no home env keeps the full path", () => {
    expect(formatCwdForFooter("/home/user/x", undefined)).toBe("/home/user/x");
  });
});

describe("formatTokenTotals", () => {
  test("always renders; placeholder components when no usage observed yet", () => {
    expect(formatTokenTotals(0, 0, false)).toEqual({
      text: "\u2191-- \u2193--",
      color: "dim",
      droppable: true,
      priority: 3,
    });
  });

  test("shows genuine zeros once usage exists (fully-cached prompt)", () => {
    expect(formatTokenTotals(0, 8400, true).text).toBe("\u21910 \u21938.4k");
  });

  test("formats via the built-in token rules", () => {
    // 12400 >= 10k -> rounded k (built-in formatTokens rule)
    expect(formatTokenTotals(12400, 0, true).text).toBe("\u219112k \u21930");
    expect(formatTokenTotals(1234, 567, true).text).toBe("\u21911.2k \u2193567");
  });
});

describe("formatCacheStats", () => {
  test("built-in order: R, W, then CH; droppable priority 2", () => {
    expect(formatCacheStats(2600, 1200, 99.94, true)).toEqual({
      text: "R2.6k W1.2k CH99.9%",
      color: "dim",
      droppable: true,
      priority: 2,
    });
  });

  test("all placeholders without usage observations yet", () => {
    expect(formatCacheStats(0, 0, undefined, false)).toEqual({
      text: "R-- W-- CH--%",
      color: "dim",
      droppable: true,
      priority: 2,
    });
  });

  test("genuine zeros render once usage exists (no-caching provider)", () => {
    expect(formatCacheStats(0, 0, 0, true).text).toBe("R0 W0 CH0.0%");
  });

  test("rate stays a placeholder when not computable", () => {
    expect(formatCacheStats(500, 0, undefined, true).text).toBe("R500 W0 CH--%");
  });
});

describe("formatContextBar", () => {
  test("block glyphs fill proportionally", () => {
    expect(formatContextBar(0, 4)).toBe("\u2591\u2591\u2591\u2591");
    expect(formatContextBar(50, 4)).toBe("\u2588\u2588\u2591\u2591");
    expect(formatContextBar(100, 4)).toBe("\u2588\u2588\u2588\u2588");
    expect(formatContextBar(null, 4)).toBe("");
  });

  test("clamps out-of-range percents", () => {
    expect(formatContextBar(-10, 4)).toBe("\u2591\u2591\u2591\u2591");
    expect(formatContextBar(150, 4)).toBe("\u2588\u2588\u2588\u2588");
  });
});

describe("formatContextSegments", () => {
  test("normal usage: bar (droppable, priority 1) + percent/tokens", () => {
    const segments = formatContextSegments(
      { tokens: 90000, contextWindow: 262144, percent: 34.3 },
      { showBar: true, barWidth: 10 },
    );
    expect(segments).toHaveLength(2);
    // 34.3% of 10 cells -> round(3.43) = 3 filled
    expect(segments[0]).toMatchObject({ text: "\u2588\u2588\u2588\u2591\u2591\u2591\u2591\u2591\u2591\u2591", droppable: true, priority: 1 });
    expect(segments[1].text).toBe("34.3% (90k/262k)");
    expect(segments[1].droppable).toBeUndefined();
    // The readout continues the bar's group: no ` | ` separator between them.
    expect(segments[1].grouped).toBe(true);
  });

  test("bar omitted when disabled", () => {
    const segments = formatContextSegments(
      { tokens: 90000, contextWindow: 262144, percent: 34.3 },
      { showBar: false },
    );
    expect(segments).toHaveLength(1);
  });

  test("post-compaction null state shows ?/<window> (built-in parity)", () => {
    const segments = formatContextSegments(
      { tokens: null, contextWindow: 262144, percent: null },
      { showBar: true },
    );
    expect(segments).toHaveLength(1);
    expect(segments[0].text).toBe("?/262k");
    expect(segments[0].grouped).toBe(true);
  });

  test("pressure color bands: warning >70, error >90 (built-in thresholds)", () => {
    const colorOf = (percent: number) =>
      formatContextSegments({ tokens: percent * 1000, contextWindow: 100000, percent }, { showBar: false })[0].color;
    expect(colorOf(69)).toBeUndefined();
    expect(colorOf(70.1)).toBe("warning");
    expect(colorOf(90)).toBe("warning");
    expect(colorOf(90.1)).toBe("error");
  });
});

describe("formatCompactionSegment", () => {
  test("enabled with reserves: auto·16k/20k", () => {
    expect(
      formatCompactionSegment({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, true).text,
    ).toBe("auto\u00b716k/20k");
  });

  test("enabled without reserves shown: auto", () => {
    expect(
      formatCompactionSegment({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, false).text,
    ).toBe("auto");
  });

  test("enabled but reserves unknown: auto", () => {
    expect(formatCompactionSegment({ enabled: true, reserveTokens: undefined, keepRecentTokens: undefined }, true).text).toBe("auto");
  });

  test("disabled: manual", () => {
    expect(
      formatCompactionSegment({ enabled: false, reserveTokens: 16384, keepRecentTokens: 20000 }, true).text,
    ).toBe("manual");
  });
});

describe("formatTpsSegment", () => {
  test("no data: -- tps", () => {
    const snapshot = getSpeedSnapshot(createEmptyAggregate());
    expect(formatTpsSegment(snapshot).text).toBe("-- tps");
  });

  test("completed rate has no suffix (>= 10 rounds to integer)", () => {
    const agg = addCompletedResponse(createEmptyAggregate(), 100, 2000); // 50 tps
    expect(formatTpsSegment(getSpeedSnapshot(agg)).text).toBe("50 tps");
  });

  test("sub-10 rate keeps one decimal", () => {
    const agg = addCompletedResponse(createEmptyAggregate(), 9, 2000); // 4.5 tps
    expect(formatTpsSegment(getSpeedSnapshot(agg)).text).toBe("4.5 tps");
  });

  test("in-progress rate is marked with an ellipsis", () => {
    const agg = addCompletedResponse(createEmptyAggregate(), 100, 2000);
    const snapshot = getSpeedSnapshot(agg, { outputTokens: 100, durationMs: 1000 });
    // (100 + 100) tokens / 3s = 66.7 tps -> rounds to 67
    expect(formatTpsSegment(snapshot).text).toBe("67 tps\u2026");
    expect(snapshot.inProgress).toBe(true);
  });
});

describe("formatModelSegments", () => {
  const model = { id: "unsloth--Qwen4-35B-A4B", provider: "local", reasoning: true };

  test("reasoning model shows effort, including off", () => {
    expect(formatModelSegments(model, "high", { showProvider: false })).toEqual([
      { text: "unsloth--Qwen4-35B-A4B \u2022 high" },
    ]);
    expect(formatModelSegments(model, "off", { showProvider: false })[0].text).toBe(
      "unsloth--Qwen4-35B-A4B \u2022 off",
    );
  });

  test("non-reasoning model shows no effort segment", () => {
    expect(formatModelSegments({ id: "m", provider: "p", reasoning: false }, "high", { showProvider: false })).toEqual([
      { text: "m" },
    ]);
  });

  test("provider shown only when requested", () => {
    const segments = formatModelSegments(model, "high", { showProvider: true });
    expect(segments).toHaveLength(2);
    expect(segments[0]).toEqual({ text: "(local)", color: "dim" });
  });

  test("missing model falls back to no-model", () => {
    expect(formatModelSegments(undefined, "high", { showProvider: false })).toEqual([
      { text: "no-model", color: "dim" },
    ]);
  });
});

describe("formatLocationSegments", () => {
  test("cwd + branch + session name (built-in parity)", () => {
    expect(
      formatLocationSegments("/home/user/repos/x", "/home/user", "main", "my-session", {
        showSessionName: true,
      }).text,
    ).toBe("~/repos/x (main) \u2022 my-session");
  });

  test("no branch, no name", () => {
    expect(
      formatLocationSegments("/home/user/repos/x", "/home/user", null, undefined, {
        showSessionName: true,
      }).text,
    ).toBe("~/repos/x");
  });

  test("detached HEAD shows as branch", () => {
    expect(
      formatLocationSegments("/tmp/x", undefined, "detached", undefined, { showSessionName: false }).text,
    ).toBe("/tmp/x (detached)");
  });

  test("session name gated by option", () => {
    expect(
      formatLocationSegments("/tmp/x", undefined, null, "named", { showSessionName: false }).text,
    ).toBe("/tmp/x");
  });
});

describe("sanitizeStatusText", () => {
  test("collapses whitespace like the built-in footer", () => {
    expect(sanitizeStatusText("a\r\nb\tc   d ")).toBe("a b c d");
  });
});
