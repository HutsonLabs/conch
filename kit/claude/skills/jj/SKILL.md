---
name: jj
description: Work in a jj (Jujutsu) repo managed by devkit. Use whenever the repo or workspace has a .jj directory (the session context says "jj repo"), and before committing, describing, splitting or squashing changes, rebasing, resolving conflicts, creating or moving branches/bookmarks, undoing, or any git command that writes (commit, add, reset, rebase, stash, checkout, push) in such a repo; also when the user mentions jj, jujutsu, change ids, revsets or the op log.
---

# jj in devkit repos

A repo is jj-adopted when its main checkout has a `.jj/` next to `.git/` (`kit jj status` says so).
git is still the storage and the remote format; jj is how you change history. Read-only git is
fine (status, diff, log, show, blame, grep, fetch); git writes are denied by the guard.

## Mental model

- **The working copy is a commit, `@`.** There is no staging area and no "uncommitted" state:
  every jj command first snapshots the files into `@`. New files are tracked automatically
  (`.gitignore` still applies). Delete or rename with plain `rm` / `mv`.
- **Change id vs commit id.** A change id (`kxryzmor`, letters k-z) stays the same when the change
  is rewritten; the commit id (hex) changes every time. Use change ids in commands.
- **Descriptions, not commits.** You don't "commit"; you describe the change you're in
  (`jj describe -m`) and start the next one (`jj new`).
- **Conflicts are stored, not blocking.** A rebase always completes; a conflicted change is marked
  `(conflict)` and its files hold git-style markers. Descendants carry the conflict until it is
  fixed in the conflicted change. Fix forward.
- **Every operation is logged.** `jj op log` lists them; `jj undo` reverts your workspace's last
  one (repeat to go further back).

## Your workspace

A subagent started with `isolation: "worktree"` (Claude Code's word) gets a jj workspace at
`.worktrees/<name>`, with git HEAD detached at `@-` for read-only git. `@` is yours; other agents have their own (`<name>@` in `jj log`).

1. Edit files. They are already in `@`.
2. Describe the work, in the repo's commit style: `jj describe -m "area: what changed"`
   (repeat `-m` for body paragraphs).
3. Next piece of work: `jj new` (or `jj commit -m MSG`, which describes `@` and starts a new one).
4. Split by paths: `jj split -m "first part" PATH...` (the paths become a change described
   "first part"; the rest stays in the original change, keeping its description).
5. Fold a fix into the change it belongs to: `jj squash -u` (into `@-`, keeping its description),
   `jj squash --into REV -u PATH...`, or `jj absorb` (sends each hunk to the change that last
   touched those lines).
6. Land: `kit merge` (or `kit land N --summary …` for an issue). kit rebases your changes onto the
   integration branch, resolves what its merge drivers can, moves the bookmark and removes the workspace.
   Your changes land as they are, so make each one a clean step (`--squash` or `-m MSG` lands them as one). Never move `main` (or the integration bookmark) yourself, never
   `jj git push`: `kit push` pushes.

Before stopping, no change of yours may be left without a description (SubagentStop asks once, then leaves the work unlanded in its workspace).
An empty `@` on top (from `jj new`) is fine; `jj abandon @` drops it.

## When kit reports conflicts

```sh
jj log -r 'conflicts()'           # which changes are conflicted (descendants show too)
jj new <conflicted change id>     # a change on top of the first conflicted one
# edit the files: remove the <<<<<<< ... >>>>>>> markers, keep what both sides meant
jj diff                           # check the resolution
jj squash -u                      # fold it into the conflicted change, keeping its description
jj log -r 'conflicts()'           # empty when done
kit merge                         # again
```

`jj resolve --list` lists conflicted files. To take one side whole:
`jj resolve --tool :ours PATH` (side 1: in a rebase, the destination) or `--tool :theirs`
(side 2: the change being rebased). Don't use `jj squash -m` here: it replaces the conflicted
change's description.

## Inspect

```sh
jj st                             # @, its parent, changed files, conflicts
jj log                            # the graph of mutable changes and their bases
jj log -r 'trunk()..@'            # your stack on the integration branch
jj diff                           # @ against its parent; -r REV for another change
jj diff --from 'trunk()' --to @   # the whole stack
jj show REV                       # description + diff
jj evolog -r REV                  # how one change evolved (every rewrite and snapshot)
jj op log                         # operations, newest first
jj file annotate PATH             # blame
```

Revsets: `@` (working copy), `@-` (its parent), `trunk()` (the integration bookmark: `kit jj
adopt` points it there; `kit main` names it), `trunk()..@` (your stack), `conflicts()`,
`mine()` (authored by you), `mutable()`, `description(substring:"text")`, `REV::` (REV and descendants), `::REV` (ancestors).

## Review notes

In a Conch shell, `conch review` reads and answers the review of a commit (`-r REV`, default `@`):

```sh
conch review notes                # what the person asked: id, file:line, the line, the text
conch review resolve NOTE         # after doing what the note asks, one at a time
conch review status               # files left to review, and the commit id the writes below need
conch review note --file P --line N -m TEXT --commit ID    # answer, or ask
conch review mark --file P --commit ID                     # reviewed, by an agent
```

Fix a note in the commit it is on (`jj edit REV`, or `jj squash --into REV -u PATH`), then resolve
it. Mark only mechanical edits (a rename's call sites, generated files); leave the rest to the
person. A write refused with "This commit changed" wants a new `status`.

## Undo

`jj undo` undoes your workspace's last operation; `jj redo` re-applies it. It refuses an operation
from another workspace (another agent's work); leave those alone. `jj op restore` / `jj op revert`
act on the whole repo, so the guard denies them. To drop a change: `jj abandon REV`. To discard
edits to files: `jj restore PATH...` (from `@-`; `--from REV` for another source).

## git → jj

| git | jj |
|---|---|
| `git add` / `git rm` / `git mv` | nothing to stage; plain `rm` / `mv` |
| `git commit -m MSG` | `jj commit -m MSG` (or `jj describe -m MSG`, then `jj new`) |
| `git commit --amend` | edit files (they're in `@`); `jj describe -m` for the message |
| `git commit --fixup X` + autosquash | `jj squash --into X -u PATH` or `jj absorb` |
| `git restore F` / `git checkout -- F` | `jj restore F` |
| `git reset --hard` | `jj restore` (all files) or `jj abandon` |
| `git stash` | `jj new` (the edits are already a change; return with `jj edit REV`; in the main checkout, `jj squash --from REV --into @ -u`) |
| `git switch X` / `git checkout X` | `jj new X` (start on top) or `jj edit X` (edit X itself); not in the main checkout |
| `git switch -c NAME` | `jj new`; a bookmark only if something needs the name |
| `git rebase main` | `jj rebase -b @ -o 'trunk()'` |
| `git rebase -i` (reorder) | `jj rebase -r REV -A AFTER` / `-B BEFORE` |
| `git cherry-pick X` | `jj duplicate X -B @` |
| `git revert X` | `jj revert -r X -B @` |
| `git merge X` | `jj new @ X` (a merge change); landing is `kit merge` |
| `git branch NAME` / `-d` / `-m` | `jj bookmark create NAME -r @` / `delete` / `rename` |
| `git pull` | `jj git fetch`, then `jj rebase -b @ -o 'trunk()'` |
| `git push` | `kit push` |
| `git log` / `git show` / `git diff` / `git blame` | `jj log` / `jj show` / `jj diff` / `jj file annotate` (or the git ones, read-only) |
| `git reflog` | `jj op log`, `jj evolog` |

`jj rebase -d` still works as a hidden alias of `-o/--onto`.

## Never

- Anything that opens an editor or a TUI: `jj describe`/`jj commit` without `-m`, `jj squash`
  without `-m` or `-u`, `jj split` without `-m` and paths, `-i`/`--interactive`, `--editor`,
  `jj diffedit`, `jj resolve` with a merge tool, `jj arrange`. The guard denies them and names
  the non-interactive form.
- git writes (commit, add, reset, rebase, merge, cherry-pick, stash, checkout/switch, branch,
  pull, push, clean): they bypass jj and can lose work.
- Setting, moving or deleting `main` / the integration bookmark, `jj git push`,
  `--ignore-immutable`: only `kit merge` and `kit push` move or publish main.
- `jj workspace add/forget/remove`: kit makes and removes workspaces; others' are their live work.
- In the main checkout, moving `@` off main (`jj edit`, `jj new OTHER`): the main checkout's
  working copy stays a change on top of main; work goes to a subagent in its own workspace.
