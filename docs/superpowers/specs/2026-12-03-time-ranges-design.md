# Time Ranges — design (approved 2026-12-03)

Time-range filter: show only logs whose timestamp falls within one of the user's
time ranges. Owner approved variant **C (sidebar tab) + commands**, with the semantics
below. Mockup variants discussed in `docs/notes/time-filter-ui-variants.html`.

## Intent and why

Ad-hoc narrowing to a time window ("what happened between 10:10:10 and 10:10:12")
without typing a text pattern. Timestamps are time-of-day (`HH:MM:SS.mmm`, §3).

## Goals / non-goals / anti-goals

- Goal: several named time ranges, each toggleable, ORed among themselves.
- Goal: `:t` keyboard flow for adding; panel for inspecting/toggling/deleting.
- Non-goal: datetime ranges (date part never participates); no presets/quick pickers
  (no "last N minutes"); FHP presets do NOT include time ranges (owner, 2026-12-03).
- Anti-goal: any new always-visible band above the table (variant B rejected);
  no timeline minimap in this scope (variant D parked, can be added on top later).

## Semantics (§7)

`видима = (текстовый_фильтр ИЛИ нет_фильтров) И уровень И категория
        И (в_диапазоне ИЛИ нет_активных_диапазонов) ИЛИ пин`

- Multiple ranges OR between themselves; all must be inactive (or none defined) → no
  narrowing. Matching uses the time-of-day part of the parsed timestamp (for the
  second format the date-before-`T` part does not participate, §3).
- Pins bypass time ranges like every other filter. Level/category counts in the bar
  count active time ranges in.
- Disabled (unticked) ranges narrow nothing.

## Time parsing

Owner: input separator is free-form (`:` or `.`), 1–4 segments. Panel/display always
normalizes to full `HH:MM:SS.mmm`.

- Bare operand = the whole unit at its granularity:
  `10` → `10:00:00.000–10:59:59.999`; `10.10` → `10:10:00.000–10:10:59.999`;
  `10.10.10` → `10:10:10.000–10:10:10.999`; a millisecond segment makes it a point:
  `10.10.10.1` → `10:10:10.100`.
- `X - Y` → from `X` start to the end of `Y`'s unit inclusive:
  `10.10.10 - 10.10.12` → `10:10:10.000–10:10:12.999`.
- `X -` → from `X` start to end of file; `- Y` → from file start to end of `Y`'s unit
  (owner-approved assumptions, both flagged in the design discussion).
- Invalid/overflowing input (e.g. month `99`, `MM` > 59) → cmdline error, existing
  error display mechanism; nothing is added.

## UI (§10) and commands (§13)

- Fifth sidebar tab **Time** next to Categories · Filters · Highlights · Pinned.
  Anatomy per row, as every other list: checkbox (on/off), normalized display text
  `:t HH:MM:SS.mmm–HH:MM:SS.mmm` (open ends: `–EOF` / `start–`), delete ✕; disabled
  rows visually muted.
- Commands: `:t X [ - Y ]` adds; `:rmt` removes all time ranges (symmetry with `:rmf`).
- Save FHP / Load FHP are untouched; presets never carry time ranges.

## Implementation constraints (project rules)

- Pure parser/matcher modules in the core/UI-agnostic layer with vitest/rust tests;
  UI is a thin wiring layer (testable-apps rules). Optimized filter path gains the
  range predicate with a naive dual-path reference + equality test (dual-path oracle).
- Stub/text-RPC contracts mirror the raw IPC shapes; normalization only in the adapter.
- Headless acceptance via `window.__headless` state snapshots; visual checks retired.
- Spec update: new §-sections (parsing rules, semantics slot in §7, tab §10, commands
  §13) — spec is written in English, FUNCTIONAL_SPEC.html per owner decision stays in
  Russian for behavior truth; coordinate with owner on where the Russian text lands.

## What's left to the builder

- Exact wording/placement of the spec sections; naming of commands already fixed above.
- Whether `:t` off-toggle needs a keyboard path (none designed; checkbox only for now).
