/**
 * Tokens/sec measurement for pi-statusline.
 *
 * Semantics (plan §0 D3): output tokens per second measured per assistant
 * response (message_start -> message_end wall time), aggregated as a
 * cumulative average across completed responses, with the in-progress
 * response blended in live. Aborted/error responses are excluded from the
 * aggregate. The caller resets state on model/thinking-level changes.
 *
 * R3 spike finding (2026-12-19): the local openai-completions provider
 * reports usage only in the final stream chunk (message_update carries zero
 * usage mid-stream), so live counts use a chars/4 heuristic and completed
 * responses use usage.output (authoritative).
 */

export interface ResponseSpeedAggregate {
  totalOutputTokens: number;
  totalDurationMs: number;
  responseCount: number;
}

export interface InProgressSpeed {
  outputTokens: number;
  durationMs: number;
}

export interface SpeedSnapshot {
  tokensPerSecond: number | undefined;
  outputTokens: number;
  durationMs: number;
  responseCount: number;
  inProgress: boolean;
}

/** Mutable state of the response being streamed (undefined start = idle). */
export interface SpeedState {
  completed: ResponseSpeedAggregate;
  responseStartMs: number | undefined;
  liveEstimate: number;
}

/** Minimal shape of a finalized assistant message needed for accounting. */
export interface FinalizedAssistantLike {
  content?: Array<{ type: string; text?: string; thinking?: string; arguments?: unknown }>;
  usage?: { output?: number };
  stopReason?: string;
}

export function createSpeedState(): SpeedState {
  return { completed: createEmptyAggregate(), responseStartMs: undefined, liveEstimate: 0 };
}

export function createEmptyAggregate(): ResponseSpeedAggregate {
  return { totalOutputTokens: 0, totalDurationMs: 0, responseCount: 0 };
}

/** Crude live token estimate for streaming text (chars/4; see R3 note above). */
export function estimateTokens(text: string): number {
  return Math.max(1, text.length / 4);
}

/** Estimate output tokens from a finalized assistant message's content blocks. */
export function estimateAssistantOutputTokens(message: {
  content: Array<{ type: string; text?: string; thinking?: string; arguments?: unknown }>;
}): number {
  let chars = 0;
  for (const block of message.content) {
    if (block.type === "text") chars += block.text?.length ?? 0;
    else if (block.type === "thinking") chars += block.thinking?.length ?? 0;
    else if (block.type === "toolCall") chars += JSON.stringify(block.arguments ?? {}).length;
  }
  return Math.ceil(chars / 4);
}

/**
 * Fold a completed response into the aggregate. Responses with non-positive
 * tokens or duration are ignored (no computable rate).
 */
export function addCompletedResponse(
  aggregate: ResponseSpeedAggregate,
  outputTokens: number,
  durationMs: number,
): ResponseSpeedAggregate {
  if (!(outputTokens > 0) || !(durationMs > 0)) return aggregate;
  return {
    totalOutputTokens: aggregate.totalOutputTokens + outputTokens,
    totalDurationMs: aggregate.totalDurationMs + durationMs,
    responseCount: aggregate.responseCount + 1,
  };
}

/** Mark the start of a streamed assistant response. */
export function startResponse(state: SpeedState, nowMs: number): SpeedState {
  return { ...state, responseStartMs: nowMs, liveEstimate: 0 };
}

/** Accumulate a streaming delta into the live estimate. */
export function addLiveDelta(state: SpeedState, deltaText: string): SpeedState {
  if (state.responseStartMs === undefined) return state;
  return { ...state, liveEstimate: state.liveEstimate + estimateTokens(deltaText) };
}

/**
 * Finalize a streamed response. Uses usage.output when present (authoritative),
 * else the content-block estimate, else the live estimate. Aborted/error
 * responses are excluded from the aggregate (plan §0 D3).
 */
export function finishResponse(
  state: SpeedState,
  message: FinalizedAssistantLike,
  nowMs: number,
): SpeedState {
  if (state.responseStartMs === undefined) return state;
  const durationMs = nowMs - state.responseStartMs;
  const idle: SpeedState = { ...state, responseStartMs: undefined, liveEstimate: 0 };

  const stopReason = message.stopReason;
  if (stopReason === "aborted" || stopReason === "error") return idle;

  const usageOutput = message.usage?.output;
  const outputTokens =
    usageOutput && usageOutput > 0
      ? usageOutput
      : message.content
        ? estimateAssistantOutputTokens(message)
        : 0;
  const finalTokens = outputTokens > 0 ? outputTokens : Math.round(state.liveEstimate);
  return { ...idle, completed: addCompletedResponse(state.completed, finalTokens, durationMs) };
}

/** In-progress snapshot for the live average (undefined when idle). */
export function liveSnapshot(state: SpeedState, nowMs: number): InProgressSpeed | undefined {
  if (state.responseStartMs === undefined) return undefined;
  return {
    outputTokens: Math.round(state.liveEstimate),
    durationMs: nowMs - state.responseStartMs,
  };
}

/**
 * Blend the completed aggregate with an optional in-progress response into a
 * display snapshot. tokensPerSecond is undefined when there is no data yet.
 */
export function getSpeedSnapshot(
  completed: ResponseSpeedAggregate,
  inProgress?: InProgressSpeed,
): SpeedSnapshot {
  const hasLive = inProgress !== undefined && inProgress.outputTokens > 0 && inProgress.durationMs > 0;
  const outputTokens = completed.totalOutputTokens + (hasLive ? inProgress.outputTokens : 0);
  const durationMs = completed.totalDurationMs + (hasLive ? inProgress.durationMs : 0);
  const tokensPerSecond =
    outputTokens > 0 && durationMs > 0 ? outputTokens / (durationMs / 1000) : undefined;
  return {
    tokensPerSecond,
    outputTokens,
    durationMs,
    responseCount: completed.responseCount + (hasLive ? 1 : 0),
    inProgress: hasLive,
  };
}

/** Format a rate for display: "--" without data; <10 one decimal; else integer. */
export function formatTokensPerSecond(tps: number | undefined): string {
  if (tps === undefined || !Number.isFinite(tps) || tps <= 0) return "--";
  if (tps < 10) return tps.toFixed(1);
  return Math.round(tps).toString();
}
