//! Viewport anchoring helpers for the steady state (FUNCTIONAL_SPEC §4 last
//! bullet, bead qt7.3). The VISIBILITY TRANSITION itself is the backend frame
//! protocol now (spec 2026-12-01-transition-frame): the anchor decision,
//! index resolution and selection remap run on the backend's compose_plan —
//! the capture/restore/remap TS copies are retired. What stays: the px math
//! (ROW_HEIGHT_PX) and §8 scroll-to-row's line->index binary search over
//! 1-row probes (get_rows(i, 1), contract dsq.3) with anchorScrollTop.

export const ROW_HEIGHT_PX = 18; // 13px glyph + 3px breathing (mock 97b7ed7);
// lives here so the virtualizer offsets and the CSS `.row` height agree —
// this pure module may compute scroll offsets without importing the table.

/** The header row lives inside the scroller: LogTable renders rows at
 *  translateY(vi.start + ROW_HEIGHT_PX) and the content height is
 *  rowCount*ROW_HEIGHT_PX + ROW_HEIGHT_PX, so the scrollable max is one row
 *  taller than count*ROW. A clamp computed without it left a bottom-edge
 *  anchor (the selected last row) below the fold at restore (owner repro
 *  2026-11-25). */
export const TABLE_HEADER_PX = ROW_HEIGHT_PX;

/** Resolves the 1-based line_no of visible row i (0-based), or null when the
 *  row is outside the sequence or otherwise unavailable. */
export type LineAt = (i: number) => Promise<number | null>;

/** The identity of the top visible row + how far it sits from the viewport
 *  top (positive above the top edge... negative below); 1-based line_no. */
export interface Anchor {
  line: number;
  offsetPx: number;
}

/** The viewport text-RPC shape (rule 6, qt7.3): scroll state plus the live
 *  anchor - the first visible row's identity and its captured viewport
 *  offset. Assertions in unit tests and e2e read this, never the DOM. */
export interface ViewportInfo {
  scrollTop: number;
  scrollLeft: number;
  anchor: { index: number; line: number } | null;
  anchorOffsetPx: number;
}

/**
 * Binary search: the first 0-based visible index whose line_no >= `line`
 * (upper bound). The anchor row hidden by the change therefore lands on the
 * nearest still-visible line AFTER it ("nearest continuation"); only a line
 * beyond the last visible line resolves to null (the caller scrolls to the
 * bottom). Runs in ~log2(count) probes.
 */
export async function resolveLineIndex(
  line: number,
  count: number,
  lineAt: LineAt,
): Promise<number | null> {
  let lo = 0;
  let hi = count; // exclusive
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const midLine = await lineAt(mid);
    if (midLine === null || midLine < line) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo === count ? null : lo;
}

/** The scrollTop that puts visible row `index` at the anchor's captured
 *  viewport offset, clamped to the scrollable range; a null resolution
 *  (nothing visible at or after the anchor) goes to the bottom. Horizontal
 *  position is not touched - callers must assign scrollTop only (§4). */
export function anchorScrollTop(
  index: number | null,
  anchor: Anchor,
  rowCount: number,
  viewportPx: number,
): number {
  const max = Math.max(
    0,
    rowCount * ROW_HEIGHT_PX + TABLE_HEADER_PX - viewportPx,
  );
  const target = index === null ? max : index * ROW_HEIGHT_PX - anchor.offsetPx;
  return Math.max(0, Math.min(target, max));
}
