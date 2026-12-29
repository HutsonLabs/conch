//! hut-core git (plan Phase 4, B4.1): status and branch on temp repos, the
//! runner, and the porcelain status letters. The seeded-repo cases are the
//! conformance suite's git cases.
//!
//! `changed_files` and its porcelain `-z` parser went with `git_changed_files`,
//! whose last caller was the diff inbox (removed 2026-09-26); the git status
//! service (`git_watch`) is how the app reads a repo's changes.

mod support;

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::{Duration, Instant};

use hut_core::git;
use hut_core::CoreError;
use serde_json::json;

use support::{seeded, sh, TempDir};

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

// --- the runner ------------------------------------------------------------------------

/// A stand-in `git` in `dir` running `body` (a shell script).
fn stub_git(dir: &Path, body: &str) -> std::path::PathBuf {
    let p = dir.join("git");
    std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    p
}

/// `git::run_with` on a stub just written. On Linux an exec can fail with
/// ETXTBSY ("Text file busy") while another test thread's fork still holds
/// the stub's write fd between its fork and exec; that is the harness, not
/// the runner, so retry it briefly. Any other result is returned as is.
fn run_stub(git: &Path, dir: &Path, args: &[&str], timeout: Duration) -> Result<git::Output, CoreError> {
    for _ in 0..50 {
        match git::run_with(git, dir, args, timeout) {
            Err(e) if format!("{e:?}").contains("Text file busy") => std::thread::sleep(Duration::from_millis(20)),
            other => return other,
        }
    }
    git::run_with(git, dir, args, timeout)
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
    let o = run_stub(&git, t.path(), &["status"], Duration::from_secs(5)).unwrap();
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
    let e = run_stub(&git, t.path(), &["fetch"], Duration::from_secs(1)).unwrap_err();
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

// --- the porcelain status letters -----------------------------------------------------------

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

// --- review_base (agent change review, #3) -----------------------------------------------

/// The listing alone: every change against HEAD under the directory
/// (modified, deleted, added, untracked; paths relative to the directory
/// asked about), with times for what's on disk and no HEAD text, which a
/// live re-read never pays for. Asked for, only the named files come back,
/// with HEAD's text; binaries named and not sent.
#[test]
fn review_base_lists_changes_and_sends_head_text_only_when_asked() {
    let t = TempDir::new("review");
    sh(
        t.path(),
        "git init -q -b main . && mkdir sub && printf 'one\\n' > sub/a.txt && printf 'gone\\n' > sub/d.txt \
         && printf 'x\\0y' > sub/bin.dat && printf 'top\\n' > top.txt && git add -A && git commit -q -m init \
         && printf 'one\\ntwo\\n' > sub/a.txt && rm sub/d.txt && printf 'x\\0z' > sub/bin.dat \
         && printf 'staged\\n' > sub/s.txt && git add sub/s.txt && printf 'new\\n' > sub/u.txt \
         && printf 'top2\\n' > top.txt",
    );
    let r = hut_core::repo::review_base(&t.path().join("sub"), None).unwrap();
    let by = |p: &str| r.files.iter().find(|f| f.path == p).unwrap_or_else(|| panic!("{p} in {:?}", r.files));
    assert_eq!(by("a.txt").status, "modified");
    assert_eq!(by("d.txt").status, "deleted");
    assert_eq!(by("s.txt").status, "added");
    assert_eq!(by("u.txt").status, "untracked");
    assert!(r.files.iter().all(|f| f.head.is_none() && f.skip.is_none()), "no HEAD text unasked: {:?}", r.files);
    assert!(by("a.txt").mtime.is_some() && by("u.txt").mtime.is_some(), "{:?}", r.files);
    assert_eq!(by("d.txt").mtime, None, "a deleted file has no time");
    assert!(!r.files.iter().any(|f| f.path.contains("top")), "outside the directory: {:?}", r.files);
    assert_eq!(r.branch.as_deref(), Some("main"));
    assert_eq!(r.head_oid.as_ref().map(String::len), Some(40));
    assert!(!r.capped);

    let want = ["a.txt", "d.txt", "bin.dat", "s.txt", "nope.txt"].map(String::from);
    let r = hut_core::repo::review_base(&t.path().join("sub"), Some(&want)).unwrap();
    let by = |p: &str| r.files.iter().find(|f| f.path == p).unwrap_or_else(|| panic!("{p} in {:?}", r.files));
    assert_eq!(r.files.len(), 4, "only the named, listed files: {:?}", r.files);
    assert_eq!((by("a.txt").status, by("a.txt").head.as_deref()), ("modified", Some("one\n")));
    assert_eq!((by("d.txt").status, by("d.txt").head.as_deref()), ("deleted", Some("gone\n")));
    assert_eq!((by("bin.dat").head.as_deref(), by("bin.dat").skip), (None, Some("binary")));
    assert_eq!((by("s.txt").status, by("s.txt").head.as_deref()), ("added", None));
}

/// An unborn HEAD: what's staged is added, nothing has a HEAD side.
#[test]
fn review_base_on_an_unborn_head() {
    let t = TempDir::new("review-unborn");
    sh(t.path(), "git init -q -b main . && printf 'a\\n' > a.txt && git add a.txt && printf 'b\\n' > b.txt");
    let r = hut_core::repo::review_base(t.path(), None).unwrap();
    let got: Vec<_> = r.files.iter().map(|f| (f.path.as_str(), f.status, f.head.is_none())).collect();
    assert_eq!(got, vec![("a.txt", "added", true), ("b.txt", "untracked", true)]);
    assert_eq!(r.head_oid, None);
    let all = ["a.txt", "b.txt"].map(String::from);
    let r = hut_core::repo::review_base(t.path(), Some(&all)).unwrap();
    assert!(r.files.iter().all(|f| f.head.is_none()), "{:?}", r.files);
}

// --- the commit guard: incoming commits and the merge that keeps the index ------------

/// Turn the repo at the cwd into a git worktree, with no `.jj` of its own, of a repo that uses jj
/// (`../host`): the one kind of checkout git may still write in (`vcs::Access::Legacy`).
const LEGACY_WORKTREE: &str = r#"mkdir ../host ../host/.jj && sha=$(git rev-parse HEAD) && mv .git ../host/.git \
    && w=../host/.git/worktrees/wt && mkdir -p $w && mv ../host/.git/index $w/index && mv ../host/.git/HEAD $w/HEAD \
    && echo $sha > ../host/.git/HEAD && echo ../.. > $w/commondir && echo "$PWD/.git" > $w/gitdir \
    && echo "gitdir: $(cd $w && pwd)" > .git"#;

/// `up` with a.txt and b.txt, cloned to `me` (with an identity of its own,
/// for the merge commit hut-core makes outside `sh`'s env), then one commit
/// upstream that touches only a.txt and has been fetched.
fn behind_clone() -> (TempDir, std::path::PathBuf) {
    let t = TempDir::new("guard");
    sh(
        t.path(),
        "git init -q -b main up && cd up && printf 'a\\n' > a.txt && printf 'b\\n' > b.txt \
         && git add -A && git commit -q -m init && cd .. && git clone -q up me \
         && git -C me config user.name me && git -C me config user.email me@hut.test \
         && cd up && printf 'a2\\n' >> a.txt && git commit -q -am upstream-change && cd ../me && git fetch -q",
    );
    let me = t.path().join("me");
    sh(&me, LEGACY_WORKTREE);
    (t, me)
}

#[test]
fn log_walks_a_range_and_refuses_an_option() {
    let (_t, me) = behind_clone();
    let got = hut_core::repo::log(&me, Some(5), None, None, Some("HEAD..@{u}")).unwrap();
    assert_eq!(got.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), vec!["upstream-change"]);
    assert!(hut_core::repo::log(&me, None, None, None, Some("--all")).is_err());
}

/// Diverged with a staged change the merge doesn't touch: the merge goes in
/// and the change is still staged (not merely in the work tree), with an
/// unstaged edit beside it left alone.
#[test]
fn merge_upstream_keeps_the_index() {
    let (_t, me) = behind_clone();
    sh(
        &me,
        "printf 'm\\n' > m.txt && git add m.txt && git commit -q -m local \
         && printf 'b2\\n' >> b.txt && git add b.txt && printf 'new\\n' > n.txt && git add n.txt \
         && printf 'b3\\n' >> b.txt",
    );
    hut_core::repo::merge_upstream(&me).unwrap();
    assert_eq!(sh(&me, "git rev-list --count HEAD..@{u}").trim(), "0", "upstream merged");
    assert_eq!(sh(&me, "git rev-list --parents -n1 HEAD").split_whitespace().count(), 3, "a merge commit");
    assert_eq!(sh(&me, "git diff --cached --name-only"), "b.txt\nn.txt\n");
    assert_eq!(sh(&me, "git show :b.txt"), "b\nb2\n", "the staged version, not the work tree's");
    assert_eq!(std::fs::read_to_string(me.join("b.txt")).unwrap(), "b\nb2\nb3\n");
}

/// A staged change to a file the merge brings in: git's refusal, verbatim,
/// and the repo exactly as it was — still diverged, still staged.
#[test]
fn merge_upstream_refusal_leaves_the_repo_as_it_was() {
    let (_t, me) = behind_clone();
    sh(&me, "printf 'm\\n' > m.txt && git add m.txt && git commit -q -m local && printf 'mine\\n' >> a.txt && git add a.txt");
    let head = sh(&me, "git rev-parse HEAD");
    let err = hut_core::repo::merge_upstream(&me).unwrap_err().to_string();
    assert!(err.contains("a.txt"), "{err}");
    assert_eq!(sh(&me, "git rev-parse HEAD"), head);
    assert_eq!(sh(&me, "git diff --cached --name-only"), "a.txt\n");
}

/// Conflicting commits: the merge is aborted, no MERGE_HEAD is left, and the
/// staged change is staged again.
#[test]
fn merge_upstream_aborts_a_conflicted_merge() {
    let (_t, me) = behind_clone();
    sh(&me, "printf 'other\\n' >> a.txt && git commit -q -am local && printf 'b2\\n' >> b.txt && git add b.txt");
    let head = sh(&me, "git rev-parse HEAD");
    let err = hut_core::repo::merge_upstream(&me).unwrap_err().to_string();
    assert!(err.contains("CONFLICT") && err.contains("aborted"), "{err}");
    assert_eq!(sh(&me, "git rev-parse HEAD"), head);
    assert!(!sh(&me, "ls $(git rev-parse --git-dir)").contains("MERGE_HEAD"));
    assert_eq!(sh(&me, "git diff --cached --name-only"), "b.txt\n");
}

#[test]
fn merge_upstream_without_an_upstream_is_refused() {
    let (t, me) = behind_clone();
    sh(&me, "git branch --unset-upstream");
    let err = hut_core::repo::merge_upstream(&me).unwrap_err().to_string();
    assert!(err.contains("no upstream"), "{err}");
    drop(t);
}

/// A plain git repo is read-only in the app; the refusal says what to do.
#[test]
fn a_plain_git_repo_refuses_writes() {
    let t = committed();
    let head = sh(t.path(), "git rev-parse HEAD");
    for r in [
        hut_core::repo::commit(t.path(), "x", true, &[]).map(drop),
        hut_core::repo::merge_upstream(t.path()).map(drop),
        hut_core::repo::branch_create(t.path(), "b", false).map(drop),
        hut_core::repo::discard(t.path(), "a.txt").map(drop),
    ] {
        assert_eq!(r.unwrap_err().to_string(), hut_core::vcs::READ_ONLY);
    }
    assert_eq!(sh(t.path(), "git rev-parse HEAD"), head);
}
