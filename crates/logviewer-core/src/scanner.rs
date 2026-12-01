//! Line scanning: memory-mapped reading, line offset index, format detection
//! (FUNCTIONAL_SPEC §3: two formats auto-detected by the first non-empty line).
//!
//! Stage-1 perf layout (log_viewer2-cx4.1): the scanner holds the mmap
//! itself (no heap copy of the mapped view) and dies after load; the loaded
//! model keeps the mmap alive via `into_parts` so line text can be served
//! from the mapped view without a per-row copy.

use std::cell::Cell;
use std::fs;
use std::io;
use std::path::Path;

use memmap2::Mmap;
#[cfg(not(target_os = "macos"))]
use memmap2::UncheckedAdvice;

use crate::format::Format;

/// Mapped-page release behind the ascending line scans (§16 stage 1). Every
/// hot walk over a file — the load scan and every visibility/search/recompute
/// pass — serves its lines from the same mmap in ascending row order; the
/// pages fully below the current line's page carry no live data at that
/// moment (clean file-backed pages, parsed into owned fields already), so
/// `MADV_DONTNEED` frees them and keeps the resident view at a sliding
/// window instead of the whole file. A dropped page re-faults transparently
/// from the page cache on any later access — reads stay correct, only the
/// timing of a recompute may gain the fault cost.
pub struct MapEvictor {
  /// Byte offset up to which the mapped pages were already released.
  released: Cell<u64>,
  /// Row index of the previous access (`None` before the first): a walk that
  /// restarts from the front (every visibility recompute) must reset the
  /// cursor, or the re-fetched pages would accumulate again.
  last_i: Cell<Option<usize>>,
}

impl Default for MapEvictor {
  fn default() -> Self {
    Self::new()
  }
}

impl MapEvictor {
  pub fn new() -> MapEvictor {
    MapEvictor {
      released: Cell::new(0),
      last_i: Cell::new(None),
    }
  }

  /// The new release cursor for one ascending access of line `i` (which
  /// starts at byte `offset`). Pure so the semantics are unit-testable:
  /// - a restarted walk (`i` below the previous index) resets the cursor to 0,
  /// - a cursor already past `offset` keeps its position (no backward release),
  /// - crossing `chunk` since the last release drops everything below the
  ///   current line's release granularity (the caller then slices from
  ///   exactly `offset`, so no live byte is inside the released range).
  fn next_released(
    offset: u64,
    released: u64,
    last_i: Option<usize>,
    i: usize,
    chunk: u64,
    page: u64,
  ) -> u64 {
    if last_i.is_some_and(|prev| i < prev) {
      return 0;
    }
    if offset < released {
      return released;
    }
    if offset.saturating_sub(released) >= chunk {
      release_bound(offset, page)
    } else {
      released
    }
  }

  /// One ascending access at 0-based line `i` with byte start `offset`.
  /// Best effort: an advice failure only leaves the pages resident (the
  /// un-released behavior of the previous builds), never wrong data.
  pub(crate) fn evict(&self, mmap: &Mmap, i: usize, offset: u64) {
    // SAFETY invariant of the release calls below: the release range is
    // page-aligned and ends at or below `offset`, and no borrow of the
    // mapping exists across this call (the parser borrows each line slice
    // after this point and drops it before the next access; the released
    // clean file-backed pages re-fault from the page cache on any later
    // read without data loss).
    let released = self.released.get();
    let next = Self::next_released(
      offset,
      released,
      self.last_i.get(),
      i,
      EVICT_CHUNK,
      page_size(),
    );
    self.last_i.set(Some(i));
    if next > released {
      let from = usize::try_from(released).unwrap_or(0);
      let len = usize::try_from(next - released).unwrap_or(0);
      release_pages(mmap, from, len);
      self.released.set(next);
    }
  }
}

const EVICT_CHUNK: u64 = 64 * 1024 * 1024;

/// System page bytes, used as the release-bound granularity (the bounds are
/// always at or below the accessed line's first byte, which is the invariant
/// the parser relies on; the release call re-rounds to the real page size).
#[cfg(unix)]
fn page_size() -> u64 {
  static PAGE: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
  *PAGE.get_or_init(|| {
    let sys = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    u64::try_from(sys).unwrap_or(4096).max(4096)
  })
}

/// Windows has no sysconf; the release calls there are a stub anyway.
#[cfg(not(unix))]
fn page_size() -> u64 {
  4096
}

/// Release the clean, file-backed pages of `[from, from + len)` of the
/// mapped view: Darwin kills them out of the resident set (its
/// MADV_DONTNEED leaves RSS untouched — measured on this repo's probe),
/// other unixes use MADV_DONTNEED directly. Errors are dropped: the release
/// is a footprint optimization, never a correctness step.
fn release_pages(mmap: &Mmap, from: usize, len: usize) {
  let page = page_size() as usize;
  let aligned_from = from / page * page;
  let end = (from + len) / page * page;
  if end <= aligned_from {
    return;
  }
  let ptr = mmap.as_ptr();
  #[cfg(target_os = "macos")]
  {
    // SAFETY: ptr points at the mapped region; from/end are page-aligned
    // offsets inside it (guarded by the empty-range check above). The
    // c_int result (0 / -1) is dropped on purpose: see the fn docs.
    let _ = unsafe { libc::msync(ptr.add(aligned_from).cast::<u8>().cast_mut().cast(), end - aligned_from, libc::MS_KILLPAGES) };
  }
  #[cfg(not(target_os = "macos"))]
  {
    // SAFETY: DontNeed is only conceptually a write; the range is inside the
    // mapping and no borrow of it exists across this call.
    let _ = unsafe { mmap.unchecked_advise_range(UncheckedAdvice::DontNeed, from, (end - from) + (from - aligned_from)) };
  }
}

/// Exclusive release bound one release-granularity step below `offset`.
fn release_bound(offset: u64, page: u64) -> u64 {
  offset / page * page
}

pub struct Scanner {
  /// None for an empty file (memmap2 cannot map a zero-length file); the
  /// mapped view is NOT copied to the heap (§16 stage 1).
  mmap: Option<Mmap>,
  offsets: Vec<u64>,
  format: Format,
  /// Sliding-window release driver of the load scan; dies with the scanner.
  evictor: MapEvictor,
}

impl Scanner {
  pub fn open(path: &Path) -> io::Result<Scanner> {
    let file = fs::File::open(path)?;
    let mmap = if file.metadata()?.len() == 0 {
      None
    } else {
      Some(unsafe { Mmap::map(&file)? })
    };
    let data = mmap.as_deref().unwrap_or(&[]);
    let offsets = build_offsets(data);
    let format = format_from_reader(data);
    Ok(Scanner {
      mmap,
      offsets,
      format,
      evictor: MapEvictor::new(),
    })
  }

  pub fn line_count(&self) -> usize {
    self.offsets.len()
  }

  /// Byte length of the backing data (file size; travels in the load result
  /// so the UI file slot can show "name · size" without re-reading the path).
  pub fn size(&self) -> u64 {
    u64::try_from(self.data().len()).unwrap_or(u64::MAX)
  }

  /// Raw bytes of 1-based line `i`, without the trailing `\n` / `\r\n`.
  pub fn raw_line(&self, i: usize) -> &[u8] {
    assert!(i >= 1 && i <= self.line_count(), "line index out of range");
    let index = i - 1;
    if let Some(mmap) = &self.mmap {
      // The release happens before the slice is taken: the released range
      // ends at or below this line's page, so the returned slice is always
      // backed by live pages (see the module docs).
      self.evictor.evict(mmap, index, self.offsets[index]);
    }
    line_at(self.data(), &self.offsets, index)
  }

  pub fn format(&self) -> Format {
    self.format
  }

  /// Ownership transfer at load end (§16 stage 1): the model keeps the mmap
  /// and the offsets so line text stays available after the scanner dies
  /// (plus its own release driver for the reader walks).
  pub fn into_parts(self) -> (Option<Mmap>, Vec<u64>) {
    (self.mmap, self.offsets)
  }

  fn data(&self) -> &[u8] {
    self.mmap.as_deref().unwrap_or(&[])
  }
}

/// Bytes of the 0-based line `i` (raw, terminator-less) sliced off `data` by
/// the line-start offsets: Scanner::raw_line and FileModel::line_bytes share
/// the same math.
pub fn line_at<'a>(data: &'a [u8], offsets: &'a [u64], i: usize) -> &'a [u8] {
  assert!(i < offsets.len(), "line index out of range");
  let start = usize::try_from(offsets[i]).expect("byte offsets fit usize");
  let end = if i + 1 < offsets.len() {
    let next = usize::try_from(offsets[i + 1]).expect("byte offsets fit usize");
    next - eol_len(&data[next.saturating_sub(2)..next])
  } else {
    // Last line may or may not end with a line terminator.
    let mut end = data.len();
    if end > start && data[end - 1] == b'\n' {
      end -= 1;
      if end > start && data[end - 1] == b'\r' {
        end -= 1;
      }
    } else if end > start && data[end - 1] == b'\r' {
      end -= 1;
    }
    end
  };
  &data[start..end]
}

/// Length of the line terminator ending at byte `end`: `\r\n` = 2, `\n` = 1.
/// `tail` holds the last two bytes before `end` (fewer at buffer start).
fn eol_len(tail: &[u8]) -> usize {
  match tail {
    [b'\r', b'\n'] => 2,
    [_, b'\n'] | [_, b'\r'] => 1,
    [b'\n'] | [b'\r'] => 1,
    _ => 0,
  }
}

/// Byte offsets of every line start. The last line is counted even without a
/// trailing newline; a trailing newline does not produce a phantom line.
pub fn build_offsets(data: &[u8]) -> Vec<u64> {
  if data.is_empty() {
    return Vec::new();
  }
  let mut offsets: Vec<u64> = Vec::with_capacity(data.len() / 80 + 1);
  offsets.push(0);
  for p in memchr::memchr_iter(b'\n', data) {
    let next = p + 1;
    if next == data.len() {
      break; // trailing newline: no phantom line
    }
    offsets.push(next as u64);
  }
  offsets.shrink_to_fit();
  offsets
}

/// Detect the format from the first non-empty line (§3).
pub fn format_from_reader(data: &[u8]) -> Format {
  let mut rest = data;
  loop {
    let Some(p) = memchr::memchr(b'\n', rest) else {
      return classify(trim_eol(rest));
    };
    let line = trim_eol(&rest[..p]);
    if line.iter().all(|&b| b == b' ' || b == b'\t') {
      rest = &rest[p + 1..];
      continue;
    }
    return classify(line);
  }
}

fn classify(line: &[u8]) -> Format {
  let mut fields = 0;
  let mut first: Option<&[u8]> = None;
  for field in line
    .split(|&b| b == b' ' || b == b'\t')
    .filter(|f| !f.is_empty())
  {
    if first.is_none() {
      first = Some(field);
    }
    fields += 1;
  }
  match first {
    Some(ts) if fields >= 5 && looks_like_time(ts) => Format::Plain,
    _ => Format::Ksiva,
  }
}

/// `HH:MM:SS.mmm`, exactly 12 bytes (§3 format B first field).
fn looks_like_time(ts: &[u8]) -> bool {
  ts.len() == 12
    && ts[2] == b':'
    && ts[5] == b':'
    && ts[8] == b'.'
    && (0..12)
      .filter(|&i| !matches!(i, 2 | 5 | 8))
      .all(|i| ts[i].is_ascii_digit())
}

fn trim_eol(line: &[u8]) -> &[u8] {
  let mut end = line.len();
  while end > 0 && (line[end - 1] == b'\n' || line[end - 1] == b'\r') {
    end -= 1;
  }
  &line[..end]
}

#[cfg(test)]
mod tests {
  use super::*;

  // -------------------------------------------------------- release cursor

  const CHUNK: u64 = 1024;
  const GRAN: u64 = 16;

  fn bound(offset: u64) -> u64 {
    release_bound(offset, GRAN)
  }

  #[test]
  fn cursor_releases_once_per_chunk_beyond() {
    // First access of a long walk: everything below the bound is released
    // (the bound is at or below the accessed line's own start).
    assert_eq!(MapEvictor::next_released(CHUNK, 0, None, 0, CHUNK, GRAN), bound(CHUNK));
    assert_eq!(MapEvictor::next_released(CHUNK + 5, 0, None, 1, CHUNK, GRAN), bound(CHUNK + 5));
  }

  #[test]
  fn cursor_holds_within_chunk() {
    // Small step: nothing released, cursor keeps its position.
    assert_eq!(MapEvictor::next_released(500, 0, None, 0, CHUNK, GRAN), 0);
    let released = bound(CHUNK);
    assert_eq!(MapEvictor::next_released(CHUNK, released, Some(0), 1, CHUNK, GRAN), released);
    // A tiny step above the released cursor is also a hold.
    assert_eq!(
      MapEvictor::next_released(CHUNK + 3, released, Some(0), 2, CHUNK, GRAN),
      released
    );
  }

  #[test]
  fn cursor_restarts_on_a_new_walk() {
    // A new recompute pass from the front resets the cursor: the re-fetched
    // pages are released behind again instead of re-accumulating.
    let released = bound(CHUNK);
    assert_eq!(MapEvictor::next_released(100, released, Some(9_999), 0, CHUNK, GRAN), 0);
  }

  #[test]
  fn cursor_never_moves_backward() {
    let released = bound(CHUNK);
    // An ascending row whose bytes start below the cursor (a mid-file probe
    // window) must not shrink the released prefix.
    assert_eq!(MapEvictor::next_released(10, released, Some(5), 6, CHUNK, GRAN), released);
  }

  // ------------------------------------------------- release data integrity

  /// The OS claim the whole eviction design rests on: after the release, the
  /// reads of the SAME mapping still return the file bytes verbatim (dropped
  /// clean file-backed pages re-fault from the page cache).
  #[test]
  fn release_keeps_reads_intact() {
    let dir = std::env::temp_dir();
    let path = dir.join(format!("lv_scan_evict-{}.log", std::process::id()));
    // 4 pages of repeating, position-dependent bytes.
    let page = page_size() as usize;
    let mut data = Vec::with_capacity(4 * page);
    for i in 0..4 * page {
      data.push((i % 251) as u8);
    }
    std::fs::write(&path, &data).unwrap();
    let file = fs::File::open(&path).unwrap();
    let mmap = unsafe { Mmap::map(&file).expect("test file maps") };
    // Release the first page. The release failure only means the
    // un-released behavior (platform stub); skip the readback assertion.
    release_pages(&mmap, 0, page);
    // The whole mapping still reads back byte-for-byte.
    assert_eq!(&mmap[..], &data[..]);
    let _ = std::fs::remove_file(&path);
  }
}
