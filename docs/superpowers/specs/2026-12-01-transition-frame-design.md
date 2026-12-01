# Design: visibility transition as one backend frame transaction

Owner directive, 2026-12-01 (round 3+ of toggle jitter, screenshots 22.54–22.55):
synchronize the whole visibility transition with a real synchronization primitive —
a single transactional exchange, no timeout-based fixes, no client-side joins of
racing actors. Owner's standing correction: **all logic lives in the Rust backend;
the UI is a very thin wrapper.**

This supersedes the transition part of
`2026-11-25-category-toggle-flicker-design.md` (stale-while-revalidate across
epochs). That design removed the blank flash but left a worse residue: the rows
map is index-keyed, index meanings change on every visibility change, and the
never-wiped map then paints rows from any past epoch until chunks land (mixed
non-monotonic frame, owner screenshots 2026-12-01 22.55.00). Steady-state
scrolling inside one epoch keeps the 2026-11-25 chunked refill unchanged.

## Intent

A visibility change (categories / filters / levels / pins / highlights — the
`visibilityEpoch` path, §7) must be **one atomic content+position swap prepared
entirely by the backend**, so there is nothing on the UI side to race.

## Root cause (verified 2026-12-01)

One transition is ~20+ async IPC round trips (snapshot fetch, ~log2(count) anchor
probes, selection remap probes, chunk loads planned over the *frozen* window).
Every round trip is a seam between two index spaces (old/new sequence). The
freeze/flip machinery (LogTable 2026-12-01 rounds 1–3) held the picture until the
anchor resolved, then painted the live rows map — which is a long-lived soup of
every past epoch's entries keyed by a re-keying index.

## Approaches

- **A — client-side futures-join + double buffer (rejected).** A pure-TS
  coordinator joins the anchor/remap/chunk futures before one swap. Keeps all
  seams; each future actor must be registered forever; ~19 probes keep flying;
  contradicts the owner's "backend does the work" rule.
- **B — backend frame transaction (chosen).** The backend, which owns the
  visible sequence, composes the ENTIRE new frame in one command reply: new
  rowCount, resolved anchor index, the anchor-aligned window's rows+spans, and
  the remapped selection. The UI's share is: capture viewport facts before the
  change, one await, one commit.

## Design

### 1. Core crate — pure frame composer (unit-tested by `cargo test`, no UI/IPC)

A new pure module in the engine crate, e.g. `engine::transition`:

```text
compose_frame(
  visible_count: usize,
  line_at: impl Fn(index) -> line_no,      // reads the backend's sequence
  first: Option<AnchorFacts>,              // { line: 1-based, offset_rows: i32 }
  pivot: Option<AnchorFacts>,
  viewport_rows: usize,
  overscan_rows: usize,
  selected_lines: &[u32],
) -> Frame
```

`Frame { anchor_index: Option<usize>, window_start, rows: Vec<Row>, selection: Vec<usize> }`

Ported semantics, reference `viewportAnchoring.ts` (delete the ported parts):

- anchor choice: pivot wins when non-null and on-screen (within `viewport_rows`),
  else first; when both null → empty frame (no capture possible).
- `anchor_index` = upper bound: first index whose `line_no >= anchor.line`
  (same "nearest continuation" semantics as `resolveLineIndex`); `None` when past
  the end (UI scrolls to the bottom, `anchorScrollTop(null)` semantics).
- window: `first_visible = anchor_index - offset_rows`;
  `window_start = clamp(first_visible - overscan_rows)`, window length
  `= viewport_rows + 2*overscan_rows` (clamped to the sequence); rows fetched
  through the existing row reader path (`get_rows_inner`).
- selection remap: exact port of `remapSelection` semantics
  (upper-bound index per line, dedupe, sorted) — the builder proves equality on
  shared test vectors (same inputs, same outputs as the retired TS functions).

STACK.md layer 1 already owns "anchor-based viewport preservation"; this moves
it back to where the stack file says it lives.

### 2. IPC — one new command

`transition_frame(first, pivot, viewportRows, overscanRows, selectedLines) →
TransitionFrame { snapshot: VisibilitySnapshot, rowCount, anchorIndex,
windowStart, rows: RowDto[], selection }` — specta-generated bindings, no
hand-written shapes (kit rule). `offset_rows` carries the anchor's px offset
already divided by `ROW_HEIGHT_PX`: px knowledge stays in the UI/adapter only;
the backend never learns the 18-px constant.

### 3. Console — the transition is now one serialized op

`mutateVisibility`: capture facts via the table's text-RPC ref (existing
`viewport()` shape + selected lines) → backend mutation command →
`transition_frame` → dispatch **one** reducer event
`{ kind: "transition", snapshot, frame }`. Deleted: `resolveRemapInput`,
console `lineAt`, the separate selection-remap dispatch, the remap race window.
Ops stay serialized by `enqueueVisibilityOp`; no overlap is possible.

### 4. LogTable — the seam-diet

Deleted outright: the frozen/flip trio (`frozenRows/frozenSpans/frozenSelection`,
`pendingScrollRef`), the async anchor-restore effect, the transition probes
(`lineAt` probes in the transition path), the remap-race band code
(`pivotLineRef` probe refresh; the band widener loses its reason — index
membership plus a same-commit selection is race-free).

Kept, thin: on the transition commit, ONE layout effect installs
`rows = frame.window map`, `spans`, `selection`, `displayCount = rowCount`, and
writes `scrollTop = anchorIndex*ROW - capturedOffsetPx` (clamped, px stays
local) — all pre-paint, one synchronous block. Between mutation dispatch and the
reply nothing re-renders the table: the old painted frame holds by construction.
Planner resets at the swap; subsequent scrolling refills as today (§ steady
state unchanged). `scrollToRow` (§8) and the planner keep the current
`resolveLineIndex`-style probing — out of scope here.

Stale-while-revalidate across epochs disappears BY CONSTRUCTION: the swap
replaces the map wholesale, so no entry of a past epoch can ever be painted.
The 2026-11-25 "no blank cells" goal is kept: the pre-change picture holds until
the complete new window swaps in.

## Edge cases (name them in tests)

- anchor line hidden → nearest continuation (upper bound); past end → bottom.
- `rowCount = 0` / no capture (mount-time, empty file) → fallback: today's
  plain `visibility` event path stays as the console fallback for a null capture.
- rapid toggles: ops serialized; each transition captures at its own dispatch
  (line-number capture is re-keying-safe).
- window clamped at both sequence edges; overscan covers the px/row rounding of
  `offset_rows`.

## Acceptance (headless-first, numbers, rule 1 shapes from `test_logs/`)

- `cargo test`: composer semantics (anchor hit / hidden / past-end / null
  capture; window clamps; remap equality vectors vs the retired TS semantics).
- Vitest: reducer `transition` event; adapter normalization (single point);
  LogTable swap test — one commit installs exactly the frame's rows, scrollTop
  and selection; a mid-arrival old epoch cannot paint (soup impossible).
- `window.__headless` scenario: on a loaded `test_logs/` file toggle a category
  — assert via text-RPC: zero `get_rows` calls between mutation and swap (probe
  count instrumentation), painted window == frame rows, anchor line at its
  captured offset ±1 row, band on the anchor row.

## Non-goals

- No planner/`get_rows` protocol change for steady-state scrolling; §8
  scroll-to-row stays as is. No backend walk-latency work (2026-11-25
  non-goal stands). UI visual acceptance stays retired (headless only).
