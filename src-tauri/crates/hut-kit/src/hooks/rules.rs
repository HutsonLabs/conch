//! kit's rules in short, for a session or subagent that doesn't get them from CLAUDE.md: the guard
//! enforces them either way, so an agent that never heard them learns each by a refusal.
//!
//! CLAUDE.md carries them when `kit install --profile ops` wrote its block there and Claude Code
//! loads the file (`CLAUDE_CODE_DISABLE_CLAUDE_MDS` turns that off, for sessions and subagents).

use std::path::Path;

use crate::core::state::home;
use crate::install::context::BEGIN;

/// Who the rules are for.
#[derive(Clone, Copy, PartialEq)]
pub enum To {
    Session,
    Subagent,
}

const FILES: &str = "\
kit's rules (its hooks enforce them):
- Files stay in the repo. Scratch files, logs and temp output go in .scratch/ (gitignored), not /tmp or \
$TMPDIR; $CLAUDE_JOB_DIR is fine where it is set. kit moves a plain /tmp path to .scratch/tmp/ and says so.
- Your shell already runs in your checkout: don't start commands with `cd`. Run git as single plain commands.
- Never sleep or poll in a loop. A long command goes under `kit run --done 'RE' --timeout 10m -- CMD`.
- Run the narrowest test that covers the change. When kit denies a build (low disk, too many running), wait \
or narrow it; don't work around it.
- Never print a secret: `kit secret get NAME` goes inline in the command that needs it.
- Don't delete a branch whose work is nowhere else.";

const SESSION: &str = "\
- Stay in the main checkout on its branch. Work that needs its own files goes to a subagent (Agent tool, \
isolation: \"worktree\", which kit makes a jj workspace), one per request; its work lands when it finishes.
- `kit list` shows every workspace, `kit merge` lands one, `kit push` pushes, `kit release` releases.";

const SUBAGENT: &str = "\
- In a workspace of your own (Claude Code calls it a worktree), commit with a meaningful message, then run `kit merge` there before you return: \
work lands in the main checkout's branch, not in a pull request, and kit removes the workspace.
- Don't edit files in the main checkout or another workspace.";

const JJ: &str = "\
- This is a jj repo: write with jj, never git (reading with git is fine). `jj describe -m \"...\"` names your \
change, `jj commit -m \"...\"` finishes it; always pass -m, nothing interactive. Never move main or run \
`jj git push`: `kit merge` and `kit push` do.";

/// Whether CLAUDE.md already gives this session kit's rules.
fn in_claude_md() -> bool {
    let off = std::env::var("CLAUDE_CODE_DISABLE_CLAUDE_MDS").unwrap_or_default();
    let off = !matches!(off.trim().to_lowercase().as_str(), "" | "0" | "false" | "no" | "off");
    !off && std::fs::read_to_string(home().join(".claude").join("CLAUDE.md")).is_ok_and(|t| t.contains(BEGIN))
}

/// The rules for `to` in the repo at `root`; None when CLAUDE.md gives them.
pub fn rules(root: &Path, to: To) -> Option<String> {
    if in_claude_md() {
        return None;
    }
    let mut out = vec![FILES, if to == To::Session { SESSION } else { SUBAGENT }];
    if root.join(".jj").is_dir() {
        out.push(JJ);
    }
    Some(out.join("\n"))
}
