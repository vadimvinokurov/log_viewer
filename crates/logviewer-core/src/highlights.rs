//! Highlight rules and span computation (FUNCTIONAL_SPEC §9).
//!
//! A highlight never hides rows; it only colors matched spans. Each rule
//! carries an index into the 10-color palette (the hex values live in the
//! UI layer, docs/UI_DESIGN.html — the core only carries 0..10). Spans are
//! byte ranges inside the MESSAGE text of a row; the rendering layer draws
//! a semi-transparent rectangle behind each span in the Message column.

use crate::matching::Matcher;
use crate::workspace::LineBitset;

/// Number of palette colors; `add` assigns them round-robin.
pub const PALETTE_SIZE: usize = 10;

/// One highlight rule (§9: h/hr/hs match by pattern, hn by line number).
pub enum Rule {
  /// Pattern-based highlight (h, hr, hs).
  Pattern {
    matcher: Matcher,
  },
  /// Whole-line highlight by number (hn N): the entire message of the
  /// matching line is colored.
  LineNo {
    line_no: u32,
  },
}

/// A highlight rule plus its assigned palette color and on/off state.
pub struct Highlight {
  pub rule: Rule,
  pub color_index: u8,
  pub enabled: bool,
}

/// Registry of active highlights in rule order (the order rules were added).
// spec interpretation: `Debug`/`Clone` are not derived because `Matcher` does
// not implement them; the engine is owned by the app state and cloned never.
pub struct HighlightEngine {
  rules: Vec<Highlight>,
  next_color: u8,
  /// The cx4.4 per-rule line bitsets, parallel to `rules`: one `line_count /
  /// 8` membership bitset per rule (a pattern rule marks the lines whose
  /// message yields spans; a line-number rule its trivial single bit). A
  /// `None` slot is unbuilt for the attached model generation; `ensure_bits`
  /// fills them in one streamed pass. Enable/disable does not touch them —
  /// the bitset is the MATCHER's membership, the checkbox is applied after.
  bits: Vec<Option<LineBitset>>,
  /// The `FileModel::generation` the bits were built against; 0 = none.
  bits_generation: u64,
}

impl Default for HighlightEngine {
  fn default() -> Self {
    Self::new()
  }
}

impl HighlightEngine {
  pub fn new() -> Self {
    HighlightEngine { rules: Vec::new(), next_color: 0, bits: Vec::new(), bits_generation: 0 }
  }

  /// Adds a rule, assigning the next palette color round-robin
  /// (`counter % PALETTE_SIZE`), enabled by default. The new rule's bitset
  /// builds on the next `ensure_bits`.
  pub fn add(&mut self, rule: Rule) {
    let color_index = self.next_color % PALETTE_SIZE as u8;
    self.next_color = self.next_color.wrapping_add(1);
    self.rules.push(Highlight { rule, color_index, enabled: true });
    self.bits.push(None);
  }

  /// Adds a rule with an EXPLICIT palette color and on/off state (§10.2 FHP
  /// apply: the preset keeps each rule's slot and checkbox). Counts toward
  /// the session rotation like `add`, so a later `add` continues from the
  /// next palette slot.
  pub fn add_with_color(&mut self, rule: Rule, color_index: u8, enabled: bool) {
    self.next_color = self.next_color.wrapping_add(1);
    self.rules.push(Highlight { rule, color_index, enabled });
    self.bits.push(None);
  }

  /// Removes the rule at `idx`; an out-of-range `idx` is ignored (removal is
  /// only ever driven by the UI, which indexes into `rules()`).
  pub fn remove(&mut self, idx: usize) {
    if idx < self.rules.len() {
      self.rules.remove(idx);
      self.bits.remove(idx);
    }
  }

  /// Active rules in rule order.
  pub fn rules(&self) -> &[Highlight] {
    &self.rules
  }

  /// Toggles the on/off checkbox of rule `idx`; a disabled one renders nothing.
  /// An out-of-range `idx` is ignored (same policy as `remove`).
  pub fn set_enabled(&mut self, idx: usize, on: bool) -> &mut Self {
    if let Some(h) = self.rules.get_mut(idx) {
      h.enabled = on;
    }
    self
  }

  /// Removes all rules (`rmh`).
  pub fn clear(&mut self) {
    self.rules.clear();
    self.bits.clear();
  }

  /// The cx4.4 rule-bitset build: every unbuilt rule gets its full-file
  /// membership bitset for `model`; ALL pending rules share ONE streamed
  /// pass (a pattern rule marks the lines whose MESSAGE yields a non-empty
  /// span set — §9: the rectangles live in the Message column; a line-number
  /// rule is the trivial single bit and never costs a scan). A file reload
  /// invalidates the whole cache by generation mismatch. Idempotent for an
  /// up-to-date engine: no pass, no change.
  pub fn ensure_bits(&mut self, model: &crate::workspace::FileModel) {
    let generation = model.generation();
    if self.bits_generation != generation {
      for slot in self.bits.iter_mut() {
        *slot = None;
      }
      self.bits_generation = generation;
    }
    // Move unbuilt slots out (the scan closure cannot borrow the engine
    // both ways); each pending slot returns filled by index afterwards.
    let mut work: Vec<(usize, LineBitset, &Matcher)> = Vec::new();
    for (idx, (slot, h)) in self.bits.iter_mut().zip(self.rules.iter()).enumerate() {
      if slot.is_some() {
        continue;
      }
      match &h.rule {
        Rule::LineNo { line_no } => {
          let mut bs = LineBitset::new();
          if *line_no >= 1 {
            // Beyond the file's end the bit lands outside the flat masks —
            // the matcher can never match, so nothing is wrong.
            bs.set_bit(*line_no as usize - 1);
          }
          *slot = Some(bs);
        }
        Rule::Pattern { matcher } => work.push((idx, LineBitset::new(), matcher)),
      }
    }
    if !work.is_empty() {
      model.scan_lines(&mut |line_no, line| {
        let parts = crate::parser::parse_parts(model.format(), line);
        let message = String::from_utf8_lossy(parts.message);
        for (_, bs, matcher) in work.iter_mut() {
          if !matcher.spans(&message).is_empty() {
            bs.set_bit(line_no as usize - 1);
          }
        }
      });
    }
    for (idx, bs, _) in work {
      self.bits[idx] = Some(bs);
    }
  }

  /// The cx4.4 rule fast path: `Some(true/false)` = the rule's bitset is
  /// fresh for THIS model and answers for the row without evaluating the
  /// matcher — a clear bit lets the caller skip the span computation (§9
  /// fast path, no behavior change). `None` = no bitset for the rule yet
  /// (never built, or built for another generation): the caller evaluates.
  pub fn rule_bit(
    &self,
    model: &crate::workspace::FileModel,
    idx: usize,
    line_no: u32,
  ) -> Option<bool> {
    if self.bits_generation != model.generation() {
      return None;
    }
    self
      .bits
      .get(idx)
      .and_then(|slot| slot.as_ref().map(|bs| bs.bit(line_no as usize - 1)))
  }
}

/// Spans to render for one row: `(color_index, byte range in the message)`.
/// Overlaps from different rules are kept (no merging); the spans are in
/// rule order. Disabled rules and rules that match nothing contribute nothing.
pub fn row_spans(
  engine: &HighlightEngine,
  row: &crate::parser::Row,
) -> Vec<(u8, std::ops::Range<usize>)> {
  let mut out = Vec::new();
  for h in engine.rules() {
    if !h.enabled {
      continue; // an off checkbox renders nothing (§9)
    }
    push_rule_spans(h, row, &mut out);
  }
  out
}

/// Spans for one row through the cx4.4 per-rule bitsets: a rule whose fresh
/// bitset bit is CLEAR contributes nothing WITHOUT evaluating the matcher
/// (the §9 fast path — the output is byte-identical to `row_spans`, the
/// permanent dual-path oracle); a rule without a cached bitset evaluates as
/// usual. The caller runs `ensure_bits(&model)` first for the fast path to
/// engage; the staleness check rides in `rule_bit`.
pub fn row_spans_with_bits(
  engine: &HighlightEngine,
  model: &crate::workspace::FileModel,
  row: &crate::parser::Row,
) -> Vec<(u8, std::ops::Range<usize>)> {
  let mut out = Vec::new();
  for (idx, h) in engine.rules().iter().enumerate() {
    if !h.enabled {
      continue; // an off checkbox renders nothing (§9)
    }
    if engine.rule_bit(model, idx, row.line_no) == Some(false) {
      continue; // the bitset answers no match — no span evaluation needed
    }
    push_rule_spans(h, row, &mut out);
  }
  out
}

/// One rule's contribution: `(color_index, message byte range)` pairs
/// (§9 — patterns locate their spans inside the message text only; a
/// line-number rule colors the whole message of the matching line).
fn push_rule_spans(h: &Highlight, row: &crate::parser::Row, out: &mut Vec<(u8, std::ops::Range<usize>)>) {
  match &h.rule {
    Rule::Pattern { matcher } => {
      for (start, end) in matcher.spans(&row.message) {
        out.push((h.color_index, start..end));
      }
    }
    // Line-number rules have no textual span in the matcher (§5); the
    // engine colors the whole message for the matching line instead.
    // spec interpretation: for an empty message this is the empty range
    // `0..0` — a zero-length span renders nothing, which matches the
    // "whole message" semantics (there is nothing to color).
    Rule::LineNo { line_no } => {
      if *line_no == row.line_no {
        out.push((h.color_index, 0..row.message.len()));
      }
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::matching::Matcher;
  use crate::parser::Row;

  /// A row with just what the highlight engine looks at (line_no, message).
  /// Intern ids are opaque to the engine (stage 1, log_viewer2-cx4.1).
  fn row(line_no: u32, message: &str) -> Row {
    Row {
      line_no,
      time_id: 0,
      category_id: 0,
      level: crate::parser::Level::Msg,
      message: message.to_string(),
    }
  }

  fn r(v: &[(u8, usize, usize)]) -> Vec<(u8, std::ops::Range<usize>)> {
    v.iter().map(|&(c, s, e)| (c, s..e)).collect()
  }

  // ------------------------------------------------------------- palette

  /// §10.2 FHP apply: an explicit-color add (the preset keeps each rule's
  /// palette slot and on/off state), counting toward the rotation for later
  /// session adds.
  #[test]
  fn add_with_color_preserves_explicit_color_and_counts_rotation() {
    let mut e = HighlightEngine::new();
    e.add_with_color(Rule::LineNo { line_no: 5 }, 4, false);
    assert_eq!(e.rules()[0].color_index, 4);
    assert!(!e.rules()[0].enabled);
    // The explicit add counts toward the rotation: the next session add is
    // slot 1, not the preset's slot 0.
    e.add(Rule::LineNo { line_no: 6 });
    assert_eq!(e.rules()[1].color_index, 1);
  }

  #[test]
  fn add_assigns_colors_round_robin() {
    let mut e = HighlightEngine::new();
    for i in 0..PALETTE_SIZE {
      e.add(Rule::LineNo { line_no: (i + 1) as u32 });
      assert_eq!(e.rules()[i].color_index, i as u8, "rule {i}");
      assert!(e.rules()[i].enabled, "added rules are enabled by default");
    }
    // The 11th rule wraps back to color 0.
    e.add(Rule::LineNo { line_no: 99 });
    assert_eq!(e.rules()[10].color_index, 0);
  }

  #[test]
  fn rules_keeps_rule_order() {
    let mut e = HighlightEngine::new();
    e.add(Rule::Pattern { matcher: Matcher::plain("a") });
    e.add(Rule::Pattern { matcher: Matcher::regex("b") });
    e.add(Rule::LineNo { line_no: 1 });
    // Order is as added: plain, regex, line number.
    assert_eq!(e.rules().len(), 3);
    assert!(matches!(e.rules()[0].rule, Rule::Pattern { .. }), "rule 0 is a pattern");
    assert!(matches!(e.rules()[1].rule, Rule::Pattern { .. }), "rule 1 is a pattern");
    assert!(matches!(e.rules()[2].rule, Rule::LineNo { .. }), "rule 2 is hn");
  }

  // ------------------------------------------------------------- row_spans

  #[test]
  fn pattern_rules_locate_spans_in_message() {
    let mut e = HighlightEngine::new();
    e.add(Rule::Pattern { matcher: Matcher::plain("BOOM") });
    // Case-insensitive: both occurrences inside the message get spans.
    assert_eq!(
      row_spans(&e, &row(1, "Big BOOM then boom again")),
      r(&[(0, 4, 8), (0, 14, 18)])
    );
  }

  #[test]
  fn disabled_rule_emits_nothing() {
    let mut e = HighlightEngine::new();
    e.add(Rule::Pattern { matcher: Matcher::plain("boom") });
    e.set_enabled(0, false);
    assert_eq!(row_spans(&e, &row(1, "boom here")), Vec::new());
    // Back on: spans return.
    e.set_enabled(0, true);
    assert_eq!(row_spans(&e, &row(1, "boom here")), r(&[(0, 0, 4)]));
  }

  #[test]
  fn two_rules_overlap_in_rule_order() {
    let mut e = HighlightEngine::new();
    e.add(Rule::Pattern { matcher: Matcher::plain("boom") });
    e.add(Rule::Pattern { matcher: Matcher::regex("o{2}") });
    // Rule 1 spans first (color 0), then rule 2 spans (color 1); overlaps kept.
    assert_eq!(
      row_spans(&e, &row(1, "boom boom")),
      r(&[(0, 0, 4), (0, 5, 9), (1, 1, 3), (1, 6, 8)])
    );
  }

  #[test]
  fn line_no_rule_colors_whole_message_and_nothing_else() {
    let mut e = HighlightEngine::new();
    e.add(Rule::LineNo { line_no: 3 });
    // Line 3: one span over the entire message ("anything at all" = 15 bytes).
    assert_eq!(row_spans(&e, &row(3, "anything at all")), r(&[(0, 0, 15)]));
    // Other lines: nothing, even if the text matches nothing else.
    assert_eq!(row_spans(&e, &row(2, "anything at all")), Vec::new());
    assert_eq!(row_spans(&e, &row(4, "anything at all")), Vec::new());
  }

  #[test]
  fn simple_query_rules_locate_positive_term_spans() {
    let mut e = HighlightEngine::new();
    e.add(Rule::Pattern { matcher: Matcher::simple(r#""timeout""#) });
    assert_eq!(row_spans(&e, &row(1, "Timeout after 1s")), r(&[(0, 0, 7)]));
  }

  #[test]
  fn invalid_pattern_contributes_nothing() {
    let mut e = HighlightEngine::new();
    e.add(Rule::Pattern { matcher: Matcher::regex("(") });
    e.add(Rule::Pattern { matcher: Matcher::simple("error") }); // syntax error
    assert_eq!(row_spans(&e, &row(1, "error line with ( here")), Vec::new());
  }

  #[test]
  fn empty_message_gives_no_pattern_spans() {
    let mut e = HighlightEngine::new();
    e.add(Rule::Pattern { matcher: Matcher::plain("x") });
    assert_eq!(row_spans(&e, &row(1, "")), Vec::new());
  }

  #[test]
  fn line_no_on_empty_message_is_a_zero_length_span() {
    // spec interpretation: a line-number rule colors "the entire message",
    // which is 0..0 for an empty message; a zero-length span renders nothing
    // and the UI is free to skip it.
    let mut e = HighlightEngine::new();
    e.add(Rule::LineNo { line_no: 7 });
    assert_eq!(row_spans(&e, &row(7, "")), r(&[(0, 0, 0)]));
  }

  #[test]
  fn empty_engine_gives_no_spans() {
    let e = HighlightEngine::new();
    assert_eq!(row_spans(&e, &row(1, "anything")), Vec::new());
  }

  // ------------------------------------------------------------- lifecycle

  #[test]
  fn remove_shifts_indices_not_colors() {
    let mut e = HighlightEngine::new();
    e.add(Rule::LineNo { line_no: 1 }); // color 0
    e.add(Rule::LineNo { line_no: 2 }); // color 1
    e.add(Rule::LineNo { line_no: 3 }); // color 2
    e.remove(0);
    assert_eq!(e.rules().len(), 2);
    // The surviving rule keeps its color; its old line_no is now 0-based removed.
    assert!(matches!(e.rules()[0].rule, Rule::LineNo { line_no: 2 }));
    assert_eq!(e.rules()[0].color_index, 1, "surviving rule keeps its color");
    assert_eq!(e.rules()[1].color_index, 2);
    // The color sequence continues after removal: next is still color 3.
    e.add(Rule::LineNo { line_no: 4 });
    assert_eq!(e.rules()[2].color_index, 3);
  }

  #[test]
  fn remove_out_of_range_is_ignored() {
    let mut e = HighlightEngine::new();
    e.add(Rule::LineNo { line_no: 1 });
    e.remove(5); // no panic, no change
    assert_eq!(e.rules().len(), 1);
  }

  #[test]
  fn clear_removes_all_rules() {
    let mut e = HighlightEngine::new();
    for i in 0..4 {
      e.add(Rule::LineNo { line_no: (i + 1) as u32 });
    }
    e.clear();
    assert!(e.rules().is_empty(), "rmh removes all rules");
    assert_eq!(row_spans(&e, &row(1, "boom boom")), Vec::new());
  }

  #[test]
  fn set_enabled_out_of_range_is_ignored() {
    let mut e = HighlightEngine::new();
    e.set_enabled(3, true); // no panic
    assert!(e.rules().is_empty());
  }

  // ------------------------------------------------------ cx4.4 rule bitsets

  /// A tiny deterministic model for the bitset fast path (no test_logs
  /// content): five KSIVA lines with distinct message texts.
  fn bits_model() -> crate::workspace::FileModel {
    let data = concat!(
      "2024-01-01T10:00:00.000 app LOG_MSG boom one\n", // 1
      "2024-01-01T10:00:01.000 app LOG_MSG zoom two\n", // 2
      "2024-01-01T10:00:02.000 app LOG_MSG boom zoom\n", // 3
      "2024-01-01T10:00:03.000 app LOG_WRN quiet\n", // 4
      "2024-01-01T10:00:04.000 app LOG_DBG nothing here\n", // 5
    )
    .as_bytes();
    let path = std::env::temp_dir().join(format!("lv_hl_bits-{}.log", std::process::id()));
    // Write-once per process id — with a cross-THEARD guard, like the
    // visibility module's `model_from`: parallel test threads racing on the
    // same path each miss the write-once check and truncate the file under
    // each other's mmap (short slices, SIGBUS).
    static PREPARED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
      std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));
    let key = path.to_string_lossy().into_owned();
    let mut prepared = PREPARED.lock().unwrap();
    if std::fs::read(&path).map_or(true, |existing| existing != data) {
      std::fs::write(&path, data).unwrap();
    }
    prepared.insert(key);
    crate::workspace::FileModel::load_path(&path).unwrap().0
  }

  /// The cx4.4 rule cache: `ensure_bits` builds one bitset per rule — the
  /// plain/regex rules mark the lines whose message yields spans, the
  /// line-number rule its trivial single bit — and `rule_bit` answers
  /// exactly the naive `row_spans` membership.
  #[test]
  fn rule_bitsets_match_the_row_span_membership() {
    let model = bits_model();
    let mut e = HighlightEngine::new();
    e.add(Rule::Pattern { matcher: Matcher::plain("boom") }); // lines 1, 3
    e.add(Rule::Pattern { matcher: Matcher::regex("z(o{2})m") }); // lines 2, 3
    e.add(Rule::LineNo { line_no: 5 }); // line 5
    e.ensure_bits(&model);
    for line in 1..=model.line_count() as u32 {
      assert_eq!(e.rule_bit(&model, 0, line), Some(line == 1 || line == 3), "plain {line}");
      assert_eq!(e.rule_bit(&model, 1, line), Some(line == 2 || line == 3), "regex {line}");
      assert_eq!(e.rule_bit(&model, 2, line), Some(line == 5), "lineno {line}");
    }
    // An unbuilt engine answers None (the caller keeps evaluating).
    let fresh = HighlightEngine::new();
    assert_eq!(fresh.rule_bit(&model, 0, 1), None);
  }

  /// Dual-path oracle: the fast path through the rule bitsets renders the
  /// exact same spans as the semantics oracle `row_spans` for every row —
  /// engine with bits, engine without bits, and toggled rules alike.
  #[test]
  fn row_spans_with_bits_equal_row_spans_on_every_row() {
    let model = bits_model();
    let mut e = HighlightEngine::new();
    e.add(Rule::Pattern { matcher: Matcher::plain("boom") });
    e.add(Rule::Pattern { matcher: Matcher::regex("z(o{2})m") });
    e.add(Rule::LineNo { line_no: 5 });
    // Without any bits (never attached): pure evaluation, same output.
    for i in 0..model.line_count() as usize {
      let row = model.parsed_row(i).unwrap();
      assert_eq!(row_spans_with_bits(&e, &model, &row), row_spans(&e, &row));
    }
    // With bits: clear-bit rows skip the matcher, output identical.
    e.ensure_bits(&model);
    for i in 0..model.line_count() as usize {
      let row = model.parsed_row(i).unwrap();
      assert_eq!(row_spans_with_bits(&e, &model, &row), row_spans(&e, &row));
    }
    // A disabled rule renders nothing on both paths; re-enabling restores.
    e.set_enabled(0, false);
    for i in 0..model.line_count() as usize {
      let row = model.parsed_row(i).unwrap();
      assert_eq!(row_spans_with_bits(&e, &model, &row), row_spans(&e, &row));
    }
    // A rule added after the build gets its bitset on the next ensure, and
    // the output parity holds across the re-attach.
    e.set_enabled(0, true);
    e.add(Rule::Pattern { matcher: Matcher::plain("nothing") });
    e.ensure_bits(&model);
    for i in 0..model.line_count() as usize {
      let row = model.parsed_row(i).unwrap();
      assert_eq!(row_spans_with_bits(&e, &model, &row), row_spans(&e, &row));
    }
    let last = model.parsed_row(4).unwrap();
    // Line 5: the LineNo rule colors the whole message ("nothing here",
    // 12 bytes); the new "nothing" pattern rule adds its own span (color 3).
    assert_eq!(row_spans_with_bits(&e, &model, &last), r(&[(2, 0, 12), (3, 0, 7)]));
  }
}
