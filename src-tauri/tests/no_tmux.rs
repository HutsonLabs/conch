//! tmux is gone (#52): shell holders are the only backend for persistent
//! shells, here and on SSH hosts, on the desktop and on a phone. Nothing
//! offers to install tmux, nothing generates its config, no pane's output
//! goes through a tmux stream layer or an OSC tap, there is no
//! `terminal.backend` setting, and no code path creates a tmux pane.
//!
//! What is left is the legacy path for shells that were already running in
//! term.hut's tmux server (`tmux -L hut`) when the app was upgraded: they
//! are listed (the Shell sessions panel's "legacy (tmux)", `th sessions`),
//! attached as plain PTY output, and stopped, until none remain. It lives in
//! exactly one module per side, and the scans below keep it there:
//!
//! - `src/legacy_tmux.rs`, the Rust half (and its tests);
//! - `ui/src/legacyTmux.js`, the page's half (the listing's legacy rows and
//!   their label).
//!
//! Everywhere else — the app's `src/`, every crate's `src/`, and `ui/src/` —
//! the word `tmux` may appear only in comments (as history). The scans are
//! precise rather than greps, like tests/no_peer.rs's: comments and
//! `#[cfg(test)]` modules are cut out first, and identifiers and string
//! literals are split into words (`TMUX_PANE` → `tmux`, `pane`;
//! `tmuxPanes` → `tmux`, `panes`).

use std::path::{Path, PathBuf};

/// The src-tauri directory.
fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// One source file, split three ways at the same byte offsets: `code` with
/// every comment blanked, `blank` with string and char literal contents
/// blanked as well (for brace matching), and `comments` holding only the
/// comments. `#[cfg(test)]` modules are blanked in all three.
struct Source {
    /// Relative to src-tauri/.
    file: String,
    code: String,
    blank: String,
    comments: String,
}

/// Blank `s` to spaces, byte for byte (so the three views of a file keep
/// the same offsets), keeping newlines so line numbers survive.
fn spaces(s: &str) -> String {
    s.chars().map(|c| if c == '\n' { "\n".to_string() } else { " ".repeat(c.len_utf8()) }).collect()
}

/// Split Rust source into code, blanked code and comments (see [`Source`]).
/// A small lexer: line and (nested) block comments, string literals with
/// escapes, raw strings (`r"…"`, `r#"…"#`, and their byte forms), char
/// literals, and lifetimes, which are not char literals.
fn lex(src: &str) -> (String, String, String) {
    let b = src.as_bytes();
    let (mut code, mut blank, mut comments) = (String::new(), String::new(), String::new());
    let mut i = 0;
    let push = |out: &mut String, s: &str| out.push_str(s);
    while i < b.len() {
        let rest = &src[i..];
        let raw = if ident_before(b, i) { None } else { raw_string_len(rest) };
        if rest.starts_with("//") {
            let end = rest.find('\n').map_or(src.len(), |n| i + n);
            let text = &src[i..end];
            push(&mut code, &spaces(text));
            push(&mut blank, &spaces(text));
            push(&mut comments, text);
            i = end;
        } else if rest.starts_with("/*") {
            let (mut depth, mut j) = (0usize, i);
            while j < b.len() {
                if src[j..].starts_with("/*") {
                    depth += 1;
                    j += 2;
                } else if src[j..].starts_with("*/") {
                    depth -= 1;
                    j += 2;
                    if depth == 0 {
                        break;
                    }
                } else {
                    j += src[j..].chars().next().unwrap().len_utf8();
                }
            }
            let text = &src[i..j];
            push(&mut code, &spaces(text));
            push(&mut blank, &spaces(text));
            push(&mut comments, text);
            i = j;
        } else if let Some(len) = raw {
            let text = &src[i..i + len];
            push(&mut code, text);
            push(&mut blank, &spaces(text));
            push(&mut comments, &spaces(text));
            i += len;
        } else if b[i] == b'"' || (b[i] == b'b' && rest.starts_with("b\"") && !ident_before(b, i)) {
            let start = i;
            let mut j = if b[i] == b'b' { i + 2 } else { i + 1 };
            while j < b.len() && b[j] != b'"' {
                j += if b[j] == b'\\' { 2 } else { 1 };
            }
            let end = (j + 1).min(b.len());
            let text = &src[start..end];
            push(&mut code, text);
            push(&mut blank, &spaces(text));
            push(&mut comments, &spaces(text));
            i = end;
        } else if b[i] == b'\'' {
            // A char literal is 'x' or '\…'; anything else is a lifetime.
            let len = char_literal_len(rest);
            let text = &src[i..i + len];
            push(&mut code, text);
            push(&mut blank, &spaces(text));
            push(&mut comments, &spaces(text));
            i += len;
        } else {
            let c = rest.chars().next().unwrap();
            let text = &src[i..i + c.len_utf8()];
            push(&mut code, text);
            push(&mut blank, text);
            push(&mut comments, &spaces(text));
            i += c.len_utf8();
        }
    }
    (code, blank, comments)
}

fn ident_before(b: &[u8], i: usize) -> bool {
    i > 0 && (b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_')
}

/// The length of a raw string literal at the start of `s`, if one starts
/// there.
fn raw_string_len(s: &str) -> Option<usize> {
    let body = s.strip_prefix("br").or_else(|| s.strip_prefix('r'))?;
    let hashes = body.len() - body.trim_start_matches('#').len();
    let after = &body[hashes..];
    if !after.starts_with('"') {
        return None;
    }
    let close = format!("\"{}", "#".repeat(hashes));
    let end = after[1..].find(&close)? + 1 + close.len();
    Some(s.len() - body.len() + hashes + end)
}

/// The length of the char literal (or the lone `'` of a lifetime) at the
/// start of `s`.
fn char_literal_len(s: &str) -> usize {
    let mut chars = s.char_indices().skip(1);
    match chars.next() {
        Some((_, '\\')) => s.get(3..).and_then(|r| r.find('\'')).map_or(1, |n| n + 4),
        Some((_, c)) => {
            let after = 1 + c.len_utf8();
            if s[after..].starts_with('\'') {
                after + 1
            } else {
                1
            }
        }
        None => 1,
    }
}

/// The byte range of the `{…}` block that opens at or after `from` in
/// `blank`, braces included.
fn block_at(blank: &str, from: usize) -> Option<(usize, usize)> {
    let open = from + blank[from..].find('{')?;
    let mut depth = 0usize;
    for (k, c) in blank[open..].char_indices() {
        match c {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some((open, open + k + 1));
                }
            }
            _ => {}
        }
    }
    None
}

/// Blank `range` of each of the three views.
fn blank_range(src: &mut Source, (from, to): (usize, usize)) {
    for view in [&mut src.code, &mut src.blank, &mut src.comments] {
        let cut = spaces(&view[from..to]);
        view.replace_range(from..to, &cut);
    }
}

/// Read and split `path`, with its `#[cfg(test)]` modules blanked.
fn source(path: &Path) -> Source {
    let text = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
    let (code, blank, comments) = lex(&text);
    let file = path.strip_prefix(root()).unwrap_or(path).to_string_lossy().into_owned();
    let mut src = Source { file, code, blank, comments };
    let mut from = 0;
    while let Some(at) = src.blank[from..].find("#[cfg(test)]").map(|n| from + n) {
        let after = at + "#[cfg(test)]".len();
        let next = src.blank[after..].trim_start();
        // `mod tests`, or `pub(super) mod tests`.
        let next = match next.strip_prefix("pub") {
            Some(rest) => rest.trim_start_matches(|c: char| c != ' ').trim_start(),
            None => next,
        };
        if next.starts_with("mod ") {
            let range = block_at(&src.blank, after).expect("a test module's block");
            blank_range(&mut src, (at, range.1));
            from = range.1;
        } else {
            from = after;
        }
    }
    src
}

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let p = e.path();
        if p.is_dir() {
            rust_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "rs") {
            out.push(p);
        }
    }
}

/// The app's `src/` and every crate's `src/`: the production sources.
fn sources() -> Vec<Source> {
    let mut files = Vec::new();
    rust_files(&root().join("src"), &mut files);
    for krate in std::fs::read_dir(root().join("crates")).unwrap().flatten() {
        // hut-kit is kit, the devkit CLI the app bundles, not app code: its "peers" are other Claude
        // sessions, its listener is kit trace's dev server, and the rule here is about the app.
        if krate.file_name() == "hut-kit" {
            continue;
        }
        rust_files(&krate.path().join("src"), &mut files);
    }
    files.sort();
    files.iter().map(|f| source(f)).collect()
}

// --- the words -----------------------------------------------------------------

/// `ident` split into lowercase words: at `_`, `-`, and CamelCase humps.
fn words(ident: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in ident.split(|c: char| !c.is_ascii_alphanumeric()) {
        let mut word = String::new();
        let chars: Vec<char> = part.chars().collect();
        for (k, &c) in chars.iter().enumerate() {
            let hump = c.is_ascii_uppercase()
                && k > 0
                && (chars[k - 1].is_ascii_lowercase()
                    || chars.get(k + 1).is_some_and(|n| n.is_ascii_lowercase()) && chars[k - 1].is_ascii_uppercase());
            if hump && !word.is_empty() {
                out.push(std::mem::take(&mut word).to_ascii_lowercase());
            }
            word.push(c);
        }
        if !word.is_empty() {
            out.push(word.to_ascii_lowercase());
        }
    }
    out
}

/// Every identifier-like token in `code` (identifiers, and the words of
/// string literals) with its line number.
fn tokens(code: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    for (n, line) in code.lines().enumerate() {
        for tok in line.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
            if !tok.is_empty() {
                out.push((n + 1, tok));
            }
        }
    }
    out
}

/// The legacy modules' own names, which code elsewhere may use to reach
/// them (`crate::legacy_tmux::…`, `import … from "./legacyTmux.js"`).
const LEGACY_NAMES: &[&str] = &["legacy_tmux", "legacyTmux"];

/// Does any word of an identifier-like token say tmux (other than a legacy
/// module's name)?
fn says_tmux(tok: &str) -> bool {
    !LEGACY_NAMES.contains(&tok) && words(tok).iter().any(|w| w == "tmux")
}

// --- the page's sources ---------------------------------------------------------

/// JavaScript with its comments blanked (newlines kept, so line numbers
/// survive). Strings and template literals are kept whole; a `/` that starts
/// a comment is only ever looked for outside them. Regex literals are not
/// told apart from division, which is fine for the words scanned here: a
/// `//` inside one is always written `\/\/`.
fn js_code(src: &str) -> String {
    let b = src.as_bytes();
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    while i < b.len() {
        let rest = &src[i..];
        if rest.starts_with("//") {
            let end = rest.find('\n').map_or(src.len(), |n| i + n);
            out.push_str(&spaces(&src[i..end]));
            i = end;
        } else if rest.starts_with("/*") {
            let end = rest[2..].find("*/").map_or(src.len(), |n| i + 2 + n + 2);
            out.push_str(&spaces(&src[i..end]));
            i = end;
        } else if b[i] == b'"' || b[i] == b'\'' || b[i] == b'`' {
            let q = b[i];
            let mut j = i + 1;
            while j < b.len() && b[j] != q {
                j += if b[j] == b'\\' { 2 } else { 1 };
            }
            let end = (j + 1).min(b.len());
            out.push_str(&src[i..end]);
            i = end;
        } else {
            let c = rest.chars().next().unwrap();
            out.push(c);
            i += c.len_utf8();
        }
    }
    out
}

fn js_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let p = e.path();
        if p.is_dir() {
            js_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "js") {
            out.push(p);
        }
    }
}

/// `ui/src/`'s modules, as (path relative to the repo, code).
fn ui_sources() -> Vec<(String, String)> {
    let repo = root().join("..");
    let mut files = Vec::new();
    js_files(&repo.join("ui/src"), &mut files);
    files.sort();
    assert!(files.len() > 20, "found no ui/src modules");
    files
        .iter()
        .map(|p| {
            let rel = p.strip_prefix(&repo).unwrap().to_string_lossy().into_owned();
            (rel, js_code(&std::fs::read_to_string(p).unwrap()))
        })
        .collect()
}

// --- the legacy modules -----------------------------------------------------------

const LEGACY_RUST: &str = "src/legacy_tmux.rs";
const LEGACY_UI: &str = "ui/src/legacyTmux.js";

/// Every line of `code` with a token one of `hit` flags.
fn hits(file: &str, code: &str, hit: impl Fn(&str) -> bool) -> Vec<String> {
    tokens(code).into_iter().filter(|(_, t)| hit(t)).map(|(n, t)| format!("{file}:{n}: {t}")).collect()
}

/// Names of the removed machinery, matched as whole tokens or substrings of
/// the code (strings included): the generated config, the OSC tap, the
/// stream layer, the install offer, the backend setting, and the commands
/// that served them. None of it may come back, legacy module included.
const REMOVED: &[&str] = &[
    "render_conf",
    "write_conf",
    "conf_path",
    "TmuxStyle",
    "osc_tap",
    "OscTap",
    "osc-tap",
    "tmuxStream",
    "createTmuxStream",
    "tmuxOffer",
    "tmuxStyle",
    "syncTerminalBackend",
    "terminalBackend.js",
    "terminal_backend",
    "terminal.backend",
    "BackendKind",
    "install_hint",
    "TMUX_HINT",
    "tmux_probe",
    "tmux_style",
    "tmux_capture",
    "tmux_list",
    "tmux_kill",
    "tmux_sessions",
    "tmux.conf",
    "tmux_command",
];

// --- the scans ---------------------------------------------------------------------

#[test]
fn the_word_split_catches_tmux_in_any_spelling() {
    for flagged in ["tmux", "TMUX_PANE", "tmuxPanes", "local_tmux", "TmuxSession", "viaTmux", "legacyTmuxNames"] {
        assert!(says_tmux(flagged), "{flagged} not flagged: {:?}", words(flagged));
    }
    for fine in ["mux", "tmuxx", "term_hut", "holder", "pane_list", "legacy_tmux", "legacyTmux"] {
        assert!(!says_tmux(fine), "{fine} flagged: {:?}", words(fine));
    }
    let js = js_code("const a = \"x // y\"; // tmux here\n/* tmux */ const b = `tmux`;");
    assert!(!js.contains("tmux here") && !js.contains("/* tmux */"), "{js}");
    assert!(js.contains("\"x // y\"") && js.contains("`tmux`"), "{js}");
}

#[test]
fn the_removed_files_are_gone() {
    let repo = root().join("..");
    for gone in [
        "src-tauri/crates/hut-core/src/osc_tap.rs",
        "src-tauri/crates/hut-core/examples/fidelity_capture.rs",
        "src-tauri/crates/hut-server/tests/osc_tap.rs",
        "ui/src/tmuxStream.js",
        "ui/src/tmuxOffer.js",
        "ui/src/tmuxOfferUi.js",
        "ui/src/tmuxStyle.js",
        "ui/src/terminalBackend.js",
    ] {
        assert!(!repo.join(gone).exists(), "{gone} is back");
    }
}

#[test]
fn rust_code_says_tmux_only_in_the_legacy_module() {
    let found: Vec<String> = sources()
        .iter()
        .filter(|s| s.file != LEGACY_RUST)
        .flat_map(|s| hits(&s.file, &s.code, says_tmux))
        .collect();
    assert!(found.is_empty(), "tmux outside {LEGACY_RUST}:\n{}", found.join("\n"));
}

#[test]
fn the_page_says_tmux_only_in_its_legacy_module() {
    let found: Vec<String> =
        ui_sources().iter().filter(|(f, _)| f != LEGACY_UI).flat_map(|(f, code)| hits(f, code, says_tmux)).collect();
    assert!(found.is_empty(), "tmux outside {LEGACY_UI}:\n{}", found.join("\n"));
}

#[test]
fn the_removed_machinery_is_named_nowhere() {
    let mut found = Vec::new();
    let rust = sources();
    let ui = ui_sources();
    let all = rust.iter().map(|s| (s.file.as_str(), s.code.as_str())).chain(ui.iter().map(|(f, c)| (f.as_str(), c.as_str())));
    for (file, code) in all {
        for (n, line) in code.lines().enumerate() {
            for name in REMOVED {
                if line.contains(name) {
                    found.push(format!("{file}:{}: {name}", n + 1));
                }
            }
        }
    }
    assert!(found.is_empty(), "removed tmux machinery is back:\n{}", found.join("\n"));
}

/// The legacy path lists, attaches and stops panes that already exist; it
/// never makes one, never reconfigures the server, and never ends it.
#[test]
fn the_legacy_module_never_creates_a_pane() {
    let legacy = source(&root().join(LEGACY_RUST));
    assert!(
        legacy.comments.contains("pre-upgrade"),
        "{LEGACY_RUST}'s header should say it goes once no pre-upgrade panes remain"
    );
    let mut found = Vec::new();
    for (n, line) in legacy.code.lines().enumerate() {
        for verb in ["new-window", "split-window", "respawn-pane", "respawn-window", "pipe-pane", "source-file", "kill-server", "set-hook", "default-shell"] {
            if line.contains(verb) {
                found.push(format!("{LEGACY_RUST}:{}: {verb}", n + 1));
            }
        }
    }
    assert!(found.is_empty(), "the legacy module makes or reconfigures panes:\n{}", found.join("\n"));
    let ui = std::fs::read_to_string(root().join("..").join(LEGACY_UI)).expect("the page's legacy module");
    assert!(ui.contains("legacy (tmux)"), "{LEGACY_UI} labels the legacy rows");
}
