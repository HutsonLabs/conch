//! B4.1 (docs/plans/remote-server.md, Phase 4): the local app calls hut-core
//! for fs, search and git instead of keeping its own copy.
//!
//! The point of the extraction is one implementation for the laptop, an SSH
//! host and a paired device. A second copy left behind in src-tauri would
//! drift from the one hut-server runs, and the conformance suite only
//! catches that for the cases it happens to have. So this pins the move
//! itself: the app depends on hut-core, and the function bodies that moved
//! are no longer defined in the app's sources.
//!
//! Like tests/command_caps.rs, the scan is plain text over the sources,
//! with `#[cfg(test)]` modules cut out first.

const MAIN: &str = include_str!("../src/main.rs");
const WORKTREES: &str = include_str!("../src/worktrees.rs");
const CARGO_TOML: &str = include_str!("../Cargo.toml");

/// The source with its top-level `#[cfg(test)]` modules cut out. rustfmt
/// puts such a module's closing brace alone at column 0, and nothing inside
/// it there, so a module runs from the attribute to the next line that is
/// exactly `}`.
fn code(src: &str) -> String {
    let mut out = String::new();
    let mut in_test = false;
    for line in src.lines() {
        if in_test {
            in_test = line != "}";
            continue;
        }
        if line == "#[cfg(test)]" {
            in_test = true;
            continue;
        }
        out.push_str(line);
        out.push('\n');
    }
    out
}

/// The names of the `fn`s `src` defines, of any visibility.
fn defined_fns(src: &str) -> Vec<String> {
    code(src)
        .lines()
        .filter_map(|l| {
            let l = l.trim_start();
            let l = l.strip_prefix("pub(crate) ").or_else(|| l.strip_prefix("pub ")).unwrap_or(l);
            let rest = l.strip_prefix("fn ")?;
            Some(rest.split(|c: char| c == '(' || c == '<').next()?.trim().to_string())
        })
        .collect()
}

fn assert_moved(file: &str, src: &str, moved: &[&str]) {
    let defined = defined_fns(src);
    let left: Vec<&&str> = moved.iter().filter(|f| defined.iter().any(|d| d == *f)).collect();
    assert!(left.is_empty(), "{file} still defines {left:?}; these live in hut-core now");
}

#[test]
fn the_app_depends_on_hut_core() {
    let deps = CARGO_TOML
        .split("\n[dependencies]\n")
        .nth(1)
        .and_then(|rest| rest.split("\n[").next())
        .expect("a [dependencies] table");
    assert!(
        deps.lines().any(|l| l.trim_start().starts_with("hut-core")),
        "src-tauri/Cargo.toml [dependencies] has no hut-core"
    );
}

/// fs: listing, gitignore matching, and the create/rename/copy-in
/// destination rules.
#[test]
fn fs_bodies_moved_out_of_main() {
    assert_moved(
        "src/main.rs",
        MAIN,
        &[
            "local_list",
            "sort_entries",
            "ext_key",
            "cached_matcher",
            "repo_root_of",
            "git_ignored",
            "check_new_path",
            "resolve_dest",
            "keep_both_name",
            "copy_recursive",
            "fs_read_bytes_impl",
        ],
    );
}

/// search: the matcher, the UTF-16 ranges and the match rows.
#[test]
fn search_bodies_moved_out_of_main() {
    assert_moved("src/main.rs", MAIN, &["content_regex", "content_ranges", "content_entry"]);
}

/// git: the porcelain parser behind git_changed_files and the status
/// readout's operation probe.
#[test]
fn git_bodies_moved_out_of_worktrees() {
    assert_moved("src/worktrees.rs", WORKTREES, &["parse_status_z", "status_letter", "is_conflict"]);
}

/// The command bodies that stay in the app (they own Tauri state, tokens,
/// the SSH arm, and the Finder) now call into hut-core.
#[test]
fn the_local_arms_call_hut_core() {
    for (file, src) in [("src/main.rs", MAIN), ("src/worktrees.rs", WORKTREES)] {
        assert!(code(src).contains("hut_core"), "{file} never calls hut_core");
    }
}

/// The scan itself: test modules are cut out, code after them is kept.
#[test]
fn code_cuts_test_modules_only() {
    let src = "fn a() {}\n#[cfg(test)]\nmod t {\n    fn inner() {}\n}\nfn b() {}\n";
    assert_eq!(defined_fns(src), ["a", "b"]);
}
