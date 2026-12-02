//! Combined row-visibility engine (FUNCTIONAL_SPEC §7, §11, §12).
//!
//! The engine owns the visibility mechanisms of §7 plus the FR1
//! time ranges and answers two questions over a loaded `FileModel`:
//!
//! - `visible_lines`: the 1-based line numbers passing the combined rule
//!   `visible = (text filters empty OR matches at least one ACTIVE filter)
//!   AND level enabled AND category enabled AND ms-of-day inside some
//!   ACTIVE time range (FR1; the conjunct is all-ones with none enabled)
//!   OR pinned`. A pin (§12) bypasses filters, levels, categories and
//!   time ranges.
//! - `level_counts_excluding_levels`: per-level counters for the level
//!   buttons (§11). They IGNORE the level toggles: for each level they count
//!   the rows that would become visible if that level were enabled, i.e. the
//!   rows passing the text filters and the category rule (pins included).
//!
//! Categories are addressed by FULL path strings (`app/main/db`). The
//! enabled set is a whitelist: `categories_enabled` holds the enabled paths,
//! everything else is disabled. // spec interpretation: rows carry only
//! their exact category path, so the engine treats a category as disabled
//! when its exact path OR ANY ancestor prefix (`/`-separated) is absent from
//! the enabled set — §10 requires that disabling a node hides its children.
//!
//! spec interpretation (default state): a fresh `Visibility` enables all six
//! levels (level toggles are user opt-out, §11) and starts with an empty
//! category whitelist, i.e. every category is disabled; the UI populates the
//! set from `FileModel::categories` and the category tree nodes when a file
//! is loaded (§2.1 keeps category enablement as per-name state). The policy
//! for categories that appear after a reload is a UI concern (§2.1), not
//! part of this engine.

use std::collections::{BTreeSet, HashMap};

use crate::matching::Matcher;
use crate::parser::Level;
use crate::timerange::{MsOfDay, TimeRange};
use crate::workspace::{FileModel, LEVELS, LineBitset};

/// One user criterion with an on/off switch (filters, pins).
pub struct Criterion {
  pub matcher: Matcher,
  pub enabled: bool,
}

/// One FR1 time-range criterion with an on/off switch; the `TimeRange` was
/// parsed once at `add_time_range` time (`Err` never stores anything).
#[derive(Clone, Debug)]
pub struct TimeRangeCriterion {
  pub range: TimeRange,
  pub enabled: bool,
}

/// Combined visibility state over any loaded file (§7).
///
/// cx4.4: every criterion (filter, pin, time range) carries a cached line
/// bitset — the full-file membership of its matcher (per ms-of-day for
/// ranges), built in ONE pass at the next recompute after the criterion was
/// added (or after a file reload invalidates the cache by generation). With
/// the bitsets warm, a recompute is pure set algebra per the §7/FR1
/// formula: an ENABLED pin's rows bypass filters, categories, time ranges
/// and levels; everything else must pass the OR of the enabled filters'
/// bitsets (or no active filter at all), the enabled time ranges' bitsets
/// (OR again, all-ones when none are enabled), the category mask and the
/// enabled-level union. Enable/disable toggles and category/level clicks
/// therefore never stream the file again.
pub struct Visibility {
  /// Text filters; they combine with OR (§5, §7).
  filters: Vec<Criterion>,
  /// Pins; an active pin makes its rows visible unconditionally (§12).
  pins: Vec<Criterion>,
  /// FR1 time ranges; the enabled ones combine with OR into the walk's
  /// time conjunct (`all-ones` when none are enabled).
  time_ranges: Vec<TimeRangeCriterion>,
  /// Toggle per level, indexed in `LEVELS` order.
  levels_enabled: [bool; 6],
  /// Whitelist of enabled category paths (§7, §10): an absent path — or an
  /// absent ancestor prefix of the row's path — means "disabled".
  categories_enabled: BTreeSet<String>,
  /// The cx4.4 criterion bitsets, parallel to `filters`/`pins`; `None`
  /// marks a criterion whose membership has not been built for the current
  /// model generation yet (built in one pass by `ensure_criterion_bits`).
  filter_bits: Vec<Option<LineBitset>>,
  pin_bits: Vec<Option<LineBitset>>,
  /// The FR1 criterion bitsets (one per time range, parallel to
  /// `time_ranges`): row membership by ms-of-day. `None` marks a pending
  /// slot (built by `ensure_criterion_bits` in one row walk; generation
  /// invalidation applies like every criterion bitset).
  time_bits: Vec<Option<LineBitset>>,
  /// The `FileModel::generation` the bits were built against; 0 = none.
  bits_generation: u64,
}

impl Default for Visibility {
  fn default() -> Self {
    Self::new()
  }
}

/// Index of `level` in `LEVELS` order (mirrors `FileModel`'s rollups).
fn level_index(level: Level) -> usize {
  LEVELS
    .iter()
    .position(|&l| l == level)
    .expect("LEVELS covers all six levels")
}

impl Visibility {
  pub fn new() -> Visibility {
    Visibility {
      filters: Vec::new(),
      pins: Vec::new(),
      time_ranges: Vec::new(),
      levels_enabled: [true; 6],
      categories_enabled: BTreeSet::new(),
      filter_bits: Vec::new(),
      pin_bits: Vec::new(),
      time_bits: Vec::new(),
      bits_generation: 0,
    }
  }

  /// Add a text filter, enabled (§10.1: a new filter starts checked). Its
  /// bitset builds on the next recompute (one streamed pass — the same pass
  /// the pre-cx4.4 pipeline paid per recompute).
  pub fn add_filter(&mut self, matcher: Matcher) -> &mut Self {
    self.filters.push(Criterion { matcher, enabled: true });
    self.filter_bits.push(None);
    self
  }

  /// Remove the filter at `idx` (panics when out of range, like `Vec::remove`).
  pub fn remove_filter(&mut self, idx: usize) -> &mut Self {
    self.filters.remove(idx);
    self.filter_bits.remove(idx);
    self
  }

  /// Add a pin, enabled (§10.1: a new pin starts checked).
  pub fn add_pin(&mut self, matcher: Matcher) -> &mut Self {
    self.pins.push(Criterion { matcher, enabled: true });
    self.pin_bits.push(None);
    self
  }

  /// Remove the pin at `idx` (panics when out of range, like `Vec::remove`).
  pub fn remove_pin(&mut self, idx: usize) -> &mut Self {
    self.pins.remove(idx);
    self.pin_bits.remove(idx);
    self
  }

  /// Add a time range from its raw `:t` operand (the literal prefix stays
  /// with the IPC layer; the parser FR2 grammar handles the rest), enabled
  /// (§10.1: a new criterion starts checked). `Err` (`raw` fails FR2/FR3 —
  /// bad grammar, out-of-range values, reversed span) stores nothing; a new
  /// range's bitset builds on the next recompute.
  pub fn add_time_range(&mut self, raw: &str) -> Result<&mut Self, String> {
    let range = TimeRange::parse(raw)?;
    self.time_ranges.push(TimeRangeCriterion { range, enabled: true });
    self.time_bits.push(None);
    Ok(self)
  }

  /// Remove the time range at `idx` (panics when out of range, like `Vec::remove`).
  pub fn remove_time_range(&mut self, idx: usize) -> &mut Self {
    self.time_ranges.remove(idx);
    self.time_bits.remove(idx);
    self
  }

  pub fn set_time_range_enabled(&mut self, idx: usize, on: bool) -> &mut Self {
    self.time_ranges[idx].enabled = on;
    self
  }

  pub fn clear_time_ranges(&mut self) -> &mut Self {
    self.time_ranges.clear();
    self.time_bits.clear();
    self
  }

  /// The time-range criteria, in command order.
  pub fn time_ranges(&self) -> &[TimeRangeCriterion] {
    &self.time_ranges
  }

  /// (canonical `command_text`, enabled) per time range — the snapshot/IPC
  /// source of truth for the Time tab (canonical display, `start`/`EOF`
  /// ends, en-dash separator).
  pub fn time_range_meta(&self) -> Vec<(String, bool)> {
    self.time_ranges
      .iter()
      .map(|c| (c.range.command_text(), c.enabled))
      .collect()
  }

  pub fn set_level_enabled(&mut self, level: Level, on: bool) -> &mut Self {
    self.levels_enabled[level_index(level)] = on;
    self
  }

  pub fn set_category_enabled(&mut self, path: &str, on: bool) -> &mut Self {
    if on {
      self.categories_enabled.insert(path.to_owned());
    } else {
      self.categories_enabled.remove(path);
    }
    self
  }

  /// Currently enabled category paths (exact strings as set by the caller).
  pub fn categories_enabled(&self) -> &BTreeSet<String> {
    &self.categories_enabled
  }

  pub fn set_filter_enabled(&mut self, idx: usize, on: bool) -> &mut Self {
    self.filters[idx].enabled = on;
    self
  }

  pub fn set_pin_enabled(&mut self, idx: usize, on: bool) -> &mut Self {
    self.pins[idx].enabled = on;
    self
  }

  /// Sorted (ascending) 1-based line numbers of all visible rows.
  pub fn visible_lines(&mut self, model: &FileModel) -> Vec<u32> {
    self.visible_with_counts(model).0
  }

  /// For each level (in `LEVELS` order): rows that would be visible IF that
  /// level were enabled — text filters and categories applied, the level
  /// toggles ignored (§11).
  pub fn level_counts_excluding_levels(&mut self, model: &FileModel) -> [u64; 6] {
    self.visible_with_counts(model).1
  }

  pub fn filter_bits(&self, idx: usize) -> Option<&LineBitset> {
    self.filter_bits.get(idx).and_then(|slot| slot.as_ref())
  }

  pub fn pin_bits(&self, idx: usize) -> Option<&LineBitset> {
    self.pin_bits.get(idx).and_then(|slot| slot.as_ref())
  }

  /// Resident size of the built criterion bitsets (the cx4.4 benchmark
  /// composition line; one `line_count / 8` bitset per filter, pin and
  /// time range).
  pub fn criterion_bits_bytes(&self) -> usize {
    self
      .filter_bits
      .iter()
      .chain(self.pin_bits.iter())
      .chain(self.time_bits.iter())
      .flatten()
      .map(LineBitset::heap_bytes)
      .sum()
  }

  /// One shared recompute (§7, §11) — the single pass behind both
  /// `visible_lines` and `level_counts_excluding_levels`.
  ///
  /// cx4.4: the answer is always pure bit algebra over the load-time cache
  /// (`FileModel::visibility_bits`) plus the per-criterion bitsets; the
  /// "pins force the scan" cx4.3 deviation is gone. The per-criterion
  /// bitsets (re)build in ONE streamed pass inside `ensure_criterion_bits`
  /// whenever a criterion was added or the file's generation changed — the
  /// same single pass the pre-cx4.4 pipeline paid per recompute.
  pub fn visible_with_counts(&mut self, model: &FileModel) -> (Vec<u32>, [u64; 6]) {
    self.ensure_criterion_bits(model);
    self.visible_with_counts_via_bits(model)
  }

  /// The `§10` category rule over the cache's distinct leaf paths, one
  /// `path_allowed` decision per path, OR-ed into the recompute's flat word
  /// mask: the exact cx4.2 `CategoryIndex` logic reused as a bitset selector
  /// (rows carry only interned leaf categories — no id means no rows).
  fn build_category_mask(&self, bits: &crate::workspace::VisibilityBits) -> Vec<u64> {
    let mut mask = vec![0_u64; bits.flat_words()];
    let enabled = &self.categories_enabled;
    for (id, path) in bits.leaf_paths.iter().enumerate() {
      if CategoryIndex::path_allowed(path, enabled) {
        bits.leaves[id].or_into_flatten(&mut mask);
      }
    }
    mask
  }

  /// The full bitset recompute (cx4.4 + FR1). Per flat word (bit `i` =
  /// 1-based line `i + 1`):
  ///
  /// ```text
  /// effective_filter = OR(enabled filter bitsets)   — all-ones when none are enabled (§7)
  /// time_mask        = OR(enabled range bitsets)    — all-ones when none are enabled (FR1)
  /// pinned           = OR(enabled pin bitsets)      — §12: bypasses everything
  /// universe         = pinned | (effective_filter & time_mask & category_mask)
  ///                                                                     (§11 counters' rows)
  /// counts[l]        = popcount(level_bits[l] AND universe)          (toggles ignored)
  /// visible          = pinned | (effective_filter & time_mask & category_mask & level_union)
  /// ```
  ///
  /// The output lines are the `visible` set walked word by word in
  /// ascending order (the standing contract). No criterion bitset, no
  /// streamed pass — a recompute after the bits built never touches the
  /// file.
  fn visible_with_counts_via_bits(&self, model: &FileModel) -> (Vec<u32>, [u64; 6]) {
    let bits = model.visibility_bits();
    let words = bits.flat_words();
    let empty_out = || (Vec::new(), [0_u64; 6]);
    if words == 0 {
      return empty_out();
    }
    let cat = self.build_category_mask(bits);
    let any_enabled_filter = self.filters.iter().any(|c| c.enabled);
    let filters: Option<Vec<u64>> = if any_enabled_filter {
      let mut f = vec![0_u64; words];
      for (c, slot) in self.filters.iter().zip(self.filter_bits.iter()) {
        // All slots are built post-`ensure_criterion_bits`; a missing one
        // contributes nothing (a conservative lower bound, never wrong).
        if c.enabled
          && let Some(bs) = slot.as_ref()
        {
          bs.or_into_flatten(&mut f);
        }
      }
      Some(f)
    } else {
      None
    };
    let pinned: Option<Vec<u64>> = if self.pins.iter().any(|c| c.enabled) {
      let mut p = vec![0_u64; words];
      for (c, slot) in self.pins.iter().zip(self.pin_bits.iter()) {
        if c.enabled
          && let Some(bs) = slot.as_ref()
        {
          bs.or_into_flatten(&mut p);
        }
      }
      Some(p)
    } else {
      None
    };
    let time_mask: Option<Vec<u64>> = if self.time_ranges.iter().any(|c| c.enabled) {
      let mut t = vec![0_u64; words];
      for (c, slot) in self.time_ranges.iter().zip(self.time_bits.iter()) {
        // The same conservative lower bound as the filter slots: a missing
        // (pending) bitset contributes nothing — never wrong; the build pass
        // ran this recompute.
        if c.enabled
          && let Some(bs) = slot.as_ref()
        {
          bs.or_into_flatten(&mut t);
        }
      }
      Some(t)
    } else {
      None
    };
    if cat.iter().all(|&w| w == 0) && pinned.is_none() {
      // The empty-whitelist floor: no category survives §10 and no pin
      // bypasses — nothing can be visible or counted (cx4.3 shortcut).
      return empty_out();
    }
    // The §11 universe: rows passing filters + category, pins included.
    let mut universe = vec![0_u64; words];
    let mut visible = vec![0_u64; words];
    let mut level_union = vec![0_u64; words];
    let mut any_level = false;
    for (l, level_bits) in bits.levels.iter().enumerate() {
      if self.levels_enabled[l] {
        level_bits.or_into_flatten(&mut level_union);
        any_level = true;
      }
    }
    for (w, u) in universe.iter_mut().enumerate() {
      let c = cat[w];
      // `!0` = "no active filter narrows anything" (§7); the FR1 time
      // conjunct behaves the same when no range is enabled.
      let f = filters.as_ref().map_or(!0, |f| f[w]);
      let t = time_mask.as_ref().map_or(!0, |t| t[w]);
      let p = pinned.as_ref().map_or(0_u64, |p| p[w]);
      *u = p | (f & t & c);
      let lu = if any_level { level_union[w] } else { 0 };
      visible[w] = p | (f & t & c & lu);
    }
    let mut counts = [0_u64; 6];
    for (l, level_bits) in bits.levels.iter().enumerate() {
      counts[l] = level_bits.popcount_and(&universe);
    }
    // The extraction vector sees its exact final size once (cx4.3's
    // capacity seed): the sum of the enabled levels' counts (§11 counters
    // ignore the toggles) plus the pinned rows — every row belongs to one
    // level bitset, so the pinned membership is the pin mask's popcount. A
    // 20M-line output growing an unseeded `Vec` doubles through ~3x its
    // final size in realloc copies — a needless RSS spike.
    let pinned_count = pinned
      .as_ref()
      .map_or(0, |p| p.iter().map(|w| w.count_ones() as usize).sum());
    let mut lines: Vec<u32> = Vec::with_capacity(
      counts
        .iter()
        .zip(self.levels_enabled.iter())
        .filter(|(_, on)| **on)
        .map(|(c, _)| *c as usize)
        .sum::<usize>()
        + pinned_count,
    );
    for (w, &v) in visible.iter().enumerate() {
      let mut rest = v;
      if rest == 0 {
        continue;
      }
      let base = w as u32 * 64;
      while rest != 0 {
        let b = rest.trailing_zeros();
        rest &= rest - 1;
        // 0-based bit `i` is the 1-based line `i + 1`.
        lines.push(base + b + 1);
      }
    }
    (lines, counts)
  }

  /// The cx4.4 criterion-bitset build (log_viewer2-cx4.4 action 1): every
  /// unbuilt criterion gets a full-file membership bitset; ALL pending
  /// criteria share ONE streamed pass (one I/O walk, one marginal matcher
  /// evaluation per line each). A `LineNo` matcher's bitset is the trivial
  /// single bit — it never costs a scan. A file reload invalidates the
  /// whole cache by generation mismatch.
  fn ensure_criterion_bits(&mut self, model: &FileModel) {
    let generation = model.generation();
    if self.bits_generation != generation {
      for slot in self.filter_bits.iter_mut() {
        *slot = None;
      }
      for slot in self.pin_bits.iter_mut() {
        *slot = None;
      }
      for slot in self.time_bits.iter_mut() {
        *slot = None;
      }
      self.bits_generation = generation;
    }
    // Move unbuilt slots out (the scan closure cannot borrow `self` both
    // ways); each pending slot returns filled by index after the pass.
    let mut work: Vec<(u8, usize, LineBitset, &Matcher)> = Vec::new();
    for (idx, (slot, c)) in self.filter_bits.iter_mut().zip(self.filters.iter()).enumerate() {
      if slot.is_some() {
        continue;
      }
      match c.matcher.line_no_value() {
        Some(n) if n >= 1 => {
          let mut bs = LineBitset::new();
          // A line number beyond the file's end lands outside the flat
          // masks (the recompute ignores it — the matcher can't match).
          bs.set_bit(n as usize - 1);
          *slot = Some(bs);
        }
        _ => work.push((0, idx, LineBitset::new(), &c.matcher)),
      }
    }
    for (idx, (slot, c)) in self.pin_bits.iter_mut().zip(self.pins.iter()).enumerate() {
      if slot.is_some() {
        continue;
      }
      match c.matcher.line_no_value() {
        Some(n) if n >= 1 => {
          let mut bs = LineBitset::new();
          bs.set_bit(n as usize - 1);
          *slot = Some(bs);
        }
        _ => work.push((1, idx, LineBitset::new(), &c.matcher)),
      }
    }
    if !work.is_empty() {
      // One streamed pass for every pending criterion: the match text is the
      // §3 message field (§5/§7/§12 scoping — patterns match the parsed
      // message only), and `line_no` is the 1-based contract.
      model.scan_lines(&mut |line_no, line| {
        let text = String::from_utf8_lossy(crate::parser::parse_parts(model.format(), line).message);
        for (_, _, bs, matcher) in work.iter_mut() {
          if matcher.matches(&text, line_no) {
            bs.set_bit(line_no as usize - 1);
          }
        }
      });
    }
    for (kind, idx, bs, _) in work {
      if kind == 0 {
        self.filter_bits[idx] = Some(bs);
      } else {
        self.pin_bits[idx] = Some(bs);
      }
    }
    // Pending time-range bitsets (FR1): ONE chunked walk over the parsed
    // rows builds every pending slot — membership is per-row time-of-day,
    // not a matcher verdict, so the walk works on parsed ids through
    // `rows_window` pages (one window Vec + one pair of intern locks per
    // chunk, not per row) and resolves each row's ms through the shared
    // id-keyed `TimeMsCache` (`None` = unparseable time text — the row is
    // inside no range). Same amortization story as the matcher pass above:
    // one pass per added range (or per invalidated generation), no re-walk
    // on a pure toggle.
    let mut pending: Vec<(usize, TimeRange, LineBitset)> = self
      .time_ranges
      .iter()
      .enumerate()
      .filter(|&(idx, _)| self.time_bits[idx].is_none())
      .map(|(idx, c)| (idx, c.range, LineBitset::new()))
      .collect();
    if !pending.is_empty() {
      build_time_bits(model, &mut pending, TIME_BITS_CHUNK);
    }
    for (idx, _, bs) in pending {
      self.time_bits[idx] = Some(bs);
    }
  }

  /// The cx4.2 streaming walk, kept verbatim (the cx4.3 naive twin): the
  /// single §16-stage-2 pass behind the pre-cx4.3 `visible_with_counts` —
  /// and in production the route any ENABLED pin forces (§12: a pinned row
  /// bypasses categories, levels and filters, so every line must be judged).
  /// FR1: the walk applies the same time conjunct as the bitset algebra —
  /// the row's ms resolves through `time_ms_of_text`, whose input here is
  /// exactly the interned display text (`intern` keys by the lossy bytes of
  /// `parts.time`), so the equality with the other two walks is exact.
  pub fn visible_with_counts_scan(&self, model: &FileModel) -> (Vec<u32>, [u64; 6]) {
    // The interned-path index is rebuilt per recompute from the model's
    // distinct categories only — O(distinct paths), not O(rows).
    let index = CategoryIndex::build(model, &self.categories_enabled);
    let mut lines = Vec::new();
    let mut counts = [0_u64; 6];
    let any_time = self.time_ranges.iter().any(|c| c.enabled);
    // When no pin and no ACTIVE filter exists, nothing judges the line text
    // — the whole-line lossy copy (profiled at ~2x the parse cost over 13M
    // lines, §16 stage 2) is skipped and the walk uses only the borrowed
    // parse's category and level fields. An enabled time range keeps the
    // fast walk available: it judges ms-of-day, never the message text.
    let no_criteria = self.pins.is_empty() && self.filters.iter().all(|c| !c.enabled);
    model.scan_lines(&mut |line_no, line| {
      let parts = crate::parser::parse_parts(model.format(), line);
      // FR1 ms-of-day resolution (all three walks funnel through the same
      // rule); `None` = the row is inside no range. Zero cost when no range
      // is enabled.
      let time_ok = !any_time
        || self.passes_time(time_ms_of_text(&String::from_utf8_lossy(parts.time)));
      if no_criteria {
        // Pure category/level walk: the borrowed parse, no line-text copy.
        // Intern-table semantics: a missing category is the `uncategorized`
        // constant (§3); the lossy text is what the intern table would hold.
        let category = String::from_utf8_lossy(
          parts.category.unwrap_or(crate::parser::UNCATEGORIZED.as_bytes()),
        );
        if !time_ok || !index.row_allowed(self, &category) {
          return;
        }
        counts[level_index(parts.level)] += 1;
        if self.levels_enabled[level_index(parts.level)] {
          lines.push(line_no);
        }
        return;
      }
      // The match text is the §3 message field (§5/§7/§12 scoping): the
      // borrowed parse has run above, the criteria judge only its message
      // bytes (lossy, borrowed when valid). A pinned row bypasses every
      // mechanism, the FR1 range included (§12).
      let text = String::from_utf8_lossy(parts.message);
      let pinned = self.pinned(&text, line_no);
      // A row that no active filter selects — or no enabled range covers —
      // (and no pin holds) skips the category/level checks — the interned
      // category it would need is read from the same parse above.
      if !pinned && (!time_ok || !self.matches_any_filter(&text, line_no)) {
        return;
      }
      // Intern-table semantics: a missing category is the `uncategorized`
      // constant (§3); the lossy text is what the intern table would hold.
      let category = String::from_utf8_lossy(
        parts.category.unwrap_or(crate::parser::UNCATEGORIZED.as_bytes()),
      );
      if !pinned && !index.row_allowed(self, &category) {
        return;
      }
      counts[level_index(parts.level)] += 1;
      if pinned || self.levels_enabled[level_index(parts.level)] {
        lines.push(line_no);
      }
    });
    (lines, counts)
  }

  #[cfg(test)]
  /// The naive combined walk — the dual-path test oracle: identical
  /// row-by-row decisions to `visible_with_counts`, but every passing row
  /// re-walks its `/`-separated ancestor prefixes against the whitelist
  /// (rows come from the lazy windows; the window path itself is covered by
  /// the parser dual-path tests to be byte-identical to the eager reference).
  /// FR1: each row's ms-of-day resolves through the shared id-keyed
  /// `TimeMsCache`.
  fn visible_with_counts_reference(&self, model: &FileModel) -> (Vec<u32>, [u64; 6]) {
    let mut lines = Vec::new();
    let mut counts = [0_u64; 6];
    let count = model.line_count() as usize;
    let mut time_cache = TimeMsCache::new(model);
    for i in 0..count {
      let Some(row) = model.parsed_row(i) else { break };
      // §5/§7/§12 scoping: criteria judge the parsed message only.
      let text = row.message.as_str();
      let pinned = self.pinned(text, row.line_no);
      if !pinned
        && !(self.passes_time(time_cache.ms_of(row.time_id))
          && self.matches_any_filter(text, row.line_no)
          && self.category_allowed_reference(&model.category_text(row.category_id)))
      {
        continue;
      }
      counts[level_index(row.level)] += 1;
      if pinned || self.levels_enabled[level_index(row.level)] {
        lines.push(row.line_no);
      }
    }
    (lines, counts)
  }

  /// §7, §12: an ACTIVE pin makes its row visible unconditionally.
  fn pinned(&self, text: &str, line_no: u32) -> bool {
    self.pins.iter().any(|c| c.enabled && c.matcher.matches(text, line_no))
  }

  /// §7: a row passes when there is no active filter at all; otherwise at
  /// least one active filter must match (OR).
  fn matches_any_filter(&self, text: &str, line_no: u32) -> bool {
    !self.filters.iter().any(|c| c.enabled) || self.filters.iter().any(|c| c.enabled && c.matcher.matches(text, line_no))
  }

  /// FR1 row-level time rule: with no enabled range the conjunct is
  /// all-ones; otherwise at least one enabled range must contain the row's
  /// ms-of-day (OR). `None` = an unparseable time-of-day — the row is
  /// inside no range.
  fn passes_time(&self, ms: Option<MsOfDay>) -> bool {
    !self.time_ranges.iter().any(|c| c.enabled)
      || ms.is_some_and(|ms| self.time_ranges.iter().any(|c| c.enabled && c.range.contains(ms)))
  }

  #[cfg(test)]
  /// §10 through the engine's path lens, per-row (the naive reference kept
  /// as the oracle for `interned_category_paths_match_the_naive_reference`):
  /// the row's exact category path and every `/`-separated ancestor prefix
  /// must be in the enabled whitelist (disabling a node hides its children).
  fn category_allowed_reference(&self, path: &str) -> bool {
    CategoryIndex::path_allowed(path, &self.categories_enabled)
  }
}

/// Interned category table for one recompute (§10): every distinct category
/// path of the model gets an id plus a precomputed allowed bit meaning "the
/// exact path AND all ancestor prefixes are in the whitelist". Built at
/// recompute start over borrowed keys and dropped after the walk; the
/// `Visibility` struct holds no interior shared state (the shell's vis
/// mutex serializes recomputes), so the layout stays `Sync`-safe.
struct CategoryIndex<'m> {
  /// `false` when the whitelist is empty: no path can pass, ids/allowed
  /// stay empty and every row check short-circuits.
  any_enabled: bool,
  /// Full path -> id, over the model's distinct category keys.
  ids: HashMap<&'m str, u32>,
  /// Allowed bit per id, in the build enumeration order.
  allowed: Vec<bool>,
}

impl<'m> CategoryIndex<'m> {
  fn build(model: &'m FileModel, enabled: &BTreeSet<String>) -> CategoryIndex<'m> {
    if enabled.is_empty() {
      return CategoryIndex {
        any_enabled: false,
        ids: HashMap::new(),
        allowed: Vec::new(),
      };
    }
    let paths: Vec<&'m str> = model.categories().collect();
    let mut ids: HashMap<&'m str, u32> = HashMap::with_capacity(paths.len());
    for (id, path) in paths.iter().enumerate() {
      ids.insert(path, id as u32);
    }
    let allowed = paths.iter().map(|path| Self::path_allowed(path, enabled)).collect();
    CategoryIndex {
      any_enabled: true,
      ids,
      allowed,
    }
  }

  /// §10 over one distinct path: the exact path and every `/`-separated
  /// ancestor prefix must be in the whitelist. The same logic as
  /// `category_allowed_reference`, but run once per distinct path instead
  /// of once per row — that relocation is the whole optimization.
  fn path_allowed(path: &str, enabled: &BTreeSet<String>) -> bool {
    let mut prefix = path;
    loop {
      if !enabled.contains(prefix) {
        return false;
      }
      match prefix.rfind('/') {
        Some(i) => prefix = &prefix[..i],
        None => return true,
      }
    }
  }

  /// §10 for a row: one map lookup plus one bit. A path outside the
  /// interned set falls back to the naive per-row check (the reference
  /// logic), so parity never depends on the index being complete. An empty
  /// whitelist lets no path through at all, so the check stays O(1) without
  /// any lookup — the fresh-engine floor keeps its pre-interning cost.
  fn row_allowed(&self, vis: &Visibility, category: &str) -> bool {
    if !self.any_enabled {
      return false;
    }
    self.ids.get(category).map_or_else(
      || Self::path_allowed(category, &vis.categories_enabled),
      |&id| self.allowed[id as usize],
    )
  }
}

/// The ONE ms-of-day resolution every walk funnels through (FR1):
/// `TimeRange::parse_display` of a row's time-of-day display text. `None`
/// = the text deviates from the strict `HH:MM:SS.mmm` shape — the row is
/// inside no range.
fn time_ms_of_text(text: &str) -> Option<MsOfDay> {
  crate::timerange::parse_display(text)
}

/// Rows per `rows_window` fetch in the pending time-bitset walk: one window
/// Vec plus one pair of intern-table locks per this many rows instead of per
/// row (the matcher pass streams raw lines instead — this walk needs parsed
/// ids, so it pages).
const TIME_BITS_CHUNK: usize = 8192;

/// The FR1 pending slot walk (the only caller is `ensure_criterion_bits`;
/// `chunk` is production `TIME_BITS_CHUNK`): rows come in chunked
/// `rows_window` batches, each row's ms-of-day resolves through the shared
/// `TimeMsCache` — same semantics as the per-row form it replaced, whose
/// window cut was one row (`chunk = 1` reproduces it exactly, the unit
/// test's invariance anchor).
fn build_time_bits(
  model: &FileModel,
  pending: &mut [(usize, TimeRange, LineBitset)],
  chunk: usize,
) {
  let count = model.line_count() as usize;
  let mut time_cache = TimeMsCache::new(model);
  let mut offset = 0;
  while offset < count {
    let rows = model.rows_window(offset, chunk);
    if rows.is_empty() {
      break;
    }
    for row in &rows {
      let Some(ms) = time_cache.ms_of(row.time_id) else { continue };
      for (_, range, bs) in pending.iter_mut() {
        if range.contains(ms) {
          bs.set_bit(row.line_no as usize - 1);
        }
      }
    }
    offset += rows.len();
  }
}

/// Per-recompute ms-of-day memo for the walks holding `Row::time_id` (the
/// pending time-bitset build in `ensure_criterion_bits`, the naive
/// reference): time-of-day texts repeat densely, so the
/// `time_ms_of_text(model.time_text(id))` resolution memoizes by id (the
/// scan twin resolves the same text live — `intern` keys it by the exact
/// same lossy bytes, so the results are identical).
struct TimeMsCache<'m> {
  model: &'m FileModel,
  by_id: HashMap<u32, Option<MsOfDay>>,
}

impl<'m> TimeMsCache<'m> {
  fn new(model: &'m FileModel) -> TimeMsCache<'m> {
    TimeMsCache { model, by_id: HashMap::new() }
  }

  fn ms_of(&mut self, id: u32) -> Option<MsOfDay> {
    *self
      .by_id
      .entry(id)
      .or_insert_with(|| time_ms_of_text(&self.model.time_text(id)))
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::format::Format;

  // ---------------------------------------------------------------- helpers

  /// The mixed log, format A (KSIVA); line numbers are 1-based:
  ///
  /// | line | category      | level   | raw / message keywords      |
  /// |------|---------------|---------|-----------------------------|
  /// | 1    | app/main      | Error   | "LOG_ERR", "database failed"|
  /// | 2    | app/main      | Msg     | "started fine"              |
  /// | 3    | app/net       | Error   | "LOG_ERR", "timeout"        |
  /// | 4    | app           | Warning | "LOG_WRN", "disk"           |
  /// | 5    | uncategorized | Msg     | "standalone"                |
  /// | 6    | app/net       | Debug   | "retry"                     |
  const MIX: &[u8] = concat!(
    "2024-01-01T10:00:00.000 app/main LOG_ERR database failed\n",
    "2024-01-01T10:00:01.000 app/main LOG_MSG started fine\n",
    "2024-01-01T10:00:02.000 app/net LOG_ERR timeout\n",
    "2024-01-01T10:00:03.000 app LOG_WRN disk almost full\n",
    "2024-01-01T10:00:04.000 standalone\n",
    "2024-01-01T10:00:05.000 app/net LOG_DBG retry done\n",
  )
  .as_bytes();

  fn model_from(name: &str, data: &[u8]) -> FileModel {
    // The process id keeps concurrent cargo runs (other agents) from
    // truncating this file under our mmap (SIGBUS). The one-write-per-path
    // guard keeps parallel test THREADS of this process from truncating it
    // while another thread is reading the mapped file.
    static PREPARED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
      std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));
    let path = std::env::temp_dir().join(format!("{name}-{}.log", std::process::id()));
    let key = path.to_string_lossy().into_owned();
    let mut prepared = PREPARED.lock().unwrap();
    if std::fs::read(&path).map_or(true, |existing| existing != data) {
      std::fs::write(&path, data).unwrap();
    }
    prepared.insert(key);
    FileModel::load_path(&path).unwrap().0
  }

  fn mixed_model() -> FileModel {
    model_from("lv_visibility_mix", MIX)
  }

  /// Fresh engine with every category of `model` enabled — the §10 "All"
  /// checkbox state the UI reproduces on load. (The engine itself starts
  /// from an empty whitelist, see the module docs.)
  fn all_categories(model: &FileModel) -> Visibility {
    let mut vis = Visibility::new();
    for path in model.categories() {
      vis.set_category_enabled(path, true);
    }
    vis
  }

  // ------------------------------------------------------------------ tests

  #[test]
  fn no_filters_and_all_enabled_shows_everything() {
    let model = mixed_model();
    // Default levels are all on; "All" categories checked; no filters.
    assert_eq!(all_categories(&model).visible_lines(&model), vec![1, 2, 3, 4, 5, 6]);
  }

  #[test]
  fn active_filters_combine_with_or() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("failed")); // line 1 only
    assert_eq!(vis.visible_lines(&model), vec![1]);
    vis.add_filter(Matcher::plain("started")); // line 2 only
    assert_eq!(vis.visible_lines(&model), vec![1, 2]);
    vis.add_filter(Matcher::plain("retry")); // line 6 only
    assert_eq!(vis.visible_lines(&model), vec![1, 2, 6]);
  }

  #[test]
  fn disabled_filters_do_not_narrow() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("failed")).add_filter(Matcher::plain("timeout"));
    vis.set_filter_enabled(0, false).set_filter_enabled(1, false);
    // No ACTIVE filter at all -> the filters do not narrow (§7).
    assert_eq!(vis.visible_lines(&model), vec![1, 2, 3, 4, 5, 6]);
    vis.set_filter_enabled(1, true);
    assert_eq!(vis.visible_lines(&model), vec![3]);
  }

  #[test]
  fn removed_filter_is_gone() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("failed")).add_filter(Matcher::plain("retry"));
    vis.remove_filter(0);
    assert_eq!(vis.visible_lines(&model), vec![6]);
  }

  #[test]
  fn filters_and_pins_match_only_the_message_field() {
    let model = mixed_model();
    // Patterns living only in the timestamp ("10:00:03", line 4), the
    // category ("app/net"), or the level ("LOG_WRN") are not part of the
    // message, and a pattern spanning the level->message boundary
    // ("LOG_ERR database") no longer matches the raw line either
    // (§5/§7/§8/§12 scoping): an active filter matching nothing shows
    // nothing.
    for pattern in ["LOG_WRN", "10:00:03", "app/net", "LOG_ERR database"] {
      let mut vis = all_categories(&model);
      vis.add_filter(Matcher::plain(pattern));
      assert!(
        vis.visible_lines(&model).is_empty(),
        "filter {pattern} matched outside the message field"
      );
    }
    // A pattern inside the message still matches (line 1: "database failed").
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("database"));
    assert_eq!(vis.visible_lines(&model), vec![1]);
    // Degenerate edge: line 5 has no category/level, so its message is the
    // trailing text and it still matches there.
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("standalone"));
    assert_eq!(vis.visible_lines(&model), vec![5]);
    // Pins share the scope (§12): observe line 1 through the pin-override
    // path (level off, category off, filter holds the row hidden).
    let setup = |mut vis: Visibility, model: &FileModel| {
      vis.add_filter(Matcher::plain("database"));
      vis.set_level_enabled(Level::Error, false);
      vis.set_category_enabled("app/main", false);
      assert!(vis.visible_lines(model).is_empty());
      vis
    };
    for pattern in ["LOG_ERR", "10:00:00", "app/main", "LOG_ERR database"] {
      let mut vis = setup(all_categories(&model), &model);
      vis.add_pin(Matcher::plain(pattern));
      assert!(
        vis.visible_lines(&model).is_empty(),
        "pin {pattern} matched outside the message field"
      );
    }
    let mut vis = setup(all_categories(&model), &model);
    vis.add_pin(Matcher::plain("database"));
    assert_eq!(vis.visible_lines(&model), vec![1]);
    // Line-number criteria are unaffected (they never read the text).
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::line_no(5));
    assert_eq!(vis.visible_lines(&model), vec![5]);
  }

  #[test]
  fn level_off_hides_rows() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    vis.set_level_enabled(Level::Error, false);
    assert_eq!(vis.visible_lines(&model), vec![2, 4, 5, 6]);
    vis.set_level_enabled(Level::Msg, false);
    assert_eq!(vis.visible_lines(&model), vec![4, 6]);
  }

  #[test]
  fn category_disabled_by_exact_path_hides_rows() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    vis.set_category_enabled("app/net", false);
    assert_eq!(vis.visible_lines(&model), vec![1, 2, 4, 5]);
    // A path that was never enabled cannot be disabled twice to any effect.
    vis.set_category_enabled("app/net", false);
    assert_eq!(vis.visible_lines(&model), vec![1, 2, 4, 5]);
  }

  #[test]
  fn disabling_parent_path_hides_child_rows() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    // Rows of app/main and app/net survive while only their own exact path
    // matters; disabling the parent "app" hides every app* row at once
    // (§10: disabling a node hides it and its children).
    vis.set_category_enabled("app", false);
    assert_eq!(vis.visible_lines(&model), vec![5]);
  }

  #[test]
  fn ancestor_prefix_disabled_hides_child_even_if_child_enabled() {
    let model = mixed_model();
    // Children ("app/main", "app/net") explicitly enabled while the
    // ancestor "app" is not in the whitelist: the rows stay hidden because
    // a category is disabled when ANY ancestor prefix is disabled.
    let mut vis = Visibility::new();
    for path in ["app/main", "app/net", "uncategorized"] {
      vis.set_category_enabled(path, true);
    }
    assert_eq!(vis.visible_lines(&model), vec![5]);
  }

  #[test]
  fn categories_start_disabled_and_enable_by_exact_path() {
    let model = mixed_model();
    // Default state: empty whitelist -> nothing visible.
    let mut vis = Visibility::new();
    assert!(vis.visible_lines(&model).is_empty());
    vis.set_category_enabled("uncategorized", true);
    assert_eq!(vis.visible_lines(&model), vec![5]);
    assert!(vis.categories_enabled().contains("uncategorized"));
    vis.set_category_enabled("uncategorized", false);
    assert!(vis.categories_enabled().is_empty());
    assert!(vis.visible_lines(&model).is_empty());
  }

  #[test]
  fn pin_overrides_filter_level_and_category() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("failed")); // matches only line 1
    vis.set_level_enabled(Level::Error, false);
    vis.set_category_enabled("app/main", false); // line 1's category
    // Line 1 is hidden by all three mechanisms together.
    assert!(vis.visible_lines(&model).is_empty());
    // The pin bypasses all of them (§12).
    vis.add_pin(Matcher::plain("database"));
    assert_eq!(vis.visible_lines(&model), vec![1]);
  }

  #[test]
  fn disabled_pin_stops_overriding() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("failed"));
    vis.set_level_enabled(Level::Error, false);
    vis.set_category_enabled("app/main", false);
    vis.add_pin(Matcher::plain("database"));
    assert_eq!(vis.visible_lines(&model), vec![1]);
    vis.set_pin_enabled(0, false);
    assert!(vis.visible_lines(&model).is_empty());
  }

  #[test]
  fn removed_pin_is_gone() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("failed"));
    vis.add_pin(Matcher::line_no(5)).add_pin(Matcher::line_no(3));
    assert_eq!(vis.visible_lines(&model), vec![1, 3, 5]);
    vis.remove_pin(0);
    assert_eq!(vis.visible_lines(&model), vec![1, 3]);
  }

  #[test]
  fn level_counts_ignore_level_toggles() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    // No filters, all categories: two Error, one Warning, two Msg, one Debug.
    assert_eq!(vis.level_counts_excluding_levels(&model), [0, 2, 1, 2, 1, 0]);
    // Toggling levels off must not change the counters (§11), while the
    // actual visibility does lose the Error rows.
    vis.set_level_enabled(Level::Error, false).set_level_enabled(Level::Msg, false);
    assert_eq!(vis.level_counts_excluding_levels(&model), [0, 2, 1, 2, 1, 0]);
    assert_eq!(vis.visible_lines(&model), vec![4, 6]);
  }

  #[test]
  fn level_counts_respect_filters_and_categories() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("failed")); // Error row 1 only
    assert_eq!(vis.level_counts_excluding_levels(&model), [0, 1, 0, 0, 0, 0]);
    vis.set_category_enabled("app/main", false); // hides row 1 as well
    assert_eq!(vis.level_counts_excluding_levels(&model), [0, 0, 0, 0, 0, 0]);
  }

  #[test]
  fn level_counts_respect_pins() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("failed"));
    vis.set_level_enabled(Level::Error, false);
    // Pin on the Error line 3: counted for Error (a pinned row would be
    // visible at its level because the pin bypasses level toggles, §7/§12).
    vis.add_pin(Matcher::plain("timeout"));
    assert_eq!(vis.level_counts_excluding_levels(&model), [0, 2, 0, 0, 0, 0]);
    // ... and the pinned row is truly visible although its level is off.
    assert_eq!(vis.visible_lines(&model), vec![3]);
  }

  #[test]
  fn empty_model_yields_nothing() {
    let model = model_from("lv_visibility_empty", b"");
    assert_eq!(model.line_count(), 0);
    let mut vis = all_categories(&model);
    assert!(vis.visible_lines(&model).is_empty());
    assert_eq!(vis.level_counts_excluding_levels(&model), [0_u64; 6]);
  }

  // --------------------------------------------- shared walk + dual-path parity

  /// The single shared walk must agree with the two separate passes for any
  /// config: visible lines (level toggles + pins applied) and the §11
  /// counters (level toggles ignored).
  #[test]
  fn shared_walk_matches_the_two_separate_passes() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("LOG_WRN")); // line 4 only
    vis.set_level_enabled(Level::Error, false);
    vis.add_pin(Matcher::line_no(5)); // an uncategorized row
    let (lines, counts) = vis.visible_with_counts(&model);
    assert_eq!(lines, vis.visible_lines(&model));
    assert_eq!(counts, vis.level_counts_excluding_levels(&model));
  }

  #[test]
  fn shared_walk_on_empty_model_yields_nothing() {
    let model = model_from("lv_visibility_empty", b"");
    let mut vis = all_categories(&model);
    assert_eq!(vis.visible_with_counts(&model), (Vec::<u32>::new(), [0_u64; 6]));
  }

  /// cx4.3: the toggle recompute through the bitset cache (category off/on,
  /// level off/on, nested §10 paths with disabled parents) must produce line
  /// sets and level counts byte-identical to the streaming scan — the
  /// permanent dual-path oracle for the visibility cache.
  #[test]
  fn visibility_cache_equal_to_streaming_scan() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    // Category toggle: off, then on — both sides, exact sets and counters.
    vis.set_category_enabled("app/main", false);
    assert_eq!(vis.visible_with_counts(&model), vis.visible_with_counts_scan(&model));
    vis.set_category_enabled("app/main", true);
    assert_eq!(vis.visible_with_counts(&model), vis.visible_with_counts_scan(&model));
    // A disabled parent hides its children through the bitset path too, and
    // the level toggle rides the same cache.
    vis.set_category_enabled("app", false);
    vis.set_level_enabled(Level::Debug, false);
    assert_eq!(vis.visible_with_counts(&model), vis.visible_with_counts_scan(&model));
    assert_eq!(vis.level_counts_excluding_levels(&model), vis.visible_with_counts_scan(&model).1);
    vis.set_level_enabled(Level::Debug, true);
    assert_eq!(vis.visible_with_counts(&model), vis.visible_with_counts_scan(&model));
    // A leaf enabled while its ancestor is not: hidden either way (§10).
    let mut vis = Visibility::new();
    vis.set_category_enabled("app/main", true);
    assert_eq!(vis.visible_with_counts(&model), vis.visible_with_counts_scan(&model));
    assert!(vis.visible_lines(&model).is_empty());
  }

  /// The filtered recompute (cx4.3 walks only the mask survivors) keeps the
  /// streaming scan's line sets and §11 counters on the same file.
  #[test]
  fn visibility_cache_filtered_equal_to_streaming_scan() {
    let model = mixed_model();
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("LOG_"));
    assert_eq!(vis.visible_with_counts(&model), vis.visible_with_counts_scan(&model));
    vis.set_level_enabled(Level::Error, false);
    vis.set_category_enabled("app/net", false);
    assert_eq!(vis.visible_with_counts(&model), vis.visible_with_counts_scan(&model));
    // A filter that matches nothing (alone — filters OR, so it must replace
    // the "LOG_" one) still reports exact zero counters through the mask.
    vis.remove_filter(0);
    vis.add_filter(Matcher::plain("no-such-text"));
    assert_eq!(vis.visible_with_counts(&model), (Vec::<u32>::new(), [0_u64; 6]));
    assert_eq!(vis.visible_with_counts(&model), vis.visible_with_counts_scan(&model));
  }

  /// Deterministic generated row set (no test_logs/ content): 48 rows per
  /// format covering nested latin paths, unicode paths, and uncategorized
  /// rows, all six levels. Only counts and shapes — no corpus bytes.
  const GEN_PATHS: [&str; 10] = [
    "app",
    "app/main",
    "app/net",
    "app/main/db",
    "α",
    "α/β",
    "α/β/δ",
    "café/sélection",
    "svc",
    "путь/вложенный/узел",
  ];

  fn generated_model(format: Format) -> FileModel {
    let level_tags_a = ["LOG_CRT", "LOG_ERR", "LOG_WRN", "LOG_MSG", "LOG_DBG", "LOG_TRC"];
    let level_tags_b = ["crt", "err", "wrn", "msg", "dbg", "trc"];
    let mut data = String::new();
    for i in 0..48_u32 {
      if i % 11 == 7 {
        // A two-field line: uncategorized (§3), format-dependent prefix.
        let line = match format {
          Format::Ksiva => format!("2024-01-01T10:00:{:02}.000 standalone{}", i % 60, i),
          Format::Plain => format!("10:00:{:02}.000 standalone{}", i % 60, i),
        };
        data.push_str(&line);
        data.push('\n');
        continue;
      }
      let path = GEN_PATHS[i as usize % GEN_PATHS.len()];      let k = (i % 6) as usize;
      let line = match format {
        Format::Ksiva => format!(
          "2024-01-01T10:00:{:02}.{:03} {path} {} message {i}",
          i % 60,
          i % 1000,
          level_tags_a[k],
        ),
        Format::Plain => format!(
          "10:00:{:02}.{:03} 0.0{i} {} {path} message {i}",
          i % 60,
          i % 1000,
          level_tags_b[k],
        ),
      };
      data.push_str(&line);
      data.push('\n');
    }
    let prefix = if matches!(format, Format::Ksiva) { "lv_vis_parity_ksiva" } else { "lv_vis_parity_plain" };
    model_from(prefix, data.as_bytes())
  }

  /// Every category AND its ancestor prefixes enabled — the shell's
  /// post-load whitelist.
  fn all_with_ancestors(path: &str, set: &mut Visibility) {
    let mut prefix: &str = path;
    loop {
      set.set_category_enabled(prefix, true);
      match prefix.rfind('/') {
        Some(i) => prefix = &prefix[..i],
        None => break,
      }
    }
  }

  /// Dual-path oracle: the bitset fast path (cx4.3) and the streaming scan
  /// twin must decide the naive per-row ancestor walk row by row — identical
  /// line sets and level counts on all three paths.
  fn check_parity(vis: &mut Visibility, model: &FileModel, ctx: &str) {
    assert_eq!(
      vis.visible_with_counts(model),
      vis.visible_with_counts_reference(model),
      "parity failed (dispatch vs naive): {ctx}"
    );
    // The streaming scan twin (the cx4.2 walk, kept for reference and as the
    // naive oracle twin) must agree with the dispatch too — the dispatch may
    // route through either path, so both are held to the same result.
    assert_eq!(
      vis.visible_with_counts(model),
      vis.visible_with_counts_scan(model),
      "parity failed (dispatch vs streaming scan): {ctx}"
    );
    assert_eq!(
      vis.visible_with_counts_scan(model),
      vis.visible_with_counts_reference(model),
      "parity failed (streaming scan vs naive): {ctx}"
    );
    // The full bitset path (cx4.4) directly, bypassing nothing: with the
    // cx4.4 formula pins resolve through their own bitsets (§12), so the
    // equality must hold for every state — enabled pins included.
    assert_eq!(
      vis.visible_with_counts_via_bits(model),
      vis.visible_with_counts(model),
      "parity failed (bitset path vs dispatch): {ctx}"
    );
  }

  #[test]
  fn interned_category_paths_match_the_naive_reference() {
    for (format_label, format) in [("a", Format::Ksiva), ("b", Format::Plain)] {
      let model = generated_model(format);

      // Full whitelist with ancestors: plenty of visible rows.
      let mut vis = Visibility::new();
      for path in model.categories() {
        all_with_ancestors(path, &mut vis);
      }
      check_parity(&mut vis, &model, &format!("[{format_label}] all enabled"));
      let (lines, _) = vis.visible_with_counts(&model);
      assert!(!lines.is_empty(), "[{format_label}] all enabled must show rows");

      // Empty whitelist: nothing visible, both engine paths hidden.
      check_parity(&mut Visibility::new(), &model, &format!("[{format_label}] empty whitelist"));
      let mut fresh = Visibility::new();
      let (lines, counts) = fresh.visible_with_counts(&model);
      assert!(lines.is_empty(), "[{format_label}] empty whitelist must hide all");
      assert_eq!(counts, [0_u64; 6]);

      // Leaf paths only: the missing ancestors hide the leaves (§10).
      let mut vis = Visibility::new();
      for path in ["app/main/db", "α/β/δ", "uncategorized"] {
        vis.set_category_enabled(path, true);
      }
      check_parity(&mut vis, &model, &format!("[{format_label}] leaves only"));

      // Parents disabled on top of a full whitelist.
      let mut vis = Visibility::new();
      for path in model.categories() {
        all_with_ancestors(path, &mut vis);
      }
      vis.set_category_enabled("app", false);
      vis.set_category_enabled("α", false);
      check_parity(&mut vis, &model, &format!("[{format_label}] parents disabled"));

      // A mid-node disabled: its children hide too.
      let mut vis = Visibility::new();
      for path in model.categories() {
        all_with_ancestors(path, &mut vis);
      }
      vis.set_category_enabled("путь/вложенный", false);
      vis.set_category_enabled("café", false);
      check_parity(&mut vis, &model, &format!("[{format_label}] mid nodes disabled"));

      // Pins: pinned rows bypass the category rule entirely (§12).
      vis.set_category_enabled("app", false);
      vis.add_pin(Matcher::line_no(2)).add_pin(Matcher::line_no(17));
      // And a filter narrows the passing set (OR semantics).
      vis.add_filter(Matcher::plain("message"));
      check_parity(&mut vis, &model, &format!("[{format_label}] pins + filter + disabled parents"));

      // Level toggles off must not disturb the per-level counters.
      vis.set_level_enabled(Level::Error, false);
      vis.set_level_enabled(Level::Trace, false);
      check_parity(&mut vis, &model, &format!("[{format_label}] pins + filter + levels off"));
      let (lines, _) = vis.visible_with_counts(&model);
      assert!(!lines.is_empty(), "[{format_label}] pins must stay visible");

      // Disabled pin: the rows fall back under the category rule.
      vis.set_pin_enabled(0, false);
      check_parity(&mut vis, &model, &format!("[{format_label}] half-disabled pins"));
    }
  }

  // --------------------------------------------- cx4.4 per-criterion bitsets

  /// Lines covered by a criterion bitset (the ascending 1-based contract).
  fn bitset_lines(bs: &LineBitset, words: usize) -> Vec<u32> {
    let mut flat = vec![0_u64; words];
    bs.or_into_flatten(&mut flat);
    flat
      .iter()
      .enumerate()
      .flat_map(|(w, &word)| {
        (0..64)
          .filter(move |&b| word & (1u64 << b) != 0)
          .map(move |b| (w * 64 + b) as u32 + 1)
      })
      .collect()
  }

  /// The cx4.4 criterion cache: the recompute builds one bitset per filter
  /// and per pin, and every bitset holds exactly the rows its matcher
  /// selects over the parsed message field (§5/§7/§12 scoping, 1-based
  /// number — the naive membership). The boundary-spanning pattern pins the
  /// scope: a raw-scope leak anywhere in the bitset pass fails here.
  #[test]
  fn criterion_bitsets_hold_the_matcher_membership() {
    let model = generated_model(Format::Ksiva);
    let words = model.visibility_bits().flat_words();
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("message"));
    vis.add_filter(Matcher::plain("standalone"));
    // Spans the level->message boundary: matches no message, so the
    // membership oracle must hold the bitset empty against raw-scope leak.
    vis.add_filter(Matcher::plain("LOG_DBG message"));
    vis.add_filter(Matcher::line_no(7));
    vis.add_pin(Matcher::line_no(11));
    vis.add_pin(Matcher::plain("message 4"));
    let _ = vis.visible_with_counts(&model);
    let naive_lines = |matcher: &Matcher| -> Vec<u32> {
      let mut out = Vec::new();
      for i in 0..model.line_count() as usize {
        let row = model.parsed_row(i).expect("row in range");
        if matcher.matches(row.message.as_str(), row.line_no) {
          out.push(row.line_no);
        }
      }
      out
    };
    for (idx, c) in vis.filters.iter().enumerate() {
      let bits = vis
        .filter_bits(idx)
        .unwrap_or_else(|| panic!("filter {idx} has no bitset"));
      assert_eq!(bitset_lines(bits, words), naive_lines(&c.matcher), "filter {idx}");
    }
    for (idx, c) in vis.pins.iter().enumerate() {
      let bits = vis
        .pin_bits(idx)
        .unwrap_or_else(|| panic!("pin {idx} has no bitset"));
      assert_eq!(bitset_lines(bits, words), naive_lines(&c.matcher), "pin {idx}");
    }
  }

  /// The cx4.4 dispatch with the full bitset formula: EVERY combination of
  /// filter enable states, pin enable states, level toggles and category
  /// restrictions must decide exactly what the streaming scan and the naive
  /// per-row reference decide — multi-filter on/off mixes, pins inside
  /// disabled categories, and the §12 level bypass included.
  #[test]
  fn bitset_path_matches_scan_and_naive_on_criteria_matrices() {
    for (format_label, format) in [("a", Format::Ksiva), ("b", Format::Plain)] {
      let model = generated_model(format);
      let categories: Vec<String> = model.categories().map(str::to_owned).collect();
      for (cat_label, whitelist) in [("all", 0_u8), ("parents off", 1_u8), ("leaves only", 2_u8)] {
        let mut vis = Visibility::new();
        match whitelist {
          0 => {
            for path in &categories {
              all_with_ancestors(path, &mut vis);
            }
          }
          1 => {
            for path in &categories {
              all_with_ancestors(path, &mut vis);
            }
            vis.set_category_enabled("app", false);
            vis.set_category_enabled("α", false);
          }
          _ => {
            for path in ["app/main/db", "α/β/δ", "uncategorized"] {
              vis.set_category_enabled(path, true);
            }
          }
        }
        vis.add_filter(Matcher::plain("message")); // f0: most rows
        vis.add_filter(Matcher::plain("standalone")); // f1: the 2-field rows
        vis.add_filter(Matcher::line_no(10)); // f2: exactly one row
        vis.add_pin(Matcher::plain("message 1")); // p0: several rows
        vis.add_pin(Matcher::line_no(41)); // p1: one row
        // All criteria start disabled (the cx4.4 off-state floor), then the
        // matrix walks every enable combination.
        for f in [0_usize, 1, 2] {
          vis.set_filter_enabled(f, false);
        }
        for p in [0_usize, 1] {
          vis.set_pin_enabled(p, false);
        }
        check_parity(&mut vis, &model, &format!("[{format_label}/{cat_label}] all off"));
        for f2 in [false, true] {
          for f1 in [false, true] {
            for f0 in [false, true] {
              vis.set_filter_enabled(0, f0);
              vis.set_filter_enabled(1, f1);
              vis.set_filter_enabled(2, f2);
              for p1 in [false, true] {
                for p0 in [false, true] {
                  vis.set_pin_enabled(0, p0);
                  vis.set_pin_enabled(1, p1);
                  for (lvl_label, off) in
                    [("levels on", 0_u8), ("err+trc off", 1_u8), ("all levels off", 2_u8)]
                  {
                    vis.set_level_enabled(Level::Error, off == 0);
                    vis.set_level_enabled(Level::Trace, off == 0);
                    check_parity(
                      &mut vis,
                      &model,
                      &format!("[{format_label}/{cat_label} f={f0}{f1}{f2} p={p0}{p1} {lvl_label}]"),
                    );
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  /// §12 through the bitset path: an enabled pin bypasses filters, its
  /// disabled category and its disabled level (the row stays visible), and
  /// the §11 counter counts it — the cx4.4 formula, not the pin-forced scan.
  #[test]
  fn enabled_pin_bypasses_disabled_category_and_level_in_bits() {
    let model = generated_model(Format::Ksiva);
    // Line 8 (i=7) is a two-field line: UNCATEGORIZED (a category the tiny
    // whitelist hides), level Msg, message "standalone7".
    let mut vis = Visibility::new();
    vis.set_category_enabled("α", true); // a whitelist hiding line 8's category
    vis.add_filter(Matcher::plain("message")); // an active filter it also fails
    vis.set_level_enabled(Level::Msg, false); // and its level is off
    vis.add_pin(Matcher::line_no(8));
    let (lines, counts) = vis.visible_with_counts(&model);
    // Lines 5,15,25,35,45 are the exact-"a" whitelist rows legitimately
    // passing (non-Msg levels, filter "message" matches their text); line 8
    // is visible ONLY through the pin — filter, category and level all say
    // no (§12).
    assert_eq!(lines, vec![5, 8, 15, 25, 35, 45], "the pin bypasses filter, category and level");
    assert_eq!(counts[level_index(Level::Msg)], 1, "§11 counts the pinned row");
    // Parity with the streaming twin on the same state.
    assert_eq!(
      vis.visible_with_counts(&model),
      vis.visible_with_counts_scan(&model)
    );
    // Disabling the pin removes the bypass again: line 8 is gone, the
    // whitelist rows stay.
    vis.set_pin_enabled(0, false);
    assert_eq!(vis.visible_lines(&model), vec![5, 15, 25, 35, 45]);
  }

  /// The cx4.4 rebuild policy: bits follow the file's generation — a rebuilt
  /// model invalidates every criterion bitset, and the next recompute
  /// rebuilds them (the fresh bitsets again match the matchers).
  #[test]
  fn criterion_bitsets_follow_the_file_generation() {
    let data = b"2024-01-01T10:00:00.000 app LOG_MSG alpha one\n2024-01-01T10:00:01.000 app LOG_ERR alpha two\n";
    let path1 = std::env::temp_dir().join(format!("lv_bits_gen1-{}.log", std::process::id()));
    std::fs::write(&path1, data).unwrap();
    let (model1, _) = FileModel::load_path(&path1).unwrap();
    let mut vis = Visibility::new();
    for path in model1.categories() {
      all_with_ancestors(path, &mut vis);
    }
    vis.add_filter(Matcher::plain("alpha"));
    let _ = vis.visible_with_counts(&model1);
    let words1 = model1.visibility_bits().flat_words();
    assert_eq!(bitset_lines(vis.filter_bits(0).unwrap(), words1), vec![1, 2]);
    // A new model: different generation, the same engine state — the stale
    // bits must not leak into a recompute of the new file.
    let (model2, _) = FileModel::load_path(&path1).unwrap();
    assert_ne!(model1.generation(), model2.generation());
    let words2 = model2.visibility_bits().flat_words();
    let _ = vis.visible_with_counts(&model2);
    assert_eq!(bitset_lines(vis.filter_bits(0).unwrap(), words2), vec![1, 2]);
  }

  // ---------------------------------------- FR1 time-range criterion store

  /// The timestamp fixture for the time-range tests: three Msg rows at
  /// 10:10:09.000, 10:10:11.000 and 10:10:13.000 (so `10.10.10 - 10.10.12`
  /// — bounds 10:10:10.000 ..= 10:10:12.999 — matches only the middle row).
  /// Numbers and shapes only — no test_logs/ content.
  const TIMES: &[u8] = concat!(
    "2026-01-01T10:10:09.000 app LOG_MSG before\n",
    "2026-01-01T10:10:11.000 app/main LOG_MSG inside\n",
    "2026-01-01T10:10:13.000 app/net LOG_MSG after\n",
  )
  .as_bytes();

  fn times_model() -> FileModel {
    model_from("lv_visibility_times", TIMES)
  }

  /// FR1: an active time range narrows the visible rows (and the §11
  /// universe behind the counters) to those whose ms-of-day it contains.
  #[test]
  fn time_narrows_rows_by_timestamp() {
    let model = times_model();
    let mut vis = all_categories(&model);
    vis.add_time_range("10.10.10 - 10.10.12").unwrap();
    assert_eq!(vis.visible_lines(&model), vec![2]);
    assert_eq!(vis.level_counts_excluding_levels(&model), [0, 0, 0, 1, 0, 0]);
  }

  /// FR1: two enabled ranges combine with OR — a row inside either one is
  /// in the universe.
  #[test]
  fn time_ranges_combine_with_or() {
    let model = times_model();
    let mut vis = all_categories(&model);
    vis.add_time_range("10.10.09").unwrap(); // whole second -> row 1
    vis.add_time_range("10.10.13").unwrap(); // whole second -> row 3
    assert_eq!(vis.visible_lines(&model), vec![1, 3]);
  }

  /// FR1: an unticked range narrows nothing — visibility (rows and
  /// counters) is byte-identical to the engine state without the tick.
  #[test]
  fn disabled_time_range_narrows_nothing() {
    let model = times_model();
    let mut vis = all_categories(&model);
    vis.add_time_range("10.10.10 - 10.10.12").unwrap();
    vis.set_time_range_enabled(0, false);
    assert_eq!(vis.visible_with_counts(&model), (vec![1, 2, 3], [0, 0, 0, 3, 0, 0]));
    // Parity on the unticked state as well.
    assert_eq!(vis.visible_with_counts(&model), vis.visible_with_counts_scan(&model));
    // Re-ticking narrows again.
    vis.set_time_range_enabled(0, true);
    assert_eq!(vis.visible_lines(&model), vec![2]);
  }

  /// FR1: the empty store leaves the walk's time conjunct all-ones —
  /// nothing can change, including the scan twin's decisions.
  #[test]
  fn no_time_range_yields_all_ones() {
    let model = times_model();
    let mut vis = all_categories(&model);
    vis.add_filter(Matcher::plain("e")); // an active filter matching all three messages
    assert_eq!(vis.visible_with_counts(&model), (vec![1, 2, 3], [0, 0, 0, 3, 0, 0]));
    assert_eq!(vis.visible_with_counts(&model), vis.visible_with_counts_scan(&model));
    assert!(vis.time_ranges().is_empty());
    assert!(vis.time_range_meta().is_empty());
  }

  /// FR1 + §12: a pinned row stays visible whether or not its ms-of-day is
  /// inside an active range — the pin bypasses the range like every other
  /// mechanism.
  #[test]
  fn pins_bypass_time_range() {
    let model = times_model();
    let mut vis = all_categories(&model);
    vis.set_level_enabled(Level::Msg, false); // the range's only level
    vis.add_time_range("10.10.10 - 10.10.12").unwrap(); // narrows to row 2
    assert!(vis.visible_lines(&model).is_empty());
    vis.add_pin(Matcher::line_no(1)); // pinned row is OUTSIDE the range
    assert_eq!(vis.visible_lines(&model), vec![1]);
  }

  /// FR1: the §11 counters count through the shared universe — pinned rows
  /// outside the range stay counted, in-range rows keep their level count.
  #[test]
  fn level_counts_respect_time_ranges() {
    let model = times_model();
    let mut vis = all_categories(&model);
    vis.add_time_range("10.10.10 - 10.10.12").unwrap(); // narrows to row 2
    vis.add_pin(Matcher::line_no(1)); // pinned row is OUTSIDE the range
    assert_eq!(vis.level_counts_excluding_levels(&model), [0, 0, 0, 2, 0, 0]);
    assert_eq!(vis.level_counts_excluding_levels(&model), vis.visible_with_counts_scan(&model).1);
    assert_eq!(vis.visible_lines(&model), vec![1, 2]);
  }

  /// FR4: format-A rows match by their TIME-OF-DAY alone — the `T`-date
  /// prefix of `2026-01-01T10:10:11.000` is stripped before the range math,
  /// and a row whose first token is no time-of-day at all is in no range.
  #[test]
  fn time_ranges_use_timeofday_of_datetime_rows() {
    let model = model_from(
      "lv_visibility_timeofday",
      concat!(
        "2026-01-01T10:10:11.000 app/main LOG_MSG inside\n",
        "not-a-time leftover\n",
      )
      .as_bytes(),
    );
    let mut vis = all_categories(&model);
    vis.set_category_enabled("app", true); // the ancestor of app/main (row 2 is uncategorized)
    vis.add_time_range("10.10.10 - 10.10.12").unwrap();
    assert_eq!(vis.visible_lines(&model), vec![1]);
    assert_eq!(vis.level_counts_excluding_levels(&model), [0, 0, 0, 1, 0, 0]);
  }

  /// FR2/FR3 over the store API: an invalid operand (`99.99` = hour 99) or
  /// a reversed span is an `Err` and stores nothing — visibility untouched.
  #[test]
  fn invalid_time_raw_sets_nothing_and_errors() {
    let model = times_model();
    let mut vis = all_categories(&model);
    assert!(vis.add_time_range("99.99").is_err());
    assert!(vis.add_time_range("10.11 - 10.10").is_err(), "a reversed span is an Err");
    assert!(vis.time_ranges().is_empty());
    assert!(vis.time_range_meta().is_empty());
    assert_eq!(vis.visible_lines(&model), vec![1, 2, 3]);
  }

  /// The chunked pending time-bitset walk (`build_time_bits`) must set the
  /// same membership bits wherever the `rows_window` batches are cut. The
  /// synthetic model puts equal times across the cuts and an unparseable row
  /// between them; `chunk = 1` IS the old per-row `parsed_row` walk, so
  /// matching it proves the chunking changed nothing behaviorally.
  #[test]
  fn chunked_time_bits_walk_is_cut_size_invariant() {
    let model = model_from(
      "lv_vis_timebits_chunks",
      concat!(
        "2024-01-01T10:00:01.000 app LOG_MSG a\n",
        "2024-01-01T10:00:01.000 app LOG_MSG b\n", // equal time, cut-straddling
        "2024-01-01T10:00:02.000 app LOG_DBG c\n",
        "not-a-time leftover\n", // unparseable: bit never set, cache None
        "2024-01-01T10:00:03.500 app LOG_WRN d\n",
        "2024-01-01T10:00:03.500 app LOG_ERR e\n", // equal ms, cut-straddling
      )
      .as_bytes(),
    );
    assert_eq!(model.line_count(), 6);
    let ranges: Vec<TimeRange> = [
      "10.00.01 - 10.00.02", // whole seconds 1..2: rows a,b,c
      "10.00.03.4 - 10.00.03.9", // exact-points window: rows d,e
      "11.00", // whole empty hour: nobody
    ]
    .iter()
    .map(|r| TimeRange::parse(r).expect("valid range"))
    .collect();

    let build = |chunk: usize| -> Vec<Vec<u32>> {
      let mut slots: Vec<(usize, TimeRange, LineBitset)> =
        ranges.iter().enumerate().map(|(i, r)| (i, *r, LineBitset::new())).collect();
      build_time_bits(&model, &mut slots, chunk);
      let bits_of = |bs: &LineBitset| (0..6_u32).filter(|&i| bs.bit(i as usize)).collect();
      slots.iter().map(|(_, _, bs)| bits_of(bs)).collect()
    };

    // The membership itself is the known-small truth (0-based line indexes).
    let one_chunk = build(usize::MAX);
    assert_eq!(one_chunk, vec![vec![0, 1, 2], vec![4, 5], Vec::<u32>::new()]);
    // Every cut of the walk — per-row, mid-equal-time pair, mid-second run —
    // lands on the single-chunk walk's bits.
    for chunk in [1_usize, 2, 3, 4, 5, 6, 7] {
      assert_eq!(build(chunk), one_chunk, "chunk {chunk} must match one-chunk walk");
    }
  }

  /// The dual-path oracle over the time-range conjunct: every combination of
  /// time-range enable states — mixed with filter/pin enable states, the
  /// category whitelists and the level toggles, over both formats — must
  /// make the bitset path, the streaming scan and the naive reference decide
  /// identically (the cx4.4 matrix style, extended by FR1).
  #[test]
  fn time_range_paths_stay_in_parity() {
    for (format_label, format) in [("a", Format::Ksiva), ("b", Format::Plain)] {
      let model = generated_model(format);
      let categories: Vec<String> = model.categories().map(str::to_owned).collect();
      for (cat_label, whitelist) in [("all", 0_u8), ("parents off", 1_u8), ("leaves only", 2_u8)] {
        let mut vis = Visibility::new();
        match whitelist {
          0 => {
            for path in &categories {
              all_with_ancestors(path, &mut vis);
            }
          }
          1 => {
            for path in &categories {
              all_with_ancestors(path, &mut vis);
            }
            vis.set_category_enabled("app", false);
            vis.set_category_enabled("α", false);
          }
          _ => {
            for path in ["app/main/db", "α/β/δ", "uncategorized"] {
              vis.set_category_enabled(path, true);
            }
          }
        }
        vis.add_filter(Matcher::plain("message")); // f0: most rows
        vis.add_pin(Matcher::line_no(41)); // p0: exactly one row
        // t0 covers rows 6-8 (ms-of-day 10.00.05.005 .. 10.00.07.000, a
        // two-field uncategorized row included), t1 exactly row 21, t2 the
        // whole empty hour 11.00 — the OR of disjoint/empty sets.
        vis.add_time_range("10.00.05 - 10.00.07").unwrap();
        vis.add_time_range("10.00.20").unwrap();
        vis.add_time_range("11.00").unwrap();
        vis.set_filter_enabled(0, false);
        vis.set_pin_enabled(0, false);
        vis.set_time_range_enabled(0, false);
        vis.set_time_range_enabled(1, false);
        vis.set_time_range_enabled(2, false);
        check_parity(&mut vis, &model, &format!("[{format_label}/{cat_label}] all off"));
        for f0 in [false, true] {
          for p0 in [false, true] {
            for t0 in [false, true] {
              for t1 in [false, true] {
                for t2 in [false, true] {
                  vis.set_filter_enabled(0, f0);
                  vis.set_pin_enabled(0, p0);
                  vis.set_time_range_enabled(0, t0);
                  vis.set_time_range_enabled(1, t1);
                  vis.set_time_range_enabled(2, t2);
                  for (lvl_label, on) in [("levels on", true), ("all levels off", false)] {
                    vis.set_level_enabled(Level::Debug, on);
                    check_parity(
                      &mut vis,
                      &model,
                      &format!("[{format_label}/{cat_label} f={f0} p={p0} t={t0}{t1}{t2} {lvl_label}]"),
                    );
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
