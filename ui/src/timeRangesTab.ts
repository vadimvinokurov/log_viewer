//! Pure display mapping for the Time side-panel tab (§7 time ranges,
//! design 2026-12-03). No React here: the component (TimeTab.tsx)
//! renders, this module owns the row's class mapping and the display
//! texts. The command is display-only — it arrives canonical (":t …",
//! FR3) from the snapshot and is rendered verbatim, never re-derived.

/** What the row mapping needs (structurally the Task 4 `TimeRangeItem`
 *  without the id; rows are keyed by id at the component). */
export interface TimeRowLike {
  command: string;
  enabled: boolean;
}

/** Row text: the item's canonical command verbatim, ":t " prefix and
 *  FR3 en-dash included. The list mirrors what the backend stored (§7:
 *  the entries show their full command forms). */
export function timeRangeCommandText(item: TimeRowLike): string {
  return item.command;
}

/** Row class; `dimmed` flags an off entry, exactly like the filters
 *  (§10.1 row anatomy, FiltersTab). The 0.45 opacity rides the
 *  component's inline style; this flag is the class half. */
export function timeRangeRowClass(item: TimeRowLike): string {
  return item.enabled ? "time-row" : "time-row dimmed";
}

/** §7 empty-list placeholder (FR5): the fifth tab names itself when it
 *  has nothing to show. */
export const TIME_EMPTY_TEXT = "(no time ranges)";
