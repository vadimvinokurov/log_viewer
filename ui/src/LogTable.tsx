import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ChunkPlanner,
  type RowDto,
  type StampedRow,
} from "./table";
import { missingRanges, messageCopyText, rawCopyText } from "./selection";
import type { SelectionState } from "./selection";
import type { PinItem } from "./pins";
import { pinMenuState } from "./pins";
import { ContextMenu, type ContextMenuProps } from "./ContextMenu";
import { ipc } from "./ipcClient";
import { console_ } from "./uiConsole";
import type { CopyMode, TransitionCapture } from "./uiConsole";
import type { TransitionFrameState } from "./state";
import { overlaySegments, type HighlightSpan } from "./highlights";
import { WheelClassifier } from "./wheelClassifier";
import {
  ROW_HEIGHT_PX,
  anchorScrollTop,
  resolveLineIndex,
  type ViewportInfo,
} from "./viewportAnchoring";
import {
  applyTick,
  applyWheel,
  firstVisibleIndex,
  initialScrollState,
  maxScrollPx,
  setTopPx,
  thumbGeometry,
  topFromThumbTop,
  visibleWindow,
  type ScrollState,
  type ScrollViewport,
} from "./scrollState";
import {
  columnGridTemplate,
  columnTotal,
  effectiveWidths,
  type ColumnKey,
  type ColumnWidths,
} from "./columnWidths.ts";
// The row height lives in the pure anchoring module now (§4); re-exported
// for the existing import sites.
export { ROW_HEIGHT_PX };

/** The transition window's prefetched band on each side of the viewport
 *  (spec 2026-12-01-transition-frame): rows are cheap, the backend builds
 *  the window in one pass. */
const TRANSITION_OVERSCAN_ROWS = 150;

export interface LogTableHandle {
  /** Scroll so that the 1-based line number is centered in the viewport. */
  scrollToRow(lineNo: number): void;
  /** Wheel integration (log_viewer2-xe0): ONE handler behind both paths —
   *  the native wheel listener and this headless action share wheelAction.
   *  deltaY in px (deltaMode 0), optional ts for the momentum estimate. */
  wheel(deltaY: number, ts?: number): void;
  /** Thumb-drag equivalent for the headless harness: jump to the fraction
   *  of the full scroll range (0 = top, 1 = file end). */
  scrollToFraction(fraction: number): void;
  /** Direct px write (the headless equivalent of the old programmatic
   *  native scrollTop write): clamps, kills the momentum. Tests and the
   *  RPC harness drive scrolling through this + viewport(). */
  scrollTop(px: number): void;
  /** Copy the selection (raw lines or Message column, §4); resolves to
   * the text that was put on the clipboard. */
  copy(mode: CopyMode): Promise<string>;
  /** Viewport scroll state incl. the live anchor (§4, qt7.3): identity and
   * offset of the next anchor row — the first visible row, or the on-screen
   * selection pivot (2026-11-25). Assertions use this text RPC, never the
   * DOM. Null without a mounted viewport. */
  viewport(): ViewportInfo | null;
  /** Pre-change capture of the viewport facts one transition needs (spec
   * 2026-12-01-transition-frame): data plumbing only — every decision is
   * the backend's compose_plan. Null without a mounted viewport. */
  transitionCapture(): Promise<TransitionCapture | null>;
}

interface Props {
  rowCount: number;
  /** Bumped when a new file was loaded: full reset incl. scrollTop = 0 (§4). */
  fileEpoch: number;
  /** Bumped on every applied visibility snapshot (§7): chunk cache and rows
   *  map reset only; scrollTop stays (the anchor is qt7.3's job, §4). */
  visibilityEpoch: number;
  selection: SelectionState;
  /** §12 snapshot pin list: drives the context menu's §4 Pin/Unpin
   *  presence (evaluation lives in the pins.ts pure module). */
  pins: PinItem[];
  /** USER column widths (design 2026-11-25-column-resize); the effective
   *  Message width is computed here from the measured viewport. */
  columnWidths: ColumnWidths;
  /** The applied transition slice (spec 2026-12-01-transition-frame): the
   *  console's `transition` event carries the backend's composed frame. The
   *  install effect swaps rows + scrollTop atomically on the epoch bump; a
   *  null/older slice is the streaming fallback (planner reset only). */
  transition: TransitionFrameState | null;
  /** Drag on a header border: set one column's user width (live resize). */
  onColumnSet(key: ColumnKey, px: number): void;
  /** Drag end: persist the widths fire-and-forget. */
  onColumnCommit(): void;
  /** Double-click on a header border: reset to the §4 default. */
  onColumnReset(key: ColumnKey): void;
  /** Row click: kind comes from the modifiers (§4 click/ctrl/shift). */
  onRowClick(index: number, kind: "click" | "toggle" | "range"): void;
}

/**
 * The main table (§4): four columns, fixed 23-px rows, pixel virtualization
 * over millions of rows via chunked get_rows loads. Level colors whole-row
 * text (§3.1); line number, time and uncategorized-message neutrals come
 * from the design tokens. Selection/context menu/copy land in qt7.2.
 */
export const LogTable = forwardRef<LogTableHandle, Props>(function LogTable(
  { rowCount, fileEpoch, visibilityEpoch, selection, transition, pins, columnWidths, onColumnSet, onColumnCommit, onColumnReset, onRowClick },
  ref,
) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const plannerRef = useRef(new ChunkPlanner());
  /** The rows cache, visibility-stamped (design 2026-11-25-flicker): every
   *  write stamps with the current visibility epoch; painted reads show any
   *  epoch's entry (stale-while-revalidate), current-truth reads go through
   *  ChunkPlanner.currentStamped. */
  const [rows, setRows] = useState<Map<number, StampedRow>>(new Map());
  /** §9 (exx.2): the message spans per visible index, kept beside the row
   *  cache (the rows DTO is the table.ts shape, which is outside this
   *  task's file list — the spans are overwritten per chunk/range together
   *  with the rows, so a span entry and its row entry stay epoch-consistent
   *  at every index). */
  const [spans, setSpans] = useState<Map<number, HighlightSpan[]>>(new Map());
  const inFlightRef = useRef(false);
  // Live mirror of the rows cache for callbacks that must not re-create
  // across renders (the line probes below, §4 qt7.3). The mirror tracks
  // painted data of ANY epoch: entries survive epoch bumps (stale-while-
  // revalidate, design 2026-11-25-flicker); current-truth readers gate via
  // ChunkPlanner.currentStamped.
  const rowsRef = useRef<Map<number, StampedRow>>(rows);
  useLayoutEffect(() => {
    rowsRef.current = rows;
  }, [rows]);
  // The applied transition slice + its px capture; the install effect below
  // keyed [visibilityEpoch] swaps rows+scrollTop atomically (spec
  // 2026-12-01-transition-frame). No local anchor/recapture machinery: the
  // capture reads the live viewport facts, the install applies the backend's
  // frame.
  const capturePxRef = useRef<{ first: number | null; pivot: number | null }>({
    first: null,
    pivot: null,
  });
  // The installed frame's anchor (viewport() reports it; null without any
  // applied frame yet).
  const appliedAnchorRef = useRef<{ index: number; line: number } | null>(null);

  // Current epoch pair in a ref: the in-flight fetch loop cannot read the
  // effect closure for the freshest value once a newer effect has re-run.
  const epochsRef = useRef({ file: fileEpoch, visibility: visibilityEpoch });
  useLayoutEffect(() => {
    epochsRef.current = { file: fileEpoch, visibility: visibilityEpoch };
  }, [fileEpoch, visibilityEpoch]);
  // Viewport coords where the context menu stands (§4: nothing selected -
  // no menu; selection is non-empty when the menu fires its commands).
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);

  // --- JS-owned scroll state (log_viewer2-xe0) ----------------------------
  // WKWebView clamps a native scrollTop to ~2^25 px (~1.86M rows at 18px),
  // so the scroll offset left the DOM engine entirely (the Monaco pattern):
  // scrollState.ts holds a deterministic (topPx, velocity) record; the
  // scroller below has no overflow range, rows paint from the rendered
  // `topPx` and input events (wheel/keyboard/scrollbar) mutate the record.
  // The px axis is the same one native scrollTop occupied ("px from the
  // content top"), so every anchorScrollTop call site here keeps its exact
  // §4/§8 math. The wide-overscan decision (owner 2026-12-01: blank bands
  // while scrubbing, 150 rows ≈ 2.7KB px on each side) carries over as the
  // painted window's overscan.
  const scrollRefState = useRef<ScrollState>(initialScrollState());
  // The wheel-vs-continuous classifier (log_viewer2-40e, the VS Code port):
  // the same ring buffer over the gesture's raw deltas routes the verdict
  // into applyWheel — a physical mouse wheel scrolls discretely, a trackpad
  // glide keeps the momentum tail.
  const classifierRef = useRef(new WheelClassifier());
  const [topPx, setTopRender] = useState(0);
  // The viewport height mirrors the width below (the §4 geometry input).
  const [vh, setVh] = useState(0);
  const geomRef = useRef<ScrollViewport>({ rowCount, viewportPx: 0 });
  // Render-pure geometry: the painted window derives from THIS object (the
  // committed rowCount/vh), the ref above serves the event handlers.
  const geom: ScrollViewport = { rowCount, viewportPx: vh };
  useLayoutEffect(() => {
    geomRef.current = geom;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowCount, vh]);
  /** Every transition routes here: swap the live record and, when the px
   *  moved, schedule the render (setState bails on an identical px). */
  const applyScroll = (next: ScrollState) => {
    scrollRefState.current = next;
    setTopRender(next.topPx);
  };
  // The momentum rAF loop: one loop per glide; `frameRef`'s 0 sentinel makes
  // the first frame measure-only (a dt of 0 is meaningful in the closed
  // form, so it must not tick).
  const rafRef = useRef<number | null>(null);
  const frameRef = useRef(0);
  const stopMomentum = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      frameRef.current = 0;
    }
  };
  const startMomentum = () => {
    if (rafRef.current !== null) {
      return;
    }
    const step = (ts: number) => {
      rafRef.current = null;
      const prev = frameRef.current;
      frameRef.current = ts;
      if (prev === 0) {
        rafRef.current = requestAnimationFrame(step);
        return;
      }
      const next = applyTick(scrollRefState.current, ts - prev, geomRef.current);
      applyScroll(next);
      if (next.animating) {
        rafRef.current = requestAnimationFrame(step);
      } else {
        frameRef.current = 0;
      }
    };
    rafRef.current = requestAnimationFrame(step);
  };
  // Unmount: the loop must not tick a dead component.
  useEffect(() => stopMomentum, []);
  /** Direct positioning (installs, §8 jumps, thumb drags, keyboard): clamps
   *  and kills the glide — a direct gesture never inherits momentum. */
  const jumpToPx = (px: number) => {
    stopMomentum();
    applyScroll(setTopPx(scrollRefState.current, px, geomRef.current));
  };
  /** The wheel transition (ONE handler behind both paths, rule 6 text RPC:
   *  the native wheel listener and the headless wheel action go here). The
   *  raw deltas classify first (accept must precede the verdict — this very
   *  event counts), then the verdict routes the gesture: a physical wheel
   *  integrates discretely with the momentum dead, a continuous stream
   *  glides as before. */
  const wheelAction = (deltaY: number, deltaMode: number, tsMs: number, deltaX = 0) => {
    stopMomentum(); // a new event re-seeds the glide from the freshest estimate
    classifierRef.current.accept(deltaX, deltaY);
    const next = applyWheel(
      scrollRefState.current,
      deltaY,
      deltaMode,
      tsMs,
      geomRef.current,
      classifierRef.current.isPhysicalMouseWheel(),
    );
    applyScroll(next);
    if (next.animating) {
      startMomentum();
    }
  };

  // Viewport width for the effective column widths (design
  // 2026-11-25-column-resize): a ResizeObserver keeps it live — window
  // resizes and the side panel both change the table's viewport width.
  const [vw, setVw] = useState(0);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    setVw(el.clientWidth);
    setVh(el.clientHeight);
    const ro = new ResizeObserver(() => {
      setVw(el.clientWidth);
      setVh(el.clientHeight);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const effective = effectiveWidths(columnWidths, vw);

  /** Drag one header border (design 2026-11-25-column-resize): listeners
   *  live on the WINDOW so a mouseup outside the webview still ends the
   *  drag; mouseup commits the widths (fire-and-forget persist). The drag
   *  anchors on the VISIBLE (effective) width — review finding 2: for
   *  Message, anchoring on the hidden user width builds a dead zone the
   *  handle must grow out of before it visibly moves again. */
  const startResize = (key: ColumnKey, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const start = effective[key];
    const move = (ev: MouseEvent) =>
      onColumnSet(key, start + (ev.clientX - startX));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      onColumnCommit();
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  // New file (file epoch): throw away the cache, restart chunk planning and
  // also reset the scroll — a new file starts at the top (§4). Selection
  // indexes are per file (the reducer clears them at load-request).
  // Layout effects so the reset beats the chunk-fetch effect below in the
  // same commit — otherwise the planner still looks loaded and nothing
  // refetches (this regressed with the dsq.3 visibility epoch).
  useLayoutEffect(() => {
    plannerRef.current.reset();
    rowsRef.current = new Map(); // mirror cleared in the same flush: a probe
    // must not read the old sequence. A new file repaints from blank (no
    // frame of the old file applies).
    appliedAnchorRef.current = null;
    capturePxRef.current = { first: null, pivot: null };
    setRows(new Map());
    setSpans(new Map());
    inFlightRef.current = false;
    setMenuPos(null);
    // A new file starts at the top and has no usable anchor (§2/§4).
    jumpToPx(0);
    // rowCount changes together with fileEpoch (the load carries the new
    // line count); the epoch alone is the intended trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileEpoch]);

  // Visibility change (§7): one install effect owns the whole bump (spec
  // 2026-12-01-transition-frame). With a frame (the console's `transition`
  // event, same epoch): REPLACE the rows/spans maps wholesale — no entry of
  // a past epoch can ever paint at an in-window index (the 2026-12-01
  // mixed-frame soup is impossible by construction) — and write the anchored
  // scrollTop pre-paint; the rowCount prop is already the new count in this
  // commit, so nothing clamps mid-air. Without a frame (null capture — no
  // mounted viewport, or a file reload between epochs): planner reset only;
  // the streaming refill applies, scrollTop untouched (stale-while-
  // revalidate keeps the painted cells until chunks land, exactly as before).
  useLayoutEffect(() => {
    const slice =
      transition !== null && transition.epoch === visibilityEpoch
        ? transition
        : null;
    if (slice === null || slice.frame.window === null) {
      plannerRef.current.reset();
      inFlightRef.current = false;
      return;
    }
    const win = slice.frame.window;
    const stamped = new Map<number, StampedRow>();
    const nextSpans = new Map<number, HighlightSpan[]>();
    win.rows.forEach((row, offset) => {
      stamped.set(win.windowStart + offset, {
        row,
        epoch: visibilityEpoch,
      });
      nextSpans.set(win.windowStart + offset, row.spans ?? []);
    });
    // The mirror is current before any same-commit reader (probes/copy).
    rowsRef.current = stamped;
    plannerRef.current.reset();
    inFlightRef.current = false;
    setRows(stamped);
    setSpans(nextSpans);
    const viewport = scrollRef.current;
    // The install scrollTop derives from the capture's exact px (pivot won
    // when captured, else the first row; past-end anchors go to the max).
    const capturePx =
      win.anchorIndex === null
        ? null
        : capturePxRef.current.pivot ?? capturePxRef.current.first ?? 0;
    const anchorLine =
      win.anchorIndex !== null
        ? (win.rows[win.anchorIndex - win.windowStart]?.line_no ?? null)
        : null;
    appliedAnchorRef.current =
      win.anchorIndex !== null && anchorLine !== null
        ? { index: win.anchorIndex, line: anchorLine }
        : null;
    if (viewport) {
      // The same anchorScrollTop px math (§4) — written into the JS scroll
      // state instead of a native scrollTop (log_viewer2-xe0).
      jumpToPx(
        anchorScrollTop(
          win.anchorIndex,
          { line: anchorLine ?? 0, offsetPx: capturePx ?? 0 },
          rowCount,
          viewport.clientHeight,
        ),
      );
    }
    // The slice is paired with the epoch by the reducer (one commit);
    // rowCount rides as a dep so a same-commit count change cannot race the
    // clamp math. transition is per-epoch and cannot regress.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transition, visibilityEpoch, rowCount]);

  /** §4 copy: raw lines (Ctrl+C / Copy) or the Message column. Rows missing
   * from the visible cache are fetched first. Resolves to the copy text. */
  const copy = async (mode: CopyMode): Promise<string> => {
    const indexes = [...selection.selected].sort((a, b) => a - b);
    if (!indexes.length) {
      return "";
    }
    const merged = await resolveRows(indexes);
    const selectedRows = indexes
      .map((i) => merged.get(i))
      .filter((row): row is RowDto => row !== undefined);
    const text =
      mode === "raw" ? rawCopyText(selectedRows) : messageCopyText(selectedRows);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Headless/plain-browser contexts may reject the clipboard; the text
      // is still resolved for assertions (the e2e/live stubs read it).
    }
    return text;
  };

  // Visual items of the current layout pass (also the fetch effect's input):
  // the painted window derives from the rendered topPx (log_viewer2-xe0).
  const win = visibleWindow(topPx, geom, TRANSITION_OVERSCAN_ROWS);
  // Painted maps are the LIVE maps now: the install effect replaces them
  // wholesale on the transition commit (spec 2026-12-01-transition-frame),
  // so no entry of a past epoch can paint at an in-window index.
  const paintedRows = rows;
  const paintedSpans = spans;
  const paintedSelection = selection;

  /** Visible rows by index for a set of indexes (copy, §4 menu pin
   *  evaluation): the cache's CURRENT-TRUTH entries (epoch-gated — a stale
   *  entry is treated as missing, the fetched rows are fresh) plus the
   *  missing ranges fetched in one get_rows call each. */
  const resolveRows = useCallback(
    async (indexes: number[]): Promise<Map<number, RowDto>> => {
      const currentEpoch = epochsRef.current.visibility;
      const merged = new Map<number, RowDto>();
      for (const [index, entry] of rows.entries()) {
        if (entry.epoch === currentEpoch) {
          merged.set(index, entry.row);
        }
      }
      for (const range of missingRanges(indexes, rowCount, new Set(merged.keys()))) {
        const chunk = await ipc().getRows(range.start, range.end - range.start);
        ChunkPlanner.fromChunk(chunk, range.start).forEach((row, idx) =>
          merged.set(idx, row),
        );
      }
      return merged;
    },
    [rows, rowCount],
  );

  /** Resolves a visible row's 1-based line_no by index: a current-truth
   *  (epoch-gated) cache read first, else one get_rows(i, 1) probe; probes
   *  land in the rows cache stamped with the epoch at call time (§4 qt7.3).
   *  Still the §8 scroll-to-row and the transition-capture probe helper;
   *  the transition itself no longer probes (backend frame protocol). */
  const lineAt = useCallback(async (index: number): Promise<number | null> => {
    const cached = ChunkPlanner.currentStamped(
      rowsRef.current,
      index,
      epochsRef.current.visibility,
    );
    if (cached) {
      return cached.row.line_no;
    }
    const epochAtCall = { ...epochsRef.current };
    try {
      const chunk = await ipc().getRows(index, 1);
      const raw = chunk[0];
      if (!raw) {
        return null;
      }
      const dto = ChunkPlanner.toRow(raw);
      if (
        epochAtCall.file === epochsRef.current.file &&
        epochAtCall.visibility === epochsRef.current.visibility
      ) {
        setRows((prev) =>
          new Map(prev).set(index, {
            row: dto,
            epoch: epochAtCall.visibility,
          }),
        );
        setSpans((prev) => new Map(prev).set(index, raw.spans ?? []));
      }
      return dto.line_no;
    } catch {
      return null;
    }
  }, []);

  // §4 §8 scroll-to-row: center the given 1-based line in the viewport. The
  // line resolves through the VISIBLE sequence (it shifts under filters),
  // via binary-search probes like every line→index query (qt7.3). A line
  // that is not visible (or past the end) is not scrolled to.
  const scrollToRow = useCallback(
    (lineNo: number): void => {
      void (async () => {
        const viewport = scrollRef.current;
        const index = await resolveLineIndex(lineNo, rowCount, lineAt);
        const half = Math.floor((viewport?.clientHeight ?? 0) / 2);
        if (!viewport || index === null) {
          return;
        }
        // Identical px math to the pre-anchoring helper: index*ROW - h/2,
        // clamped by the anchoring formula; written into the JS scroll
        // state (§4, log_viewer2-xe0).
        jumpToPx(
          anchorScrollTop(
            index,
            { line: lineNo, offsetPx: half },
            rowCount,
            viewport.clientHeight,
          ),
        );
      })();
    },
    [rowCount, lineAt],
  );

  const viewportInfo = useCallback((): ViewportInfo | null => {
    const viewport = scrollRef.current;
    if (!viewport) {
      return null;
    }
    // The installed frame's anchor: the backend resolved it (§4 text RPC).
    // scrollTop is the JS scroll state's px (same axis the native scrollTop
    // occupied — log_viewer2-xe0).
    const live = appliedAnchorRef.current;
    const top = scrollRefState.current.topPx;
    return {
      scrollTop: top,
      scrollLeft: viewport.scrollLeft,
      anchor: live ? { ...live } : null,
      anchorOffsetPx: live ? live.index * ROW_HEIGHT_PX - top : 0,
    };
  }, []);

  /** §7 transition capture (spec 2026-12-01-transition-frame): the pre-change
   *  viewport facts, read from the current-epoch cache with 1-row probes for
   *  the misses. The exact px offsets ride capturePxRef — the install's
   *  scrollTop derives from them, not from the wire's rounded rows. */
  const transitionCapture = useCallback(async (): Promise<
    TransitionCapture | null
  > => {
    const viewport = scrollRef.current;
    if (!viewport) {
      return null;
    }
    const top = scrollRefState.current.topPx;
    const viewportRows = Math.ceil(viewport.clientHeight / ROW_HEIGHT_PX);
    // The first VISIBLE row (§4): its bottom edge is the first below the
    // content top — floor(top/ROW) (the old virtualizer .find returned the
    // same index). Bottom below the top edge = on-screen.
    const firstVisible = firstVisibleIndex(top);
    const probe = async (index: number, px: number) => {
      const line =
        ChunkPlanner.currentStamped(
          rowsRef.current,
          index,
          epochsRef.current.visibility,
        )?.row.line_no ?? (await lineAt(index));
      if (line === null) {
        return { line: null, offsetRows: 0 };
      }
      // Math.round(-9/18) = -0; normalize so consumers never see -0.
      const offsetRows = Math.round(px / ROW_HEIGHT_PX);
      return { line, offsetRows: offsetRows === 0 ? 0 : offsetRows };
    };
    if (rowCount === 0) {
      return { first: null, pivot: null, viewportRows, overscanRows: TRANSITION_OVERSCAN_ROWS, selectedLines: [] };
    }
    const firstPx = firstVisible * ROW_HEIGHT_PX - top;
    const first = await probe(firstVisible, firstPx);
    // Pivot: the selection anchor's row, only while it is painted on screen
    // (the backend repeats the same on-screen test) — uncached anchors probe.
    let pivot: TransitionCapture["pivot"] = null;
    const anchor = selection.anchor;
    if (anchor !== null) {
      const pivotPx = anchor * ROW_HEIGHT_PX - top;
      if (pivotPx > -ROW_HEIGHT_PX && pivotPx < viewport.clientHeight) {
        const facts = await probe(anchor, pivotPx);
        if (facts.line !== null) {
          pivot = { line: facts.line, offsetRows: facts.offsetRows };
        }
      }
    }
    const selectedLines: number[] = [];
    for (const index of [...selection.selected].sort((a, b) => a - b)) {
      const facts = await probe(index, index * ROW_HEIGHT_PX - top);
      if (facts.line !== null) {
        selectedLines.push(facts.line);
      }
    }
    capturePxRef.current = {
      first: firstPx,
      pivot: pivot === null || anchor === null ? null : anchor * ROW_HEIGHT_PX - top,
    };
    return {
      first: first.line === null ? null : { line: first.line, offsetRows: first.offsetRows },
      pivot,
      viewportRows,
      overscanRows: TRANSITION_OVERSCAN_ROWS,
      selectedLines,
    };
    // Render-scope reads: topPx (JS scroll state), selection, lineAt
    // (stable), epochs/rows via refs. The capture re-reads everything live
    // at call time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection, lineAt]);

  useImperativeHandle(
    ref,
    () => ({
      scrollToRow,
      wheel: (deltaY: number, ts?: number) =>
        wheelAction(deltaY, 0, ts ?? 0),
      scrollToFraction: (fraction: number) =>
        jumpToPx(Math.max(0, Math.min(1, fraction)) * maxScrollPx(geomRef.current)),
      scrollTop: (px: number) => jumpToPx(px),
      copy,
      viewport: viewportInfo,
      transitionCapture,
    }),
    [rowCount, copy, scrollToRow, viewportInfo, transitionCapture],
  );

  // §4: Ctrl+C (also Cmd+C on macOS) copies the selection's raw lines.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === "c" || e.key === "с") && selection.selected.length) {
        e.preventDefault();
        void copy("raw");
      } else if (e.key === "Escape") {
        setMenuPos(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selection, copy]);

  // Fetch chunks when the visible window moves (and after a chunk resolves).
  // The loop is epoch-aware: an epoch bump during an in-flight get_rows
  // invalidates that chunk (it indexes the OLD sequence), so the result is
  // dropped - stale rows would otherwise pollute the fresh lines cache and
  // the anchor's binary-search probes would resolve off them. All inputs
  // (range, row count, epochs) read LIVE from refs and the virtualizer, not
  // from an effect closure: an anchor-restore scroll jump mid-batch must not
  // leave the new region unfetched (owner bug 2026-11-25: the in-flight
  // batch's continuation planned the closure's stale range and the fresh
  // viewport stayed blank until any scroll).
  const rowCountRef = useRef(rowCount);
  useLayoutEffect(() => {
    rowCountRef.current = rowCount;
  }, [rowCount]);
  // A plan request that collided with an in-flight batch; the batch's
  // finally consumes it (pending is always set WITH a live batch, so the
  // retry always has a consumer).
  const replanPendingRef = useRef(false);
  useLayoutEffect(() => {
    const planAndLoad = () => {
      // The LIVE window (the state ref can be ahead of the rendered topPx
      // mid-gesture); a fresh read per invocation keeps the batch
      // continuation on the freshest range.
      const lv = visibleWindow(
        scrollRefState.current.topPx,
        geomRef.current,
        TRANSITION_OVERSCAN_ROWS,
      );
      if (!lv.count) {
        return;
      }
      if (inFlightRef.current) {
        replanPendingRef.current = true;
        return;
      }
      const first = lv.first;
      const last = lv.first + lv.count - 1;
      const ranges = plannerRef.current.plan(first, last, rowCountRef.current);
      if (!ranges.length) {
        return;
      }
      inFlightRef.current = true;
      void (async () => {
        try {
          for (const range of ranges) {
            const epochAtCall = { ...epochsRef.current };
            const chunk = await ipc().getRows(range.start, range.end - range.start);
            // The epoch moved while this chunk was in flight: its indexes
            // no longer address the current sequence. Drop it (the fresh
            // epoch's effects re-plan their own chunks).
            if (
              epochAtCall.file !== epochsRef.current.file ||
              epochAtCall.visibility !== epochsRef.current.visibility
            ) {
              break;
            }
            setRows((prev) => {
              const next = new Map(prev);
              // Fresh chunk under the current epoch: restamped entries.
              ChunkPlanner.fromChunkStamped(
                chunk,
                range.start,
                epochsRef.current.visibility,
              ).forEach((entry, idx) => next.set(idx, entry));
              return next;
            });
            // The chunk's spans land beside the rows (exx.2): the adapter
            // already converted the byte offsets to JS string indexes.
            setSpans((prev) => {
              const next = new Map(prev);
              chunk.forEach((row, offset) =>
                next.set(range.start + offset, row.spans ?? []),
              );
              return next;
            });
            plannerRef.current.markLoaded(range.start);
          }
        } catch {
          // A failed chunk must not keep its planner inFlight slot forever:
          // unmark so the next plan retries it; loaded ranges stay loaded.
          ranges.forEach((r) => plannerRef.current.markFailed(r.start));
        } finally {
          inFlightRef.current = false;
          // Every batch end re-plans the LIVE range; a collision's pending
          // request rides along (the retry is epoch-safe: the fetch validity
          // is decided per chunk by the epochAtCall comparison above).
          replanPendingRef.current = false;
          planAndLoad();
        }
      })();
    };
    planAndLoad();
    // The painted window's boundaries are the deps: a sub-row px move that
    // keeps the same first/last row needs no refetch. Epochs are deps too:
    // an equal-count file or visibility change resets the planner above but
    // keeps the range, so the refetch would otherwise never trigger.
  }, [win.first, win.count, rowCount, fileEpoch, visibilityEpoch]);

  // §4 scrolling, log_viewer2-xe0: the wheel integrates into the JS scroll
  // state (the listener is passive:false, otherwise the engine would try a
  // native scroll on every event); ONE handler behind both paths — the
  // native event and the headless `wheel` action both call wheelAction.
  // Horizontal deltas keep the native scroller (§4 wheel tilt; trackpad
  // two-finger horizontal flicks are treated the same, spec interpretation).

  const onRowActivate = (index: number, e: React.MouseEvent) => {
    // Menu closes on any row interaction; the click kind follows §4:
    // shift = extend from anchor, ctrl/cmd = toggle, plain = select one.
    setMenuPos(null);
    onRowClick(
      index,
      e.shiftKey ? "range" : e.metaKey || e.ctrlKey ? "toggle" : "click",
    );
  };

  const openMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    // §4: the menu is a menu over the selection - empty selection opens it
    // for nothing, so it opens only on a selection. The pin evaluation is
    // reset with the menu: a stale state from a previous open would paint
    // wrong presence for one frame before the probes resolve.
    if (selection.selected.length) {
      setMenuPin({ canPin: false, canUnpin: false, lines: [] });
      setMenuPos({ x: e.clientX, y: e.clientY });
    }
  };

  // §4 q1f.1: menu Pin/Unpin presence + targets, evaluated from the rows
  // cache (missing selected rows load via one get_rows call each, like
  // copy) against the snapshot's pin list — the pure decision lives in
  // pins.ts. The evaluation is async (probes), so the menu opens with the
  // not-yet-evaluated default (Pin light on an unvisited selection, Unpin
  // dim) and updates when the probes resolve. Menu interactions close it
  // and selection is fixed while it stands, so [menuPos] is the full input.
  const [menuPin, setMenuPin] = useState({ canPin: false, canUnpin: false, lines: [] as number[] });
  useEffect(() => {
    if (!menuPos || selection.selected.length === 0) {
      return;
    }
    let cancelled = false;
    void (async () => {
      const indexes = [...selection.selected].sort((a, b) => a - b);
      const merged = await resolveRows(indexes);
      if (cancelled) {
        return;
      }
      const selectedRows = indexes
        .map((i) => merged.get(i))
        .filter((row): row is RowDto => row !== undefined)
        .map((row) => ({ line: row.line_no, message: row.message }));
      setMenuPin({
        ...pinMenuState(pins, selectedRows),
        lines: selectedRows.map((r) => r.line),
      });
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menuPos]);

  /** §9 Message cell content (exx.2): with spans, the text is cut at the
   *  segment boundaries (overlaySegments composes the stacked translucent
   *  layers) and every matched range renders its rectangle BEHIND the text;
   *  the level tint stays underneath on the row (the marks carry no text
   *  color, color inherit). The plain path avoids per-cell work for the
   *  overwhelmingly common span-less case. */
  const renderMessage = (index: number, row: RowDto | undefined): ReactNode => {
    if (!row) {
      return "";
    }
    const rowSpans = paintedSpans.get(index);
    if (!rowSpans || rowSpans.length === 0) {
      return row.message;
    }
    const segments = overlaySegments(row.message.length, rowSpans);
    if (segments.length === 0) {
      return row.message;
    }
    const parts: ReactNode[] = [];
    let cursor = 0;
    segments.forEach((segment, i) => {
      if (segment.start > cursor) {
        parts.push(row.message.slice(cursor, segment.start));
      }
      parts.push(
        <span
          key={i}
          data-message-mark={i}
          style={{
            background: segment.background,
            color: "inherit",
            borderRadius: 2,
          }}
        >
          {row.message.slice(segment.start, segment.start + segment.len)}
        </span>,
      );
      cursor = segment.start + segment.len;
    });
    parts.push(row.message.slice(cursor));
    return parts;
  };

  // §4 keyboard scrolling: arrows step 40 px (the native engine's step),
  // pages step the viewport minus one row, Home/End reach the edges. The
  // listener is window-level (the §4 scroller has no focus requirement);
  // text inputs keep their keys (the :13 cmdline and search field).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target;
      if (
        t instanceof HTMLInputElement ||
        t instanceof HTMLTextAreaElement ||
        (t instanceof HTMLElement && t.isContentEditable)
      ) {
        return;
      }
      const max = maxScrollPx(geomRef.current);
      if (max <= 0) {
        return;
      }
      const stepPx =
        e.key === "ArrowDown"
          ? 40
          : e.key === "ArrowUp"
            ? -40
            : e.key === "PageDown"
              ? Math.max(0, geomRef.current.viewportPx - ROW_HEIGHT_PX)
              : e.key === "PageUp"
                ? -Math.max(0, geomRef.current.viewportPx - ROW_HEIGHT_PX)
                : null;
      if (stepPx !== null) {
        e.preventDefault();
        jumpToPx(scrollRefState.current.topPx + stepPx);
      } else if (e.key === "Home") {
        e.preventDefault();
        jumpToPx(0);
      } else if (e.key === "End") {
        e.preventDefault();
        jumpToPx(max);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // Handlers touch only stable refs/setters; attach once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The wheel listener (passive:false) + the menu-close-on-scroll rule.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    const onWheelNative = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        if (el.scrollWidth > el.clientWidth) {
          e.preventDefault();
          el.scrollLeft += e.deltaX;
        }
        return;
      }
      if (e.deltaY === 0) {
        return;
      }
      e.preventDefault();
      // Scrolling away closes the menu (the §4 onScroll rule still holds —
      // horizontal native scrolls close it via the onScroll prop below).
      setMenuPos(null);
      wheelAction(e.deltaY, e.deltaMode, e.timeStamp, e.deltaX);
    };
    el.addEventListener("wheel", onWheelNative, { passive: false });
    return () => el.removeEventListener("wheel", onWheelNative);
    // wheelAction touches only stable refs/setters; attach once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The full-file scrollbar (log_viewer2-xe0): a track thumb whose geometry
  // comes from scrollState; drag = 1:1, track click = jump (thumb centers
  // on the pointer). Window-level mouseup ends the drag (same pattern as
  // the column resize).
  const scrollbarRef = useRef<HTMLDivElement | null>(null);
  const onScrollbarDown = (e: React.MouseEvent) => {
    const sb = scrollbarRef.current;
    if (!sb) {
      return;
    }
    e.preventDefault();
    setMenuPos(null);
    stopMomentum();
    const rect = sb.getBoundingClientRect();
    const g = geomRef.current;
    const tg = thumbGeometry(scrollRefState.current.topPx, g, rect.height);
    const y = e.clientY - rect.top;
    const onThumb = y >= tg.thumbTopPx && y <= tg.thumbTopPx + tg.thumbPx;
    // Track click = jump: pointer position becomes the thumb's center. The
    // thumb-coordinate target maps ONCE through topFromThumbTop (an earlier
    // draft double-mapped and slammed into the range edge — the drag test
    // caught it).
    const startThumbTop = onThumb ? tg.thumbTopPx : y - tg.thumbPx / 2;
    if (!onThumb) {
      applyScroll(
        setTopPx(scrollRefState.current, topFromThumbTop(g, rect.height, startThumbTop), g),
      );
    }
    const startY = e.clientY;
    const move = (ev: MouseEvent) => {
      const dy = ev.clientY - startY;
      applyScroll(
        setTopPx(scrollRefState.current, topFromThumbTop(g, rect.height, startThumbTop + dy), g),
      );
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const menuCommands: ContextMenuProps = {    x: 0,
    y: 0,
    // Copy commands. §4 Pin/Unpin are live since q1f.1: the presence comes
    // from the snapshot pin list, the handlers route to the console (one
    // mutating critical section per command). Highlight stays dim until the
    // highlights epic lands (§4).
    onCopy: () => void copy("raw"),
    onCopyMessage: () => void copy("message"),
    canPin: menuPin.canPin,
    canUnpin: menuPin.canUnpin,
    onPin: menuPin.canPin
      ? () => {
          setMenuPos(null);
          void console_.pinSelected();
        }
      : undefined,
    onUnpin: menuPin.canUnpin
      ? () => {
          setMenuPos(null);
          void console_.unpinSelected(menuPin.lines);
        }
      : undefined,
  };

  // Scrollbar geometry derives from the rendered px (render purity); the
  // track spans the viewport height. Hidden while the file fits.
  const sbGeom = thumbGeometry(topPx, geom, vh);
  return (
    <div className="table-root">
      <div
        className="table-scroll"
        ref={scrollRef}
        // Scrolling away or clicking outside the rows closes the menu (the
        // vertical wheel path closes it in the wheel listener).
        onScroll={() => setMenuPos(null)}
        // log_viewer2-2lj: a press freezes the glide. A click needs mousedown
        // and mouseup on the SAME element; during the glide rows slide a row
        // height per few frames, the common ancestor becomes the container
        // and the row onClick never fires. Freezing at the press lets the
        // click select the row the user is looking at.
        onMouseDown={() => {
          setMenuPos(null);
          stopMomentum();
        }}
      >
      <div
        className="table-inner"
        style={{
          // log_viewer2-xe0: the inner fills the viewport exactly — the
          // scroll offset lives in the JS state, not in an overflow range.
          // The old content height (rowCount*ROW + ROW) would only re-create
          // the 2^25 px clamp this design removes.
          height: "100%",
          // Resizable columns (design 2026-11-25-column-resize): the inner
          // layer carries the scroll width; when the effective widths fit
          // the viewport, min-width below the width leaves the block at
          // 100% (no horizontal overflow).
          minWidth: columnTotal(effective),
        }}
        onContextMenu={rowCount > 0 ? openMenu : undefined}
      >
        <div
          className="table-header"
          style={{
            gridTemplateColumns: columnGridTemplate(effective),
            width: columnTotal(effective),
          }}
        >
          {([["line", "Line"], ["time", "Time"], ["category", "Category"], ["message", "Message"]] as const).map(
            ([key, label]) => (
              <span key={key} className={`cell cell-${key}`}>
                {label}
                <span
                  data-col-resizer={key}
                  className="cell-resizer"
                  onMouseDown={(e) => startResize(key, e)}
                  onDoubleClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onColumnReset(key);
                  }}
                />
              </span>
            ),
          )}
        </div>
        {Array.from({ length: win.count }, (_, k) => win.first + k).map((index) => {
          // Painted read, deliberately UNGATED (stale-while-revalidate): the
          // rendered row shows any epoch's entry until the fresh one lands.
          // During a painted-freeze transition the map is the frozen
          // pre-change snapshot (see paintedRows) — the freeze decides the
          // gating, not the epoch stamp.
          const row = paintedRows.get(index)?.row;
          // The band's race windows (owner repro 2026-12-01 runs 1+2): the
          // sequence indexes and the painted content re-key at different
          // times (the console's remap dispatch races the flip in BOTH
          // orders), so index membership alone detaches the band from the
          // selected row mid-transition. The anchor row's line_no (captured
          // at selection time, probe-refreshed on misses) is stable across
          // every re-keying: match it wherever the row is painted. Index
          // membership stays the primary and the multi-row path; the pivot
          // line only WIDENS the band's presence.
          // The band = index membership (spec 2026-12-01-transition-frame):
          // rows, selection and scrollTop swap in ONE commit from the frame,
          // so the band cannot detach from the selected row — the 2026-12-01
          // race windows existed only in the probe-driven transition.
          const selected =
            paintedSelection.selected.includes(index);
          return (
            <div
              key={index}
              className={`row${selected ? " selected" : ""}${index % 2 === 1 ? " zebra" : ""}${row ? ` lvl-${row.level}` : ""}`}
              style={{
                position: "absolute",
                // Same px math as the old virtualizer rows (vi.start = index*ROW,
                // +ROW slides under the sticky header) — offset by the JS
                // scroll state's topPx instead of the native scrollTop.
                transform: `translateY(${index * ROW_HEIGHT_PX - topPx + ROW_HEIGHT_PX}px)`,
                height: ROW_HEIGHT_PX,
                // Same template as the header (design 2026-11-25-column-resize).
                gridTemplateColumns: columnGridTemplate(effective),
                width: columnTotal(effective),
              }}
              onClick={(e) => onRowActivate(index, e)}
              onContextMenu={openMenu}
            >
              <span className="cell cell-line">{row ? row.line_no : ""}</span>
              <span className="cell cell-time">{row ? row.time_display : ""}</span>
              <span className="cell cell-category">{row ? row.category : ""}</span>
              <span className="cell cell-message">{renderMessage(index, row)}</span>
            </div>
          );
        })}
      </div>
      </div>
      {!sbGeom.hidden && (
        // The full-file scrollbar (log_viewer2-xe0): the native track could
        // not reach past the 2^25 px clamp, so the thumb is ours — geometry
        // from scrollState, drag = 1:1, track click = jump.
        <div
          className="table-scrollbar"
          ref={scrollbarRef}
          data-scrollbar=""
          onMouseDown={onScrollbarDown}
        >
          <div
            className="table-scrollbar-thumb"
            data-scrollbar-thumb=""
            style={{
              height: sbGeom.thumbPx,
              transform: `translateY(${sbGeom.thumbTopPx}px)`,
            }}
          />
        </div>
      )}
      {menuPos && (
        <div
          className="context-menu-layer"
          style={{ position: "fixed", left: menuPos.x, top: menuPos.y, zIndex: 30 }}
          // The scroll's mousedown-closes rule stops here: releasing the
          // pressed button on a command row must reach the click.
          onMouseDown={(e) => e.stopPropagation()}
        >
          <ContextMenu {...menuCommands} />
        </div>
      )}
    </div>
  );
});