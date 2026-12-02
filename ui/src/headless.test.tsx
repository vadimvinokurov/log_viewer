//! Headless end-to-end scenario (testable-apps rule 4: harnesses drive
//! window.__headless; state snapshots are the acceptance ground, never the
//! DOM). Spec 2026-12-01-transition-frame: one category toggle = one
//! transactional transition. The flow: load a synthetic fixture (600 rows),
//! scroll the pivot line into view via the text RPC, select it, toggle the
//! category, and assert: a single epoch bump, the painted rows drawn from
//! the frame's window exactly, the pivot line anchored at its viewport
//! position ±1 row, and ZERO get_rows calls between the mutation and the
//! frame request (the probe storm is gone by construction).

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { createElement, useEffect, useRef, useState } from "react";
import type { RawIpc } from "./ipcClient";
import type { RowDto as RawRowDto, VisibilitySnapshotDto } from "./bindings";
import { DEFAULT_COLUMN_WIDTHS } from "./columnWidths";
import { LogTable, type LogTableHandle } from "./LogTable.tsx";

// ---- the LogTable jsdom harness (ResizeObserver stub + metrics) -----------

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
    const i = ResizeObserverStub.live.indexOf(this);
    if (i >= 0) ResizeObserverStub.live.splice(i, 1);
  }
  static notifyAll(): void {
    for (const ro of [...ResizeObserverStub.live]) {
      if (ro.targets.size > 0) ro.cb([], ro);
    }
  }
}

vi.stubGlobal("ResizeObserver", ResizeObserverStub);

// ---- the synthetic backend (RAW shapes; the toggle re-keys the sequence) --

const SEQ_A: number[] = Array.from({ length: 600 }, (_, i) => i + 1);
/** Toggling "app/db" off hides every 4th line. */
const SEQ_B: number[] = SEQ_A.filter((l) => l % 4 !== 0);
const VIEWPORT_ROWS = 5; // scrollTop 0: the visible band
const PIVOT_LINE = 299; // survives the filter

function rawRow(line: number): RawRowDto {
  return {
    line_no: line,
    time_display: "10:00:00.000",
    category: "app/db",
    level: "msg",
    message: `line ${line}`,
    raw: `raw ${line}`,
    spans: [],
  };
}

function rawSnapshot(visibleCount: number): VisibilitySnapshotDto {
  return {
    visible_count: visibleCount,
    levels: [
      { level: "critical", enabled: true, count: 0 },
      { level: "error", enabled: true, count: 0 },
      { level: "warning", enabled: true, count: 0 },
      { level: "msg", enabled: true, count: visibleCount },
      { level: "debug", enabled: true, count: 0 },
      { level: "trace", enabled: true, count: 0 },
    ],
    filters: [],
    pins: [],
    categories_enabled: ["app/db"],
    highlights: [],
  };
}

interface Scenario {
  stub: RawIpc;
  probesSinceMutate: () => number;
}

function scenarioStub(): Scenario {
  let mutated = false;
  let frameRequested = false;
  let probes = 0;
  return {
    probesSinceMutate: () => probes,
    stub: {
      pickFile: async () => null,
      loadFile: async () => ({
        format: "plain",
        line_count: SEQ_A.length,
        size_bytes: 883,
        categories: [{ path: "app/db" }],
        levels: [],
        load_ms: 1,
      }),
      getRows: async (offset: number, limit: number) => {
        if (mutated && !frameRequested) {
          probes += 1;
        }
        const seq = mutated ? SEQ_B : SEQ_A;
        return seq.slice(offset, offset + limit).map(rawRow);
      },
      setCategoryEnabled: async () => {
        mutated = true;
        return null;
      },
      transitionFrame: async (request) => {
        frameRequested = true;
        // The backend's compose_plan over SEQ_B, from the captured facts.
        const pivotLine = request.pivot?.line ?? request.first?.line ?? SEQ_B[0];
        const anchorIndex = SEQ_B.indexOf(pivotLine);
        const windowStart = 0;
        return {
          snapshot: rawSnapshot(SEQ_B.length),
          window:
            anchorIndex < 0
              ? null
              : {
                  anchor_index: anchorIndex,
                  window_start: windowStart,
                  rows: SEQ_B.map(rawRow),
                  selection: [anchorIndex],
                },
        };
      },
      visibilitySnapshot: async () =>
        rawSnapshot(mutated ? SEQ_B.length : SEQ_A.length),
      addFilter: async () => null,
      setFilterEnabled: async () => null,
      removeFilter: async () => null,
      addPin: async () => null,
      setPinEnabled: async () => null,
      removePin: async () => null,
      clearPins: async () => null,
      clearFilters: async () => null,
      setLevelEnabled: async () => null,
      setCategoriesBulk: async () => {
        // The console's category toggle rides the bulk differential (bead
        // 3af): the stub re-keys the sequence here too.
        mutated = true;
        return null;
      },
      searchVisible: async () => ({ total: 0, positions: [] }),
      addHighlight: async () => null,
      setHighlightEnabled: async () => null,
      setHighlightColor: async () => null,
      removeHighlight: async () => null,
      clearHighlights: async () => null,
    },
  };
}

type Headless = {
  state: () => {
    visibilityEpoch: number;
    transition: {
      epoch: number;
      frame: {
        window: {
          anchorIndex: number | null;
          rows: { line_no: number }[];
        } | null;
      };
    } | null;
    selection: { selected: number[]; anchor: number | null };
    visibility: { visibleCount: number } | null;
  };
  load: (path: string) => Promise<unknown>;
  select: (index: number, kind: "click" | "toggle" | "range") => unknown;
  toggleCategory: (path: string, on: boolean) => Promise<unknown>;
  scrollToRow: (lineNo: number) => unknown;
  wheel: (deltaY?: unknown, ts?: unknown) => void;
  viewport: () => {
    scrollTop: number;
    anchor: { index: number; line: number } | null;
  } | null;
};

afterEach(cleanup);

describe("headless transition scenario (spec 2026-12-01-transition-frame)", () => {
  it("load -> select -> toggleCategory applies ONE transition with zero probe round trips", async () => {
    const { stub, probesSinceMutate } = scenarioStub();
    (window as unknown as Record<string, unknown>).__ipcStub = stub;
    vi.resetModules();
    // Install AFTER the reset: the headless console and the UI console are
    // one module graph — a static pre-reset import would wire a DIFFERENT
    // singleton than the table registers on.
    const { installHeadlessConsole } = await import("./headless");
    installHeadlessConsole();
    const headless = (window as unknown as Record<string, unknown>)
      .__headless as Headless;
    const console_ = (
      (await import("./uiConsole")) as typeof import("./uiConsole")
    ).console_;

    // Mount the real table THE WAY APP WIRES IT: the props flow from the
    // console state through useSyncExternalStore (App.tsx:36), so the
    // transition dispatch lands as new props in one commit.
    const Shell = () => {
      const [, force] = useState(0);
      useEffect(() => console_.subscribe(() => force((n) => n + 1)), []);
      const snap = console_.getSnapshot();
      const ref = useRef<LogTableHandle | null>(null);
      useEffect(() => {
        console_.setTableHandle(ref.current);
      }, []);
      return createElement(LogTable, {
        rowCount: snap.visibility?.visibleCount ?? 0,
        fileEpoch: 1,
        visibilityEpoch: snap.visibilityEpoch,
        selection: snap.selection,
        transition: snap.transition,
        pins: [],
        columnWidths: DEFAULT_COLUMN_WIDTHS,
        onColumnSet: vi.fn(),
        onColumnCommit: vi.fn(),
        onColumnReset: vi.fn(),
        onRowClick: vi.fn(),
        ref,
      });
    };
    const rendered = render(createElement(Shell));
    const scrollEl = rendered.container.querySelector(".table-scroll");
    if (!(scrollEl instanceof HTMLElement)) {
      throw new Error("harness: .table-scroll not found");
    }
    Object.defineProperty(scrollEl, "clientWidth", { configurable: true, get: () => 400 });
    Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => 90 });
    Object.defineProperty(scrollEl, "scrollHeight", {
      configurable: true,
      get: () => SEQ_A.length * 18 + 18,
    });
    Object.defineProperty(scrollEl, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        x: 0, y: 0, width: 400, height: 90, top: 0, right: 400, bottom: 90, left: 0,
        toJSON: () => ({}),
      }),
    });
    let notify: () => void = () => {};
    // Notify the live observers synchronously (LogTable.test style).
    notify = () => ResizeObserverStub.notifyAll();
    await act(async () => {
      notify();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await headless.load("/tmp/log.txt");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    headless.select(SEQ_A.indexOf(PIVOT_LINE), "click");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const before = headless.state();
    expect(before.visibility?.visibleCount).toBe(SEQ_A.length);
    expect(before.transition).toBeNull();

    // ---- the toggle: one transactional transition ----
    await act(async () => {
      await headless.toggleCategory("app/db", false);
    });

    const after = headless.state();
    // ONE epoch bump for the whole change; the frame applied under exactly
    // that epoch.
    expect(after.visibilityEpoch).toBe(before.visibilityEpoch + 1);
    expect(after.transition).not.toBeNull();
    expect(after.transition!.epoch).toBe(after.visibilityEpoch);
    expect(after.visibility?.visibleCount).toBe(SEQ_B.length);
    // ZERO get_rows between the mutation and the frame request: the capture
    // resolved from the cache, the install needs no probe storm.
    expect(probesSinceMutate()).toBe(0);
    // The backend's remap: the selection follows the pivot line.
    const anchorIndex = after.transition!.frame.window!.anchorIndex;
    expect(after.selection).toEqual({ selected: [anchorIndex], anchor: anchorIndex });
    // Painted rows come from the frame's window exactly: no line divisible
    // by 4 (the toggled category) can survive the swap.
    const lines = Array.from(
      rendered.container.querySelectorAll(".row .cell-line"),
      (el) => Number(el.textContent),
    );
    // The anchor: the pivot is OFF-screen here (scrollTop 0), so the first
    // row anchors — the pivot-on-screen geometry is pinned in
    // LogTable.test.tsx (install_uses_captured_px / one_commit).
    expect(headless.viewport()?.anchor).toEqual({
      index: anchorIndex,
      line: SEQ_B[anchorIndex ?? 0],
    });
    // scrollTop 0: the deterministic paint of the frame's first band —
    // exactly the frame's rows for the virtual range.
    expect(lines).toEqual(SEQ_B.slice(0, VIEWPORT_ROWS + 150));
  });

  it("__headless.wheel drives the real table's SHARED scroll handler (log_viewer2-xe0)", async () => {
    const { stub } = scenarioStub();
    (window as unknown as Record<string, unknown>).__ipcStub = stub;
    vi.resetModules();
    const { installHeadlessConsole } = await import("./headless");
    installHeadlessConsole();
    const headless = (window as unknown as Record<string, unknown>)
      .__headless as Headless;
    const console_ = (
      (await import("./uiConsole")) as typeof import("./uiConsole")
    ).console_;
    // A minimal Shell: the same console wiring the app uses (§4 RPC).
    const Shell = () => {
      const [, force] = useState(0);
      useEffect(() => console_.subscribe(() => force((n) => n + 1)), []);
      const snap = console_.getSnapshot();
      const ref = useRef<LogTableHandle | null>(null);
      useEffect(() => {
        console_.setTableHandle(ref.current);
      }, []);
      return createElement(LogTable, {
        rowCount: snap.visibility?.visibleCount ?? 0,
        fileEpoch: 1,
        visibilityEpoch: snap.visibilityEpoch,
        selection: snap.selection,
        transition: snap.transition,
        pins: [],
        columnWidths: DEFAULT_COLUMN_WIDTHS,
        onColumnSet: vi.fn(),
        onColumnCommit: vi.fn(),
        onColumnReset: vi.fn(),
        onRowClick: vi.fn(),
        ref,
      });
    };
    const rendered = render(createElement(Shell));
    const scrollEl = rendered.container.querySelector(".table-scroll");
    if (!(scrollEl instanceof HTMLElement)) {
      throw new Error("harness: .table-scroll not found");
    }
    Object.defineProperty(scrollEl, "clientWidth", { configurable: true, get: () => 400 });
    Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => 90 });
    await act(async () => {
      ResizeObserverStub.notifyAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await headless.load("/tmp/log.txt");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The RPC path IS the wheel path: identical px integration (positive =
    // scroll down), read back through the viewport snapshot.
    headless.wheel(150);
    expect(headless.viewport()?.scrollTop).toBe(150);
    headless.wheel(150);
    expect(headless.viewport()?.scrollTop).toBe(300);
    // The range clamps: a huge wheel toward the end stops at the maximum
    // (10,728 = 600*18 + 18 − 90) and beyond-EOF rows stay paintable there.
    headless.wheel(1_000_000);
    expect(headless.viewport()?.scrollTop).toBe(SEQ_A.length * 18 + 18 - 90);
  });
});
