//! log_viewer2-xe0: JS-owned scroll state for the virtualized table (the
//! Monaco pattern). WKWebView clamps a native scrollTop to ~2^25 px, and a
//! virtualized list of millions of rows needs ~20x that, so the scroll
//! offset has left the DOM engine entirely: this module is a deterministic
//! record of (top px, momentum velocity) with pure transitions. Zero DOM,
//! zero React — LogTable wires input events to the transitions and paints
//! rows from `visibleWindow`; every px semantic ("px from the content top",
//! the viewportAnchoring.ts domain) keeps its exact meaning, so the §4/§8
//! anchor math runs unchanged on the JS offset.
//!
//! Sign conventions: `topPx` >= 0 counts from the CONTENT's top edge — the
//! same axis the old native scrollTop occupied (the content is one header
//! row taller than rowCount*ROW: rows slide under the sticky header, §4).
//! `velocity` is px/ms along that axis; deltaY > 0 scrolls down (toward
//! larger topPx), matching the native wheel the engine used to apply.
//!
//! The wheel keeps WebKit's native feel for the pressed gesture: the events
//! integrate 1:1 (no multiplier), the momentum tail decays exponentially
//! after the events stop (the closed-form integral, so a dt-lumped rAF tick
//! equals continuous decay), and hitting either edge stops the animation —
//! no rubber-banding is emulated (the native behavior the engine had at the
//! old clamp, minus the cap). The device is classified per VS Code
//! (MouseWheelClassifier route, wheelClassifier.ts): a physical mouse wheel
//! gets discrete 1:1 steps with NO glide tail (velocity 0, animating off);
//! the momentum tail exists for continuous streams (trackpad) only.

import { ROW_HEIGHT_PX, TABLE_HEADER_PX } from "./viewportAnchoring";

/** WheelEvent.deltaMode === 1 (lines) converts at one line of 16 px — the
 *  DOM default line box for the 13px data font. Mode 2 (pages) is not
 *  produced by any platform in use; it integrates as raw px (never seen). */
export const LINE_DELTA_PX = 16;

/** The scrollbar thumb never collapses below this (a 19M-row proportional
 *  thumb would be a sub-pixel sliver: 400*600/343M ≈ 0.0007 px). */
export const MIN_THUMB_PX = 30;

/** Momentum decay time constant and the stop threshold (px/ms). */
export const MOMENTUM_TAU_MS = 550;
export const MOMENTUM_EPS = 0.005;

/** The instant velocity blend: 65% of the newest event gap, 35% of the
 *  carrying estimate (event gaps are noisy at trackpad rates). */
const EMA_NEW = 0.65;

export interface ScrollViewport {
  /** Visible sequence length (the filtered row count, §7). */
  rowCount: number;
  /** The scroller's clientHeight at the current layout. */
  viewportPx: number;
}

export interface ScrollState {
  /** Px from the content top; the same axis the native scrollTop had. */
  topPx: number;
  /** Momentum px/ms; 0 while no gesture is gliding. */
  velocity: number;
  /** True while the rAF momentum loop must keep ticking. */
  animating: boolean;
  /** WheelEvent.timeStamp of the last wheel (velocity gap measurement). */
  lastTs: number;
}

/** The full scrollable range: content = rowCount*ROW plus the one-row
 *  header slack (§4: virtual rows render at +ROW and slide under the
 *  sticky header), minus the viewport. Identical math to the pre-xe0
 *  clamp in viewportAnchoring.ts. */
export function maxScrollPx(g: ScrollViewport): number {
  return Math.max(0, g.rowCount * ROW_HEIGHT_PX + TABLE_HEADER_PX - g.viewportPx);
}

/** One row of content per ROW px: the 0-based index the first painted row
 *  shows at `topPx` (rows at +ROW slide under the header — the first row
 *  whose BOTTOM is below the content top edge is floor(top/ROW)). The
 *  RENDERED topPx is the input (render purity: the window derives from the
 *  committed px, not from a ref the momentum loop may have advanced). */
export function firstVisibleIndex(topPx: number): number {
  return Math.floor(Math.max(0, topPx) / ROW_HEIGHT_PX);
}

export function initialScrollState(): ScrollState {
  return { topPx: 0, velocity: 0, animating: false, lastTs: 0 };
}

const clampTop = (px: number, g: ScrollViewport): number =>
  Math.min(Math.max(px, 0), maxScrollPx(g));

/** Direct positioning (installs, §8 jumps, thumb drags, keyboard): clamps
 *  and kills the momentum — a direct gesture never inherits glide. */
export function setTopPx(s: ScrollState, px: number, g: ScrollViewport): ScrollState {
  return { topPx: clampTop(px, g), velocity: 0, animating: false, lastTs: s.lastTs };
}

/** One wheel event: integrate the delta 1:1 (the pressed-wheel feel stays
 *  native), update the momentum estimate from the event gap, and keep
 *  gliding — except at an edge, where the old engine also just stopped.
 *  The `physicalWheel` verdict (the WheelClassifier route, log_viewer2-40e)
 *  makes the gesture discrete: the tick applies 1:1 and the momentum is
 *  dead — a real mouse wheel glides nowhere; the glide below serves
 *  continuous streams (trackpad) only. */
export function applyWheel(
  s: ScrollState,
  deltaY: number,
  deltaMode: number,
  tsMs: number,
  g: ScrollViewport,
  physicalWheel: boolean,
): ScrollState {
  const px = deltaMode === 1 ? deltaY * LINE_DELTA_PX : deltaY;
  const topPx = clampTop(s.topPx + px, g);
  if (physicalWheel) {
    return { topPx, velocity: 0, animating: false, lastTs: tsMs };
  }
  const atEdge = topPx === 0 || topPx === maxScrollPx(g);
  // Velocity only exists once there is a dt to measure; the FIRST event of
  // a gesture starts the glide from rest (its px already applied above).
  const dt = tsMs - s.lastTs;
  const instant = dt > 0 ? px / dt : 0;
  const hadDt = dt > 0 && (s.animating || s.lastTs !== 0);
  return {
    topPx,
    velocity: hadDt ? s.velocity * (1 - EMA_NEW) + instant * EMA_NEW : 0,
    animating: !atEdge,
    lastTs: tsMs,
  };
}

/** One animation-frame step of the glide: the exponential decay integrated
 *  in closed form (a lumped dt equals the continuous solution exactly), the
 *  edge clamp, and the EPS stop. A non-animating state is returned as-is. */
export function applyTick(s: ScrollState, dtMs: number, g: ScrollViewport): ScrollState {
  if (!s.animating) {
    return s;
  }
  const factor = Math.exp(-dtMs / MOMENTUM_TAU_MS);
  const stepPx = s.velocity * MOMENTUM_TAU_MS * (1 - factor);
  const topPx = clampTop(s.topPx + stepPx, g);
  const velocity = s.velocity * factor;
  const atEdge = topPx === 0 || topPx === maxScrollPx(g);
  const done = atEdge || Math.abs(velocity) < MOMENTUM_EPS;
  return {
    topPx,
    velocity: done ? 0 : velocity,
    animating: !done,
    lastTs: s.lastTs,
  };
}

/** The 0-based window of rows to paint: the first visible row plus overscan
 *  on both sides (the top overscan clamps at row 0 — the old virtualizer's
 *  behavior), clamped to the row count (an empty file paints nothing). The
 *  bottom edge rounds DOWN at the content boundary: a row-aligned viewport
 *  yields exactly the same window size the old virtualizer produced. */
export function visibleWindow(
  topPx: number,
  g: ScrollViewport,
  overscan: number,
): { first: number; count: number } {
  if (g.rowCount <= 0) {
    return { first: 0, count: 0 };
  }
  const clampedTop = Math.max(0, topPx);
  const firstVisible = firstVisibleIndex(clampedTop);
  const first = Math.max(0, firstVisible - overscan);
  // Exclusive end of the VISIBLE window: rows overlap [top, top+vh), so the
  // last visible row index is ceil((top+vh)/ROW)−1 — on a row-aligned
  // viewport this equals the exact boundary (the old virtualizer's window
  // size at scrollTop 0).
  const endExcl = Math.ceil((clampedTop + g.viewportPx) / ROW_HEIGHT_PX);
  const count = Math.min(g.rowCount - first, endExcl - first + overscan);
  return { first, count: Math.max(0, count) };
}

export interface ThumbGeometry {
  /** Track length in px (the component lays the track out; geometry here). */
  trackPx: number;
  /** The thumb's top inside the track. */
  thumbTopPx: number;
  /** Thumb height: viewport/total of the track, floored at MIN_THUMB_PX. */
  thumbPx: number;
  /** True when the whole content fits (no scrollbar rendered). */
  hidden: boolean;
}

/** Scrollbar geometry for one track height (pure; the component only maps
 *  pointer events through the inverse below). */
export function thumbGeometry(
  topPx: number,
  g: ScrollViewport,
  trackPx: number,
): ThumbGeometry {
  const max = maxScrollPx(g);
  if (max <= 0 || trackPx <= 0) {
    return { trackPx, thumbTopPx: 0, thumbPx: 0, hidden: true };
  }
  const total = max + g.viewportPx;
  const thumbPx = Math.max(MIN_THUMB_PX, (g.viewportPx / total) * trackPx);
  // MIN-thumb sizing breaks the pure proportion (a 19M-row thumb uses the
  // minimum), but the MAPPING keeps using the same thumbPx, so the thumb
  // stays 1:1: full track traversal == full range traversal.
  return {
    trackPx,
    thumbTopPx: (topPx / max) * (trackPx - thumbPx),
    thumbPx,
    hidden: false,
  };
}

/** Inverse map of `thumbGeometry`: a thumb top position (from a drag's
 *  grabbed offset, or a click's centerY − thumbPx/2) to the scroll offset.
 *  Clamped; thumbPx is recomputed to stay consistent with the geometry. */
export function topFromThumbTop(
  g: ScrollViewport,
  trackPx: number,
  thumbTopPx: number,
): number {
  const max = maxScrollPx(g);
  if (max <= 0 || trackPx <= 0) {
    return 0;
  }
  const total = max + g.viewportPx;
  const thumbPx = Math.max(MIN_THUMB_PX, (g.viewportPx / total) * trackPx);
  const usable = trackPx - thumbPx;
  if (usable <= 0) {
    return 0;
  }
  return clampTop((thumbTopPx / usable) * max, g);
}
