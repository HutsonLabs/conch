# Git Integration — Architecture & Gap Report (2026-08-07)

Produced by a code-review sweep of the git integration. Line references are as
of commit 9ffb193 (v26.8.21). Companion report:
`2026-08-07-file-explorer-review.md`.

## Architecture summary

**No git library.** Everything shells out to the `git` CLI.
`src-tauri/Cargo.toml` has no `git2`/`gitoxide` dependency (deps list at
`src-tauri/Cargo.toml:9-42`).

### Backend — all git logic lives in one file

`src-tauri/src/worktrees.rs` (1083 lines) is the entire git layer. `ide.rs`
and `workspace.rs` contain zero git references.

- `sq()` `worktrees.rs:153` — POSIX shell quoting for the remote arm.
- `git_raw()` `worktrees.rs:160-190` — the single seam: `conn: None` →
  `std::process::Command::new("git").arg("-C")…`; `conn: Some` → the same argv
  re-serialized as `git -C '<path>' '<arg>'…` over an SSH `exec` (`mgr.exec`).
  Both feed the same parsers.
- `git_out()` `worktrees.rs:194` — stdout on success, trimmed stderr as `Err`.

Tauri commands (all `#[tauri::command(async)]`, registered at
`main.rs:2239-2253`, mirrored for the serve-web WS bridge at
`web/dispatch.rs:257-320`):

| command | git invoked | line |
|---|---|---|
| `git_status` | `rev-parse --abbrev-ref HEAD` + `status --porcelain` | `worktrees.rs:210-227` |
| `git_changed_files` | `status --porcelain` | `worktrees.rs:246-278` |
| `git_diff_stat` | `diff --numstat HEAD`, `ls-files --others --exclude-standard`, then `diff --no-index --numstat -- /dev/null <f>` per untracked file (cap 64) | `worktrees.rs:326-362` |
| `git_file_diff` | `diff --cached -- <f>` / `diff -- <f>` / `--no-index` fallback | `worktrees.rs:369-389` |
| `git_stage` | `add -- <f>` | `worktrees.rs:393` |
| `git_unstage` | `restore --staged --` then fallback `rm -r --cached` | `worktrees.rs:405-415` |
| `git_discard` | `restore -- <f>` | `worktrees.rs:421` |
| `git_commit` | `commit -m <msg>` | `worktrees.rs:432` |
| `git_push` | `push` → `push -u origin <b>` → protected-branch fallback `push origin HEAD:refs/heads/push/<b>-<sha>` | `worktrees.rs:450-484` |
| `git_pull` | `pull --ff-only` | `worktrees.rs:490-496` |
| `git_branches` | `branch --list --format=%(refname:short)` (local only) | `worktrees.rs:660-677` |
| `git_checkout` | `checkout <branch>` | `worktrees.rs:682-689` |
| `git_commit_message` / `_cancel` | `diff --cached` (+`--stat` if >60KB) + `log --oneline -15`, piped to headless `claude -p --model haiku`, streamed to the UI as `git://draft` events | `worktrees.rs:538-656` |
| `create_worktree` | `rev-parse --verify` + `worktree add -b hut/<slug> <dir> HEAD` | `worktrees.rs:96-149` |
| `list_worktrees` / `watch_worktrees` / `unwatch_worktrees` | **filesystem scan of `<repo>/.claude/worktrees`, not `git worktree list`** | `worktrees.rs:38-64`, `698-856` |

Two more git shell-outs outside that file:

- `main.rs:530-541` — `session_info` runs `lsof` then
  `git rev-parse --abbrev-ref HEAD` for the titlebar when no anchor is set.
- `main.rs:656-678` `git_ignored()` — batched `check-ignore --stdin -z` per
  directory listing, so the tree greys out ignored files. Remote equivalent:
  `ssh.rs:806-825` (`git -C <dir> check-ignore -z`).

### Frontend

- `ui/src/tree.js:66-447` — the whole "git view": status maps
  (`gitFiles`/`gitDirs`/`gitEntries`/`gitStats`/`gitDirStats`),
  `refreshGitStatus()` (`tree.js:98-147`), tree-row decoration
  `decorateItem()` (`:154-171`), staged/changes sections `renderGitView()`
  (`:262-281`), row actions `gitRow()` (`:227-257`), commit box
  `initCommitBox()` (`:363-447`), toolbar wiring + pull + stage-all
  (`:925-964`).
- `ui/src/titlebar.js:80-185` — branch chip, `+N −M` churn readout,
  branch-switch menu (`openBranchMenu`, `:152-185`).
- `ui/src/anchors.js:53-54, 225-306, 675-691` — per-anchor branch/dirty chip,
  `worktree://changed` reconcile into child anchors.
- `ui/src/editor.js:990-1011` — read-only diff tabs (`openDiffInEditor`),
  rendered by `ui/src/diff.js:78-92` `renderUnifiedDiff` (plain divs, strips
  `diff --git`/`index`/`+++` noise).
- `ui/src/claude.js:2121-2175` — "background agent" flow: `create_worktree` →
  child anchor → session in the worktree.
- Markup/CSS: `ui/index.html:2049` (`#status-git`), `:2119-2136`
  (`#git-toggle`, `#git-stage-all`, `#git-pull`, `#git-root`, `#git-commit`,
  `#git-draft`, `#git-commit-btn`, `#git-push-btn`).

### How state reaches the frontend

Almost entirely **pull-based polling**; only two git-related pushes exist.

- **Timer A — titlebar, 3 s** `titlebar.js:354-356`: `git_status` +
  `git_diff_stat` in parallel, skipped when `document.hidden`, plus a
  `visibilitychange` catch-up (`:357-359`).
- **Timer B — sidebar, 4 s** `tree.js:970-973`: `git_changed_files` +
  `git_diff_stat`, gated on `!document.hidden && files panel open`.
- **File watcher (indirect)** `tree.js:981-998`: `fs://changed` → 250 ms
  debounce → `refreshGitStatus()`. Backend watcher at `main.rs:704-742`
  **filters out `.git` and `node_modules`** (`main.rs:717-720`), so index/HEAD
  changes never generate an event — only worktree file writes do.
- **Push events:** `worktree://changed` (`worktrees.rs:712-722`, from a
  `notify` watch on `.claude/worktrees` with re-arm + dedupe logic) and
  `git://draft` (commit-message token stream, `worktrees.rs:610-654` →
  `tree.js:366-378`).
- Explicit invalidation is `gitFingerprint = ""` followed by
  `refreshGitStatus()` after every mutation
  (`tree.js:181-182, 198-199, 405-406, 935-936, 961-962`).

## Capability checklist

**Present**

- Status letters M/A/D/R/U on file-tree rows + rolled-up `+N/−M` churn badges
  on collapsed dirs (`tree.js:83-96, 154-171`)
- Dedicated changed-files sidebar view with staged/changes sections
  (`tree.js:262-281`)
- Branch name + dirty dot per workspace chip (`anchors.js:238-243`); branch +
  `+N −M` in titlebar (`titlebar.js:80-93`)
- Branch switching via titlebar menu, local branches only
  (`titlebar.js:152-185`)
- Per-file diff viewing in a read-only editor tab (`tree.js:214-222` →
  `editor.js:1002`)
- Stage / unstage / stage-all / discard (with trash for untracked)
  (`tree.js:246-251, 187-210, 942-944`)
- Commit from the UI, ⌘↵ shortcut, AI-drafted commit message streamed live
  (`tree.js:381-428`)
- Push (with no-upstream and protected-branch fallbacks, PR URL extraction)
  and ff-only pull (`worktrees.rs:450-496`)
- Worktree creation for background agents + auto-follow of Claude's worktrees
  as nested anchors (`worktrees.rs:96-149, 698-848`; `anchors.js:256-306`)
- Full remote/SSH parity for every `git_*` command except worktrees
- gitignore-aware file tree (`main.rs:656-678`)

**Absent**

- Editor **gutter change markers** — nothing anywhere; the vendored
  CodeMirror bundle "has no gutter API" (`editor.js:90-91`), diagnostics use a
  hand-positioned overlay
- **Blame** — zero occurrences repo-wide
- **Log / history / commit browsing** — `log` is used only to prime the AI
  draft prompt (`worktrees.rs:555`)
- **Stash** — none
- **Conflict handling / merge UI / resolve actions** — none
- Hunk- or line-level staging/discard (whole-file only)
- Amend, revert, reset, cherry-pick, rebase, merge, tag
- Branch create/delete/rename; remote branch listing; ahead/behind vs
  upstream; fetch
- Git status badges on **editor tabs** (`tabstrip.js` has no git reference)
- Side-by-side diff, syntax-highlighted diff, intra-line word diff,
  live-refreshing diff tabs
- `git worktree list`/`remove`/`prune` — worktrees are discovered by directory
  scan only
- Submodule awareness; sparse-checkout; LFS
- Any test coverage for git parsing (`ui/test/` has no git test;
  `worktrees.rs`'s only tests cover the notify watcher, `:862-1083`)

## Weaknesses and gaps (with evidence)

### Correctness

1. **Porcelain paths are never unquoted.** `git status --porcelain` emits
   `"src/naïve file.rs"` (quoted + C-escaped) whenever `core.quotePath` is on
   (the default) or a name contains spaces/quotes. `worktrees.rs:253-277`
   splits on raw bytes and never strips quotes or unescapes, and `-z` is not
   used. Result: files with non-ASCII or special characters get a bogus
   rel-path, so their tree badge never matches, and stage/discard on that row
   passes a quoted pathspec to `git add`.
2. **Rename parsing is naive.** `rest[1..].rsplit(" -> ").next()`
   (`worktrees.rs:259`) breaks on any filename literally containing ` -> `,
   and on quoted rename pairs.
3. **Merge conflicts are silently rendered as ordinary modifications.**
   `status_letter` maps `b'U' => "M"` (`worktrees.rs:232`) and the combined
   match (`:260-266`) has no `"UU"`/`"AA"`/`"DU"` arm, so a conflicted file
   shows as a plain "M" in both sections. The stage button then runs
   `git add`, marking it resolved with conflict markers still in the file.
   There is no conflict indicator, no "ours/theirs", no abort/continue.
4. **Draft watchdog can kill an unrelated draft.** `worktrees.rs:604-612`
   sleeps 90 s then checks only `DRAFT_CHILD.lock().is_some()` — not that the
   child is *the same* one. Draft A finishes at t=5 s, draft B starts at
   t=30 s, A's watchdog fires at t=90 s and kills B, emitting a bogus
   `"timeout"`. `DRAFT_CHILD` is also a single global static (`:501`), so
   under `serve-web` one browser's draft cancels another's.
5. **Refresh races.** `refreshGitStatus` (`tree.js:98-147`) has no in-flight
   guard or sequence token; the 4 s timer, the 250 ms fs-watcher flush, and
   every post-action forced refresh can overlap, and the fingerprint is
   assigned *after* the awaits (`:127-129`), so a slow earlier response can
   overwrite a newer one and then latch its own fingerprint, freezing the view
   until the next real change.
6. **Errors are swallowed into "clean".** `tree.js:117-118`
   `.catch(() => [])` / `.catch(() => null)`; `git_status` treats any failure
   as "no branch / not dirty" (`worktrees.rs:218-225`). A broken repo, a `git`
   not on PATH, or an interrupted rebase all render as "no changes" with no
   signal.
7. **`.git` is filtered out of the watcher** (`main.rs:717-720`), so HEAD
   moves, index changes, and commits made in the terminal are invisible to the
   event path — this is *why* the timers exist. A `git commit` from the shell
   leaves the sidebar showing stale staged entries for up to 4 s and the
   branch chip stale for up to 3 s (indefinitely if the window is hidden).

### Performance

8. **Duplicated, uncoordinated polling.** Titlebar (3 s) and tree (4 s) each
   independently call `git_diff_stat`, and `git_status` re-runs
   `status --porcelain` that `git_changed_files` already ran. A steady-state
   tick costs roughly: `rev-parse`, `status --porcelain` ×2,
   `diff --numstat HEAD` ×2, `ls-files --others` ×2 ≈ **7 processes every
   ~3 s per active repo**, with no shared cache or single-flight.
   `git status --porcelain=v2 --branch` would return branch + ahead/behind +
   status in one call.
9. **Untracked files cost one subprocess each.** `worktrees.rs:342-349` runs
   `diff --no-index --numstat -- /dev/null <file>` per untracked file, up to
   64, **on every poll tick** and **twice per tick** (both pollers). On a
   remote anchor each is a separate SSH exec channel — up to 128 round-trips
   every few seconds after e.g. an unpacked build directory appears.
10. **The 64-file cap silently lies.** `MAX_UNTRACKED` (`worktrees.rs:331`)
    truncates totals with no indication in the payload, so `+N −M` and dir
    roll-ups quietly under-report.
11. **No `--no-optional-locks` / `GIT_OPTIONAL_LOCKS=0`.** Every polled
    `git status` refreshes and rewrites the index. Two pollers doing this
    every 3-4 s contend with `index.lock` from the user's terminal git and
    from Claude's own git calls in the same repo — a classic source of
    spurious "Unable to create index.lock" failures.
12. **Blocking subprocesses on runtime threads with no timeouts.** All calls
    use blocking `Command::output()` inside `#[tauri::command(async)]`
    (`worktrees.rs:168-178`). `git_push`/`git_pull` are network operations
    with no timeout and no `GIT_TERMINAL_PROMPT=0`/`GIT_ASKPASS` — a
    credential prompt or a hung remote parks a runtime worker indefinitely,
    with only a spinner in the UI.
13. **Per-refresh main-thread cost.** `tree.js:126`
    `JSON.stringify(entries) + statFp` serializes the whole change set twice
    every tick; `tree.js:145` re-walks and re-decorates **every** `.tree-item`
    in the DOM on any change; `rollUpDirStats` (`:83-96`) rebuilds all
    ancestor sums from scratch.
14. **`refreshGit` fan-out on startup.** `anchors.js:686-688` fires a
    `git_status` (2 processes, or 2 SSH round-trips) for every anchor in the
    list, unthrottled.
15. **No debounce/backoff on the poll itself** — only the fs-watcher path is
    debounced (`tree.js:984`, 250 ms). During a rebase or a large checkout,
    the timers keep firing full status+numstat scans against a repo
    mid-mutation.

### Feature/design gaps

16. **Worktrees are discovered by `readdir`, not by git** (`worktrees.rs:38-53`).
    Real worktrees created outside `.claude/worktrees` are invisible, and
    there is no `git worktree remove`/`prune` — pruning only drops the
    *anchor* (`anchors.js:263-276`), leaving registered worktrees in
    `.git/worktrees` and orphaned `hut/*` branches forever.
17. **Protected-branch detection is string matching** on
    `"protected"`/`"gh006"` (`worktrees.rs:467-468`) — locale- and
    host-wording dependent.
18. **`git_unstage` fallback masks real errors**: any `restore --staged`
    failure falls through to `rm -r --cached` (`worktrees.rs:412-414`), which
    for a non-empty-HEAD repo could untrack a file rather than unstage it.
19. **Diff tabs are static snapshots** — `openDiffInEditor`
    (`editor.js:1002-1011`) only re-renders when the row is clicked again;
    nothing subscribes the open diff tab to `refreshGitStatus`. Diffs are also
    unhighlighted plain text with no hunk actions.
20. **Branch menu is local-only, unfiltered, no create**
    (`titlebar.js:160-184`) — unusable on a repo with hundreds of branches; a
    failed checkout dumps raw git stderr into the menu (`:176-180`).
21. **Commit hooks/GPG:** `commit -m` (`worktrees.rs:438`) runs hooks with no
    stdin and no streamed output; a failing pre-commit hook or a GPG
    passphrase prompt surfaces only as a truncated one-line toast
    (`tree.js:400-402`).
22. **Zero test coverage of the parsers** — `status_letter`, the porcelain
    split, `numstat_path`, and `parse_numstat` are pure functions with no unit
    tests, while the only tests in the file exercise the notify watcher.
