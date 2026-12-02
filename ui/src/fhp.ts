//! Pure FHP preset logic (FUNCTIONAL_SPEC §10.2): serialize the current
//! Filters · Highlights · Pinned state to the FhpFile shape and parse a saved
//! file back. No React, no store here: uiConsole.ts assembles the file before
//! writing and applies a parsed file to the slices.

import type { FilterItem, FilterMode } from "./filtersTab";
import type { HighlightItem } from "./highlights";

/** Preset version shipped by this build; parse accepts it only. */
export const FHP_VERSION = 1;

/** One preset entry without the runtime id (ids are per-session). */
export interface FhpFilter {
  mode: FilterMode;
  pattern: string;
  enabled: boolean;
}

/** Highlight entry keeps the palette slot AND the user override (§10.2:
 * "подсветка — вместе с цветом"). */
export interface FhpHighlight extends FhpFilter {
  colorIndex: number;
  overrideColor: string | null;
}

/** A parsed or serialized FHP file. Unknown payload fields are dropped on
 * parse; write includes only known fields. */
export interface FhpFile {
  version: number;
  filters: FhpFilter[];
  highlights: FhpHighlight[];
  pins: FhpFilter[];
}

const MODES: readonly FilterMode[] = ["plain", "regex", "simple", "lineno"];

/** Serialize the side-panel state. Line-number pins (§12 :pn, a rule bound
 * to a concrete row) are NOT written — §10.2 keeps only p/pr/ps pins. */
export function serializeFhp(
  filters: readonly FilterItem[],
  highlights: readonly HighlightItem[],
  pins: readonly { mode: FilterMode; pattern: string; enabled: boolean }[],
): FhpFile {
  return {
    version: FHP_VERSION,
    filters: filters.map(({ mode, pattern, enabled }) => ({ mode, pattern, enabled })),
    highlights: highlights.map(({ mode, pattern, enabled, colorIndex, overrideColor }) => ({
      mode,
      pattern,
      enabled,
      colorIndex,
      overrideColor,
    })),
    pins: pins
      .filter((pin) => pin.mode !== "lineno")
      .map(({ mode, pattern, enabled }) => ({ mode, pattern, enabled })),
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isMode = (v: unknown): v is FilterMode =>
  typeof v === "string" && (MODES as readonly string[]).includes(v);

const entry = (v: unknown): FhpFilter | null => {
  if (!isRecord(v)) return null;
  const { mode, pattern, enabled } = v;
  if (!isMode(mode) || typeof pattern !== "string" || typeof enabled !== "boolean") {
    return null;
  }
  return { mode, pattern, enabled };
};

/** Parse a saved file: null on any structural mismatch (§10.2 — on error the
 * current state stays untouched). Malformed entries, unknown fields and any
 * lineno pin are dropped; the rest survives. */
export function parseFhp(raw: string): FhpFile | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(data) || data.version !== FHP_VERSION) {
    return null;
  }
  if (!Array.isArray(data.filters) || !Array.isArray(data.highlights) || !Array.isArray(data.pins)) {
    return null;
  }
  const filters = data.filters
    .map((e) => entry(e))
    .filter((e): e is FhpFilter => e !== null);
  const highlights = (data.highlights as unknown[])
    .map((e) => {
      if (!isRecord(e)) return null;
      const { colorIndex, overrideColor, ...rest } = e;
      if (typeof colorIndex !== "number") return null;
      const base = entry(rest);
      return base === null ? null : { ...base, colorIndex, overrideColor };
    })
    .filter((e): e is FhpHighlight => e !== null);
  const pins = data.pins
    .map((e) => entry(e))
    .filter((e): e is FhpFilter => e !== null)
    .filter((p) => p.mode !== "lineno");
  return { version: FHP_VERSION, filters, highlights, pins };
}
