//! FHP preset persistence (FUNCTIONAL_SPEC §10.2, §15): the `~/.logviewer/presets/`
//! directory and the save/load file IO behind the `fhp_save`/`fhp_load`
//! commands. Pure IO only — the JSON shape is owned by the UI side
//! (ui/src/fhp.ts); no parsing here.

use std::path::{Path, PathBuf};

/// The presets directory under one settings base dir (`$HOME/.logviewer`),
/// created lazily (§15: catalogs are created lazily). Returned path is what
/// the Save/Load dialogs propose as their default folder.
pub fn presets_dir(base_dir: &Path) -> PathBuf {
  let dir = base_dir.join("presets");
  let _ = std::fs::create_dir_all(&dir);
  dir
}

/// Write one preset file atomically (temp + rename, mirroring the settings
/// store's write discipline): a failed or interrupted write never destroys
/// the previous content. The target's parent directory is created first.
pub fn save_preset(path: &Path, content: &str) -> Result<(), std::io::Error> {
  let parent = path
    .parent()
    .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "no parent directory"))?;
  std::fs::create_dir_all(parent)?;
  let temp = parent.join(format!(".fhp.tmp{}", std::process::id()));
  std::fs::write(&temp, content.as_bytes())?;
  match std::fs::rename(&temp, path) {
    Ok(()) => Ok(()),
    Err(err) => {
      let _ = std::fs::remove_file(&temp);
      Err(err)
    }
  }
}

/// Read one preset file as UTF-8 text. Any path is accepted — validation of
/// the JSON shape lives at the UI boundary (§10.2: on a bad file the current
/// state must stay untouched, so the error text goes back over IPC
/// untouched).
pub fn load_preset(path: &Path) -> Result<String, std::io::Error> {
  std::fs::read_to_string(path)
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::fs;
  use std::sync::atomic::{AtomicU64, Ordering};

  // Parallel tests must never share a temp base: the clock's sub-second
  // resolution repeats across threads, so collide-proof names need a per-process
  // sequence counter (same pattern as settings::tests::temp_dir).
  static SEQ: AtomicU64 = AtomicU64::new(0);

  fn temp_base() -> PathBuf {
    let n = SEQ.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!(
      "lv-fhp-{}-{}-{n}",
      std::process::id(),
      std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
  }

  #[test]
  fn presets_dir_is_base_plus_presets_and_is_created() {
    let base = temp_base().join("no-such-sub");
    let dir = presets_dir(&base);
    assert_eq!(dir, base.join("presets"));
    assert!(dir.is_dir());
    fs::remove_dir_all(&base).ok();
  }

  #[test]
  fn save_creates_missing_parent_and_load_roundtrips() {
    let base = temp_base();
    let path = base.join("new").join("my.fhp.json");
    save_preset(&path, "{\"version\":1}").unwrap();
    assert_eq!(load_preset(&path).unwrap(), "{\"version\":1}");
    fs::remove_dir_all(&base).ok();
  }

  #[test]
  fn failing_save_returns_err_and_leaves_no_temp() {
    let base = temp_base();
    let path = base.join("dir.fhp.json");
    save_preset(&path, "old").unwrap();
    // An existing directory at the target path makes the publish rename
    // fail; the write returns Err and stages nothing behind.
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(save_preset(&path, "new").is_err());
    let leftovers: Vec<String> = fs::read_dir(&base)
      .unwrap()
      .filter_map(|e| {
        let n = e.unwrap().file_name().to_string_lossy().into_owned();
        n.contains("tmp").then_some(n)
      })
      .collect();
    assert!(leftovers.is_empty(), "temp leftovers: {leftovers:?}");
    fs::remove_dir_all(&base).ok();
  }

  #[test]
  fn load_missing_file_is_a_clean_error() {
    assert!(load_preset(&PathBuf::from("/nonexistent/lv-fhp/x")).is_err());
  }

  #[test]
  fn load_rejects_non_utf8() {
    let base = temp_base();
    let path = base.join("bin.fhp.json");
    fs::write(&path, [0x80]).unwrap();
    assert!(load_preset(&path).is_err());
    fs::remove_dir_all(&base).ok();
  }
}
