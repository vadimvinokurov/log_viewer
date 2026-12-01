//! Visibility transition frame planner (spec
//! docs/superpowers/specs/2026-12-01-transition-frame-design.md): the pure
//! decision layer of a visibility change. Given the visible 1-based line
//! sequence and the pre-change viewport facts captured by the UI, it resolves
//! the anchor, the anchor-aligned window range and the selection remap in one
//! pass — the whole transition decision lives here, the UI only applies the
//! result. Ports the retired TS semantics (`viewportAnchoring.ts`:
//! `anchorForChange`, `resolveLineIndex`, `remapSelection`).

/// One captured viewport fact: a still-visible row identified by its 1-based
/// file line and its offset from the viewport top edge in row units.
#[derive(Debug, Clone, PartialEq)]
pub struct AnchorFacts {
  pub line: u32,
  pub offset_rows: i32,
}

/// The pure decision of one visibility transition (shell command
/// `transition_frame` turns this into rows and a snapshot).
#[derive(Debug, Clone, PartialEq)]
pub struct FramePlan {
  /// 0-based index the captured anchor line resolves to in the NEW sequence
  /// (upper bound: the nearest still-visible line at or after it). `None`
  /// when the anchor is past the end or nothing was captured (bottom-aligned
  /// / unchanged viewports respectively).
  pub anchor_index: Option<usize>,
  /// The anchor-aligned window of the new sequence, `window_end` exclusive;
  /// `window_start == window_end` means "no window" (nothing to install).
  pub window_start: usize,
  pub window_end: usize,
  /// Remapped selection: 0-based indexes in the new sequence, sorted,
  /// duplicate-free. A hidden selected line resolves onto the next
  /// still-visible line (upper bound); a line past the end drops.
  pub selection: Vec<usize>,
  /// False when no viewport facts were captured (no mounted viewport): no
  /// window and no anchor are decided, and the UI keeps scrollTop as-is.
  pub captured: bool,
}

/// First index whose line is >= `line` (upper bound over the ascending
/// visible sequence); `None` when the sequence is empty or every line is
/// smaller (the line resolves past the end).
pub(crate) fn upper_bound(lines: &[u32], line: u32) -> Option<usize> {
  let index = lines.partition_point(|&l| l < line);
  (index < lines.len()).then_some(index)
}

/// The viewport decision layer of a visibility transition; semantics ported
/// 1:1 from the retired TS anchoring (see the module doc); window math in
/// row units — px knowledge stays in the UI (ROW_HEIGHT_PX constant).
///
/// When the anchor line resolves past the end, the window is bottom-aligned
/// to the last `viewport_rows` rows and the anchor's `offset_rows` are
/// ignored (the TS clamp sent scrollTop to max, ignoring the offset).
pub fn compose_plan(
  lines: &[u32],
  first: Option<AnchorFacts>,
  pivot: Option<AnchorFacts>,
  viewport_rows: usize,
  overscan_rows: usize,
  selected_lines: &[u32],
) -> FramePlan {
  // On-screen test in row units — the integer analog of the TS
  // `offsetPx > -ROW_HEIGHT_PX && offsetPx < viewportPx`. The UI capture
  // px-gates rows before they cross the wire, so the wire values are the
  // Math.round buckets: -1 = a row partially above the top edge (TS
  // accepted), viewport_rows = a row just inside the bottom edge (TS
  // accepted). Beyond the buckets nothing is on-screen.
  //
  // The FIRST row anchors unconditionally when there is no on-screen pivot:
  // a scrolled pivot-less view must never degrade to a null capture (final
  // review C1, 2026-12-01) — the gate applies to the pivot only.
  let on_screen =
    |f: &AnchorFacts| f.offset_rows >= -1 && f.offset_rows <= viewport_rows as i32;
  let chosen = pivot.filter(on_screen).or(first);
  let plan = match chosen {
    None => FramePlan {
      anchor_index: None,
      window_start: 0,
      window_end: 0,
      selection: Vec::new(),
      captured: false,
    },
    Some(anchor) => {
      let anchor_index = upper_bound(lines, anchor.line);
      let count = lines.len();
      // The offset of the CHOSEN anchor row above the viewport top (may be
      // 0..=viewport_rows; the capture rounds px to rows, the UI keeps the
      // exact px for the install scrollTop).
      let first_visible: isize = match anchor_index {
        Some(index) => index as isize - anchor.offset_rows as isize,
        // Bottom-aligned; the offset no longer applies at the clamp.
        None => (count as isize - viewport_rows as isize).max(0),
      };
      let window_start =
        ((first_visible - overscan_rows as isize).max(0) as usize).min(count);
      let window_end = ((first_visible
        + (viewport_rows + overscan_rows) as isize)
      .max(0) as usize)
        .min(count);
      FramePlan {
        anchor_index,
        window_start,
        window_end,
        selection: Vec::new(),
        captured: true,
      }
    }
  };
  let mut selection = selected_lines
    .iter()
    .filter_map(|&line| upper_bound(lines, line))
    .collect::<Vec<_>>();
  selection.sort();
  selection.dedup();
  FramePlan { selection, ..plan }
}

#[cfg(test)]
mod tests {
  use super::*;

  const A: &[u32] = &[100, 102, 104, 106, 108];

  fn af(line: u32, offset_rows: i32) -> Option<AnchorFacts> {
    Some(AnchorFacts { line, offset_rows })
  }

  fn compose(
    lines: &[u32],
    first: Option<AnchorFacts>,
    pivot: Option<AnchorFacts>,
    viewport_rows: usize,
    overscan_rows: usize,
    selected: &[u32],
  ) -> FramePlan {
    compose_plan(lines, first, pivot, viewport_rows, overscan_rows, selected)
  }

  #[test]
  fn anchor_pivot_on_screen_wins() {
    let plan = compose(
      A,
      af(100, 0),
      af(106, 3),
      20,
      2,
      &[],
    );
    assert_eq!(plan.anchor_index, Some(3));
    assert!(plan.captured);
  }

  #[test]
  fn anchor_pivot_off_screen_falls_back() {
    // The UI capture gates the pivot with the px test (offsetPx > -ROW &&
    // offsetPx < viewportPx) before it probes, so the values that reach the
    // backend are the rounding buckets: offset_rows = -1 (partially above
    // the top edge) and viewport_rows (just inside the bottom) are BOTH
    // still on-screen; beyond them is not.
    let plan = compose(A, af(100, 0), af(106, -1), 20, 2, &[]);
    assert_eq!(plan.anchor_index, Some(3), "partially visible pivot anchors");
    let plan = compose(A, af(100, 0), af(106, 20), 20, 2, &[]);
    assert_eq!(plan.anchor_index, Some(3), "bottom-edge pivot anchors");
    let plan = compose(A, af(100, 0), af(106, 25), 20, 2, &[]);
    assert_eq!(plan.anchor_index, Some(0), "beyond the bottom falls back");
  }

  #[test]
  fn anchor_first_off_screen_still_anchors() {
    // The TS semantics: pivot wins on-screen, ELSE the first row anchors
    // unconditionally — the scrolled pivot-less view must not degrade to a
    // null capture (2026-12-01 final-review C1: the first gate made every
    // scrolled view fall back to the streaming path).
    let plan = compose(A, af(100, -150), None, 20, 2, &[]);
    assert!(plan.captured);
    assert_eq!(plan.anchor_index, Some(0));
  }

  #[test]
  fn anchor_null_capture() {
    let plan = compose(A, None, None, 20, 2, &[100]);
    assert!(!plan.captured);
    assert_eq!(plan.anchor_index, None);
    // No capture: no window decision at all (the shell's reply carries no
    // window and the UI keeps scrollTop).
    assert_eq!(plan.window_start, 0);
    assert_eq!(plan.window_end, 0);
    // The selection remap is independent of the capture and still runs.
    assert_eq!(plan.selection, vec![0]);
  }

  #[test]
  fn upper_bound_hit() {
    let plan = compose(A, af(102, 0), None, 20, 2, &[]);
    assert_eq!(plan.anchor_index, Some(1));
  }

  #[test]
  fn upper_bound_hidden_continues() {
    // 101 is hidden: the anchor lands on the nearest still-visible line
    // AFTER it (upper bound), never on line 100.
    let plan = compose(A, af(101, 0), None, 20, 2, &[]);
    assert_eq!(plan.anchor_index, Some(1));
  }

  #[test]
  fn upper_bound_beyond_end() {
    let plan = compose(A, af(999, 0), None, 20, 2, &[]);
    assert_eq!(plan.anchor_index, None);
  }

  #[test]
  fn upper_bound_empty() {
    let plan = compose(&[], af(100, 0), None, 20, 2, &[]);
    assert_eq!(plan.anchor_index, None);
    assert_eq!(plan.window_start, 0);
    assert_eq!(plan.window_end, 0);
  }

  #[test]
  fn window_clamped_start_and_end() {
    let big: Vec<u32> = (1..=1000).collect();
    // anchor = line 500 at index 499; first_visible = 499 - 10 = 489.
    let plan = compose(&big, af(500, 10), None, 20, 2, &[]);
    assert_eq!(plan.anchor_index, Some(499));
    assert_eq!(plan.window_start, 487);
    assert_eq!(plan.window_end, 511);
    // Negative first_visible clamps to 0: anchor index 2 with offset 5.
    let plan = compose(A, af(104, 5), None, 20, 2, &[]);
    assert_eq!(plan.window_start, 0);
    assert_eq!(plan.window_end, 5);
    // Sequence-end clamp: anchor index 998, window stops at the count.
    let plan = compose(&big, af(999, 0), None, 20, 2, &[]);
    assert_eq!(plan.window_start, 996);
    assert_eq!(plan.window_end, 1000);
  }

  #[test]
  fn window_tail_null_anchor() {
    // Anchor beyond the end: the window is bottom-aligned to the last
    // viewport_rows rows; the anchor's offset_rows are IGNORED (the TS clamp
    // sent scrollTop to max, ignoring the offset).
    let big: Vec<u32> = (1..=1000).collect();
    let plan = compose(&big, af(5000, 10), None, 20, 2, &[]);
    assert_eq!(plan.anchor_index, None);
    assert_eq!(plan.window_start, 978);
    assert_eq!(plan.window_end, 1000);
  }

  #[test]
  fn remap_hidden_mid() {
    // Selected 100 is hidden in this sequence: it stays selected, resolving
    // onto the next still-visible line (index of 102), not dropped.
    let plan = compose(&[98, 102, 105], af(98, 0), None, 20, 2, &[100]);
    assert_eq!(plan.selection, vec![1]);
  }

  #[test]
  fn remap_collision_dedupes_sorted() {
    // 103 hidden -> 104 (index 2); 105 -> 106 (index 3); duplicates of 105
    // collapse; 999 beyond the end drops.
    let plan = compose(A, af(100, 0), None, 20, 2, &[105, 100, 105, 103, 999]);
    assert_eq!(plan.selection, vec![0, 2, 3]);
  }
}
