// Pure FhpFile serialize/parse tests (FUNCTIONAL_SPEC §10.2).
import { describe, expect, it } from "vitest";

import { parseFhp, serializeFhp } from "./fhp";
import type { FilterItem } from "./filtersTab";
import type { HighlightItem } from "./highlights";
import type { PinItem } from "./pins";

const filter = (over: Partial<FilterItem> = {}): FilterItem => ({
  id: 1,
  mode: "plain",
  pattern: "timeout",
  enabled: true,
  ...over,
});

const highlight = (over: Partial<HighlightItem> = {}): HighlightItem => ({
  id: 1,
  mode: "plain",
  pattern: "timeout",
  enabled: true,
  colorIndex: 3,
  overrideColor: null,
  ...over,
});

const pin = (over: Partial<PinItem> = {}): PinItem => ({
  id: 1,
  mode: "plain",
  pattern: "cfg",
  enabled: true,
  ...over,
});

describe("serializeFhp", () => {
  it("stores version 1 and drops ids", () => {
    const fhp = serializeFhp([filter({ id: 7, enabled: false })], [], []);
    expect(fhp.version).toBe(1);
    expect(fhp.filters).toEqual([
      { mode: "plain", pattern: "timeout", enabled: false },
    ]);
  });

  it("keeps lineno filters but drops lineno pins (§10.2)", () => {
    const fhp = serializeFhp(
      [filter({ mode: "lineno", pattern: "12034" })],
      [highlight({ mode: "regex", pattern: "retry", colorIndex: 0, overrideColor: "#abc" })],
      [pin({ mode: "simple", pattern: "a OR b" }), pin({ id: 2, mode: "lineno", pattern: "5" })],
    );
    expect(fhp.filters).toEqual([{ mode: "lineno", pattern: "12034", enabled: true }]);
    expect(fhp.highlights).toEqual([
      { mode: "regex", pattern: "retry", enabled: true, colorIndex: 0, overrideColor: "#abc" },
    ]);
    expect(fhp.pins).toEqual([{ mode: "simple", pattern: "a OR b", enabled: true }]);
  });

  it("keeps highlight palette slot only when no override", () => {
    const fhp = serializeFhp([], [highlight({ overrideColor: null, colorIndex: 4 })], []);
    expect(fhp.highlights[0]).toEqual({
      mode: "plain",
      pattern: "timeout",
      enabled: true,
      colorIndex: 4,
      overrideColor: null,
    });
  });
});

describe("parseFhp", () => {
  it("roundtrips its own serialization", () => {
    const fhp = serializeFhp(
      [filter({ enabled: false }), filter({ id: 2, mode: "simple", pattern: "q" })],
      [highlight({ mode: "lineno", pattern: "99" })],
      [pin({ mode: "regex" })],
    );
    expect(parseFhp(JSON.stringify(fhp))).toEqual(fhp);
  });

  it("rejects non-JSON and wrong shapes", () => {
    expect(parseFhp("not json")).toBeNull();
    expect(parseFhp("{}")).toBeNull();
    expect(parseFhp(JSON.stringify({ version: 2, filters: [], highlights: [], pins: [] }))).toBeNull();
    expect(parseFhp(JSON.stringify({ version: 1, filters: {}, highlights: [], pins: [] }))).toBeNull();
    expect(parseFhp(JSON.stringify({ version: 1, filters: [], highlights: "x", pins: [] }))).toBeNull();
  });

  it("drops malformed entries, unknown fields and lineno pins", () => {
    const raw = JSON.stringify({
      version: 1,
      unknownKey: 1,
      filters: [
        null,
        {},
        { mode: "bogus", pattern: "x", enabled: true },
        { mode: "plain", pattern: "keep", enabled: false, extra: 1 },
      ],
      highlights: [
        { mode: "plain", pattern: "ok", enabled: true, colorIndex: 2 },
        { mode: "plain", pattern: "bad", enabled: true }, // no colorIndex
      ],
      pins: [
        { mode: "lineno", pattern: "12", enabled: true },
        { mode: "plain", pattern: "pin", enabled: true },
      ],
    });
    expect(parseFhp(raw)).toEqual({
      version: 1,
      filters: [{ mode: "plain", pattern: "keep", enabled: false }],
      highlights: [{ mode: "plain", pattern: "ok", enabled: true, colorIndex: 2 }],
      pins: [{ mode: "plain", pattern: "pin", enabled: true }],
    });
  });

  it("accepts empty lists", () => {
    expect(parseFhp(JSON.stringify({ version: 1, filters: [], highlights: [], pins: [] }))).toEqual({
      version: 1,
      filters: [],
      highlights: [],
      pins: [],
    });
  });
});
