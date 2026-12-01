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
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ChunkPlanner,
  type RowDto,
  type StampedRow,
} from "./table";
import { missingRanges, messageCopyText, rawCopyText } from "./selection";
import type { SelectionState } from "./selection";
import type { TransitionCapture } from "./uiConsole";
import type { PinItem } from "./pins";
import { pinMenuState } from "./pins";
import type { ContextMenuProps } from "./ContextMenu";
import { ContextMenu } from "./ContextMenu";
import { ipc } from "./ipcClient";
import { console_ } from "./uiConsole";
import type { CopyMode } from "./uiConsole";
import { overlaySegments, type HighlightSpan } from "./highlights";
import {
  ROW_HEIGHT_PX,
  anchorForChange,
  anchorScrollTop,
  anchorUnchanged,
  resolveLineIndex,
  type Anchor,
  type ViewportInfo,
} from "./viewportAnchoring";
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
  { rowCount, fileEpoch, visibilityEpoch, selection, pins, columnWidths, onColumnSet, onColumnCommit, onColumnReset, onRowClick },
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
  // Live anchor: identity and captured offset of the anchor row for the next
  // visibility change — the first visible row, or the selection pivot while
  // it is on screen (§4/§7, 2026-11-25 revision: the selected row must not
  // shift when filters/categories change).
  interface LiveAnchor {
    index: number;
    anchor: Anchor;
  }
  const anchorRef = useRef<LiveAnchor | null>(null);
  // The pivot's 1-based line at selection time (§7 remap input): file line
  // numbers survive every visibility change, so this stays valid even while
  // the rows cache refills mid-mutation — the capture reads the pivot line
  // from here instead of a possibly-stale pivot INDEX.
  const pivotLineRef = useRef<number | null>(null);
  // Supersedes in-flight pivot-line probes (see the capture below).
  const pivotCaptureSeqRef = useRef(0);
  useLayoutEffect(() => {
    const pivot = selection.anchor;
    // Gated read (stale entries read as line null); the cache is emptied at
    // every epoch bump today, so the gate matters only for refill races.
    pivotLineRef.current =
      pivot === null
        ? null
        : ChunkPlanner.currentStamped(
              rowsRef.current,
              pivot,
              epochsRef.current.visibility,
            )?.row.line_no ?? null;
    // Mid-remap capture race (owner repro 2026-12-01): the console's
    // selection-remap dispatch addresses the NEW sequence while the cache
    // still holds the old epoch — the gated read misses and a null pivot
    // line would degrade the NEXT change's anchor to the top row. The remap
    // derives the anchor index from the pivot line against the backend's
    // already-mutated sequence, so a 1-row probe at the remapped index
    // re-derives the same line. Only for a painted view (non-empty cache):
    // a mount-time capture over an empty cache keeps the plain null (no
    // probe) — the console's post-load re-dispatch recaptures it. A
    // superseding capture invalidates the probe.
    if (pivot !== null && pivotLineRef.current === null && rowsRef.current.size > 0) {
      const seq = ++pivotCaptureSeqRef.current;
      void lineAt(pivot).then((line) => {
        if (seq === pivotCaptureSeqRef.current && line !== null) {
          pivotLineRef.current = line;
        }
      });
    } else {
      pivotCaptureSeqRef.current += 1;
    }
    // lineAt is a stable []-useCallback declared below; it must not re-run
    // the capture on its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection]);
  // Current epoch pair in a ref: the in-flight fetch loop cannot read the
  // effect closure for the freshest value once a newer effect has re-run.
  const epochsRef = useRef({ file: fileEpoch, visibility: visibilityEpoch });
  useLayoutEffect(() => {
    epochsRef.current = { file: fileEpoch, visibility: visibilityEpoch };
  }, [fileEpoch, visibilityEpoch]);
  // Viewport coords where the context menu stands (§4: nothing selected -
  // no menu; selection is non-empty when the menu fires its commands).
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);

  // The frozen scroll geometry (owner repro 2026-12-01, OFF-toggle jitter):
  // during the freeze the virtualizer keeps the PRE-change count. A live
  // shrink of the inner height lets the webview clamp scrollTop at the bump
  // itself — the window jumps to the unpainted tail of the file and the
  // late anchored write jumps again. Frozen geometry means nothing to clamp;
  // at the unfreeze flip the count and the anchored (clamped) scrollTop land
  // in one synchronous block — one honest reposition.
  const [displayCount, setDisplayCount] = useState(rowCount);

  const virtualizer = useVirtualizer({
    count: displayCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT_PX,
    // Wide overscan (owner 2026-12-01: visible blank bands while scrubbing
    // the scrollbar): pre-lay ~2.7KB px of rows on each side so the item
    // window outpaces a fast drag. 150 is the sweet spot: the per-frame
    // diff over the mounted rows stays small, while larger values would
    // add per-frame cost (and thus layout lag) without more coverage —
    // a scrollbar jump is a teleport no overscan covers.
    overscan: 150,
  });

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
    const ro = new ResizeObserver(() => setVw(el.clientWidth));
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
    // started by the anchor restore below must not read the old sequence.
    // A running painted-freeze ends too: a new file repaints from blank, and
    // the frozen scroll geometry returns to the new file's count.
    frozenRef.current = false;
    transitionIdRef.current += 1;
    setDisplayCount(rowCount);
    setFrozenRows(null);
    setFrozenSpans(null);
    setFrozenSelection(null);
    setRows(new Map());
    setSpans(new Map());
    inFlightRef.current = false;
    setMenuPos(null);
    // A new file starts at the top and has no usable anchor (§2/§4).
    anchorRef.current = null;
    if (scrollRef.current && scrollRef.current.scrollTop !== 0) {
      scrollRef.current.scrollTop = 0;
    }
    // rowCount changes together with fileEpoch (the load carries the new
    // line count); the epoch alone is the intended trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileEpoch]);

  // Visibility change (§7): get_rows indexes the visible sequence, so the
  // chunk cache is invalidated and the anchor step below repositions the
  // viewport. The signal is an epoch, not rowCount: equal-count changes must
  // still refill. The maps are NOT wiped (design 2026-11-25-flicker):
  // painted entries of the previous epoch keep the on-screen cells rendered
  // while the fresh chunks load (stale-while-revalidate) — current-truth
  // readers gate on the stamp, and each landed chunk overwrites exactly its
  // index range with the new sequence's rows.
  useLayoutEffect(() => {
    plannerRef.current.reset();
    inFlightRef.current = false;
  }, [visibilityEpoch]);

  // Painted freeze (owner repro 2026-12-01, category-toggle jitter): while a
  // visibility transition runs, the painted cells serve a SNAPSHOT of the
  // pre-change maps. New-sequence chunks and anchor-search probes keep
  // landing into the live maps below, but nothing re-keys the viewport:
  // without the snapshot the landed chunks repaint foreign lines at the old
  // indexes before the anchor restore corrects scrollTop (each repaint one
  // visual jerk, repeated on every rapid toggle). The flip back to the live
  // maps happens in the restore's continuation, in the same synchronous
  // block as its scrollTop write — one atomic swap. No captured anchor or an
  // emptied viewport means nothing can be corrected and no moment is safer
  // than another: no freeze, the pre-fix streaming applies. The freeze
  // survives superseding bumps (rapid re-toggles share one snapshot; a
  // mid-chain flip would re-create exactly the churn it removes).
  const [frozenRows, setFrozenRows] = useState<Map<number, StampedRow> | null>(
    null,
  );
  const [frozenSpans, setFrozenSpans] = useState<
    Map<number, HighlightSpan[]> | null
  >(null);
  // The freeze-time selection (owner repro 2026-12-01: selection-band
  // blink): the console's selection-remap dispatch lands AFTER the bump's
  // freeze has installed, so the live selection indexes address the NEW
  // sequence while the painted cells are still the PRE-change snapshot.
  // Painting the band from the live selection over the frozen content
  // detaches it from the selected row (owner 2026-12-01 screenshots). The
  // painted selection is captured with the painted rows and spans: painted
  // content and painted selected-ness swap atomically at the flip.
  const [frozenSelection, setFrozenSelection] = useState<SelectionState | null>(
    null,
  );
  const frozenRef = useRef(false);
  const transitionIdRef = useRef(0);
  // The anchored scrollTop of the flip (see the anchor restore below): the
  // restore stores it here and the flip commit's layout effect applies it —
  // by then the count is already flipped, so no stale (frozen) scroll range
  // can clamp the write mid-air when the new sequence is LONGER.
  const pendingScrollRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    // The incoming rowCount, not the (frozen) virtualizer range, decides the
    // empty case: a zero count cannot be anchored at all.
    const cannotAnchor = anchorRef.current === null || rowCount === 0;
    if (cannotAnchor) {
      // Unfreeze and let the streaming paint; the capture gate resets with
      // it, so an emptied viewport reports a null live anchor (§4).
      frozenRef.current = false;
      setFrozenRows(null);
      setFrozenSpans(null);
      setFrozenSelection(null);
      setDisplayCount(rowCount);
    } else if (!frozenRef.current) {
      frozenRef.current = true;
      setFrozenRows(new Map(rowsRef.current));
      setFrozenSpans(new Map(spans));
      // The selection prop of THIS commit is still the pre-remap one: the
      // console dispatches `visibility` (the bump) before `selection-remap`.
      setFrozenSelection(selection);
    }
    transitionIdRef.current += 1;
    pendingScrollRef.current = null;
    // `spans` and `rowCount` are the current render's values; the rowsRef
    // mirror is updated by the earlier [rows] layout effect of the commit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibilityEpoch]);

  /** Resolves a visible row's 1-based line_no by index: a current-truth
   *  (epoch-gated) cache read first, else one get_rows(i, 1) probe; probes
   *  land in the rows cache stamped with the epoch at call time (§4 qt7.3). */
  const lineAt = useCallback(async (index: number): Promise<number | null> => {
    // Gated read: a stale-epoch entry is not current truth; the row is
    // probed again (the probe result re-stamps it).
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
      // Cache only while the epoch still matches the call's: a probe raced
      // across an epoch bump resolved against the old sequence. The probe's
      // stamp is the epoch AT CALL TIME.
      if (
        epochAtCall.file === epochsRef.current.file &&
        epochAtCall.visibility === epochsRef.current.visibility
      ) {
        // Stamp-aware overwrite (task-3 review finding): the fresh probe
        // result ALWAYS installs, restamped with the call's epoch — a
        // prev.has guard would leave a stale old-epoch entry in place
        // forever (fresh result discarded, repeated re-fetch).
        setRows((prev) =>
          new Map(prev).set(index, {
            row: dto,
            epoch: epochAtCall.visibility,
          }),
        );
        // The probe's spans travel with it (exx.2; already JS indexes from
        // the ipc adapter's normalization).
        setSpans((prev) => new Map(prev).set(index, raw.spans ?? []));
      }
      return dto.line_no;
    } catch {
      return null;
    }
  }, []);

  // §4 qt7.3 anchor restore: on a visibility change, keep the anchor row at
  // its captured viewport offset. Runs before the fetch effect in the same
  // commit. Fallbacks: without a captured anchor (first row not in the rows
  // cache at capture time) nothing happens - scrollTop stays as-is; when the
  // anchor line plus everything after it is hidden, index resolves to null
  // and anchorScrollTop sends the viewport to the bottom.
  // Painted-freeze flip: a transition unfreezes exactly in the continuation
  // that decided the new scrollTop (skip-gate hit, resolution, or the
  // no-anchor fallback). The continuation does NOT write scrollTop itself:
  // with the geometry frozen the scroll range is still the OLD one, and a
  // webview clamps a target past it mid-air (owner repro 2026-12-01 round 3:
  // growing sequences lost the anchored offset). Instead the continuation
  // parks the value in pendingScrollRef and unfreezes; the flip commit's
  // layout effect below applies it pre-paint once the new geometry is live —
  // content and position still swap in one paint. The transition id guards
  // the async end against superseding bumps and file loads.
  useLayoutEffect(() => {
    const captured = anchorRef.current;
    const viewport = scrollRef.current;
    if (!viewport) {
      return;
    }
    const transitionId = transitionIdRef.current;
    const unfreeze = (anchoredAt: number | null) => {
      if (transitionId !== transitionIdRef.current) {
        return;
      }
      pendingScrollRef.current = anchoredAt;
      frozenRef.current = false;
      setFrozenRows(null);
      setFrozenSpans(null);
      setFrozenSelection(null);
      setDisplayCount(rowCount);
    };
    if (!captured) {
      unfreeze(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      // Skip-gate (design 2026-11-25-flicker): when the row at the captured
      // anchor index still carries the anchor line, keeping the anchored
      // scrollTop keeps the anchor row at its captured offset — no search,
      // no probes beyond the one gate probe. An index past the new rowCount
      // probes and gets null: the gate falls through to the full search
      // below. The re-assert also absorbs a clamp the count flip could
      // cause: rows below the anchor may have vanished even when its line
      // survived.
      if (
        anchorUnchanged(await lineAt(captured.index), captured.anchor.line)
      ) {
        if (cancelled) {
          return;
        }
        unfreeze(
          anchorScrollTop(
            captured.index,
            captured.anchor,
            rowCount,
            viewport.clientHeight,
          ),
        );
        return;
      }
      const index = await resolveLineIndex(
        captured.anchor.line,
        rowCount,
        lineAt,
      );
      if (cancelled || transitionId !== transitionIdRef.current) {
        return;
      }
      unfreeze(
        anchorScrollTop(
          index,
          captured.anchor,
          rowCount,
          viewport.clientHeight,
        ),
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [visibilityEpoch, rowCount, lineAt]);

  // The flip's anchored scrollTop: applied on the unfreeze commit, after
  // React updated the virtualizer count/DOM height and before the paint.
  useLayoutEffect(() => {
    if (frozenRows !== null) {
      return;
    }
    const pending = pendingScrollRef.current;
    if (pending === null) {
      return;
    }
    pendingScrollRef.current = null;
    const viewport = scrollRef.current;
    // scrollTop only - horizontal position is never programmatic (§4).
    if (viewport) {
      viewport.scrollTop = pending;
    }
  }, [frozenRows]);

  // Visual items of the current layout pass (also the fetch effect's input).
  const virtualItems = virtualizer.getVirtualItems();
  // Painted maps (painted-freeze): during a visibility transition the frozen
  // snapshot serves the cells; every other reader keeps the live maps.
  // Selected-ness comes from the same snapshot (see frozenSelection): the
  // live selection can already be the remapped one while the content is
  // still pre-change — the band would detach from the selected row.
  const paintedRows = frozenRows ?? rows;
  const paintedSpans = frozenSpans ?? spans;
  const paintedSelection = frozenSelection ?? selection;

  // §4/§7: the live anchor ref updates on every layout pass, after the
  // restore step above ran (so a same-commit visibility bump first sees the
  // pre-refilter anchor). With a selection pivot on screen the anchor row is
  // the pivot (2026-11-25 revision); the cache-consistency check
  // (cached line at the pivot index must equal the pivot line captured at
  // selection time) makes a stale mid-refetch pivot index fall back to the
  // top row rather than anchor a different row by accident.
  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    // The freeze holds the captured anchor: mid-transition recaptures read
    // the live maps' re-keyed indexes and would replace a valid pivot anchor
    // with a stale top-row one (the next toggle would then restore to the
    // wrong line).
    if (frozenRef.current) {
      return;
    }
    const first = virtualItems[0];
    if (!viewport || !first) {
      anchorRef.current = null;
      return;
    }
    const pivot =
      pivotLineRef.current !== null &&
      selection.anchor !== null &&
      (ChunkPlanner.currentStamped(
        rowsRef.current,
        selection.anchor,
        epochsRef.current.visibility,
      )?.row.line_no ?? null) === pivotLineRef.current
        ? { index: selection.anchor, line: pivotLineRef.current }
        : null;
    anchorRef.current = anchorForChange(
      {
        index: first.index,
        line:
          ChunkPlanner.currentStamped(
            rowsRef.current,
            first.index,
            epochsRef.current.visibility,
          )?.row.line_no ?? null,
      },
      pivot,
      viewport.scrollTop,
      viewport.clientHeight,
    );
  }, [virtualItems, rows, selection]);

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
        // clamped by the anchoring formula; scrollTop only (§4).
        viewport.scrollTop = anchorScrollTop(
          index,
          { line: lineNo, offsetPx: half },
          rowCount,
          viewport.clientHeight,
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
    const live = anchorRef.current;
    return {
      scrollTop: viewport.scrollTop,
      scrollLeft: viewport.scrollLeft,
      anchor: live ? { index: live.index, line: live.anchor.line } : null,
      anchorOffsetPx: live ? live.anchor.offsetPx : 0,
    };
  }, []);

  /** §7 transition capture (spec 2026-12-01-transition-frame): the pre-change
   *  viewport facts, read from the current-epoch cache with 1-row probes for
   *  the misses. The exact px offsets ride capturePxRef — the install's
   *  scrollTop derives from them, not from the wire's rounded rows. */
  const capturePxRef = useRef<{ first: number | null; pivot: number | null }>({
    first: null,
    pivot: null,
  });
  const transitionCapture = useCallback(async (): Promise<
    TransitionCapture | null
  > => {
    const viewport = scrollRef.current;
    if (!viewport) {
      return null;
    }
    const items = virtualizer.getVirtualItems();
    const viewportRows = Math.ceil(viewport.clientHeight / ROW_HEIGHT_PX);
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
      return { line, offsetRows: Math.round(px / ROW_HEIGHT_PX) };
    };
    if (!items.length) {
      return { first: null, pivot: null, viewportRows, overscanRows: TRANSITION_OVERSCAN_ROWS, selectedLines: [] };
    }
    const firstPx = items[0].index * ROW_HEIGHT_PX - viewport.scrollTop;
    const first = await probe(items[0].index, firstPx);
    // Pivot: the selection anchor's row, only while it is painted on screen
    // (the backend repeats the same on-screen test) — uncached anchors probe.
    let pivot: TransitionCapture["pivot"] = null;
    const anchor = selection.anchor;
    if (anchor !== null) {
      const pivotPx = anchor * ROW_HEIGHT_PX - viewport.scrollTop;
      if (pivotPx > -ROW_HEIGHT_PX && pivotPx < viewport.clientHeight) {
        const facts = await probe(anchor, pivotPx);
        if (facts.line !== null) {
          pivot = { line: facts.line, offsetRows: facts.offsetRows };
        }
      }
    }
    const selectedLines: number[] = [];
    for (const index of [...selection.selected].sort((a, b) => a - b)) {
      const facts = await probe(index, index * ROW_HEIGHT_PX - viewport.scrollTop);
      if (facts.line !== null) {
        selectedLines.push(facts.line);
      }
    }
    capturePxRef.current = {
      first: firstPx,
      pivot: pivot === null || anchor === null ? null : anchor * ROW_HEIGHT_PX - viewport.scrollTop,
    };
    return {
      first: first.line === null ? null : { line: first.line, offsetRows: first.offsetRows },
      pivot,
      viewportRows,
      overscanRows: TRANSITION_OVERSCAN_ROWS,
      selectedLines,
    };
    // Render-scope reads: virtualizer, selection, lineAt (stable), epochs/rows
    // via refs. The capture re-reads everything live at call time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection, virtualizer, lineAt]);

  useImperativeHandle(
    ref,
    () => ({
      scrollToRow,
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
      const items = virtualizer.getVirtualItems();
      if (!items.length) {
        return;
      }
      if (inFlightRef.current) {
        replanPendingRef.current = true;
        return;
      }
      const first = items[0].index;
      const last = items[items.length - 1].index;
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
    // Epochs are deps too: an equal-count file or visibility change resets
    // the planner above but keeps rowCount/virtualItems, so the refetch
    // would otherwise never trigger.
  }, [virtualItems, rowCount, fileEpoch, visibilityEpoch]);

  // §4: horizontal scroll by mouse-wheel tilt only; the wheel handler applies
  // a horizontal delta when it dominates the vertical one. Trackpad two-finger
  // horizontal flicks are treated the same (spec interpretation; §4 rules
  // block trackpad gestures - distinguishing them from wheel tilt is not
  // possible in the webview, so the behavior is unified).
  const onWheel = (e: React.WheelEvent) => {
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const viewport = scrollRef.current;
      if (viewport && viewport.scrollWidth > viewport.clientWidth) {
        e.preventDefault();
        viewport.scrollLeft += e.deltaX;
      }
    }
  };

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
        .map((row) => ({ line: row.line_no, raw: row.raw }));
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

  return (
    <div
      className="table-scroll"
      ref={scrollRef}
      onWheel={onWheel}
      // Scrolling away or clicking outside the rows closes the menu.
      onScroll={() => setMenuPos(null)}
      onMouseDown={() => setMenuPos(null)}
    >
      <div
        className="table-inner"
        style={{
          // The extra ROW at the end is the under-header slack: virtual rows
          // render at +ROW_HEIGHT (they slide under the sticky header) and
          // must fill the viewport down to the last band. The padding that
          // used to "reserve" the header row above sat in flow BEFORE the
          // sticky header and pushed it one row down: at scrollTop=0 the
          // header showed a row-height gap above and covered row 0 (abspos
          // rows are unaffected by the padding — 2026-11-25 top-gap bug).
          height: virtualizer.getTotalSize() + ROW_HEIGHT_PX,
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
        {virtualItems.map((vi) => {
          // Painted read, deliberately UNGATED (stale-while-revalidate): the
          // rendered row shows any epoch's entry until the fresh one lands.
          // During a painted-freeze transition the map is the frozen
          // pre-change snapshot (see paintedRows) — the freeze decides the
          // gating, not the epoch stamp.
          const row = paintedRows.get(vi.index)?.row;
          // The band's race windows (owner repro 2026-12-01 runs 1+2): the
          // sequence indexes and the painted content re-key at different
          // times (the console's remap dispatch races the flip in BOTH
          // orders), so index membership alone detaches the band from the
          // selected row mid-transition. The anchor row's line_no (captured
          // at selection time, probe-refreshed on misses) is stable across
          // every re-keying: match it wherever the row is painted. Index
          // membership stays the primary and the multi-row path; the pivot
          // line only WIDENS the band's presence.
          const selected =
            paintedSelection.selected.includes(vi.index) ||
            (paintedSelection.selected.length > 0 &&
              pivotLineRef.current !== null &&
              row?.line_no === pivotLineRef.current);
          return (
            <div
              key={vi.key}
              className={`row${selected ? " selected" : ""}${vi.index % 2 === 1 ? " zebra" : ""}${row ? ` lvl-${row.level}` : ""}`}
              style={{
                position: "absolute",
                transform: `translateY(${vi.start + ROW_HEIGHT_PX}px)`,
                height: ROW_HEIGHT_PX,
                // Same template as the header (design 2026-11-25-column-resize).
                gridTemplateColumns: columnGridTemplate(effective),
                width: columnTotal(effective),
              }}
              onClick={(e) => onRowActivate(vi.index, e)}
              onContextMenu={openMenu}
            >
              <span className="cell cell-line">{row ? row.line_no : ""}</span>
              <span className="cell cell-time">{row ? row.time_display : ""}</span>
              <span className="cell cell-category">{row ? row.category : ""}</span>
              <span className="cell cell-message">{renderMessage(vi.index, row)}</span>
            </div>
          );
        })}
      </div>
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
