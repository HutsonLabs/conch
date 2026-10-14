//! macOS-only tools stay behind a macOS gate.
//!
//! The Linux build shipped "Show in Finder" as `open -R` and every tree
//! delete as an `osascript` call to Finder: neither program exists there, so
//! the reveal did nothing and deletes failed. Both compiled fine, because a
//! missing program is a runtime error. This pins the fix: every call to a
//! tool only macOS has sits in code compiled for macOS alone — a
//! `target_os = "macos"` cfg, or `not(target_os = "linux")` (the desktop
//! targets being macOS and Linux) — on the call or its enclosing fn.
//!
//! Like tests/command_caps.rs, the scan is plain text over the sources.

use std::path::{Path, PathBuf};

/// Spellings that only work on a Mac. A Linux counterpart has its own name
/// (xdg-open, gio, /proc), so it never matches.
const MAC_ONLY: &[&str] = &[
    "Command::new(\"open\")",
    "Command::new(\"osascript\")",
    "Command::new(\"/usr/bin/osascript\")",
    "Command::new(\"launchctl\")",
    "Command::new(\"defaults\")",
    "Command::new(\"pbcopy\")",
    "Command::new(\"pbpaste\")",
    "Command::new(\"/usr/sbin/lsof\")",
    "--apple-use-keychain",
];

const GATES: &[&str] = &["target_os = \"macos\"", "not(target_os = \"linux\")"];

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for e in std::fs::read_dir(dir).unwrap().flatten() {
        let p = e.path();
        if p.is_dir() {
            rust_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "rs") {
            out.push(p);
        }
    }
}

/// Is line `at` compiled for macOS only? Walk up to the enclosing fn's
/// header (the nearest line starting an `fn` at a shallower indent) and
/// through the attributes above it; a gate anywhere on that path counts.
fn gated(lines: &[&str], at: usize) -> bool {
    let indent = |l: &str| l.len() - l.trim_start().len();
    let mut i = at;
    loop {
        let l = lines[i];
        if GATES.iter().any(|g| l.contains(g)) {
            return true;
        }
        let t = l.trim_start();
        let is_fn = t.starts_with("fn ") || t.starts_with("pub fn ") || t.starts_with("pub(crate) fn ");
        if is_fn && (i == at || indent(l) < indent(lines[at])) {
            // The attributes and doc comments directly above the header.
            let mut j = i;
            while j > 0 {
                j -= 1;
                let a = lines[j].trim_start();
                if !(a.starts_with("#[") || a.starts_with("//")) {
                    break;
                }
                if GATES.iter().any(|g| a.contains(g)) {
                    return true;
                }
            }
            return false;
        }
        if i == 0 {
            return false;
        }
        i -= 1;
    }
}

#[test]
fn mac_only_tools_are_gated_to_macos() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files = Vec::new();
    rust_files(&root.join("src"), &mut files);
    rust_files(&root.join("crates"), &mut files);
    let mut bad = Vec::new();
    for f in files {
        if f.components().any(|c| c.as_os_str() == "tests" || c.as_os_str() == "target") {
            continue;
        }
        let src = std::fs::read_to_string(&f).unwrap();
        let lines: Vec<&str> = src.lines().collect();
        for (n, l) in lines.iter().enumerate() {
            if l.trim_start().starts_with("//") {
                continue;
            }
            if MAC_ONLY.iter().any(|m| l.contains(m)) && !gated(&lines, n) {
                bad.push(format!("{}:{}: {}", f.strip_prefix(root).unwrap().display(), n + 1, l.trim()));
            }
        }
    }
    assert!(bad.is_empty(), "macOS-only tool outside a macOS gate:\n{}", bad.join("\n"));
}
