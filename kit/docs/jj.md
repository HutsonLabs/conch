# jj in devkit: design

devkit is moving every repo from plain git to jj (Jujutsu) layered over git. git stays the
storage and the remote format (Spaces and GitHub see ordinary commits and branches); jj is how
agents and kit change history. This file is the design; the README has the short version, the
`jj` skill (`claude/skills/jj/SKILL.md`) what an agent needs while working.

## Why

The Scion ideas the README opens with, made cheaper by jj:

| Scion | git today | with jj |
|---|---|---|
| store the change; derive everything else | a branch is a moving pointer to commits; SHAs change on every rebase | a change has a stable id across rewrites; `jj evolog` keeps its history |
| no global merge lock | a conflicting rebase stops mid-way, leaving a half-rebased worktree | rebases always complete; conflicts are stored in the commit and fixed forward |
| short-lived changes, few refs | a branch per worktree (`worktree-<name>`), cleaned up by `kit tidy` | no branch per task: a workspace's `@` is the change; bookmarks only where a remote needs a name |
| cost scales with the change | staging, stash, amend, fixup are separate steps an agent can get wrong | the working copy is a commit; every command snapshots; `jj undo` reverts any step |

## Colocation

`kit jj adopt` runs `jj git init --colocate` in the main checkout: `.jj/` next to `.git/`, one
repo. It points `trunk()` at the integration bookmark (repo config), tracks it on origin, and
keeps `.worktrees/` out of jj's snapshots (`.git/info/exclude`); nothing is written into the tree.
`jj git init` detaches git HEAD; kit reattaches it to the branch it was on. jj imports git refs on every command and exports its own, so git tools (status, diff, log,
`kit` itself) keep working and `git status` shows jj's working copy. A repo is jj-adopted iff
`<main checkout>/.jj` is a directory; the guard and kit decide that from the filesystem alone.

## A workspace per agent

An agent's worktree is a jj workspace made with `jj workspace add --colocate -r BASE --name <name>
.worktrees/<name>`. BASE is chosen as for a git worktree: after a fetch, local or origin's
integration branch, whichever contains the other (diverged: local). `-r` is always passed: without
it jj starts the workspace at the last immutable commit, which can be `root()`. The workspace is
a `.jj/` whose `repo` file points at the main checkout's `.jj/repo`, and a `.git` file making it
a real git worktree, with git HEAD detached at jj's `@-`. Each workspace has its own working-copy
change (`<name>@` in `jj log`); nothing is shared but the repo, so parallel agents never touch the
same `@`. `jj undo` refuses operations from another workspace, so an agent's undo stays its own.

## Landing (`kit merge` in a jj workspace)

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
5. **Squash** the stack into `@-` (unless `squash = false`): with one change its description
   stays (or `-m` replaces it); with several, the first subject plus a `- subject` line for each.
   On an epic, the Jira child key is checked or prefixed as for git. Then the commands
   `kit-regen` recorded run, and the files they change are squashed in (`jj squash -u`).
6. **Advance** (`advance()` in hut-kit's core/jj.rs): `jj bookmark set <target> -r @-` (forward only),
   exported to git as the branch. If the main checkout's `default@` sat on the target's old tip
   (and its git HEAD names the target, or no branch), it (with any edits there) is rebased onto the
   new one; a conflict there is kept and reported. jj detaches the main checkout's git HEAD when it
   moves the bookmark HEAD named, so kit reattaches it with `git symbolic-ref HEAD
   refs/heads/<target>` once HEAD is the new commit. A target the main checkout isn't on (a feature
   bookmark) moves alone; default@ and HEAD stay as they are.
7. **Clean up**: the workspace is removed (`jj workspace forget` and the directory), unless
   `--keep` or the caller is inside it (then it goes at session end or with `kit prune`).

SubagentStop does this when an agent finishes: it blocks once if a pending change has no
description, then runs `kit merge` (`-m` from the reply's first line when nothing is described),
blocking with kit's message if it fails. `kit land` runs the same `kit merge`; in a jj workspace it
doesn't retry a conflict (it is recorded in the changes) but returns the conflicted paths.

`kit push` pushes the integration bookmark; the epic flow's rules (main only by PR, Jira child
keys) are unchanged.

kit takes one lander per workspace: `kit merge` holds an exclusive `fcntl.flock` on
`<per-worktree git dir>/devkit/land.lock` from its first jj command to the end of clean-up. A second
`kit merge` of the same workspace (SubagentStop and term.hut at once) prints `kit merge: another kit
merge is landing <name>; waiting` on stderr and waits up to 60 s. When it gets the lock it re-checks:
the work already landed (or the workspace was removed with it) gives `kit merge: nothing to merge
from <name>` and exit 0. Still locked after 60 s: exit 0 with the same line if nothing is pending
any more, else exit 1. Two landers never squash the same changes into divergent commits.

## Land target (a workspace that lands on another bookmark)

A jj workspace can land on a local bookmark other than the integration branch (a feature branch
picked in term.hut, which shares this layout). The contract, which term.hut relies on:

- **File.** `$(git -C <workspace> rev-parse --path-format=absolute --git-dir)/devkit/land-target`:
  the workspace's own git dir (`.git/worktrees/<name>/` of the main checkout), so it goes when the
  worktree goes. One line, a local bookmark name (trailing newline optional; only the first line
  counts, surrounding whitespace is stripped). Missing or empty: the target is the integration
  branch (`kit main`). Only jj workspaces read it; a git worktree that has one ignores it.
- **`kit merge --onto BOOKMARK [NAME]`** (also `--onto=BOOKMARK`) lands onto BOOKMARK and writes
  the file (before landing, so a rerun after a conflict keeps the target). Plain `kit merge` uses
  the file. `--onto` on a git worktree: exit 2.
- **Missing bookmark.** A target that isn't a local bookmark exits 2 with one line on stderr
  (`kit merge: <name>'s land target X is not a local bookmark in <repo> (kit never creates one)`);
  nothing is written or moved. kit never creates bookmarks.
- **Landing** is the same steps against the target: rebase onto it, kit-* tool resolution, squash
  per the repo's setting, `jj bookmark set <target>` (forward only); stdout says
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

- `kit jj adopt [PATH...|--all] [--dry-run]` adopts the named repos (default: the current one;
  `--all`: every repo under ~/code with a `.devkit.toml`). It is idempotent and skips a repo
  mid-rebase or mid-merge. `kit jj status` shows which repos are adopted, their `trunk()` and
  jj workspaces.
- Mixed mode: worktrees made before adoption are plain git worktrees (a `.git` file, no `.jj`).
  They keep the git rules and land with `kit merge` as before (git rebase, or a merge commit for
  published history), except the last step: main moves through jj's `advance()` (bookmark set,
  `default@` rebased, HEAD reattached), since a git fast-forward would leave jj a stray copy of the
  main checkout's edits. New worktrees are jj workspaces. The
  guard looks at the nearest checkout, so both kinds coexist in one repo until the old ones land.
- Submodules: a repo with `.gitmodules` is adopted; its gitlinks survive, but jj ignores
  submodule checkouts. A new workspace starts with empty submodule directories (`git submodule
  update --init` there), and bumping a gitlink needs git (jj can't record one).
- Git hooks: jj runs none on its own commits (no pre-commit, commit-msg). `.githooks/pre-push`
  still runs on `kit push`, and the full checks run on main after landing, as before.
- Back out: land or remove the jj workspaces, `rm -rf .jj` in the main checkout and
  `git switch main` if HEAD is detached; git history is untouched, jj's change ids and op
  log go. Not `jj git colocation disable`: that moves `.git` into `.jj` and git stops working
  there (the guard denies it).
