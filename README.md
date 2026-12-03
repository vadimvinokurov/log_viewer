# logviewer

A local log-viewer desktop app for two plain-text log formats (Tauri 2 + Rust
core + React). Reads large files fast, never writes to them. See `docs/`
for the functional specification and internals.

## Usage

### Opening a log file

Click **Open** in the bottom bar or drop a `.log` file onto the window. Files of
hundreds of megabytes load without freezing the UI; the app never writes to the
file it shows. Rows are parsed into columns: line number, time of day
(`HH:MM:SS.mmm`), category, level, message. Two formats are detected
automatically — timestamps carry only the time of day as far as matching is
concerned (a date part, if present, is ignored).

### The sidebar

The left panel has five tabs:

| Tab | What's in it |
|---|---|
| **Categories** | Category tree with per-category and "All" checkboxes |
| **Filters** | Text filters — rows matching at least one enabled filter stay visible (OR) |
| **Highlights** | Highlight rules — matched fragments are colored in the table |
| **Pinned** | Pinned rows — always visible, bypassing filters, levels, categories and time ranges |
| **Time** | Time ranges — rows are shown when inside at least one enabled range (OR) |

Every list row has a checkbox (on/off) and a `✕` button (delete one item).
Disabled entries narrow nothing. The bottom-bar **level buttons** hide/show
levels at a click, with live counters. **Save FHP / Load FHP** export and import
the Filters · Highlights · Pinned state as a JSON file (time ranges are *not*
saved in presets).

### Command line

Press `:` in the table to focus the command line, type a command, press
**Enter**. `↑`/`↓` walks the persistent history. Unknown commands and bad
arguments show an error; a failing command changes nothing.

| Command | Argument | Action |
|---|---|---|
| `:f` | pattern | Add a plain filter (case-insensitive substring) |
| `:fr` | pattern | Add a regex filter |
| `:fs` | query | Add a boolean filter, e.g. `:fs "auth" AND NOT "login"` |
| `:fn` | number | Show one row by line number |
| `:rmf` | — | Remove **all** filters |
| `:h` / `:hr` / `:hs` | pattern | Add a highlight (plain / regex / simple) |
| `:hn` | number | Highlight a whole line |
| `:rmh` | — | Remove all highlights |
| `:p` / `:pr` / `:ps` | pattern | Add a pin (plain / regex / simple) |
| `:pn` | number | Pin a line by number |
| `:rmp` | — | Remove all pins |
| `:t` | range | Add a time range (grammar below) |
| `:rmt` | — | Remove all time ranges |
| `:check-updates` | — | probe for a new version |


### Time ranges (`:t`)

Shorthand expands to the whole unit; you can also write full clocks, with `:`
and `.` mixed freely and spaces ignored:

| You type | It means |
|---|---|
| `:t 10` | the full hour `10:00:00.000–10:59:59.999` |
| `:t 10.10` | the full minute `10:10:00.000–10:10:59.999` |
| `:t 10.10.10` | the full second `10:10:10.000–10:10:10.999` |
| `:t 10.10.10.1` | the instant `10:10:10.100` (fraction pads right: `.1` → 100 ms) |
| `:t 10.10.10 - 10.10.12` | from `10:10:10.000` to `10:10:12.999` inclusive |
| `:t 10.10.10 -` | from `10:10:10.000` to the end of the file |
| `:t - 10.11` | from the start of the file to `10:11:59.999` |

The panel shows every range back in the full canonical form — and you can paste
that text right back into the command line as-is. Hours ≤ 23, minutes/seconds
≤ 59, milliseconds ≤ 999; anything else (or a reversed range) is an error and
nothing is added.

### Keyboard

`Ctrl+F` find bar · `Ctrl+R` reload the file (filters/highlights/levels
survive, pins reset) · `Ctrl+B` toggle the sidebar · `Ctrl+C` copy selected
rows · `↑`/`↓` next/previous match when the find bar is open · `Home`/`End`
go to the start/end · `Esc` close the find bar / clear the command line.

Right-click selected rows for Copy / Copy Message / Pin / Highlight actions.

## Install

Grab the installer for your platform from the
[latest release](https://github.com/vadimvinokurov/log_viewer/releases/latest):

- **macOS** — `logviewer_*_universal.dmg` (Apple Silicon and Intel, one build)
- **Windows** — `logviewer_*_x64-setup.exe` (NSIS installer)

The builds are **unsigned**, so the first install needs one manual step:

- **macOS:** when Gatekeeper refuses to open the app, open **System Settings →
  Privacy & Security**, scroll to the Security section and click **Open
  Anyway**. This is needed once per install.
- **Windows:** SmartScreen shows "Windows protected your PC" — click **More
  info → Run anyway**.

## Updates

The app checks for updates automatically at startup (a silent probe to this
repository's GitHub releases — the only network activity it ever makes). When
a new version is found, a banner offers one-click install; the app downloads,
installs and restarts itself. You can also check manually with the
`check-updates` command in the command line. Updates install silently — the
unsigned-install walkthrough above applies only to the initial download.

## Building from source

```bash
npm --prefix ui ci
npm --prefix ui run build
cargo tauri build          # in src-tauri/ context: `cargo tauri build`
```

Tests: `cargo test --workspace` (Rust core + shell), `npm --prefix ui test`
(unit logic) — see `docs/PIPELINE.md` for the gates.
