//! Open/search benchmark for the perf epic (log_viewer2-cx4).
//!
//! Measures, for one file: open latency (LoadStats), peak RSS (getrusage),
//! and the per-operation costs of the perf report: full search pass, plain
//! and regex filter recompute, category toggle recompute, level toggle
//! recompute (Visibility::visible_with_counts, one pass per toggle), the
//! lazy-window page parse latency (fresh parse vs LRU-cached refetch), and
//! the cx4.4 per-criterion ops: filter enable/disable toggle (bit ops only),
//! filter add-to-answer (one streamed build pass) and the ~13-criteria RSS
//! composition. Run: cargo run --release -p logviewer-core --example
//! open_bench -- <path>
//!
//! RSS note (cx4.4): every operation below prints its line and releases its
//! output vector before the next one — a 20M-line visible set is ~76 MiB,
//! and retaining them all would measure the harness, not the engine.

use std::io::Write;
use std::time::Instant;

use logviewer_core::matching::Matcher;
use logviewer_core::parser::{parse_parts, Level};
use logviewer_core::simple_query;
use logviewer_core::visibility::Visibility;
use logviewer_core::workspace::FileModel;

fn maxrss_bytes() -> u64 {
  // unsafe ok: rusage is a plain C struct.
  let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
  unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) };
  // macOS reports bytes; Linux reports KiB.
  let rss = u64::try_from(usage.ru_maxrss).unwrap_or(0);
  #[cfg(target_os = "macos")]
  {
    rss
  }
  #[cfg(not(target_os = "macos"))]
  {
    rss * 1024
  }
}

fn main() {
  let path = std::env::args().nth(1).expect("usage: open_bench <path>");
  let t0 = Instant::now();
  let (model, stats) = FileModel::load_path(std::path::Path::new(&path)).unwrap();
  let open_elapsed = stats.elapsed;
  let mut out = std::io::stdout().lock();
  let _ = writeln!(out, "file={path}");
  let _ = writeln!(out, "open_elapsed_s={:.3}", open_elapsed.as_secs_f64());
  let _ = writeln!(out, "wall_total_s={:.3}", t0.elapsed().as_secs_f64());
  let _ = writeln!(out, "maxrss_gib={:.2}", maxrss_bytes() as f64 / (1 << 30) as f64);
  let _ = writeln!(out, "lines={}", model.line_count());
  // Memory-composition diagnostics (stage 2: no rows vector, no message
  // heap — the resident data is the offsets index + the intern tables; the
  // mapped view is charged only where window reads touch it).
  let n = model.line_count() as usize;
  let _ = writeln!(
    out,
    "offsets_bytes={:.2} intern_times={} intern_categories={} (GiB / entries)",
    (n * 8) as f64 / (1 << 30) as f64,
    model.interned_times(),
    model.interned_categories()
  );
  // The cx4.3 visibility cache: per-level + per-leaf line bitsets built
  // during the load pass (one line_count/8 bitset per level and per
  // distinct category — toggles recompute from these with no rescan).
  let _ = writeln!(
    out,
    "visibility_bits_bytes={:.2} (GiB / cache)",
    model.visibility_cache_bytes() as f64 / (1 << 30) as f64
  );
  // Load-peak diagnostics (peak-so-far is monotonic, so this reads the RSS
  // the load itself consumed before the measured ops disturb the picture).
  let _ = writeln!(
    out,
    "load_peak_gib={:.2}",
    maxrss_bytes() as f64 / (1 << 30) as f64
  );
  for level in [
    Level::Critical,
    Level::Error,
    Level::Warning,
    Level::Msg,
    Level::Debug,
    Level::Trace,
  ] {
    let _ = writeln!(out, "level_{}={}", format!("{level:?}").to_lowercase(), model.level_count(level));
  }

  // Full search pass (§16 stage 2): a borrowed streaming scan — parse_parts
  // per line, the message lossy-converted only when valid UTF-8 borrows do
  // not apply, no per-row owned Strings beyond the lossy Cow, no rows. The
  // memchr needle prefilter (decided design: "memchr for the needle") skips
  // the borrowed parse for lines the term cannot be inside at all; it is
  // exact for ASCII lines and falls back to the full parse otherwise (a
  // non-ASCII byte could unicode-fold to ASCII text).
  const TERM: &str = "error";
  let query = simple_query::parse(&format!("\"{TERM}\"")).unwrap();
  let term_bytes = TERM.as_bytes();
  fn raw_contains_ci(line: &[u8], term: &[u8]) -> bool {
    if !line.is_ascii() {
      return true;
    }
    memchr::memchr2_iter(term[0], term[0].to_ascii_uppercase(), line).any(|pos| {
      let end = pos + term.len();
      end <= line.len() && line[pos..end].eq_ignore_ascii_case(term)
    })
  }
  let n = model.line_count() as usize;
  let ts = Instant::now();
  let mut hits = 0_usize;
  model.scan_lines(&mut |_line_no, line| {
    if !raw_contains_ci(line, term_bytes) {
      return;
    }
    let parts = parse_parts(model.format(), line);
    let message = String::from_utf8_lossy(parts.message);
    if simple_query::eval(&query, message.as_ref()) {
      hits += 1;
    }
  });
  let _ = writeln!(
    out,
    "search_message_only_s={:.3} hits={hits} (of {n} lines)",
    ts.elapsed().as_secs_f64()
  );

  // --- Lazy window page parse latency (the scroll first-render cost). ---
  // A page at 50% of the file, the shape the shell's table fetches; the
  // fresh parse runs once, the same window through the cache must be ~0.
  const PAGE: usize = 100;
  let mid = n / 2;
  let ts = Instant::now();
  let page_rows = model.rows_window(mid, PAGE);
  let _ = writeln!(
    out,
    "window_fresh_s={:.4} rows={}",
    ts.elapsed().as_secs_f64(),
    page_rows.len()
  );
  let ts = Instant::now();
  let cached_rows = model.rows_window(mid, PAGE);
  let _ = writeln!(
    out,
    "window_cached_s={:.4} identical={}",
    ts.elapsed().as_secs_f64(),
    cached_rows == page_rows
  );

  // --- Visibility recomputes: one streaming scan per operation. ---
  // The app enables every distinct category path AND its ancestor prefixes
  // at load (ipc::repopulate_categories walks the `/`-parts), so a realistic
  // Visibility starts with the full whitelist. Each op prints its line and
  // releases its output vector before the next op (see the RSS note above).
  fn enable_all(vis: &mut Visibility, model: &FileModel) {
    for path in model.categories() {
      let mut prefix = String::new();
      for segment in path.split('/') {
        if !prefix.is_empty() {
          prefix.push('/');
        }
        prefix.push_str(segment);
        vis.set_category_enabled(&prefix, true);
      }
    }
  }

  {
    let mut vis = Visibility::new();
    enable_all(&mut vis, &model);
    vis.add_filter(Matcher::plain("error"));
    vis.set_filter_enabled(0, true);
    let ts = Instant::now();
    let visible = vis.visible_with_counts(&model);
    let _ = writeln!(
      out,
      "filter_plain_visible_s={:.3} visible={}",
      ts.elapsed().as_secs_f64(),
      visible.0.len()
    );
  }

  {
    let mut vis = Visibility::new();
    enable_all(&mut vis, &model);
    vis.add_filter(Matcher::regex("error|fail|load"));
    vis.set_filter_enabled(0, true);
    let ts = Instant::now();
    let visible = vis.visible_with_counts(&model);
    let _ = writeln!(
      out,
      "filter_regex_visible_s={:.3} visible={}",
      ts.elapsed().as_secs_f64(),
      visible.0.len()
    );
  }

  // Category toggle: all enabled, then the first path off, recompute, on,
  // recompute (two full passes, like two §10 checkbox clicks).
  let Some(first_cat) = model.categories().next().map(|p| p.to_owned()) else {
    panic!("no categories in {path}");
  };
  {
    let mut vis = Visibility::new();
    enable_all(&mut vis, &model);
    vis.set_category_enabled(&first_cat, false);
    let ts = Instant::now();
    let off_count = vis.visible_lines(&model).len();
    let off_elapsed = ts.elapsed().as_secs_f64();
    vis.set_category_enabled(&first_cat, true);
    let ts = Instant::now();
    let restored_count = vis.visible_lines(&model).len();
    let _ = writeln!(
      out,
      "category_toggle_off_s={off:.3} on_s={on:.3} off_visible={} restored_visible={}",
      off_count,
      restored_count,
      off = off_elapsed,
      on = ts.elapsed().as_secs_f64(),
    );
  }

  // Level toggle: all categories enabled, debug off (the largest bucket),
  // recompute, back on.
  {
    let mut vis = Visibility::new();
    enable_all(&mut vis, &model);
    vis.set_level_enabled(Level::Debug, false);
    let ts = Instant::now();
    let off_count = vis.visible_lines(&model).len();
    let off_elapsed = ts.elapsed().as_secs_f64();
    vis.set_level_enabled(Level::Debug, true);
    let ts = Instant::now();
    let restored_count = vis.visible_lines(&model).len();
    let _ = writeln!(
      out,
      "level_off_s={off:.3} on_s={on:.3} off_visible={} restored_visible={}",
      off_count,
      restored_count,
      off = off_elapsed,
      on = ts.elapsed().as_secs_f64(),
    );
  }

  // --- cx4.4 per-criterion bitsets: toggle vs add vs ~13-criteria RSS. ---

  // Filter enable/disable toggle (cx4.4 target <= 0.05s, bit ops only): the
  // plain filter's bitset builds during the first add recompute; a toggle
  // must not stream the file again — off shows the whole file (no active
  // filter narrows, §7), on restores the filter's own count.
  {
    let mut vis = Visibility::new();
    enable_all(&mut vis, &model);
    vis.add_filter(Matcher::plain("error"));
    let built = vis.visible_with_counts(&model).0.len();
    vis.set_filter_enabled(0, false);
    let ts = Instant::now();
    let off_count = vis.visible_with_counts(&model).0.len();
    let filter_off_s = ts.elapsed().as_secs_f64();
    vis.set_filter_enabled(0, true);
    let ts = Instant::now();
    let on_count = vis.visible_with_counts(&model).0.len();
    let _ = writeln!(
      out,
      "filter_toggle_off_s={filter_off_s:.3} on_s={:.3} off_visible={off_count} restored_visible={on_count} (built={built})",
      ts.elapsed().as_secs_f64(),
    );
  }

  // Filter add-to-answer latency (cx4.4: one streamed pass builds the
  // bitset, the recompute itself is bit ops).
  {
    let mut vis = Visibility::new();
    enable_all(&mut vis, &model);
    vis.add_filter(Matcher::regex("error|fail|load"));
    let ts = Instant::now();
    let count = vis.visible_with_counts(&model).0.len();
    let _ = writeln!(out, "filter_add_s={:.3} visible={count}", ts.elapsed().as_secs_f64());
  }

  // ~13 criteria for the RSS composition (cx4.4 acceptance): the two text
  // filters above rebuilt here plus 4 line-number criteria (their bitsets
  // build with no scan) + 3 pins (2 line-number + 1 plain pattern) — the
  // plain pin is the only extra streamed pass. The composition line reports
  // the cache sizes; the full-coverage bitset memory for k text criteria is
  // `k * line_count / 8` (a line-number bitset only allocates chunks up to
  // its line, so the measured sum is smaller by that sparseness).
  let mut vis = Visibility::new();
  enable_all(&mut vis, &model);
  vis.add_filter(Matcher::plain("error"));
  let _ = vis.visible_with_counts(&model);
  vis.add_filter(Matcher::regex("error|fail|load"));
  let _ = vis.visible_with_counts(&model);
  for ln in [3_u32, 7, 11, 1_000_003] {
    vis.add_filter(Matcher::line_no(ln));
  }
  vis.add_pin(Matcher::line_no(5));
  vis.add_pin(Matcher::line_no(9));
  vis.add_pin(Matcher::plain("reconnect"));
  let ts = Instant::now();
  let many_count = vis.visible_with_counts(&model).0.len();
  let _ = writeln!(
    out,
    "criteria_13_build_s={:.3} visible={many_count} pins_included",
    ts.elapsed().as_secs_f64()
  );
  let _ = writeln!(
    out,
    "visibility_bits_bytes={:.2} criterion_bits_bytes={:.2} (GiB: cx4.3 cache / cx4.4 criterion bitsets)",
    model.visibility_cache_bytes() as f64 / (1 << 30) as f64,
    vis.criterion_bits_bytes() as f64 / (1 << 30) as f64,
  );
  let _ = writeln!(
    out,
    "maxrss_after_13_criteria_gib={:.2}",
    maxrss_bytes() as f64 / (1 << 30) as f64
  );
}
