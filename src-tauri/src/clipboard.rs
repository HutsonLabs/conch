//! Clipboard write for the native window, outside any user gesture.
//!
//! WebKit only lets a page write the clipboard inside a click or a key, and a
//! program's OSC 52 copy (vim's `"+y`, a tmux copy-mode yank, Claude Code)
//! arrives as terminal output, in no gesture at all — so the webview's own
//! API refuses it. This hands the text to the platform's clipboard tool
//! instead. A browser on `th web` never reaches here: its clipboard is the
//! browser's machine's, not the daemon's (clipboard.js falls back there).

use std::io::Write;
use std::process::{Command, Stdio};

/// Put `text` on the clipboard. Errors when no clipboard tool ran, so the
/// caller can fall back to the webview's own path.
#[tauri::command]
pub async fn clipboard_write(text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || write(&text))
        .await
        .map_err(|e| e.to_string())?
}

/// Candidates in order: macOS's pbcopy; on Linux Wayland's wl-copy, then
/// X11's xclip and xsel.
fn tools() -> &'static [(&'static str, &'static [&'static str])] {
    if cfg!(target_os = "macos") {
        &[("pbcopy", &[])]
    } else {
        &[
            ("wl-copy", &[]),
            ("xclip", &["-selection", "clipboard"]),
            ("xsel", &["--clipboard", "--input"]),
        ]
    }
}

fn write(text: &str) -> Result<(), String> {
    let mut last = String::from("no clipboard tool");
    for (bin, args) in tools() {
        let child = Command::new(bin)
            .args(*args)
            // pbcopy decodes stdin by the locale, and an app launched from
            // Finder has none — non-ASCII would arrive as mojibake.
            .env("LC_CTYPE", "UTF-8")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        let mut child = match child {
            Ok(c) => c,
            Err(e) => {
                last = format!("{bin}: {e}");
                continue;
            }
        };
        if let Some(mut stdin) = child.stdin.take() {
            if let Err(e) = stdin.write_all(text.as_bytes()) {
                last = format!("{bin}: {e}");
                let _ = child.kill();
                continue;
            }
        }
        // wl-copy and xclip fork a server and return; pbcopy exits when done.
        match child.wait() {
            Ok(s) if s.success() => return Ok(()),
            Ok(s) => last = format!("{bin}: {s}"),
            Err(e) => last = format!("{bin}: {e}"),
        }
    }
    Err(last)
}
