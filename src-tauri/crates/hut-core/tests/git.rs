//! hut-core git (plan Phase 4, B4.1): status, branch and changed files, on
//! temp repos. The seeded-repo cases are the conformance suite's git cases.

mod support;

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::{Duration, Instant};

use hut_core::git::{self, ChangedFile};
use hut_core::CoreError;
use serde_json::json;

use support::{seeded, sh, TempDir};

fn row(path: &str, status: &str, index: &str, work: &str) -> serde_json::Value {
    json!({ "path": path, "status": status, "index": index, "work": work, "conflicted": false, "orig": null })
}

/// A fresh repo with one commit on `main`.
fn committed() -> TempDir {
    let t = TempDir::new("git");
    sh(t.path(), "git init -q -b main . && printf a > a.txt && git add -A && git commit -q -m init");
    t
}

// --- status ----------------------------------------------------------------------------

#[test]
fn status_of_the_seeded_repo() {
    let s = seeded();
    let st = git::status(&s.repo);
    assert_eq!(
        serde_json::to_value(&st).unwrap(),
        json!({ "branch": "main", "dirty": true, "error": null, "op": null })
    );
}

#[test]
fn status_of_a_clean_repo() {
    let t = committed();
    let st = git::status(t.path());
    assert_eq!((st.branch.as_deref(), st.dirty, st.error.as_deref(), st.op), (Some("main"), false, None, None));
}

/// Outside a repo: no branch, not dirty, and git's own error text.
#[test]
fn status_outside_a_repo_carries_gits_error() {
    let t = TempDir::new("git-none");
    let st = git::status(t.path());
    assert_eq!(st.branch, None);
    assert!(!st.dirty);
    assert_eq!(st.op, None);
    let err = st.error.expect("error string");
    assert!(err.starts_with("fatal: not a git repository"), "{err}");
}

/// An in-progress merge, rebase or cherry-pick is reported from the git
/// dir's marker files.
#[test]
fn status_reports_the_operation_in_progress() {
    for (marker, is_dir, op) in [
        ("MERGE_HEAD", false, "merge"),
        ("rebase-merge", true, "rebase"),
        ("rebase-apply", true, "rebase"),
        ("CHERRY_PICK_HEAD", false, "cherry-pick"),
    ] {
        let t = committed();
        let m = t.join(&format!(".git/{marker}"));
        if is_dir {
            std::fs::create_dir(&m).unwrap();
        } else {
            std::fs::write(&m, "0000000000000000000000000000000000000000\n").unwrap();
        }
        assert_eq!(git::status(t.path()).op, Some(op), "{marker}");
    }
}

/// A linked worktree's `.git` is a file; the markers live in its own git dir.
#[test]
fn status_finds_markers_in_a_linked_worktrees_git_dir() {
    let t = committed();
    let outside = TempDir::new("git-wt");
    let wt = outside.join("side");
    sh(t.path(), &format!("git worktree add -q -b side '{}'", wt.display()));
    let gd = sh(&wt, "git rev-parse --absolute-git-dir");
    std::fs::write(std::path::Path::new(gd.trim()).join("MERGE_HEAD"), "0\n").unwrap();
    let st = git::status(&wt);
    assert_eq!(st.branch.as_deref(), Some("side"));
    assert_eq!(st.op, Some("merge"));
}

// --- branch -----------------------------------------------------------------------------

#[test]
fn branch_names_the_checked_out_branch() {
    let s = seeded();
    assert_eq!(git::branch(&s.repo).as_deref(), Some("main"));
    let t = committed();
    sh(t.path(), "git checkout -q -b feature/x");
    assert_eq!(git::branch(t.path()).as_deref(), Some("feature/x"));
}

/// Detached HEAD reads as "HEAD", the `rev-parse --abbrev-ref` answer the
/// UI already knows; an unborn branch and a non-repo have none.
#[test]
fn branch_detached_unborn_and_outside() {
    let t = committed();
    sh(t.path(), "git checkout -q --detach");
    assert_eq!(git::branch(t.path()).as_deref(), Some("HEAD"));
    assert_eq!(git::status(t.path()).branch.as_deref(), Some("HEAD"));

    let unborn = TempDir::new("git-unborn");
    sh(unborn.path(), "git init -q -b main .");
    assert_eq!(git::branch(unborn.path()), None);

    let none = TempDir::new("git-nobranch");
    assert_eq!(git::branch(none.path()), None);
}

// --- changed files ------------------------------------------------------------------------

/// Porcelain order, index and work-tree letters split, untracked as `U` on
/// the work side, `orig` only for renames and copies.
#[test]
fn changed_files_of_the_seeded_repo() {
    let s = seeded();
    assert_eq!(
        sh(&s.repo, "git status --porcelain"),
        " M README.md\n D gone.txt\nA  staged.txt\n?? broken-link\n?? link-to-readme\n\
         ?? link-to-src\n?? new.txt\n?? node_modules/\n",
        "the seeded repo drifted; update seed-repo.sh or this case"
    );
    let files = git::changed_files(&s.repo).unwrap();
    assert_eq!(
        serde_json::to_value(&files).unwrap(),
        json!([
            row("README.md", "M", "", "M"),
            row("gone.txt", "D", "", "D"),
            row("staged.txt", "A", "A", ""),
            row("broken-link", "U", "", "U"),
            row("link-to-readme", "U", "", "U"),
            row("link-to-src", "U", "", "U"),
            row("new.txt", "U", "", "U"),
            row("node_modules/", "U", "", "U"),
        ])
    );
}

#[test]
fn changed_files_reports_a_staged_rename_with_its_origin() {
    let t = committed();
    sh(t.path(), "git mv a.txt 'b c.txt'");
    let files = git::changed_files(t.path()).unwrap();
    assert_eq!(
        files,
        [ChangedFile {
            path: "b c.txt".into(),
            status: "R",
            index: "R",
            work: "",
            conflicted: false,
            orig: Some("a.txt".into()),
        }]
    );
}

#[test]
fn changed_files_of_a_clean_repo_is_empty() {
    let t = committed();
    assert_eq!(git::changed_files(t.path()).unwrap(), []);
}

/// A broken repo must not render as "no changes".
#[test]
fn changed_files_outside_a_repo_is_an_error() {
    let t = TempDir::new("git-changed-none");
    let e = git::changed_files(t.path()).unwrap_err();
    assert!(matches!(e, CoreError::Git(_)), "{e:?}");
    assert!(e.to_string().starts_with("fatal: not a git repository"), "{e}");
}

// --- the runner ------------------------------------------------------------------------

/// A stand-in `git` in `dir` running `body` (a shell script).
fn stub_git(dir: &Path, body: &str) -> std::path::PathBuf {
    let p = dir.join("git");
    std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    p
}

/// The runner hands back git's output and exit status, and passes the
/// prompt and lock switches through the environment.
#[test]
fn run_with_reports_output_and_exit_status() {
    let t = TempDir::new("git-stub");
    let git = stub_git(
        t.path(),
        "echo \"$GIT_TERMINAL_PROMPT$GIT_OPTIONAL_LOCKS $*\"; echo oops >&2; exit 3",
    );
    let o = git::run_with(&git, t.path(), &["status"], Duration::from_secs(5)).unwrap();
    assert_eq!(o.stdout, format!("00 -C {} status\n", t.path().display()));
    assert_eq!(o.stderr, "oops\n");
    assert!(!o.success);
}

/// A git that hangs is killed at the deadline and reported as `Git`, not
/// waited on forever.
#[test]
fn run_with_kills_a_hung_git_at_the_deadline() {
    let t = TempDir::new("git-hang");
    let git = stub_git(t.path(), "exec sleep 30");
    let start = Instant::now();
    let e = git::run_with(&git, t.path(), &["fetch"], Duration::from_secs(1)).unwrap_err();
    assert_eq!(e, CoreError::Git("git fetch timed out after 1s".into()));
    assert!(start.elapsed() < Duration::from_secs(10), "{:?}", start.elapsed());
}

/// No git to run is `Git` carrying the spawn error, not a panic or an
/// empty "clean" answer.
#[test]
fn run_with_a_missing_git_is_a_git_error() {
    let t = TempDir::new("git-missing");
    let e = git::run_with(&t.join("git"), t.path(), &["status"], Duration::from_secs(5)).unwrap_err();
    match e {
        CoreError::Git(msg) => assert!(msg.contains("No such file or directory"), "{msg}"),
        e => panic!("{e:?}"),
    }
}

/// Network commands get a minute; local ones fifteen seconds.
#[test]
fn timeout_is_longer_for_network_commands() {
    for cmd in ["push", "pull", "fetch"] {
        assert_eq!(git::timeout(&[cmd]), Duration::from_secs(60), "{cmd}");
    }
    assert_eq!(git::timeout(&["status"]), Duration::from_secs(15));
    assert_eq!(git::timeout(&[]), Duration::from_secs(15));
}

// --- the porcelain parser (ported from src-tauri's git_parse_tests) ------------------------

#[test]
fn status_letter_maps_each_porcelain_byte() {
    for (b, want) in [
        (b'M', "M"),
        (b'T', "M"),
        (b'A', "A"),
        (b'C', "A"),
        (b'D', "D"),
        (b'R', "R"),
        (b'U', "C"),
        (b' ', ""),
        (b'?', ""),
    ] {
        assert_eq!(git::status_letter(b), want, "{}", b as char);
    }
}

#[test]
fn porcelain_z_paths_are_verbatim_spaces_quotes_utf8() {
    let files = git::parse_status_z("?? my file.txt\0 M \"quoted\" naïve — файл.rs\0");
    assert_eq!(files.len(), 2);
    assert_eq!((files[0].path.as_str(), files[0].status, files[0].index, files[0].work), ("my file.txt", "U", "", "U"));
    assert!(!files[0].conflicted);
    assert_eq!(files[1].path, "\"quoted\" naïve — файл.rs");
    assert_eq!((files[1].status, files[1].index, files[1].work), ("M", "", "M"));
}

#[test]
fn porcelain_z_rename_consumes_the_origin_record() {
    let files = git::parse_status_z("R  new -> name.rs\0old name.rs\0M  other.rs\0");
    assert_eq!(files.len(), 2, "the origin record must not parse as its own entry");
    assert_eq!(files[0].path, "new -> name.rs");
    assert_eq!((files[0].status, files[0].index, files[0].work), ("R", "R", ""));
    assert_eq!(files[0].orig.as_deref(), Some("old name.rs"));
    assert_eq!((files[1].path.as_str(), files[1].status, files[1].index), ("other.rs", "M", "M"));
    assert_eq!(files[1].orig, None);
}

#[test]
fn conflict_codes_map_to_c_and_conflicted() {
    for xy in ["UU", "AA", "DU", "UD", "AU", "UA", "DD"] {
        let files = git::parse_status_z(&format!("{xy} clash.rs\0"));
        assert_eq!(files.len(), 1, "{xy}");
        assert_eq!(files[0].status, "C", "{xy}");
        assert!(files[0].conflicted, "{xy}");
        assert_eq!((files[0].index, files[0].work), ("", "C"), "{xy}");
    }
    let files = git::parse_status_z("MM both.rs\0");
    assert_eq!((files[0].status, files[0].index, files[0].work, files[0].conflicted), ("M", "M", "M", false));
}

#[test]
fn porcelain_z_skips_malformed_records() {
    let files = git::parse_status_z("\0M\0 M ok.rs\0");
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].path, "ok.rs");
}

#[test]
fn changed_file_serializes_to_the_git_changed_files_shape() {
    let f = ChangedFile {
        path: "b".into(),
        status: "R",
        index: "R",
        work: "",
        conflicted: false,
        orig: Some("a".into()),
    };
    assert_eq!(
        serde_json::to_value(&f).unwrap(),
        json!({ "path": "b", "status": "R", "index": "R", "work": "", "conflicted": false, "orig": "a" })
    );
}
