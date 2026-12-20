import { describe, expect, test } from "bun:test";

import {
  addCompletedResponse,
  addLiveDelta,
  createEmptyAggregate,
  createSpeedState,
  estimateAssistantOutputTokens,
  estimateTokens,
  finishResponse,
  formatTokensPerSecond,
  getSpeedSnapshot,
  liveSnapshot,
  startResponse,
} from "../src/speed.ts";

describe("estimateTokens", () => {
  test("chars/4 heuristic", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcdefgh")).toBe(2);
  });

  test("empty text yields the minimum of 1", () => {
    expect(estimateTokens("")).toBe(1);
  });
});

describe("estimateAssistantOutputTokens", () => {
  test("counts text, thinking, and tool-call arguments", () => {
    const message = {
      content: [
        { type: "text", text: "a".repeat(40) },
        { type: "thinking", thinking: "b".repeat(40) },
        { type: "toolCall", arguments: { x: "c".repeat(40) } },
      ],
    };
    // 40 text + 40 thinking + JSON of args (~46 chars incl. braces/quotes)
    expect(estimateAssistantOutputTokens(message)).toBeGreaterThan(30);
  });

  test("empty content is zero", () => {
    expect(estimateAssistantOutputTokens({ content: [] })).toBe(0);
  });
});

describe("addCompletedResponse", () => {
  test("accumulates tokens and duration", () => {
    let agg = createEmptyAggregate();
    agg = addCompletedResponse(agg, 100, 1000);
    agg = addCompletedResponse(agg, 200, 2000);
    expect(agg).toEqual({ totalOutputTokens: 300, totalDurationMs: 3000, responseCount: 2 });
  });

  test("ignores non-positive tokens or duration", () => {
    const agg = createEmptyAggregate();
    expect(addCompletedResponse(agg, 0, 1000)).toBe(agg);
    expect(addCompletedResponse(agg, 100, 0)).toBe(agg);
    expect(addCompletedResponse(agg, -5, 1000)).toBe(agg);
  });
});

describe("getSpeedSnapshot", () => {
  test("empty state has no rate", () => {
    const snapshot = getSpeedSnapshot(createEmptyAggregate());
    expect(snapshot.tokensPerSecond).toBeUndefined();
    expect(snapshot.inProgress).toBe(false);
  });

  test("completed average: 100 tokens / 2s = 50 tps", () => {
    const agg = addCompletedResponse(createEmptyAggregate(), 100, 2000);
    const snapshot = getSpeedSnapshot(agg);
    expect(snapshot.tokensPerSecond).toBeCloseTo(50);
    expect(snapshot.responseCount).toBe(1);
    expect(snapshot.inProgress).toBe(false);
  });

  test("blends the in-progress response into the average", () => {
    const agg = addCompletedResponse(createEmptyAggregate(), 100, 2000); // 50 tps
    const snapshot = getSpeedSnapshot(agg, { outputTokens: 100, durationMs: 0 }); // 0 duration -> not live
    expect(snapshot.inProgress).toBe(false);

    const live = getSpeedSnapshot(agg, { outputTokens: 300, durationMs: 2000 }); // +150 tps
    expect(live.inProgress).toBe(true);
    // (100 + 300) tokens / 4s = 100 tps
    expect(live.tokensPerSecond).toBeCloseTo(100);
    expect(live.responseCount).toBe(2);
  });

  test("zero-token live response is ignored", () => {
    const agg = addCompletedResponse(createEmptyAggregate(), 100, 2000);
    const snapshot = getSpeedSnapshot(agg, { outputTokens: 0, durationMs: 500 });
    expect(snapshot.inProgress).toBe(false);
    expect(snapshot.tokensPerSecond).toBeCloseTo(50);
  });
});

describe("response lifecycle", () => {
  test("start -> deltas -> finish uses usage.output", () => {
    let state = createSpeedState();
    state = startResponse(state, 1000);
    state = addLiveDelta(state, "a".repeat(400)); // 100 estimated tokens
    expect(state.liveEstimate).toBe(100);
    expect(liveSnapshot(state, 3000)).toEqual({ outputTokens: 100, durationMs: 2000 });

    state = finishResponse(state, { usage: { output: 80 }, stopReason: "stop" }, 3000);
    expect(state.completed.totalOutputTokens).toBe(80);
    expect(state.completed.totalDurationMs).toBe(2000);
    expect(state.responseStartMs).toBeUndefined();
    expect(state.liveEstimate).toBe(0);
  });

  test("falls back to content estimate when usage.output missing", () => {
    let state = startResponse(createSpeedState(), 0);
    state = finishResponse(
      state,
      { content: [{ type: "text", text: "a".repeat(400) }], stopReason: "stop" },
      4000,
    );
    expect(state.completed.totalOutputTokens).toBe(100);
  });

  test("falls back to live estimate when neither usage nor content", () => {
    let state = startResponse(createSpeedState(), 0);
    state = addLiveDelta(state, "a".repeat(400));
    state = finishResponse(state, { stopReason: "stop" }, 4000);
    expect(state.completed.totalOutputTokens).toBe(100);
  });

  test("excludes aborted and error responses (D3)", () => {
    for (const stopReason of ["aborted", "error"]) {
      let state = startResponse(createSpeedState(), 0);
      state = addLiveDelta(state, "a".repeat(400));
      state = finishResponse(state, { usage: { output: 100 }, stopReason }, 4000);
      expect(state.completed.responseCount).toBe(0);
      expect(state.completed.totalOutputTokens).toBe(0);
      expect(state.responseStartMs).toBeUndefined();
    }
  });

  test("finish without start is a no-op", () => {
    const state = createSpeedState();
    const result = finishResponse(state, { usage: { output: 10 }, stopReason: "stop" }, 1000);
    expect(result).toEqual(state);
  });

  test("live deltas are ignored when idle", () => {
    const state = createSpeedState();
    expect(addLiveDelta(state, "abc")).toBe(state);
  });
});

describe("formatTokensPerSecond", () => {
  test("no data renders --", () => {
    expect(formatTokensPerSecond(undefined)).toBe("--");
    expect(formatTokensPerSecond(0)).toBe("--");
    expect(formatTokensPerSecond(-1)).toBe("--");
    expect(formatTokensPerSecond(Number.NaN)).toBe("--");
  });

  test("below 10 keeps one decimal; 10+ rounds to integer", () => {
    expect(formatTokensPerSecond(9.46)).toBe("9.5");
    expect(formatTokensPerSecond(9.99)).toBe("10.0"); // < 10 threshold
    expect(formatTokensPerSecond(10)).toBe("10");
    expect(formatTokensPerSecond(42.3)).toBe("42");
    expect(formatTokensPerSecond(123.7)).toBe("124");
  });
});
