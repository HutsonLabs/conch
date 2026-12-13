// The worktree dirs the app follows: `<repo>/.worktrees` (a repo's own
// WorktreeCreate hook) and `<repo>/.claude/worktrees` (Claude Code's default).

mod support;

use std::path::Path;

use hut_core::repo::{
    create_worktree, is_followed_worktree, list_worktrees, new_worktree_root, scan_worktrees,
    worktree_event_matters, worktree_watch_paths,
};

use support::{sh, TempDir};

/// A fresh repo with one commit on `main`.
fn committed() -> TempDir {
    let t = TempDir::new("wtdirs");
    sh(t.path(), "git init -q -b main . && printf a > a.txt && git add -A && git commit -q -m init");
    t
}

#[test]
fn both_dirs_are_followed_and_nothing_else() {
    assert!(is_followed_worktree("/r/app/.worktrees/fix"));
    assert!(is_followed_worktree("/r/app/.claude/worktrees/fix"));
    assert!(!is_followed_worktree("/r/app"));
    assert!(!is_followed_worktree("/r/app-worktrees/fix"));
    assert!(!is_followed_worktree("/r/app/worktrees/fix"));
}

#[test]
fn list_and_scan_include_both_dirs() {
    let t = committed();
    sh(t.path(), "git worktree add -q .worktrees/one -b one && git worktree add -q .claude/worktrees/two -b two");
    sh(t.path(), "git worktree add -q elsewhere -b three");

    let mut listed: Vec<_> = list_worktrees(t.path()).into_iter().map(|w| (w.name, w.branch)).collect();
    listed.sort();
    assert_eq!(listed, [("one".into(), Some("one".into())), ("two".into(), Some("two".into()))]);

    let mut scanned: Vec<_> = scan_worktrees(t.path()).into_iter().map(|w| w.name).collect();
    scanned.sort();
    assert_eq!(scanned, ["one", "two"]);
}

#[test]
fn new_worktrees_go_to_dot_worktrees_once_the_repo_uses_it() {
    let t = committed();
    assert_eq!(new_worktree_root(t.path()), t.join(".claude/worktrees"));
    let made = create_worktree(t.path(), "First task").unwrap();
    assert!(made.path.contains("/.claude/worktrees/first-task"), "{}", made.path);

    std::fs::create_dir(t.join(".worktrees")).unwrap();
    assert_eq!(new_worktree_root(t.path()), t.join(".worktrees"));
    let made = create_worktree(t.path(), "Second task").unwrap();
    assert!(made.path.contains("/.worktrees/second-task"), "{}", made.path);
}

#[test]
fn watch_paths_sit_on_the_deepest_existing_dir_of_each() {
    let t = TempDir::new("wtwatch");
    let root = t.path().to_path_buf();
    // Neither exists: one watch on the root covers both.
    assert_eq!(worktree_watch_paths(&root), std::slice::from_ref(&root));

    std::fs::create_dir_all(t.join(".claude")).unwrap();
    assert_eq!(worktree_watch_paths(&root), [root.clone(), t.join(".claude")]);

    std::fs::create_dir_all(t.join(".claude/worktrees")).unwrap();
    std::fs::create_dir_all(t.join(".worktrees")).unwrap();
    assert_eq!(worktree_watch_paths(&root), [t.join(".worktrees"), t.join(".claude/worktrees")]);

    assert!(worktree_watch_paths(Path::new("/nonexistent/wtwatch-repo")).is_empty());
}

#[test]
fn only_worktree_dir_events_matter() {
    let r = Path::new("/r/app");
    assert!(worktree_event_matters(r, Path::new("/r/app/.worktrees/x")));
    assert!(worktree_event_matters(r, Path::new("/r/app/.claude/worktrees/x")));
    assert!(worktree_event_matters(r, Path::new("/r/app/.worktrees")));
    assert!(worktree_event_matters(r, Path::new("/r/app/.claude")));
    assert!(worktree_event_matters(r, Path::new("/r/app/.claude/worktrees")));
    assert!(!worktree_event_matters(r, Path::new("/r/app/src")));
    assert!(!worktree_event_matters(r, Path::new("/r/app/.claude/settings.json")));
    assert!(!worktree_event_matters(r, Path::new("/r/app/.git")));
}
