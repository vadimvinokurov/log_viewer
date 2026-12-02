//! In-memory file model of one loaded log file: the line-offset index over
//! the source, intern tables, category and level rollups, and LAZY parsed
//! windows (FUNCTIONAL_SPEC §2, §4, §16).
//!
//! Stage-2 perf layout (log_viewer2-cx4.2): the model holds NO rows vector —
//! line data stays in the source (`mmap` + offsets) and rows parse on demand
//! from windows (`rows_window`, a few LRU-cached pages). The bulk passes
//! (load, visibility recompute, search) walk the file through a buffered
//! stream (`LineStream`) instead of the mmap — see `scanner` docs; the mmap
//! serves only window reads. `Row` stays interned (cx4.1): ids into the
//! per-field tables held here, display text by id, message owned at row
//! construction only.

use std::borrow::Cow;
use std::collections::{BTreeSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

use crate::format::Format;
use crate::parser::{InternPool, Level, Row};
use crate::scanner::{LineFeed, LineStream, MmapLines};

pub const LEVELS: [Level; 6] = [
  Level::Critical,
  Level::Error,
  Level::Warning,
  Level::Msg,
  Level::Debug,
  Level::Trace,
];

/// How many parsed windows the LRU keeps (a few pages: a scroll page and
/// its neighbors stay hot, both scroll directions, §16 stage 2).
const WINDOW_CACHE_PAGES: usize = 8;

/// Words per bitset chunk (cx4.3): 8 KiB of bits = 65 536 lines per chunk.
const BITSET_CHUNK_WORDS: usize = 1024;

/// A grow-on-demand line bitset (cx4.3). The load sets bits in ascending
/// line order, so storage is append-only boxed chunks: a chunk address never
/// moves, no realloc ever copies a 2 MB-plus buffer while millions of bits
/// land (the peak-RSS trap a plain growing `Vec<u64>` would hit), and the
/// steady size is exactly `max_bit / 8` bytes plus at most one chunk
/// overhang. A recompute reads it into a flat word mask — the bitsets stay
/// chunked forever, the flat form lives only inside one recompute.
pub struct LineBitset {
  /// Chunk `c` covers bits `[c * 65 536, (c + 1) * 65 536)`: `BitsetChunk`
  /// words of zeroed heap, allocated on the first bit that reaches it.
  chunks: Vec<Box<[u64]>>,
}

impl Default for LineBitset {
  fn default() -> Self {
    LineBitset::new()
  }
}

impl LineBitset {
  pub fn new() -> LineBitset {
    LineBitset { chunks: Vec::new() }
  }

  #[inline]
  pub fn set_bit(&mut self, i: usize) {
    const BITS_PER_CHUNK: usize = BITSET_CHUNK_WORDS * 64;
    let chunk = i / BITS_PER_CHUNK;
    if self.chunks.len() <= chunk {
      // The `vec!` of zeros takes the allocator's zeroed path — the chunk
      // pages stay untouched until the recompute maps them in.
      self
        .chunks
        .resize_with(chunk + 1, || vec![0_u64; BITSET_CHUNK_WORDS].into_boxed_slice());
    }
    let idx = i % BITS_PER_CHUNK;
    self.chunks[chunk][idx / 64] |= 1_u64 << (idx % 64);
  }

  /// OR the bitset into a flat word vector sized at least `flat_words()`
  /// words (a recompute's category or level mask). Words past the mask width
  /// (the last chunk's overhang) are skipped.
  pub fn or_into_flatten(&self, acc: &mut [u64]) {
    for (c, chunk) in self.chunks.iter().enumerate() {
      let base = c * BITSET_CHUNK_WORDS;
      if base >= acc.len() {
        break;
      }
      let end = (base + chunk.len()).min(acc.len());
      for (a, w) in acc[base..end].iter_mut().zip(chunk.iter()) {
        *a |= w;
      }
    }
  }

  /// Popcount of `bitset AND flat` — the §11 per-level counter against a
  /// built category mask.
  pub fn popcount_and(&self, flat: &[u64]) -> u64 {
    let mut ones = 0_u64;
    for (c, chunk) in self.chunks.iter().enumerate() {
      let base = c * BITSET_CHUNK_WORDS;
      if base >= flat.len() {
        break;
      }
      let end = (base + chunk.len()).min(flat.len());
      for (&w, a) in chunk.iter().zip(&flat[base..end]) {
        ones += u64::from((w & a).count_ones());
      }
    }
    ones
  }

  #[cfg(test)]
  fn count_ones(&self) -> u32 {
    self.chunks.iter().flatten().map(|w| w.count_ones()).sum()
  }

  /// One bit of the set (0-based line index); out of range = clear. The
  /// cx4.4 rule/criterion fast-path readers use this.
  pub fn bit(&self, i: usize) -> bool {
    const BITS_PER_CHUNK: usize = BITSET_CHUNK_WORDS * 64;
    self
      .chunks
      .get(i / BITS_PER_CHUNK)
      .is_some_and(|chunk| {
        let idx = i % BITS_PER_CHUNK;
        chunk[idx / 64] & (1_u64 << (idx % 64)) != 0
      })
  }

  /// Resident size of the chunks (the cx4.4 criterion-bits composition line).
  pub fn heap_bytes(&self) -> usize {
    self.chunks.len() * BITSET_CHUNK_WORDS * size_of::<u64>()
  }
}
/// The cx4.3 visibility cache over one loaded file (log_viewer2-cx4.3):
/// per-level and per-leaf line bitsets built during the load pass. Bit `i`
/// of every bitset is the 0-based line index (`line_no = i + 1`). Leaves are
/// indexed by the load's category intern id — the same id space
/// `Row::category_id` addresses — and `leaf_paths` carries the path per id,
/// so a recompute settles §10 once per distinct path, ORs the allowed leaves
/// into a flat mask and serves any category/level toggle from that mask
/// without touching the file again. Memory is one `line_count / 8` bitset
/// per level plus one per distinct category (~19 M lines -> 2.4 MB each).
pub(crate) struct VisibilityBits {
  /// Line count at load time — the bitsets' exclusive upper bit.
  pub(crate) line_count: u64,
  /// One bitset per level, in `LEVELS` order.
  pub(crate) levels: Vec<LineBitset>,
  /// One bitset per interned category id (dense, first-sighting order).
  pub(crate) leaves: Vec<LineBitset>,
  /// Category path per leaf id, same order as `leaves`.
  pub(crate) leaf_paths: Vec<String>,
}

impl VisibilityBits {
  /// Flat word width covering one file's line bits: `ceil(line_count / 64)`.
  pub(crate) fn flat_words(&self) -> usize {
    usize::try_from(self.line_count).unwrap_or(usize::MAX).div_ceil(64)
  }

  /// Resident size of the bitsets (diagnostics; the cx4.3 benchmark line).
  pub(crate) fn heap_bytes(&self) -> usize {
    self
      .levels
      .iter()
      .chain(self.leaves.iter())
      .map(LineBitset::heap_bytes)
      .sum()
  }
}

/// Capacity seed of the offsets vector: file bytes per line, a hair above
/// the 2 GiB benchmark corpus' average so the vector never regrows there.
const BYTES_PER_LINE_ESTIMATE: usize = 100;

/// One-past-the-last handed-out generation stamp (cx4.4): every load takes
/// the next one, so a rebuilt model never collides with its predecessor —
/// the staleness key of the per-criterion and per-rule bitset caches.
static MODEL_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// One parsed-window cache entry: `(offset, limit)` key with its rows.
type WindowKey = (usize, usize);

/// Loaded file: no rows at rest; rows parse on demand from windows.
pub struct FileModel {
  format: Format,
  /// Byte size of the backing file (UI file slot: "name · size").
  size: u64,
  /// The cx4.4 generation stamp: unique per `load_path` call, the staleness
  /// key of the per-criterion and per-rule bitset caches.
  generation: u64,
  /// Source path, re-opened for every streaming scan pass; when it no
  /// longer opens the walk falls back to the mmap (see `scan_lines`).
  path: PathBuf,
  /// Interned time-of-day texts + id map: window parses intern into the
  /// SAME table the load filled, so ids stay stable across the two paths.
  time_interns: Mutex<InternPool>,
  /// Interned category paths + id map (same sharing as `time_interns`).
  category_interns: Mutex<InternPool>,
  /// Distinct full category strings (hierarchical by `/`), sorted. Owner
  /// decision 2026-11-25 (log_viewer2-7u9): no per-category row counting —
  /// the tree shows checkboxes only.
  categories: BTreeSet<String>,
  /// Row count per level, in LEVELS order.
  levels: [u64; 6],
  /// The retained mapped view (None for an empty file): window line bytes
  /// slice off it on demand — zero-copy for valid reads (§16 stage 2).
  mmap: Option<memmap2::Mmap>,
  /// Line-start byte offsets, parallel to the source lines.
  offsets: Vec<u64>,
  /// The cx4.3 visibility cache: per-level and per-leaf line bitsets built
  /// during the load pass (see `VisibilityBits`).
  visibility_bits: VisibilityBits,
  /// LRU of recently parsed windows, oldest first; `WINDOW_CACHE_PAGES`
  /// entries keyed by `(offset, limit)` keep stable scroll both ways.
  windows: Mutex<VecDeque<(WindowKey, Vec<Row>)>>,
}

pub struct LoadStats {
  /// Time spent scanning + parsing (diagnostics only).
  pub elapsed: std::time::Duration,
}

impl FileModel {
  /// Load with ONE borrowed streaming pass (§16 stage 2): line start offsets
  /// collected, intern tables + category set + level counters filled — the
  /// lines parse in place (borrowed), no per-row allocation, no rows vector.
  pub fn load_path(path: &Path) -> std::io::Result<(FileModel, LoadStats)> {
    let t0 = Instant::now();
    let file = std::fs::File::open(path)?;
    let size = file.metadata()?.len();
    let mmap = if size == 0 {
      None
    } else {
      // SAFETY: regular file mapping; the pages the window reads fault the
      // same way any mapped read does (cx4.1 stage-1 behavior).
      Some(unsafe { memmap2::Mmap::map(&file)? })
    };
    // Only the first pages of the map ever fault here (first non-empty line).
    let format = crate::scanner::format_from_reader(mmap.as_deref().unwrap_or(&[]));
    drop(file);

    let mut offsets: Vec<u64> =
      Vec::with_capacity(size as usize / BYTES_PER_LINE_ESTIMATE + 1);
    let mut times = InternPool::new();
    let mut category_interns = InternPool::new();
    let mut levels = [0_u64; 6];
    // The cx4.3 visibility cache fills in the SAME pass (no extra scan): one
    // bit per line in its level bitset and its category's leaf bitset. Level
    // bitsets exist from the start; leaf bitsets appear with their intern id
    // (dense, first-sighting order — a new id is exactly `leaves.len()`).
    let mut level_bits: Vec<LineBitset> = (0..LEVELS.len()).map(|_| LineBitset::new()).collect();
    let mut leaves: Vec<LineBitset> = Vec::new();
    // The one load pass: offsets are recorded per line, time/category keys
    // intern borrowed, level counted — the message bytes never leave the
    // streamed line (owned Strings exist only in `rows_window` on demand).
    // No shrink_to_fit afterwards: the realloc copy of a grown vector would
    // double the load's peak memory for no gain (the cap stays resident).
    let mut stream = LineStream::open(path)?;
    while let Ok(Some((start, line))) = stream.next_line() {
      let line_index = offsets.len(); // 0-based; the bit that represents it
      offsets.push(start);
      let parts = crate::parser::parse_parts(format, &line);
      times.intern(parts.time);
      let cat_id = category_interns.intern(match parts.category {
        Some(bytes) => bytes,
        None => crate::parser::UNCATEGORIZED.as_bytes(),
      });
      // Intern ids are dense and first-sighting ordered, so a fresh id is
      // exactly one past the current leaf count — a new category leaf
      // bitset starts here (the defensive `get_mut` keeps an out-of-range
      // id from panicking; it cannot happen with this pool).
      let cat_idx = usize::try_from(cat_id).unwrap_or(usize::MAX);
      if cat_idx == leaves.len() {
        leaves.push(LineBitset::new());
      }
      if let Some(leaf) = leaves.get_mut(cat_idx) {
        leaf.set_bit(line_index);
      }
      let level_idx = level_index(parts.level);
      level_bits[level_idx].set_bit(line_index);
      levels[level_idx] += 1;
    }
    // The distinct category paths are exactly the table's texts (every
    // first-sighting intern came from a row); first-sighting order is
    // irrelevant to the sorted set.
    let categories: BTreeSet<String> =
      category_interns.texts().iter().cloned().collect();
    let line_count = offsets.len() as u64;
    let visibility_bits = VisibilityBits {
      line_count,
      levels: level_bits,
      leaf_paths: category_interns.texts().to_vec(),
      leaves,
    };
    Ok((
      FileModel {
        format,
        size,
        generation: MODEL_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
        path: path.to_owned(),
        time_interns: Mutex::new(times),
        category_interns: Mutex::new(category_interns),
        categories,
        levels,
        mmap,
        offsets,
        visibility_bits,
        windows: Mutex::new(VecDeque::new()),
      },
      LoadStats { elapsed: t0.elapsed() },
    ))
  }

  pub fn format(&self) -> Format {
    self.format
  }

  pub fn line_count(&self) -> u64 {
    u64::try_from(self.offsets.len()).unwrap_or(u64::MAX)
  }

  /// Byte size of the backing file (UI file slot: "name · size").
  pub fn size(&self) -> u64 {
    self.size
  }

  /// The cx4.4 generation stamp: one value per load, unique across loads —
  /// the staleness key of the per-criterion and per-rule bitset caches.
  pub fn generation(&self) -> u64 {
    self.generation
  }

  /// Parsed rows of the half-open window `[offset, offset + limit)` (§16
  /// stage 2): just the requested lines parse (zero-copy line bytes off the
  /// mapped view), through the model's intern tables so ids match the load.
  /// Repeated fetches of the same window are served by the small LRU.
  pub fn rows_window(&self, offset: usize, limit: usize) -> Vec<Row> {
    let key = (offset, limit);
    let mut cache = self.windows.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(pos) = cache.iter().position(|(k, _)| *k == key) {
      let (k, rows) = cache.remove(pos).unwrap_or_default();
      cache.push_back((k, rows.clone()));
      return rows;
    }
    let rows = self.parse_window(offset, limit);
    if cache.len() >= WINDOW_CACHE_PAGES {
      cache.pop_front();
    }
    cache.push_back((key, rows.clone()));
    rows
  }

  /// The single row at 0-based `i` (the 1-line window); `None` out of range.
  pub fn parsed_row(&self, i: usize) -> Option<Row> {
    if i >= self.offsets.len() {
      return None;
    }
    self.rows_window(i, 1).into_iter().next()
  }

  fn parse_window(&self, offset: usize, limit: usize) -> Vec<Row> {
    let count = self.offsets.len();
    let start = offset.min(count);
    let end = offset.saturating_add(limit).min(count);
    let mut times = self.time_interns.lock().unwrap_or_else(|e| e.into_inner());
    let mut cats = self
      .category_interns
      .lock()
      .unwrap_or_else(|e| e.into_inner());
    let mut rows = Vec::with_capacity(end.saturating_sub(start));
    for i in start..end {
      let parts = crate::parser::parse_parts(self.format, self.line_bytes(i));
      rows.push(Row {
        // 1-based numbering: the window index is 0-based (§4, Row::line_no).
        line_no: line_no(i + 1),
        time_id: times.intern(parts.time),
        category_id: match parts.category {
          Some(bytes) => cats.intern(bytes),
          None => cats.intern(crate::parser::UNCATEGORIZED.as_bytes()),
        },
        level: parts.level,
        message: crate::parser::lossy(parts.message),
      });
    }
    rows
  }

  /// Raw bytes of the 0-based line `i` (terminator-less), served off the
  /// retained mmap (window serving — the only reader of the map, §16 stage 2).
  pub fn line_bytes(&self, i: usize) -> &[u8] {
    crate::scanner::line_at(self.data(), &self.offsets, i)
  }

  /// Full line text of the 0-based line `i`, lossy UTF-8 — the same text the
  /// §7 engine filters on. Borrowed when the bytes are valid UTF-8: no
  /// allocation on the hot path (§16 stage 1).
  pub fn line_text(&self, i: usize) -> Cow<'_, str> {
    String::from_utf8_lossy(self.line_bytes(i))
  }

  /// Display text of intern id `id` (from `Row::time_id`).
  pub fn time_text(&self, id: u32) -> String {
    table_text(&self.time_interns, id)
  }

  /// Display text of intern id `id` (from `Row::category_id`).
  pub fn category_text(&self, id: u32) -> String {
    table_text(&self.category_interns, id)
  }

  /// Distinct category paths, sorted by full path.
  pub fn categories(&self) -> impl Iterator<Item = &str> + '_ {
    self.categories.iter().map(|path| path.as_str())
  }

  /// Row count per level.
  pub fn level_count(&self, level: Level) -> u64 {
    self.levels[level_index(level)]
  }

  /// The cx4.3 visibility cache (`VisibilityBits`): the load-time per-level
  /// and per-leaf line bitsets the visibility recompute's fast path reads.
  pub(crate) fn visibility_bits(&self) -> &VisibilityBits {
    &self.visibility_bits
  }

  /// Resident size of the visibility cache (the cx4.3 benchmark line).
  pub fn visibility_cache_bytes(&self) -> usize {
    self.visibility_bits.heap_bytes()
  }

  /// Distinct interned time texts (§16 diagnostics for the perf epic).
  pub fn interned_times(&self) -> usize {
    self.time_interns.lock().unwrap_or_else(|e| e.into_inner()).texts().len()
  }

  /// Distinct interned category texts (§16 diagnostics for the perf epic).
  pub fn interned_categories(&self) -> usize {
    self
      .category_interns
      .lock()
      .unwrap_or_else(|e| e.into_inner())
      .texts()
      .len()
  }

  /// One streaming pass over all loaded lines, in ascending order (§16
  /// stage 2): `f` receives the 1-based line number and the raw borrowed
  /// bytes (a Cow buffer slice — valid only until the next call). The
  /// primary source re-reads the file through the buffered stream (the
  /// mapped view is reserved for window serving; the darwin RSS reasoning
  /// is in the `scanner` module docs); when the path no longer opens, the
  /// walk falls back to the retained mmap. A source that shrank after the
  /// load just ends the pass early, like the old in-bounds walk.
  pub fn scan_lines(&self, f: &mut dyn FnMut(u32, &[u8])) {
    let count = self.offsets.len();
    match LineStream::open(&self.path) {
      Ok(mut stream) => Self::walk_lines(&mut stream, count, f),
      Err(_) => {
        let mut fallback = MmapLines::new(self.data(), &self.offsets);
        Self::walk_lines(&mut fallback, count, f);
      }
    }
  }

  fn walk_lines(
    feed: &mut dyn crate::scanner::LineFeed,
    count: usize,
    f: &mut dyn FnMut(u32, &[u8]),
  ) {
    let mut i = 0_usize;
    while i < count {
      match feed.next_line() {
        Ok(Some((_, line))) => {
          f(line_no(i + 1), &line);
          i += 1;
        }
        // End of input, or the source shrank / failed after the load: stop,
        // as the old in-bounds walk did.
        Ok(None) | Err(_) => break,
      }
    }
  }

  /// The mapped view, empty for an empty file. The offsets index guarantees
  /// the accessor ranges.
  fn data(&self) -> &[u8] {
    self.mmap.as_deref().unwrap_or(&[])
  }
}

fn table_text(pool: &Mutex<InternPool>, id: u32) -> String {
  pool
    .lock()
    .unwrap_or_else(|e| e.into_inner())
    .text(id)
    .to_owned()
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

  /// The cx4.3 line bitset: bits land ascending per file line, so the
  /// chunked storage never compacts — set/popcount/AND-OR semantics only.
  #[test]
  fn line_bitset_set_count_and_or_are_exact() {
    let mut bs = LineBitset::new();
    assert_eq!(bs.count_ones(), 0);
    // Bits spread over more than one chunk, with word-internal gaps.
    for i in [0_usize, 63, 64, 1000, 65_535, 65_536, 1_000_000] {
      bs.set_bit(i);
    }
    assert_eq!(bs.count_ones(), 7);
    // OR into a flat word vector (the recompute's category mask).
    let words = 1_000_000 / 64 + 1;
    let mut flat = vec![0_u64; words];
    bs.or_into_flatten(&mut flat);
    assert_eq!(flat.iter().map(|w| w.count_ones()).sum::<u32>(), 7);
    // The OR is additive: a second set does not double anything.
    bs.or_into_flatten(&mut flat);
    assert_eq!(flat.iter().map(|w| w.count_ones()).sum::<u32>(), 7);
    // AND-popcount against the flat mask counts the shared bits only.
    assert_eq!(bs.popcount_and(&flat), 7);
    let mut other = vec![0_u64; words];
    other[0] = 1; // only bit 0 shared with the bitset
    other[100] = u64::MAX;
    assert_eq!(bs.popcount_and(&other), 1);
    // Reading a set and an unset bit.
    assert!(bs.bit(63));
    assert!(!bs.bit(62));
    assert!(bs.bit(1_000_000));
    assert!(!bs.bit(999_999));
  }

  /// The cx4.3 visibility cache: per-level and per-leaf bitsets built during
  /// the same load pass must carry exactly the load's rollups — per-level
  /// popcounts equal the model level counts, leaf membership matches the
  /// category intern table, and the flat word width covers `line_count`.
  #[test]
  fn visibility_bits_match_the_load_rollups() {
    let data = concat!(
      "2024-01-01T10:00:00.000 app/main LOG_MSG a\n", // line 1
      "2024-01-01T10:00:01.000 app/main/db LOG_ERR b\n", // line 2
      "2024-01-01T10:00:02.000 app LOG_TRC c\n", // line 3
      "2024-01-01T10:00:03.000 LOG_MSG no category\n", // line 4
      "2024-01-01T10:00:04.000 app LOG_DBG dup\n", // line 5
      "\n", // line 6: uncategorized
    )
    .as_bytes();
    let path = temp_file("lv_ws_bits.log", data);
    let (model, _) = FileModel::load_path(&path).unwrap();
    let bits = model.visibility_bits();
    assert_eq!(bits.line_count, model.line_count());
    assert_eq!(bits.flat_words(), 1); // 6 lines fit in one u64 word
    // Per-level popcounts equal the §11 rollups.
    for (idx, level) in LEVELS.iter().enumerate() {
      let mut flat = vec![0_u64; bits.flat_words()];
      bits.levels[idx].or_into_flatten(&mut flat);
      let ones: u32 = flat.iter().map(|w| w.count_ones()).sum();
      assert_eq!(u64::from(ones), model.level_count(*level), "{level:?}");
    }
    // Leaf bitsets: one per interned category, bits at the right lines.
    assert_eq!(bits.leaf_paths.len(), model.categories().count());
    let leaf_lines = |path: &str| -> Vec<u32> {
      let id = bits.leaf_paths.iter().position(|p| p == path).expect("leaf present");
      let mut flat = vec![0_u64; bits.flat_words()];
      bits.leaves[id].or_into_flatten(&mut flat);
      flat
        .iter()
        .enumerate()
        .flat_map(|(w, word)| (0..64).filter(move |&b| word & (1u64 << b) != 0).map(move |b| (w * 64 + b) as u32 + 1))
        .collect()
    };
    assert_eq!(leaf_lines("app/main"), vec![1]);
    assert_eq!(leaf_lines("app/main/db"), vec![2]);
    assert_eq!(leaf_lines("uncategorized"), vec![6]);
    // The intern-id space is dense: one bitset per id, ids in first-sighting
    // order (line 1's "app/main" is the first intern, so id 0).
    assert_eq!(bits.leaves.len(), bits.leaf_paths.len());
    assert_eq!(bits.leaf_paths[0], "app/main");
  }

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

  /// cx4.4: every load gets a fresh generation stamp — the criterion-bitset
  /// staleness key (a rebuilt model invalidates cached bitsets).
  #[test]
  fn generation_differs_between_loads_and_stable_within_one_model() {
    let data = b"2024-01-01T10:00:00.000 app LOG_MSG a\n";
    let path = temp_file("lv_ws_gen1.log", data);
    let path2 = temp_file("lv_ws_gen2.log", data);
    let (m1, _) = FileModel::load_path(&path).unwrap();
    let (m2, _) = FileModel::load_path(&path2).unwrap();
    assert_ne!(m1.generation(), m2.generation(), "fresh load, fresh stamp");
    assert_eq!(m1.generation(), m1.generation(), "stable within one model");
    assert_eq!(m2.generation(), m2.generation());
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
    let row0 = model.parsed_row(0).unwrap();
    assert_eq!(model.time_text(row0.time_id), "10:00:00.000");
    assert_eq!(model.category_text(row0.category_id), "app/main");
    let row1 = model.parsed_row(1).unwrap();
    // Dense repeats share one id: both rows see 10:00:00.000-ish times and
    // the same category path.
    assert_eq!(model.time_text(row1.time_id), "10:00:00.500");
    assert_eq!(row1.category_id, row0.category_id);
    let row2 = model.parsed_row(2).unwrap();
    // The 4-token line: LOG_MSG is the category token (§3 rule).
    assert_eq!(model.category_text(row2.category_id), "LOG_MSG");
  }

  #[test]
  fn empty_file_model_line_never_slices() {
    let path = temp_file("lv_ws_empty.log", b"");
    let (model, _) = FileModel::load_path(&path).unwrap();
    assert_eq!(model.line_count(), 0);
    assert_eq!(model.categories().count(), 0);
    assert!(model.parsed_row(0).is_none());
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
    assert_eq!(model.parsed_row(0).unwrap().message, "a");
    // The lazy window slices half-open, clamped at the end of the model.
    assert_eq!(model.rows_window(1, 2).len(), 2);
    assert_eq!(model.rows_window(4, 10).len(), 2);
    assert_eq!(model.rows_window(9, 10).len(), 0);
  }

  /// The window LRU serves the same rows it parsed, and evicts beyond its
  /// few-page cap without changing what any window contains.
  #[test]
  fn window_cache_serves_and_evicts_consistently() {
    // More distinct lines than the cache cap, so walk+evict are exercised.
    let lines: Vec<String> = (0..WINDOW_CACHE_PAGES + 2)
      .map(|i| format!("2024-01-01T10:00:{:02}.000 app LOG_MSG row {i}", i % 60))
      .collect();
    let data = lines.join("\n") + "\n";
    let path = temp_file("lv_ws_cache.log", data.as_bytes());
    let (model, _) = FileModel::load_path(&path).unwrap();
    let first = model.rows_window(0, 2);
    let first_again = model.rows_window(0, 2); // cache hit
    assert_eq!(first, first_again);
    // More than the cache cap: the oldest entry evicts, still correct.
    for i in 0..(WINDOW_CACHE_PAGES + 2) {
      let rows = model.rows_window(i, 1);
      assert_eq!(rows.len(), 1);
      assert_eq!(rows[0].line_no, u32::try_from(i + 1).unwrap());
      assert_eq!(rows[0].message, format!("row {i}"));
    }
    assert_eq!(model.rows_window(0, 2), first);
    // The cache holds exactly its cap of windows.
    assert_eq!(
      model.windows.lock().unwrap_or_else(|e| e.into_inner()).len(),
      WINDOW_CACHE_PAGES
    );
  }

  /// `scan_lines` walks the same lines the mmap walk serves: offsets, byte
  /// content and 1-based numbering agree with `parsed_row`/`line_bytes`.
  #[test]
  fn scan_lines_matches_the_mmap_walk() {
    let data = b"2024-01-01T10:00:00.000 app/main LOG_MSG a\n2024-01-01T10:00:01.000 LOG_DBG standalone tail\n\n2024-01-01T10:00:03.000";
    let path = temp_file("lv_ws_scan.log", data);
    let (model, _) = FileModel::load_path(&path).unwrap();
    let mut scanned: Vec<(u32, String)> = Vec::new();
    model.scan_lines(&mut |line_no, line| {
      scanned.push((line_no, String::from_utf8_lossy(line).into_owned()));
    });
    assert_eq!(scanned.len() as u64, model.line_count());
    for (pos, (line_no, text)) in scanned.iter().enumerate() {
      assert_eq!(*line_no, u32::try_from(pos + 1).unwrap(), "line number");
      assert_eq!(text, model.line_text(pos).as_ref(), "line {pos} bytes");
      let row = model.parsed_row(pos).expect("row in range");
      assert_eq!(row.line_no, *line_no);
    }
  }
}
