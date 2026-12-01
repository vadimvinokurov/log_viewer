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
}

function mountTable(overrides?: TablePropsPatch): {
  ref: React.RefObject<LogTableHandle | null>;
  container: HTMLElement;
  rerender: (patch: TablePropsPatch) => void;
} {
  const ref = createRef<LogTableHandle>();
  const props = {
    rowCount: overrides?.rowCount ?? CHUNK_ROWS,
    fileEpoch: 1,
    visibilityEpoch: 1,
    selection: overrides?.selection ?? EMPTY_SELECTION,
  };
  const tableElement = (p: typeof props) =>
    createElement(LogTable, {
      rowCount: p.rowCount,
      fileEpoch: p.fileEpoch,
      visibilityEpoch: p.visibilityEpoch,
      selection: p.selection,
      pins: [],
      columnWidths: DEFAULT_COLUMN_WIDTHS,
      onColumnSet: vi.fn(),
      onColumnCommit: vi.fn(),
      onColumnReset: vi.fn(),
      onRowClick: vi.fn(),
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

  it("5. anchor restore runs on equal-count composition change", async () => {
    const { rerender, ref } = mountTable();
    await act(async () => {
      resolveRequest(firstRequest(), chunkOf(1, CHUNK_ROWS));
    });
    const start = h.requests.length;
    rerender({ visibilityEpoch: 2 });
    // Probes only (chunk held in flight): the gate falls through to the
    // binary search, whose probe count is ~log2(count) — not the skip.
    await settleProbes((index) => index + 2);
    const probes = h.requests.slice(start).filter((r) => r.limit === 1);
    expect(probes.length).toBeGreaterThanOrEqual(10); // ceil(log2(1001)) = 10
    await settleAll((index) => index + 2);
    // The search resolved the anchor onto the nearest continuation: the new
    // row at the resolved index carries line 2 (chunk index 0, lineFor 0+2).
    expect(ref.current?.viewport()?.anchor?.line).toBe(2);
  });

  it("8. probed stale index holds fresh truth (stamp-aware overwrite)", async () => {
    const { rerender, ref } = mountTable();
    await act(async () => {
      resolveRequest(firstRequest(), chunkOf(1, CHUNK_ROWS));
    });
    // One visibility bump; the gate probe (and the search it triggers, the
    // anchor line moved) lands FRESH current-epoch entries at the probed
    // indexes while the covering chunk request is still in flight.
    rerender({ visibilityEpoch: 2 });
    await settleProbes((index) => index + 2);
    // The fresh entry must have replaced the stale stamp-1 one...
    const before = h.requests.length;
    rerender({ selection: { selected: [0], anchor: 0 } });
    const handle = ref.current;
    if (!handle) {
      throw new Error("harness: no LogTable handle");
    }
    // ...so an epoch-gated read (copy -> resolveRows) serves it with no
    // re-fetch. Under the pre-fix prev.has guard the probe result was
    // discarded — copy paid a fresh get_rows for the same index repeatedly.
    const text = await handle.copy("raw");
    expect(h.requests.length).toBe(before);
    expect(text).toBe("raw line 2");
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
// Owner repro 2026-12-01 (category-toggle jitter): with a selection pivot on
// screen, a visibility change must keep the pivot line on its captured
// viewport offset through EVERY intermediate paint of the transition. Today
// the new sequence's chunks land at the old indexes while the anchor restore
// is still probing, so the pivot row visibly swaps to foreign lines and then
// the late scrollTop correction jerks the whole table.
// ---------------------------------------------------------------------------

describe("visibility transition: the pivot never leaves its offset", () => {
  const SEQ_A: number[] = Array.from({ length: 300 }, (_, i) => i + 1);
  /** Toggle-off: the replication category hides every 4th line. PIVOT_LINE
   *  (99) is not divisible by 4 — the pivot row survives the change. */
  const SEQ_B: number[] = SEQ_A.filter((l) => l % 4 !== 0);
  const PIVOT_INDEX = 98; // line 99 in SEQ_A
  const PIVOT_LINE = 99;
  /** PIVOT_LINE's 0-based SEQ_B index: lines 1..98 hold 24 multiples of 4. */
  const PIVOT_B_INDEX = 98 - 24; // 74
  const OFF_PX = 36; // pivot is the 3rd row of the viewport content
  const SC0 = PIVOT_INDEX * 18 - OFF_PX; // 1728

  const resolveFrom = (seq: number[], request: PendingRequest): void => {
    resolveRequest(
      request,
      seq.slice(request.offset, request.offset + request.limit).map(aRawRow),
    );
  };

  /** Painted rows as (painted top px, cell-line text), top from the
   *  translateY transform (vi.start + header slack). */
  function paintedRows(container: HTMLElement): { top: number; line: string }[] {
    return Array.from(container.querySelectorAll(".row"), (el) => ({
      top: Number(
        /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(
          (el as HTMLElement).style.transform,
        )?.[1] ?? "-1",
      ),
      line: el.querySelector(".cell-line")?.textContent ?? "",
    }));
  }

  /** The cell-line painted at the captured content offset (the anchor's
   *  offsetPx convention: painted top = index*ROW + header slack). */
  function lineAtOffset(
    container: HTMLElement,
    scrollTop: number,
    offPx: number,
  ): string | null {
    const topPx = scrollTop + offPx + 18;
    const row = paintedRows(container).find((r) => Math.abs(r.top - topPx) < 0.5);
    return row ? row.line : null;
  }

  it("keeps the pivot on its captured offset through every intermediate paint", async () => {
    const { container, ref, rerender } = mountTable({
      rowCount: SEQ_A.length,
      selection: { selected: [PIVOT_INDEX], anchor: PIVOT_INDEX },
    });
    await act(async () => {
      resolveRequest(firstRequest(), SEQ_A.map(aRawRow));
    });
    const scroll = container.querySelector(".table-scroll");
    if (!(scroll instanceof HTMLElement)) {
      throw new Error("harness: .table-scroll not found");
    }
    await act(async () => {
      scroll.scrollTop = SC0;
      scroll.dispatchEvent(new Event("scroll"));
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // Baseline: the pivot paints at its captured offset.
    expect(lineAtOffset(container, SC0, OFF_PX)).toBe(String(PIVOT_LINE));

    // The console re-dispatches the (unchanged) selection once the rows are
    // cached — that is what makes pivotLineRef read the pivot's line; at a
    // mount-time selection the cache was still empty.
    rerender({ selection: { selected: [PIVOT_INDEX], anchor: PIVOT_INDEX } });

    // ---- toggle the replication category off (epoch 2) ----
    rerender({ rowCount: SEQ_B.length, visibilityEpoch: 2 });

    // 1. Before anything resolves, the stale-while-revalidate rows keep the
    //    pivot exactly where it was.
    expect(lineAtOffset(container, SC0, OFF_PX)).toBe(String(PIVOT_LINE));

    // 2. The new sequence's covering chunk lands (probes still in flight):
    //    the pivot must STILL be on its offset — no churn frame.
    await act(async () => {
      for (const r of h.requests.filter((x) => !x.resolved && x.limit > 1)) {
        resolveFrom(SEQ_B, r);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(lineAtOffset(container, SC0, OFF_PX)).toBe(String(PIVOT_LINE));

    // 3. The anchor search's probes resolve and the restore repositions:
    //    wherever the viewport stands NOW, the pivot line paints at its
    //    captured offset in the same frame as the scroll write.
    await act(async () => {
      for (const r of h.requests.filter((x) => !x.resolved && x.limit === 1)) {
        resolveFrom(SEQ_B, r);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The restore resolved the pivot's new index and wrote the anchored
    // scrollTop — PIVOT_B_INDEX*18 - OFF_PX.
    expect(scroll.scrollTop).toBe(PIVOT_B_INDEX * 18 - OFF_PX);
    // The webview fires a scroll event for a programmatic write (jsdom does
    // not) and the virtualizer re-ranges; wherever the viewport stands NOW,
    // the pivot line paints at its captured offset.
    await act(async () => {
      scroll.dispatchEvent(new Event("scroll"));
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(lineAtOffset(container, scroll.scrollTop, OFF_PX)).toBe(
      String(PIVOT_LINE),
    );

    // 4. Settled: the anchored position holds at PIVOT_B_INDEX*18 - OFF_PX;
    //    after the console's remap dispatch the live anchor reports the
    //    pivot line.
    for (let pass = 0; pass < 20; pass++) {
      const pending = h.requests.filter((x) => !x.resolved);
      if (pending.length === 0) {
        break;
      }
      await act(async () => {
        for (const r of pending) {
          resolveFrom(SEQ_B, r);
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(scroll.scrollTop).toBe(PIVOT_B_INDEX * 18 - OFF_PX);
    expect(lineAtOffset(container, scroll.scrollTop, OFF_PX)).toBe(
      String(PIVOT_LINE),
    );
    rerender({ selection: { selected: [PIVOT_B_INDEX], anchor: PIVOT_B_INDEX } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(ref.current?.viewport()?.anchor?.line).toBe(PIVOT_LINE);
  });

  it("shrinking change: the frozen scroll geometry holds until the anchored swap", async () => {
    // Owner repro 2026-12-01, step 2: with only ~1 visible row below the
    // pivot, the OFF (shrinking) view cannot honor the captured offsetPx —
    // the pivot line 299 is 2 rows from the end of SEQ_B. Live height
    // shrink immediately after the bump would let the browser clamp
    // scrollTop mid-freeze (a window jump to the unpainted tail); the
    // frozen count must hold the geometry and flip together with scrollTop.
    const PIVOT_LINE2 = 299; // 299 % 4 !== 0 — survives the filter
    const PIVOT_A_INDEX = 298; // SEQ_A index of line 299
    const PIVOT_B_INDEX2 = 298 - 74; // 224: 74 multiples of 4 below line 298
    const SC2 = PIVOT_A_INDEX * 18 - OFF_PX; // 5328
    const HEIGHT_A = `${SEQ_A.length * 18 + 18}px`;
    const HEIGHT_B = `${SEQ_B.length * 18 + 18}px`;
    // target = 224*18-36 = 3996 > max_new = 3978: clamped reposition.
    const FINAL_SC = SEQ_B.length * 18 + 18 - 90;

    const { container, ref, rerender } = mountTable({
      rowCount: SEQ_A.length,
      selection: { selected: [PIVOT_A_INDEX], anchor: PIVOT_A_INDEX },
    });
    await act(async () => {
      resolveRequest(firstRequest(), SEQ_A.map(aRawRow));
    });
    const scroll = container.querySelector(".table-scroll");
    if (!(scroll instanceof HTMLElement)) {
      throw new Error("harness: .table-scroll not found");
    }
    await act(async () => {
      scroll.scrollTop = SC2;
      scroll.dispatchEvent(new Event("scroll"));
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(lineAtOffset(container, SC2, OFF_PX)).toBe(String(PIVOT_LINE2));
    // Re-dispatch the selection with the cache populated (the console
    // remap's job) so the pivot — not the top row — is the captured anchor.
    rerender({ selection: { selected: [PIVOT_A_INDEX], anchor: PIVOT_A_INDEX } });

    // ---- toggle the replication category off (epoch 2) ----
    rerender({ rowCount: SEQ_B.length, visibilityEpoch: 2 });
    const inner = container.querySelector(".table-inner");
    if (!(inner instanceof HTMLElement)) {
      throw new Error("harness: .table-inner not found");
    }
    // 1. The scroll geometry is frozen at the pre-change size — no live
    //    height shrink, so the browser has nothing to clamp mid-transition.
    expect(inner.style.height).toBe(HEIGHT_A);
    expect(lineAtOffset(container, SC2, OFF_PX)).toBe(String(PIVOT_LINE2));

    // 2. The covering chunk lands: paint stays frozen, so does the height.
    await act(async () => {
      for (const r of h.requests.filter((x) => !x.resolved && x.limit > 1)) {
        resolveFrom(SEQ_B, r);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(inner.style.height).toBe(HEIGHT_A);
    expect(lineAtOffset(container, SC2, OFF_PX)).toBe(String(PIVOT_LINE2));

    // 3. The probes resolve: height + anchored (clamped) scrollTop swap in
    //    one flush.
    await act(async () => {
      for (const r of h.requests.filter((x) => !x.resolved && x.limit === 1)) {
        resolveFrom(SEQ_B, r);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(scroll.scrollTop).toBe(FINAL_SC);
    expect(inner.style.height).toBe(HEIGHT_B);

    // 4. Re-ranged: the pivot paints at its clamped offset (54px content
    //    offset — the view cannot honor the captured 36px near the end).
    await act(async () => {
      scroll.dispatchEvent(new Event("scroll"));
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(lineAtOffset(container, FINAL_SC, 54)).toBe(String(PIVOT_LINE2));
    rerender({ selection: { selected: [PIVOT_B_INDEX2], anchor: PIVOT_B_INDEX2 } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(ref.current?.viewport()?.anchor?.line).toBe(PIVOT_LINE2);
  });

  it("growing change: the anchored scrollTop write lands on the NEW geometry", async () => {
    // The flip side of the geometry freeze: with the sequence GROWING the
    // frozen height is SMALLER than the anchored target, so a scrollTop
    // write that happens before the count flip is clamped by the webview's
    // old scroll range — the selected row never reaches its captured offset.
    // jsdom does not clamp, so the observable is the geometry AT the write:
    // inner height must already be the post-change size.
    const START = SEQ_B; // 225 rows (the %4-filtered view)
    const GROWN = SEQ_A; // 300 rows
    const GROW_LINE = 293; // 293 % 4 !== 0 — survives both ways
    const GROW_B_INDEX = 219; // 292 - 73 multiples of 4 below line 292
    const GROW_A_INDEX = 292;
    const SC3 = GROW_B_INDEX * 18 - OFF_PX; // 3906 < max_B = 3978
    const TARGET = GROW_A_INDEX * 18 - OFF_PX; // 5220
    const HEIGHT_B2 = `${START.length * 18 + 18}px`; // 4068px
    const HEIGHT_A2 = `${GROWN.length * 18 + 18}px`; // 5418px
    const writes: { v: number; h: string }[] = [];

    const { container, ref, rerender } = mountTable({
      rowCount: START.length,
      selection: { selected: [GROW_B_INDEX], anchor: GROW_B_INDEX },
    });
    await act(async () => {
      resolveRequest(firstRequest(), START.map(aRawRow));
    });
    const scroll = container.querySelector(".table-scroll");
    const inner = container.querySelector(".table-inner");
    if (!(scroll instanceof HTMLElement) || !(inner instanceof HTMLElement)) {
      throw new Error("harness: .table-scroll/.table-inner not found");
    }
    let real = SC3;
    Object.defineProperty(scroll, "scrollTop", {
      configurable: true,
      get: () => real,
      set(v: number) {
        if (v === real) return;
        real = v;
        writes.push({ v, h: inner.style.height });
      },
    });
    await act(async () => {
      scroll.scrollTop = SC3;
      scroll.dispatchEvent(new Event("scroll"));
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(lineAtOffset(container, SC3, OFF_PX)).toBe(String(GROW_LINE));
    rerender({ selection: { selected: [GROW_B_INDEX], anchor: GROW_B_INDEX } });

    // ---- toggle the replication category ON (epoch 2): 225 -> 300 rows ----
    rerender({ rowCount: GROWN.length, visibilityEpoch: 2 });
    await act(async () => {
      for (const r of h.requests.filter((x) => !x.resolved && x.limit > 1)) {
        resolveFrom(GROWN, r);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      for (const r of h.requests.filter((x) => !x.resolved && x.limit === 1)) {
        resolveFrom(GROWN, r);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The anchored write: its value is the captured offset's target and the
    // geometry AT the write is already the grown one (in a real webview the
    // old smaller range would clamp an earlier write).
    const write = writes.find((w) => w.v === TARGET);
    expect(write).toBeDefined();
    expect(write?.h).toBe(HEIGHT_A2);
    expect(
      writes.find((w) => w.v === TARGET && w.h === HEIGHT_B2),
    ).toBeUndefined();
    // Settled: the selected row is exactly on its captured offset.
    await act(async () => {
      scroll.dispatchEvent(new Event("scroll"));
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(inner.style.height).toBe(HEIGHT_A2);
    expect(scroll.scrollTop).toBe(TARGET);
    expect(lineAtOffset(container, TARGET, OFF_PX)).toBe(String(GROW_LINE));
    rerender({ selection: { selected: [GROW_A_INDEX], anchor: GROW_A_INDEX } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(ref.current?.viewport()?.anchor?.line).toBe(GROW_LINE);
  });

  it("mid-freeze remap: the band stays on the painted (frozen) selection until the flip", async () => {
    // Owner repro 2026-12-01 (screenshots 20.44.2x): the console's
    // selection-remap dispatch (§4 qt7.3) lands AFTER the visibility bump's
    // freeze has installed — the painted rows are still the PRE-change
    // snapshot while the selection indexes are already the remapped
    // (new-sequence) ones. Painting the band from the live selection over
    // the frozen content detaches it from the selected row (the blink)
    // until the flip. The painted selection must be captured with the
    // freeze, like the painted rows and spans.
    function selectedBand(): { top: number; line: string } | null {
      const el = container.querySelector(".row.selected");
      if (!(el instanceof HTMLElement)) {
        return null;
      }
      const top = Number(
        /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(el.style.transform)?.[1] ??
          "-1",
      );
      return { top, line: el.querySelector(".cell-line")?.textContent ?? "" };
    }
    const { container, ref, rerender } = mountTable({
      rowCount: SEQ_A.length,
      selection: { selected: [PIVOT_INDEX], anchor: PIVOT_INDEX },
    });
    await act(async () => {
      resolveRequest(firstRequest(), SEQ_A.map(aRawRow));
    });
    const scroll = container.querySelector(".table-scroll");
    if (!(scroll instanceof HTMLElement)) {
      throw new Error("harness: .table-scroll not found");
    }
    await act(async () => {
      scroll.scrollTop = SC0;
      scroll.dispatchEvent(new Event("scroll"));
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // Baseline: the band is on the pivot line at its old index.
    expect(selectedBand()).toEqual({
      top: PIVOT_INDEX * 18 + 18,
      line: String(PIVOT_LINE),
    });
    // Recapture the pivot line (the console's rerender with a cached view).
    rerender({ selection: { selected: [PIVOT_INDEX], anchor: PIVOT_INDEX } });

    // ---- toggle the replication category off (epoch 2) ----
    rerender({ rowCount: SEQ_B.length, visibilityEpoch: 2 });
    // The console's remap dispatch lands while the freeze still serves the
    // pre-change rows: the band must hold on the pivot's painted position.
    rerender({ selection: { selected: [PIVOT_B_INDEX], anchor: PIVOT_B_INDEX } });
    expect(selectedBand()).toEqual({
      top: PIVOT_INDEX * 18 + 18,
      line: String(PIVOT_LINE),
    });

    // Chunk lands under the freeze: the band still holds (frozen paint).
    await act(async () => {
      for (const r of h.requests.filter((x) => !x.resolved && x.limit > 1)) {
        resolveFrom(SEQ_B, r);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(selectedBand()).toEqual({
      top: PIVOT_INDEX * 18 + 18,
      line: String(PIVOT_LINE),
    });

    // Probes resolve: the flip. Fresh content + the remapped selection —
    // the band lands on the pivot at its NEW anchored position.
    await act(async () => {
      for (const r of h.requests.filter((x) => !x.resolved && x.limit === 1)) {
        resolveFrom(SEQ_B, r);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(scroll.scrollTop).toBe(PIVOT_B_INDEX * 18 - OFF_PX);
    for (let pass = 0; pass < 20; pass++) {
      const pending = h.requests.filter((x) => !x.resolved);
      if (pending.length === 0) {
        break;
      }
      await act(async () => {
        scroll.dispatchEvent(new Event("scroll"));
        ResizeObserverStub.notifyAll();
        for (const r of pending) {
          resolveFrom(SEQ_B, r);
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    await act(async () => {
      scroll.dispatchEvent(new Event("scroll"));
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(selectedBand()).toEqual({
      top: PIVOT_B_INDEX * 18 + 18,
      line: String(PIVOT_LINE),
    });
    expect(ref.current?.viewport()?.anchor?.line).toBe(PIVOT_LINE);
  });

  it("post-flip race: the band follows the pivot line even before the remap lands", async () => {
    // Owner repro 2026-12-01 round 2 (screenshots 22.48.2x): on a SHRINKING
    // change the flip wins the console's remap race — the anchor restore
    // resolves faster than the remap's index probes, so the new content
    // paints while the selection still holds the OLD-sequence indexes. The
    // band then sits on the old index (offscreen or a foreign row) until
    // the remap dispatch lands — the band visibly blinks. The pivot's
    // line_no, tracked in pivotLineRef, must paint the band on the actual
    // row wherever it appears: line identity survives every re-keying.
    function selectedBand(): { top: number; line: string } | null {
      const el = container.querySelector(".row.selected");
      if (!(el instanceof HTMLElement)) {
        return null;
      }
      const top = Number(
        /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(el.style.transform)?.[1] ??
          "-1",
      );
      return { top, line: el.querySelector(".cell-line")?.textContent ?? "" };
    }
    const { container, ref, rerender } = mountTable({
      rowCount: SEQ_A.length,
      selection: { selected: [PIVOT_INDEX], anchor: PIVOT_INDEX },
    });
    await act(async () => {
      resolveRequest(firstRequest(), SEQ_A.map(aRawRow));
    });
    const scroll = container.querySelector(".table-scroll");
    if (!(scroll instanceof HTMLElement)) {
      throw new Error("harness: .table-scroll not found");
    }
    await act(async () => {
      scroll.scrollTop = SC0;
      scroll.dispatchEvent(new Event("scroll"));
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(selectedBand()).toEqual({
      top: PIVOT_INDEX * 18 + 18,
      line: String(PIVOT_LINE),
    });
    rerender({ selection: { selected: [PIVOT_INDEX], anchor: PIVOT_INDEX } });

    // ---- toggle the replication category off (epoch 2) ----
    rerender({ rowCount: SEQ_B.length, visibilityEpoch: 2 });
    // Chunks AND probes resolve (the restore wins the race): the flip lands
    // on the new geometry while the selection STILL holds the old indexes.
    await act(async () => {
      scroll.dispatchEvent(new Event("scroll"));
      ResizeObserverStub.notifyAll();
      for (const r of h.requests.filter((x) => !x.resolved)) {
        resolveFrom(SEQ_B, r);
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    for (let pass = 0; pass < 20; pass++) {
      const pending = h.requests.filter((x) => !x.resolved);
      if (pending.length === 0) {
        break;
      }
      await act(async () => {
        scroll.dispatchEvent(new Event("scroll"));
        ResizeObserverStub.notifyAll();
        for (const r of pending) {
          resolveFrom(SEQ_B, r);
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(scroll.scrollTop).toBe(PIVOT_B_INDEX * 18 - OFF_PX);

    // THE RACE WINDOW: fresh content, old indexes. The band must sit on the
    // pivot's line wherever it is painted — the fresh row at the pivot's
    // OLD index carries a foreign line today (RED).
    await act(async () => {
      scroll.dispatchEvent(new Event("scroll"));
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(selectedBand()).toEqual({
      top: PIVOT_B_INDEX * 18 + 18,
      line: String(PIVOT_LINE),
    });

    // The remap dispatch finally lands: the band holds, and the viewport
    // anchor re-resolves the pivot (the remap's index is authoritative).
    rerender({ selection: { selected: [PIVOT_B_INDEX], anchor: PIVOT_B_INDEX } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(selectedBand()).toEqual({
      top: PIVOT_B_INDEX * 18 + 18,
      line: String(PIVOT_LINE),
    });
    expect(ref.current?.viewport()?.anchor?.line).toBe(PIVOT_LINE);
  });
});
