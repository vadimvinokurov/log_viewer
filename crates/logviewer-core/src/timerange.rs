//! Time-range parsing (plan: docs/superpowers/plans/2026-12-03-time-ranges.md,
//! FR2/FR3). Pure module: turns a `:t` command operand into `TimeRange`
//! ms-of-day bounds consumed by the visibility engine.
//!
//! FR2 input grammar: separators `:` or `.` freely mixed, ASCII spaces
//! ignored, 1-4 segments per operand (1=hour bucket, 2=minute bucket,
//! 3=second bucket, 4=exact millisecond point). A bare operand `X` is its
//! whole unit: unit-start(X)..unit-end(X) inclusive. `X - Y` spans
//! unit-start(X)..unit-end(Y); `X -` runs to EOF; `- Y` runs from file
//! start. FR3 validity: hh<=23, mm<=59, ss<=59, mmm<=999; anything else is
//! `Err`. Canonical display is always full `HH:MM:SS.mmm`, open ends render
//! `start`/`EOF` and bounds join with an en-dash (U+2013). The canonical
//! text is itself re-enterable input: the parser accepts the en-dash as an
//! operand separator alongside the ASCII dash, and the words `start`/`EOF`
//! (case-insensitive) as open-end bounds in operand position.
//! The renderer
//! below produces the argument of `:t` WITHOUT its literal — the IPC layer
//! adds the prefix.

/// Milliseconds of one day; valid values are 0..=86_399_999.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct MsOfDay(pub u32);

/// Half-open-by-syntax, closed-by-semantics day window. `None` means an
/// open end: `from: None` = file start, `to: None` = EOF.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct TimeRange {
  pub from: Option<MsOfDay>,
  pub to: Option<MsOfDay>,
}

impl TimeRange {
  /// FR2: trim, strip ASCII spaces, split on `-`/en-dash (U+2013) runs into
  /// 1-2 operands (empty operand = open end, `start`/`EOF` words = the same
  /// open ends), then expand each operand by granularity (FR3 bounds). The
  /// canonical display text is therefore replayable:
  /// `parse(parse(t).command_text()) == t`.
  pub fn parse(raw: &str) -> Result<TimeRange, String> {
    let compacted: String = raw.chars().filter(|c| *c != ' ').collect();
    let parts: Vec<&str> = compacted.split(['-', '\u{2013}']).collect();
    let (a, b) = match parts.as_slice() {
      [a] => {
        if a.is_empty() {
          return Err("empty input".into());
        }
        // A bare operand is its whole unit, i.e. `X - X`.
        (*a, *a)
      }
      [a, b] => (*a, *b),
      _ => return Err(format!("expected 1-2 operands, got {}", parts.len())),
    };
    let from = operand_bounds(a)?.map(|(base, _)| MsOfDay(base));
    let to = operand_bounds(b)?.map(|(_, end)| MsOfDay(end));
    if from.is_none() && to.is_none() {
      return Err("no operands".into());
    }
    if from.zip(to).is_some_and(|(f, t)| f.0 > t.0) {
      return Err("upper time bound precedes lower bound".into());
    }
    Ok(TimeRange { from, to })
  }

  /// FR3 canonical rendering (no `":t "` prefix — the IPC layer adds it).
  pub fn command_text(&self) -> String {
    let en_dash = '\u{2013}';
    match (self.from, self.to) {
      (Some(f), Some(t)) => format!("{}{}{}", fmt_ms(f), en_dash, fmt_ms(t)),
      (None, Some(t)) => format!("start{}{}", en_dash, fmt_ms(t)),
      (Some(f), None) => format!("{}{}EOF", fmt_ms(f), en_dash),
      (None, None) => format!("start{}EOF", en_dash),
    }
  }

  /// Inclusive on both bounds; open ends include everything toward them.
  pub fn contains(&self, ms: MsOfDay) -> bool {
    self.from.is_none_or(|f| ms.0 >= f.0) && self.to.is_none_or(|t| ms.0 <= t.0)
  }
}

/// `HH:MM:SS.mmm` canonical form of a valid ms-of-day value.
fn fmt_ms(m: MsOfDay) -> String {
  format!(
    "{:02}:{:02}:{:02}.{:03}",
    m.0 / 3_600_000,
    m.0 / 60_000 % 60,
    m.0 / 1_000 % 60,
    m.0 % 1_000
  )
}

/// One operand -> (unit-start, unit-end) in ms of day. Empty piece = open
/// end (`None`), as are the canonical open-end words `start`/`EOF`
/// (case-insensitive) — the side that resolves them is the operand's
/// position: `a` => from = None (file start), `b` => to = None (EOF).
/// Remaining pieces are 1-4 numbers split by `:`/`.` runs; expansion
/// per granularity: 1=hour, 2=minute, 3=second, 4=exact point.
fn operand_bounds(piece: &str) -> Result<Option<(u32, u32)>, String> {
  if piece.is_empty() {
    return Ok(None);
  }
  if piece.eq_ignore_ascii_case("start") || piece.eq_ignore_ascii_case("eof") {
    return Ok(None);
  }
  let segs: Vec<&str> = piece.split([':', '.']).collect();
  if segs.len() > 4 {
    return Err(format!("too many segments in {piece:?}: {}", segs.len()));
  }
  let mut vals = [0u32; 4];
  for (i, seg) in segs.iter().enumerate() {
    if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_digit()) {
      return Err(format!("segment {i} of {piece:?} is not a number"));
    }
    // A very long segment can only hit the u32 parse ceiling here, which is
    // an Err either way (FR3 value checks reject the rest).
    vals[i] = seg
      .parse::<u32>()
      .map_err(|_| format!("segment {i} of {piece:?} overflows"))?;
  }
  let [h, m, sec, frac] = vals;
  if h > 23 || m > 59 || sec > 59 {
    return Err(format!("value out of range in {piece:?}"));
  }
  // The 4th segment is fractional seconds, left-aligned into milliseconds:
  // "1" = 0.1s = 100ms, "50" = 0.50s = 500ms, "999" = 999ms. More than 3
  // digits exceeds the display precision -> Err (e.g. "10.10.10.1000").
  let ms = if segs.len() == 4 {
    let seg = segs[3];
    if seg.len() > 3 {
      return Err(format!("milliseconds of {piece:?} exceed display precision"));
    }
    frac * 10u32.pow(3 - seg.len() as u32)
  } else {
    0
  };
  let base = h * 3_600_000 + m * 60_000 + sec * 1_000 + ms;
  let span = match segs.len() {
    1 => 3_599_999, // whole hour
    2 => 59_999,    // whole minute
    3 => 999,       // whole second
    _ => 0,         // exact point
  };
  Ok(Some((base, base + span)))
}

/// Strict display-format parser: exactly `HH:MM:SS.mmm`, `None` on any
/// deviation (the engine feeds only post-` ` text, but this guard stays).
pub fn parse_display(text: &str) -> Option<MsOfDay> {
  const DIGITS: [usize; 9] = [0, 1, 3, 4, 6, 7, 9, 10, 11];
  let b = text.as_bytes();
  if b.len() != 12 || b[2] != b':' || b[5] != b':' || b[8] != b'.' {
    return None;
  }
  if DIGITS.iter().any(|&i| !b[i].is_ascii_digit()) {
    return None;
  }
  let d = |i: usize| (b[i] - b'0') as u32;
  let (h, m, s, ms) = (d(0) * 10 + d(1), d(3) * 10 + d(4), d(6) * 10 + d(7), d(9) * 100 + d(10) * 10 + d(11));
  if h > 23 || m > 59 || s > 59 {
    return None;
  }
  Some(MsOfDay(h * 3_600_000 + m * 60_000 + s * 1_000 + ms))
}

#[cfg(test)]
mod tests {
  use super::*;

  /// Bounds of a valid parse, as plain ms values for compact assertions.
  fn bounds(s: &str) -> (Option<u32>, Option<u32>) {
    let r = TimeRange::parse(s).expect("input should be valid");
    (r.from.map(|m| m.0), r.to.map(|m| m.0))
  }

  #[test]
  fn parse_expands_bare_operands_by_granularity() {
    // 1 segment: whole hour.
    assert_eq!(bounds("10"), (Some(36_000_000), Some(39_599_999)));
    // 2 segments: whole minute.
    assert_eq!(bounds("10.10"), (Some(36_600_000), Some(36_659_999)));
    // 3 segments: whole second.
    assert_eq!(bounds("10.10.10"), (Some(36_610_000), Some(36_610_999)));
    // 4 segments: exact millisecond point.
    assert_eq!(bounds("10.10.10.1"), (Some(36_610_100), Some(36_610_100)));
  }

  #[test]
  fn parse_range_spans_unit_bounds() {
    assert_eq!(
      bounds("10.10.10 - 10.10.12"),
      (Some(36_610_000), Some(36_612_999))
    );
    assert_eq!(
      bounds("10.10 - 10.11"),
      (Some(36_600_000), Some(36_719_999))
    );
  }

  #[test]
  fn parse_open_ends() {
    assert_eq!(bounds("10.10.10 -"), (Some(36_610_000), None));
    assert_eq!(bounds("- 10.11"), (None, Some(36_719_999)));
    assert!(TimeRange::parse("-").is_err());
  }

  #[test]
  fn parse_accepts_mixed_separators_and_spaces() {
    // `:` and `.` mix freely (FR2).
    assert_eq!(
      bounds("10:10.10 - 10.10.12"),
      bounds("10.10.10 - 10.10.12")
    );
    // Spaces around and inside operands are ignored.
    assert_eq!(bounds(" 10 . 10 . 10 "), bounds("10.10.10"));
    assert_eq!(bounds("10 . 10 . 10 - 10.10 . 12 "), bounds("10.10.10 - 10.10.12"));
  }

  #[test]
  fn parse_rejects_invalid() {
    for bad in [
      "",
      "10.99",
      "10.10.99",
      "99.10",
      "24.00",
      "10.10.10.1000",
      "1.2.3.4.5",
      "10.10 10.11", // two operands, no dash
    ] {
      assert!(TimeRange::parse(bad).is_err(), "{bad:?} must be rejected");
    }
  }

  #[test]
  fn command_text_renders_canonical() {
    assert_eq!(
      TimeRange::parse("10.10").unwrap().command_text(),
      "10:10:00.000\u{2013}10:10:59.999"
    );
    // From-open ends render EOF.
    assert_eq!(
      TimeRange::parse("10.10.10 -").unwrap().command_text(),
      "10:10:10.000\u{2013}EOF"
    );
    // To-open ends render start.
    assert_eq!(
      TimeRange::parse("- 10.11").unwrap().command_text(),
      "start\u{2013}10:11:59.999"
    );
  }

  /// The core review finding: a panel row's canonical text IS a re-enterable
  /// command. Reparsing `command_text()` output (en-dash U+2013 operand
  /// separator, `start`/`EOF` open ends) must yield the same range AND the
  /// same text again (round-trip stability).
  #[test]
  fn canonical_display_reparse_roundtrips() {
    for input in ["10.10", "10.10.10 - 10.10.59", "10.10.10 -", "- 10.11"] {
      let first = TimeRange::parse(input).expect("input should be valid");
      let text = first.command_text();
      let second = TimeRange::parse(&text)
        .unwrap_or_else(|e| panic!("canonical {text:?} must re-parse: {e}"));
      assert_eq!(second, first, "re-parsed {text:?} must equal the original");
      assert_eq!(second.command_text(), text, "round trip must be stable for {text:?}");
    }
  }

  #[test]
  fn canonical_operand_words_parse_case_insensitively_and_mixed() {
    // Open-end words are accepted in operand position, either case.
    assert_eq!(
      bounds("start\u{2013}10:11:59.999"),
      bounds("START\u{2013}10:11:59.999")
    );
    assert_eq!(bounds("START\u{2013}10:11:59.999"), (None, Some(36_719_999)));
    assert_eq!(
      bounds("10:10:10.000\u{2013}eof"),
      bounds("10:10:10.000\u{2013}EOF")
    );
    assert_eq!(bounds("10:10:10.000\u{2013}eof"), (Some(36_610_000), None));
    // Mixed input: an exact display point on one side, the word on the other.
    assert_eq!(bounds("10:10:00.000\u{2013}EOF"), (Some(36_600_000), None));
    // En-dash is just the operand separator: canonical text without a
    // `:t ` prefix parses directly (into exactly the range it rendered from).
    assert_eq!(
      bounds("10:10:00.000\u{2013}10:10:59.999"),
      bounds("10.10") // bare minute -> the canonical pair above
    );
    // The bare word forms stay invalid: "-" alone is, and so is a word with
    // no counterpart (it would resolve both ends to the same open side).
    for bad in ["start", "EOF", "eof\u{2013}start"] {
      assert!(TimeRange::parse(bad).is_err(), "{bad:?} must be rejected");
    }
    // Word-looking non-bounds stay rejected.
    assert!(TimeRange::parse("startx\u{2013}10.11").is_err());
  }

  #[test]
  fn contains_bounds_are_inclusive() {
    let r = TimeRange::parse("10.10.10.1 - 10.10.10.5").unwrap();
    assert!(r.contains(MsOfDay(36_610_100)), "from bound is inside");
    assert!(r.contains(MsOfDay(36_610_500)), "to bound is inside");
    assert!(!r.contains(MsOfDay(36_610_099)), "just before from is outside");
    assert!(!r.contains(MsOfDay(36_610_501)), "just past to is outside");
    // FR2 spans are continuous: instants strictly between the two point
    // bounds match too (the task brief listed 101/499 as outside probes,
    // which is unsatisfiable for an interval carrying 100 and 500; the
    // consistent just-outside probes are 99/501 — see task report).
    assert!(r.contains(MsOfDay(36_610_101)), "interior instants match");
    assert!(r.contains(MsOfDay(36_610_499)), "interior instants match");
  }

  #[test]
  fn parse_display_strict() {
    assert_eq!(parse_display("10:10:10.100"), Some(MsOfDay(36_610_100)));
    // Missing milliseconds is a deviation from the display format.
    assert_eq!(parse_display("10:10:10"), None);
    // The engine only feeds post-` ` text; anything richer is rejected.
    assert_eq!(parse_display("2026-01-01T10:10:11.000"), None);
  }
}
