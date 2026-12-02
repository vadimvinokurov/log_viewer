# Time Ranges Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A time-range filter: user-given time intervals (`:t 10.10.10 - 10.10.12`) narrow the visible rows to those whose `HH:MM:SS.mmm` timestamp is inside them; ranges OR among themselves, toggle per-item, listed in a fifth sidebar tab "Time".

**Architecture:** New pure parse module `timerange.rs` in `logviewer-core` (flexible input → canonical `TimeRange`, ms-of-day math). The visibility engine gains a third criterion store (`time_ranges`) whose bitsets OR into the §7 universe as a fourth conjunct. IPC mirrors the filter command family (`add/set/remove/clear` + `*_inner` fns). UI adds a `Time` tab wired like `Filters`, plus `:t`/`:rmt` cmdline grammar. Flexible time parsing lives once, in core; the UI forwards the raw operand text.

**Tech Stack:** Rust (logviewer-core, src-tauri + tauri-specta bindings), React UI (vitest, headless `window.__headless` acceptance).

**Spec:** `docs/superpowers/specs/2026-12-03-time-ranges-design.md` (read together with this plan; owner-approved 2026-12-03). Spec-anchored facts referenced as FR-x below.

## Spec facts pinned (exact values)

- FR1 Formula (visibility.rs:222-228 base): `visible = pinned | (filters & category & level & time_mask)`; `time_mask = OR(enabled range bits)`, all-ones when no range is enabled. Pins bypass, level counts respect it (design §Semantics).
- FR2 Input grammar: separators `:` or `.` freely mixed, spaces ignored in operands, 1–4 segments; 1=digit-hour bucket, 2=minute bucket, 3=second bucket, 4=exact point. Bare operand X = its whole unit; `X - Y` = unit-start(X)…unit-end(Y) inclusive; `X -` = from X to EOF; `- Y` = file start to unit-end(Y) (spec §Time parsing).
- FR3 Validity: hh ≤ 23, mm ≤ 59, ss ≤ 59, mmm ≤ 999; invalid/overflow/empty → `Err`, nothing added. Canonical display always full `HH:MM:SS.mmm`; panel row text = `:t <from|start>–<to|EOF>` where open ends render `start` / `EOF` and an en-dash `U+2013` joins bounds (spec §UI; bare-operand rows normalize to two closed bounds, e.g. `:t 10.10` → `:t 10:10:00.000–10:10:59.999`).
- FR4 `:t` adds (one range per command call), `:rmt` clears all (design §Commands). FHP presets NEVER include time ranges; fhp module untouched. Timestamps have no date semantics — matching uses the already-normalized time-of-day text (`Row.time_id` → `FileModel::time_text`, format A's date-before-`T` is stripped at parse).
- FR5 UI anatomy: fifth tab "Time" after Pinned, row anatomy identical to FiltersTab (checkbox, command text, ✕, muted when off), empty state "(no time ranges)" (design §UI).

## Global Constraints

- Dual-path oracle: the bitset path keeps its scan twin and the naive reference in equality (`visible_with_counts_scan`, `visible_with_counts_reference`) — new criteria must satisfy both (project rule: dual-path-oracle).
- Headless acceptance via `window.__headless` + vitest before the UI task closes; no golden-PNG / live-window checks (owner, 2026-11-25).
- Raw IPC shapes are snake_case and mirrored verbatim in UI stubs; camelCase normalization only in `ui/src/ipcClient.ts`.
- All project files English; `docs/FUNCTIONAL_SPEC.html` sections written in Russian (owner exception, CLAUDE.md rule 1/6).
- Run JS gates from `ui/`; Rust gates from repo root. `cargo test --workspace` regenerates `ui/src/bindings.ts` (lib.rs test export) — commit the regenerated file whenever commands change.

## Review Focus

1. Invalid operand (`:t 99.10`, `:t`, `:t -`, `:t 10.10 10.11`, 5 segments) → IPC Err surfaced through the existing cmdline error display, nothing added; nothing partially applied. → Task 1 parse tests + Task 3 `add_time_range_inner` test + Task 4 resolveCommand test.
2. Mixed separators/shorthand (`:t 10:10.10 - 10.10.12`, `:t 10` single-digit hour) parse to the same ranges as their dotted form. → Task 1 parse tests.
3. Millisecond bounds are inclusive on both ends: `:t 10.10.10.1 - 10.10.10.5` matches the two point instants 100 and 500 ms (a row at 10:10:10.500 is IN). → Task 1 `contains` test + Task 2 engine test.
4. Datetime-format rows (date before `T`) match on the time-of-day part only. → Task 2 engine test with a `2026-01-01T10:10:11.000`-style line.
5. Zero enabled ranges (none or all unticked) narrow nothing — same as "no filters" today. → Task 2 engine test + Task 5 headless snapshot test.

---

### Task 1: Core time parser (`timerange.rs`)

**Files:**
- Create: `crates/logviewer-core/src/timerange.rs`
- Modify: `crates/logviewer-core/src/lib.rs` (add `pub mod timerange;`)

**Interfaces:**
- Produces (everything later depends on these):
  ```rust
  pub struct MsOfDay(pub u32); // 0..=86_399_999
  #[derive(Clone, Copy, PartialEq, Eq, Debug)]
  pub struct TimeRange { pub from: Option<MsOfDay>, pub to: Option<MsOfDay> }
  impl TimeRange {
      pub fn parse(raw: &str) -> Result<TimeRange, String>;
      pub fn command_text(&self) -> String; // FR3 canonical, ":t …" WITHOUT the ":t " prefix
      pub fn contains(&self, ms: MsOfDay) -> bool;
  }
  pub fn parse_display(text: &str) -> Option<MsOfDay>; // strict "HH:MM:SS.mmm", None on any deviation
  ```
- Bound helpers are private; `MsOfDay`/`TimeRange` need no accessors beyond the fields.

- [ ] **Step 1: Write failing tests** in `mod tests` of timerange.rs (inline `#[cfg(test)]`, the crate convention):
  - `parse_expands_bare_operands_by_granularity`: `parse("10")` == (10:00:00.000, 10:59:59.999); `parse("10.10")` → (10:10:00.000, 10:10:59.999); `parse("10.10.10")` → (10:10:10.000, 10:10:10.999); `parse("10.10.10.1")` → point (10:10:10.100, same).
  - `parse_range_spans_unit_bounds`: `parse("10.10.10 - 10.10.12")` == (10:10:10.000, 10:10:12.999); `parse("10.10 - 10.11")` == (10:10:00.000, 10:11:59.999).
  - `parse_open_ends`: `parse("10.10.10 -")` == (10:10:10.000, None); `parse("- 10.11")` == (None, 10:11:59.999); `parse("-")` is Err.
  - `parse_accepts_mixed_separators_and_spaces`: `parse("10:10.10 - 10.10.12")` and `parse(" 10 . 10 . 10 ")`-style variants equal their dotted equivalents (FR2).
  - `parse_rejects_invalid`: `""`, `"10.99"`, `"10.10.99"`, `"99.10"`, `"24.00"`, `"10.10.10.1000"`, `"1.2.3.4.5"`, `"10.10 10.11"` (two operands, no dash) → Err on all.
  - `command_text_renders_canonical`: `parse("10.10").command_text()` == `"10:10:00.000–10:10:59.999"`; from-open == `"10:10:10.000–EOF"`; to-open == `"start–10:11:59.999"` (FR3 strings, en-dash).
  - `contains_bounds_are_inclusive`: a range from `parse("10.10.10.1 - 10.10.10.5")` contains 100 and 500 ms but not 101 or 499.
  - `parse_display_strict`: `parse_display("10:10:10.100")` == some (36_610_100); `parse_display("10:10:10")` is None ("deviation from display format"); `parse_display("2026-01-01T10:10:11.000")` is None (engine only feeds post-T text — assert that guard).
- [ ] **Step 2: Run** `cargo test -p logviewer-core timerange` → FAIL (module functions not yet present beyond stubs).
- [ ] **Step 3: Implement** `parse` per FR2/FR3: trim; strip all ASCII spaces; split on `-` (1 or 2 operands, more → Err); per operand split runs of `:`/`.` into segments (1–4), all numeric; expand per granularity; validate ranges. `parse_display`: split once on `:`, then `.` on the seconds segment.
- [ ] **Step 4: Run** `cargo test -p logviewer-core timerange` → PASS (all new tests green; whole-crate `cargo test -p logviewer-core` still green).
- [ ] **Step 5: Commit** `feat(core): time-range parser — flexible input, canonical display, ms-of-day math`.

### Task 2: Engine integration (third criterion store)

**Files:**
- Modify: `crates/logviewer-core/src/visibility.rs` (engine + bitset/scan/reference paths + tests)

**Interfaces:**
- Consumes: Task 1 (`TimeRange`, `TimeRange::parse`, `command_text`, `contains`, `parse_display`).
- Produces:
  ```rust
  #[derive(Clone, Debug)] pub struct TimeRangeCriterion { pub range: TimeRange, pub enabled: bool }
  // Visibility methods (mirror the filter family, visibility.rs:102-153):
  pub fn add_time_range(&mut self, raw: &str) -> Result<&mut Self, String>
  pub fn set_time_range_enabled(&mut self, idx: usize, on: bool) -> &mut Self
  pub fn remove_time_range(&mut self, idx: usize) -> &mut Self
  pub fn clear_time_ranges(&mut self) -> &mut Self
  pub fn time_ranges(&self) -> &[TimeRangeCriterion]
  pub fn time_range_meta(&self) -> Vec<(String, bool)> // (command_text, enabled) — snapshot/IPC source of truth
  ```
- Formula change exactly per FR1: build per-range bitsets like per-criterion bits (pending pass inside `ensure_criterion_bits`), fold enabled ones with OR into `time_mask` (`!0` when none enabled), and AND it into the universe in `visible_with_counts_via_bits`, `visible_with_counts_scan` and `visible_with_counts_reference` alike. Per-row ms: resolve `model.time_text(row.time_id)` through a per-recompute `HashMap<u32, Option<MsOfDay>>` cache (times repeat densely; unparseable/None → never in range). Keep all three paths resolving ms through the same cache so the oracle equality is exact.

- [ ] **Step 1: Write failing tests** (`mod tests` of visibility.rs, helpers `MIX`/`model_from`/`all_categories` reused; test names in the crate's behavioral style):
  - `time_narrows_rows_by_timestamp`: model with rows at 10:10:09, 10:10:11, 10:10:13; `add_time_range("10.10.10 - 10.10.12")` → only the middle row visible; count reflects it.
  - `time_ranges_combine_with_or`: two disjoint ranges → union of their row sets visible.
  - `disabled_time_range_narrows_nothing` and `no_time_range_yields_all_ones`: unticked range / empty store leave visibility identical to before (Review Focus 5).
  - `pins_bypass_time_range`: pinned row outside the range stays visible; level counts universe includes it (`level_counts_respect_time_ranges`).
  - `time_ranges_use_timeofday_of_datetime_rows`: one line written as `2026-01-01T10:10:11.000 …` matches `:t 10.10.10 - 10.10.12` (FR4).
  - `invalid_time_raw_sets_nothing_and_errors`: `vis.add_time_range("99.99")` is Err, `time_ranges()` empty.
  - `time_range_paths_stay_in_parity`: extend the existing parity matrix (`bitset_path_matches_scan_and_naive_on_criteria_matrices`, visibility.rs:1184) with time-range combinations in the same matrix style.
- [ ] **Step 2: Run** `cargo test -p logviewer-core visibility` → FAIL.
- [ ] **Step 3: Implement** per Interfaces (formula per FR1; cache in the three walks).
- [ ] **Step 4: Run** `cargo test --workspace` → PASS (bindings regenerated as a side effect; `ui/src/bindings.ts` is NOT affected by core-only change — verify `git diff --stat ui/src/bindings.ts` is empty or commit whatever moved).
- [ ] **Step 5: Commit** `feat(core): time-range criterion — bitset, scan and naive paths in parity`.

### Task 3: IPC commands + snapshot plumbing

**Files:**
- Modify: `src-tauri/src/ipc.rs` (VisState + commands + `*_inner` fns + snapshot DTO + tests)
- Modify: `src-tauri/src/lib.rs:43-78` (`collect_commands!` registration)
- Generated: `ui/src/bindings.ts` (regenerated by running the tests — commit the result)

**Interfaces:**
- Consumes: Task 2 `Visibility` methods; `VisState` internals (`vis`, parallel meta vec) per ipc.rs:245-310 precedent.
- Produces (wire surface, snake_case raw):
  - Tauri commands, exact names/types: `add_time_range(raw: String) -> Result<(), String>`, `set_time_range_enabled(id: u32, on: bool)`, `remove_time_range(id: u32)`, `clear_time_ranges()` — ids are the 1-based list index, same convention as filters.
  - Snapshot visibility DTO gains `time_ranges: Vec<TimeRangeMetaDto>` with `TimeRangeMetaDto { id: u32, command: String, enabled: bool }` (fields as raw snake_case JSON keys: `id`, `command`, `enabled`).
  - `pub(crate) fn add_time_range_inner(vis: &VisState, raw: &str) -> Result<(), String>` (+ toggling/removal inline in their commands, matching how `remove_filter_inner` ipc.rs:552 carves out the pure core).

- [ ] **Step 1: Write failing tests** in ipc.rs `mod tests` (`*_inner` style, e.g. `add_time_range_inner_parses_normalized_and_persists`, `add_time_range_inner_rejects_invalid_raw`, `snapshot_lists_time_ranges_with_ids_and_enabled_flags`): drive a `VisState` as the filter tests at ipc.rs:1926-2018 do; assert the snapshot DTO shape verbatim (snake_case `command`/`enabled`).
- [ ] **Step 2: Run** `cargo test --workspace` → FAIL.
- [ ] **Step 3: Implement** DTO + commands + registration; run `cargo test --workspace` again → PASS; `ui/src/bindings.ts` now contains `addTimeRange`/`setTimeRangeEnabled`/`removeTimeRange`/`clearTimeRanges` — commit the regenerated file in the same commit.
- [ ] **Step 4: Commit** `feat(ipc): time-range commands and snapshot plumbing (add/set/remove/clear)`.

### Task 4: UI state + cmdline + console RPC

**Files:**
- Modify: `ui/src/cmdline.ts` (+ test), `ui/src/state.ts` (+ test), `ui/src/ipcClient.ts` (+ test), `ui/src/uiConsole.ts` (+ test)

**Interfaces:**
- Consumes: Task 3 bindings (`addTimeRange` etc.), raw snapshot field `time_ranges: {id, command, enabled}[]`.
- Produces:
  - `cmdline.ts`: `CommandArea` gains `"time"`; `PATTERN_COMMANDS`-adjacent dispatch — `parseCommand(":t 10.10.10 - 10.10.12")` returns `{ kind: "add", area: "time", mode: "timerange", pattern: "10.10.10 - 10.10.12" }` (`mode`'s type widens to `FilterMode | "timerange"`); `:rmt` → `{ kind: "clear", area: "time" }` via `CLEAR_COMMANDS`; empty operand after `:t` → usage error result (existing error channel of resolveCommand). The flexible time parser stays out of the UI — pattern text goes to core verbatim (FR2 lives once, in core).
  - `state.ts`: `export type TimeRangeItem = { id: number; command: string; enabled: boolean }`; `VisibilityState` gains `timeRanges: TimeRangeItem[]`; `"time"` joins `PanelTab`/`PANEL_TABS` (state.ts:177-178).
  - `ipcClient.ts`: `time_ranges` → `timeRanges` inside `fromSnapshot` (the single normalization point).
  - `uiConsole.ts`: `executeCommand` handles `area === "time"` add/clear; console RPC methods `addTimeRange(raw: string)`, `toggleTimeRange(id: number, on: boolean)`, `removeTimeRange(id: number)` flow through `mutateVisibility` (uiConsole.ts:719) calling the Task 3 bindings; `ConsoleSnapshot.validation` gains `timeRanges`.

- [ ] **Step 1: Write failing vitest tests** (from `ui/`): `cmdline.test.ts` — `parseCommand resolves :t with raw operand` and `:rmt` clear, plus the empty-operand usage error; `state.test.ts` — "time" joins PANEL_TABS and the reducer's panel-tab event; `ipcClient.test.ts` — `RAW_SNAPSHOT` gains `time_ranges: [{ id: 1, command: ":t 10:10:00.000–10:10:59.999", enabled: true }]` in snake_case, asserted camelCase after `fromSnapshot`; `uiConsole.test.ts` — console actions (`describe("console time-range actions (§7, design 2026-12-03)")`): add → stub called with raw string, toggle/remove flow through, clear via `:rmt`, snapshot exposes timeRanges; use the `__ipcStub` seam per uiConsole.test.ts:277.
- [ ] **Step 2: Run** `npx vitest run cmdline.test.ts state.test.ts ipcClient.test.ts uiConsole.test.ts` (from `ui/`) → FAIL.
- [ ] **Step 3: Implement** the four modules per Interfaces.
- [ ] **Step 4: Run** same command → PASS; then `npm --prefix ui run build` (tsc -b) → green.
- [ ] **Step 5: Commit** `feat(ui): time-range state, :t/:rmt cmdline grammar and console RPC`.

### Task 5: Time tab component + headless acceptance

**Files:**
- Create: `ui/src/timeRangesTab.ts` (+ `ui/src/timeRangesTab.test.ts`), `ui/src/TimeTab.tsx`
- Modify: `ui/src/SidePanel.tsx:28-33` (TAB_LABELS entry `{ tab: "time", label: "Time" }` + render), `ui/src/uiConsole.ts` (snapshot wiring if not done in Task 4), `ui/src/headless.ts` (+ test in `ui/src/headless.test.tsx`)

**Interfaces:**
- Consumes: Task 4 `TimeRangeItem`, `state.timeRanges`, `uiConsole` methods.
- Produces: fifth tab rendering mirrors `FiltersTab.tsx:65-97` anatomy row-for-row: `checkbox + item.command + ✕`, row class `dimmed` when disabled (opacity 0.45), empty state `"(no time ranges)"` (FR5). `headless.ts` gains `addTimeRange(raw)`, `toggleTimeRange(id, on)`, `removeTimeRange(id)` next to the filter actions (headless.ts:14-123).

- [ ] **Step 1: Write failing tests**: `timeRangesTab.test.ts` — commands are display-only (item.command verbatim), enabled→dimmed class mapping; `headless.test.tsx` — scenario `describe("headless time-range flow (§7, spec 2026-12-03)")`: via `window.__headless` call `executeCommand(":t 10.10.10 - 10.10.12")` on a loaded stub snapshot → `state().visibility.timeRanges` has one enabled item with canonical command, `visibleCount` narrowed; `toggleTimeRange(1, false)` → visibleCount back to full; `executeCommand(":rmt")` → `timeRanges` empty; invalid `executeCommand(":t 99.99")` → error surfaced in the console state, list unchanged (Review Focus 1 end-to-end).
- [ ] **Step 2: Run** `npx vitest run timeRangesTab.test.ts headless.test.tsx` (from `ui/`) → FAIL.
- [ ] **Step 3: Implement** the module, component, TAB_LABELS entry, headless actions.
- [ ] **Step 4: Run** full `npx vitest run` (from `ui/`) → PASS; `npm --prefix ui run build` → green.
- [ ] **Step 5: Commit** `feat(ui): Time tab — fifth sidebar list with headless acceptance`.

### Task 6: Spec update + full gates

**Files:**
- Modify: `docs/FUNCTIONAL_SPEC.html` (Russian; TOC + §3 note already true, add: §7 formula clause for time_mask and pins bypass; §10 Time tab anatomy; §13 `:t` / `:rmt` rows + parsing/normalization rules of FR2/FR3)

**Interfaces:** none (docs).

- [ ] **Step 1: Update FUNCTIONAL_SPEC.html**: new §10.3 "Time" subsection (tab anatomy, FR5 strings), §7 gains the time_mask conjunct sentence + пины обходят, §13 gains `:t` / `:rmt` with the FR2/FR3 rules and the exact canonical `HH:MM:SS.mmm–HH:MM:SS.mmm` display form; TOC entry numbers stay sequential.
- [ ] **Step 2: Verify**: `grep -c '10\.10' docs/FUNCTIONAL_SPEC.html` ≥ 4 and the TOC anchors resolve (no dangling hrefs).
- [ ] **Step 3: Full gates from repo root**: `cargo test --workspace` → green; `npm --prefix ui run build` → green; `npx vitest run` from `ui/` → green (counts recorded for the tag message if a release follows).
- [ ] **Step 4: Commit** `docs(spec): §7/§10/§13 — time-range filter behavior and grammar`.

## Self-review notes

- Spec coverage: FR1→Task 2, FR2/FR3→Tasks 1+4, FR4→Tasks 2/3/4 (fhp untouched; `:rmt`), FR5→Task 5, commands §13→Tasks 3/4/6. Design's "level counts respect ranges" pinned in Task 2. No open TBDs.
- Type consistency: names above (`add_time_range`, `set_time_range_enabled`, `TimeRangeMetaDto`, `TimeRangeItem`, `timeRanges`) are used identically in later tasks.
- Proportion: 4 signatures-bearing tasks, tests carry the values; implementer choices left: internal cache type in visibility walks, DTO plumbing details, panel component styling details (copy FiltersTab).
