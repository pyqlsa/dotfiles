import { describe, expect, test } from "bun:test";

import { layoutStatsLine, truncatePlain, MIN_PADDING, SECTION_SEP, type Segment } from "../src/layout.ts";

const seg = (text: string, extra: Partial<Segment> = {}): Segment => ({ text, ...extra });
const plain = (spans: { text: string }[]) => spans.map((s) => s.text).join("");

describe("layoutStatsLine", () => {
  test("fits: left + pad + right on one line", () => {
    // left "aaa | bbb | ccc" = 15, right "RRR" = 3, width 24 -> pad = 6
    const spans = layoutStatsLine([seg("aaa"), seg("bbb"), seg("ccc")], [seg("RRR")], 24);
    const joined = plain(spans);
    expect(joined).toBe("aaa | bbb | ccc" + " ".repeat(6) + "RRR");
    expect(joined.length).toBe(24);
  });

  test("colors are preserved per segment; section separators are dim", () => {
    const spans = layoutStatsLine([seg("a", { color: "warning" }), seg("b")], [seg("c")], 30);
    expect(spans[0]).toEqual({ text: "a", color: "warning" });
    expect(spans[1]).toEqual({ text: " | ", color: "dim" }); // section separator
    expect(spans[2]).toEqual({ text: "b", color: undefined });
    expect(spans[spans.length - 1]).toEqual({ text: "c", color: undefined });
  });

  test("grouped segments join with a plain space, no section separator", () => {
    // bar + percent/tokens are one group (context).
    const spans = layoutStatsLine([seg("bar"), seg("percent", { grouped: true })], [], 20);
    expect(plain(spans).trimEnd()).toBe("bar percent");
  });

  test("separator reappears when the grouped segment's predecessor is dropped", () => {
    const segs = [
      seg("ch"),
      seg("bar", { droppable: true, priority: 1 }),
      seg("percent", { grouped: true }),
    ];
    // Joined = "ch | bar percent" = 16 columns; width 18 fits.
    expect(plain(layoutStatsLine(segs, [], 18)).trimEnd()).toBe("ch | bar percent");
    // Width 15: 16 + MIN_PADDING 2 > 15 -> drop bar -> "ch | percent" (separator restored).
    expect(plain(layoutStatsLine(segs, [], 15)).trimEnd()).toBe("ch | percent");
  });

  test("right group keeps plain space joins (no section separators)", () => {
    const spans = layoutStatsLine([], [seg("(local)"), seg("model")], 30);
    // Empty left -> right side is right-aligned (leading pad); trim both ends.
    expect(plain(spans).trim()).toBe("(local) model");
  });

  test("drop order: bar (priority 1) first, then ch (2), then totals (3)", () => {
    const segs = [
      seg("totals", { droppable: true, priority: 3 }),
      seg("ch", { droppable: true, priority: 2 }),
      seg("bar", { droppable: true, priority: 1 }),
      seg("core"),
    ];
    // Joined left = "totals | ch | bar | core" = 24 columns.

    // Width 26: everything fits (24 + MIN_PADDING 2 = 26).
    expect(plain(layoutStatsLine(segs, [], 26))).toContain("bar");

    // Width 25: bar dropped -> "totals | ch | core" = 18 (+ trailing pad).
    expect(plain(layoutStatsLine(segs, [], 25)).trimEnd()).toBe("totals | ch | core");

    // Width 19: bar + ch dropped -> "totals | core" = 13.
    expect(plain(layoutStatsLine(segs, [], 19)).trimEnd()).toBe("totals | core");

    // Width 12: all droppables dropped -> "core".
    expect(plain(layoutStatsLine(segs, [], 12)).trimEnd()).toBe("core");

    // Width 4: even the core overflows; nothing droppable left, kept as-is.
    expect(plain(layoutStatsLine(segs, [], 4)).trimEnd()).toBe("core");
  });

  test("non-droppable segments are never dropped", () => {
    expect(plain(layoutStatsLine([seg("core1"), seg("core2")], [], 3)).trimEnd()).toBe("core1 | core2");
  });

  test("truncates the right side when it cannot fit (built-in behavior)", () => {
    const spans = layoutStatsLine([seg("left")], [seg("right-side-segment")], 12);
    const joined = plain(spans);
    // left(4) + minPad(2) + right truncated to 6 columns incl. ellipsis
    expect(joined.startsWith("left")).toBe(true);
    expect(joined.length).toBeLessThanOrEqual(12);
    expect(joined).toContain("\u2026");
  });

  test("drops the right side entirely when there is no room", () => {
    expect(plain(layoutStatsLine([seg("longleft")], [seg("right")], 6))).toBe("longleft");
  });

  test("no right side: pad to width", () => {
    expect(plain(layoutStatsLine([seg("ab")], [], 10))).toBe("ab" + " ".repeat(8));
  });

  test("empty left and right yields no spans", () => {
    expect(layoutStatsLine([], [], 10)).toEqual([]);
  });

  test("custom width function is honored", () => {
    // Each char counts as 2 columns: left "aaa"=6, right "RR"=4, width 12.
    // Fit check: 6 + 2 + 4 = 12 <= 12; pad = 12 - 6 - 4 = 2 columns.
    const widthOf = (s: string) => s.length * 2;
    const spans = layoutStatsLine([seg("aaa")], [seg("RR")], 12, widthOf);
    expect(plain(spans)).toBe("aaa" + " ".repeat(2) + "RR");
  });

  test("custom width function triggers drops correctly", () => {
    const segs = [seg("aa", { droppable: true, priority: 1 }), seg("bb")];
    // widthOf counts chars x2; separators are fixed-width plain text (3 columns).
    // Joined "aa | bb" = 4 + 3 + 4 = 11 columns.
    const widthOf = (s: string) => s.length * 2;
    // Width 14: 11 + MIN_PADDING 2 = 13 <= 14 -> fits, "aa" kept.
    expect(plain(layoutStatsLine(segs, [], 14, widthOf))).toContain("aa");
    // Width 12: 13 > 12 -> drop "aa" -> "bb" = 4 columns; 4 + 2 = 6 <= 12.
    expect(plain(layoutStatsLine(segs, [], 12, widthOf))).toBe("bb" + " ".repeat(8));
  });

  test("SECTION_SEP is a width-1 ASCII bar with surrounding spaces", () => {
    expect(SECTION_SEP).toBe(" | ");
    expect(SECTION_SEP.length).toBe(3);
  });
});

describe("truncatePlain", () => {
  test("passes short text through", () => {
    expect(truncatePlain("abc", 10)).toBe("abc");
  });

  test("truncates with ellipsis", () => {
    expect(truncatePlain("abcdef", 4)).toBe("abc\u2026");
  });

  test("zero/negative width yields empty", () => {
    expect(truncatePlain("abc", 0)).toBe("");
    expect(truncatePlain("abc", -1)).toBe("");
  });

  test("ellipsis-only budget", () => {
    expect(truncatePlain("abcdef", 1)).toBe("\u2026");
  });
});

describe("MIN_PADDING", () => {
  test("is 2 (built-in parity)", () => {
    expect(MIN_PADDING).toBe(2);
  });
});
