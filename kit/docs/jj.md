# jj in devkit: design

devkit's repos run jj (Jujutsu) layered over git. git stays the
storage and the remote format (Spaces and GitHub see ordinary commits and branches); jj is how
agents and kit change history. This file is the design; the README has the short version, the
`jj` skill (`claude/skills/jj/SKILL.md`) what an agent needs while working.

## Why

The Scion ideas the README opens with, made cheaper by jj:

| Scion | with git | with jj |
|---|---|---|
| store the change; derive everything else | a branch is a moving pointer to commits; SHAs change on every rebase | a change has a stable id across rewrites; `jj evolog` keeps its history |
| no global merge lock | a conflicting rebase stops mid-way, leaving a half-rebased workspace | rebases always complete; conflicts are stored in the commit and fixed forward |
| short-lived changes, few refs | a branch per worktree (`worktree-<name>`), cleaned up by `kit tidy` | no branch per task: a workspace's `@` is the change; bookmarks only where a remote needs a name |
| cost scales with the change | staging, stash, amend, fixup are separate steps an agent can get wrong | the working copy is a commit; every command snapshots; `jj undo` reverts any step |

## Colocation

`kit jj adopt` runs `jj git init --colocate` in the main checkout: `.jj/` next to `.git/`, one
repo. It points `trunk()` at the integration bookmark (repo config; `kit main` and `kit epic` keep it there), tracks it on origin, and
keeps `.worktrees/` out of jj's snapshots (`.git/info/exclude`); nothing is written into the tree.
`jj git init` detaches git HEAD; kit reattaches it to the branch it was on. jj imports git refs on every command and exports its own, so git tools (status, diff, log,
`kit` itself) keep working and `git status` shows jj's working copy. A repo is jj-adopted iff
`<main checkout>/.jj` is a directory; the guard and kit decide that from the filesystem alone.

## A workspace per agent

Every agent works in a jj workspace, and kit has no other kind of checkout. "Workspace" is Claude Code's word
for one (`isolation: "worktree"`, `EnterWorktree`, the `WorktreeCreate` and `WorktreeRemove` hooks, which kit
answers), and it survives in the directory's name, `.worktrees/`. A repo that doesn't use jj is adopted when
it first needs a workspace; where it can't be (jj isn't installed, a rebase or merge is open in the main
checkout), the hook fails and says why. kit and Conch make workspaces with the same code (hut-core's
`jj::create_workspace`): `jj workspace add --colocate -r BASE --name <name> .worktrees/<name>`.
BASE is, after a fetch, local or origin's
integration branch, whichever contains the other (diverged: local). `-r` is always passed: without
it jj starts the workspace at the last immutable commit, which can be `root()`. The workspace is
a `.jj/` whose `repo` file points at the main checkout's `.jj/repo`, and a `.git` file, with
git HEAD detached at jj's `@-`, so that read-only git and Claude Code's isolation work there. Each workspace has its own working-copy
change (`<name>@` in `jj log`); nothing is shared but the repo, so parallel agents never touch the
same `@`. `jj undo` refuses operations from another workspace, so an agent's undo stays its own.

## Landing (`kit merge` in a jj workspace)

Changes that another workspace made and put a local bookmark on are parked (for a review, or for a
workspace of their own). If any is in the stack (`<target>..@`), nothing is rewritten: `kit merge` exits 3,
names the bookmarks and gives the `jj rebase` that moves your own changes off them; the stop hooks block once
with that, then leave the workspace with a note. `kit merge --parked` lands it all, for when the user wants
that. Who made a change is in jj's operation log: the workspace whose operation first gave it content. When
the log doesn't say (a change from a fetch, or an operation dropped by `jj op abandon`), or the workspace's own
changes lie under parked ones, the stack is held too, but no command to move off them is given, since that
could leave the workspace's own work behind. Bookmarks on changes the
workspace made itself, and its own `pr/<workspace>`, hold nothing.

1. **Name the work.** A non-empty `@` is landed too: it gets `-m` (or `<name>: uncommitted work`)
   if undescribed, then `jj new` leaves an empty `@` on top. Other undescribed changes in
   `trunk()..@-` become `<name>: work`.
2. **Rebase** `roots(<target>..@)` onto the target (the integration bookmark, or the workspace's
   land target: see below) with `--skip-emptied`, unless it
   is already an ancestor of `@-`. This never stops: conflicts land in the rebased changes.
3. **Driver-resolve.** jj doesn't run git merge drivers, so kit passes `kit-union-sorted` and
   `kit-regen` as jj merge tools (`--config merge-tools.…`, calling `kit merge-driver
   jj-union-sorted|jj-regen`) and resolves each conflicted path `.gitattributes` assigns one,
   oldest change first, with `jj resolve --tool kit-… -r CHANGE PATH` (the guard lets `kit-*`
   tools through). `kit-regen` keeps the target's side and records the command.
4. **Still conflicted:** kit stops with exit 1 and lists the changes and their paths. The agent
   fixes forward in its workspace (`jj new <change>`, edit the git-style markers, `jj squash -u`)
   and runs `kit merge` again. The bookmark hasn't moved, so there's nothing to clean up.
5. **Shape.** Each change lands as it is; empty ones with no description are dropped. The stack becomes one
   change only when asked (`--squash`, `-m`, `squash = true`) or on an epic with a tracker, where each commit
   would need an issue: then the message is `-m`, else the first subject plus a `- subject` line for each, and
   the Jira child key is checked or prefixed. Then the commands `kit-regen` recorded run, and
   the files they change are folded into the last change (`jj squash -u`).
6. **Advance** (`advance_with` in hut-core's land.rs): `jj bookmark move <target> --from OLD --to @-`,
   exported to git as the branch. OLD is the commit the stack was rebased onto and checked over; if the
   target has left it (someone outside the lock moved it), nothing moves and the landing starts again
   from step 2, at most 6 times. (`jj bookmark set` only warns when it moves a bookmark sideways, which
   drops commits.) If the main checkout's `default@` sat on the target's old tip
   (and its git HEAD names the target, or no branch), it (with any edits there) is rebased onto the
   new one; a conflict there is kept and reported. jj detaches the main checkout's git HEAD when it
   moves the bookmark HEAD named, so kit reattaches it to the target, in one step with checking that
   HEAD is still the new commit. A commit made there with plain git meanwhile is rebased onto the target and
   takes it along; one that conflicts stays beside it, with a note. A target the main checkout isn't on (a feature
   bookmark) moves alone; default@ and HEAD stay as they are. A git worktree that has the target checked out
   (an epic's) is fast-forwarded with it; edits there that the landing touches stop it first.
7. **Clean up**: the workspace is removed (`jj workspace forget` and the directory), unless
   `--keep` or the caller is inside it (then it goes at session end or with `kit prune`).

SubagentStop does this when an agent finishes: it blocks once if a pending change has no
description; if one still has none, the work stays in its workspace with a note, since nobody said it is
finished. Else it runs `kit merge`, blocking with kit's message if it fails. `kit land` runs the same `kit merge`; in a jj workspace it
doesn't retry a conflict (it is recorded in the changes) but returns the conflicted paths.

`kit push` pushes the integration bookmark; the epic flow's rules (main only by PR, Jira child
keys) are unchanged.

kit takes one lander per workspace: `kit merge` holds an exclusive `fcntl.flock` on
`<per-workspace git dir>/devkit/land.lock` from its first jj command to the end of clean-up. A second
`kit merge` of the same workspace (SubagentStop and Conch at once) prints `kit merge: another kit
merge is landing <name>; waiting` on stderr and waits up to 60 s. When it gets the lock it re-checks:
the work already landed (or the workspace was removed with it) gives `kit merge: nothing to merge
from <name>` and exit 0. Still locked after 60 s: exit 0 with the same line if nothing is pending
any more, else exit 1. Two landers never squash the same changes into divergent commits.

Landings from different workspaces take turns as well: one holds `<common git
dir>/devkit/landing.lock` from the rebase until the target has moved. The next prints `kit merge: another
landing is under way (<name>, pid N); waiting` and waits up to 60 s, then exits 1 (`rerun when it is
done`). The kernel drops both locks when their holder dies, so a crash leaves nothing to clean up; a holder
that hangs is named by its pid. `kit push`'s check and tidy's fast-forward take the same lock.

## Land target (a workspace that lands on another bookmark)

A jj workspace can land on a local bookmark other than the integration branch (a feature branch
picked in Conch, which shares this layout). The contract, which Conch relies on:

- **File.** `$(git -C <workspace> rev-parse --path-format=absolute --git-dir)/devkit/land-target`:
  the workspace's own git dir (`.git/workspaces/<name>/` of the main checkout), so it goes when the
  workspace goes. One line, a local bookmark name (trailing newline optional; only the first line
  counts, surrounding whitespace is stripped). Missing or empty: the target is the integration
  branch (`kit main`).
- **`kit merge --onto BOOKMARK [NAME]`** (also `--onto=BOOKMARK`) lands onto BOOKMARK and writes
  the file (before landing, so a rerun after a conflict keeps the target). Plain `kit merge` uses
  the file.
- **Missing bookmark.** A target that isn't a local bookmark exits 2 with one line on stderr
  (`kit merge: <name>'s land target X is not a local bookmark in <repo> (kit never creates one)`);
  nothing is written or moved. kit never creates bookmarks.
- **Landing** is the same steps against the target: rebase onto it, kit-* tool resolution, squash
  only if asked, the bookmark moved from the commit it was rebased onto; stdout says
  `merged <name> into <target> @ <sha>`. main doesn't move, so `after_main_moved` (derive, verify)
  is skipped, and the main checkout stays where it is. The epic flow's Jira prefixing applies only
  when the target is the integration (epic) branch.
- **Every check** measures the workspace against its own target and names it: SubagentStop/Stop
  (`landed <name>@ in X`; the session's pending list `<name>@ (N change(s) not in X)`), the
  worktree-remove hook, `kit prune`, `kit tidy` (merged / `--land`; shown as `<name>@ → X`),
  `kit list` (ahead/behind; `"target"` in `--json` rows) and the status line (`→ X`). A file naming
  a bookmark that doesn't exist makes the workspace count as unlanded (`land target X is not a
  bookmark`, measured against main), so it is never removed for want of a bookmark.

## Conflicts

Conflicts are data, not a stopped state. `jj log -r 'conflicts()'` lists conflicted changes and
their descendants. Markers use git style (`conflict-marker-style = "git"` in the agent scope
below), so agents see `<<<<<<<` / `=======` / `>>>>>>>` as they know them. `jj resolve --tool
:ours` / `:theirs` take a side without a tool (in a rebase, side 1 is the destination, side 2 the
change being rebased).

## Agent config

`kit install` writes `~/.config/jj/conf.d/devkit.toml`. Its agent scope,
`--when.environments = ["CLAUDECODE"]` (Claude Code sets it), sets `ui.editor = "false"` (an
editor fails at once instead of hanging), `ui.paginate = "never"` and
`ui.conflict-marker-style = "git"`. People's own sessions keep their settings.

## The guard

`kit hook guard` (hut-kit's hooks/guard.rs) decides from the command's directory (after `cd`, `git -C`,
`jj -R`) whether it is in a jj workspace: the nearest checkout upward has a `.jj` directory. In
a jj workspace or the main checkout of a jj repo it denies, each with the jj form:

- git writes: commit, add, rm, mv, restore, checkout, switch, reset, rebase, merge, cherry-pick,
  revert, stash (except list/show), branch create/delete/rename, am, pull, push, clean,
  update-ref, symbolic-ref writes, filter-branch/filter-repo, mergetool, worktree add/remove.
  Read-only git (status, diff, log, show, blame, rev-parse, ls-files, grep, describe, merge-base,
  cat-file, config --get, worktree list, branch listing) and fetch pass.
- jj that would open an editor or TUI (anywhere): describe/commit without `-m` (describe also
  takes `--stdin`), squash without `-m`/`-u`, split without `-m` or without paths, `-i`/
  `--interactive`/`--tool` on commit, squash, split, restore and absorb, `--editor`, diffedit,
  resolve without `--list` unless `--tool` is `:ours`, `:theirs` or `kit-*`, arrange, sparse edit,
  config edit.
- what kit owns: `jj git push` (→ `kit push`); bookmark set/move/create/delete/rename/forget/
  advance naming the integration or home bookmark (globs and `exact:`/`substring:`/`regex:`
  patterns count), or `move --from` / `advance` without names; `jj workspace add/forget/remove/
  rename`; `jj op restore/revert/abandon` (→ `jj undo`); `undo`/`redo --allow-cross-workspace`;
  `--ignore-immutable`; `jj git colocation enable/disable`.
- in the main checkout: `jj edit`, `jj next`/`prev`, and `jj new REV` for anything but main
  (`jj new`, `jj new main`, `jj new 'trunk()'`, `--no-edit` pass).

Detection is a few `stat`s; only a bookmark command asks git for the integration branch.

## Migration

- `kit jj adopt [PATH...|--all] [--dry-run]` adopts the named repos ahead of need (default: the current one;
  `--all`: every repo under ~/code with a `.devkit.toml`). It is idempotent and skips a repo
  mid-rebase or mid-merge. `kit jj status` shows which repos are adopted, their `trunk()` and
  jj workspaces.
- Git worktrees and branches from before: `kit merge` makes a temporary workspace on the branch and lands that
  as above (uncommitted work is committed first). When it lands, the worktree and the branch go; when it
  doesn't (a conflict, `[land] check`), the worktree is put back on its branch as it was. A branch checked out
  nowhere lands too, and keeps the workspace if it doesn't, since there is nowhere else to fix it. `kit list`,
  `kit prune` and `kit tidy` still see old git worktrees, so nobody's work is stranded.
- Submodules: a repo with `.gitmodules` is adopted; its gitlinks survive, and a new workspace has its
  submodules checked out with git, but jj ignores what is in them, and bumping a gitlink needs git (jj can't
  record one).
- Git hooks: jj runs none on its own commits (no pre-commit, commit-msg). `.githooks/pre-push`
  still runs on `kit push`, and the full checks run on main after landing, as before.
- Back out: land or remove the jj workspaces, `rm -rf .jj` in the main checkout and
  `git switch main` if HEAD is detached; git history is untouched, jj's change ids and op
  log go. Not `jj git colocation disable`: that moves `.git` into `.jj` and git stops working
  there (the guard denies it).
