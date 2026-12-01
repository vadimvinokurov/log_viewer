//! Open/search benchmark for the perf epic (log_viewer2-cx4).
//!
//! Measures, for one file: open latency (LoadStats), peak RSS (getrusage),
//! and the per-operation costs of the perf report: full search pass, plain
//! and regex filter recompute, category toggle recompute, level toggle
//! recompute (Visibility::visible_with_counts, one pass per toggle).
//! Run: cargo run --release -p logviewer-core --example open_bench -- <path>

use std::io::Write;
use std::time::Instant;

use logviewer_core::matching::Matcher;
use logviewer_core::parser::Level;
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
  // Memory-composition diagnostics: row structs + message heap (allocator
  // chunks, capacity) + offsets + intern tables vs the mapped view (on
  // darwin the release driver cannot drop mapped pages, so the file size is
  // a lower bound of the resident view; on linux MADV_DONTNEED frees it).
  let n = model.line_count() as usize;
  let mut msg_bytes = 0usize;
  for row in model.rows_slice(0, n) {
    msg_bytes += row.message.capacity();
  }
  let _ = writeln!(
    out,
    "rows_bytes={:.2} msg_heap={:.2} offsets_bytes={:.2} times_bytes={:.2} (GiB)",
    (n * std::mem::size_of::<logviewer_core::parser::Row>()) as f64 / (1 << 30) as f64,
    msg_bytes as f64 / (1 << 30) as f64,
    (n * 8) as f64 / (1 << 30) as f64,
    (model.interned_times() * (std::mem::size_of::<String>() + 16))
      as f64
        / (1 << 30) as f64
  );
  // Load-peak diagnostics (peak-so-far is monotonic, so this reads the RSS
  // the load itself consumed before the measured ops disturb the picture).
  let _ = writeln!(
    out,
    "load_peak_gib={:.2} intern_times={} intern_categories={}",
    maxrss_bytes() as f64 / (1 << 30) as f64,
    model.interned_times(),
    model.interned_categories()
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

  let n = model.line_count() as usize;
  let query = simple_query::parse("\"error\"").unwrap();
  let ts = Instant::now();
  let mut hits = 0_usize;
  for i in 0..n {
    let line = &model.row(i).unwrap().message;
    if simple_query::eval(&query, line) {
      hits += 1;
    }
  }
  let _ = writeln!(
    out,
    "search_message_only_s={:.3} hits={hits}",
    ts.elapsed().as_secs_f64()
  );

  // --- Visibility recomputes: one pass over the model per operation. ---
  // The app enables every distinct category path AND its ancestor prefixes
  // at load (ipc::repopulate_categories walks the `/`-parts), so a realistic
  // Visibility starts with the full whitelist.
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

  // Category toggle: all enabled, then the first path off, recompute, on,
  // recompute (two full passes, like two §10 checkbox clicks).
  let Some(first_cat) = model.categories().next().map(|p| p.to_owned()) else {
    panic!("no categories in {path}");
  };
  let mut vis = Visibility::new();
  enable_all(&mut vis, &model);
  vis.set_category_enabled(&first_cat, false);
  let ts = Instant::now();
  let cat_lines = vis.visible_lines(&model);
  let off_elapsed = ts.elapsed().as_secs_f64();
  vis.set_category_enabled(&first_cat, true);
  let ts = Instant::now();
  let cat_lines_restored = vis.visible_lines(&model);
  let _ = writeln!(
    out,
    "category_toggle_off_s={off:.3} on_s={on:.3} off_visible={} restored_visible={}",
    cat_lines.len(),
    cat_lines_restored.len(),
    off = off_elapsed,
    on = ts.elapsed().as_secs_f64(),
  );

  // Level toggle: all categories enabled, debug off (the largest bucket),
  // recompute, back on.
  let mut vis = Visibility::new();
  enable_all(&mut vis, &model);
  vis.set_level_enabled(Level::Debug, false);
  let ts = Instant::now();
  let lvl_lines = vis.visible_lines(&model);
  let off_elapsed = ts.elapsed().as_secs_f64();
  vis.set_level_enabled(Level::Debug, true);
  let ts = Instant::now();
  let lvl_lines_restored = vis.visible_lines(&model);
  let _ = writeln!(
    out,
    "level_off_s={off:.3} on_s={on:.3} off_visible={} restored_visible={}",
    lvl_lines.len(),
    lvl_lines_restored.len(),
    off = off_elapsed,
    on = ts.elapsed().as_secs_f64(),
  );
}
