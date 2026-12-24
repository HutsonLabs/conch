//! `kit hook <name>`: Claude Code hooks, JSON on stdin. Names here are hook names, not commands.
//!
//! One line per module: the names it answers to (none: a helper module, not
//! dispatched). Porting a command touches only its module's file.

crate::group! {
    guard => ["guard"],
    rewrite => [],
    common => [],
    land => [],
    stop => ["stop"],
    rules => [],
    subagent_start => ["subagent-start"],
    subagent_stop => ["subagent-stop"],
    session_start => ["context"],
    prompt => ["prompt"],
    post_tool => ["post-tool"],
    worktree_create => ["worktree-create"],
    worktree_remove => ["worktree-remove"],
    session_end => ["session-end"],
}
