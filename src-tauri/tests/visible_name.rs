//! The product is "Conch" (27.1, design/plans/conch-rename.md §3): no
//! user-facing string under `ui/src` or the Rust sources says "term.hut".
//!
//! What may still say it, because renaming it would break something or isn't
//! a name at all:
//! - paths, keys and file names: `~/.hutsonlabs/term.hut/…`, `.term.hut`,
//!   `term.hut.workspace`, `term.hut.app`, `term.hut_<v>.dmg`, the repo URL
//!   `HutsonLabs/term.hut` — anything glued to a `/ . ~ - _` or a word
//!   character on either side (those move with slices 5–6 and D6);
//! - comments, and Rust test modules (fixtures name real repos and paths);
//! - the [`ALLOWED`] lines: legacy readers that must keep recognising what
//!   older builds wrote, and sample data that names a project.
//!
//! ```sh
//! cargo test --test visible_name
//! ```

use std::fs;
use std::path::{Path, PathBuf};

/// `(file, text on the line)`: the occurrences that stay, each with why.
const ALLOWED: &[(&str, &str)] = &[
    // Theme cards read an author of "term.hut" (themes saved before 27.1) as the app's own.
    ("ui/src/settingsModal.js", r#"["Conch", "term.hut"].includes(src.author)"#),
    // The phone's empty-state example: a server with a *project* named term.hut (the repo).
    ("ui/src/mobileNowModel.js", r#"name: "term.hut", sub: "a project""#),
    ("ui/src/mobileNowModel.js", "has the project term.hut on branch main"),
    // The config file's directory through 26.12.15, moved to ~/.config/conch at launch.
    ("src-tauri/src/config.rs", r#"const LEGACY_DIR: &str = "term.hut";"#),
    // How a Flatpak `th` script written before 27.1 is recognised as ours.
    ("src-tauri/src/cli.rs", r##"LEGACY_SCRIPT_MARK: &str = "# term.hut: th runs the Flatpak""##),
    // Stale Claude Code IDE lock files from builds before 27.1.
    ("src-tauri/src/ide.rs", r#"Some("Conch" | "term.hut")"#),
];

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").canonicalize().unwrap()
}

fn walk(dir: &Path, ext: &str, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let p = e.path();
        let name = e.file_name();
        let name = name.to_string_lossy();
        if p.is_dir() {
            if !matches!(name.as_ref(), "target" | "node_modules" | "tests" | "vendor") {
                walk(&p, ext, out);
            }
        } else if name.ends_with(ext) {
            out.push(p);
        }
    }
}

/// Is the `term.hut` at `at` in `line` part of a path, key or file name?
fn glued(line: &str, at: usize) -> bool {
    let before = line[..at].chars().next_back();
    let after = &line[at + "term.hut".len()..];
    let glue = |c: char| c.is_alphanumeric() || "./~-_".contains(c);
    before.is_some_and(glue)
        || after.starts_with(['/', '_', '-'])
        || [".app", ".workspace", ".git", ".xcarchive"].iter().any(|s| after.starts_with(s))
}

/// Every `file:line: text` with a user-facing "term.hut" not in [`ALLOWED`].
fn offenders() -> Vec<String> {
    let root = repo_root();
    let mut files = Vec::new();
    walk(&root.join("ui/src"), ".js", &mut files);
    walk(&root.join("src-tauri/src"), ".rs", &mut files);
    walk(&root.join("src-tauri/crates"), ".rs", &mut files);
    assert!(files.len() > 100, "found only {} source files under {}", files.len(), root.display());
    let mut out = Vec::new();
    for path in files {
        let rel = path.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
        let text = fs::read_to_string(&path).unwrap();
        for (n, line) in text.lines().enumerate() {
            if rel.ends_with(".rs") && line.starts_with("#[cfg(test)]") {
                break; // the file's test module, to the end
            }
            let t = line.trim_start();
            if t.starts_with("//") || t.starts_with("/*") || t.starts_with('*') {
                continue;
            }
            let hits = line.match_indices("term.hut").filter(|(at, _)| !glued(line, *at));
            if hits.count() == 0 || ALLOWED.iter().any(|(f, s)| rel == *f && line.contains(s)) {
                continue;
            }
            out.push(format!("{rel}:{}: {}", n + 1, t));
        }
    }
    out
}

#[test]
fn no_user_facing_string_says_term_hut() {
    let found = offenders();
    assert!(
        found.is_empty(),
        "user-facing \"term.hut\" (the app is Conch; allow a path or legacy reader in ALLOWED):\n{}",
        found.join("\n")
    );
}

/// Each allowance still matches a line, so the list can't rot.
#[test]
fn every_allowance_is_still_used() {
    let root = repo_root();
    for (file, needle) in ALLOWED {
        let text = fs::read_to_string(root.join(file)).unwrap();
        assert!(text.contains(needle), "{file} no longer has {needle:?}: drop it from ALLOWED");
    }
}

#[test]
fn the_path_rule_tells_names_from_paths() {
    for path in ["~/.hutsonlabs/term.hut/x", "a.term.hut", "term.hut_26.dmg", "/A/term.hut.app", "HutsonLabs/term.hut"] {
        let at = path.find("term.hut").unwrap();
        assert!(glued(path, at), "{path}");
    }
    for name in ["About term.hut", "\"term.hut\"", "term.hut's server", "Welcome to term.hut."] {
        let at = name.find("term.hut").unwrap();
        assert!(!glued(name, at), "{name}");
    }
}
