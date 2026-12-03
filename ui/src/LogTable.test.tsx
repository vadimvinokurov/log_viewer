//! LogTable harness + tests (design 2026-11-25-flicker). jsdom has no layout,
//! so the harness feeds @tanstack/react-virtual what it reads: a ResizeObserver
//! stub with manual notification (metrics do NOT flow without it — see task-2
//! report "adaptation") and defineProperty metrics on the .table-scroll
//! element. IPC is mocked with deferred promises the tests resolve manually.
//! Task 2 landed the harness + two baseline pins; task 3 adds the visibility-
//! epoch behavior tests (RED before the wipe removal, GREEN after).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { createElement, createRef } from "react";
import type { RowDto as RawRowDto } from "./bindings";
import { DEFAULT_COLUMN_WIDTHS } from "./columnWidths";
import { LogTable, type LogTableHandle } from "./LogTable.tsx";
import { EMPTY_SELECTION } from "./selection";
import type { SelectionState } from "./selection";
import {
  MIN_THUMB_PX,
  topFromThumbTop,
} from "./scrollState";
import type { TransitionFrame, TransitionFrameState } from "./state";

// ---------------------------------------------------------------------------
// IPC mock: deferred get_rows per call, recorded for manual resolution.
// ---------------------------------------------------------------------------

interface PendingRequest {
  offset: number;
  limit: number;
  /** Set by the test-side resolution helpers (settle helpers rely on it). */
  resolved: boolean;
  resolve: (rows: RawRowDto[]) => void;
  reject: (error: unknown) => void;
}

const h = vi.hoisted((): { requests: PendingRequest[] } => {
  const requests: PendingRequest[] = [];
  return { requests };
});

vi.mock("./ipcClient", () => ({
  ipc: () => ({
    getRows: (offset: number, limit: number): Promise<RawRowDto[]> => {
      let resolveFn!: (rows: RawRowDto[]) => void;
      let rejectFn!: (error: unknown) => void;
      const promise = new Promise<RawRowDto[]>((res, rej) => {
        resolveFn = res;
        rejectFn = rej;
      });
      h.requests.push({
        offset,
        limit,
        resolved: false,
        resolve: resolveFn,
        reject: rejectFn,
      });
      return promise;
    },
  }),
}));

/** Test-side resolution of one recorded get_rows request. */
function resolveRequest(request: PendingRequest, rows: RawRowDto[]): void {
  request.resolved = true;
  request.resolve(rows);
}

/** First recorded request (the mount-time chunk fetch). */
function firstRequest(): PendingRequest {
  const request = h.requests[0];
  if (!request) {
    throw new Error("harness: no recorded request");
  }
  return request;
}

// ---------------------------------------------------------------------------
// ResizeObserver stub: instances register live; tests notify manually.
// ---------------------------------------------------------------------------

class ResizeObserverStub implements ResizeObserver {
  private static live: ResizeObserverStub[] = [];
  private readonly targets = new Set<Element>();
  private readonly cb: ResizeObserverCallback;

  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
    ResizeObserverStub.live.push(this);
  }

  observe(target: Element): void {
    this.targets.add(target);
  }

  unobserve(target: Element): void {
    this.targets.delete(target);
  }

  disconnect(): void {
    const idx = ResizeObserverStub.live.indexOf(this);
    if (idx >= 0) {
      ResizeObserverStub.live.splice(idx, 1);
    }
  }

  /** One synchronous notification pass over live observers that still have
   *  observed targets (jsdom never fires ResizeObserver on its own). */
  static notifyAll(): void {
    for (const ro of [...ResizeObserverStub.live]) {
      if (ro.targets.size > 0) {
        ro.cb([], ro);
      }
    }
  }
}

vi.stubGlobal("ResizeObserver", ResizeObserverStub);

// ---------------------------------------------------------------------------
// Fixtures + mount helper.
// ---------------------------------------------------------------------------

const aRawRow = (line: number): RawRowDto => ({
  line_no: line,
  time_display: "10:00:00.000",
  category: "app.sub",
  level: "info",
  message: `message body ${line}`,
  raw: `raw line ${line}`,
  spans: [],
});

const CHUNK_ROWS = 1000;

const chunkOf = (firstLine: number, count: number): RawRowDto[] =>
  Array.from({ length: count }, (_, i) => aRawRow(firstLine + i));

const VIEWPORT_ROWS = 5;

/** Renders the table, then stamps the .table-scroll element with the metrics
 *  the virtualizer reads (clientWidth/Height, scrollHeight, bounding rect)
 *  and fires the stubbed ResizeObservers so the item range is computed.
 *  `rerender` patches the epoch props (task-3 tests' driver). */
interface TablePropsPatch {
  rowCount?: number;
  fileEpoch?: number;
  visibilityEpoch?: number;
  selection?: SelectionState;
  /** The transition slice (spec 2026-12-01-transition-frame): the console's
   *  `transition` event lands as this prop; a bare epoch bump (absent/older
   *  epoch) is the streaming fallback. */
  transition?: TransitionFrameState | null;
}

/** A frame whose window covers [start, start + rows.length) of `seq`. */
function frameState(
  epoch: number,
  seq: number[],
  windowStart: number,
  anchorIndex: number | null,
  selection: number[] = [],
): TransitionFrameState {
  const rows = seq.slice(windowStart, windowStart + seq.length);
  const frame: TransitionFrame = {
    snapshot: { visibleCount: seq.length } as never,
    window: {
      anchorIndex,
      windowStart,
      rows: rows.map(aRawRow),
      selection,
    },
  };
  return { epoch, frame };
}

function mountTable(overrides?: TablePropsPatch): {
  ref: React.RefObject<LogTableHandle | null>;
  container: HTMLElement;
  rowClick: ReturnType<typeof vi.fn>;
  rerender: (patch: TablePropsPatch) => void;
} {
  const ref = createRef<LogTableHandle>();
  const rowClick = vi.fn();
  const props = {
    rowCount: overrides?.rowCount ?? CHUNK_ROWS,
    fileEpoch: 1,
    visibilityEpoch: 1,
    selection: overrides?.selection ?? EMPTY_SELECTION,
    transition: overrides?.transition ?? null,
  };
  const tableElement = (p: typeof props) =>
    createElement(LogTable, {
      rowCount: p.rowCount,
      fileEpoch: p.fileEpoch,
      visibilityEpoch: p.visibilityEpoch,
      selection: p.selection,
      transition: p.transition ?? null,
      pins: [],
      columnWidths: DEFAULT_COLUMN_WIDTHS,
      onColumnSet: vi.fn(),
      onColumnCommit: vi.fn(),
      onColumnReset: vi.fn(),
      onRowClick: rowClick,
      ref,
    });
  const rendered = render(tableElement(props));
  const scroll = rendered.container.querySelector(".table-scroll");
  if (!(scroll instanceof HTMLElement)) {
    throw new Error("harness: .table-scroll not found");
  }
  const heightPx = VIEWPORT_ROWS * 18;
  Object.defineProperty(scroll, "clientWidth", {
    configurable: true,
    get: () => 400,
  });
  Object.defineProperty(scroll, "clientHeight", {
    configurable: true,
    get: () => heightPx,
  });
  Object.defineProperty(scroll, "scrollHeight", {
    configurable: true,
    get: () => heightPx + 10 * heightPx,
  });
  Object.defineProperty(scroll, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      x: 0,
      y: 0,
      width: 400,
      height: heightPx,
      top: 0,
      right: 400,
      bottom: heightPx,
      left: 0,
      toJSON: () => ({}),
    }),
  });
  // Push the metrics through the stubbed observers (rect observer of the
  // virtualizer + the table's own viewport-width observer).
  act(() => {
    ResizeObserverStub.notifyAll();
  });
  return {
    ref,
    container: rendered.container,
    rowClick,
    rerender: (patch: TablePropsPatch): void => {
      Object.assign(props, patch);
      rendered.rerender(tableElement(props));
    },
  };
}

// ---------------------------------------------------------------------------
// Settle helpers: deferred IPC + chained probes.
// ---------------------------------------------------------------------------

/** `.cell-line` texts of the painted rows, in paint order. */
function cellLines(container: HTMLElement): string[] {
  return Array.from(
    container.querySelectorAll(".row .cell-line"),
    (el) => el.textContent ?? "",
  );
}

/** Settles the deferred requests while new ones appear (chained probes):
 *  every unresolved request is answered with `lineFor`'s data —
 *  index i (0-based visible index) -> 1-based line of the sequence the test
 *  defines. Bounded passes; throws if requests never settle. */
async function settleMatching(
  lineFor: (index: number) => number,
  matches: (r: PendingRequest) => boolean,
): Promise<void> {
  for (let pass = 0; pass < 100; pass++) {
    const pending = h.requests.filter((r) => !r.resolved && matches(r));
    if (pending.length === 0) {
      return;
    }
    await act(async () => {
      for (const request of pending) {
        resolveRequest(request, chunkOf(lineFor(request.offset), request.limit));
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  throw new Error("harness: deferred requests never settled");
}

/** Resolves every still-in-flight request (chunk + probes). */
async function settleAll(lineFor: (index: number) => number): Promise<void> {
  await settleMatching(lineFor, () => true);
}

/** Resolves only single-row probe requests: chunk requests stay in flight,
 *  so a test can count the anchor-search probes BEFORE the covering chunk
 *  lands (with the chunk in cache, the search would hit it instead of
 *  probing — see test 5). */
async function settleProbes(lineFor: (index: number) => number): Promise<void> {
  await settleMatching(lineFor, (r) => r.limit === 1);
}

beforeEach(() => {
  h.requests.length = 0;
});

afterEach(cleanup);

describe("LogTable baseline behavior (task 2, design 2026-11-25-flicker)", () => {
  it("rows appear after the covering chunk lands", async () => {
    const { container } = mountTable();
    // The only visible chunk (rowCount = one chunk) was requested...
    expect(h.requests.length).toBe(1);
    const request = h.requests[0];
    if (!request) {
      throw new Error("harness: chunk request missing");
    }
    expect(request.offset).toBe(0);
    expect(request.limit).toBe(CHUNK_ROWS);
    // ...and once it lands, the visible line numbers come from it.
    await act(async () => {
      resolveRequest(request, chunkOf(1, CHUNK_ROWS));
    });
    const texts = Array.from(
      container.querySelectorAll(".row .cell-line"),
      (el) => el.textContent ?? "",
    );
    // 5 viewport rows + 150 bottom overscan at scrollTop 0 (no rows above).
    expect(texts.length).toBe(VIEWPORT_ROWS + 150);
    expect(texts.slice(0, VIEWPORT_ROWS)).toEqual(["1", "2", "3", "4", "5"]);
    expect(texts).toEqual(
      Array.from({ length: texts.length }, (_, i) => String(i + 1)),
    );
  });

  it("copy resolves the selection's rows", async () => {
    const { ref } = mountTable({ selection: { selected: [0], anchor: 0 } });
    // The chunk fetch (limit 1000) is in flight from the mount effect.
    expect(h.requests.length).toBe(1);
    const handle = ref.current;
    if (!handle) {
      throw new Error("harness: no LogTable handle");
    }
    const copyPromise = handle.copy("raw");
    // copy() misses nothing in the cache... except row 0 itself: the one-row
    // get_rows fills the gap while the big chunk stay pending.
    const request = h.requests.find((r) => r.limit === 1);
    if (!request) {
      throw new Error("harness: no single-row request from copy");
    }
    expect(request.offset).toBe(0);
    act(() => {
      resolveRequest(request, [aRawRow(1)]);
    });
    const text = await copyPromise;
    expect(text).toBe("raw line 1");
  });
});

// ---------------------------------------------------------------------------
// Task 3 (design 2026-11-25-flicker): visibility-epoch behavior. Sequences
// are defined by lineFor mapping index (0-based visible index) -> 1-based
// line; "epoch 2" below means one visibilityEpoch bump.
// ---------------------------------------------------------------------------

describe("LogTable through visibility bumps (task 3, design 2026-11-25-flicker)", () => {
  /** The initial mount paints rowCount = 1000 rows of lines 1..1000; with a
   *  5-row viewport + 150 overscan the painted slice is lines 1..155. */
  const paintedSlice = (offset: number): string[] =>
    Array.from({ length: VIEWPORT_ROWS + 150 }, (_, i) => String(offset + i + 1));

  it("1. cells keep old text through a visibility bump until the new chunk lands", async () => {
    const { container, rerender } = mountTable();
    await act(async () => {
      resolveRequest(firstRequest(), chunkOf(1, CHUNK_ROWS));
    });
    const painted = cellLines(container);
    rerender({ visibilityEpoch: 2 });
    // BEFORE the new chunks resolve: every painted cell still shows the old
    // sequence (stale-while-revalidate). Under the pre-fix wipe these are "".
    expect(cellLines(container)).toEqual(painted);
    // The new sequence's chunks land: per-chunk overwrite repaints.
    await settleAll((index) => index + 2);
    expect(cellLines(container)).toEqual(paintedSlice(1));
  });

  it("2. two bumps with deferred chunks; epoch drop keeps painted rows", async () => {
    const { container, rerender } = mountTable();
    await act(async () => {
      resolveRequest(firstRequest(), chunkOf(1, 1000));
    });
    const painted = cellLines(container);
    rerender({ visibilityEpoch: 2 });
    rerender({ visibilityEpoch: 3 });
    // Epoch 2's chunk resolves after epoch 3 superseded it: the epoch stamp
    // drops it — the painted old rows survive (the pre-fix wipe blanked).
    const e2Chunk = h.requests.find((r) => !r.resolved && r.limit === CHUNK_ROWS);
    if (!e2Chunk) {
      throw new Error("harness: epoch-2 chunk request missing");
    }
    await act(async () => {
      resolveRequest(e2Chunk, chunkOf(2, CHUNK_ROWS));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(cellLines(container)).toEqual(painted);
    // The current epoch's chunk lands: per-chunk overwrite paints seq 3.
    await settleAll((index) => 30 + index);
    expect(cellLines(container)).toEqual(paintedSlice(29));
  });

  it("3. rowCount -> 0 rerender: no rows, no crash, viewport anchor null", async () => {
    const { container, ref, rerender } = mountTable();
    await act(async () => {
      resolveRequest(firstRequest(), chunkOf(1, CHUNK_ROWS));
    });
    rerender({ rowCount: 0, visibilityEpoch: 2 });
    expect(container.querySelectorAll(".row").length).toBe(0);
    expect(ref.current?.viewport()).toEqual({
      scrollTop: 0,
      scrollLeft: 0,
      anchor: null,
      anchorOffsetPx: 0,
    });
    await settleProbes((index) => index + 2);
    await settleAll((index) => index + 2);
  });

  it("4. anchor skip-gate keeps anchor + skips the probe storm", async () => {
    const { rerender, ref } = mountTable();
    await act(async () => {
      resolveRequest(firstRequest(), chunkOf(1, CHUNK_ROWS));
    });
    const viewportBefore = ref.current?.viewport();
    if (!viewportBefore) {
      throw new Error("harness: no viewport info");
    }
    const start = h.requests.length;
    rerender({ visibilityEpoch: 2 });
    // Identical composition queued below — until then the painted rows and
    // the captured anchor must survive the mid-refetch state untouched.
    expect(ref.current?.viewport()).toEqual(viewportBefore);
    await settleAll((index) => index + 1);
    // Identical sequence landed: at most the one gate probe beyond the chunk
    // refill; the pre-fix code binary-searched ~log2(count) probes per bump.
    const duringTransition = h.requests.length - start;
    expect(duringTransition).toBeLessThanOrEqual(2);
    expect(ref.current?.viewport()).toEqual(viewportBefore);
  });

  it("8. a fresh probe result replaces the stale stamp (stamp-aware overwrite)", async () => {
    const { rerender, ref } = mountTable({
      selection: { selected: [0], anchor: 0 },
    });
    await act(async () => {
      resolveRequest(firstRequest(), chunkOf(1, CHUNK_ROWS));
    });
    // One visibility bump (fallback, no frame): the epoch-1 entries turn
    // stale; the transition capture's lineAt probe re-resolves the selected
    // row 0 with a 1-row get_rows.
    rerender({ visibilityEpoch: 2 });
    const handle = ref.current;
    if (!handle) {
      throw new Error("harness: no LogTable handle");
    }
    const cap = handle.transitionCapture();
    const probe = h.requests.filter((r) => !r.resolved && r.limit === 1 && r.offset === 0).at(-1);
    if (!probe) {
      throw new Error("harness: no single-row probe request");
    }
    await act(async () => {
      resolveRequest(probe, [aRawRow(2)]);
    });
    await act(async () => {});
    const expected = {
      first: { line: 2, offsetRows: 0 },
      pivot: { line: 2, offsetRows: 0 },
      viewportRows: VIEWPORT_ROWS,
      overscanRows: 150,
      selectedLines: [2],
    };
    expect(await cap).toEqual(expected);
    // The fresh entry is stamped CURRENT (the probe result installed — the
    // pre-fix prev.has guard discarded it): a SECOND capture (another
    // consumer of the same gated read) serves it with NO re-fetch.
    const before = h.requests.length;
    let second: unknown = null;
    await act(async () => {
      second = await handle.transitionCapture();
    });
    expect(second).toEqual(expected);
    expect(h.requests.length).toBe(before);
  });

  it("6. copy mid-refetch returns the new sequence", async () => {
    const { rerender, ref } = mountTable({
      selection: { selected: [0], anchor: 0 },
    });
    await act(async () => {
      resolveRequest(firstRequest(), chunkOf(1, CHUNK_ROWS));
    });
    rerender({ visibilityEpoch: 2 });
    const handle = ref.current;
    if (!handle) {
      throw new Error("harness: no LogTable handle");
    }
    let settled = false;
    const copyPromise = handle.copy("raw").then((text) => {
      settled = true;
      return text;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // Mid-refetch the copy-driven fetch is in flight: not resolved (and
    // never to the old raw text — the copy path gates by epoch).
    expect(settled).toBe(false);
    const copyFetch = [...h.requests]
      .reverse()
      .find((r) => !r.resolved && r.limit === 1 && r.offset === 0);
    if (!copyFetch) {
      throw new Error("harness: copy-driven fetch missing");
    }
    await act(async () => {
      resolveRequest(copyFetch, [aRawRow(2)]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settleAll((index) => index + 2);
    await expect(copyPromise).resolves.toBe("raw line 2");
  });

  it("7. fileEpoch bump still wipes the painted rows", async () => {
    const { container, rerender } = mountTable();
    await act(async () => {
      resolveRequest(firstRequest(), chunkOf(1, CHUNK_ROWS));
    });
    rerender({ fileEpoch: 2 });
    // A new file must never paint old-file rows: the wipe stays here.
    expect(cellLines(container)).toEqual(
      Array.from({ length: VIEWPORT_ROWS + 150 }, () => ""),
    );
    await settleAll((index) => index + 51);
    expect(cellLines(container)).toEqual(paintedSlice(50));
  });
});

// ---------------------------------------------------------------------------
// Transition frame installs (spec 2026-12-01-transition-frame): the console
// applied a `transition` event and re-rendered the table with the frame. The
// install swaps rows + anchored scrollTop + selection atomically; a bare
// epoch bump is the streaming fallback. Sequences reuse the task-3 style.
// ---------------------------------------------------------------------------

describe("transition frame installs", () => {
  // 600-row A / 450-row B: small enough to settle, big enough that the
  // 150-overscan virtual range stays an exact, deterministic slice.
  const SEQ_A: number[] = Array.from({ length: 600 }, (_, i) => i + 1);
  const SEQ_B: number[] = SEQ_A.filter((l) => l % 4 !== 0);
  const PIVOT_A_INDEX = 298; // line 299 (299 % 4 !== 0 — survives)
  const PIVOT_B_INDEX = 298 - 74; // 74 multiples of 4 below line 299
  const PIVOT_LINE = 299;
  const OFF_PX = 27; // not divisible by ROW: pins px vs rounded rows
  const SC0 = PIVOT_A_INDEX * 18 - OFF_PX;

  async function mountPivot(): Promise<{
    container: HTMLElement;
    ref: React.RefObject<LogTableHandle | null>;
    rerender: (patch: TablePropsPatch) => void;
    scroll: HTMLElement;
  }> {
    const mount = mountTable({
      rowCount: SEQ_A.length,
      selection: { selected: [PIVOT_A_INDEX], anchor: PIVOT_A_INDEX },
    });
    await act(async () => {
      resolveRequest(firstRequest(), SEQ_A.map(aRawRow));
    });
    // log_viewer2-xe0: the scroll offset lives in the JS state — the old
    // jsdom dance (a native scrollTop write + a synthetic scroll event to
    // make the virtualizer recompute) is a handle.scrollTop call, and the
    // repaint is reactive.
    await act(async () => {
      mount.ref.current?.scrollTop(SC0);
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const scroll = mount.container.querySelector(".table-scroll");
    if (!(scroll instanceof HTMLElement)) {
      throw new Error("harness: .table-scroll not found");
    }
    return { ...mount, scroll };
  }

  function band(container: HTMLElement): { top: number; line: string } | null {
    const el = container.querySelector(".row.selected");
    if (!(el instanceof HTMLElement)) {
      return null;
    }
    return {
      top: Number(
        /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(el.style.transform)?.[1] ?? "-1",
      ),
      line: el.querySelector(".cell-line")?.textContent ?? "",
    };
  }

  /** The virtualizer's paint range for a given scroll offset (both overscans
   *  inclusive; clamped to the count) -- the slice cellLines must equal. */
  function paintRange(offset: number, count: number): [number, number] {
    const start = Math.max(0, Math.floor(offset / 18) - 150);
    const end = Math.min(count, Math.ceil((offset + 5 * 18) / 18) + 150);
    return [start, end];
  }

  it("install_swaps_rows_scroll_selection_one_commit", async () => {
    const { container, ref, rerender, scroll } = await mountPivot();
    await ref.current?.transitionCapture();
    rerender({
      rowCount: SEQ_B.length,
      visibilityEpoch: 2,
      selection: { selected: [PIVOT_B_INDEX], anchor: PIVOT_B_INDEX },
      transition: frameState(2, SEQ_B, 0, PIVOT_B_INDEX, [PIVOT_B_INDEX]),
    });
    // No single-row probes: the install is self-contained (planner chunk
    // refetches of the visible range are legit, idempotent same-epoch).
    expect(h.requests.filter((r) => r.limit === 1).length).toBe(0);
    // The pivoted geometry landed in the SAME commit: exact px offset in
    // the JS scroll state (log_viewer2-xe0 — the DOM scrollTop stays 0)...
    const top = ref.current?.viewport()?.scrollTop;
    expect(top).toBe(PIVOT_B_INDEX * 18 - OFF_PX);
    // ...the band ON-SCREEN at the pivot's line (the transform carries the
    // screen position: content px minus the JS offset)...
    expect(band(container)).toEqual({
      top: PIVOT_B_INDEX * 18 + 18 - (top ?? 0),
      line: String(PIVOT_LINE),
    });
    // ...and the viewport anchor reporting the frame's anchor.
    expect(ref.current?.viewport()?.anchor).toEqual({
      index: PIVOT_B_INDEX,
      line: PIVOT_LINE,
    });
    // The painted slice follows the JS state reactively now: exactly the
    // virtual range over the frame's rows.
    await act(async () => {
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const [from, to] = paintRange(top ?? 0, SEQ_B.length);
    expect(cellLines(container)).toEqual(SEQ_B.slice(from, to).map(String));
    void scroll;
  });

  it("install_uses_captured_px_not_rounded_rows", async () => {
    const { rerender, ref } = await mountPivot();
    await ref.current?.transitionCapture();
    rerender({
      rowCount: SEQ_B.length,
      visibilityEpoch: 2,
      transition: frameState(2, SEQ_B, 0, PIVOT_B_INDEX),
    });
    // 27px capture: Math.round(27/18) = 2 rows = 36px on the wire — the
    // install must use the exact px (a rows-based scroll drifts 9px).
    expect(ref.current?.viewport()?.scrollTop).toBe(PIVOT_B_INDEX * 18 - 27);
  });

  it("install_bottom_anchor_past_end", async () => {
    const { container, rerender, ref } = await mountPivot();
    const windowStart = SEQ_B.length - (VIEWPORT_ROWS + 150);
    rerender({
      rowCount: SEQ_B.length,
      visibilityEpoch: 2,
      selection: { selected: [], anchor: null },
      transition: frameState(2, SEQ_B, windowStart, null),
    });
    // null anchor: bottom-aligned — the JS offset at the clamped maximum.
    const max = SEQ_B.length * 18 + 18 - VIEWPORT_ROWS * 18;
    expect(ref.current?.viewport()?.scrollTop).toBe(max);
    await act(async () => {
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // Semantic: no stale line survives, the view end is the sequence end.
    const lines = cellLines(container).filter((t) => t !== "");
    expect(lines.every((t) => SEQ_B.includes(Number(t)))).toBe(true);
    expect(lines[lines.length - 1]).toBe(String(SEQ_B[SEQ_B.length - 1]));
  });

  it("stale_epoch_never_painted", async () => {
    const { container, rerender, ref } = await mountPivot();
    // A fallback epoch first: streaming chunks land foreign rows at the
    // old indexes (the long-lived souce of the 2026-12-01 mixed frames).
    rerender({ rowCount: SEQ_B.length, visibilityEpoch: 2 });
    await act(async () => {
      await settleAll((index) => 4000 + index + 1);
    });
    // The soup is visibly there (the 2026-12-01 round-3 state).
    expect(
      cellLines(container).some((t) => t !== "" && Number(t) > 4000),
    ).toBe(true);
    // The frame install must REPLACE the map wholesale.
    rerender({
      rowCount: SEQ_B.length,
      visibilityEpoch: 3,
      selection: { selected: [PIVOT_B_INDEX], anchor: PIVOT_B_INDEX },
      transition: frameState(3, SEQ_B, 0, PIVOT_B_INDEX),
    });
    await act(async () => {
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const [from, to] = paintRange(
      ref.current?.viewport()?.scrollTop ?? 0,
      SEQ_B.length,
    );
    // No 4000-line can survive at an in-window index.
    expect(cellLines(container)).toEqual(SEQ_B.slice(from, to).map(String));
  });

  it("fallback_epoch_refills_in_place", async () => {
    const { container, rerender, ref } = await mountPivot();
    const sc = ref.current?.viewport()?.scrollTop ?? 0;
    rerender({ rowCount: SEQ_A.length, visibilityEpoch: 2 });
    await act(async () => {
      await settleAll((index) => index + 2);
    });
    // No frame: the JS offset untouched, streaming refill only.
    expect(ref.current?.viewport()?.scrollTop).toBe(sc);
    const [from, to] = paintRange(sc, SEQ_A.length);
    expect(cellLines(container)).toEqual(
      Array.from({ length: to - from }, (_, i) => String(from + i + 2)),
    );
  });

  it("capture_anchors_the_first_VISIBLE_row_not_the_overscanned_one", async () => {
    const { container, ref } = await mountPivot();
    const handle = ref.current;
    if (!handle) {
      throw new Error("harness: no LogTable handle");
    }
    // The pivot scrolls to OFF_PX below its row start; the first VISIBLE
    // row (partially above the top edge, index 297, line 298) anchors —
    // anchoring the overscanned item[-150] degraded every scrolled
    // pivot-less toggle to a null capture (final review C1).
    const capture = await handle.transitionCapture();
    expect(capture).not.toBeNull();
    expect(capture!.first).toEqual({ line: 297, offsetRows: 0 });
    // The pivot at +27 px is still captured on-screen by its px test.
    expect(capture!.pivot).toEqual({ line: 299, offsetRows: 2 });
    void container;
  });

  it("band_lands_on_frame_selection_wherever_the_pivot_is", async () => {
    const { container, rerender, ref } = await mountPivot();
    const index = 80; // inside the window at 60
    rerender({
      rowCount: SEQ_B.length,
      visibilityEpoch: 2,
      selection: { selected: [index], anchor: index },
      transition: frameState(2, SEQ_B, 60, index, [index]),
    });
    // No transitionCapture ran in this test: the install has no captured px
    // and lands the anchor row flush with the viewport top (top=index*18);
    // the band's transform is the ON-SCREEN position (content px minus the
    // JS offset — log_viewer2-xe0).
    const top = ref.current?.viewport()?.scrollTop ?? 0;
    expect(top).toBe(index * 18);
    // Index <-> SEQ_B is absolute: the frame's rows carry the sequence's
    // rows for indexes [windowStart..], so index 80 = SEQ_B[80], not
    // SEQ_B[80 - 60].
    expect(band(container)).toEqual({
      top: index * 18 + 18 - top,
      line: String(SEQ_B[index]),
    });
  });
});

// ---------------------------------------------------------------------------
// JS-owned scroll behaviors (log_viewer2-xe0): the wheel integration, the
// custom full-file scrollbar and the keyboard paths — driven through the
// same events the real app receives, asserted through the viewport text RPC
// (never the DOM engine).
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// JS-owned scroll behaviors (log_viewer2-xe0): the wheel integration, the
// custom full-file scrollbar and the keyboard paths — driven through the
// same events the real app receives, asserted through the viewport text RPC
// (never the DOM engine).
// ---------------------------------------------------------------------------

describe("JS-owned scroll behaviors (log_viewer2-xe0)", () => {
  async function mountLoaded(rowCount = CHUNK_ROWS) {
    const mounted = mountTable({ rowCount });
    await act(async () => {
      resolveRequest(firstRequest(), chunkOf(1, Math.min(rowCount, 1000)));
    });
    return mounted;
  }

  it("wheel integrates 1:1 and both paths share the ONE handler", async () => {
    const { container, ref } = await mountLoaded();
    const handle = ref.current;
    if (!handle) {
      throw new Error("harness: no LogTable handle");
    }
    const scroll = container.querySelector(".table-scroll");
    if (!(scroll instanceof HTMLElement)) {
      throw new Error("harness: .table-scroll not found");
    }
    // The native path: a real-shaped WheelEvent on the scroller (deltaY > 0
    // scrolls down, the native wheel's sign convention).
    await act(async () => {
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, deltaMode: 0 }));
    });
    expect(handle.viewport()?.scrollTop).toBe(120);
    // The headless path: the SAME handler through the handle — identical
    // integration (one handler behind both paths, rule 6 text RPC).
    await act(async () => {
      handle.wheel(120);
    });
    expect(handle.viewport()?.scrollTop).toBe(240);
    // And a wheel up at the clamped range edge stays put.
    await act(async () => {
      handle.scrollTop(0);
      handle.wheel(-120);
    });
    expect(handle.viewport()?.scrollTop).toBe(0);
  });

  // log_viewer2-40e: the classifier routes the verdict — a physical wheel
  // (integer deltas) scrolls discretely, a trackpad-shaped stream (fractional
  // deltas) glides. The rAF stub claims the momentum callbacks so the
  // assertions are deterministic numbers, not wall-clock luck.
  it("integer-delta native wheel: discrete steps, the glide loop never starts", async () => {
    const { container, ref } = await mountLoaded();
    const handle = ref.current;
    if (!handle) {
      throw new Error("harness: no LogTable handle");
    }
    const scroll = container.querySelector(".table-scroll");
    if (!(scroll instanceof HTMLElement)) {
      throw new Error("harness: .table-scroll not found");
    }
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    await act(async () => {
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, deltaMode: 0 }));
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, deltaMode: 0 }));
    });
    expect(handle.viewport()?.scrollTop).toBe(240);
    expect(rafSpy).not.toHaveBeenCalled();
    rafSpy.mockRestore();
  });
  it("fractional-delta native wheel: the glide loop starts and moves beyond the deltas", async () => {
    const { container, ref } = await mountLoaded();
    const handle = ref.current;
    if (!handle) {
      throw new Error("harness: no LogTable handle");
    }
    const scroll = container.querySelector(".table-scroll");
    if (!(scroll instanceof HTMLElement)) {
      throw new Error("harness: .table-scroll not found");
    }
    const steps: ((ts: number) => void)[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      steps.push(cb as (ts: number) => void);
      return steps.length;
    });
    await act(async () => {
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 12.34, deltaMode: 0 }));
      await new Promise((r) => setTimeout(r, 30)); // a real dt gap → real velocity
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 12.4, deltaMode: 0 }));
      await new Promise((r) => setTimeout(r, 30)); // dt=0 resets hadDt → velocity 0
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 13.1, deltaMode: 0 }));
    });
    const settled = handle.viewport()?.scrollTop ?? 0;
    // 12.34 + 12.4 + 13.1. The deltas VARY: two identical fractional deltas
    // hit the classifier's same-modulo rule (x % x === 0) and read as a wheel
    // — a real trackpad stream never sends constant deltas.
    expect(settled).toBeCloseTo(37.84, 6);
    // Drive the momentum ticks ourselves with a big dt: the glide integral
    // (v*τ*(1−e^(−dt/τ))) always advances strictly beyond the deltas. Only
    // the LAST captured callback is live — the earlier one was cancelled by
    // stopMomentum() on the second event — and the loop's FIRST frame is
    // measure-only (the frameRef 0 sentinel): seed the frame clock, then a
    // tick 100 s later carries the whole glide step.
    await act(async () => {
      const live = steps[steps.length - 1];
      const t0 = settled * 1e6;
      live(t0);
      live(t0 + 100_000);
    });
    expect(handle.viewport()?.scrollTop ?? 0).toBeGreaterThan(settled);
  });
  it("horizontal-dominant event keeps the native horizontal path (never classified)", async () => {
    const { container, ref } = await mountLoaded();
    const handle = ref.current;
    if (!handle) {
      throw new Error("harness: no LogTable handle");
    }
    const scroll = container.querySelector(".table-scroll");
    if (!(scroll instanceof HTMLElement)) {
      throw new Error("harness: .table-scroll not found");
    }
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    await act(async () => {
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaX: 120, deltaY: 10 }));
    });
    // The vertical state never moved, the vertical glide never started: the
    // event stayed on the native horizontal path, outside wheelAction.
    expect(handle.viewport()?.scrollTop).toBe(0);
    expect(rafSpy).not.toHaveBeenCalled();
    rafSpy.mockRestore();
  });
  it("a mousedown inside the scroller freezes the glide and the click selects the pointed row", async () => {
    // log_viewer2-2lj: the click-ancestor mechanism — during a glide the rows
    // slide between mousedown and mouseup, so the click's common ancestor is
    // the container and the row onClick never fires. The press must freeze
    // the glide; the click then resolves on the frozen element.
    const { container, ref, rowClick } = await mountLoaded();
    const handle = ref.current;
    if (!handle) {
      throw new Error("harness: no LogTable handle");
    }
    const scroll = container.querySelector(".table-scroll");
    if (!(scroll instanceof HTMLElement)) {
      throw new Error("harness: .table-scroll not found");
    }
    const steps: ((ts: number) => void)[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      steps.push(cb as (ts: number) => void);
      return steps.length;
    });
    await act(async () => {
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 12.34, deltaMode: 0 }));
      await new Promise((r) => setTimeout(r, 30)); // a real dt gap → real velocity
      scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 12.4, deltaMode: 0 }));
    });
    const gliding = handle.viewport()?.scrollTop ?? 0;
    expect(gliding).toBeCloseTo(24.74, 1);
    // Point at row 3 and press: the glide must die on the mousedown, at the
    // frozen position the user was looking at — the pending momentum frame
    // is cancelled (in numbers: cancelAnimationFrame hit the live handle).
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame");
    const row = container.querySelectorAll(".row")[3];
    if (!(row instanceof HTMLElement)) {
      throw new Error("harness: rows not painted");
    }
    await act(async () => {
      row.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    const frozen = handle.viewport()?.scrollTop ?? 0;
    expect(frozen).toBeCloseTo(gliding, 6);
    expect(cancelSpy).toHaveBeenCalledWith(steps.length);
    // And the click resolves on the frozen row: the selection lands on the
    // row the user pointed at (plain click kind per §4).
    await act(async () => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(rowClick).toHaveBeenCalledWith(3, "click");
    rafSpy.mockRestore();
  });

  it("a 2M-row file scrolls its whole range past the WebKit 2^25 px cap", async () => {
    const { container, ref } = await mountLoaded(2_000_000);
    const handle = ref.current;
    if (!handle) {
      throw new Error("harness: no LogTable handle");
    }
    await act(async () => {
      handle.scrollToFraction(1);
    });
    const max = 2_000_000 * 18 + 18 - VIEWPORT_ROWS * 18;
    expect(max).toBeGreaterThan(2 ** 25); // the old native clamp
    // The end of the file is reachable and, once the end chunks resolve,
    // the painted window carries the file's last rows.
    expect(handle.viewport()?.scrollTop).toBe(max);
    await act(async () => {
      await settleAll((index) => index + 1);
    });
    const lines = cellLines(container).filter((t) => t !== "");
    expect(lines[lines.length - 1]).toBe("2000000");
  });

  it("scrollbar thumb drag maps 1:1; a track click jumps there", async () => {
    const { container, ref } = await mountLoaded();
    const handle = ref.current;
    if (!handle) {
      throw new Error("harness: no LogTable handle");
    }
    const sb = container.querySelector(".table-scrollbar");
    if (!(sb instanceof HTMLElement)) {
      throw new Error("harness: .table-scrollbar not rendered");
    }
    // A 900px track over the 90px stubbed viewport (the handler reads the
    // rect at interaction time — jsdom gives no layout).
    Object.defineProperty(sb, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        top: 0, height: 900, bottom: 900, left: 0, right: 14, x: 0,
        y: 0, width: 14, toJSON: () => ({}),
      }),
    });
    const expected = (thumbTop: number): number =>
      topFromThumbTop({ rowCount: CHUNK_ROWS, viewportPx: VIEWPORT_ROWS * 18 }, 900, thumbTop);
    // Drag: press the thumb (it sits at thumbTop 0), move down 435 track-px,
    // release — the offset follows the thumb 1:1.
    await act(async () => {
      sb.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientY: 15 }));
    });
    expect(handle.viewport()?.scrollTop).toBe(0); // on-thumb press = no jump
    await act(async () => {
      window.dispatchEvent(new MouseEvent("mousemove", { clientY: 450 }));
      window.dispatchEvent(new MouseEvent("mouseup", {}));
    });
    expect(handle.viewport()?.scrollTop).toBeCloseTo(expected(435), 6);
    // Track click (a press below the thumb) jumps the thumb center there.
    await act(async () => {
      sb.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientY: 675 }));
    });
    expect(handle.viewport()?.scrollTop).toBe(expected(675 - MIN_THUMB_PX / 2));
    await act(async () => {
      window.dispatchEvent(new MouseEvent("mouseup", {}));
    });
  });

  it("keyboard steps: arrows 40px, pages the viewport, Home/End the edges", async () => {
    const { ref } = await mountLoaded();
    const handle = ref.current;
    if (!handle) {
      throw new Error("harness: no LogTable handle");
    }
    const key = (k: string) =>
      act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: k }));
      });
    await key("ArrowDown");
    expect(handle.viewport()?.scrollTop).toBe(40);
    await key("ArrowUp");
    expect(handle.viewport()?.scrollTop).toBe(0);
    await key("PageDown");
    expect(handle.viewport()?.scrollTop).toBe(VIEWPORT_ROWS * 18 - 18);
    await key("End");
    expect(handle.viewport()?.scrollTop).toBe(
      CHUNK_ROWS * 18 + 18 - VIEWPORT_ROWS * 18,
    );
    await key("Home");
    expect(handle.viewport()?.scrollTop).toBe(0);
  });
});
