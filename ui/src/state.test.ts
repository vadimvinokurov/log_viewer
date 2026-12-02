import { describe, expect, it } from "vitest";
import {
  appReducer,
  clampPanelWidth,
  defaultExpanded,
  expandedForToggleAll,
  fileTitle,
  formatBytes,
  initialPanelState,
  levelBarState,
  PANEL_TABS,
  type AppState,
  type VisibilityState,
  initialAppState,
} from "./state";

describe("fileTitle (native window title, 2026-11-25 owner decision)", () => {
  it("shows the file name and the humanized size", () => {
    expect(fileTitle("log.txt", 183_000_000)).toBe("log.txt · 183 MB");
    expect(fileTitle("service-2024-06-01.log", 883_091_968)).toBe(
      "service-2024-06-01.log · 883 MB",
    );
  });
});

describe("formatBytes (file slot «name · size» per UI design)", () => {
  it("keeps small files in bytes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
  });

  it("rounds KB/MB to whole units (decimal, like the mock «842 MB»)", () => {
    expect(formatBytes(1_500)).toBe("2 KB");
    expect(formatBytes(685_000)).toBe("685 KB");
    expect(formatBytes(883_091_968)).toBe("883 MB");
  });

  it("switches to GB with one decimal", () => {
    expect(formatBytes(1_294_000_000)).toBe("1.3 GB");
  });
});

function loadedState(): AppState {
  return appReducer(initialAppState(), {
    kind: "load-success",
    load: { format: "plain", lineCount: 2, categories: [], levels: [], loadMs: 5, sizeBytes: 883 },
    fileName: "log.txt",
  });
}

/** Snapshot in the fixed §11 level order, as the backend guarantees it. */
export function snapshot(overrides: Partial<VisibilityState> = {}): VisibilityState {
  return {
    visibleCount: 12,
    levels: [
      { level: "critical", enabled: true, count: 1 },
      { level: "error", enabled: true, count: 2 },
      { level: "warning", enabled: true, count: 3 },
      { level: "msg", enabled: true, count: 4 },
      { level: "debug", enabled: true, count: 1 },
      { level: "trace", enabled: true, count: 1 },
    ],
    filters: [{ id: 0, mode: "plain", pattern: "timeout", enabled: true }],
    pins: [],
    highlights: [],
    timeRanges: [],
    categoriesEnabled: ["app/db"],
    ...overrides,
  };
}

describe("open/load pipeline (n4y.2, §2)", () => {
  it("starts empty with no error and no loading flag", () => {
    const s = initialAppState();
    expect(s.screen).toBe("empty");
    expect(s.error).toBeNull();
    expect(s.loadingFile).toBeNull();
  });

  it("load-request remembers the file and shows a loading screen", () => {
    const s = appReducer(initialAppState(), {
      kind: "load-request",
      path: "/tmp/log.txt",
    });
    expect(s.screen).toBe("empty-loading");
    expect(s.loadingFile).toBe("/tmp/log.txt");
  });

  it("load-success switches to loaded and clears the loading flag", () => {
    const s = appReducer(
      appReducer(initialAppState(), { kind: "load-request", path: "/tmp/log.txt" }),
      {
        kind: "load-success",
        load: { format: "plain", lineCount: 2, categories: [], levels: [], loadMs: 5, sizeBytes: 883 },
        fileName: "log.txt",
      },
    );
    expect(s.screen).toBe("loaded");
    expect(s.file?.name).toBe("log.txt");
    expect(s.file?.load.lineCount).toBe(2);
    expect(s.loadingFile).toBeNull();
  });

  it("load-error shows the message and does not lose the empty screen", () => {
    const s = appReducer(
      appReducer(initialAppState(), { kind: "load-request", path: "/missing" }),
      { kind: "load-error", message: "cannot open /missing" },
    );
    expect(s.screen).toBe("empty");
    expect(s.error).toBe("cannot open /missing");
    expect(s.loadingFile).toBeNull();
    expect(s.file).toBeNull();
  });

  it("an error after a successful load keeps the previous file (no data loss, §2)", () => {
    const s = appReducer(loadedState(), {
      kind: "load-error",
      message: "boom",
    });
    expect(s.error).toBe("boom");
    expect(s.screen).toBe("loaded");
    expect(s.file).not.toBeNull();
  });

  it("remember-dialog-dir stores the last opened directory", () => {
    const s = appReducer(initialAppState(), {
      kind: "remember-dialog-dir",
      dir: "/tmp/logs",
    });
    expect(s.lastDir).toBe("/tmp/logs");
  });

  it("new load request clears the previous error, not the loaded file (§2)", () => {
    const failing = appReducer(loadedState(), { kind: "load-error", message: "boom" });
    const s = appReducer(failing, { kind: "load-request", path: "/next.txt" });
    expect(s.error).toBeNull();
    expect(s.file).not.toBeNull();
    // §2: current content stays visible until the new result is applied.
    expect(s.screen).toBe("loaded");
    expect(s.loadingFile).toBe("/next.txt");
  });
});

describe("row selection state (§4, qt7.2)", () => {
  const base = { format: "plain", lineCount: 20, categories: [], levels: [], loadMs: 5, sizeBytes: 883 };

  it("starts with an empty selection", () => {
    expect(initialAppState().selection).toEqual({ selected: [], anchor: null });
  });

  it("click selects one row and sets the anchor", () => {
    const s = appReducer(loadedState(), { kind: "selection-click", index: 4 });
    expect(s.selection).toEqual({ selected: [4], anchor: 4 });
  });

  it("toggle adds and removes a row, replacing the anchor each time", () => {
    const s0 = appReducer(loadedState(), { kind: "selection-toggle", index: 3 });
    const s1 = appReducer(s0, { kind: "selection-toggle", index: 7 });
    expect(s1.selection.selected).toEqual([3, 7]);
    expect(s1.selection.anchor).toBe(7);
    const s2 = appReducer(s1, { kind: "selection-toggle", index: 3 });
    expect(s2.selection.selected).toEqual([7]);
    expect(s2.selection.anchor).toBe(3);
  });

  it("range extends from the anchor and keeps the anchor", () => {
    const s0 = appReducer(loadedState(), { kind: "selection-click", index: 3 });
    const s1 = appReducer(s0, { kind: "selection-range", index: 7 });
    expect(s1.selection.selected).toEqual([3, 4, 5, 6, 7]);
    expect(s1.selection.anchor).toBe(3);
  });

  it("load-success resets the selection: indexes are per file", () => {
    const s0 = appReducer(loadedState(), { kind: "selection-click", index: 4 });
    const s1 = appReducer(s0, { kind: "load-request", path: "/next.txt" });
    expect(s1.selection).toEqual({ selected: [], anchor: null });
    const s2 = appReducer(s1, {
      kind: "load-success",
      load: { ...base, lineCount: 100 },
      fileName: "next.txt",
    });
    expect(s2.selection).toEqual({ selected: [], anchor: null });
  });
});


describe("transition slice (spec 2026-12-01-transition-frame)", () => {
  it("transition installs the snapshot, remapped selection and the frame under one epoch bump", () => {
    const s0 = appReducer(initialAppState(), { kind: "visibility", snapshot: snapshot() });
    const frame = {
      snapshot: snapshot({ visibleCount: 9 }),
      window: { anchorIndex: 7, windowStart: 3, rows: [], selection: [4, 7] },
    };
    const s1 = appReducer(s0, { kind: "transition", snapshot: frame.snapshot, frame });
    expect(s1.visibilityEpoch).toBe(2);
    expect(s1.visibility?.visibleCount).toBe(9);
    expect(s1.selection).toEqual({ selected: [4, 7], anchor: 7 });
    expect(s1.transition).toEqual({ epoch: 2, frame });
  });

  it("transition without a window keeps the selection", () => {
    const frame = { snapshot: snapshot(), window: null };
    const s1 = appReducer(initialAppState(), { kind: "transition", snapshot: frame.snapshot, frame });
    expect(s1.visibilityEpoch).toBe(1);
    expect(s1.selection).toEqual({ selected: [], anchor: null });
  });

  it("load-success nulls the transition slice (a new file paints streaming)", () => {
    const frame = { snapshot: snapshot(), window: null };
    const s0 = appReducer(initialAppState(), { kind: "transition", snapshot: frame.snapshot, frame });
    expect(s0.transition).not.toBeNull();
    const s1 = appReducer(s0, {
      kind: "load-success",
      load: { format: "plain", lineCount: 2, categories: [], levels: [], loadMs: 5, sizeBytes: 883 },
      fileName: "other.log",
    });
    expect(s1.transition).toBeNull();
    // The file epoch reset still applies on top.
    expect(s1.fileEpoch).toBe(1);
  });

  it("the visibility fallback bump nulls the transition slice", () => {
    const frame = { snapshot: snapshot(), window: null };
    const s0 = appReducer(initialAppState(), { kind: "transition", snapshot: frame.snapshot, frame });
    expect(s0.transition).not.toBeNull();
    const s1 = appReducer(s0, { kind: "visibility", snapshot: snapshot() });
    expect(s1.visibilityEpoch).toBe(2);
    expect(s1.transition).toBeNull();
  });
});
describe("visibility state (§7, dsq.3)", () => {
  it("starts with no visibility snapshot and zero epochs", () => {
    const s = initialAppState();
    expect(s.visibility).toBeNull();
    expect(s.visibilityEpoch).toBe(0);
    expect(s.fileEpoch).toBe(0);
  });

  it("visibility event stores the snapshot and bumps the visibility epoch", () => {
    const s0 = appReducer(initialAppState(), { kind: "visibility", snapshot: snapshot() });
    expect(s0.visibility).toEqual(snapshot());
    expect(s0.visibilityEpoch).toBe(1);
    expect(s0.fileEpoch).toBe(0);
    const s1 = appReducer(s0, {
      kind: "visibility",
      snapshot: snapshot({ visibleCount: 5 }),
    });
    expect(s1.visibility?.visibleCount).toBe(5);
    expect(s1.visibilityEpoch).toBe(2);
  });

  it("visibility events keep the selection untouched (qt7.3 owns remapping)", () => {
    const s0 = appReducer(loadedState(), { kind: "selection-click", index: 4 });
    const s1 = appReducer(s0, { kind: "visibility", snapshot: snapshot() });
    expect(s1.selection).toEqual(s0.selection);
    expect(s1.selection.selected).toEqual([4]);
  });

  it("the visibility snapshot carries the time-range list verbatim (design 2026-12-03)", () => {
    const ranges = [{ id: 0, command: ":t 10:10:00.000–10:10:59.999", enabled: true }];
    const s = appReducer(initialAppState(), {
      kind: "visibility",
      snapshot: snapshot({ timeRanges: ranges }),
    });
    expect(s.visibility?.timeRanges).toEqual(ranges);
  });

  it("load-success resets visibility and bumps the file epoch", () => {
    const s0 = appReducer(initialAppState(), { kind: "visibility", snapshot: snapshot() });
    const s1 = appReducer(s0, { kind: "load-request", path: "/next.txt" });
    const s2 = appReducer(s1, {
      kind: "load-success",
      load: { format: "plain", lineCount: 100, categories: [], levels: [], loadMs: 5, sizeBytes: 883 },
      fileName: "next.txt",
    });
    expect(s2.visibility).toBeNull();
    expect(s2.fileEpoch).toBe(1);
    expect(s2.visibilityEpoch).toBe(1); // unchanged: no fresh snapshot yet
  });

  it("selection events bump neither epoch", () => {
    const s = appReducer(loadedState(), { kind: "selection-toggle", index: 1 });
    expect(s.visibilityEpoch).toBe(0);
    expect(s.fileEpoch).toBe(1);
  });
});

describe("levelBarState (§11 mapping)", () => {
  it("returns null while no snapshot is known (empty bar state)", () => {
    expect(levelBarState(null)).toBeNull();
  });

  it("maps the fixed-order levels to counts and enabled flags", () => {
    const bar = levelBarState(
      snapshot({
        levels: [
          { level: "critical", enabled: true, count: 7 },
          { level: "error", enabled: true, count: 96 },
          { level: "warning", enabled: true, count: 1000 },
          { level: "msg", enabled: true, count: 24000 },
          { level: "debug", enabled: false, count: 405 },
          { level: "trace", enabled: true, count: 681 },
        ],
      }),
    );
    expect(bar).not.toBeNull();
    expect(bar?.counts).toEqual({
      critical: 7,
      error: 96,
      warning: 1000,
      msg: 24000,
      debug: 405,
      trace: 681,
    });
    expect(bar?.enabled).toEqual({
      critical: true,
      error: true,
      warning: true,
      msg: true,
      debug: false,
      trace: true,
    });
  });

  it("spec interpretation: a level missing from the snapshot counts 0 and stays enabled", () => {
    const bar = levelBarState(
      snapshot({
        levels: [
          { level: "msg", enabled: true, count: 12 },
          { level: "error", enabled: false, count: 3 },
        ],
      }),
    );
    expect(bar?.counts.critical).toBe(0);
    expect(bar?.counts.msg).toBe(12);
    expect(bar?.counts.trace).toBe(0);
    expect(bar?.enabled.error).toBe(false);
    expect(bar?.enabled.trace).toBe(true);
  });
});

describe("side panel slice (rhl.2, §10.1)", () => {
  it("panel defaults: open, categories tab, 280 px, empty search, nothing expanded", () => {
    const p = initialPanelState();
    expect(p).toEqual({ open: true, tab: "categories", width: 280, search: "", expanded: [] });
  });

  it("panel-toggle flips open without touching the rest", () => {
    const s0 = appReducer(initialAppState(), { kind: "panel-toggle" });
    expect(s0.panel.open).toBe(false);
    const s1 = appReducer(s0, { kind: "panel-toggle" });
    expect(s1.panel.open).toBe(true);
    // Ctrl+B only toggles: tab, width, search, expansion survive.
    expect(s1.panel.tab).toBe("categories");
    expect(s1.panel.width).toBe(280);
  });

  it("panel-tab switches the active tab", () => {
    const s = appReducer(initialAppState(), { kind: "panel-tab", tab: "filters" });
    expect(s.panel.tab).toBe("filters");
  });

  it("'time' joins PANEL_TABS and the panel-tab event accepts it (design 2026-12-03)", () => {
    expect(PANEL_TABS).toContain("time");
    const s = appReducer(initialAppState(), { kind: "panel-tab", tab: "time" });
    expect(s.panel.tab).toBe("time");
  });

  it("panel-width clamps into the 180-480 px band (splitter drag bounds)", () => {
    expect(appReducer(initialAppState(), { kind: "panel-width", width: 50 }).panel.width).toBe(180);
    expect(appReducer(initialAppState(), { kind: "panel-width", width: 900 }).panel.width).toBe(480);
    expect(appReducer(initialAppState(), { kind: "panel-width", width: 300 }).panel.width).toBe(300);
  });

  it("clampPanelWidth is the pure clamp used by the reducer", () => {
    expect(clampPanelWidth(0)).toBe(180);
    expect(clampPanelWidth(200)).toBe(200);
    expect(clampPanelWidth(10000)).toBe(480);
  });

  it("panel-search stores the query verbatim", () => {
    const s = appReducer(initialAppState(), { kind: "panel-search", query: "db" });
    expect(s.panel.search).toBe("db");
  });

  it("panel-expansion-toggle adds and removes one path", () => {
    const s0 = appReducer(initialAppState(), { kind: "panel-expansion-toggle", path: "app" });
    expect(s0.panel.expanded).toEqual(["app"]);
    const s1 = appReducer(s0, { kind: "panel-expansion-toggle", path: "db" });
    expect(s1.panel.expanded).toEqual(["app", "db"]);
    const s2 = appReducer(s1, { kind: "panel-expansion-toggle", path: "app" });
    expect(s2.panel.expanded).toEqual(["db"]);
  });

  it("load-success resets expansion: collapsed start — only the All root expanded (owner request 2026-11-25)", () => {
    const s = loadedWithCategories({ categories: [
      { path: "app/main/db" },
      { path: "app/harness" },
      { path: "db/pool" },
      { path: "uncategorized" },
    ] });
    expect(s.panel.expanded).toEqual([""]);
    expect(s.panel.open).toBe(true);
    expect(s.panel.tab).toBe("categories");
  });

  it("expansion survives every rebuild except file reload", () => {
    const s0 = appReducer(initialAppState(), {
      kind: "panel-expansion-toggle",
      path: "app/main",
    });
    const loaded = appReducer(s0, {
      kind: "load-success",
      load: { format: "plain", lineCount: 0, categories: [], levels: [], loadMs: 1, sizeBytes: 883 },
      fileName: "x.log",
    });
    // file reload resets expansion
    expect(loaded.panel.expanded).toEqual([]);
    const expandedAgain = appReducer(loaded, { kind: "panel-expansion-toggle", path: "app" });
    const s1 = appReducer(expandedAgain, { kind: "visibility", snapshot: snapshot() });
    // visibility rebuild keeps it
    expect(s1.panel.expanded).toEqual(["app"]);
  });

  it("defaultExpanded: start collapsed — only the All root expands, top-level rows collapsed (owner request 2026-11-25)", () => {
    const flat = [
      { path: "app" },
      { path: "app/main/db" },
      { path: "db/pool" },
      { path: "uncategorized" },
    ];
    expect(defaultExpanded(flat)).toEqual([""]);
    // an empty file keeps the empty set
    expect(defaultExpanded([])).toEqual([]);
  });

  it("expandedForToggleAll: expand installs every tree path incl. prefix paths", () => {
    const flat = [
      { path: "app/main/db" },
      { path: "db/pool" },
    ];
    expect(expandedForToggleAll(flat, true)).toEqual([
      "", "app", "app/main", "app/main/db", "db", "db/pool",
    ]);
  });

  it("expandedForToggleAll: collapse closes everything except the All root (2026-11-25 owner decision: All row plus collapsed root rows stay visible)", () => {
    const flat = [
      { path: "app/main/db" },
      { path: "app/main/config/runtime" },
      { path: "db/pool" },
      { path: "uncategorized" },
    ];
    expect(expandedForToggleAll(flat, false)).toEqual([""]);
    expect(expandedForToggleAll([], false)).toEqual([]);
  });
});

function loadedWithCategories(overrides: { categories?: { path: string }[] } = {}): AppState {
  return appReducer(initialAppState(), {
    kind: "load-success",
    load: {
      format: "plain",
      lineCount: 2,
      categories: overrides.categories ?? [],
      levels: [],
      loadMs: 5,
      sizeBytes: 883,
    },
    fileName: "log.txt",
  });
}

describe("search slice (bead 2wu.1, §8)", () => {
  it("open/close are pure flags; reopening keeps mode, query and positions", () => {
    let s = appReducer(initialAppState(), { kind: "search-open" });
    expect(s.search).toEqual({ open: true, mode: null, query: "", positions: [], current: null });
    s = appReducer(s, { kind: "search-mode", mode: "regex" });
    s = appReducer(s, { kind: "search-query", query: "timeout" });
    s = appReducer(s, { kind: "search-result", positions: [2, 5], current: 0 });
    s = appReducer(s, { kind: "search-close" });
    expect(s.search.open).toBe(false);
    expect(s.search.mode).toBe("regex");
    expect(s.search.query).toBe("timeout");
    expect(s.search.positions).toEqual([2, 5]);
    // §8 Esc-then-Ctrl+F: the panel reopens with the previous query.
    s = appReducer(s, { kind: "search-open" });
    expect(s.search.mode).toBe("regex");
    expect(s.search.query).toBe("timeout");
  });

  it("search-result replaces positions and the current index", () => {
    let s = appReducer(initialAppState(), { kind: "search-result", positions: [7], current: 0 });
    expect(s.search.positions).toEqual([7]);
    expect(s.search.current).toBe(0);
    s = appReducer(s, { kind: "search-result", positions: [], current: null });
    expect(s.search.positions).toEqual([]);
    expect(s.search.current).toBeNull();
  });

  it("search-current moves the current match without touching positions", () => {
    let s = appReducer(initialAppState(), { kind: "search-result", positions: [1, 4, 9], current: 0 });
    s = appReducer(s, { kind: "search-current", current: 2 });
    expect(s.search.positions).toEqual([1, 4, 9]);
    expect(s.search.current).toBe(2);
  });
});

describe("column-widths slice (design 2026-11-25-column-resize)", () => {
  it("starts at the §4 defaults", () => {
    expect(initialAppState().columnWidths).toEqual({
      line: 50,
      time: 110,
      category: 150,
      message: 600,
    });
  });

  it("column-set clamps to the floor and leaves the other keys alone", () => {
    let s = appReducer(initialAppState(), { kind: "column-set", key: "time", width: -3 });
    expect(s.columnWidths.time).toBe(20);
    expect(s.columnWidths.line).toBe(50);
    expect(s.columnWidths.message).toBe(600);
    s = appReducer(s, { kind: "column-set", key: "category", width: 9999 });
    expect(s.columnWidths.category).toBe(9999);
    expect(s.columnWidths.time).toBe(20);
  });

  it("column-reset puts the key back to its §4 default", () => {
    let s = appReducer(initialAppState(), { kind: "column-set", key: "line", width: 700 });
    s = appReducer(s, { kind: "column-reset", key: "line" });
    expect(s.columnWidths.line).toBe(50);
  });

  it("column-load replaces the whole object (startup seed, already-normalized)", () => {
    const s = appReducer(initialAppState(), {
      kind: "column-load",
      widths: { line: 60, time: 120, category: 160, message: 620 },
    });
    expect(s.columnWidths).toEqual({ line: 60, time: 120, category: 160, message: 620 });
  });
});
