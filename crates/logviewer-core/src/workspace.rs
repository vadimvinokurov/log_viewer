//! In-memory file model of one loaded log file: a parsed index over the
//! scanner, plus category and level rollups (FUNCTIONAL_SPEC §2, §4, §16).
//!
//! Stage-1 perf layout (log_viewer2-cx4.1): rows are interned — `Row` holds
//! ids into the per-field tables, and the mmap (plus the line-offset index)
//! stays alive in the model so the full line text is served off the mapped
//! view (`line_bytes` / `line_text`) without a per-row copy.

use std::collections::BTreeSet;
use std::path::Path;
use std::time::Instant;

use crate::format::Format;
use crate::parser::{InternPool, Level, Row};
use crate::scanner::{MapEvictor, Scanner};

pub const LEVELS: [Level; 6] = [
  Level::Critical,
  Level::Error,
  Level::Warning,
  Level::Msg,
  Level::Debug,
  Level::Trace,
];

/// Loaded file: every line parsed once at load; row access is O(1).
///
/// Perf note (§16): stage 1 interns `time_display` and `category` and keeps
/// the mmap instead of a per-row raw copy; stage 2 (log_viewer2-cx4.2) moves
/// to lazy windows.
pub struct FileModel {
  format: Format,
  rows: Vec<Row>,
  /// Interned time-of-day texts, id -> text (first-sighting order).
  time_table: Vec<String>,
  /// Interned category paths, id -> text (first-sighting order).
  category_table: Vec<String>,
  /// Distinct full category strings (hierarchical by `/`), sorted. Owner
  /// decision 2026-11-25 (log_viewer2-7u9): no per-category row counting —
  /// the tree shows checkboxes only.
  categories: BTreeSet<String>,
  /// Row count per level, in LEVELS order.
  levels: [u64; 6],
  /// Byte size of the backing file (UI file slot: "name · size").
  size: u64,
  /// The retained mapped view (None for an empty file): line text of any
  /// row is sliced from it on demand, no per-row raw copy (§16 stage 1).
  mmap: Option<memmap2::Mmap>,
  /// Line-start byte offsets, parallel to `rows`.
  offsets: Vec<u64>,
  /// Sliding-window release driver of the reader walks (every recompute and
  /// search read the model in ascending row order; see `scanner::MapEvictor`).
  evictor: MapEvictor,
}

pub struct LoadStats {
  /// Time spent scanning + parsing (diagnostics only).
  pub elapsed: std::time::Duration,
}

impl FileModel {
  pub fn load_path(path: &Path) -> std::io::Result<(FileModel, LoadStats)> {
    let t0 = Instant::now();
    let scanner = Scanner::open(path)?;
    let format = scanner.format();
    let size = scanner.size();
    let max = scanner.line_count();
    let mut times = InternPool::new();
    let mut category_interns = InternPool::new();
    let rows: Vec<Row> = (1..=max)
      .map(|i| {
        crate::parser::parse(
          format,
          line_no(i),
          scanner.raw_line(i),
          &mut times,
          &mut category_interns,
        )
      })
      .collect();
    let mut categories = BTreeSet::new();
    let mut levels = [0_u64; 6];
    for row in &rows {
      let key = category_interns.text(row.category_id);
      // No String allocation on the hot path: the set check borrows the
      // interned category, only the first sighting of a path allocates.
      if !categories.contains(key) {
        categories.insert(key.to_owned());
      }
      levels[level_index(row.level)] += 1;
    }
    let (mmap, offsets) = scanner.into_parts();
    Ok((
      FileModel {
        format,
        rows,
        time_table: times.into_items(),
        category_table: category_interns.into_items(),
        categories,
        levels,
        size,
        mmap,
        offsets,
        evictor: MapEvictor::new(),
      },
      LoadStats { elapsed: t0.elapsed() },
    ))
  }

  pub fn format(&self) -> Format {
    self.format
  }

  pub fn line_count(&self) -> u64 {
    self.rows.len() as u64
  }

  /// Byte size of the backing file (UI file slot: "name · size").
  pub fn size(&self) -> u64 {
    self.size
  }

  pub fn row(&self, i: usize) -> Option<&Row> {
    self.rows.get(i)
  }

  pub fn rows_slice(&self, offset: usize, limit: usize) -> &[Row] {
    let start = offset.min(self.rows.len());
    let end = (offset + limit).min(self.rows.len());
    &self.rows[start..end]
  }

  /// Raw bytes of the 0-based line `i` (terminator-less), served off the
  /// retained mmap. The 0-based index matches `row(i)`.
  pub fn line_bytes(&self, i: usize) -> &[u8] {
    let data = self.data();
    if let Some(mmap) = &self.mmap
      && let Some(&start) = self.offsets.get(i)
    {
      // The release happens before the slice is taken: the released range
      // ends at or below this line's start, so the returned slice is always
      // backed by live pages (see `scanner::MapEvictor`).
      self.evictor.evict(mmap, i, start);
    }
    crate::scanner::line_at(data, &self.offsets, i)
  }

  /// Full line text of the 0-based line `i`, lossy UTF-8 — the same text the
  /// §7 engine filters on. Borrowed when the bytes are valid UTF-8: no
  /// allocation on the hot path (§16 stage 1).
  pub fn line_text(&self, i: usize) -> std::borrow::Cow<'_, str> {
    String::from_utf8_lossy(self.line_bytes(i))
  }

  /// Display text of intern id `id` (from `Row::time_id`).
  pub fn time_text(&self, id: u32) -> &str {
    table_text(&self.time_table, id)
  }

  /// Display text of intern id `id` (from `Row::category_id`).
  pub fn category_text(&self, id: u32) -> &str {
    table_text(&self.category_table, id)
  }

  /// Distinct category paths, sorted by full path.
  pub fn categories(&self) -> impl Iterator<Item = &str> + '_ {
    self.categories.iter().map(|path| path.as_str())
  }

  /// Row count per level.
  pub fn level_count(&self, level: Level) -> u64 {
    self.levels[level_index(level)]
  }

  /// Distinct interned time texts (§16 diagnostics for the perf epic).
  pub fn interned_times(&self) -> usize {
    self.time_table.len()
  }

  /// Distinct interned category texts (§16 diagnostics for the perf epic).
  pub fn interned_categories(&self) -> usize {
    self.category_table.len()
  }

  /// The mapped view, empty for an empty file. The rows guarantee the index
  /// range of every accessor that slices it.
  fn data(&self) -> &[u8] {
    self.mmap.as_deref().unwrap_or(&[])
  }
}

fn table_text(table: &[String], id: u32) -> &str {
  table
    .get(usize::try_from(id).unwrap_or(usize::MAX))
    .map_or("", |s| s.as_str())
}

fn level_index(level: Level) -> usize {
  LEVELS
    .iter()
    .position(|&l| l == level)
    .expect("LEVELS covers all six levels")
}

fn line_no(i: usize) -> u32 {
  u32::try_from(i).expect("log files longer than u32::MAX lines are out of scope")
}

#[cfg(test)]
mod tests {
  use super::*;

  fn temp_file(name: &str, data: &[u8]) -> std::path::PathBuf {
    let path = std::env::temp_dir().join(name);
    std::fs::write(&path, data).unwrap();
    path
  }

  #[test]
  fn size_is_the_file_byte_length() {
    let data = b"2024-01-01T10:00:00.000 app/main LOG_MSG a\n2024-01-01T10:00:01.000 app/main LOG_MSG b\n";
    let path = temp_file("lv_ws_size.log", data);
    let (model, _) = FileModel::load_path(&path).unwrap();
    // Mock contract (UI design): the file slot shows "name · 842 MB" — the
    // byte size travels from the load, not a re-read of the path.
    assert_eq!(model.size(), data.len() as u64);
  }

  #[test]
  fn line_text_serves_full_lines_from_the_mmap() {
    let data = b"2024-01-01T10:00:00.000 app/main LOG_MSG a\n2024-01-01T10:00:01.000 app LOG_ERR b\r\n\nlast";
    let path = temp_file("lv_ws_line_text.log", data);
    let (model, _) = FileModel::load_path(&path).unwrap();
    assert_eq!(model.line_count(), 4);
    assert_eq!(model.line_text(0), "2024-01-01T10:00:00.000 app/main LOG_MSG a");
    // A CRLF terminator is stripped the same way the scanner strips it.
    assert_eq!(model.line_text(1), "2024-01-01T10:00:01.000 app LOG_ERR b");
    assert_eq!(model.line_text(2), "");
    // The final line without a terminator.
    assert_eq!(model.line_text(3), "last");
  }

  #[test]
  fn interned_display_text_matches_the_parsed_fields() {
    let data = concat!(
      "2024-01-01T10:00:00.000 app/main LOG_MSG a\n",
      "2024-01-01T10:00:00.500 app/main LOG_ERR b\n",
      "2024-01-01T10:00:03.000 LOG_MSG no category\n",
    )
    .as_bytes();
    let path = temp_file("lv_ws_intern.log", data);
    let (model, _) = FileModel::load_path(&path).unwrap();
    let row0 = model.row(0).unwrap();
    assert_eq!(model.time_text(row0.time_id), "10:00:00.000");
    assert_eq!(model.category_text(row0.category_id), "app/main");
    let row1 = model.row(1).unwrap();
    // Dense repeats share one id: both rows see 10:00:00.000-ish times and
    // the same category path.
    assert_eq!(model.time_text(row1.time_id), "10:00:00.500");
    assert_eq!(row1.category_id, row0.category_id);
    let row2 = model.row(2).unwrap();
    // The 4-token line: LOG_MSG is the category token (§3 rule).
    assert_eq!(model.category_text(row2.category_id), "LOG_MSG");
  }

  #[test]
  fn empty_file_model_line_never_slices() {
    let path = temp_file("lv_ws_empty.log", b"");
    let (model, _) = FileModel::load_path(&path).unwrap();
    assert_eq!(model.line_count(), 0);
    assert_eq!(model.categories().count(), 0);
    assert!(model.row(0).is_none());
  }

  #[test]
  fn loads_distinct_categories() {
    // Owner decision 2026-11-25 (log_viewer2-7u9): no per-category row
    // counting — the model holds the distinct category paths only; levels
    // keep the §11 counters. The fixture repeats "app" so the set semantics
    // stay observable (it must appear exactly once).
    let path = temp_file(
      "lv_ws_basic.log",
      concat!(
        "2024-01-01T10:00:00.000 app/main LOG_MSG a\n",
        "2024-01-01T10:00:01.000 app/main/db LOG_ERR b\n",
        "2024-01-01T10:00:02.000 app LOG_TRC c\n",
        "2024-01-01T10:00:03.000 LOG_MSG no category\n",
        "2024-01-01T10:00:04.000 app LOG_DBG dup\n",
        "\n",
      )
      .as_bytes(),
    );
    // First line decides the format: timestamp without a 12-byte time-of-day
    // token -> KSIVA.
    let (model, _) = FileModel::load_path(&path).unwrap();
    assert_eq!(model.format(), Format::Ksiva);
    assert_eq!(model.line_count(), 6);
    assert_eq!(
      model.categories().collect::<std::vec::Vec<&str>>(),
      vec![
        // BTreeSet order: U+004C ("LOG_MSG") sorts before lowercase bytes.
        "LOG_MSG",
        "app",
        "app/main",
        "app/main/db",
        // the trailing empty line is uncategorized with an empty message (§3)
        "uncategorized",
      ]
    );
    // "2024-01-01T10:00:03.000 LOG_MSG no category": 4 tokens, so LOG_MSG is
    // the category (§3 rule: 3+ fields -> field 2 is the category).
    assert_eq!(model.level_count(Level::Msg), 3); // lines 1, 4 and the empty line
    assert_eq!(model.level_count(Level::Debug), 1); // the "dup" line
    assert_eq!(model.level_count(Level::Error), 1);
    assert_eq!(model.level_count(Level::Trace), 1);
    assert_eq!(model.level_count(Level::Critical), 0);
    assert_eq!(model.row(0).unwrap().message, "a");
    assert_eq!(model.rows_slice(1, 2).len(), 2);
    assert_eq!(model.rows_slice(4, 10).len(), 2);
    assert_eq!(model.rows_slice(9, 10).len(), 0);
  }
}
