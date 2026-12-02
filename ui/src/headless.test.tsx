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
    time_ranges: [],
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
  // §10.2 FHP raw no-ops: no FHP flow in this describe.
  const fhpNoops = () => ({
    fhpPresetsDir: async () => "",
    saveDialogFile: async () => null,
    fhpSave: async () => null,
    fhpLoad: async () => "null",
    fhpApply: async () => null,
  });
  return {
    probesSinceMutate: () => probes,
    stub: {
      ...fhpNoops(),
      addTimeRange: async () => null,
      setTimeRangeEnabled: async () => null,
      removeTimeRange: async () => null,
      clearTimeRanges: async () => null,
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
    /** §7: the visibility copy carries the normalized time ranges (Task 4
     *  plumbing); error is the footer slot (load-error channel). */
    visibility: {
      visibleCount: number;
      timeRanges: { id: number; command: string; enabled: boolean }[];
    } | null;
    error: string | null;
  };
  load: (path: string) => Promise<unknown>;
  select: (index: number, kind: "click" | "toggle" | "range") => unknown;
  /** §10.1/§12 list RPC the §10.2 scenario drives through the mirror. */
  addFilter: (mode: string, pattern: string) => Promise<unknown>;
  addPin: (mode: string, pattern: string) => Promise<unknown>;
  /** §10.2 FHP presets — exposed side the §10.2 describe drives. */
  saveFhp: () => Promise<unknown>;
  loadFhp: () => Promise<unknown>;
  toggleCategory: (path: string, on: boolean) => Promise<unknown>;
  /** §7 (design 2026-12-03): the time-area RPC the flow drives. */
  addTimeRange: (raw: string) => Promise<unknown>;
  toggleTimeRange: (id: number, on: boolean) => Promise<unknown>;
  removeTimeRange: (id: number) => Promise<unknown>;
  /** §13 submit path entry. */
  executeCommand: (text: string) => Promise<unknown>;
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

// ---- §10.2 FHP presets: the text RPC drives the real console ----

describe("headless FHP preset flow (§10.2)", () => {
  /** RAW stub with a real-shaped in-memory visibility model, real-shaped
   *  save/load dialogs and an apply that mutates the model wholesale (the
   *  backend command's semantics). */
  function fhpScenario() {
    const saved: { path: string; content: string }[] = [];
    const applied: { filters: unknown[]; highlights: unknown[]; pins: unknown[] }[] = [];
    type RawCriterion = { mode: string; pattern: string; enabled: boolean };
    type RawHighlight = RawCriterion & { color_index: number; override_color: string | null };
    const filters: (RawCriterion & { id: number })[] = [];
    const pins: (RawCriterion & { id: number })[] = [];
    const highlights: (RawHighlight & { id: number })[] = [];
    const snapshot = (): VisibilitySnapshotDto => ({
      visible_count: 4,
      levels: ["critical", "error", "warning", "msg", "debug", "trace"].map((level, i) => ({
        level, enabled: true, count: 6 - i,
      })),
      filters: filters.map((f, id) => ({ ...f, id })),
      pins: pins.map((p, id) => ({ ...p, id })),
      highlights: highlights.map((h, id) => ({ ...h, id })),
      time_ranges: [],
      categories_enabled: [],
    });
    return {
      saved,
      applied,
      stub: {
        pickFile: async () => "/home/u/.logviewer/presets/l.fhp.json",
        saveDialogFile: async () => "/home/u/.logviewer/presets/d.fhp.json",
        loadFile: async () => ({
          format: "plain", line_count: 4, size_bytes: 64, categories: [], levels: [], load_ms: 0,
        }),
        getRows: async () => [],
        addFilter: async (mode: string, pattern: string) => {
          filters.push({ id: 0, mode, pattern, enabled: true });
          return null;
        },
        setFilterEnabled: async (id: number, on: boolean) => {
          filters[id]!.enabled = on;
          return null;
        },
        removeFilter: async (id: number) => {
          filters.splice(id, 1);
          return null;
        },
        addPin: async (mode: string, pattern: string) => {
          pins.push({ id: 0, mode, pattern, enabled: true });
          return null;
        },
        setPinEnabled: async () => null,
        removePin: async () => null,
        clearPins: async () => {
          pins.length = 0;
          return null;
        },
        clearFilters: async () => {
          filters.length = 0;
          return null;
        },
        setLevelEnabled: async () => null,
        setCategoryEnabled: async () => null,
        setCategoriesBulk: async () => null,
        searchVisible: async () => ({ total: 0, positions: [] }),
        visibilitySnapshot: async () => snapshot(),
        transitionFrame: async () => {
          throw new Error("no transitions in this scenario");
        },
        fhpPresetsDir: async () => "/home/u/.logviewer/presets",
        fhpSave: async (path: string, content: string) => {
          saved.push({ path, content });
          return null;
        },
        fhpLoad: async () =>
          JSON.stringify({
            version: 1,
            filters: [{ mode: "plain", pattern: "from-preset", enabled: false }],
            highlights: [
              { mode: "plain", pattern: "h", enabled: true, colorIndex: 4, overrideColor: null },
            ],
            pins: [{ mode: "simple", pattern: "pin1", enabled: true }],
          }),
        fhpApply: async (fs: RawCriterion[], hs: RawHighlight[], ps: RawCriterion[]) => {
          applied.push({ filters: [...fs], highlights: [...hs], pins: [...ps] });
          filters.length = 0;
          pins.length = 0;
          highlights.length = 0;
          for (const f of fs) filters.push({ ...f, id: 0 });
          for (const p of ps) pins.push({ ...p, id: 0 });
          for (const h of hs) {
            highlights.push({ ...h, id: 0, override_color: h.override_color ?? null });
          }
          return null;
        },
      } satisfies Partial<RawIpc> & Record<string, unknown> as unknown as RawIpc,
    };
  }

  it("saveFhp serializes the lists; loadFhp replaces the state (snapshot ground)", async () => {
    const { stub, saved, applied } = fhpScenario();
    (window as unknown as Record<string, unknown>).__ipcStub = stub;
    vi.resetModules();
    const { installHeadlessConsole } = await import("./headless");
    installHeadlessConsole();
    const headless = (window as unknown as Record<string, unknown>).__headless as Headless;

    await headless.load("/tmp/log.txt");
    await headless.addFilter("plain", "old");
    await headless.addPin("lineno", "5"); // per-file pin: must NOT be saved

    await headless.saveFhp();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.path).toBe("/home/u/.logviewer/presets/d.fhp.json");
    const written = JSON.parse(saved[0]!.content) as {
      version: number;
      filters: { mode: string; pattern: string; enabled: boolean }[];
      pins: { mode: string }[];
    };
    expect(written.version).toBe(1);
    expect(written.filters).toEqual([{ mode: "plain", pattern: "old", enabled: true }]);
    expect(written.pins).toEqual([]);

    // The snapshot AFTER the load is the acceptance ground: the replaced
    // lists flow through the real console's visibility refetch.
    await headless.loadFhp();
    expect(applied).toHaveLength(1);
    expect(applied[0]!.filters).toEqual([
      { mode: "plain", pattern: "from-preset", enabled: false },
    ]);
    expect(applied[0]!.highlights).toEqual([
      { mode: "plain", pattern: "h", enabled: true, color_index: 4, override_color: null },
    ]);
    const snap = headless.state() as unknown as {
      visibility: {
        filters: { pattern: string }[];
        pins: { pattern: string }[];
        highlights: { colorIndex: number }[];
      };
    };
    expect(snap.visibility.filters.map((f) => f.pattern)).toEqual(["from-preset"]);
    expect(snap.visibility.pins.map((p) => p.pattern)).toEqual(["pin1"]);
    expect(snap.visibility.highlights.map((h) => h.colorIndex)).toEqual([4]);
  });
});

// ---- §7 time ranges (design 2026-12-03): the text RPC drives the real
// console end-to-end — :t add, toggle off, :rmt clear, invalid surface ----

describe("headless time-range flow (§7, spec 2026-12-03)", () => {
  /** RAW stub with a real-shaped in-memory time-range model. Rows sit
   *  500 ms apart from 10:10:00.000, so the FR2 range `10.10.10 -
   *  10.10.12` covers exactly ms-of-day [36_610_000, 36_612_999] → rows
   *  21..26 (6 of 40). The stub parser mirrors the core's FR2/FR3 rules
   *  (timerange.rs): separators, bucket expansion, canonical rendering
   *  with the en-dash and the ":t " prefix added at the DTO boundary. */
  function timeScenario() {
    const ROWS = 40;
    const msOfDay = (line: number): number => 36_600_000 + (line - 1) * 500;
    type ModelRange = {
      id: number;
      command: string;
      enabled: boolean;
      from: number | null;
      to: number | null;
    };
    const time_ranges: ModelRange[] = [];
    const fmt = (ms: number): string =>
      `${String(Math.floor(ms / 3_600_000)).padStart(2, "0")}:${String(
        Math.floor(ms / 60_000) % 60,
      ).padStart(2, "0")}:${String(Math.floor(ms / 1_000) % 60).padStart(2, "0")}.${String(
        ms % 1_000,
      ).padStart(3, "0")}`;
    /** Core FR2/FR3 mirror: parse → {from, to, text} or throws the Err
     *  string (the Tauri invoke rejects with the same string). */
    const parseTimeRange = (raw: string): { from: number | null; to: number | null; text: string } => {
      const compacted = raw.replaceAll(" ", "");
      const parts = compacted.split("-");
      const [a, b] = parts.length === 1 ? [parts[0]!, parts[0]!] : [parts[0]!, parts[1]!];
      const bounds = (piece: string): [number, number] | null => {
        if (piece === "") return null;
        const segs = piece.split(/[:.]/);
        if (segs.length > 4) throw `too many segments in "${piece}"`;
        const vals = segs.map((seg) => {
          if (seg === "" || !/^\d+$/.test(seg)) throw `segment of "${piece}" is not a number`;
          return Number(seg);
        });
        const [h, m, sec, frac] = [vals[0] ?? 0, vals[1] ?? 0, vals[2] ?? 0, vals[3] ?? 0];
        if (h > 23 || m > 59 || sec > 59) throw `value out of range in "${piece}"`;
        const ms =
          segs.length === 4
            ? frac * 10 ** (3 - segs[3]!.length)
            : 0;
        if (segs.length === 4 && segs[3]!.length > 3)
          throw `milliseconds of "${piece}" exceed display precision`;
        const base = h * 3_600_000 + m * 60_000 + sec * 1_000 + ms;
        const span = [3_599_999, 59_999, 999, 0][segs.length - 1]!;
        return [base, base + span];
      };
      const fa = bounds(a);
      const fb = bounds(b);
      if (fa === null && fb === null) throw "no operands";
      if (fa !== null && fb !== null && fa[0] > fb[0]) throw "upper time bound precedes lower bound";
      const en = "–";
      const text =
        fa !== null && fb !== null
          ? `${fmt(fa[0])}${en}${fmt(fb[1])}`
          : fb !== null
            ? `start${en}${fmt(fb[1])}`
            : `${fmt(fa![0])}${en}EOF`;
      return { from: fa?.[0] ?? null, to: fb?.[1] ?? null, text };
    };
    const visible = (): number => {
      const active = time_ranges.filter((t) => t.enabled);
      if (active.length === 0) return ROWS;
      return Array.from({ length: ROWS }, (_, i) => msOfDay(i + 1)).filter((ms) =>
        active.some((t) => (t.from === null || ms >= t.from) && (t.to === null || ms <= t.to)),
      ).length;
    };
    const snapshot = (): VisibilitySnapshotDto => ({
      visible_count: visible(),
      levels: ["critical", "error", "warning", "msg", "debug", "trace"].map((level, i) => ({
        level, enabled: true, count: ROWS - i,
      })),
      filters: [],
      pins: [],
      time_ranges: time_ranges.map(({ id, command, enabled }) => ({ id, command, enabled })),
      categories_enabled: [],
      highlights: [],
    });
    const rangeCheck = (id: number): ModelRange => {
      if (!Number.isInteger(id) || id < 0 || id >= time_ranges.length) {
        throw `time_ranges: id ${id} out of range`;
      }
      return time_ranges[id]!;
    };
    return {
      stub: {
        pickFile: async () => null,
        loadFile: async () => ({
          format: "plain", line_count: ROWS, size_bytes: 1024, categories: [], levels: [], load_ms: 0,
        }),
        getRows: async (offset: number, limit: number) =>
          Array.from({ length: ROWS }, (_, i) => rawRow(i + 1)).slice(offset, offset + limit),
        addTimeRange: async (raw: string) => {
          const r = parseTimeRange(raw);
          time_ranges.push({
            id: time_ranges.length, command: `:t ${r.text}`, enabled: true,
            from: r.from, to: r.to,
          });
          return null;
        },
        setTimeRangeEnabled: async (id: number, on: boolean) => {
          rangeCheck(id).enabled = on;
          return null;
        },
        removeTimeRange: async (id: number) => {
          rangeCheck(id);
          time_ranges.splice(id, 1);
          time_ranges.forEach((t, i) => { t.id = i; });
          return null;
        },
        clearTimeRanges: async () => {
          time_ranges.length = 0;
          return null;
        },
        visibilitySnapshot: async () => snapshot(),
        transitionFrame: async () => {
          throw new Error("no transitions in this scenario");
        },
        addFilter: async () => null,
        setFilterEnabled: async () => null,
        removeFilter: async () => null,
        addPin: async () => null,
        setPinEnabled: async () => null,
        removePin: async () => null,
        clearPins: async () => null,
        clearFilters: async () => null,
        setLevelEnabled: async () => null,
        setCategoryEnabled: async () => null,
        setCategoriesBulk: async () => null,
        searchVisible: async () => ({ total: 0, positions: [] }),
      } satisfies Partial<RawIpc> & Record<string, unknown> as unknown as RawIpc,
    };
  }

  it(":t add narrows the snapshot with the canonical command; toggle off restores; :rmt empties; :t 99.99 surfaces an error", async () => {
    const { stub } = timeScenario();
    (window as unknown as Record<string, unknown>).__ipcStub = stub;
    vi.resetModules();
    const { installHeadlessConsole } = await import("./headless");
    installHeadlessConsole();
    const headless = (window as unknown as Record<string, unknown>)
      .__headless as Headless;

    await headless.load("/tmp/log.txt");
    const full = headless.state().visibility!;
    expect(full.visibleCount).toBe(40);
    expect(full.timeRanges).toEqual([]);

    // ---- add: the flexible operand goes to the backend VERBATIM, the
    // canonical ":t …" string comes back in the snapshot (FR3) ----
    await headless.executeCommand(":t 10.10.10 - 10.10.12");
    const narrowed = headless.state();
    expect(narrowed.visibility!.visibleCount).toBe(6);
    expect(narrowed.visibility!.timeRanges).toEqual([
      { id: 0, command: ":t 10:10:10.000–10:10:12.999", enabled: true },
    ]);
    // No error on the success path.
    expect(narrowed.error).toBeNull();

    // ---- toggle off: the range stops filtering, the count restores ----
    await headless.toggleTimeRange(0, false);
    const off = headless.state();
    expect(off.visibility!.visibleCount).toBe(40);
    expect(off.visibility!.timeRanges).toEqual([
      { id: 0, command: ":t 10:10:10.000–10:10:12.999", enabled: false },
    ]);

    // ---- toggle back on: narrowing applies again (symmetry) ----
    await headless.toggleTimeRange(0, true);
    expect(headless.state().visibility!.visibleCount).toBe(6);

    // ---- :rmt clears the area wholesale; the list is empty ----
    await headless.executeCommand(":rmt");
    const cleared = headless.state();
    expect(cleared.visibility!.timeRanges).toEqual([]);
    expect(cleared.visibility!.visibleCount).toBe(40);
    expect(cleared.error).toBeNull();

    // ---- invalid operand: the backend Err surfaces through the error
    // channel, NOTHING was sent before it and the list is unchanged ----
    await headless.executeCommand(":t 99.99");
    const failed = headless.state();
    expect(failed.error).toBe('value out of range in "99.99"');
    expect(failed.visibility!.timeRanges).toEqual([]);
    expect(failed.visibility!.visibleCount).toBe(40);
  });

  it("removeTimeRange(0) deletes one of two ranges — ids shift down, the visible count follows", async () => {
    const { stub } = timeScenario();
    (window as unknown as Record<string, unknown>).__ipcStub = stub;
    vi.resetModules();
    const { installHeadlessConsole } = await import("./headless");
    installHeadlessConsole();
    const headless = (window as unknown as Record<string, unknown>)
      .__headless as Headless;

    await headless.load("/tmp/log.txt");

    // Two ranges: [36_610_000 .. 36_612_999] → rows 21..26 and
    // [36_615_000 .. 36_617_999] → rows 31..36 (6 rows each, disjoint).
    await headless.executeCommand(":t 10.10.10 - 10.10.12");
    await headless.executeCommand(":t 10.10.15 - 10.10.17");
    const before = headless.state();
    expect(before.visibility!.timeRanges).toEqual([
      { id: 0, command: ":t 10:10:10.000–10:10:12.999", enabled: true },
      { id: 1, command: ":t 10:10:15.000–10:10:17.999", enabled: true },
    ]);
    expect(before.visibility!.visibleCount).toBe(12);
    expect(before.error).toBeNull();

    // ---- removal is by id; the survivor re-numbers to 0 and the
    // visible count narrows to the remaining range alone ----
    await headless.removeTimeRange(0);
    const after = headless.state();
    expect(after.visibility!.timeRanges).toEqual([
      { id: 0, command: ":t 10:10:15.000–10:10:17.999", enabled: true },
    ]);
    expect(after.visibility!.visibleCount).toBe(6);
    expect(after.error).toBeNull();
  });
});
