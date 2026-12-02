//! Pure display mapping of the Time tab (§7 time ranges, design
//! 2026-12-03): the command text is display-only (the canonical ":t …"
//! string renders verbatim), and the disabled row carries the `dimmed`
//! class exactly like the filters (§10.1 row anatomy).

import { describe, expect, it } from "vitest";
import { TIME_EMPTY_TEXT, timeRangeCommandText, timeRangeRowClass } from "./timeRangesTab";

describe("Time tab pure display mapping", () => {
  it("renders the item's canonical command VERBATIM (no re-derivation)", () => {
    const item = { command: ":t 10:10:10.000–10:10:12.999", enabled: true };
    // The backend owns the canonical form (FR3, en-dash); the tab must not
    // reshape it — whatever the snapshot carries is exactly what shows.
    expect(timeRangeCommandText(item)).toBe(":t 10:10:10.000–10:10:12.999");
    expect(timeRangeCommandText({ command: ":t 22.00–EOF", enabled: false })).toBe(
      ":t 22.00–EOF",
    );
  });

  it("maps enabled → plain row class, disabled → dimmed", () => {
    expect(timeRangeRowClass({ command: ":t 10.10", enabled: true })).toBe("time-row");
    expect(timeRangeRowClass({ command: ":t 10.10", enabled: false })).toBe(
      "time-row dimmed",
    );
  });

  it("uses the §7 empty-list placeholder (FR5)", () => {
    expect(TIME_EMPTY_TEXT).toBe("(no time ranges)");
  });
});
