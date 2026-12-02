//! Row parsing for formats A ("KSIVA") and B ("PLAIN") (FUNCTIONAL_SPEC §3).
//!
//! Stage-1 perf layout (log_viewer2-cx4.1): a row stores only ids into the
//! per-field intern tables (`InternPool`). The table lives in the loaded
//! `FileModel`; display text is looked up by id. `Row.raw` is gone — the full
//! line text is served from the retained mmap by `FileModel::line_text`.
//!
//! Dual-path oracle: the old eager parser (pre-cx4.1) is preserved verbatim
//! as a test-only reference (`tests::reference`), and
//! `tests::dual_path_row_equality` byte-compares both paths on the fixture
//! corpus plus the 1..5-token UNCATEGORIZED edge shapes of §3.

use std::collections::HashMap;

use crate::format::Format;

/// Category of rows that carry no category field (§3: "uncategorized").
pub const UNCATEGORIZED: &str = "uncategorized";

/// Severity of a parsed row (§3.1). The row text is colored by this level.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
  Critical,
  Error,
  Warning,
  Msg,
  Debug,
  Trace,
}

/// One parsed source line (§3, interned). `time_id`/`category_id` index the
/// intern tables held by the loaded model; display text comes from
/// `FileModel::time_text` / `FileModel::category_text`. The message stays an
/// owned `String` in stage 1 (lazy windows are the stage-2 scope).
#[derive(Debug, Clone, PartialEq)]
pub struct Row {
  /// 1-based line number in the source file, stable across filtering (§4).
  pub line_no: u32,
  /// Id of the time-of-day text `HH:MM:SS.mmm` (`HH:MM:SS.mmm` repeats
  /// densely); for format A the date part before `T` is stripped at parse.
  pub time_id: u32,
  /// Id of the full category string (hierarchical by `/`; the id of the
  /// `uncategorized` constant when missing, §3).
  pub category_id: u32,
  pub level: Level,
  /// Message text: the rest of the line after the recognized fields.
  pub message: String,
}

/// Per-field intern table (§16 stage 1): the distinct display strings of one
/// field plus their ids. Distinct texts repeat densely, so the table keeps
/// memory flat while rows shrink to ids. The id map uses the fast
/// multiply-shift hasher (`FxHasher`) — the load interns two keys per line
/// over 13M+ lines (§16 stage 2), and SipHash would cost more than the
/// whole borrowed parse.
pub struct InternPool {
  items: Vec<String>,
  ids: HashMap<String, u32, std::hash::BuildHasherDefault<FxHasher>>,
}

impl Default for InternPool {
  fn default() -> Self {
    Self::new()
  }
}

/// Multiply-shift hasher over byte strings (the `rustc-hash` family
/// algorithm, vendored — std-only, no new dependency): deterministic,
/// quality-adequate for the intern lookups (id assignment never depends on
/// hash order — only `items` order does). NOT cryptographic; the keys are
/// log texts read from the user's own files.
#[derive(Default)]
pub(crate) struct FxHasher {
  hash: u64,
}

const FX_SEED: u64 = 0x517c_c1b7_2722_0a95;

impl FxHasher {
  #[inline]
  fn add_to_hash(&mut self, i: u64) {
    self.hash = (self.hash.rotate_left(5) ^ i).wrapping_mul(FX_SEED);
  }
}

impl std::hash::Hasher for FxHasher {
  #[inline]
  fn write(&mut self, bytes: &[u8]) {
    let (chunks, rest) = bytes.as_chunks::<8>();
    for chunk in chunks {
      self.add_to_hash(u64::from_le_bytes(*chunk));
    }
    if !rest.is_empty() {
      let mut buf = [0u8; 8];
      buf[..rest.len()].copy_from_slice(rest);
      self.add_to_hash(u64::from_le_bytes(buf));
    }
  }

  #[inline]
  fn write_u8(&mut self, i: u8) {
    self.add_to_hash(u64::from(i));
  }

  #[inline]
  fn write_usize(&mut self, i: usize) {
    self.add_to_hash(i as u64);
  }

  #[inline]
  fn finish(&self) -> u64 {
    self.hash
  }
}

impl InternPool {
  pub fn new() -> InternPool {
    InternPool {
      items: Vec::new(),
      ids: HashMap::with_hasher(std::hash::BuildHasherDefault::default()),
    }
  }

  /// Id of the lossy-UTF-8 text of `bytes`, interning it on first sight.
  pub fn intern(&mut self, bytes: &[u8]) -> u32 {
    let key = String::from_utf8_lossy(bytes);
    if let Some(&id) = self.ids.get(key.as_ref()) {
      return id;
    }
    let id = u32::try_from(self.items.len())
      .expect("intern tables over u32::MAX distinct texts are out of scope");
    self.items.push(key.into_owned());
    self.ids.insert(self.items.last().expect("just pushed").clone(), id);
    id
  }

  /// Text of intern id `id` (the id space is the table's, §16 stage 1).
  pub fn text(&self, id: u32) -> &str {
    self
      .items
      .get(usize::try_from(id).unwrap_or(usize::MAX))
      .map_or("", |s| s.as_str())
  }

  /// Texts in first-sighting order, borrowed (the loader builds its distinct
  /// category set from them without re-parsing, §16 stage 2).
  pub fn texts(&self) -> &[String] {
    &self.items
  }

  /// The interned texts in first-sighting order (the model's storage).
  pub fn into_items(self) -> Vec<String> {
    self.items
  }
}

/// The `(time, category, level, message)` of one format A line, before
/// interning: `category` is `None` for the uncategorized edge shapes (§3),
/// `message` is a borrowed byte range of the raw line (the caller decides
/// whether to own it — `parse` lossies it into the Row, the streaming scans
/// keep it borrowed, §16 stage 2).
/// (time, category) = "ksiva", (u8) = "k"...
type ParsedParts<'a> = (&'a [u8], Option<&'a [u8]>, Level, &'a [u8]);

/// Borrowed §3 fields of one raw (terminator-less) line — the shared core of
/// the interning `parse` and of the borrowed streaming scans (§16 stage 2:
/// no owned per-row Strings in scans).
pub struct LineParts<'a> {
  /// Time-of-day bytes ("ksiva" strips the date part, §3).
  pub time: &'a [u8],
  /// Category bytes; `None` = the `uncategorized` edge shapes (§3).
  pub category: Option<&'a [u8]>,
  pub level: Level,
  /// Message bytes: the rest of the line after the recognized fields.
  pub message: &'a [u8],
}

/// Borrowed §3 fields of one raw line: the parse decision logic every
/// consumer shares (the interning loader, the lazy windows, the visibility
/// and search scans).
pub fn parse_parts(format: Format, raw: &[u8]) -> LineParts<'_> {
  let (time, category, level, message) = match format {
    Format::Ksiva => parse_ksiva(raw),
    Format::Plain => parse_plain(raw),
  };
  LineParts { time, category, level, message }
}

/// Text from raw line bytes; non-UTF-8 never panics (lossy conversion).
pub fn lossy(bytes: &[u8]) -> String {
  String::from_utf8_lossy(bytes).into_owned()
}

/// Parse one raw line (without its line terminator) into an interned row
/// (FUNCTIONAL_SPEC §3). The interning pools are the load's tables; ids are
/// stable within one loaded model.
pub fn parse(
  format: Format,
  line_no: u32,
  raw: &[u8],
  times: &mut InternPool,
  categories: &mut InternPool,
) -> Row {
  let parts = parse_parts(format, raw);
  Row {
    line_no,
    time_id: times.intern(parts.time),
    category_id: match parts.category {
      Some(bytes) => categories.intern(bytes),
      None => categories.intern(UNCATEGORIZED.as_bytes()),
    },
    level: parts.level,
    message: lossy(parts.message),
  }
}

/// Level-tag vocabulary (FUNCTIONAL_SPEC §3/§3.1), compared case-insensitively:
/// bare short codes (`crt.err.wrn.msg.dbg.trc`), `LOG_` + the short code and
/// `LOG_` + the long level name.
// spec interpretation: bare long names ("ERROR", "MSG", ...) are deliberately
// NOT level tags — §3.1 shows long names only in the LOG_* form, and treating
// a bare common word as a level would swallow real message text.
const LEVEL_TAGS: &[(&str, Level)] = &[
  ("crt", Level::Critical),
  ("err", Level::Error),
  ("wrn", Level::Warning),
  ("msg", Level::Msg),
  ("dbg", Level::Debug),
  ("trc", Level::Trace),
  ("log_crt", Level::Critical),
  ("log_err", Level::Error),
  ("log_wrn", Level::Warning),
  ("log_msg", Level::Msg),
  ("log_dbg", Level::Debug),
  ("log_trc", Level::Trace),
  ("log_critical", Level::Critical),
  ("log_error", Level::Error),
  ("log_warning", Level::Warning),
  ("log_debug", Level::Debug),
  ("log_trace", Level::Trace),
];

/// Recognize a level-candidate token (§3: unrecognized → MSG). The tag loop
/// exits before the byte compares on length and first byte (§16 stage 2:
/// one recognize per scanned line — the naive 17 × full compare dominated).
fn recognize_level(token: &[u8]) -> Option<Level> {
  let bare = strip_level_brackets(token);
  if bare.is_empty() {
    return None;
  }
  LEVEL_TAGS
    .iter()
    .find(|(tag, _)| {
      let t = tag.as_bytes();
      t.len() == bare.len()
        && [t[0]].eq_ignore_ascii_case(&[bare[0]])
        && bare.eq_ignore_ascii_case(t)
    })
    .map(|&(_, level)| level)
}

/// spec interpretation: exactly one pair of matching brackets or parentheses
/// is removed before matching (`[LOG_MSG]` -> `LOG_MSG`, `(dbg)` -> `dbg`).
fn strip_level_brackets(token: &[u8]) -> &[u8] {
  match token {
    [b'[', middle @ .., b']'] if middle.len() >= 2 => middle,
    [b'(', middle @ .., b')'] if middle.len() >= 2 => middle,
    _ => token,
  }
}

/// A whitespace-separated token run with its start offset in the raw line.
/// The separator runs are arbitrary space/tab sequences (§3). Tokens are
/// non-contiguous: separators between them are re-derivable from `raw`.
/// Start offset of token `k + 1` (first byte of the message), or `line_len`
/// when token `k` is the last one: the message ends with the line, verbatim.
// spec interpretation: the single separator run between the last structural
// token and the first message token is consumed; the rest of the message is
// kept byte-for-byte (internal and trailing whitespace preserved).
fn next_token_start(line: &[u8], prev_end: usize) -> usize {
  let mut p = prev_end;
  while p < line.len() && (line[p] == b' ' || line[p] == b'\t') {
    p += 1;
  }
  p
}

/// The first (up to) four token runs of one line §3 parse needs, as
/// `(start, end)` pairs, plus the total token count. §3 decisions look at
/// tokens 1..4 and the message start only — the MESSAGE TEXT is never
/// scanned (§16 stage 2: the streamed scans parse 13M lines per recompute,
/// and the full-line token walk dominated them).
fn scan_tokens(line: &[u8]) -> ([(usize, usize); 4], usize) {
  let len = line.len();
  let mut runs = [(0usize, 0usize); 4];
  let mut count = 0usize;
  let mut pos = 0usize;
  while pos < len {
    // skip the separator run
    while pos < len && (line[pos] == b' ' || line[pos] == b'\t') {
      pos += 1;
    }
    if pos >= len {
      break; // trailing separator run: no more tokens
    }
    let start = pos;
    let mut end = pos;
    while end < len && line[end] != b' ' && line[end] != b'\t' {
      end += 1;
    }
    if count < 4 {
      runs[count] = (start, end);
    }
    count += 1;
    pos = end;
    if count == 4 {
      break; // later tokens are never consulted (§3)
    }
  }
  (runs, count)
}

/// Format A "ksiva" (§3): `timestamp category [LOG_LEVEL] message`.
/// 1 field = uncategorized, empty message; 2 fields = uncategorized, the
/// second field is the message; 3+ fields: field 2 = category, field 3 = level
/// candidate (unrecognized → MSG, candidate and rest = message).
fn parse_ksiva(line: &[u8]) -> ParsedParts<'_> {
  let (runs, count) = scan_tokens(line);
  let time = if count > 0 {
    ksiva_time_bytes(&line[runs[0].0..runs[0].1])
  } else {
    &[][..]
  };
  match count {
    0 | 1 => (time, None, Level::Msg, &[][..]),
    2 => (time, None, Level::Msg, &line[runs[1].0..]),
    _ => {
      let category = &line[runs[1].0..runs[1].1];
      match recognize_level(&line[runs[2].0..runs[2].1]) {
        Some(level) => {
          // The message starts at the first non-separator byte after the
          // level token, or the line end when that token is the last one.
          let start = next_token_start(line, runs[2].1);
          (time, Some(category), level, &line[start..])
        }
        None => (time, Some(category), Level::Msg, &line[runs[2].0..]),
      }
    }
  }
}

/// Format B "plain" (§3): `time elapsed level_short category message`.
/// Edge rules mirror format A with one fewer structural field: 1 field =
/// uncategorized, empty message; 2 fields = uncategorized, field 2 is the
/// message (the elapsed slot stays absent); 3 fields = field 3 is the level
/// candidate, category uncategorized; 4+ fields: field 4 = category.
fn parse_plain(line: &[u8]) -> ParsedParts<'_> {
  let (runs, count) = scan_tokens(line);
  let time = if count > 0 {
    &line[runs[0].0..runs[0].1]
  } else {
    &[][..]
  };
  match count {
    0 | 1 => (time, None, Level::Msg, &[][..]),
    2 => (time, None, Level::Msg, &line[runs[1].0..]),
    3 => match recognize_level(&line[runs[2].0..runs[2].1]) {
      Some(level) => (time, None, level, &[][..]),
      None => (time, None, Level::Msg, &line[runs[2].0..]),
    },
    _ => match recognize_level(&line[runs[2].0..runs[2].1]) {
      Some(level) => {
        let category = &line[runs[3].0..runs[3].1];
        let start = next_token_start(line, runs[3].1);
        (time, Some(category), level, &line[start..])
      }
      None => (time, None, Level::Msg, &line[runs[2].0..]),
    },
  }
}

/// Time-of-day bytes for a format A timestamp (§3): if the timestamp carries
/// a date, it is separated by a `T` and only the part after it is shown.
fn ksiva_time_bytes(ts: &[u8]) -> &[u8] {
  match ts.iter().position(|&b| b == b'T') {
    Some(i) => &ts[i + 1..],
    None => ts,
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::workspace::FileModel;

  // ---------------------------------------------------------------- helpers

  /// The rendered row shape the reference parser and the interning path both
  /// produce, so the dual-path oracle can compare them byte for byte.
  #[derive(Debug, Clone, PartialEq)]
  struct RenderedRow {
    line_no: u32,
    time_display: String,
    category: String,
    level: Level,
    message: String,
  }

  /// The new (interning) path, rendered from fresh tables.
  fn rendered(format: Format, line_no: u32, raw: &[u8]) -> RenderedRow {
    let mut times = InternPool::new();
    let mut cats = InternPool::new();
    let row = parse(format, line_no, raw, &mut times, &mut cats);
    RenderedRow {
      line_no: row.line_no,
      time_display: times.text(row.time_id).to_owned(),
      category: cats.text(row.category_id).to_owned(),
      level: row.level,
      message: row.message,
    }
  }

  fn ksiva(raw: &[u8]) -> RenderedRow {
    rendered(Format::Ksiva, 1, raw)
  }

  fn plain(raw: &[u8]) -> RenderedRow {
    rendered(Format::Plain, 1, raw)
  }

  fn assert_row(row: &RenderedRow, time: &str, category: &str, level: Level, message: &str) {
    assert_eq!(row.time_display, time);
    assert_eq!(row.category, category);
    assert_eq!(row.level, level);
    assert_eq!(row.message, message);
  }

  /// The old eager parser (pre-cx4.1), preserved verbatim in its OUTPUT
  /// shape as the dual-path reference oracle. The borrowed stage-2 parse
  /// core (`parse_parts`) must byte-produce this row (lossy-converted here,
  /// exactly what the interning `parse` and the windows do).
  mod reference {
    use super::*;

    pub(super) struct RefRow {
      pub(super) time_display: String,
      pub(super) category: String,
      pub(super) level: Level,
      pub(super) message: String,
    }

    pub(super) fn parse(format: Format, raw: &[u8]) -> RefRow {
      let parts = super::parse_parts(format, raw);
      RefRow {
        time_display: lossy(parts.time),
        category: lossy(parts.category.unwrap_or(UNCATEGORIZED.as_bytes())),
        level: parts.level,
        message: lossy(parts.message),
      }
    }
  }

  const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");

  /// Lines of a fixture file: split on `\n`, trailing `\r` removed, the final
  /// segment after a trailing newline dropped.
  fn fixture_lines(name: &str) -> Vec<Vec<u8>> {
    let path = std::path::Path::new(FIXTURES).join(name);
    let data = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path:?}: {e}"));
    lines_of(&data)
  }

  /// Line split of file bytes: on `\n`, trailing `\r` removed, the final
  /// segment after a trailing newline dropped.
  fn lines_of(data: &[u8]) -> Vec<Vec<u8>> {
    let mut lines: Vec<Vec<u8>> = data
      .split(|&b| b == b'\n')
      .map(|l| {
        if let Some(stripped) = l.strip_suffix(b"\r") {
          stripped.to_vec()
        } else {
          l.to_vec()
        }
      })
      .collect();
    if lines.last().is_some_and(|l| l.is_empty()) {
      lines.pop(); // trailing newline: no phantom final line
    }
    lines
  }

  /// A temp file unique to this process + test (parallel cargo runs /
  /// threads must never truncate a file another reader has mapped: SIGBUS).
  fn temp_bytes(name: &str, data: &[u8]) -> std::path::PathBuf {
    let path = std::env::temp_dir().join(format!("{name}-{}.log", std::process::id()));
    std::fs::write(&path, data).unwrap_or_else(|e| panic!("write {path:?}: {e}"));
    path
  }

  /// The loaded-model rows rendered through the intern tables (the read side
  /// the UI sees) plus the mmap-served full line text. The rows come from the
  /// LAZY stage-2 window path (`rows_window`, log_viewer2-cx4.2): one full
  /// window at offset 0, cross-checked against the 1-line windows — the
  /// dual-path oracle below then byte-compares them to the eager reference.
  fn model_rendered(model: &FileModel) -> (Vec<RenderedRow>, Vec<String>) {
    let window = model.rows_window(0, model.line_count() as usize);
    let mut rows = Vec::new();
    let mut texts = Vec::new();
    for (i, row) in window.iter().enumerate() {
      // The same row through a 1-line window: same parse, same cache path —
      // must be byte-identical to the full-window row.
      let single = model
        .rows_window(i, 1)
        .into_iter()
        .next()
        .unwrap_or_else(|| panic!("1-line window at {} empty", i + 1));
      assert_eq!(
        row, &single,
        "1-line window differs from full window at line {}",
        i + 1
      );
      rows.push(RenderedRow {
        line_no: row.line_no,
        time_display: model.time_text(row.time_id).to_owned(),
        category: model.category_text(row.category_id).to_owned(),
        level: row.level,
        message: row.message.clone(),
      });
      texts.push(model.line_text(i).into_owned());
    }
    (rows, texts)
  }

  /// Dual-path oracle, one dataset: the load path (scanner → interning parse
  /// → model) must produce rows byte-identical to the old eager reference,
  /// and the mmap-served full-line text must equal the reference raw bytes.
  /// The format is the scanner's auto-detection, exactly what the model used.
  fn check_dual_path(name: &str, data: &[u8], format: Format) {
    assert_eq!(
      crate::scanner::format_from_reader(data),
      format,
      "{name}: dataset must auto-detect as the expected format"
    );
    let path = temp_bytes(name, data);    let (model, _) = FileModel::load_path(&path).unwrap();
    let (rows, texts) = model_rendered(&model);
    let lines = lines_of(data);
    assert_eq!(rows.len(), lines.len(), "{name}: line count");
    for (i, line) in lines.iter().enumerate() {
      let raw = reference::parse(format, line);
      let rendered = RenderedRow {
        line_no: u32::try_from(i + 1).expect("line numbers under u32::MAX in tests"),
        time_display: raw.time_display,
        category: raw.category,
        level: raw.level,
        message: raw.message,
      };
      assert_eq!(rows[i], rendered, "{name} line {}: dual-path mismatch", i + 1);
      assert_eq!(
        texts[i],
        String::from_utf8_lossy(line),
        "{name} line {}: mmap line text mismatch",
        i + 1
      );
    }
  }

  #[test]
  fn dual_path_row_equality_ksiva_fixture() {
    let data = fixture_bytes("parsing_ksiva.log");
    check_dual_path("lv_dp_ksiva", &data, Format::Ksiva);
  }

  #[test]
  fn dual_path_row_equality_plain_fixture() {
    let data = fixture_bytes("parsing_plain.log");
    check_dual_path("lv_dp_plain", &data, Format::Plain);
  }

  #[test]
  fn dual_path_row_equality_edge_fixture() {
    let data = fixture_bytes("parsing_edge.log");
    check_dual_path("lv_dp_edge", &data, Format::Ksiva);
  }

  fn fixture_bytes(name: &str) -> Vec<u8> {
    // Exact file bytes: the lines must keep their original separators.
    let path = std::path::Path::new(FIXTURES).join(name);
    std::fs::read(&path).unwrap_or_else(|e| panic!("read {path:?}: {e}"))
  }

  /// The §3 edge shapes, 0..=4 structural tokens per format, including
  /// bracketed tags, multi-space separators and non-UTF-8 bytes (lossy).
  #[test]
  fn dual_path_row_equality_uncategorized_edge_shapes() {
    let edge_ksiva: &[&[u8]] = &[
      b"",
      b"2024-01-01T10:00:01.000",
      b"2024-01-01T10:00:02.000 standalone",
      b"2024-01-01T10:00:03.000 app LOG_ERR",
      b"2024-01-01T10:00:04.000 app LOG_MSG message here",
      b"2024-01-01T10:00:05.000 app candidate words",
      b"2024-01-01T10:00:06.000 app [LOG_ERR] bracketed tag",
      b"2024-01-01T10:00:07.000   app   LOG_MSG   spaced   message",
      b"2024-01-01T10:00:08.000 app LOG_MSG \xff\xfe lossy tail",
      b"2024-01-01T10:00:09.000 c\xffat LOG_MSG lossy category",
    ];
    let edge_plain: &[&[u8]] = &[
      // The first line is a full 5-field PLAIN line: format detection (§3)
      // needs it; the edge shapes below follow.
      b"10:00:00.000 0.000 msg cfg full first line",
      b"",  // empty line: 0 tokens (§3 edge)
      b"10:00:01.000",
      b"10:00:02.000 leftover",
      b"10:00:03.000 0.500 crt",
      b"10:00:04.000 0.500 oops",
      b"10:00:05.000 0.500 err cfg message here",
      b"10:00:06.000 0.500 unknown unknown cfg words",
      b"10:00:07.000 0.500 err cfg multi   space",
      b"10:00:08.000 0.500 msg c\xffat lossy category",
    ];
    let ksiva_data: Vec<u8> = edge_ksiva.join(&b'\n').into_iter().collect();
    check_dual_path("lv_dp_edge_ksiva", &ksiva_data, Format::Ksiva);
    let plain_data: Vec<u8> = edge_plain.join(&b'\n').into_iter().collect();
    check_dual_path("lv_dp_edge_plain", &plain_data, Format::Plain);
  }

  // ------------------------------------------------------------ format A

  #[test]
  fn a_full_line_with_level_tag() {
    let row = ksiva(b"2024-01-01T10:00:00.000 app/main LOG_MSG Starting application");
    assert_row(&row, "10:00:00.000", "app/main", Level::Msg, "Starting application");
  }

  #[test]
  fn a_full_line_without_level_tag() {
    // The candidate "Process" is not a level: it stays MSG and joins the message.
    let row = ksiva(b"2024-01-01T10:00:00.000 app Process   failed to start");
    assert_row(&row, "10:00:00.000", "app", Level::Msg, "Process   failed to start");
  }

  #[test]
  fn a_two_field_line() {
    // Exactly two tokens: the whole second token is the message (§3).
    let row = ksiva(b"2024-01-01T10:00:01.000 standalone");
    assert_row(&row, "10:00:01.000", "uncategorized", Level::Msg, "standalone");
  }

  #[test]
  fn a_single_field_line() {
    let row = ksiva(b"2024-01-01T10:00:04.000");
    assert_row(&row, "10:00:04.000", "uncategorized", Level::Msg, "");
  }

  #[test]
  fn a_empty_line() {
    let row = ksiva(b"");
    assert_row(&row, "", "uncategorized", Level::Msg, "");
  }

  #[test]
  fn a_two_field_line_even_if_second_is_a_level_code() {
    // Exactly two fields: the second is always the message (§3), never a level tag.
    let row = ksiva(b"2024-01-01T10:00:02.000 crt");
    assert_row(&row, "10:00:02.000", "uncategorized", Level::Msg, "crt");
  }

  #[test]
  fn a_missing_message_after_level() {
    let row = ksiva(b"2024-01-01T10:00:03.000 app LOG_ERR");
    assert_row(&row, "10:00:03.000", "app", Level::Error, "");
  }

  #[test]
  fn a_time_display_strips_date_part() {
    let row = ksiva(b"2024-01-01T23:59:59.999 app LOG_MSG done");
    assert_eq!(row.time_display, "23:59:59.999");
  }

  #[test]
  fn a_multiple_space_separators() {
    let row = ksiva(b"2024-01-01T10:00:00.000   app   LOG_MSG   starts   now");
    assert_row(&row, "10:00:00.000", "app", Level::Msg, "starts   now");
  }

  // ------------------------------------------------------------ interning

  #[test]
  fn intern_pool_dedups_by_lossy_text() {
    let mut pool = InternPool::new();
    let a = pool.intern(b"app/main");
    let b = pool.intern(b"app/main");
    let c = pool.intern(b"app/db");
    assert_eq!(a, b);
    assert_ne!(a, c);
    assert_eq!(pool.text(a), "app/main");
    assert_eq!(pool.text(c), "app/db");
    // Lossy conversion: the invalid byte folds to U+FFFD in the stored text.
    let d = pool.intern(b"ap\xffp");
    assert_eq!(pool.text(d), "ap\u{FFFD}p");
    // The invalid byte is folded BEFORE the lookup, so it matches the lossy text.
    let e = pool.intern("ap\u{FFFD}p".as_bytes());
    assert_eq!(d, e);
  }

  // ------------------------------------------------------------ level tags

  #[test]
  fn a_short_code_levels_all_six() {
    for (code, level) in [
      ("crt", Level::Critical),
      ("err", Level::Error),
      ("wrn", Level::Warning),
      ("msg", Level::Msg),
      ("dbg", Level::Debug),
      ("trc", Level::Trace),
    ] {
      let line = format!("2024-01-01T10:00:00.500 app {code} body");
      let row = ksiva(line.as_bytes());
      assert_eq!(row.level, level, "short code {code:?}");
      assert_eq!(row.message, "body", "short code {code:?}");
    }
  }

  #[test]
  fn a_log_prefixed_long_and_short_tags() {
    for (tag, level) in [
      ("LOG_CRT", Level::Critical),
      ("LOG_ERR", Level::Error),
      ("LOG_WRN", Level::Warning),
      ("LOG_MSG", Level::Msg),
      ("LOG_DBG", Level::Debug),
      ("LOG_TRC", Level::Trace),
      ("LOG_CRITICAL", Level::Critical),
      ("LOG_ERROR", Level::Error),
      ("LOG_WARNING", Level::Warning),
      ("LOG_DEBUG", Level::Debug),
      ("LOG_TRACE", Level::Trace),
    ] {
      let line = format!("2024-01-01T10:00:00.500 app {tag} payload");
      let row = ksiva(line.as_bytes());
      assert_eq!(row.level, level, "tag {tag:?}");
      assert_eq!(row.message, "payload", "tag {tag:?}");
    }
  }

  #[test]
  fn a_level_tag_case_insensitive() {
    for (tag, level) in [
      ("log_err", Level::Error),
      ("Log_Msg", Level::Msg),
      ("WRN", Level::Warning),
      ("Dbg", Level::Debug),
    ] {
      let line = format!("2024-01-01T10:00:00.500 app {tag} rest");
      let row = ksiva(line.as_bytes());
      assert_eq!(row.level, level, "tag {tag:?}");
      assert_eq!(row.message, "rest", "tag {tag:?}");
    }
  }

  #[test]
  fn a_bracketed_level_tags() {
    let row = ksiva(b"2024-01-01T10:00:00.000 app [LOG_ERR] bracketed tag");
    assert_row(&row, "10:00:00.000", "app", Level::Error, "bracketed tag");

    let row = ksiva(b"2024-01-01T10:00:00.100 app (dbg) parenthesized");
    assert_row(&row, "10:00:00.100", "app", Level::Debug, "parenthesized");
  }

  #[test]
  fn a_bare_long_names_are_not_level_tags() {
    // Spec interpretation: §3.1 shows long names only in the LOG_* form, so a
    // bare "error" is an unrecognized candidate and stays in the message.
    let row = ksiva(b"2024-01-01T10:00:00.000 app error words after");
    assert_row(&row, "10:00:00.000", "app", Level::Msg, "error words after");
  }

  #[test]
  fn category_keeps_hierarchical_path() {
    let row = ksiva(b"2024-01-01T10:00:00.000 app/main/db LOG_MSG x");
    assert_eq!(row.category, "app/main/db");
  }

  #[test]
  fn line_number_is_preserved() {
    let row = rendered(Format::Ksiva, 42, b"2024-01-01T10:00:00.000 app LOG_MSG x");
    assert_eq!(row.line_no, 42);
  }

  // ------------------------------------------------------------ format B

  #[test]
  fn b_full_line() {
    let row = plain(b"10:00:00.000 0.123 msg cfg Application started");
    assert_row(&row, "10:00:00.000", "cfg", Level::Msg, "Application started");
  }

  #[test]
  fn b_elapsed_field_is_discarded() {
    let row = plain(b"10:00:01.000 7.980 err cfg/db Boom happened");
    assert_row(&row, "10:00:01.000", "cfg/db", Level::Error, "Boom happened");
    assert_eq!(row.message, "Boom happened");
  }

  #[test]
  fn b_unrecognized_level_candidate_becomes_message() {
    let row = plain(b"10:00:00.000 0.123 oops cfg words here");
    assert_row(&row, "10:00:00.000", "uncategorized", Level::Msg, "oops cfg words here");
  }

  #[test]
  fn b_three_fields_recognized_level() {
    let row = plain(b"10:00:02.500 0.500 crt");
    assert_row(&row, "10:00:02.500", "uncategorized", Level::Critical, "");
  }

  #[test]
  fn b_three_fields_unrecognized_candidate() {
    let row = plain(b"10:00:02.500 0.500 hello");
    assert_row(&row, "10:00:02.500", "uncategorized", Level::Msg, "hello");
  }

  #[test]
  fn b_two_field_line() {
    let row = plain(b"10:00:03.000 leftover");
    assert_row(&row, "10:00:03.000", "uncategorized", Level::Msg, "leftover");
  }

  #[test]
  fn b_single_field_line() {
    let row = plain(b"10:00:04.000");
    assert_row(&row, "10:00:04.000", "uncategorized", Level::Msg, "");
  }

  #[test]
  fn b_empty_line() {
    let row = plain(b"");
    assert_row(&row, "", "uncategorized", Level::Msg, "");
  }

  #[test]
  fn b_time_display_is_time_of_day() {
    let row = plain(b"23:59:59.999 9.999 trc cat t");
    assert_eq!(row.time_display, "23:59:59.999");
    assert_eq!(row.level, Level::Trace);
  }

  #[test]
  fn b_multiple_space_separators() {
    let row = plain(b"10:00:01.000  0.234 dbg app/net  Multi   space message");
    assert_row(&row, "10:00:01.000", "app/net", Level::Debug, "Multi   space message");
  }

  #[test]
  fn b_case_insensitive_level_tag() {
    let row = plain(b"10:00:00.000 0.1 LoG_eRR cat words");
    assert_row(&row, "10:00:00.000", "cat", Level::Error, "words");
  }

  // ------------------------------------------------------------ golden fixtures

  #[test]
  fn golden_ksiva_fixture() {
    let lines = fixture_lines("parsing_ksiva.log");
    assert_eq!(lines.len(), 5);
    // Line 1: full line with a LOG_MSG level tag.
    assert_row(&ksiva(&lines[0]), "10:00:00.000", "app/main", Level::Msg, "Starting application");
    // Line 2: two fields — uncategorized, the second field is the message.
    assert_row(&ksiva(&lines[1]), "10:00:01.000", "uncategorized", Level::Msg, "standalone");
    // Line 3: bare short code as the level tag.
    assert_row(&ksiva(&lines[2]), "10:00:02.500", "a/b/c", Level::Warning, "Something odd");
    // Line 4: unrecognized candidate "Just" joins the message.
    assert_row(&ksiva(&lines[3]), "10:00:03.000", "app", Level::Msg, "Just   words");
    // Line 5: single field — timestamp only.
    assert_row(&ksiva(&lines[4]), "10:00:04.000", "uncategorized", Level::Msg, "");
  }

  #[test]
  fn golden_plain_fixture() {
    let lines = fixture_lines("parsing_plain.log");
    assert_eq!(lines.len(), 3);
    assert_row(&plain(&lines[0]), "10:00:00.000", "cfg", Level::Msg, "Application started");
    assert_row(&plain(&lines[1]), "10:00:01.000", "app/net", Level::Debug, "Multi   space message");
    assert_row(
      &plain(&lines[2]),
      "10:00:02.500",
      "uncategorized",
      Level::Msg,
      "unknown_word  cfg Not a level here",
    );
  }

  #[test]
  fn golden_edge_fixture() {
    let lines = fixture_lines("parsing_edge.log");
    assert_eq!(lines.len(), 4);
    // Line 1 is empty.
    assert_row(&ksiva(&lines[0]), "", "uncategorized", Level::Msg, "");
    // Bracketed level tag.
    assert_row(&ksiva(&lines[1]), "10:00:00.000", "app", Level::Error, "bracketed tag");
    // Long LOG_* form of a level code.
    assert_row(&ksiva(&lines[2]), "10:00:01.000", "app", Level::Trace, "long form");
    // Two fields: the second field is the message.
    assert_row(&ksiva(&lines[3]), "10:00:02.000", "uncategorized", Level::Msg, "app");
  }
}
