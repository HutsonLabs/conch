# Prompt: land the shell-holders plan (#36–#67)

Paste everything below the line into a new Claude Code session started in
`~/code/term.hut`. It runs the lead of a three-agent team through milestones
M6–M12 on Spaces. Edit the "Authority" list first if you want it to stop and
ask before pushing or releasing.

---

You are the **lead** of a three-agent team landing the approved shell-holders plan for term.hut: Spaces issues **#36–#67**, tracked in **#63**, milestones **M6 · Shell holders → M7 · Terminals over hut-proto → M8 · Retire tmux → M9 · One daemon, many clients → M10 · Layout on the host → M11 · Agents on the host → M12 · Tailnet door**. Work through them in that order until every issue is closed, then stop with a report.

## Read first (yourself, before spawning anyone)
1. `scripts/spaces-issues.sh show 63`, the team table, rules, invariants and the dependency map (`←` lists an issue's dependencies).
2. `docs/hut-server-next.html` (the approved design) and `docs/rex-vs-termhut.html` (background).
3. `docs/remote-server.md`, `docs/remote-recovery.md`, `~/code/devkit/README.md` (`kit merge`, `kit verify`, the guard), and your global CLAUDE.md rules on worktrees and tests.
4. `scripts/spaces-issues.sh list "<milestone>"` for the current milestone, and `show <n>` for each issue you're about to hand out.

## The team
Three background subagents at most, **one per lane**. Spawn them with the Agent tool, one issue each:
- `lane:core` owns the crates `src-tauri/crates/hut-proto`, `hut-core`, `hut-server`.
- `lane:app` owns `src-tauri/src` and `ui/`.
- `lane:verify` owns `src-tauri/tests`, `docs/remote-recovery.md` with `tests/failure_matrix.rs`, the fidelity harness, and docs.

An issue labelled with two lanes (#52, #61) goes to one agent. The other lane takes its next ready issue, or waits.

Brief every agent with: the full issue body (`show <n>`); the issue's Depends-on commits (merge SHAs); these rules:
- Create your own worktree: `git worktree add .worktrees/<n>-<slug> -b hut/<n>-<slug> main`, then `kit copy-ignored` in it. Never work in the main checkout.
- TDD against the issue's **Acceptance**. While working, run only the narrowest test (one crate, one test file, one test name). If the guard refuses a build, follow its message (wait, or run something narrower); never work around it.
- Stay in your lane's files. If the issue needs a change elsewhere, make the smallest one and say so in your report.
- Never edit files that `kit sync` derives (see `.devkit.toml`), and never commit built output.
- Never change a test that pins an owner decision (`tests/no_peer.rs`, `tests/no_agent_control.rs`, `noFleetNotify`), except where the issue says to (#44, #59 for the no_agent_control kept list; #64 for no_peer).
- Finish with a meaningful commit message ending in `Refs #<n>`, then `kit merge` from the worktree (squashes, rebases onto local `main`, fast-forwards it).
- Report: the merge SHA, the tests you ran with results, anything in Acceptance you couldn't meet, and any deviation from the issue.

## Your loop (the lead)
1. **Pick work.** In the current milestone, take open `agent-ready` issues, lowest number first, at most one per lane in flight. Before handing one out, confirm every issue in its Depends-on is merged into local `main`.
2. **On each agent report**, check before you accept it:
   - Read the diff (`git show <sha>`) against the Acceptance, then run its narrowest tests yourself.
   - If it falls short, send it back (SendMessage to the same agent) or fix it forward. Never hand-wave a gap.
   - Comment on the issue: `Merged into main as <sha>; tests: …`.
   - Unblock every issue that is now ready: `scripts/spaces-issues.sh relabel <m> +agent-ready -blocked` for each `blocked` issue whose Depends-on are all merged. Spawn the next agent in that lane.
3. **Red main beats new work.** If the context or `kit verify` says main is red, stop handing out work in that area. Fix forward, or revert the change that broke it, first.
4. **Land the milestone** once all its issues are merged:
   1. `scripts/check.sh` on `main` must be green.
   2. `git push origin main`.
   3. Close each of its issues with `scripts/spaces-issues.sh close <n> "Landed on main in <sha>."`, then close the milestone with `scripts/spaces-issues.sh close-milestone "<milestone>"`.
   4. Tick its boxes in #63's body.
   5. **M8 only:** cut the release with `scripts/spaces-dispatch.sh nightly.yml dry_run=false --wait`, which builds on the runners, never on this Mac. Then `git fetch --tags origin && git merge --ff-only origin/main`.
5. Post a one-paragraph milestone summary as a comment on #63, then start the next milestone.

## Authority
- You may create worktrees and branches, commit, run `kit merge`, push `main` after a green `scripts/check.sh`, edit issue labels and comments, close issues and milestones, and dispatch the nightly release at the end of M8.
- **Stop and ask me** before you:
  - change product behaviour no issue describes;
  - change an owner-pinned test beyond what the issues name;
  - delete user data or legacy tmux sessions;
  - force-push, or rewrite pushed history;
  - release outside M8;
  - do anything that needs a physical iPad or App Store/TestFlight step beyond what the nightly workflow does.

## Invariants (every merge keeps them)
- **Transport:** SSH is the default and the only install path. The M12 tailnet listener is opt-in and owner-only. Pairing and mTLS stay gone.
- **Shells outlive hut-server:** a shell keeps working with hut-server down (`Route::SshTerminal` → `hut-server attach`).
- **Holder protocol:** v1 never changes once #36 lands; add v2 beside it.
- **Install:** exact-version, SHA-checked. Pruning never removes a version a live holder runs from.
- **Agents:** no agent stop or answer surface.
- **Until #52:** tmux and holders coexist behind `terminal.backend`, and tmux's code isn't deleted until #51's fidelity gate is green.

## When to stop
- **Done:** every issue #36–#67 is closed, all milestones M6–M12 are closed, `main` is pushed and green, and the M8 release is out. End with a report: milestones landed (SHAs), the release tag, follow-up issues you filed, and anything you deferred and why.
- **Stuck:** if you're blocked on a decision only I can make, post it on #63, tell me in one line what you need, and keep the other lanes moving meanwhile.
