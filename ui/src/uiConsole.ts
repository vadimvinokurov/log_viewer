//! UI console: the text interface over the app state (testable-apps-development
//! rule 6). App renders from it, the headless harness acts on it - one
//! reducer, no window required. The load action runs through the same IPC
//! adapter as the button flow (stubbed in headless runs).

import { appReducer, expandedForToggleAll, initialAppState, type AppState, type AppEvent, type PanelTab, PANEL_TABS, type SearchMode } from "./state";
import type { VisibilityState } from "./state";
import {
  COLUMN_KEYS,
  parseColumnWidths,
  serializeColumnWidths,
  type ColumnKey,
  type ColumnWidths,
} from "./columnWidths.ts";
import { buildTree, propagateToggle, toggleAll } from "./categories";
import { ipc } from "./ipcClient";
import { parseFhp, serializeFhp } from "./fhp";
import { commands, type SettingsDto } from "./bindings";
import { exactPinIdsCovering } from "./pins";
import { appendHistory, initialCmdlineState, mergeHistory, recallHistory, resolveCommand, type CmdlineState } from "./cmdline";
import {
  type LineAt,
  type ViewportInfo,
} from "./viewportAnchoring";
import {
  initialUpdateState,
  reduceUpdate,
  type UpdateSource,
  type UpdateState,
} from "./updates";
import { check as pluginUpdaterCheck } from "@tauri-apps/plugin-updater";
import { relaunch as pluginRelaunch } from "@tauri-apps/plugin-process";

export interface ConsoleSnapshot {
  screen: AppState["screen"];
  error: string | null;
  loadingFile: string | null;
  file: { name: string; format: string; lineCount: number } | null;
  selection: { selected: number[]; anchor: number | null };
  /** Latest applied visibility snapshot (§7); null before the first one. */
  visibility: VisibilityState | null;
  /** The table's refill signal: bumped on every applied snapshot (the
   *  transition event and the plain fallback alike). */
  visibilityEpoch: number;
  /** The applied transition frame (spec 2026-12-01-transition-frame): the
   *  atomic content+position swap the table installs; null when the last
   *  change took the streaming fallback. */
  transition: {
    epoch: number;
    frame: import("./state").TransitionFrame;
  } | null;
  /** §10.1 side panel state (rhl.2). */
  panel: {
    open: boolean;
    tab: PanelTab;
    width: number;
    search: string;
    expanded: string[];
  };
  /** §8 search panel state (bead 2wu.1). */
  search: {
    open: boolean;
    mode: SearchMode;
    query: string;
    /** The current match count N (only VISIBLE rows were searched). */
    total: number;
    /** 1-based rank of the current match (k of N); null when there are none. */
    currentRank: number | null;
    /** The current match's visible row index; null when there are none. */
    currentVisibleIndex: number | null;
  };
  /** §15 Open-dialog start dir (bead vk9.2): the seeded setting, updated by
   *  every successful open; the App passes this value to pickFile. */
  settings: { lastOpenDir: string };
  /** Resizable table columns (design 2026-11-25-column-resize): the USER
   *  widths the drags produce; effective widths live in the table. */
  columnWidths: ColumnWidths;
  /** §13 command line (bead 7rf.1): the field text, the in-session history
   *  (chronological) and the recall cursor (historyIndex = history.length is
   *  the empty draft past the newest entry). */
  command: {
    value: string;
    history: string[];
    historyIndex: number;
  };
  /** Auto-update lifecycle (plan 2026-11-25): the pure update slice; the
   *  updater is the ONLY network call (deliberate exception to spec §1). */
  update: UpdateState;
}

/** Copy column selection: raw file lines or the Message column (§4). */
export type CopyMode = "raw" | "message";

// ---- §13.2 persistent command history (bead 7rf.2) ----

/** RAW shape of the settings-core history store: history_get returns the
 *  persisted commands oldest first (the most recent last), history_push
 *  appends one (empty ignored, consecutive duplicates collapsed, capped by
 *  the history_size setting on the backend — the UI never re-caps). */
interface HistoryCommands {
  historyGet(): Promise<string[]>;
  historyPush(cmd: string): Promise<null>;
}

const realHistoryCommands: HistoryCommands = {
  historyGet: () => commands.historyGet(),
  historyPush: (cmd) => commands.historyPush(cmd),
};

/** Resolves the history commands through the same window.__ipcStub the ipc()
 *  adapter looks at (the headless harness substitutes a recording pair) —
 *  anything without BOTH history methods falls back to the generated
 *  bindings, so unit stubs that don't mirror the history commands simply get
 *  the real (failing, best-effort-caught) path. */
const historyCommands = (): HistoryCommands => {
  const stub = (window as unknown as { __ipcStub?: Partial<HistoryCommands> })
    .__ipcStub;
  const historyGet = typeof stub?.historyGet === "function" ? stub.historyGet : null;
  const historyPush = typeof stub?.historyPush === "function" ? stub.historyPush : null;
  return stub !== null && historyGet !== null && historyPush !== null
    ? { historyGet, historyPush }
    : realHistoryCommands;
};

// ---- §15 settings (bead vk9.2): the Open-dialog start dir ----

/** RAW shape of the settings commands (§15); the same binding-direct seam
 *  as HistoryCommands — ipcClient stays untouched, unit stubs mirror the
 *  RAW commands on window.__ipcStub. */
interface SettingsCommands {
  settingsGet(): Promise<SettingsDto>;
  setLastOpenDir(dir: string): Promise<null>;
  /** Design 2026-11-25-column-resize: `null` stores unset (§4 defaults). */
  setColumnWidths(widths: number[] | null): Promise<null>;
}

const realSettingsCommands: SettingsCommands = {
  settingsGet: () => commands.settingsGet(),
  setLastOpenDir: (dir) => commands.setLastOpenDir(dir),
  setColumnWidths: (widths) => commands.setColumnWidths(widths),
};

/** The same resolution rule as historyCommands(): a stub carrying the §15
 *  settings methods wins, everything else gets the generated bindings.
 *  `setColumnWidths` is not part of the presence check — older unit stubs
 *  that predate the column epic keep working, and a stub without the
 *  setter degrades to a no-op fallback (persistence is best-effort). */
const settingsCommands = (): SettingsCommands => {
  const stub = (window as unknown as { __ipcStub?: Partial<SettingsCommands> })
    .__ipcStub;
  const settingsGet = typeof stub?.settingsGet === "function" ? stub.settingsGet : null;
  const setLastOpenDir = typeof stub?.setLastOpenDir === "function" ? stub.setLastOpenDir : null;
  if (stub !== null && settingsGet !== null && setLastOpenDir !== null) {
    // A narrowed copy (a bare `stub.setColumnWidths` inside a closure is
    // possibly-undefined for TS — the release CI's tsc rejected it).
    const stubSetColumnWidths =
      typeof stub?.setColumnWidths === "function" ? stub.setColumnWidths : null;
    return {
      settingsGet,
      setLastOpenDir,
      setColumnWidths:
        stubSetColumnWidths !== null
          ? stubSetColumnWidths
          : () => Promise.resolve(null),
    };
  }
  return realSettingsCommands;
};

// ---- Auto-update (plan 2026-11-25): the raw updater commands seam ----

/** RAW shape of a successful updater probe (the plugin's own fields). */
interface RawUpdate {
  version: string;
  currentVersion: string;
  body?: string | null;
}

/** RAW shape of the updater commands (the same binding-direct seam as
 *  History/Settings — ipcClient stays untouched; unit and headless stubs
 *  mirror these three methods on window.__ipcStub). */
interface UpdaterCommands {
  check(): Promise<RawUpdate | null>;
  downloadAndInstall(): Promise<void>;
  relaunch(): Promise<void>;
}

const realUpdaterCommands: UpdaterCommands = {
  check: () => pluginUpdaterCheck(),
  // The Update instance carries the artifact paths internally, so the raw
  // download re-probes once and installs from that probe.
  downloadAndInstall: async () => {
    const update = await pluginUpdaterCheck();
    await update?.downloadAndInstall();
  },
  relaunch: () => pluginRelaunch(),
};

/** The same resolution rule as historyCommands()/settingsCommands(): a stub
 *  carrying ALL THREE methods wins, everything else gets the plugin calls. */
const updaterCommands = (): UpdaterCommands => {
  const stub = (window as unknown as { __ipcStub?: Partial<UpdaterCommands> })
    .__ipcStub;
  const check = typeof stub?.check === "function" ? stub.check : null;
  const downloadAndInstall =
    typeof stub?.downloadAndInstall === "function" ? stub.downloadAndInstall : null;
  const relaunch = typeof stub?.relaunch === "function" ? stub.relaunch : null;
  return stub !== null && check !== null && downloadAndInstall !== null && relaunch !== null
    ? { check, downloadAndInstall, relaunch }
    : realUpdaterCommands;
};

/** The parent directory of a path ("/tmp/dir/run.log" -> "/tmp/dir"); a
 *  bare file name has no directory ("run.log" -> "", lastDir untouched). */
const parentDir = (path: string): string => {
  const i = path.lastIndexOf("/");
  return i > 0 ? path.slice(0, i) : "";
};

export interface TableHandle {
  scrollToRow(lineNo: number): void;
  /** Wheel integration (log_viewer2-xe0): the interaction feeds the table's
   *  shared scroll handler — the RPC path calls exactly what the wheel
   *  event calls. px (deltaMode 0), optional ts for the momentum estimate. */
  wheel(deltaY: number, ts?: number): void;
  /** Builds the copy text for the selection (loading uncached rows),
   * writes it to the clipboard and returns it for assertions. */
  copy(mode: CopyMode): Promise<string>;
  /** Current viewport scroll state incl. the live anchor (§4, qt7.3);
   * null while no table is mounted. Assertions use this, never DOM. */
  viewport(): ViewportInfo | null;
  /** Pre-change capture of the viewport facts one transition needs (spec
   *  2026-12-01-transition-frame): the first visible row and the on-screen
   *  pivot (when the selection anchor's row is cached), the viewport
   *  geometry in rows, and the selection's 1-based lines (uncached indexes
   *  resolve through 1-row probes; unresolvable ones drop). Null without a
   *  mounted viewport: the console then takes the plain-snapshot fallback. */
  transitionCapture(): Promise<TransitionCapture | null>;
}

/** The capture shape TableHandle.transitionCapture resolves (raw facts
 *  only — every decision belongs to the backend's compose_plan). */
export interface TransitionCapture {
  first: { line: number; offsetRows: number } | null;
  pivot: { line: number; offsetRows: number } | null;
  viewportRows: number;
  overscanRows: number;
  selectedLines: number[];
}

export class UiConsole {
  private state: AppState = initialAppState();
  private listeners = new Set<() => void>();
  private table: TableHandle | null = null;
  /** §13 command line slice (bead 7rf.1); kept OUTSIDE the reducer because
   *  state.ts is the load/filter/search domain (the slice rides the same
   *  listener set through getCmdline). */
  private cmdline: CmdlineState = initialCmdlineState();
  /** Auto-update slice (plan 2026-11-25); outside the reducer for the same
   *  reason as cmdline — updates.ts owns its pure transitions. */
  private update: UpdateState = initialUpdateState();
  /** Monotonic probe token (final-review I-1): the constructor's auto probe
   *  can outlive the check it raced; a stale promise's result — even a
   *  failure — must never clobber a newer probe's state. */
  private updateToken = 0;

  /** §13.2 (bead 7rf.2): the persistent history seeds the in-session
   *  cycle ONCE, at construction — fire-and-forget with catch, a failed
   *  read leaves the in-session list alone. The §15 Open-dialog start dir
   *  (bead vk9.2) seeds the same way: the settings' last_open_dir lands on
   *  the reducer's lastDir, which the App's Open flow passes to pickFile. */
  constructor() {
    try {
      void historyCommands()
        .historyGet()
        .then(
          (loaded) => this.seedHistory(loaded),
          () => undefined,
        );
      void settingsCommands()
        .settingsGet()
        .then(
          (settings) => {
            this.seedLastOpenDir(settings.last_open_dir);
            this.seedColumnWidths(settings.column_widths);
          },
          () => undefined,
        );
      // The automatic startup check (design: §Update UX): a silent probe;
      // checkForUpdates swallows auto failures itself and rethrows nothing.
      void this.checkForUpdates("auto").catch(() => undefined);
    } catch {
      // Persistence is best-effort; the session list is the cycle's truth.
      // The update probe is best-effort the same way.
    }
  }

  /** §15 (bead vk9.2): a non-empty last_open_dir becomes the Open dialog's
   *  start dir (the remember-dialog-dir reducer event); an empty value
   *  leaves the default untouched. */
  private seedLastOpenDir = (dir: string): void => {
    if (dir !== "") {
      this.dispatch({ kind: "remember-dialog-dir", dir });
    }
  };

  /** Design 2026-11-25-column-resize: the persisted widths (null = unset)
   *  normalize in one place (parseColumnWidths) and seed the reducer. */
  private seedColumnWidths = (raw: number[] | null | undefined): void => {
    this.dispatch({ kind: "column-load", widths: parseColumnWidths(raw ?? null) });
  };

  /** The command-line slice as a STABLE reference for useSyncExternalStore. */
  getCmdline = (): CmdlineState => this.cmdline;

  // ---- auto-update lifecycle (plan 2026-11-25) ----

  /** The update slice as a STABLE reference for useSyncExternalStore. */
  getUpdate = (): UpdateState => this.update;

  /** Replaces the slice immutably and notifies the store's listeners. */
  private setUpdate = (next: UpdateState): void => {
    this.update = next;
    this.listeners.forEach((l) => l());
  };

  /** One probe cycle. AUTO failures are silenced here (the design's
   *  resilience constraint): the app keeps working with no visible trace
   *  when the startup probe hits an offline/404/transport error; MANUAL
   *  failures surface through the banner (Review Focus 3). */
  checkForUpdates = async (source: UpdateSource): Promise<ConsoleSnapshot> => {
    const token = ++this.updateToken;
    this.setUpdate(reduceUpdate(this.update, { kind: "update-check-start", source }));
    try {
      const update = await updaterCommands().check();
      if (token !== this.updateToken) {
        return this.getSnapshot();
      }
      this.setUpdate(
        reduceUpdate(
          this.update,
          update === null ? { kind: "update-none" } : { kind: "update-available", version: update.version },
        ),
      );
    } catch (error) {
      if (token !== this.updateToken) {
        return this.getSnapshot();
      }
      if (source === "manual") {
        this.setUpdate(
          reduceUpdate(this.update, {
            kind: "update-failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      } else {
        this.setUpdate(initialUpdateState());
      }
    }
    return this.getSnapshot();
  };

  /** Download + install + relaunch (the plugin's flow); only a live
   *  available-offer starts a download, any other phase is a no-op. */
  installUpdate = async (): Promise<ConsoleSnapshot> => {
    if (this.update.phase !== "available") {
      return this.getSnapshot();
    }
    this.setUpdate(reduceUpdate(this.update, { kind: "update-download-start" }));
    try {
      await updaterCommands().downloadAndInstall();
      this.setUpdate(reduceUpdate(this.update, { kind: "update-installed" }));
      void updaterCommands()
        .relaunch()
        .catch(() => undefined);
    } catch (error) {
      this.setUpdate(
        reduceUpdate(this.update, {
          kind: "update-failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return this.getSnapshot();
  };

  /** The banner's × / failure dismiss: the slice resets to idle. */
  dismissUpdate = (): ConsoleSnapshot => {
    this.setUpdate(reduceUpdate(this.update, { kind: "update-dismiss" }));
    return this.getSnapshot();
  };

  /** The recall cursor of the field (0..history.length; length = the empty
   *  draft) — a snapshot convenience asserted by the tests. */
  getCommandHistoryIndex = (): number => this.cmdline.historyIndex;

  /** Replaces the slice immutably and notifies the store's listeners. */
  private setCmdline = (next: CmdlineState): void => {
    this.cmdline = next;
    this.listeners.forEach((l) => l());
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): AppState => this.state;

  /** Full serialized snapshot for the text RPC. */
  getSnapshot = (): ConsoleSnapshot => {
    const f = this.state.file;
    const v = this.state.visibility;
    return {
      screen: this.state.screen,
      error: this.state.error,
      loadingFile: this.state.loadingFile,
      file: f ? { name: f.name, format: f.load.format, lineCount: f.load.lineCount } : null,
      selection: {
        selected: [...this.state.selection.selected],
        anchor: this.state.selection.anchor,
      },
      visibility: v
        ? {
            visibleCount: v.visibleCount,
            levels: v.levels.map((l) => ({ ...l })),
            filters: v.filters.map((i) => ({ ...i })),
            pins: v.pins.map((i) => ({ ...i })),
            highlights: v.highlights.map((i) => ({ ...i })),
            timeRanges: v.timeRanges.map((i) => ({ ...i })),
            categoriesEnabled: [...v.categoriesEnabled],
          }
        : null,
      visibilityEpoch: this.state.visibilityEpoch,
      transition:
        this.state.transition === null
          ? null
          : { epoch: this.state.transition.epoch, frame: this.state.transition.frame },
      panel: {
        open: this.state.panel.open,
        tab: this.state.panel.tab,
        width: this.state.panel.width,
        search: this.state.panel.search,
        expanded: [...this.state.panel.expanded],
      },
      search: this.searchSnapshot(),
      settings: { lastOpenDir: this.state.lastDir },
      columnWidths: { ...this.state.columnWidths },
      command: {
        value: this.cmdline.value,
        history: [...this.cmdline.history],
        historyIndex: this.cmdline.historyIndex,
      },
      update: this.update,
    };
  }

  /** §8 counter for the snapshot: k of N / «0 of 0», k is 1-based (bead
   *  2wu.1); N counts only the VISIBLE matches of the current query. */
  private searchSnapshot(): ConsoleSnapshot["search"] {
    const s = this.state.search;
    const total = s.positions.length;
    const current =
      s.current !== null && s.current >= 0 && s.current < total
        ? s.current
        : null;
    return {
      open: s.open,
      mode: s.mode,
      query: s.query,
      total,
      currentRank: current === null ? null : current + 1,
      currentVisibleIndex: current === null ? null : s.positions[current] ?? null,
    };
  };

  dispatch = (event: AppEvent): void => {
    // §8 freshness invariant (bead 2wu.1, live round 2): the search slice's
    // inputs are the visible sequence (epoch), the mode and the query.
    // EVERY dispatch that moves one of them re-arms the recompute here —
    // the single enforcement point, so no action path (present or future)
    // can forget to refresh an open panel's matches.
    const before = {
      epoch: this.state.visibilityEpoch,
      query: this.state.search.query,
      mode: this.state.search.mode,
      open: this.state.search.open,
    };
    this.state = appReducer(this.state, event);
    this.listeners.forEach((l) => l());
    const moved =
      before.epoch !== this.state.visibilityEpoch ||
      before.query !== this.state.search.query ||
      before.mode !== this.state.search.mode ||
      before.open !== this.state.search.open;
    if (moved && this.state.search.open && this.hasSearchQuery()) {
      this.scheduleSearchRefresh();
    }
  };

  /** Register the table so `scrollToRow` reaches the real component. */
  setTableHandle = (handle: TableHandle | null): void => {
    this.table = handle;
  };

  scrollToRow = (lineNo: number): number | null => {
    if (this.table) {
      this.table.scrollToRow(lineNo);
      return this.state.file?.load.lineCount ?? null;
    }
    return null;
  };

  /** Viewport state through the table handle (§4 text RPC, qt7.3). */
  viewport = (): ViewportInfo | null => {
    return this.table ? this.table.viewport() : null;
  };

  /** Wheel integration through the table's SHARED handler (log_viewer2-xe0,
   *  one handler behind both paths): the synthetic/headless path calls
   *  exactly what the native wheel listener calls. */
  wheel = (deltaY: number, ts?: number): void => {
    this.table?.wheel(deltaY, ts);
  };

  /** §4 row-selection transitions (the reducer holds the transitions). */
  selectRow = (
    index: number,
    kind: "click" | "toggle" | "range",
  ): ConsoleSnapshot => {
    this.dispatch(
      kind === "click"
        ? { kind: "selection-click", index }
        : kind === "toggle"
          ? { kind: "selection-toggle", index }
          : { kind: "selection-range", index },
    );
    return this.getSnapshot();
  };

  /** Copy the current selection; resolves to the text that was written. */
  copy = (mode: CopyMode): Promise<string> => {
    if (!this.table) {
      return Promise.resolve("");
    }
    return this.table.copy(mode);
  };

  /** load(path): resolves with the resulting snapshot (success or error).
   *  The visibility refetch is awaited BEFORE the return, inside the
   *  serialized operation queue (live round 4: the returned/applied
   *  snapshot must always reflect the post-mutation backend state). */
  load = (path: string): Promise<ConsoleSnapshot> =>
    this.enqueueVisibilityOp(async () => {
      this.dispatch({ kind: "load-request", path });
      try {
        const load = await ipc().loadFile(path);
        if (this.state.search.open) {
          // §2.1 (bead n4y.2): a load closes the search panel; mode/query
          // survive for the next open (the search-open contract).
          this.dispatch({ kind: "search-close" });
        }
        this.dispatch({
          kind: "load-success",
          load,
          fileName: path.split("/").pop() ?? path,
        });
        // §2/§15 (bead vk9.2): a SUCCESSFUL open is one persisted write —
        // the file's parent dir becomes both the (stub-able) setting and
        // the in-session dialog start dir; fire-and-forget, a failed write
        // keeps the session slice and never surfaces as an error.
        const dir = parentDir(path);
        if (dir !== "") {
          this.dispatch({ kind: "remember-dialog-dir", dir });
          try {
            void settingsCommands().setLastOpenDir(dir).catch(() => undefined);
          } catch {
            // Best-effort persistence; the session state is already right.
          }
        }
        // The fresh file's visibility follows the load result (§7); a failed
        // fetch is caught inside and surfaces through the error state.
        await this.refreshVisibility();
      } catch (e) {
        this.dispatch({ kind: "load-error", message: String(e) });
      }
      return this.getSnapshot();
    });

  /** The snapshot is impossible for the loaded state — the shell's cached
   *  visible sequence predates the file model (live round 4: a read that
   *  runs between load_file's whitelist repopulate/invalidate and its
   *  model swap caches the OLD model against the NEW whitelist and keeps
   *  serving it until the next mutation): zero visible rows while the
   *  file has rows and NOTHING is disabled. The engine would then return
   *  every row, so the cache must be rebuilt. */
  private snapshotImplausible(snapshot: VisibilityState): boolean {
    const file = this.state.file;
    if (file === null || snapshot.visibleCount !== 0 || file.load.lineCount === 0) {
      return false;
    }
    if (snapshot.levels.some((l) => !l.enabled)) {
      return false;
    }
    if (snapshot.filters.length > 0 || snapshot.pins.length > 0) {
      return false;
    }
    const enabled = new Set(snapshot.categoriesEnabled);
    for (const { path } of file.load.categories) {
      let prefix = path;
      for (;;) {
        if (!enabled.has(prefix)) {
          return false;
        }
        const i = prefix.lastIndexOf("/");
        if (i === -1) {
          break;
        }
        prefix = prefix.slice(0, i);
      }
    }
    return true;
  }

  /** Refetches visibility_snapshot and applies it to the reducer.
   *  - Epoch-stable: a fetch that resolves after the state moved (an
   *    overlapping refetch) predates the newest request and is refetched.
   *  - Self-healing: an impossible snapshot (see snapshotImplausible)
   *    triggers one round of an idempotent level re-set — the backend
   *    invalidates its cached sequence on it — followed by a refetch
   *    (bounded attempts). */
  private refreshVisibility = async (): Promise<void> => {
    for (let attempts = 0; attempts < 6; attempts += 1) {
      const startEpoch = this.state.visibilityEpoch;
      let snapshot: VisibilityState;
      try {
        snapshot = await ipc().visibilitySnapshot();
      } catch (e) {
        // §2: an error shows a message, the loaded data is not lost.
        this.dispatch({ kind: "load-error", message: String(e) });
        return;
      }
      if (this.state.visibilityEpoch !== startEpoch) {
        continue;
      }
      if (this.snapshotImplausible(snapshot) && attempts < 4) {
        // The idempotent re-set ("critical" already on) forces the
        // backend's cache invalidation; the loop then refetches.
        try {
          await ipc().setLevelEnabled("critical", true);
        } catch {
          break;
        }
        continue;
      }
      this.dispatch({ kind: "visibility", snapshot });
      return;
    }
    // Bounded attempts exhausted: land the last fetch verbatim (§2 keeps
    // the data; the next mutation refetches anyway).
    let snapshot: VisibilityState | null = null;
    try {
      snapshot = await ipc().visibilitySnapshot();
    } catch (e) {
      this.dispatch({ kind: "load-error", message: String(e) });
      return;
    }
    this.dispatch({ kind: "visibility", snapshot });
  };

  /** 1-row probe of the visible sequence (contract dsq.3): get_rows(i, 1)
   *  resolves the line_no of 0-based row i, or null past the end. Probes are
   *  the console's only resolution path (the row cache lives in LogTable). */
  private lineAt: LineAt = async (index: number) => {
    const chunk = await ipc().getRows(index, 1);
    const row = chunk[0];
    return row ? row.line_no : null;
  };

  /** The console's TableHandle (App registers the mounted LogTable). The
   *  transition capture rides it: facts only, decisions in the backend. */
  private transitionRequest = async (): Promise<
    import("./ipcClient").RawTransitionRequest | null
  > => {
    const capture = this.table ? await this.table.transitionCapture() : null;
    if (capture === null) {
      return null;
    }
    return {
      first:
        capture.first === null
          ? null
          : { line: capture.first.line, offset_rows: capture.first.offsetRows },
      pivot:
        capture.pivot === null
          ? null
          : { line: capture.pivot.line, offset_rows: capture.pivot.offsetRows },
      viewport_rows: capture.viewportRows,
      overscan_rows: capture.overscanRows,
      selected_lines: capture.selectedLines,
    };
  };

  /** Runs one visibility mutation then applies ONE transactional reply (spec
   *  2026-12-01-transition-frame): the pre-change viewport facts are captured
   *  before the mutating wire call, and the backend's compose_plan returns
   *  snapshot + anchor window + selection remap in one `transition` event.
   *  Without a capture (no mounted viewport) the plain snapshot fallback
   *  refills streaming, exactly as before the frame protocol. A failed
   *  mutation surfaces through the existing error state. The mutating
   *  critical section covers the wire calls AND the reply dispatch (the
   *  search recompute defers while it is up). */
  private mutateVisibility = (mutator: () => Promise<unknown>): Promise<ConsoleSnapshot> =>
    this.enqueueVisibilityOp(async () => {
      const request = await this.transitionRequest();
      this.mutating += 1;
      try {
        try {
          await mutator();
        } catch (e) {
          this.dispatch({ kind: "load-error", message: String(e) });
          return this.getSnapshot();
        }
        if (request === null) {
          await this.refreshVisibility();
        } else {
          let frame: import("./state").TransitionFrame | undefined;
          try {
            frame = await ipc().transitionFrame(request);
          } catch {
            // The backend rejected the composed frame AFTER the mutation
            // applied: resync through the plain snapshot (the old post-
            // mutation refetch path; a failing refetch surfaces load-error).
            await this.refreshVisibility();
            return this.getSnapshot();
          }
          this.dispatch({ kind: "transition", snapshot: frame.snapshot, frame });
        }
      } finally {
        this.mutating -= 1;
      }
      return this.getSnapshot();
    });

  /** File and visibility mutations run strictly one at a time (loads
   *  included): two overlapping console loads — the driver's retried
   *  /load requests hit the page like this — must not interleave their
   *  wire calls and snapshot refetches (live round 4). */
  private visibilityOps: Promise<unknown> = Promise.resolve();

  private enqueueVisibilityOp = <T>(op: () => Promise<T>): Promise<T> => {
    const run = this.visibilityOps.then(() => op(), () => op());
    this.visibilityOps = run.catch(() => undefined);
    return run;
  };

  /** §11 level toggle; level = lowercase long name, the backend rejects
   *  unknown names (the text RPC is a string boundary, like the backend). */
  setLevel = (level: string, on: boolean): Promise<ConsoleSnapshot> =>
    this.mutateVisibility(() => ipc().setLevelEnabled(level, on));
  /** §10.1 filter RPC (mode ∈ plain|regex|simple|lineno, as the backend). */
  addFilter = (mode: string, pattern: string): Promise<ConsoleSnapshot> =>
    this.mutateVisibility(() => ipc().addFilter(mode, pattern));
  toggleFilter = (id: number, on: boolean): Promise<ConsoleSnapshot> =>
    this.mutateVisibility(() => ipc().setFilterEnabled(id, on));
  removeFilter = (id: number): Promise<ConsoleSnapshot> =>
    this.mutateVisibility(() => ipc().removeFilter(id));

  /** §12 pin RPC — symmetric with filters; the Pinned tab is q1f.1. */
  addPin = (mode: string, pattern: string): Promise<ConsoleSnapshot> =>
    this.mutateVisibility(() => ipc().addPin(mode, pattern));
  setPinEnabled = (id: number, on: boolean): Promise<ConsoleSnapshot> =>
    this.mutateVisibility(() => ipc().setPinEnabled(id, on));
  removePin = (id: number): Promise<ConsoleSnapshot> =>
    this.mutateVisibility(() => ipc().removePin(id));

  /** §7 time-range RPC (design 2026-12-03) — symmetric with the filter
   *  console methods (addFilter/toggleFilter/removeFilter + mutateVisibility);
   *  `raw` is the flexible time operand forwarded VERBATIM (parsing and
   *  renormalizing live in core, never here). */
  addTimeRange = (raw: string): Promise<ConsoleSnapshot> =>
    this.mutateVisibility(() => ipc().addTimeRange(raw));
  toggleTimeRange = (id: number, on: boolean): Promise<ConsoleSnapshot> =>
    this.mutateVisibility(() => ipc().setTimeRangeEnabled(id, on));
  removeTimeRange = (id: number): Promise<ConsoleSnapshot> =>
    this.mutateVisibility(() => ipc().removeTimeRange(id));

  /** §7 :rmt equivalent — clears every time range with one refetch. */
  clearAllTimeRanges = (): Promise<ConsoleSnapshot> =>
    this.mutateVisibility(() => ipc().clearTimeRanges());

  /** The selected indexes' 1-based line numbers against the CURRENT visible
   *  sequence, ascending (1-row probes; unresolvable indexes drop out). */
  private resolveSelectionLines = async (): Promise<number[]> => {
    const lines: number[] = [];
    for (const index of [...this.state.selection.selected].sort((a, b) => a - b)) {
      const line = await this.lineAt(index);
      if (line !== null) {
        lines.push(line);
      }
    }
    return lines;
  };

  /** §12 pin selection (q1f.1): one add_pin("lineno", "<line>") per selected
   *  row, batched inside ONE mutating critical section — a single snapshot
   *  refetch covers the whole batch (the 2wu.1 lesson). Line resolution runs
   *  inside the section too: the visible sequence is still pre-mutation.
   *  An empty selection is a no-op without IPC. */
  pinSelected = (): Promise<ConsoleSnapshot> => {
    if (this.state.selection.selected.length === 0) {
      return Promise.resolve(this.getSnapshot());
    }
    return this.mutateVisibility(async () => {
      for (const line of await this.resolveSelectionLines()) {
        await ipc().addPin("lineno", String(line));
      }
    });
  };

  /** §12 unpin selection (q1f.1): remove_pin for every EXACT-ROW pin whose
   *  line number is among the selection's line numbers (from the menu's row
   *  cache when given, probed otherwise); broad and disabled pins stay.
   *  Nothing covering -> no-op without IPC (the pure decision lives in
   *  pins.ts). */
  unpinSelected = (selectedLines?: number[]): Promise<ConsoleSnapshot> => {
    return (async () => {
      const lines = selectedLines ?? (await this.resolveSelectionLines());
      const ids = exactPinIdsCovering(this.state.visibility?.pins ?? [], lines);
      if (ids.length === 0) {
        return this.getSnapshot();
      }
      return this.mutateVisibility(async () => {
        for (const id of ids) {
          await ipc().removePin(id);
        }
      });
    })();
  };

  /** §12 :rmp equivalent — clears every pin with one refetch. */
  clearAllPins = (): Promise<ConsoleSnapshot> =>
    this.mutateVisibility(() => ipc().clearPins());

  /** §9 highlight mutations never change the visible sequence, so unlike
   *  mutateVisibility there is NO selection remap and no visible probes:
   *  the mutation + one snapshot refetch covers the round (the snapshot
   *  dispatch bumps visibilityEpoch, which also recolors the table's spans
   *  and re-arms an open search panel harmlessly). */
  private mutateHighlights = async (
    mutator: () => Promise<unknown>,
  ): Promise<ConsoleSnapshot> => {
    this.mutating += 1;
    try {
      try {
        await mutator();
      } catch (e) {
        this.dispatch({ kind: "load-error", message: String(e) });
        return this.getSnapshot();
      }
      await this.refreshVisibility();
    } finally {
      this.mutating -= 1;
    }
    return this.getSnapshot();
  };

  /** §9 highlight RPC (exx.2): mode/pattern semantics are the backend's
   *  (:h :hr :hs :hn); an unknown mode is an Err and surfaces as before. */
  addHighlight = (mode: string, pattern: string): Promise<ConsoleSnapshot> =>
    this.mutateHighlights(() => ipc().addHighlight(mode, pattern));
  setHighlightEnabled = (id: number, on: boolean): Promise<ConsoleSnapshot> =>
    this.mutateHighlights(() => ipc().setHighlightEnabled(id, on));
  setHighlightColor = (id: number, hex: string | null): Promise<ConsoleSnapshot> =>
    this.mutateHighlights(() => ipc().setHighlightColor(id, hex));
  removeHighlight = (id: number): Promise<ConsoleSnapshot> =>
    this.mutateHighlights(() => ipc().removeHighlight(id));
  /** §9 rmh wholesale removal (the cmdline epic wires the :rmh command). */
  clearAllHighlights = (): Promise<ConsoleSnapshot> =>
    this.mutateHighlights(() => ipc().clearHighlights());

  // ---- §10.2 FHP presets (Save FHP / Load FHP) ----

  /** One shared handler behind the sidebar button and the text RPC
   *  (headless-text-rpc rule): serialize the current Filters · Highlights ·
   *  Pinned state to the FhpFile JSON and write it where the Save dialog
   *  lands (default folder ~/.logviewer/presets, §10.2). A cancelled dialog
   *  is a no-op; a disk error surfaces as the console error, the
   *  in-memory state is never touched by saving. */
  saveFhp = (): Promise<ConsoleSnapshot> => {
    return (async () => {
      try {
        const dir = await ipc().fhpPresetsDir();
        const path = await ipc().saveDialogFile(dir);
        if (path === null) {
          return this.getSnapshot();
        }
        const vis = this.state.visibility;
        const file = serializeFhp(vis?.filters ?? [], vis?.highlights ?? [], vis?.pins ?? []);
        await ipc().fhpSave(path, JSON.stringify(file, null, 2));
        return this.getSnapshot();
      } catch (e) {
        this.dispatch({ kind: "load-error", message: String(e) });
        return this.getSnapshot();
      }
    })();
  };

  /** §10.2 Load FHP: the Load dialog (same default folder) → parse → ONE
   *  atomic fhp_apply mutation replacing filters, highlights and pins with
   *  the preset (off filters load off, the palette slot and override travel
   *  with the rule; the UI parse already dropped the per-row :pn pins). A
   *  failed read or parse is an error and leaves the state untouched (the
   *  apply command is only called on a parseable version-1 file). */
  loadFhp = (): Promise<ConsoleSnapshot> => {
    return (async () => {
      try {
        const dir = await ipc().fhpPresetsDir();
        const path = await ipc().pickFile(dir);
        if (path === null) {
          return this.getSnapshot();
        }
        const text = await ipc().fhpLoad(path);
        const file = parseFhp(text);
        if (file === null) {
          this.dispatch({ kind: "load-error", message: "Invalid FHP preset file" });
          return this.getSnapshot();
        }
        await this.mutateVisibility(() => ipc().fhpApply(file));
      } catch (e) {
        this.dispatch({ kind: "load-error", message: String(e) });
        return this.getSnapshot();
      }
      return this.getSnapshot();
    })();
  };

  // ---- §13 command line (bead 7rf.1) ----

  /** §13 :rmf — clears every filter with one refetch (rmh/rmp live above).
   *  The wholesale clears have exactly one function each (§13.1). */
  clearAllFilters = (): Promise<ConsoleSnapshot> =>
    this.mutateVisibility(() => ipc().clearFilters());

  /** Typing dispatches immediately and rewinds the recall cursor to the
   *  empty-draft end (a typed text is not a history position). A non-string
   *  argument (the untyped JS mirror boundary) coerces to "". */
  setCommandText = (text: string): void => {
    const value = typeof text === "string" ? text : "";
    this.setCmdline({ ...this.cmdline, value, historyIndex: this.cmdline.history.length });
  };

  /** ':'-activation over the table (§13): the field gains the text ':' and
   *  the component focuses it with the caret after it (focusTick). */
  activateCmdline = (): void => {
    this.setCmdline({
      ...this.cmdline,
      value: ":",
      focusTick: this.cmdline.focusTick + 1,
      historyIndex: this.cmdline.history.length,
    });
  };

  /** Esc (§13): the field clears, the recall cursor resets; the component
   *  returns the focus to the table by blurring the input. */
  clearCommand = (): void => {
    this.setCmdline({ ...this.cmdline, value: "", historyIndex: this.cmdline.history.length });
  };

  /** ↑/↓ (§13.2 session part): over the in-session history, up = older,
   *  down = newer; past the newest entry the field falls back to "". */
  recallCommandHistory = (dir: number): void => {
    const step = recallHistory(this.cmdline.history, this.cmdline.historyIndex, dir >= 0 ? 1 : -1);
    this.setCmdline({ ...this.cmdline, value: step.text, historyIndex: step.index });
  };

  /** Enter (§13): submits the CURRENT FIELD TEXT. */
  submitCommand = (): Promise<ConsoleSnapshot> => this.submitText(this.cmdline.value);

  /** Merges the loaded store list into the in-session cycle (cmdline.ts
   *  mergeHistory: chronological, consecutive duplicates collapsed across
   *  the seam). The recall cursor rewinds to the empty draft past the
   *  MERGED newest entry (a seeded entry is not a field position); the
   *  field text is untouched. */
  private seedHistory = (loaded: readonly string[]): void => {
    const history = mergeHistory(loaded, this.cmdline.history);
    this.setCmdline({ ...this.cmdline, history, historyIndex: history.length });
  };

  /** One fire-and-forget store push (§13.2); a failed write keeps only the
   *  session list. A synchronous boundary failure is caught too (jsdom /
   *  missing bindings). */
  private pushHistory = (entry: string): void => {
    try {
      void historyCommands().historyPush(entry).catch(() => undefined);
    } catch {
      // Persistence is best-effort; the session history stays.
    }
  };

  /** §13 execute: one submitted text goes through the whole atomic flow —
   *  validate against the §13.1 registry FIRST, then dispatch the single
   *  wire action (every registry command is one backend call, so no partial
   *  execution is possible); failures surface through the existing error
   *  channel (the footer status area, §13.1) and NOTHING is sent. §13.2
   *  session part: every entered command joins the history (empty ones do
   *  not; consecutive duplicates collapse), and the field clears on submit.
   *  A bare/empty submission is a no-op (§13 boundary rule; see cmdline.ts). */
  executeCommand = (text: string): Promise<ConsoleSnapshot> => this.submitText(text);

  private submitText = (text: string): Promise<ConsoleSnapshot> => {
    const history = appendHistory(this.cmdline.history, text);
    if (history.length > this.cmdline.history.length) {
      // §13.2 (bead 7rf.2): the entered command joins the persistent history
      // too — the same trimmed entry the session stored, valid or not (ALL
      // entered commands go to the history; validate-then-execute changes
      // the wire call, not the storage rule). No-ops and consecutive
      // duplicates arrive here never (appendHistory skipped them), so an
      // entry is never pushed twice.
      this.pushHistory(history[history.length - 1] ?? "");
    }
    this.setCmdline({ ...this.cmdline, value: "", historyIndex: history.length, history });
    const result = resolveCommand(text, this.state.file?.load.lineCount ?? 0);
    if (result.ok) {
      // §13.1 (live round): the footer message is the LAST command's — a
      // successful command clears a previous failure. The clear rides the
      // load-error channel (the only error slot; "" is falsy, the footer
      // hides it) and NEVER fires while a load is in flight: the event
      // would drop the load's loading marker. When the command fails on
      // the wire below, the real error lands over it.
      if (this.state.loadingFile === null && this.state.error !== null && this.state.error !== "") {
        this.dispatch({ kind: "load-error", message: "" });
      }
      const command = result.command;
      if (command.kind === "system") {
        return command.action === "check-updates"
          ? this.checkForUpdates("manual")
          : Promise.resolve(this.getSnapshot());
      }
      if (command.kind === "clear") {
        return command.area === "filters"
          ? this.clearAllFilters()
          : command.area === "highlights"
            ? this.clearAllHighlights()
            : command.area === "pins"
              ? this.clearAllPins()
              : this.clearAllTimeRanges();
      }
      // §7 (design 2026-12-03): the time area dispatches on the AREA — the
      // mode field is "timerange" but unused here; the pattern (the flexible
      // time operand) goes to core VERBATIM.
      if (command.area === "time") {
        return this.addTimeRange(command.pattern);
      }
      return command.area === "filters"
        ? this.addFilter(command.mode, command.pattern)
        : command.area === "highlights"
          ? this.addHighlight(command.mode, command.pattern)
          : this.addPin(command.mode, command.pattern);
    }
    if (result.error !== null) {
      // §13.1: the message is shown to the user and the command is NOT
      // executed (not even partially) — nothing reached the wire above.
      this.dispatch({ kind: "load-error", message: result.error });
    }
    return Promise.resolve(this.getSnapshot());
  };

  // ---- §10.1 side panel (bead rhl.2) ----

  /** Pure panel dispatches: Ctrl+B, tab strip, splitter, tree search. */
  togglePanel = (): ConsoleSnapshot => {
    this.dispatch({ kind: "panel-toggle" });
    return this.getSnapshot();
  };

  /** Tab switch; the text RPC is a string boundary (the reducer's types
   *  cannot express an unknown tab), so unknown names fall back. */
  setPanelTab = (tab: string): ConsoleSnapshot => {
    const known = PANEL_TABS.find((candidate) => candidate === tab) ?? "categories";
    this.dispatch({ kind: "panel-tab", tab: known });
    return this.getSnapshot();
  };

  setPanelWidth = (px: number): ConsoleSnapshot => {
    this.dispatch({ kind: "panel-width", width: px });
    return this.getSnapshot();
  };

  /** Resizable table columns (design 2026-11-25-column-resize): the text
   *  RPC keys are a string boundary — unknown names change nothing, and
   *  the 20px clamp lives in the reducer (columnWidths.setWidth). */
  setColumnWidth = (key: string, px: number): ConsoleSnapshot => {
    const known = COLUMN_KEYS.find((candidate) => candidate === key);
    if (!known) {
      return this.getSnapshot();
    }
    this.dispatch({ kind: "column-set", key: known as ColumnKey, width: px });
    return this.getSnapshot();
  };

  /** Double-click on the border: the key returns to its §4 default — and
   *  the RESET persists (design: "save at the end of a drag / on reset",
   *  review finding 1: a memory-only reset silently rolled back on the
   *  next start). Unknown keys change nothing and commit nothing. */
  resetColumnWidth = (key: string): ConsoleSnapshot => {
    const known = COLUMN_KEYS.find((candidate) => candidate === key);
    if (!known) {
      return this.getSnapshot();
    }
    this.dispatch({ kind: "column-reset", key: known as ColumnKey });
    return this.commitColumnWidths();
  };

  /** Drag end: the user widths persist fire-and-forget (best-effort, like
   *  every settings write); the snapshot keeps holding the local widths. */
  commitColumnWidths = (): ConsoleSnapshot => {
    void settingsCommands()
      .setColumnWidths(serializeColumnWidths(this.state.columnWidths) as never)
      .catch(() => undefined);
    return this.getSnapshot();
  };

  setCategorySearch = (query: string): ConsoleSnapshot => {
    this.dispatch({ kind: "panel-search", query });
    return this.getSnapshot();
  };

  toggleExpansion = (path: string): ConsoleSnapshot => {
    this.dispatch({ kind: "panel-expansion-toggle", path });
    return this.getSnapshot();
  };

  /** Expand/collapse-all over the loaded file's tree (§10 action 5). */
  expandAllCategories = (expand: boolean): ConsoleSnapshot => {
    this.dispatch({ kind: "panel-expanded", expanded: expandedForToggleAll(this.flatCategories(), expand) });
    return this.getSnapshot();
  };

  /** The loaded file's flat category list; empty before a load (actions
   *  that need the tree no-op safely). */
  private flatCategories = (): { path: string }[] =>
    this.state.file?.load.categories ?? [];

  /** §10 category toggle: applies propagateToggle's differential through ONE
   *  bulk wire call (bead 3af: one lock hold, one invalidation — a read can
   *  no longer cache a mid-burst whitelist), then refetches the snapshot
   *  through mutateVisibility (selection remap included). */
  toggleCategory = (path: string, on: boolean): Promise<ConsoleSnapshot> => {
    const flat = this.flatCategories();
    if (flat.length === 0) {
      return Promise.resolve(this.getSnapshot());
    }
    const { add, remove } = propagateToggle([path], buildTree(flat), on);
    return this.mutateVisibility(async () => {
      await ipc().setCategoriesBulk(remove, add);
    });
  };

  /** Show all / Hide all toolbar toggle over every tree path (toggleAll
   *  differential; the All-checkbox row is gone since 2026-12-03). */
  setAllCategories = (on: boolean): Promise<ConsoleSnapshot> => {
    const flat = this.flatCategories();
    if (flat.length === 0) {
      return Promise.resolve(this.getSnapshot());
    }
    const { add, remove } = toggleAll(flat, on);
    return this.mutateVisibility(async () => {
      await ipc().setCategoriesBulk(remove, add);
    });
  };

  // ---- §8 search panel (bead 2wu.1) ----

  /** The slice's query as the RAW invoke must see it — always a string.
   *  Live-check fix: the headless mirror is a JS boundary where the TS
   *  parameter types do not hold (a missing argument arrives as
   *  undefined), and an undefined query reached Tauri as a null `pattern`
   *  ("invalid args pattern … expected a string"). */
  private safeQuery = (): string => {
    const query = this.state.search.query;
    return typeof query === "string" ? query : "";
  };

  /** The query is truthy enough to recompute: non-empty string. */
  private hasSearchQuery = (): boolean => this.safeQuery() !== "";

  /** 250 ms debounce of the searchVisible recompute (bead 2wu.1 design:
   *  no positions cap, the UI debounces instead). */
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped on every recompute start; a late response with a stale token is
   *  discarded instead of overwriting the newest matches. */
  private searchToken = 0;

  private cancelSearchRefresh = (): void => {
    if (this.searchTimer !== null) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
  };

  private scheduleSearchRefresh = (): void => {
    this.cancelSearchRefresh();
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      void this.refreshMatches();
    }, 250);
  };

  /** Depth of the visibility-mutation critical section (live round 3; bead
   *  3af made each differential ONE bulk wire call with a single backend
   *  invalidation, but a toggle still refetches the snapshot at the end of
   *  the round, so nested/overlapping mutations stay serialized here). */
  private mutating = 0;

  /** §8: Ctrl+F opens (a file must be loaded); the tumblers/query survive a
   *  close, so reopening rescans the same query against the current
   *  visibility and restarts from the selection downward. */
  openSearch = (): ConsoleSnapshot => {
    if (this.state.file === null) {
      return this.getSnapshot();
    }
    this.dispatch({ kind: "search-open" });
    // The open transition schedules through the dispatch hook (the panel is
    // open and the query is non-empty at this point).
    return this.getSnapshot();
  };

  /** §8: Esc closes; the arrows return to row navigation (App keydown). */
  closeSearch = (): ConsoleSnapshot => {
    this.cancelSearchRefresh();
    this.dispatch({ kind: "search-close" });
    return this.getSnapshot();
  };

  /** Tumbler state at the text-RPC boundary: "regex" | "simple" set that
   *  tumbler, anything else (including "plain") = both off (bead 2wu.1:
   *  clicking an active tumbler returns to plain; the UI never sends an
   *  unknown mode, so unknown strings fall back defensively). */
  setSearchMode = (mode: string): ConsoleSnapshot => {
    const known: SearchMode = mode === "regex" || mode === "simple" ? mode : null;
    this.dispatch({ kind: "search-mode", mode: known });
    return this.getSnapshot();
  };

  /** Typing dispatches immediately; positions refetch 250 ms after the
   *  last keystroke (scheduling through the dispatch hook). A missing/
   *  non-string argument (the headless mirror is an untyped JS boundary)
   *  coerces to "" — the boundary never stores, and the RAW invoke never
   *  sees, a non-string pattern. */
  setSearchQuery = (query: string): ConsoleSnapshot => {
    const value = typeof query === "string" ? query : "";
    this.dispatch({ kind: "search-query", query: value });
    return this.getSnapshot();
  };

  /** §8 cyclic match navigation: dir +1 = next, -1 = previous; the match's
   *  row becomes the selection (the ordinary click event, §4) and centers
   *  in the viewport via the table handle. A no-op without matches. */
  nextMatch = (dir: number): ConsoleSnapshot => {
    const s = this.state.search;
    if (!s.open || s.positions.length === 0 || s.current === null) {
      return this.getSnapshot();
    }
    const direction = dir >= 0 ? 1 : -1;
    const next = (s.current + direction + s.positions.length) % s.positions.length;
    this.dispatch({ kind: "search-current", current: next });
    this.followMatch(next);
    return this.getSnapshot();
  };

  /** The starting rule of every recompute (bead 2wu.1): the first match is
   *  looked up at-or-below the current selection's visible index — the
   *  smallest selected index; an empty selection starts from the top. */
  private selectionStartIndex = (): number => {
    const selected = this.state.selection.selected;
    return selected.length === 0 ? 0 : Math.min(...selected);
  };

  /** searchVisible recompute: replaces the slice's matches, derives the
   *  current match from the starting rule and selects/centers it (§8
   *  action 2: scroll and highlight the first match). An empty (or
   *  non-string — coerced) query or a closed panel clears the matches
   *  («0 of 0») WITHOUT an invoke: the empty pattern short-circuits
   *  locally per the backend contract. */
  private refreshMatches = async (): Promise<void> => {
    const search = this.state.search;
    if (!search.open || this.state.file === null) {
      return;
    }
    if (this.mutating > 0) {
      // Mid-differential: the recompute re-arms itself (and the mutation's
      // end-of-round snapshot dispatch re-arms it anyway); scanning a
      // partially-applied differential is exactly the live round-3 drift.
      this.scheduleSearchRefresh();
      return;
    }
    const query = this.safeQuery();
    if (query === "") {
      this.dispatch({ kind: "search-result", positions: [], current: null });
      return;
    }
    const token = ++this.searchToken;
    // The epoch at invoke time: the result belongs to the visible sequence
    // the backend saw when the scan started (with 1M+ rows it resolves
    // seconds later).
    const startEpoch = this.state.visibilityEpoch;
    let result: { total: number; positions: number[] };
    try {
      result = await ipc().searchVisible(search.mode ?? "plain", query);
    } catch (e) {
      // §2 error path: a failed recompute surfaces as a message, the
      // previous matches stay.
      this.dispatch({ kind: "load-error", message: String(e) });
      return;
    }
    if (token !== this.searchToken) {
      // A newer recompute owns the slice; it re-reads state at its own
      // resolution.
      return;
    }
    if (!this.state.search.open) {
      return;
    }
    if (this.state.visibilityEpoch !== startEpoch) {
      // Live round 2: the visible sequence moved under the scan — the
      // result belongs to an older sequence and must NOT land. The
      // correcting recompute reschedules HERE (self-healing: even when the
      // epoch change's own schedule was lost, nothing lands stale and
      // nothing stays one recompute behind).
      this.scheduleSearchRefresh();
      return;
    }
    const start = this.selectionStartIndex();
    // The current match is the first position at-or-below the start (its
    // INDEX into positions; positions are ascending). Cyclic read: when no
    // match sits at-or-below, the search wraps to the first match (§8).
    const foundIndex = result.positions.findIndex((p) => p >= start);
    const current =
      result.positions.length === 0
        ? null
        : foundIndex === -1
          ? 0
          : foundIndex;
    this.dispatch({ kind: "search-result", positions: result.positions, current });
    if (current !== null) {
      this.followMatch(current);
    }
  };

  /** A match becomes the selection (the click event, multi-select untouched)
   *  and centers via the existing scrollToRow table handle; no table
   *  (unit/headless runs) skips the scroll silently. */
  private followMatch = (matchIndex: number): void => {
    const visibleIndex = this.state.search.positions[matchIndex];
    if (visibleIndex === undefined) {
      return;
    }
    this.dispatch({ kind: "selection-click", index: visibleIndex });
    if (!this.table) {
      return;
    }
    void (async () => {
      const lineNo = await this.lineAt(visibleIndex);
      if (lineNo !== null && this.table) {
        this.table.scrollToRow(lineNo);
      }
    })();
  };
}

export const console_ = new UiConsole();
