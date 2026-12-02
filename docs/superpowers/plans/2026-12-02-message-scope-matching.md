# Message-scope matching (search / pins / filters) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Search, pins, and filters match only the `message` field of a parsed line (highlights already do); before/after benchmarks produce a summary table.

**Architecture:** The shared matcher engine (`crates/logviewer-core/src/matching.rs`) is field-agnostic; callers choose the text. Today the visibility engine (bitset pass, scan walk, naive oracle), the search pass, and the UI pin mirror pass the full raw line; the change swaps their input to the lossy `message` bytes of the parsed line. For lines with no recognized fields the message is (nearly) the whole line, so degenerate-edge behavior is preserved by construction.

**Tech Stack:** Rust core (vitest-style dual-path oracles in `#[cfg(test)]`), criterion benches over `test_logs/` fixtures, TS pure modules + vitest.

**Spec:** `docs/FUNCTIONAL_SPEC.html` §5, §7, §8, §12 (and §9 already message-only). Spec wording currently says the match target is "строка" — updated in Task 5 to state message scope.

## Global Constraints

- Repo rule 1: never copy corpus content into any file; bench patterns stay generic digits (`PLAIN_PAT` style).
- Repo rule 5: headless-first — pure logic + vitest; no DOM poking.
- Naive dual-path oracles stay byte-identical to fast paths; change both sides in the same commit.
- Scoped gates while iterating (`cargo test -p logviewer-core visibility`, `npx vitest run src/pins.test.ts` from `ui/`); full gates (`cargo test --workspace`, clippy, ui build+vitest) once before the final commit.
- Rule 8 standing commit authority: commit per task, no push.
- Comments and files in English (rule 6).

## Review Focus

1. Pattern spanning a field boundary (e.g. bytes of category + space + message head) matched the raw line before, must NOT match now → test in Task 2.
2. Pattern present only in the timestamp/date part or only in the category text → not matched, while the same pattern in the message still is → tests in Task 2 (filters) and Task 2 (pins).
3. A line with no recognized prefix (edge shapes, plain format): message must cover the whole line, so behavior there is unchanged → test in Task 2.
4. Non-UTF-8 bytes: matching uses lossy bytes of the message range only → covered by the Task 2 raw/lossy assertion shape.
5. Spec drift: §7/§8/§12 must state message scope after the change → manual verification step in Task 5.

---

### Task 1: Bench additions + baseline run (BEFORE any behavior change)

**Files:**
- Modify: `crates/logviewer-core/benches/corpus.rs` (add one variant)
- Create: `docs/notes/bench-2026-12-02-message-scope.md` (numbers only)

- [ ] **Step 1:** In `bench_visibility` add a pin variant mirroring the filter one: `recompute_all_categories_one_pin` → `vis.add_pin(Matcher::plain(PLAIN_PAT))` (method exists, `visibility.rs:116`).
- [ ] **Step 2:** Run `cargo bench -p logviewer-core -- --save-baseline message-scope-before` from the workspace root. If a fixture is missing, note the skip.
- [ ] **Step 3:** Write the criterion summary (visibility / search / highlight groups, both fixtures) into the notes file. Counts and timings only (rule 1). Commit.
- This baseline must finish before Task 2 touches any core source.

### Task 2: Core — filters + pins on message (TDD)

**Files:**
- Modify: `crates/logviewer-core/src/visibility.rs` (paths at :383-393, :437-447, :471-491; comments at :384, :415-417, :441-443)
- Test: same file's `#[cfg(test)]` (invert `filters_match_the_full_raw_line` at :687; extend the naive-oracle test at :1096-1116)

**Interfaces (produced):** `pinned(&text, line_no)` / `matches_any_filter(&text, line_no)` signatures UNCHANGED; semantics change: `text` is now the lossy message bytes, not the raw line.

- [ ] **Step 1: Rewrite the failing tests.** Replace `filters_match_the_full_raw_line` with `filters_and_pins_match_only_the_message_field`, on the existing synthetic test model: (a) a pattern present only in the timestamp/date part of line 4 no longer matches; (b) a pattern present only in the category path no longer matches; (c) a pattern spanning the category/message boundary no longer matches; (d) the same pattern present in the message still matches; (e) a line with no recognized prefix (message = whole line) still matches its own text; (f) same assertions for `add_pin`. (Follow the existing helpers around :657 — synthetic inline models, never corpus content.)
- [ ] **Step 2:** Run `cargo test -p logviewer-core visibility` (workspace root). Expected: FAIL on the new assertions (old code matches raw).
- [ ] **Step 3: Implement.** In all three match paths, replace the raw-line text with the message: bitset pass (:386-393) and scan walk (:439-445) call `crate::parser::parse_parts(model.format(), line)` FIRST and use `String::from_utf8_lossy(parts.message)`; the scan walk's existing parse below is then reused (no double parse); the naive oracle (:477) uses `row.message` from `parsed_row` instead of `model.line_text`. Update the stale comments (:384, :417, :441, and the search comment at `src-tauri/src/ipc.rs` is Task 3). The `no_criteria` fast path (:418) stays untouched.
- [ ] **Step 4:** `cargo test -p logviewer-core` (whole crate — dual-path oracles must stay green). PASS.
- [ ] **Step 5:** Commit.

### Task 3: Search on message (TDD)

**Files:**
- Modify: `src-tauri/src/ipc.rs:811-822` (search pass; comments :813-815, :817)
- Test: `src-tauri/src/ipc.rs:2087` (`search_regex_and_simple_modes_match_the_core_matcher`) + one new raw-scope inversion test near it

- [ ] **Step 1: Failing test** on the test-model pattern set used by existing ipc tests: pattern present only in timestamp/category → not matched; pattern in message → matched (plain, regex, simple modes).
- [ ] **Step 2:** `cargo test -p logviewer search` (package name per `src-tauri/Cargo.toml`; verify before running). Expected: FAIL.
- [ ] **Step 3: Implement:** in the visible-list loop, `parse_parts(model.format(), model.line_bytes(index))` and match on its lossy message; delete the "raw text carries everything" comment block.
- [ ] **Step 4:** `cargo test -p logviewer` then full core suite. PASS. Commit.

### Task 4: UI pin-mirror on message (TDD)

**Files:**
- Modify: `ui/src/pins.ts:25-30, 48-70` (`SelectedRow.raw` → `SelectedRow.message`)
- Modify: `ui/src/LogTable.tsx:679` (`row.raw` → `row.message`; `RowDto.message` already exists)
- Test: `ui/src/pins.test.ts`

- [ ] **Step 1: Failing vitest:** pins.test.ts cases where the pattern is in non-message fields must not cover the row; message hits must.
- [ ] **Step 2:** `npx vitest run src/pins.test.ts` from `ui/`. FAIL.
- [ ] **Step 3:** Implement the rename + `pinCoversRow` on `message`; fix LogTable construction; update the `SelectedRow` doc comment (§12 wording: message-scope).
- [ ] **Step 4:** same vitest run. PASS. Commit.

### Task 5: Bench after-run, spec, summary table

**Files:**
- Modify: `crates/logviewer-core/benches/corpus.rs` (search_pass mirrors the new message path; doc comment)
- Modify: `docs/FUNCTIONAL_SPEC.html` §7, §8, §12 (Russian: state that patterns match the message field; keep §9 as is)

- [ ] **Step 1:** Update `search_pass` in the bench to the production loop's new shape (parse parts, lossy message); update its doc comment.
- [ ] **Step 2:** `npm --prefix ui run build` && full `npx vitest run` (ui/), `cargo test --workspace` + clippy — full gates once (rule 7).
- [ ] **Step 3:** `cargo bench -p logviewer-core -- --baseline message-scope-before`; append the criterion delta table to the notes file.
- [ ] **Step 4:** Spec edits (§7/§8/§12 wording only, Russian).
- [ ] **Step 5:** Commit; report the before/after summary table in chat (visibilidad recompute ×3 + pin variant, search ×3 modes, highlight ×3 modes, both fixtures). `bd close`.

## Bead

Create before Task 1: `bd add "Message-scope matching: search/pins/filters on message only"` with `[Spec ref]` §5/§7/§8/§12/§9, `[Actions]` = this plan's tasks, `[Acceptance]` = new message-scope tests pass, dual-path oracles green, full gates green, baseline+after bench recorded.
