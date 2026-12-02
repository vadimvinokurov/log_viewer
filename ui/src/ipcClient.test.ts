//! ipcClient tests (dsq.3): a stub mirroring the RAW IPC shapes
//! (fixed RAW IPC contract) drives the adapter; the UI must see
//! normalized camelCase shapes and nothing else (single normalization point).

import { afterEach, describe, expect, it } from "vitest";
import { ipc, type RawIpc } from "./ipcClient";
import type { SearchMatches, VisibilityState } from "./state";

const STUB_KEY = "__ipcStub";
type StubTarget = { [STUB_KEY]?: RawIpc };

const RAW_SNAPSHOT = {
  visible_count: 4213,
  levels: [
    { level: "critical", enabled: true, count: 1 },
    { level: "error", enabled: true, count: 240 },
    { level: "warning", enabled: false, count: 500 },
    { level: "msg", enabled: true, count: 3200 },
    { level: "debug", enabled: true, count: 270 },
    { level: "trace", enabled: true, count: 2 },
  ],
  filters: [
    { id: 0, mode: "plain", pattern: '"timeout"', enabled: true },
    { id: 1, mode: "regex", pattern: "^retry", enabled: false },
  ],
  pins: [{ id: 0, mode: "lineno", pattern: "12034", enabled: true }],
  time_ranges: [{ id: 1, command: ":t 10:10:00.000–10:10:59.999", enabled: true }],
  categories_enabled: ["app/main/db", "app"],
  highlights: [
    { id: 0, mode: "plain", pattern: "timeout", enabled: true, color_index: 0, override_color: null },
    { id: 1, mode: "lineno", pattern: "42", enabled: false, color_index: 5, override_color: "#00aabb" },
  ],
};

function installStub(stub: RawIpc): void {
  (window as unknown as StubTarget)[STUB_KEY] = stub;
}

function removeStub(): void {
  delete (window as unknown as StubTarget)[STUB_KEY];
}

afterEach(removeStub);

describe("loadFile normalization", () => {
  it("normalizes the LoadResult, including the byte size for the file slot", async () => {
    installStub({
      ...emptyRaw(),
      loadFile: async () => ({
        format: "plain",
        line_count: 1_294_246,
        size_bytes: 883_091_968,
        categories: [],
        levels: [],
        load_ms: 685,
      }),
    });
    const result = await ipc().loadFile("service.log");
    expect(result).toEqual({
      format: "plain",
      lineCount: 1_294_246,
      sizeBytes: 883_091_968,
      categories: [],
      levels: [],
      loadMs: 685,
    });
  });
});


describe("transitionFrame normalization (spec 2026-12-01-transition-frame)", () => {
  it("normalizes the RAW frame to camelCase and JS-index spans, one shot", async () => {
    // "тайм" is 4 non-ASCII chars = 8 UTF-8 bytes; the raw span points at
    // byte 9 inside "timeout here" -> JS index 5.
    installStub({
      ...emptyRaw(),
      transitionFrame: async () => ({
        snapshot: RAW_SNAPSHOT,
        window: {
          anchor_index: 42,
          window_start: 10,
          rows: [
            {
              line_no: 11,
              time_display: "12:00:00.000",
              category: "app",
              level: "msg",
              message: "таймout here",
              raw: "raw",
              spans: [{ start: 9, len: 6, color_index: 1, override_color: null }],
            },
          ],
          selection: [5, 9],
        },
      }),
    });
    const frame = await ipc().transitionFrame({
      first: { line: 11, offset_rows: 0 },
      pivot: null,
      viewport_rows: 20,
      overscan_rows: 150,
      selected_lines: [1, 2],
    });
    expect(frame.snapshot.visibleCount).toBe(4213);
    expect(frame.snapshot.categoriesEnabled).toEqual(["app/main/db", "app"]);
    expect(frame.window).not.toBeNull();
    expect(frame.window!.anchorIndex).toBe(42);
    expect(frame.window!.windowStart).toBe(10);
    expect(frame.window!.rows[0].spans).toEqual([
      { start: 5, len: 6, color_index: 1, override_color: null },
    ]);
    expect(frame.window!.selection).toEqual([5, 9]);
  });

  it("passes a null window through (no capture => nothing installs)", async () => {
    installStub({
      ...emptyRaw(),
      transitionFrame: async () => ({ snapshot: RAW_SNAPSHOT, window: null }),
    });
    const frame = await ipc().transitionFrame({
      first: null,
      pivot: null,
      viewport_rows: 20,
      overscan_rows: 150,
      selected_lines: [],
    });
    expect(frame.snapshot.visibleCount).toBe(4213);
    expect(frame.window).toBeNull();
  });
});

describe("visibilitySnapshot normalization", () => {
  it("renames the RAW fields to the camelCase UI shape", async () => {
    installStub({ ...emptyRaw(), visibilitySnapshot: async () => RAW_SNAPSHOT });
    const snap = await ipc().visibilitySnapshot();
    expect(snap.visibleCount).toBe(4213);
    expect(snap.categoriesEnabled).toEqual(["app/main/db", "app"]);
    expect(snap.levels).toEqual(RAW_SNAPSHOT.levels);
  });

  it("maps filters/pins to FilterItem with the typed FilterMode", async () => {
    installStub({ ...emptyRaw(), visibilitySnapshot: async () => RAW_SNAPSHOT });
    const snap = await ipc().visibilitySnapshot();
    expect(snap.filters).toEqual([
      { id: 0, mode: "plain", pattern: '"timeout"', enabled: true },
      { id: 1, mode: "regex", pattern: "^retry", enabled: false },
    ]);
    expect(snap.pins).toEqual([{ id: 0, mode: "lineno", pattern: "12034", enabled: true }]);
  });

  it("spec interpretation: an unknown mode string falls back to plain (the backend rejects it at add_filter time)", async () => {
    installStub({
      ...emptyRaw(),
      visibilitySnapshot: async () => ({
        ...RAW_SNAPSHOT,
        filters: [{ id: 0, mode: "future-mode", pattern: "x", enabled: true }],
      }),
    });
    const snap = await ipc().visibilitySnapshot();
    expect(snap.filters[0]?.mode).toBe("plain");
    expect(snap.filters[0]?.pattern).toBe("x");
  });
});

describe("snapshot highlights normalization (exx.2, §9)", () => {
  it("maps the RAW HighlightDto entries to the camelCase HighlightItem shape", async () => {
    installStub({ ...emptyRaw(), visibilitySnapshot: async () => RAW_SNAPSHOT });
    const snap = await ipc().visibilitySnapshot();
    expect(snap.highlights).toEqual([
      { id: 0, mode: "plain", pattern: "timeout", enabled: true, colorIndex: 0, overrideColor: null },
      { id: 1, mode: "lineno", pattern: "42", enabled: false, colorIndex: 5, overrideColor: "#00aabb" },
    ]);
  });

  it("spec interpretation: an unknown highlight mode falls back to plain (like filters)", async () => {
    installStub({
      ...emptyRaw(),
      visibilitySnapshot: async () => ({
        ...RAW_SNAPSHOT,
        highlights: [{ id: 0, mode: "future-mode", pattern: "x", enabled: true, color_index: 3, override_color: null }],
      }),
    });
    const snap = await ipc().visibilitySnapshot();
    expect(snap.highlights[0]?.mode).toBe("plain");
  });

  it("a snapshot without highlights (stub-only runs) normalizes to an empty list", async () => {
    installStub({ ...emptyRaw(), visibilitySnapshot: async () => ({
      visible_count: 1, levels: [], filters: [], pins: [], time_ranges: [], categories_enabled: [],
      highlights: [],
    }) });
    const snap = await ipc().visibilitySnapshot();
    expect(snap.highlights).toEqual([]);
  });
});

describe("getRows span normalization (§9, bead exx.2)", () => {
  it("converts BYTE offsets to JS string indexes in one place: multi-byte message text", async () => {
    // "сообщение — 42 ok": the target "42" sits at char index 12, byte
    // offset 23 (9 кириллица chars * 2 bytes + 1 space + the 3-byte
    // em-dash + 1 space).
    installStub({
      ...emptyRaw(),
      getRows: async () => [
        {
          line_no: 1, time_display: "t", category: "c", level: "msg",
          message: "сообщение — 42 ok",
          raw: "raw",
          spans: [{ start: 23, len: 2, color_index: 0, override_color: null }],
        },
      ],
    });
    const [row] = await ipc().getRows(0, 1);
    expect(row?.message).toBe("сообщение — 42 ok");
    expect(row?.message.slice(12, 14)).toBe("42");
    expect(row?.spans).toEqual([{ start: 12, len: 2, color_index: 0, override_color: null }]);
  });

  it("ascii text keeps identical indexes; a span without message stays as-is", async () => {
    installStub({
      ...emptyRaw(),
      getRows: async () => [
        {
          line_no: 1, time_display: "t", category: "c", level: "msg",
          message: "Synthetic message 123",
          raw: "raw",
          spans: [{ start: 18, len: 3, color_index: 4, override_color: "#102030" }],
        },
      ],
    });
    const [row] = await ipc().getRows(0, 1);
    expect(row?.spans).toEqual([{ start: 18, len: 3, color_index: 4, override_color: "#102030" }]);
  });

  it("rows with an empty spans list stay untouched", async () => {
    installStub({
      ...emptyRaw(),
      getRows: async () => [
        { line_no: 1, time_display: "t", category: "c", level: "msg", message: "m", raw: "r", spans: [] },
      ],
    });
    const [row] = await ipc().getRows(0, 1);
    expect(row?.spans).toEqual([]);
  });
});

describe("highlight mutation pass-through (exx.2, §9)", () => {
  it("forwards the five RAW commands unchanged to the stub", async () => {
    const calls: { fn: string; args: unknown[] }[] = [];
    const rec = (fn: string) => async (...args: unknown[]) => {
      calls.push({ fn, args });
      return null;
    };
    installStub({
      ...emptyRaw(),
      addHighlight: (mode, pattern) => rec("addHighlight")(mode, pattern),
      setHighlightEnabled: (id, on) => rec("setHighlightEnabled")(id, on),
      setHighlightColor: (id, hex) => rec("setHighlightColor")(id, hex),
      removeHighlight: (id) => rec("removeHighlight")(id),
      clearHighlights: () => rec("clearHighlights")(),
    });
    const client = ipc();
    await expect(client.addHighlight("plain", "timeout")).resolves.toBeNull();
    await expect(client.setHighlightEnabled(0, false)).resolves.toBeNull();
    await expect(client.setHighlightColor(0, "#ff00ff")).resolves.toBeNull();
    await expect(client.setHighlightColor(0, null)).resolves.toBeNull();
    await expect(client.removeHighlight(0)).resolves.toBeNull();
    await expect(client.clearHighlights()).resolves.toBeNull();
    expect(calls).toEqual([
      { fn: "addHighlight", args: ["plain", "timeout"] },
      { fn: "setHighlightEnabled", args: [0, false] },
      { fn: "setHighlightColor", args: [0, "#ff00ff"] },
      { fn: "setHighlightColor", args: [0, null] },
      { fn: "removeHighlight", args: [0] },
      { fn: "clearHighlights", args: [] },
    ]);
  });
});

describe("snapshot shape guard (exx.2)", () => {
  it("the normalized VisibilityState carries the highlights list", async () => {
    installStub({ ...emptyRaw(), visibilitySnapshot: async () => RAW_SNAPSHOT });
    const snap: VisibilityState = await ipc().visibilitySnapshot();
    expect(snap.highlights).toHaveLength(2);
  });
});

describe("searchVisible (bead 2wu.1)", () => {
  it("passes the mode/pattern through and copies the DTO fields", async () => {
    const calls: { fn: string; args: unknown[] }[] = [];
    installStub({
      ...emptyRaw(),
      searchVisible: async (mode, pattern) => {
        calls.push({ fn: "searchVisible", args: [mode, pattern] });
        return { total: 2, positions: [3, 7] };
      },
    });
    const result = await ipc().searchVisible("regex", "^retry");
    expect(result).toEqual({ total: 2, positions: [3, 7] });
    expect(calls).toEqual([{ fn: "searchVisible", args: ["regex", "^retry"] }]);
  });

  it("an empty pattern resolves to the «0 of 0» shape from the backend", async () => {
    installStub({ ...emptyRaw(), searchVisible: async () => ({ total: 0, positions: [] }) });
    const result = await ipc().searchVisible("plain", "");
    expect(result).toEqual({ total: 0, positions: [] });
  });

  it("the normalized result is owned by the UI type, not the bindings alias", async () => {
    installStub({ ...emptyRaw(), searchVisible: async () => ({ total: 1, positions: [41] }) });
    const result: SearchMatches = await ipc().searchVisible("simple", "db");
    expect(result.positions).toEqual([41]);
  });
});

describe("mutation pass-through", () => {
  it("forwards arguments unchanged to the RAW commands and resolves null", async () => {
    const calls: { fn: string; args: unknown[] }[] = [];
    const rec = (fn: string) => async (...args: unknown[]) => {
      calls.push({ fn, args });
      return null;
    };
    installStub({
      ...emptyRaw(),
      addFilter: (mode, pattern) => rec("addFilter")(mode, pattern),
      setFilterEnabled: (id, on) => rec("setFilterEnabled")(id, on),
      removeFilter: (id) => rec("removeFilter")(id),
      addPin: (mode, pattern) => rec("addPin")(mode, pattern),
      setPinEnabled: (id, on) => rec("setPinEnabled")(id, on),
      removePin: (id) => rec("removePin")(id),
      clearPins: () => rec("clearPins")(),
      clearFilters: () => rec("clearFilters")(),
      setLevelEnabled: (level, on) => rec("setLevelEnabled")(level, on),
      setCategoryEnabled: (path, on) => rec("setCategoryEnabled")(path, on),
      setCategoriesBulk: (disable, enable) => rec("setCategoriesBulk")(disable, enable),
    });
    const client = ipc();
    await expect(client.addFilter("plain", "timeout")).resolves.toBeNull();
    await expect(client.setFilterEnabled(1, false)).resolves.toBeNull();
    await expect(client.removeFilter(0)).resolves.toBeNull();
    await expect(client.addPin("lineno", "5")).resolves.toBeNull();
    await expect(client.setPinEnabled(0, false)).resolves.toBeNull();
    await expect(client.removePin(0)).resolves.toBeNull();
    await expect(client.clearPins()).resolves.toBeNull();
    await expect(client.clearFilters()).resolves.toBeNull();
    await expect(client.setLevelEnabled("trace", false)).resolves.toBeNull();
    await expect(client.setCategoryEnabled("app/db", false)).resolves.toBeNull();
    await expect(client.setCategoriesBulk(["app/db"], ["app"])).resolves.toBeNull();
    expect(calls).toEqual([
      { fn: "addFilter", args: ["plain", "timeout"] },
      { fn: "setFilterEnabled", args: [1, false] },
      { fn: "removeFilter", args: [0] },
      { fn: "addPin", args: ["lineno", "5"] },
      { fn: "setPinEnabled", args: [0, false] },
      { fn: "removePin", args: [0] },
      { fn: "clearPins", args: [] },
      { fn: "clearFilters", args: [] },
      { fn: "setLevelEnabled", args: ["trace", false] },
      { fn: "setCategoryEnabled", args: ["app/db", false] },
      { fn: "setCategoriesBulk", args: [["app/db"], ["app"]] },
    ]);
  });
});

describe("time-range snapshot normalization (design 2026-12-03)", () => {
  it("maps the RAW time_ranges entries into the camelCase timeRanges list, unchanged values", async () => {
    installStub({ ...emptyRaw(), visibilitySnapshot: async () => RAW_SNAPSHOT });
    const snap = await ipc().visibilitySnapshot();
    // id/command/enabled pass through VERBATIM (the UI never parses or
    // renormalizes the time text; the command carries the ":t " prefix;
    // ids are 0-based per the filters/pins convention).
    expect(snap.timeRanges).toEqual([
      { id: 1, command: ":t 10:10:00.000–10:10:59.999", enabled: true },
    ]);
  });

  it("the transition frame's embedded snapshot carries the time ranges too", async () => {
    installStub({
      ...emptyRaw(),
      transitionFrame: async () => ({ snapshot: RAW_SNAPSHOT, window: null }),
    });
    const frame = await ipc().transitionFrame({
      first: null,
      pivot: null,
      viewport_rows: 20,
      overscan_rows: 150,
      selected_lines: [],
    });
    expect(frame.snapshot.timeRanges).toHaveLength(1);
    expect(frame.snapshot.timeRanges[0]?.command).toBe(":t 10:10:00.000–10:10:59.999");
  });
});

describe("time-range mutation pass-through (design 2026-12-03)", () => {
  it("forwards the four RAW time-range commands unchanged to the stub", async () => {
    const calls: { fn: string; args: unknown[] }[] = [];
    const rec = (fn: string) => async (...args: unknown[]) => {
      calls.push({ fn, args });
      return null;
    };
    installStub({
      ...emptyRaw(),
      addTimeRange: (raw) => rec("addTimeRange")(raw),
      setTimeRangeEnabled: (id, on) => rec("setTimeRangeEnabled")(id, on),
      removeTimeRange: (id) => rec("removeTimeRange")(id),
      clearTimeRanges: () => rec("clearTimeRanges")(),
    });
    const client = ipc();
    await expect(client.addTimeRange("10.30.10 - 10.35.12")).resolves.toBeNull();
    await expect(client.setTimeRangeEnabled(0, false)).resolves.toBeNull();
    await expect(client.removeTimeRange(2)).resolves.toBeNull();
    await expect(client.clearTimeRanges()).resolves.toBeNull();
    expect(calls).toEqual([
      { fn: "addTimeRange", args: ["10.30.10 - 10.35.12"] },
      { fn: "setTimeRangeEnabled", args: [0, false] },
      { fn: "removeTimeRange", args: [2] },
      { fn: "clearTimeRanges", args: [] },
    ]);
  });
});

/** §10.2 FHP raw no-ops (no FHP flow in this file's cases). */
const fhpNoops = () => ({
  fhpPresetsDir: async () => "",
  saveDialogFile: async () => null,
  fhpSave: async () => null,
  fhpLoad: async () => "null",
  fhpApply: async () => null,
});

function emptyRaw(): RawIpc {
  return {
    ...fhpNoops(),
    pickFile: async () => null,
    loadFile: async () => {
      throw new Error("not used in this test");
    },
    getRows: async () => [],
    addFilter: async () => null,
    setFilterEnabled: async () => null,
    removeFilter: async () => null,
    addPin: async () => null,
    setPinEnabled: async () => null,
    removePin: async () => null,
    clearPins: async () => null,
    clearFilters: async () => null,
    addTimeRange: async () => null,
    setTimeRangeEnabled: async () => null,
    removeTimeRange: async () => null,
    clearTimeRanges: async () => null,
    setLevelEnabled: async () => null,
    setCategoryEnabled: async () => null,
    setCategoriesBulk: async () => null,
    addHighlight: async () => null,
    setHighlightEnabled: async () => null,
    setHighlightColor: async () => null,
    removeHighlight: async () => null,
    clearHighlights: async () => null,
    searchVisible: async () => ({ total: 0, positions: [] }),
    visibilitySnapshot: async () => ({
      visible_count: 0,
      levels: [],
      filters: [],
      pins: [],
      time_ranges: [],
      categories_enabled: [],
      highlights: [],
    }),
    transitionFrame: async () => {
      throw new Error("not used in this test");
    },
  };
}
