//! Headless text interface of the UI (testable-apps-development rule 6: text RPC
//! must cover every interactive capability without a window).
//!
//! The console is always registered on `window.__headless` (insignificant in
//! production, the harness uses it instead of poking the DOM). Read access
//! returns state snapshots; actions go through the same reducer the UI uses.

import { console_ } from "./uiConsole";
import { helpContent, type HelpSections } from "./help";

/** Installs `window.__headless`; returns an uninstaller. */
export function installHeadlessConsole(): () => void {
  const target = window as unknown as Record<string, unknown>;
  target.__headless = {
    version: () => "1",
    /** Current UI state snapshot (selection included). */
    state: () => console_.getSnapshot(),
    /** Open+load flow without any dialog: the argument is the path. */
    load: (path: string) => console_.load(path),
    /** Scroll so the 1-based line is centered; resolves to the row count. */
    scrollToRow: (lineNo: number) => console_.scrollToRow(lineNo),
    /** §4 viewport state incl. the anchor (qt7.3): scrollTop, scrollLeft,
     *  anchor {index, line} and its captured offset; null without a table. */
    viewport: () => console_.viewport(),
    /** §4 wheel integration (log_viewer2-xe0): deltaY px (deltaMode 0,
     *  positive = scroll down), optional ts — routes to the table's shared
     *  scroll handler. Untyped boundary: non-number deltaY coerces to 0. */
    wheel: (deltaY?: unknown, ts?: unknown) =>
      console_.wheel(typeof deltaY === "number" ? deltaY : 0, typeof ts === "number" ? ts : 0),
    /** §4 row selection: kind = click | toggle | range (from modifiers). */
    select: (index: number, kind: "click" | "toggle" | "range") =>
      console_.selectRow(index, kind),
    /** §4 copy: the selection's raw lines ("raw") or Message column. */
    copy: (mode: "raw" | "message") => console_.copy(mode),
    /** §11 level toggle: level = lowercase long name ("critical".."trace"). */
    setLevel: (level: string, on: boolean) => console_.setLevel(level, on),
    /** §10.1 filters: mode ∈ plain|regex|simple|lineno. */
    addFilter: (mode: string, pattern: string) => console_.addFilter(mode, pattern),
    toggleFilter: (id: number, on: boolean) => console_.toggleFilter(id, on),
    removeFilter: (id: number) => console_.removeFilter(id),
    /** §7 time ranges (design 2026-12-03): symmetric with the filters. The
     *  flexible operand goes to the backend VERBATIM; the canonical ":t …"
     *  command string comes back in the snapshot (ids 0-based, filters'
     *  convention). The wholesale clear is the :rmt command. */
    addTimeRange: (raw: string) => console_.addTimeRange(raw),
    toggleTimeRange: (id: number, on: boolean) => console_.toggleTimeRange(id, on),
    removeTimeRange: (id: number) => console_.removeTimeRange(id),
    /** §12 pins (q1f.1): the RPC is symmetric with filters; pin/unpin the
     *  current selection (unpin optionally takes the selection's line
     *  numbers from the menu's row cache), clear_pins is :rmp. */
    addPin: (mode: string, pattern: string) => console_.addPin(mode, pattern),
    setPinEnabled: (id: number, on: boolean) => console_.setPinEnabled(id, on),
    removePin: (id: number) => console_.removePin(id),
    pinSelected: () => console_.pinSelected(),
    unpinSelected: (lines?: unknown) =>
      console_.unpinSelected(
        Array.isArray(lines)
          ? lines.filter((l): l is number => typeof l === "number")
          : undefined,
      ),
    clearAllPins: () => console_.clearAllPins(),
    /** §9 highlights (exx.2): symmetric with the filters; clearHighlights is
     *  the future :rmh command (the cmdline epic wires it). */
    addHighlight: (mode: string, pattern: string) => console_.addHighlight(mode, pattern),
    setHighlightEnabled: (id: number, on: boolean) => console_.setHighlightEnabled(id, on),
    setHighlightColor: (id: number, hex: string | null) => console_.setHighlightColor(id, hex),
    removeHighlight: (id: number) => console_.removeHighlight(id),
    clearHighlights: () => console_.clearAllHighlights(),
    /** §10 categories (rhl.2): apply the propagateToggle differential and
     *  refetch the snapshot. */
    toggleCategory: (path: string, on: boolean) => console_.toggleCategory(path, on),
    /** §10.2 FHP presets: the same handlers the sidebar footer buttons
     *  call; dialogs come through the IPC stub in harness runs. */
    saveFhp: () => console_.saveFhp(),
    loadFhp: () => console_.loadFhp(),
    /** Show all / Hide all toolbar toggle over every category. */
    setAllCategories: (on: boolean) => console_.setAllCategories(on),
    /** §10.1 panel: Ctrl+B toggle, tab switch (categories|filters|
     *  highlights|pinned), splitter width, tree search, expand/collapse-all,
     *  one-node expansion flip. */
    togglePanel: () => console_.togglePanel(),
    setPanelTab: (tab: string) => console_.setPanelTab(tab),
    setPanelWidth: (px: number) => console_.setPanelWidth(px),
    /** Resizable table columns (design 2026-11-25-column-resize): the live
     *  width set (key ∈ line|time|category|message), the per-key reset and
     *  the fire-and-forget persistence commit. */
    setColumnWidth: (key: string, px: number) => console_.setColumnWidth(key, px),
    resetColumnWidth: (key: string) => console_.resetColumnWidth(key),
    commitColumnWidths: () => console_.commitColumnWidths(),
    setCategorySearch: (query: string) => console_.setCategorySearch(query),
    expandAllCategories: (expand: boolean) => console_.expandAllCategories(expand),
    toggleExpansion: (path: string) => console_.toggleExpansion(path),
    /** §13.3 help: the static reference content the "?" hover pop-up
     *  renders — the same helpContent() the button shows; no state. */
    help: (): HelpSections => helpContent(),
    /** §8 search (bead 2wu.1): open/close (Ctrl+F / Esc), tumblers
     *  ("regex" | "simple"; anything else = both off = plain), the debounced
     *  query, and cyclic match stepping (dir -1 | 1). The mirror coerces
     *  the arguments: this is an untyped JS boundary, a missing argument
     *  must become the empty query / plain mode, never a null RAW pattern. */
    openSearch: () => console_.openSearch(),
    closeSearch: () => console_.closeSearch(),
    setSearchMode: (mode?: unknown) => console_.setSearchMode(typeof mode === "string" ? mode : ""),
    setSearchQuery: (query?: unknown) => console_.setSearchQuery(typeof query === "string" ? query : ""),
    nextMatch: (dir?: unknown) => console_.nextMatch(typeof dir === "number" ? dir : 0),
    /** §13 command line (bead 7rf.1): executeCommand runs the registry flow
     *  (validate-then-dispatch; errors surface through the error channel),
     *  the rest mirrors the field — typing, ↑/↓ recall, Esc clear and the
     *  ':'-activation. Non-string arguments coerce (untyped JS boundary). */
    executeCommand: (text?: unknown) =>
      console_.executeCommand(typeof text === "string" ? text : ""),
    setCommandText: (text?: unknown) =>
      console_.setCommandText(typeof text === "string" ? text : ""),
    recallCommandHistory: (dir?: unknown) =>
      console_.recallCommandHistory(typeof dir === "number" ? dir : 0),
    clearCommand: () => console_.clearCommand(),
    activateCmdline: () => console_.activateCmdline(),
    /** Auto-update (plan 2026-11-25): the manual/auto check probe, the
     *  install+relaunch flow and the banner dismiss. Non-string source
     *  coerces to "manual" (untyped JS boundary). */
    checkUpdates: (source?: unknown) =>
      console_.checkForUpdates(source === "auto" ? "auto" : "manual"),
    installUpdate: () => console_.installUpdate(),
    dismissUpdate: () => console_.dismissUpdate(),
    /** State of the §13 field incl. the in-session history. */
    cmdline: () => console_.getCmdline(),
    /** §13.2 (bead 7rf.2): the current cycle list — the seeded persistent
     *  history plus the session's submissions (chronological, oldest
     *  first). A snapshot convenience mirror of cmdline().history. */
    commandHistory: () => console_.getCmdline().history.slice(),
    /** Installs an IPC stub for headless visual runs. */
    stubIpc: (stub: unknown) => {
      (window as unknown as Record<string, unknown>).__ipcStub = stub;
    },
  };
  return () => {
    delete target.__headless;
  };
}
