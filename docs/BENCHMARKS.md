# BENCHMARKS (bead log_viewer2-7no.1, perf epic)

This doc is the project's performance table: it is where the `dual-path-oracle`
obligation 3 (recorded speedup) is discharged.

Criterion benches over the real `test_logs/` corpus. Harness:
`crates/logviewer-core/benches/corpus.rs`. The fixtures live in the local,
never-committed `test_logs/` folder (repo rule 1); when they are absent the
corresponding groups are skipped, so the bench binary never panics on a
machine without them.

## How to run

```bash
cargo bench -p logviewer-core   # from the workspace root
```

Per-group filtering (criterion): `cargo bench -p logviewer-core -- search_big`
etc. Compare runs: `cargo bench -- --save-baseline <name>` /
`--baseline <name>`.

## Machine / toolchain

- Model: Apple M4 (laptop, macOS power defaults)
- OS: macOS 27.0.1
- Compiler: rustc 1.99.1 (Homebrew), workspace edition 2024
- Criterion 0.5, release bench profile

## Corpus (facts only: paths, counts, formats — no contents)

Fixture paths are resolved as `<repo>/test_logs/<name>`. Short labels used in
bench group names:

| label | file | bytes | lines | format (§3) | avg line length |
|-------|------|-------|-------|-------------|-----------------|
| small | `TitleId-YBA91-Ksiva-6d865.txt` | 5,652,932 | 37,989 | A (ksiva) | ~149 B |
| big   | `log.txt` | 183,230,383 | 1,294,246 | B (plain) | ~142 B |

(The spec's rough shapes said "6.4M lines"; the measured corpus holds
1.29M lines on the big file. Categories count was not instrumented here.)

Search-pattern hit counts (the patterns are deliberately generic digit
patterns, chosen so no corpus content is ever copied into this repo — they
match timestamps of any log; treat the numbers as an upper-bound cost):

| matcher | big: matching lines of 1,294,246 visible |
|---------|------------------------------------------|
| plain `"0"` | 1,203,250 |
| regex `[0-9]+` | 1,294,246 |
| simple `"0"` | 1,203,250 |

Small file: all three match 37,989 of 37,989.

## Baselines (medians, single consistent run, warm machine)

Stages mirror the shell's real call paths (`src-tauri/src/ipc.rs`):
visibility = `visible_lines` recompute after a mutation; search = one pass
over the shell-cached visible list (`search_visible_inner`); highlight =
`highlights::row_spans` over a 10k-row window; get_rows = a 1000-row window at
50% of the cached visible list, lookup + field clones as the DTO conversion
does. Throughput is per row unless stated (GiB/s for scan).

| stage | small | big |
|-------|-------|-----|
| scan / open (mmap + offsets + format) | 519 µs (~10 GiB/s) | 24.2 ms (7.1 GiB/s) |
| scan / offsets only | 295 µs | 12.0 ms |
| scan / format detect | 28 ns | 72 ns |
| load whole file (setup, scan+parse+rollups) | 13 ms | 384 ms |
| parse 100k window, cold sweep | 9.54 ms (~4.0 Mrows/s) | 23.2 ms (~4.3 Mrows/s) |
| parse 100k window, warm | 9.59 ms | 22.1 ms |
| visibility recompute, empty whitelist (fresh default) | 2.06 ms | 59.6 ms |
| visibility recompute, all categories | 9.78 ms | 153.8 ms |
| visibility recompute, all categories + one plain filter | 9.69 ms | 222.4 ms |
| search plain over the full visible set | 4.36 ms | 135.8 ms |
| search regex over the full visible set | 2.36 ms | 77.4 ms |
| search simple over the full visible set | 3.03 ms | 98.8 ms |
| highlight spans, plain rule, 10k rows | 596 µs | 496 µs |
| highlight spans, regex rule, 10k rows | 2.35 ms | 1.13 ms |
| highlight spans, simple rule, 10k rows | 1.03 ms | 825 µs |
| get_rows, 1000 rows at 50% of visible | 17.9 µs | 15.7 µs |

Run notes: heavy groups (visibility, search on the big file) used 10 samples
per criterion's auto-adjust; the rest used the group default (20/100). The
second full run was compared to the first by criterion — the
`all_categories` whitelist grew ancestors between runs (fidelity fix), so the
relative-change lines of that run are meaningless; the absolute medians above
are from the second run only.

## After the recompute optimization (bead log_viewer2-6yf)

Same stages and stages names, same machine, one full run right after the
change (interned category paths + allowed bitmap, and one shared walk that
fills the visible list AND the §11 counters in a single pass):
`visibility recompute` = `visible_lines`, still the shell's per-mutation
pass, still 10 samples / 6 s.

| visibility recompute stage | small | big | measured factor vs baseline |
|---|---|---|---|
| empty whitelist (fresh default) | 1.78 ms | 58.8 ms | ~1.2x / ~1.0x |
| all categories | 2.54 ms | 75.7 ms | 3.9x / 2.0x |
| all categories + one plain filter | 5.08 ms | 148.3 ms | 1.9x / 1.5x |

Per-pass factors only. The snapshot-level mutation latency drops further: the
big all-categories snapshot used to cost two passes (153.8 ms visible + the
equivalent counter pass, ~308 ms total — the counter walk was not separately
benched, it reuses the same `visit` body) and now costs one 75.7 ms pass
(~4x aggregate, win 2). The empty-whitelist floor keeps its pre-optimization
cost: the interned index short-circuits to "no category allowed" without any
lookup, and the walk keeps its lossy+matcher work.

## Hot-spots (one line per file)

- **big (175 MB):** visibility full recompute was the slowest actionable
  stage; after the recompute optimization (log_viewer2-6yf, table above) the
  per-mutation snapshot is one 76 ms pass (list + §11 counters in a single
  walk; was 154 ms + a second full pass, 222 ms with one plain filter, now
  148 ms); search over the full visible set is next at 77–137 ms;
  everything windowed (parse 23 ms/100k, highlight ≤1.2 ms/10k,
  get_rows 16 µs/1000) is already instant-class.
- **small (5.4 MB):** no hot spot — worst stage is 4.4 ms (search plain),
  everything else ≤ 10 ms; the file is instant on this stage set.

## Follow-up: the 3 cheapest wins (measurement only — not implemented here)

1. **Intern category paths into ids + an id→allowed bitmap** (implemented in
   log_viewer2-6yf — measured 2.0x on the big all-categories pass, 3.9x on
   small; see the table above) — where:
   `visibility.rs::category_allowed` (with a category-id table built once in
   `workspace.rs::FileModel` at load). Why: every `visible_lines` iteration
   runs 1–3 `BTreeSet<String>` lookups per row over freshly-owned strings;
   with all categories enabled that is ~1.3M hash lookups + ancestor walks on
   the big file; a bitmap hit replaces them. Expected rough factor: ~2x on the
   154 ms all-categories recompute (also trims the 60 ms empty-whitelist
   floor slightly); filter/search paths see the same benefit because the same
   category check runs in `visit_pre_level`.
2. **One shared walk for visible_lines + level_counts** (implemented in
   log_viewer2-6yf — the snapshot's list and counters come from one
   `visible_with_counts` pass; aggregate factor in the table above) — where:
   `visibility.rs` (`visit_pre_level` already centralizes the row filter) +
   `src-tauri/src/ipc.rs::visibility_snapshot_inner`. Why: today every
   visibility mutation costs two full O(N) passes on the next snapshot
   (`visible_lines` 154 ms + `level_counts_excluding_levels`, another full
   walk) although both consume exactly the same pre-filter row stream.
   Expected rough factor: ~2x on aggregate mutation latency (one 154 ms-class
   pass instead of two); trivial refactor because the sink closure already
   receives every visited row.
3. **Incremental per-mechanism sets for single-toggle mutations** — where:
   `visibility.rs`. Why: levels/categories/filters each have a fixed membership
   that can be materialized as bitsets once at load (per-level and
   per-category bitsets are filter-independent; enabling a *filter* is the
   only row-text-dependent set). A level or category toggle then becomes a
   set operation over bitsets instead of a re-visit of 1.3M rows with the
   matcher and the lossy conversion per row. Expected rough factor: ~5–20x
   for toggles (222 ms → tens of ms class); filter pattern edits and new
   filters still need one real pass, so this does not replace win 1.
## Message-scope matching (bead log_viewer2-sjb, 2026-12-02)

Search, filters and pins (and highlights, already message-scoped) match the
parsed §3 message field only, not the raw line. Baseline
`message-scope-before` = the raw-line code (criterion baselines,
`--save-baseline message-scope-before` / `--baseline message-scope-before`);
"after" = the message-scoped code. Same machine as above. Patterns are the
bench constants (`PLAIN_PAT` "0", `[0-9]+`, `"0"`); match counts changed
because the match scope shrank (facts: small plain 37,989→8,463 hits,
big plain 1,203,250→1,011,302).

| group | fixture | before | after | Δ (criterion) |
|---|---|---|---|---|
| visibility recompute_all_categories | small | 141.60 µs | 141.30 µs | −0.7% (n.s.) |
| visibility recompute_all_categories_one_plain_filter | small | 141.80 µs | 129.25 µs | −8.8% |
| visibility recompute_all_categories_one_pin | small | 141.67 µs | 142.30 µs | +0.6% (n.s.) |
| visibility recompute_all_categories_one_plain_filter | big | 5.203 ms | 3.192 ms | median −44%, CI [−70%, +1.6%] (n.s. — high page-fault variance) |
| visibility recompute_all_categories_one_pin | big | 5.211 ms | 3.231 ms | median −44% (n.s., same variance) |
| search plain | small | 4.219 ms | 4.639 ms | +10.3% |
| search regex | small | 2.308 ms | 3.690 ms | +59.5% |
| search simple | small | 2.975 ms | 4.104 ms | +37.9% |
| search plain | big | 134.19 ms | 129.36 ms | −3.6% |
| search regex | big | 74.90 ms | 94.15 ms | +25.7% |
| search simple | big | 97.06 ms | 105.70 ms | +8.9% |
| highlight (all 3 modes) | both | — | — | unchanged code; deltas ±3.9% = run-to-run noise band |

Reading:

- Visibility (filters/pins) paid no measurable cost and likely got faster:
  the walk already parsed every judged line for the category/level fields,
  and the matcher now scans the message (a subset of the line) instead of
  the whole text; the bitset pass traded its lossy-raw match for a
  parse + lossy-message match, a wash to a small win.
- Search pays the newly added per-row parse (it never parsed before) on top
  of a matcher that now scans a shorter text: regex/simple on the small
  fixture pay the most in relative terms; on the big file plain got faster,
  regex +26%, simple +9%. Absolute worst case: big regex 74.9→94.1 ms per
  full-file pass over the visible set (~+19 ms over 1.29M visible lines).
