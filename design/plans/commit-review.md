# Commit review: specs and build plan

Five features for repos with Git and jj, taken as ideas from JayJay (github.com/hewigovens/jayjay)
and built the Conch way. No JayJay code is copied and none of its crates is a dependency: its
README asks for Rust 1.100 or newer, `rust-toolchain.toml` pins 1.99.1, and the part we need is small.

| Slice | What you get |
|---|---|
| S1 | Review a commit hunk by hunk; marks and line notes survive rebases; agents read the notes from the CLI |
| S2 | "Since your last review", and the earlier versions of a commit |
| S3 | Split a commit, or move part of it, by hunk and by line |
| S4 | Pick sides in a conflict; choose between two versions of a commit |
| S5 | Go back to an earlier point in the undo list |

Build in this order. Each slice is useful alone and is one described change with its tests.

## Rules for every slice

- **Follow `design/source-control.html`.** It replaces the Changes panel. The UI says commit,
  branch, push, pull, undo. It never says change, bookmark, describe, operation, evolog, interdiff
  or divergent. Code and comments may use jj's terms.
- **That panel is about to be rebuilt.** Put new UI in modules of its own. In `changesPanel.js` add
  only menu items and calls, so they carry over. Don't rebuild the panel or move branches here.
- **Works without kit and without Claude.** Needs only Git and jj on the machine the folder is on.
- **Works over SSH.** Logic lives in `hut-core`. Each command is wired everywhere `jj_change` is:
  `worktrees.rs`, `lib.rs`, `web/dispatch.rs`, conch-server's handlers, `hut-proto` `api.rs` and
  `caps.rs` (read or mutation), and the demo backend (`design/app/jj.ts`). An older server without
  a command gives a plain message, never a broken view.
- **Reads never snapshot** (`--ignore-working-copy`; see the head of `changes.rs`). One exception,
  each time by the user's or agent's own act: opening or refreshing the review of the working copy,
  and `review status`/`notes` on `@`, record the files first, or they'd show an old version of them.
- **Writes** reuse `changes.rs`'s checks: change ids through `change_rev`, paths through
  `checked_fileset`, the change must be in this stack, immutable is jj's refusal, never
  `--ignore-immutable`. A write that depends on what was on screen carries the commit id it was
  drawn from, and is refused with "This commit changed; showing the new version" if it moved.
- **One user action is one step of Undo.** If jj needs several operations, either find a
  single-operation form or don't offer the action.
- **No agent control.** Nothing types into a terminal or drives an agent. `no_agent_control.rs` and
  `noAgentControl.test.js` stay green.
- Keyboard and screen reader access as in `a11y.js`; themes' variables only, no fixed colors.
- Plain Git repos keep today's behavior, including ⌘⇧Y.

## S1. Review marks and notes

**Store** (`hut-core/src/review.rs`). On the machine the repo is on, under the app dir
(`app_dir::under`), `reviews/<hash of the shared jj repo dir>/<change id>.json`. All checkouts of a
repo share it. Never inside the repo. Versioned format; unknown fields survive a rewrite; writes are
locked across processes and atomic (`atomic.rs`). An unreadable file is set aside and reported, not
overwritten.

**Hunk identity.** SHA-256 over a hunk's removed and added lines (exact text, side, missing final
newline) and up to 3 unchanged lines each side. No line numbers, no hunk index. A mark carries over
only if its fingerprint is unique in both the stored and the current diff. Otherwise the hunk is
unreviewed, shown as "Changed since review" when the file had marks. A reviewed hunk that vanished
makes its file "Changed since review" until the file is marked again. Binary files, renames without
edits and files too large to diff are marked whole, by content. So is text that isn't UTF-8, since
its lines can't be shown exactly. A file with hunks that is also renamed or changes its executable
bit has one more part to mark for that.

**Marks** have an owner, `you` or `agent`. An agent's mark never replaces or removes yours, and is
always labelled; it counts as progress ("2 of 4 reviewed (1 by an agent)"). Marking stores the reviewed commit id too, for S2.

**Notes** anchor to path, side, line, the line's text and nearby context. States: `open`;
`outdated` (the line or its surroundings changed); `lost` (the file is no longer in the commit);
`resolved` (with who resolved it). A note is never dropped because its anchor moved. You can edit,
delete and reopen notes.

**View.** "Review" on a commit opens an editor tab, `ui/src/commitReview.js` with its pure half in
`commitReviewModel.js`. Reuse `excerptView.js`, `gitHunks.js` and ⌘⇧Y's keys where the action is the
same. File list with progress ("2 of 4 reviewed"), mark by hunk or file, add a note on a changed
line, filter to what's left. The row in the panel shows progress and the count of open notes.
"Copy notes for Claude" copies a short prompt naming the CLI command; it sends nothing.
The working copy can be reviewed too; its marks and notes stay with that change once it is committed.

A mark or a note is no jj operation, so the status watch's token (`jjOp`) also carries the time the
store last changed: that is how a mark made from the CLI reaches an open review and the panel.

Marks and notes on the working copy go with their edits when those are committed in part or added to
another commit.

**CLI**, on the binary agents already have in a Conch shell (`ctl.rs`; local and SSH hosts):

    review status  [-r REV] [--json]            files, progress, the commit id read
    review notes   [-r REV] [--json] [--all]    open and outdated notes with file:line and text
    review resolve NOTE [-r REV]
    review note    --file P --line N [--side old|new] -m TEXT [-r REV] --commit ID
    review mark    --file P [--line N] [-r REV] --commit ID
    review unmark  [--file P] [-r REV]          only the agent's marks

REV defaults to `@` and must resolve to one mutable, non-divergent change. The CLI always writes as
`agent`. `--commit` is the id `status` printed; a mismatch exits non-zero and writes nothing.
Document it in the CLI's help and in a few lines of `kit/claude/skills/jj/SKILL.md`: how to work
through notes, and to mark only mechanical edits.

**Accept when:** marks and notes survive a rebase onto a moved main and a reworded commit; an edited
hunk alone loses its mark; two identical hunks never inherit each other's mark; two processes writing
at once lose nothing; it all works through conch-server.

## S2. Since your last review, and earlier versions

- **Since your last review.** When you marked something at commit A and it is now B, the review
  offers this toggle: `jj interdiff --from A --to B --git`, so a rebase alone shows nothing. If A is
  no longer in the repo, show the whole commit and say why. Only your marks set A, not the agent's.
  Its hunks are the difference between two versions, not the commit's own, so there a file is marked
  whole. Marking makes the current version the last reviewed; an open tab keeps comparing with A
  until the toggle is turned off, so the first mark doesn't end it.
- **Earlier versions**, in a commit's menu: `jj evolog`, newest first, with the time and what made
  it. Runs of file-edit snapshots are folded, except the version it is now, so the one before the
  last edit can be picked. Capped, with a "Show more". Pick one to see its difference from now.
- **Restore this version**, after a confirm: `jj restore --from OLD --into CHANGE`. That copies a
  whole tree, so with different parents it would also revert the commits below. Offer it only when
  the old and current parents have the same tree; otherwise it is disabled and says "The commits
  below have changed since this version". If the working copy would change on disk, the confirm says so.

**Accept when:** a pure rebase gives an empty "since" view; an edit shows only itself; restore is one
Undo; restore is refused when the parents' trees differ, with a test that would catch the revert.

## S3. Split and move by hunk and line

- "Split…" and "Move part of this to…" open a picker: files, then hunks, then lines, with
  checkboxes that show a partial state. Existing whole-file split and move stay and use the same picker.
- Extend `Action::Split` and `Action::Move` with an optional per-file selection of hunks and lines,
  plus the commit id it was drawn from. Old requests keep working.
- Apply through jj's diff editor hook with a non-interactive tool that Conch supplies for that one
  call by `--config`: write the chosen content to a private temp dir, let the tool copy it into
  `$right`, remove it after. No user config is touched and no window opens. Added, deleted and
  executable files, CRLF, no final newline, and odd file names must round-trip. Binary files,
  symlinks and renames are whole-file only.
- Choosing nothing or everything is refused with a reason.
- jj's split keeps the change id with the chosen part, which sits below, and gives the rest a new
  one. So marks and notes on lines that went to another commit are copied along (a split, a move, a
  squash). Both records keep them and name each other, so an Undo brings the first one back whole,
  and only the commit where the line still is shows it.
- Each split or move is tried first without taking effect (`--no-integrate-operation`). It is refused
  if the stack would add up to other files, or if it would leave a conflict that wasn't there: a line
  can build on another that stays behind.
- Copied files are whole-file only too, like renames, and so is any file of a merge.

**Accept when:** the final tree of the stack is byte for byte the same before and after any split or
move; two hunks of one file land in two commits; one line of a hunk can move; each is one Undo.

## S4. Conflicts, and two versions of a commit

- "Fix conflict" on a conflicted file opens a view: each conflict with both sides and the original,
  labelled by where they come from ("main", "Your commit: <title>"). Take either, both in either
  order, or the original, or edit the result. Next and previous; a count of what's left; reset one.
- Apply to the conflicted commit itself with `jj resolve -r CHANGE --tool <Conch's, by --config>
  PATH`, so commits above rebase, as one operation. Saving part way is allowed if jj keeps the rest
  as a conflict; if that can't be done safely, enable Save only when every conflict is settled.
- More than two sides, a binary file, or edit against delete: offer whole-side choices where jj
  can, otherwise "Open file" with today's hint.
- **Two versions of a commit** (jj: divergent). Replace the "in a terminal" refusal with a view that
  compares them (author, time, difference) and "Keep this one", which abandons the other by commit
  id after a confirm. If the other has commits on it or is another checkout's working copy, refuse
  and name it. No automatic merge of the two.
  It is also refused when the other is this checkout's working copy or has a branch on it, since
  dropping it would move those. When a commit gets two versions, so do the ones above it: choose from
  the top down, which the refusal says.
- Each file saves on its own, so each is one Undo. jj reads back what a part-way save leaves, and the
  save is refused if that isn't the same conflicts ("settle all of them in this file, then save").
  Text with lines like jj's own markers can be saved only once the whole file is settled.
- A text that isn't UTF-8 and a file over 2 MB are settled by side, like binary files.

**Accept when:** resolving in a lower commit clears it in those above; the text saved is exactly what
was shown; keeping a version never touches another checkout's work.

## S5. Go back to an earlier point

- In the Undo list (click its text at the panel's foot) each earlier step is "Go back to: …",
  `jj op restore OP`, after a confirm that lists what will be
  undone and says if files on disk will change.
- An operation restore covers the whole repo, every checkout included, so refuse when:
  - an operation after OP ran in another checkout (name it);
  - a push happened after OP (the design's rule: undo stops at a push);
  - the newest operation isn't the one the list was drawn from (refresh and ask again).
- Snapshot first, then check, as `undo` does, so unsaved-to-jj edits are recorded and can come back.
- Refuse too when another checkout was made or removed since, or this checkout's own step changed
  what another has open (rewriting a commit it stands on): the restore would change that checkout.
- jj has a step for its own push only. A push by git itself (kit's, or one in a terminal) shows as a
  remote branch moving, like a fetch. It counts as a push when a commit made in this repo became
  part of a remote branch. A fetch of others' commits doesn't.
- `jj_go_back_plan` is the confirm's list, and a mutation, since it records the files first. The
  restore names the plan's newest step. If another checkout's step lands between the check and the
  restore, the restore is undone and refused.
- The Undo list is the steps taken in this checkout through Conch (`branches::steps`), so OP is the
  operation a step ended at. The confirm names those steps, and also what a terminal did in between
  and file edits. Going back is a step itself.
- One Undo takes it back.

**Accept when:** each refusal has a test with two real workspaces; file edits made just before
going back can be recovered by Undo.

## Tests

Rust tests on real jj repos with `vcs::fixture`; `bun test` for the pure halves; e2e beside
`changesPanel.test.js`; the handler and capability tables' tests. Write the failing test first.
While building run only the narrowest suite; `kit verify` runs the full one after landing.

## Out of scope

The Source control panel's rebuild, pull requests, auto-fetch, moved-code detection, syntax-aware
diffs, an MCP server, AI commit messages, and the phone's layout (it must not break).
