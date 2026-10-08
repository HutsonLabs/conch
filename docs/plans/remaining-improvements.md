Land the remaining six improvements from docs/mockups/improvements/index.html — #2 command blocks, #3 agent change review, #6 local history, #7 remote ports, #8 multibuffer search, #9 run/test gutter — with a team of worktree agents, then cut ONE release. #1, #4, #5 and #10 already shipped in 26.10.4; don't touch them except where a new feature has to integrate (e.g. #2's "Send to agent" and the broadcast paste path).

Read first: PRODUCT.md (constraints: no build step, Catppuccin tokens, keyboard-first, remote is not a lesser mode, the app is a viewer not the owner), the mockup section for each item (id="i2" … "i9"), and the memories on agent worktrees, release, and the 26.10.4 agent-team lessons.

Order: the items depend on each other, so run two waves.
- Wave 1 (parallel, 4 agents): #2 blocks (build on ui/src/cmdSpans.js), #6 local history, #7 remote ports, #8 multibuffer. Build #8's excerpt view as a reusable component, because #3 reuses it.
- Wave 2 (parallel, 2 agents, after wave 1 is merged): #3 agent review (on #8's excerpt view, diff.js, gitSnapshot.js, out.ndjson turns), #9 run gutter (runs land as #2 blocks).

Rules for every agent, including any fix agents later:
- isolation: worktree. Commit on your own branch, stage by path.
- Never git stash, reset, rebase or push. Never bump versions or release.
- export CARGO_TARGET_DIR=/Users/hutson/code/term.hut/src-tauri/target before any cargo command, and PATH="$HOME/.cargo/bin:$PATH".
- Put pure logic in its own module with ui/test unit tests; add ui/e2e tests on the fake backend where practical. bun test ui/test, cd ui && bun test e2e, and cargo test --bin term-hut must all pass.
- Report: branch, commit, files, which shortcut was chosen and why (check keys.js — ⌘I, ⌘⇧I and ⌘K are taken), what was verified and what wasn't (e.g. needs a real Mac or a real SSH host), and likely merge conflicts.
- Scope: v1 of each mockup. Defer stretch items rather than hack them in, and say so.

Me, as lead:
1. Merge each branch as it lands and run all three suites on main. Remove the merged worktrees and check df between waves.
2. Once both waves are in, run /code-review high on the whole range since v26.10.4, BEFORE anything is pushed.
3. Fix the findings with agents, each in its own worktree or on strictly separate files; rerun the suites.
4. Then cut one release with the release skill (probe Finder first, push via gh credentials). Wait for the linux-deb CI job and confirm latest.json lists the Linux targets before reporting done.
5. Finish with a per-feature "how to confirm it" checklist for me, and flag anything never run on a real display or a real remote host.
