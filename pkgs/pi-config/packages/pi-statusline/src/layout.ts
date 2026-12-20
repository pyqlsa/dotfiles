/**
 * Responsive line assembly for pi-statusline (plan §0 D2 / §4).
 *
 * Pure string layout: segments carry plain text (ANSI is applied by the
 * caller via the pi theme afterwards), a droppable flag, and a priority.
 * On narrow widths, droppable segments are removed lowest-priority-first
 * (committed drop order: context bar -> cache hit -> token totals); the
 * right-aligned segment is truncated last-resort style, mirroring the
 * built-in pi footer. Width measurement is injected so tests run without
 * the pi TUI (default: plain string length; our segments contain only
 * width-1 ASCII/non-emoji characters).
 */

export type ThemeColor = "dim" | "text" | "muted" | "accent" | "success" | "warning" | "error";

export interface Span {
  text: string;
  color?: ThemeColor;
}

export interface Segment {
  text: string;
  color?: ThemeColor;
  /** May be dropped on narrow terminals; lowest priority drops first. */
  droppable?: boolean;
  /** Higher = more important. Only meaningful for droppable segments. */
  priority?: number;
  /**
   * Continues the previous segment's visual group: the section separator
   * before it is suppressed while its original predecessor is still present
   * (e.g. the percent/tokens readout belongs to the context bar's group).
   * When the predecessor is dropped, the separator reappears.
   */
  grouped?: boolean;
}

export type WidthFn = (s: string) => number;

const defaultWidth: WidthFn = (s) => s.length;

/** Minimum padding between left and right content (built-in parity). */
export const MIN_PADDING = 2;

/** Separator between stat groupings (3 columns; caller styles it dim). */
export const SECTION_SEP = " | ";
/** Joiner within a group (segment marked `grouped`; 1 column). */
const GROUP_JOIN = " ";

/** Internal: segment with its position in the original left list. */
type IndexedSegment = Segment & { origIndex: number };

/**
 * Separator for the boundary before `seg`: a group join when the previous
 * remaining segment is `seg`'s original predecessor and `seg` is grouped,
 * a section separator otherwise.
 */
function separatorBefore(segs: IndexedSegment[], pos: number): string {
  if (pos === 0) return "";
  const seg = segs[pos];
  const prev = segs[pos - 1];
  if (seg.grouped === true && prev.origIndex === seg.origIndex - 1) return GROUP_JOIN;
  return SECTION_SEP;
}

function joinSegments(
  segments: IndexedSegment[],
  widthOf: WidthFn,
  withSeparators: boolean,
): { text: string; width: number } {
  let text = "";
  let width = 0;
  for (let i = 0; i < segments.length; i++) {
    if (i > 0) {
      const sep = withSeparators ? separatorBefore(segments, i) : GROUP_JOIN;
      text += sep;
      width += sep.length;
    }
    text += segments[i].text;
    width += widthOf(segments[i].text);
  }
  return { text, width };
}

/** Truncate plain text to a max width, appending an ellipsis when cut. */
export function truncatePlain(text: string, maxWidth: number, widthOf: WidthFn = defaultWidth): string {
  if (maxWidth <= 0) return "";
  if (widthOf(text) <= maxWidth) return text;
  const ellipsis = "\u2026";
  const target = Math.max(0, maxWidth - widthOf(ellipsis));
  let out = "";
  let w = 0;
  for (const char of text) {
    const cw = widthOf(char);
    if (w + cw > target) break;
    out += char;
    w += cw;
  }
  return out + ellipsis;
}

/**
 * Lay out the stats line: left stat segments joined by ` | ` section
 * separators (grouped segments join with a plain space), an optional
 * right-aligned model group (plain space joins), padded to `width`.
 * Returns spans ready for styling.
 *
 * Algorithm (built-in footer parity + committed drop order):
 * 1. If everything fits: left + pad + right.
 * 2. Else drop droppable left segments lowest-priority-first until it fits
 *    (a dropped segment's separator collapses; a grouped segment whose
 *    predecessor was dropped regains its separator).
 * 3. Else truncate the right group to the remaining width (built-in
 *    behavior); the caller's final truncateToWidth() guards the left side.
 */
export function layoutStatsLine(
  left: Segment[],
  right: Segment[],
  width: number,
  widthOf: WidthFn = defaultWidth,
): Span[] {
  let leftSegs: IndexedSegment[] = left.map((seg, origIndex) => ({ ...seg, origIndex }));
  // The right group is the model section (not stats): plain space joins.
  const rightSegs: IndexedSegment[] = right.map((seg, origIndex) => ({ ...seg, origIndex }));

  let leftJoined = joinSegments(leftSegs, widthOf, true);
  let rightJoined = joinSegments(rightSegs, widthOf, false);

  const fits = () => leftJoined.width + MIN_PADDING + rightJoined.width <= width;

  while (!fits()) {
    const droppable = leftSegs
      .map((seg, index) => ({ seg, index }))
      .filter(({ seg }) => seg.droppable === true)
      .sort((a, b) => (a.seg.priority ?? 0) - (b.seg.priority ?? 0));
    if (droppable.length === 0) break;
    const victim = droppable[0];
    leftSegs.splice(victim.index, 1);
    leftJoined = joinSegments(leftSegs, widthOf, true);
  }

  const spans: Span[] = [];
  if (leftSegs.length === 0 && rightSegs.length === 0) return spans;
  leftSegs.forEach((seg, i) => {
    if (i > 0) {
      const sep = separatorBefore(leftSegs, i);
      spans.push({ text: sep, color: sep === SECTION_SEP ? "dim" : undefined });
    }
    spans.push({ text: seg.text, color: seg.color });
  });

  if (!fits()) {
    // Right side gets truncated (built-in behavior); drop it entirely when
    // there is no room at all.
    const availableForRight = width - leftJoined.width - MIN_PADDING;
    if (availableForRight > 0 && rightJoined.text) {
      spans.push({ text: truncatePlain(rightJoined.text, availableForRight, widthOf) });
    }
    return spans;
  }

  const pad = width - leftJoined.width - rightJoined.width;
  if (pad > 0) spans.push({ text: " ".repeat(pad) });
  rightSegs.forEach((seg, i) => {
    if (i > 0) spans.push({ text: GROUP_JOIN });
    spans.push({ text: seg.text, color: seg.color });
  });
  return spans;
}
