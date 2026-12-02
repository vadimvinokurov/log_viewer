//! Time tab of the side panel (§7 time ranges, design 2026-12-03): one
//! row per time range with an on/off checkbox, the canonical command
//! text that created it (":t …", verbatim from the snapshot) and a
//! delete button. Off entries are dimmed. The row anatomy is IDENTICAL
//! to the filters tab (§10.1); only the class names and the pure
//! display mapping differ (timeRangesTab.ts). Presentational: the IPC
//! bridge feeds it the snapshot's time-range list; toggling/removing
//! only emits callbacks (wiring lives in App).

import type { CSSProperties, ReactElement } from "react";
import type { TimeRangeItem } from "./state";
import { TIME_EMPTY_TEXT, timeRangeCommandText, timeRangeRowClass } from "./timeRangesTab";

export interface TimeTabProps {
  items: TimeRangeItem[];
  /** Checkbox flipped; `on` is the checkbox's new state. */
  onToggle(id: number, on: boolean): void;
  /** Delete button pressed for one time range. */
  onRemove(id: number): void;
}

/* Row anatomy mirrors the filters tab row-for-row (FiltersTab.tsx):
   checkbox, command text, right-aligned delete; styles are inline
   because index.css is outside this file list. */
const ROW: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 7,
  height: 23,
  padding: "0 12px",
  whiteSpace: "nowrap",
};
const COMMAND: CSSProperties = {
  flex: 1,
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  fontFamily: "var(--font-data)",
  fontSize: 12.5,
};
const REMOVE: CSSProperties = {
  flex: "none",
  padding: "0 2px",
  background: "none",
  border: "none",
  color: "var(--dim)",
  font: "inherit",
  cursor: "pointer",
};
/* The side panel is a fixed 280-px column (2026-11-25 mock e5bf7e3, v1
   splitter parity); command text ellipsis-clips against that width. */
const LIST: CSSProperties = {
  width: 280,
};

export function TimeTab({ items, onToggle, onRemove }: TimeTabProps): ReactElement {
  if (items.length === 0) {
    // §7 (FR5): the empty fifth tab keeps the filters' muted-placeholder
    // shape with its own list name.
    return (
      <div className="time-list" style={LIST}>
        <div style={{ ...ROW, color: "var(--muted)", fontSize: 12.5 }}>{TIME_EMPTY_TEXT}</div>
      </div>
    );
  }
  return (
    <div className="time-list" style={LIST}>
      {items.map((item) => {
        const cmd = timeRangeCommandText(item);
        return (
          <div
            key={item.id}
            className={timeRangeRowClass(item)}
            style={item.enabled ? ROW : { ...ROW, opacity: 0.45 }}
          >
            <input
              type="checkbox"
              aria-label={cmd}
              style={{ flex: "none", margin: 0, accentColor: "var(--accent)" }}
              checked={item.enabled}
              onChange={(e) => onToggle(item.id, e.target.checked)}
            />
            <span className="command" style={COMMAND} title={cmd}>
              {cmd}
            </span>
            <button
              type="button"
              aria-label={`Remove ${cmd}`}
              style={REMOVE}
              onClick={() => onRemove(item.id)}
            >
              ✕
            </button>
          </div>
        );
      })}
    </div>
  );
}
