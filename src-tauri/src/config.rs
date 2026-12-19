// ~/.config/conch/config.toml — the user-editable side of the settings
// (ui/src/settings.js), so a setup can be versioned and copied between
// machines.
//
// The format is deliberately flat: `key = value` lines, `#` comments, blank
// lines. A value is a TOML-ish scalar — a "basic" or 'literal' string, an
// integer or float, true / false — or an inline array / table written as JSON
// (themeSource, the phone's key rows). Anything else on the right of the `=`
// is taken as a bare string, which is what lets `keybind = cmd+k=clear` read
// the way Ghostty's config does. A key may repeat (`keybind` always does), so
// a parse is an ordered list of entries, not a map.
//
// We know nothing about which keys exist: settings.js does, and it is the one
// that warns about an unknown key. What this file owns is the syntax — the
// parse with line-numbered errors, the formatting of a value, and the edit
// that rewrites one key's line in place so a hand-written file keeps its
// comments and its order when the settings modal writes back to it.
//
// The file is watched the way workspace.rs watches term.hut.workspace: a save
// in a text editor emits `config://changed` with the fresh parse, and every
// window (and every `th web` page, through web::emit_all) re-applies it. In
// `th web` the file is the server user's; the phone and the iPad have none
// (the UI never asks there).

use hut_core::sync::LockExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager};

/// One `key = value` line.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Entry {
    pub key: String,
    pub value: Value,
    /// 1-based, for the warnings the UI shows.
    pub line: usize,
}

/// A line that couldn't be read. The rest of the file still applies.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LineError {
    pub line: usize,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Parsed {
    pub entries: Vec<Entry>,
    pub errors: Vec<LineError>,
}

const HEADER: &str = "\
# Conch settings. Saved changes apply at once in every window.
#
#   key = value      a setting from Settings (the modal writes back to the
#                    keys that are in this file); \"strings\", numbers, true/false
#   keybind = cmd+shift+p=command-palette
#                    bind a chord to an action (Settings > Key Bindings lists them)
#   keybind = cmd+k=unbind
#                    take a default chord away
#
# Keys this file sets win over the ones set in the app.
";

// --- syntax -----------------------------------------------------------------

fn is_key_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')
}

/// Parse a whole file. Never fails: a bad line becomes an error with its
/// line number and is skipped.
pub fn parse(text: &str) -> Parsed {
    let mut out = Parsed::default();
    for (i, raw) in text.lines().enumerate() {
        let line = i + 1;
        let s = raw.trim();
        if s.is_empty() || s.starts_with('#') {
            continue;
        }
        let Some((k, v)) = s.split_once('=') else {
            out.errors.push(LineError { line, message: format!("expected `key = value`, found `{s}`") });
            continue;
        };
        let key = unquote_key(k.trim());
        let Some(key) = key.filter(|k| !k.is_empty()) else {
            out.errors.push(LineError { line, message: format!("bad key `{}`", k.trim()) });
            continue;
        };
        match parse_value(v.trim()) {
            Ok(value) => out.entries.push(Entry { key, value, line }),
            Err(message) => out.errors.push(LineError { line, message: format!("{key}: {message}") }),
        }
    }
    out
}

/// A bare key (letters, digits, `_ - .`) or a "quoted" one.
fn unquote_key(k: &str) -> Option<String> {
    if let Some(inner) = k.strip_prefix('"').and_then(|r| r.strip_suffix('"')) {
        return Some(inner.to_string());
    }
    k.chars().all(is_key_char).then(|| k.to_string())
}

/// What follows a value: nothing, or a comment.
fn trailing_ok(rest: &str) -> Result<(), String> {
    let rest = rest.trim();
    if rest.is_empty() || rest.starts_with('#') {
        Ok(())
    } else {
        Err(format!("unexpected `{rest}` after the value"))
    }
}

fn parse_value(v: &str) -> Result<Value, String> {
    if v.is_empty() {
        return Err("missing value".into());
    }
    if v.starts_with('"') {
        let (s, rest) = basic_string(v)?;
        trailing_ok(rest)?;
        return Ok(Value::String(s));
    }
    if let Some(body) = v.strip_prefix('\'') {
        let end = body.find('\'').ok_or("unterminated string")?;
        trailing_ok(&body[end + 1..])?;
        return Ok(Value::String(body[..end].to_string()));
    }
    if v.starts_with('[') || v.starts_with('{') {
        // JSON is a strict subset of what a TOML inline array of scalars
        // reads as, and the only shape the app's array / object settings
        // need. A trailing comment rides after it.
        let mut de = serde_json::Deserializer::from_str(v).into_iter::<Value>();
        let value = match de.next() {
            Some(Ok(value)) => value,
            Some(Err(e)) => return Err(format!("bad inline value: {e}")),
            None => return Err("missing value".into()),
        };
        trailing_ok(&v[de.byte_offset()..])?;
        return Ok(value);
    }
    // Bare: a comment starts at a `#` with whitespace before it, so a chord
    // like `cmd+shift+3` or a `#` inside a bare word stays whole.
    let bare = match v.find(" #").or_else(|| v.find("\t#")) {
        Some(at) => v[..at].trim_end(),
        None => v,
    };
    Ok(match bare {
        "true" => Value::Bool(true),
        "false" => Value::Bool(false),
        _ => number(bare).unwrap_or_else(|| Value::String(bare.to_string())),
    })
}

fn number(s: &str) -> Option<Value> {
    let t = s.replace('_', "");
    if let Ok(i) = t.parse::<i64>() {
        return Some(json!(i));
    }
    // Only what is plainly a number: "inf", "nan" and "1e" stay strings.
    if t.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | '-' | '+' | 'e' | 'E'))
        && t.chars().any(|c| c.is_ascii_digit())
    {
        if let Ok(f) = t.parse::<f64>() {
            return serde_json::Number::from_f64(f).map(Value::Number);
        }
    }
    None
}

/// A "basic" string from its opening quote: the decoded text and what
/// follows the closing quote.
fn basic_string(v: &str) -> Result<(String, &str), String> {
    let mut out = String::new();
    let mut chars = v.char_indices().skip(1);
    while let Some((i, c)) = chars.next() {
        match c {
            '"' => return Ok((out, &v[i + 1..])),
            '\\' => {
                let (_, e) = chars.next().ok_or("unterminated string")?;
                match e {
                    'n' => out.push('\n'),
                    't' => out.push('\t'),
                    'r' => out.push('\r'),
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    'u' => {
                        let hex: String = (0..4).filter_map(|_| chars.next().map(|(_, c)| c)).collect();
                        let ch = u32::from_str_radix(&hex, 16)
                            .ok()
                            .and_then(char::from_u32)
                            .ok_or_else(|| format!("bad escape \\u{hex}"))?;
                        out.push(ch);
                    }
                    other => return Err(format!("bad escape \\{other}")),
                }
            }
            c => out.push(c),
        }
    }
    Err("unterminated string".into())
}

/// A value as it is written back. `keybind` stays bare, the way it is
/// documented; strings are quoted; arrays and tables are inline JSON.
pub fn format_value(key: &str, value: &Value) -> String {
    match value {
        Value::String(s) if key == "keybind" => s.clone(),
        Value::String(s) => {
            let mut out = String::from('"');
            for c in s.chars() {
                match c {
                    '"' => out.push_str("\\\""),
                    '\\' => out.push_str("\\\\"),
                    '\n' => out.push_str("\\n"),
                    '\t' => out.push_str("\\t"),
                    '\r' => out.push_str("\\r"),
                    c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
                    c => out.push(c),
                }
            }
            out.push('"');
            out
        }
        other => other.to_string(),
    }
}

fn format_key(key: &str) -> String {
    if !key.is_empty() && key.chars().all(is_key_char) {
        key.to_string()
    } else {
        format!("\"{}\"", key.replace('"', ""))
    }
}

fn format_line(key: &str, value: &Value) -> String {
    format!("{} = {}", format_key(key), format_value(key, value))
}

/// Rewrite `text` with `sets` and, when given, a new set of `keybind` lines.
///
/// A key in `sets` keeps its place: its first line takes the new value and
/// any repeats go (a null value removes them all — the key no longer pinned).
/// A key the file doesn't have is appended. `keybinds` replaces every
/// `keybind` line: the new ones go where the first old one was, or at the end.
/// Comments, blank lines, bad lines and every other key are left as they were.
pub fn apply_edits(text: &str, sets: &Map<String, Value>, keybinds: Option<&[String]>) -> String {
    let parsed = parse(text);
    let by_line: std::collections::HashMap<usize, &Entry> = parsed.entries.iter().map(|e| (e.line, e)).collect();
    let mut done: std::collections::HashSet<&str> = std::collections::HashSet::new();
    let mut binds_placed = false;
    let mut out: Vec<String> = Vec::new();
    let place_binds = |out: &mut Vec<String>, binds: &[String]| {
        for b in binds {
            out.push(format_line("keybind", &Value::String(b.clone())));
        }
    };
    for (i, raw) in text.lines().enumerate() {
        let Some(entry) = by_line.get(&(i + 1)) else {
            out.push(raw.to_string());
            continue;
        };
        if entry.key == "keybind" {
            if let Some(binds) = keybinds {
                if !binds_placed {
                    place_binds(&mut out, binds);
                    binds_placed = true;
                }
                continue;
            }
        }
        match sets.get(&entry.key) {
            None => out.push(raw.to_string()),
            Some(_) if done.contains(entry.key.as_str()) => {} // a repeat: the first line has it
            Some(v) => {
                done.insert(&entry.key);
                if !v.is_null() {
                    out.push(format_line(&entry.key, v));
                }
            }
        }
    }
    for (k, v) in sets {
        if !done.contains(k.as_str()) && !v.is_null() && k != "keybind" {
            out.push(format_line(k, v));
        }
    }
    if let (Some(binds), false) = (keybinds, binds_placed) {
        place_binds(&mut out, binds);
    }
    let mut s = out.join("\n");
    if !s.is_empty() {
        s.push('\n');
    }
    s
}

// --- the file ---------------------------------------------------------------

/// The config file's directory under the config base.
const DIR: &str = "conch";

/// What it was through 26.12.15: moved to [`DIR`] at launch
/// ([`move_legacy_dir`]), which leaves it a link there.
const LEGACY_DIR: &str = "term.hut";

/// `$XDG_CONFIG_HOME/conch/config.toml`, else `~/.config/conch/config.toml`
/// — on the Mac too, where dotfile repos expect it.
pub fn config_path() -> Option<PathBuf> {
    path_from(std::env::var_os("XDG_CONFIG_HOME"), std::env::var_os("HOME"))
}

fn path_from(xdg: Option<std::ffi::OsString>, home: Option<std::ffi::OsString>) -> Option<PathBuf> {
    Some(base_from(xdg, home)?.join(DIR).join("config.toml"))
}

/// `$XDG_CONFIG_HOME` when set, else `~/.config`.
fn base_from(xdg: Option<std::ffi::OsString>, home: Option<std::ffi::OsString>) -> Option<PathBuf> {
    xdg.filter(|v| !v.is_empty()).map(PathBuf::from).or_else(|| home.map(|h| PathBuf::from(h).join(".config")))
}

/// Move `~/.config/term.hut` (releases through 26.12.15) to `~/.config/conch`,
/// once, at launch: only when the new dir doesn't exist yet, so a config
/// already there is never replaced. The old path is left a link to the new
/// one for a release (D12), for a dotfile repo or an editor still pointing
/// at it and for an older build run side by side. Best effort.
pub fn move_legacy_dir() {
    if let Some(base) = base_from(std::env::var_os("XDG_CONFIG_HOME"), std::env::var_os("HOME")) {
        move_legacy_dir_in(&base);
    }
}

/// What [`move_legacy_dir`] did.
#[derive(Debug, PartialEq, Eq)]
enum DirMove {
    /// No old dir (or it is already a link).
    Nothing,
    /// The new dir was there first; both stay as they are.
    NewExists,
    /// Moved, and the old path links to the new one.
    Moved,
}

fn move_legacy_dir_in(base: &Path) -> DirMove {
    let (old, new) = (base.join(LEGACY_DIR), base.join(DIR));
    let is_dir = std::fs::symlink_metadata(&old).is_ok_and(|m| m.is_dir());
    if !is_dir {
        return DirMove::Nothing;
    }
    if std::fs::symlink_metadata(&new).is_ok() {
        return DirMove::NewExists;
    }
    if let Err(e) = std::fs::rename(&old, &new) {
        tracing::warn!(old = %old.display(), new = %new.display(), "config: could not move the config dir: {e}");
        return DirMove::Nothing;
    }
    #[cfg(unix)]
    if let Err(e) = std::os::unix::fs::symlink(DIR, &old) {
        tracing::warn!(old = %old.display(), "config: could not link the old config dir: {e}");
    }
    DirMove::Moved
}

/// What the UI receives: where the file is, whether it exists, and its parse.
fn report(path: &Path) -> Value {
    match std::fs::read_to_string(path) {
        Ok(text) => {
            let p = parse(&text);
            json!({ "path": path, "exists": true, "entries": p.entries, "errors": p.errors })
        }
        Err(_) => json!({ "path": path, "exists": false, "entries": [], "errors": [] }),
    }
}

/// Write via tmp + rename, so the watcher (and the user's editor) never sees
/// half a file.
fn persist(path: &Path, text: &str) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("toml.tmp");
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

#[derive(Default)]
pub struct ConfigState {
    /// Keeps the watcher alive (dropping it stops watching).
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
    /// The text last announced, so our own write and the editor's duplicate
    /// events don't re-announce the same file.
    last: Mutex<Option<String>>,
}

// --- commands ---------------------------------------------------------------

/// The file's parse: `{path, exists, entries:[{key,value,line}], errors:[{line,message}]}`.
#[tauri::command(async)]
pub fn config_read() -> Result<Value, String> {
    let path = config_path().ok_or("no home directory")?;
    Ok(report(&path))
}

/// Write settings and/or the keybind lines back (apply_edits), creating the
/// file with its header when there is none. Answers the new parse.
#[tauri::command(async)]
pub fn config_write(sets: Option<Map<String, Value>>, keybinds: Option<Vec<String>>) -> Result<Value, String> {
    let path = config_path().ok_or("no home directory")?;
    let text = std::fs::read_to_string(&path).unwrap_or_else(|_| HEADER.to_string());
    let next = apply_edits(&text, &sets.unwrap_or_default(), keybinds.as_deref());
    if next != text || !path.exists() {
        persist(&path, &next)?;
    }
    Ok(report(&path))
}

/// The file's path, created with its explanatory header if missing — what
/// the palette's Open config file hands the editor.
#[tauri::command(async)]
pub fn config_ensure() -> Result<String, String> {
    let path = config_path().ok_or("no home directory")?;
    if !path.exists() {
        persist(&path, HEADER)?;
    }
    Ok(path.to_string_lossy().into_owned())
}

// --- watcher ----------------------------------------------------------------

/// Watch the config file's directory and announce each saved change as
/// `config://changed` with the fresh parse (the same shape config_read
/// answers). Like workspace.rs, the directory is watched rather than the
/// file, so an editor that saves by rename — and a file created after
/// launch — is still seen.
pub fn watch(app: &AppHandle) {
    use notify::Watcher;
    let Some(path) = config_path() else { return };
    let Some(dir) = path.parent().map(Path::to_path_buf) else { return };
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let state = app.state::<ConfigState>();
    *state.last.lock_unpoisoned() = std::fs::read_to_string(&path).ok();
    let handle = app.clone();
    let file = path.clone();
    let watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        if !ev.paths.iter().any(|p| p == &file) {
            return;
        }
        let text = std::fs::read_to_string(&file).ok();
        let state = handle.state::<ConfigState>();
        {
            let mut last = state.last.lock_unpoisoned();
            if *last == text {
                return;
            }
            last.clone_from(&text);
        }
        crate::web::emit_all(&handle, "config://changed", report(&file));
    });
    match watcher {
        Ok(mut w) => {
            if w.watch(&dir, notify::RecursiveMode::NonRecursive).is_ok() {
                *state.watcher.lock_unpoisoned() = Some(w);
            }
        }
        Err(e) => eprintln!("config: watcher failed: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A whole file from scratch: one line per entry, in order.
    fn serialize(entries: &[(String, Value)]) -> String {
        entries.iter().map(|(k, v)| format_line(k, v) + "\n").collect()
    }

    fn entries(p: &Parsed) -> Vec<(&str, Value)> {
        p.entries.iter().map(|e| (e.key.as_str(), e.value.clone())).collect()
    }

    #[test]
    fn scalars_comments_and_blank_lines() {
        let p = parse(
            "# a comment\n\
             \n\
             theme = \"gogh:dracula\"   # trailing\n\
             termFontSize = 14\n\
             uiScale = 1_10\n\
             transparency = 42.5\n\
             termCursorBlink = false\n\
             fontMono = 'Iosevka Term'\n\
             \"mobile.keyRow.terminal\" = [\"esc\", \"tab\"]\n\
             mobile.keyRow.editor = [\"ctrl\"] # dotted keys are flat\n",
        );
        assert_eq!(p.errors, vec![]);
        assert_eq!(
            entries(&p),
            vec![
                ("theme", json!("gogh:dracula")),
                ("termFontSize", json!(14)),
                ("uiScale", json!(110)),
                ("transparency", json!(42.5)),
                ("termCursorBlink", json!(false)),
                ("fontMono", json!("Iosevka Term")),
                ("mobile.keyRow.terminal", json!(["esc", "tab"])),
                ("mobile.keyRow.editor", json!(["ctrl"])),
            ]
        );
        assert_eq!(p.entries[0].line, 3, "line numbers count comments and blanks");
    }

    #[test]
    fn keybind_lines_are_bare_repeatable_and_keep_their_equals() {
        let p = parse("keybind = cmd+shift+p=command-palette\nkeybind = cmd+==zoom-in\nkeybind = cmd+k=unbind # gone\n");
        assert_eq!(p.errors, vec![]);
        assert_eq!(
            entries(&p),
            vec![
                ("keybind", json!("cmd+shift+p=command-palette")),
                ("keybind", json!("cmd+==zoom-in")),
                ("keybind", json!("cmd+k=unbind")),
            ]
        );
    }

    #[test]
    fn errors_carry_their_line_and_the_rest_still_applies() {
        let p = parse("theme = \"open\nno equals here\n = 3\nbad key! = 1\nfontUi = \"ok\"\nx = [1, 2\ny = \"a\" junk\nz =\n");
        let lines: Vec<usize> = p.errors.iter().map(|e| e.line).collect();
        assert_eq!(lines, vec![1, 2, 3, 4, 6, 7, 8]);
        assert!(p.errors[0].message.contains("unterminated"), "{:?}", p.errors[0]);
        assert!(p.errors[1].message.contains("key = value"), "{:?}", p.errors[1]);
        assert!(p.errors[5].message.contains("junk"), "{:?}", p.errors[5]);
        assert_eq!(entries(&p), vec![("fontUi", json!("ok"))]);
        assert_eq!(p.entries[0].line, 5);
    }

    #[test]
    fn string_escapes_decode() {
        let p = parse(r#"a = "q\"b\\s\tté""#);
        assert_eq!(entries(&p), vec![("a", json!("q\"b\\s\tt\u{e9}"))]);
        assert_eq!(parse(r#"a = "\x""#).errors[0].line, 1);
    }

    #[test]
    fn serialize_then_parse_round_trips() {
        let src: Vec<(String, Value)> = vec![
            ("theme".into(), json!("gogh:tokyo \"night\"\\")),
            ("termFontSize".into(), json!(13)),
            ("transparency".into(), json!(12.5)),
            ("termCopyOnSelect".into(), json!(true)),
            ("fontMono".into(), json!("")),
            ("themeSource".into(), json!({ "name": "X", "colors": ["#000", "#fff"] })),
            ("mobile.keyRow.terminal".into(), json!(["esc", "combo:ctrl+alt+x"])),
            ("odd key".into(), json!("tab\there\nnewline")),
            ("keybind".into(), json!("cmd+shift+/=cheat-sheet")),
            ("keybind".into(), json!("ctrl+alt+=")), // parsed back as the same bare text
        ];
        let text = serialize(&src);
        let back = parse(&text);
        assert_eq!(back.errors, vec![], "{text}");
        let got: Vec<(String, Value)> = back.entries.into_iter().map(|e| (e.key, e.value)).collect();
        assert_eq!(got, src, "{text}");
        assert!(text.contains("keybind = cmd+shift+/=cheat-sheet\n"), "keybind lines stay bare: {text}");
    }

    #[test]
    fn an_edit_keeps_comments_order_and_other_keys() {
        let text = "# mine\ntheme = \"default\" # the one I like\n\n# fonts\ntermFontSize = 12\ntermFontSize = 99\nbroken line\nkeybind = cmd+k=unbind\nuiScale = 100\nkeybind = cmd+j=clear\n";
        let mut sets = Map::new();
        sets.insert("termFontSize".into(), json!(15));
        sets.insert("uiScale".into(), Value::Null);
        sets.insert("editorWrap".into(), json!(false));
        let binds = vec!["cmd+l=clear".to_string()];
        let out = apply_edits(text, &sets, Some(&binds));
        assert_eq!(
            out,
            "# mine\ntheme = \"default\" # the one I like\n\n# fonts\ntermFontSize = 15\nbroken line\nkeybind = cmd+l=clear\neditorWrap = false\n"
        );
        // Without keybinds, those lines are left alone.
        let out = apply_edits(text, &Map::new(), None);
        assert_eq!(out, text);
        // Into an empty file: appended (a null has nothing to remove), settings first.
        assert_eq!(
            apply_edits("", &sets, Some(&binds)),
            "editorWrap = false\ntermFontSize = 15\nkeybind = cmd+l=clear\n"
        );
    }

    #[test]
    fn the_path_follows_xdg_then_home() {
        let os = |s: &str| Some(std::ffi::OsString::from(s));
        let want = |s: &str| Some(PathBuf::from(s));
        assert_eq!(path_from(os("/x/cfg"), os("/home/u")), want("/x/cfg/conch/config.toml"));
        assert_eq!(path_from(os(""), os("/home/u")), want("/home/u/.config/conch/config.toml"));
        assert_eq!(path_from(None, os("/home/u")), want("/home/u/.config/conch/config.toml"));
        assert_eq!(path_from(None, None), None);
    }

    #[test]
    fn the_old_config_dir_moves_once_and_links_to_the_new() {
        let base = tempfile::tempdir().unwrap();
        let b = base.path();
        std::fs::create_dir_all(b.join("term.hut")).unwrap();
        std::fs::write(b.join("term.hut/config.toml"), "theme = \"x\"\n").unwrap();
        assert_eq!(move_legacy_dir_in(b), DirMove::Moved);
        assert_eq!(std::fs::read_to_string(b.join("conch/config.toml")).unwrap(), "theme = \"x\"\n");
        assert!(std::fs::symlink_metadata(b.join("conch")).unwrap().is_dir(), "the new one is the real dir");
        assert_eq!(std::fs::read_link(b.join("term.hut")).unwrap(), PathBuf::from("conch"));
        // The old path still reads (and writes) the same file.
        assert_eq!(std::fs::read_to_string(b.join("term.hut/config.toml")).unwrap(), "theme = \"x\"\n");
        // Again: the link is left alone.
        assert_eq!(move_legacy_dir_in(b), DirMove::Nothing);
        assert_eq!(std::fs::read_to_string(b.join("conch/config.toml")).unwrap(), "theme = \"x\"\n");
    }

    #[test]
    fn a_config_dir_already_at_the_new_path_is_never_replaced() {
        let base = tempfile::tempdir().unwrap();
        let b = base.path();
        for (dir, theme) in [("term.hut", "old"), ("conch", "new")] {
            std::fs::create_dir_all(b.join(dir)).unwrap();
            std::fs::write(b.join(dir).join("config.toml"), theme).unwrap();
        }
        assert_eq!(move_legacy_dir_in(b), DirMove::NewExists);
        assert_eq!(std::fs::read_to_string(b.join("conch/config.toml")).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(b.join("term.hut/config.toml")).unwrap(), "old");
    }

    #[test]
    fn no_old_config_dir_is_nothing_to_move() {
        let base = tempfile::tempdir().unwrap();
        assert_eq!(move_legacy_dir_in(base.path()), DirMove::Nothing);
        assert!(!base.path().join("conch").exists() && !base.path().join("term.hut").exists());
    }

    #[test]
    fn the_header_parses_to_nothing() {
        assert_eq!(parse(HEADER), Parsed::default());
    }
}
