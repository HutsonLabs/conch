//! Worktrees, workspaces and landing.
//!
//! One line per module: the names it answers to (none: a helper module, not
//! dispatched). Porting a command touches only its module's file.

crate::group! {
    merge => ["merge"],
    land => ["land"],
    land_check => [],
    tidy => ["tidy", "push"],
    list => ["list"],
    prune => ["prune"],
    status => ["status"],
    jj => ["jj"],
    jobs => ["jobs"],
    main => ["main"],
    setup_worktree => ["setup-worktree"],
}
