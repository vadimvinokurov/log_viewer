//! log_viewer2-xe0: the JS-owned scroll state (Monaco pattern) — pure math,
//! no DOM, no React. The bead's cap story (docs/notes/2026-12-02-scroll-cap-
//! research.md): WKWebView clamps a native scrollTop to ~2^25 px, so the
//! virtualized table must keep its scroll offset in JS; every px semantic
//! (anchor math in viewportAnchoring.ts) keeps its "px from the content top"
//! meaning, only the engine changes.
import { describe, expect, it } from "vitest";
import {
  LINE_DELTA_PX,
  MIN_THUMB_PX,
  MOMENTUM_EPS,
  MOMENTUM_TAU_MS,
  applyTick,
  applyWheel,
  initialScrollState,
  maxScrollPx,
  setTopPx,
  thumbGeometry,
  topFromThumbTop,
  visibleWindow,
  type ScrollState,
  type ScrollViewport,
} from "./scrollState";
import { ROW_HEIGHT_PX, TABLE_HEADER_PX } from "./viewportAnchoring";

/** 600px-tall viewport over a 100-row file: max = 100*18+18−600 = 1218. */
const GEOM_100: ScrollViewport = { rowCount: 100, viewportPx: 600 };
/** The real synthetic_big.log shape: the file the owner hit the cap with. */
const GEOM_BIG: ScrollViewport = { rowCount: 19_091_723, viewportPx: 600 };

describe("maxScrollPx", () => {
  it("content one header row taller minus the viewport", () => {
    expect(maxScrollPx(GEOM_100)).toBe(100 * ROW_HEIGHT_PX + TABLE_HEADER_PX - 600);
  });
  it("a file that fits the viewport has no scroll range", () => {
    expect(maxScrollPx({ rowCount: 10, viewportPx: 600 })).toBe(0);
  });
  it("an empty file has no scroll range", () => {
    expect(maxScrollPx({ rowCount: 0, viewportPx: 600 })).toBe(0);
  });
});

describe("setTopPx", () => {
  it("clamps below zero and above max, keeps the fraction", () => {
    const s = setTopPx(initialScrollState(), -50, GEOM_100);
    expect(s.topPx).toBe(0);
    const max = maxScrollPx(GEOM_100);
    expect(setTopPx(s, max + 500, GEOM_100).topPx).toBe(max);
    expect(setTopPx(s, 123.5, GEOM_100).topPx).toBe(123.5);
  });
  it("stops an ongoing momentum", () => {
    const dragging = setTopPx(applyWheel(initialScrollState(), 10, 0, 32, GEOM_100, false), 0, GEOM_100);
    expect(dragging.animating).toBe(false);
    // tick with big dt must not move a stopped state regardless of velocity
    expect(applyTick(dragging, 1000, GEOM_100).topPx).toBe(0);
  });
});

describe("wheel", () => {
  it("accumulates pixel deltas (deltaMode 0), deltaY>0 scrolls down", () => {
    let s = initialScrollState();
    s = applyWheel(s, 120, 0, 0, GEOM_100, false);
    s = applyWheel(s, 120, 0, 50, GEOM_100, false);
    expect(s.topPx).toBe(240);
    expect(s.animating).toBe(true);
  });
  it("clamps to the range: a wheel up at the top stays at 0", () => {
    const s = applyWheel(
      applyWheel(initialScrollState(), -120, 0, 0, GEOM_100, false),
      -120,
      0,
      50,
      GEOM_100,
      false,
    );
    expect(s.topPx).toBe(0);
  });
  it("deltaMode 1 (lines) converts at LINE_DELTA_PX per line", () => {
    const s = applyWheel(initialScrollState(), 3, 1, 0, GEOM_100, false);
    expect(s.topPx).toBe(3 * LINE_DELTA_PX);
  });
  it("the first event starts no momentum velocity (no dt yet)", () => {
    const s = applyWheel(initialScrollState(), 120, 0, 100, GEOM_100, false);
    expect(s.velocity).toBe(0);
    expect(s.lastTs).toBe(100);
  });
  it("the second event measures velocity from the event gap", () => {
    let s = applyWheel(initialScrollState(), 100, 0, 0, GEOM_100, false);
    s = applyWheel(s, 100, 0, 50, GEOM_100, false);
    // EMA: 65% of the newest gap estimate (100px/50ms), 35% of the rest.
    expect(s.velocity).toBeCloseTo(2 * 0.65, 10);
    s = applyWheel(s, 100, 0, 100, GEOM_100, false);
    expect(s.velocity).toBeCloseTo(1.3 * 0.35 + 2 * 0.65, 10);
  });
  it("clamps at the bottom edge while the events keep flowing", () => {
    let s = initialScrollState();
    s = applyWheel(s, 20_000, 0, 0, GEOM_100, false);
    s = applyWheel(s, 20_000, 0, 16, GEOM_100, false);
    expect(s.topPx).toBe(maxScrollPx(GEOM_100));
    // But the momentum tail beyond the edge is pre-dead: reaching the edge
    // stops the animation even while the wheel keeps arriving.
    expect(s.animating).toBe(false);
  });
});

describe("wheel verdict = physical wheel (log_viewer2-40e)", () => {
  it("integrates discrete steps with no glide", () => {
    let s = initialScrollState();
    s = applyWheel(s, 120, 0, 0, GEOM_100, true);
    s = applyWheel(s, 120, 0, 50, GEOM_100, true);
    expect(s.topPx).toBe(240);
    expect(s.velocity).toBe(0);
    expect(s.animating).toBe(false);
    expect(s.lastTs).toBe(50);
  });
  it("a wheel event kills an ongoing glide", () => {
    const gliding: ScrollState = {
      ...setTopPx(initialScrollState(), 100, GEOM_100),
      velocity: 3,
      animating: true,
    };
    const s = applyWheel(gliding, 120, 0, 100, GEOM_100, true);
    expect(s.topPx).toBe(220);
    expect(s.velocity).toBe(0);
    expect(s.animating).toBe(false);
  });
  it("a physical wheel at the edge clamps and stays put", () => {
    const s = applyWheel(
      applyWheel(initialScrollState(), -120, 0, 0, GEOM_100, true),
      -120,
      0,
      50,
      GEOM_100,
      true,
    );
    expect(s.topPx).toBe(0);
    expect(s.animating).toBe(false);
  });
});

describe("momentum tick", () => {
  it("integrates the exponential decay in closed form (deterministic)", () => {
    // A settled velocity of +2 px/ms ticks for 100 ms: the exact continuous
    // integral is v*τ*(1−e^(−dt/τ)); the velocity itself shrinks by e^(−dt/τ).
    const scrolled = applyWheel(
      applyWheel(
        applyWheel(initialScrollState(), 100, 0, 0, GEOM_100, false),
        100,
        0,
        50,
        GEOM_100,
        false,
      ),
      100,
      0,
      100,
      GEOM_100,
      false,
    );
    const ticked = applyTick(scrolled, 100, GEOM_100);
    const factor = Math.exp(-100 / MOMENTUM_TAU_MS);
    expect(ticked.topPx).toBeCloseTo(
      300 + scrolled.velocity * MOMENTUM_TAU_MS * (1 - factor),
      4,
    );
    expect(ticked.velocity).toBeCloseTo(scrolled.velocity * factor, 10);
    expect(ticked.animating).toBe(true);
  });
  it("stops below the EPS and freezes the state", () => {
    const drifting = { ...setTopPx(initialScrollState(), 100, GEOM_100), velocity: MOMENTUM_EPS, animating: true };
    const ticked = applyTick(drifting, 16, GEOM_100);
    expect(ticked.animating).toBe(false);
    expect(applyTick(ticked, 16, GEOM_100).topPx).toBe(ticked.topPx);
  });
  it("clamps at the bottom edge and stops there", () => {
    const drifting = { ...setTopPx(initialScrollState(), 100, GEOM_100), velocity: 50_000, animating: true };
    const ticked = applyTick(drifting, 60000, GEOM_100);
    expect(ticked.topPx).toBe(maxScrollPx(GEOM_100));
    expect(ticked.animating).toBe(false);
  });
  it("clamps at the top edge and stops there", () => {
    const drifting = { ...setTopPx(initialScrollState(), 100, GEOM_100), velocity: -50_000, animating: true };
    const ticked = applyTick(drifting, 60000, GEOM_100);
    expect(ticked.topPx).toBe(0);
    expect(ticked.animating).toBe(false);
  });
});

describe("cap immunity (log_viewer2-xe0)", () => {
  it("a 19M-row file scrolls its whole range past the WebKit 2^25 px cap", () => {
    const max = maxScrollPx(GEOM_BIG);
    // The native clamp the owner hit: the last reachable row was 1,864,134,
    // i.e. a scrollTop cap of 2^25−1. The JS state must not share it.
    expect(max).toBeGreaterThan(2 ** 25);
    const bottom = setTopPx(initialScrollState(), max, GEOM_BIG);
    expect(bottom.topPx).toBe(max);
    // And the bottom rows sit inside the rendered window there.
    const w = visibleWindow(bottom.topPx, GEOM_BIG, 0);
    expect(w.first + w.count).toBe(GEOM_BIG.rowCount);
  });
});

describe("thumbGeometry", () => {
  it("scales the thumb viewport/total and maps top through the track", () => {
    const total = maxScrollPx(GEOM_100) + GEOM_100.viewportPx;
    const thumb = thumbGeometry(setTopPx(initialScrollState(), 0, GEOM_100).topPx, GEOM_100, 400);
    expect(thumb.hidden).toBe(false);
    expect(thumb.thumbPx).toBeCloseTo((GEOM_100.viewportPx / total) * 400, 6);
    expect(thumb.thumbTopPx).toBe(0);
    const half = thumbGeometry(
      setTopPx(initialScrollState(), maxScrollPx(GEOM_100) / 2, GEOM_100).topPx,
      GEOM_100,
      400,
    );
    expect(half.thumbTopPx).toBeCloseTo((400 - (GEOM_100.viewportPx / total) * 400) / 2, 3);
  });
  it("never below the minimum thumb and hidden when the file fits", () => {
    // A 19M-row file: the proportional thumb is far under the 30px minimum.
    const thumb = thumbGeometry(setTopPx(initialScrollState(), 0, GEOM_BIG).topPx, GEOM_BIG, 400);
    expect(thumb.thumbPx).toBe(MIN_THUMB_PX);
    expect(thumbGeometry(0, { rowCount: 3, viewportPx: 600 }, 400).hidden).toBe(
      true,
    );
  });
  it("inverse mapping: thumb-top to top keeps the drag 1:1", () => {
    const track = 400;
    const max = maxScrollPx(GEOM_100);
    const thumb = thumbGeometry(
      setTopPx(initialScrollState(), max / 2, GEOM_100).topPx,
      GEOM_100,
      track,
    );
    // Round trip: the thumb top at half the range maps back to half the range.
    expect(topFromThumbTop(GEOM_100, track, thumb.thumbTopPx)).toBeCloseTo(max / 2, 6);
    // The ends are exact.
    expect(topFromThumbTop(GEOM_100, track, 0)).toBe(0);
    expect(topFromThumbTop(GEOM_100, track, track - thumb.thumbPx)).toBe(max);
  });
  it("click jump: a pointer position centers the thumb there", () => {
    const track = 400;
    const max = maxScrollPx(GEOM_100);
    const thumbPx = thumbGeometry(0, GEOM_100, track).thumbPx;
    // A pointer at the middle of the track puts the thumb's center there,
    // so the thumb top sits half a thumb above the pointer.
    const fromClick = topFromThumbTop(GEOM_100, track, track / 2 - thumbPx / 2);
    expect(fromClick).toBeCloseTo(((track / 2 - thumbPx / 2) / (track - thumbPx)) * max, 6);
  });
});

describe("visibleWindow", () => {
  it("first is the overscanned top; the window covers viewport + overscan", () => {
    const w = visibleWindow(setTopPx(initialScrollState(), 419, GEOM_100).topPx, GEOM_100, 20);
    // first VisibleIndex = floor(419/18) = 23; the painted window starts
    // 20 rows above it (parity with the old virtualizer's items[0]).
    expect(w.first).toBe(Math.floor(419 / ROW_HEIGHT_PX) - 20);
    // Bottom overlaps through ceil((419+600)/18) = 57; count to 57 + 20.
    expect(w.first + w.count).toBe(Math.ceil(1019 / ROW_HEIGHT_PX) + 20);
  });
  it("the top overscan clamps at row 0 (parity with the old window)", () => {
    // viewport 90px (5 rows), top 0: exactly 5 + 150 rows painted, like the
    // old virtualizer's items at scrollTop 0.
    const w = visibleWindow(0, { rowCount: 1000, viewportPx: 90 }, 150);
    expect(w.first).toBe(0);
    expect(w.count).toBe(5 + 150);
  });
  it("at the top edge no overscan bleeds below row 0", () => {
    const w = visibleWindow(0, { rowCount: 3, viewportPx: 600 }, 20);
    expect(w.first).toBe(0);
    expect(w.count).toBe(3);
  });
  it("an empty file renders nothing", () => {
    const w = visibleWindow(0, { rowCount: 0, viewportPx: 600 }, 20);
    expect(w.first).toBe(0);
    expect(w.count).toBe(0);
  });
});
