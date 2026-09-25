// Editor code navigation. Two commands:
//  - nav_probe: `which`-style binary checks for the language-server hint bar
//    (ui/src/lsp.js owns the server table and install policy).
//  - find_definition: heuristic workspace search behind the editor's
//    cmd+click "go to definition". Text-based, not semantic — it looks for
//    definition-shaped lines (`fn foo`, `class Foo`, `const foo = …`) with the
//    same bounded-walk style as fs_search. Zero new crates on purpose.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

/// Resolve each probe to "is it runnable on this machine". Plain names are
/// searched on PATH plus the dirs a GUI app's launchd PATH misses (brew and
/// bun live outside /usr/bin); "xcrun:<tool>" asks the Xcode toolchain, which
/// is where clangd/sourcekit-lsp come from on macOS. One bool per probe.
#[tauri::command(async)]
pub fn nav_probe(names: Vec<String>) -> Vec<bool> {
    names.iter().map(|n| probe_one(n)).collect()
}

pub(crate) fn probe_one(name: &str) -> bool {
    if let Some(tool) = name.strip_prefix("xcrun:") {
        return std::process::Command::new("/usr/bin/xcrun")
            .args(["--find", tool])
            .output()
            .is_ok_and(|o| o.status.success());
    }
    resolve_bin(name).is_some()
}

/// The dirs we search binaries in: PATH plus the places a GUI app's launchd
/// PATH misses. Also used to widen PATH for spawned language servers (lsp.rs),
/// whose own helpers (java, node-less bun) live in the same places.
pub fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    dirs.push("/opt/homebrew/bin".into());
    dirs.push("/usr/local/bin".into());
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(Path::new(&home).join(".bun/bin"));
    }
    dirs
}

/// Absolute path of `name` if it exists in any search dir.
pub fn resolve_bin(name: &str) -> Option<PathBuf> {
    search_dirs()
        .into_iter()
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}

fn is_ident(b: u8) -> bool {
    b == b'_' || b == b'$' || b.is_ascii_alphanumeric()
}

// A hit needs a definition keyword in front of the symbol. Strong keywords
// introduce named items; declaration keywords (`let x =`) score lower since
// they also match every local; modifiers are skipped over so `export async
// function foo` still sees `function`.
const DEF_KW: [&str; 22] = [
    "fn", "func", "function", "def", "defp", "class", "struct", "enum", "trait", "interface",
    "type", "impl", "module", "macro", "protocol", "record", "object", "typedef", "union",
    "package", "namespace", "define",
];
const DECL_KW: [&str; 5] = ["let", "const", "var", "val", "static"];
const MODIFIERS: [&str; 21] = [
    "pub", "public", "private", "protected", "internal", "static", "final", "abstract", "async",
    "export", "default", "unsafe", "mut", "override", "sealed", "partial", "readonly", "declare",
    "inline", "extern", "open",
];

/// Score the text before a symbol occurrence. 0 = not a definition.
fn match_score(before: &str) -> i64 {
    let words: Vec<&str> = before
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|w| !w.is_empty())
        .collect();
    let mut i = words.len();
    while i > 0 && MODIFIERS.contains(&words[i - 1]) {
        i -= 1;
    }
    if i > 0 {
        if DEF_KW.contains(&words[i - 1]) {
            return 100;
        }
        if DECL_KW.contains(&words[i - 1]) {
            return 70;
        }
    }
    // Keyword earlier in the line still counts, weaker: catches Go methods
    // (`func (s *Server) Foo(`) and typed decls (`class Foo extends Bar`
    // matched on Bar is *not* wanted, hence the low score, not zero — ranking
    // sorts the direct forms above these).
    if words.iter().any(|w| DEF_KW.contains(w)) {
        return 50;
    }
    0
}

fn scan_file(path: &Path, symbol: &str, src_ext: &str, hits: &mut Vec<(i64, usize, Value)>) {
    let Ok(meta) = path.metadata() else { return };
    if meta.len() > 512 * 1024 {
        return; // vendored bundles / generated blobs — not worth scanning
    }
    let Ok(bytes) = std::fs::read(path) else { return };
    let Ok(text) = String::from_utf8(bytes) else { return };
    let fext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let ext_bonus = if fext == src_ext { 20 } else { 0 };

    // Offsets are UTF-16 code units, matching CodeMirror document positions.
    let mut off16: usize = 0;
    let mut per_file = 0;
    for (ln, line) in text.split('\n').enumerate() {
        if per_file < 5 && line.len() <= 2000 {
            for (idx, _) in line.match_indices(symbol) {
                let bytes = line.as_bytes();
                let bounded = (idx == 0 || !is_ident(bytes[idx - 1]))
                    && (idx + symbol.len() >= bytes.len() || !is_ident(bytes[idx + symbol.len()]));
                if !bounded {
                    continue;
                }
                let score = match_score(&line[..idx]);
                if score == 0 {
                    continue;
                }
                let col16 = line[..idx].encode_utf16().count();
                let path_str = path.to_string_lossy().into_owned();
                hits.push((
                    score + ext_bonus,
                    path_str.len(),
                    json!({
                        "path": path_str,
                        "line": ln + 1,
                        "offset": off16 + col16,
                        "preview": line.trim().chars().take(90).collect::<String>(),
                    }),
                ));
                per_file += 1;
                break; // one hit per line is plenty
            }
        }
        off16 += line.encode_utf16().count() + 1; // +1 for the \n
    }
}

/// Best-effort "where is `symbol` defined" under `root`. `ext` is the source
/// file's extension — same-language files rank higher. Returns up to 20 hits,
/// best first, each { path, line, offset, preview } (offset in UTF-16 units).
#[tauri::command(async)]
pub fn find_definition(root: String, symbol: String, ext: String) -> Result<Vec<Value>, String> {
    if symbol.is_empty() || symbol.len() > 128 || !symbol.bytes().all(is_ident) {
        return Err("not a searchable symbol".into());
    }
    let mut stack = vec![PathBuf::from(&root)];
    let mut visited = 0usize;
    let mut hits: Vec<(i64, usize, Value)> = Vec::new();
    while let Some(dir) = stack.pop() {
        if visited > 20000 || hits.len() >= 200 {
            break;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for entry in rd.flatten() {
            visited += 1;
            let name = entry.file_name().to_string_lossy().into_owned();
            // Shared walk-exclusion set (hut_core::fs::walk_excluded): same skips as fs_search.
            if name.starts_with('.') || hut_core::fs::walk_excluded(&name) {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else {
                scan_file(&path, &symbol, &ext, &mut hits);
            }
        }
    }
    hits.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    hits.truncate(20);
    Ok(hits.into_iter().map(|(_, _, v)| v).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scores_definition_shapes() {
        assert_eq!(match_score("export async function "), 100);
        assert_eq!(match_score("pub fn "), 100);
        assert_eq!(match_score("public class "), 100);
        assert_eq!(match_score("const "), 70);
        assert_eq!(match_score("func (s *Server) "), 50);
        assert_eq!(match_score("return "), 0);
        assert_eq!(match_score("foo.bar("), 0);
    }

    #[test]
    fn finds_known_symbols_in_this_repo() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
        let hits = find_definition(root.into(), "openInEditor".into(), "js".into()).unwrap();
        assert!(hits.iter().any(|h| h["path"].as_str().unwrap().ends_with("ui/src/editor.js")
            && h["preview"].as_str().unwrap().contains("export async function openInEditor")));
        let hits = find_definition(root.into(), "nav_probe".into(), "rs".into()).unwrap();
        assert!(hits.iter().any(|h| h["path"].as_str().unwrap().ends_with("nav.rs")));
    }
}
