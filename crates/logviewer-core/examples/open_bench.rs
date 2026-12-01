//! Open/search benchmark for the perf epic (log_viewer2-cx4).
//!
//! Measures, for one file: open latency (LoadStats), RSS after open
//! (ru_maxrss), and a full-file eval pass through simple_query on every row.
//! Run: cargo run --release -p logviewer-core --example open_bench -- <path>

use std::io::Write;
use std::time::Instant;

use logviewer_core::simple_query;
use logviewer_core::workspace::FileModel;

fn maxrss_bytes() -> u64 {
  // unsafe ok: rusage is a plain C struct; -1 = RUSAGE_SELF.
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

  // Terms are double-quoted in the simple query language (§6).
  let query = simple_query::parse("\"error\"").unwrap();
  let n = model.line_count() as usize;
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
}
