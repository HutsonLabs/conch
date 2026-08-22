# Kickoff prompt — retire the chat panel

Paste the block below into a fresh session at the repo root. It assumes the
branch `retire-chat` and the plan at `docs/plans/retire-chat.md` both exist.

---

Read `docs/plans/retire-chat.md` in full before touching anything — it is the
spec for this work and it names specific files and line numbers. Then read
`ui/src/dashboard.js`, `ui/src/main.js` (the panel + `TAB_ACTIONS` sections),
`src-tauri/src/fleet.rs` and `src-tauri/src/agents.rs` before proposing a diff.

We are retiring term.hut's built-in Claude chat panel. Users have gone back to
the `claude` CLI's own TUI, which they run in a terminal tab. The agent surfaces
that sat on top of chat — the fleet dashboard, agent cards, cron/unattended
agents, the diff inbox, the notification bell — must keep working without it,
and must stop assuming the agent is Claude Code specifically.

The keystone fact, which the plan explains and you should verify rather than
trust: the fleet already reads agent state from `~/.term-hut/agents/<id>/` and
never attaches to the chat panel. `dashboard.js`, `newAgent.js`,
`fleetPalette.js` and `usage.js` mount from `main.js`/`keys.js`, not from
`claude.js`. So this is mostly subtraction plus one new seam.

Work the plan's Part 5 sequence in order, **one phase per commit**, stopping
after each for review:

1. **Adapter seam, no behavior change.** Add `runtime` to `meta.jsonl`; move the
   existing Claude `stream-json` tail parser in `fleet.rs` behind an
   `AgentAdapter` trait; add capability flags to the agent record; land a
   `generic` adapter (pid liveness, heartbeat, exit code, output tail, `git
   diff --numstat` for branch and diffstat) with tests. Existing agent dirs have
   no `runtime` field and must default to `claude` with byte-identical fleet
   output — prove that with a test, not an assertion in the commit message.
2. **Card + dashboard honesty.** Capability-gate the card's verbs, usage rings
   and runtime chip in `agentCard.js` (keep it pure and callback-driven — it
   must not import `tauri.js`). Move the notification bell's source from
   `claude.js` to the fleet poll. Promote external/TUI sessions
   (`sessionsList.js` `externalSessions`) to first-class fleet rows.
3. **Promote the fleet to a panel — the interim release.** `PANELS` becomes
   `terminal | editor | fleet`; `⌘3` opens the fleet. Delete the overlay
   machinery (`body.dataset.dashboard`, the cover CSS, and `ensureWired`'s
   dismiss-on-`show-panel` rule). `TAB_ACTIONS` swaps its `claude` entry for
   `fleet: { open: openNewAgent }`. `⌘⇧D` stays as an alias. Add "Open in
   terminal" to cards — spawn a PTY tab running `claude --resume <id>` on that
   agent's host. **Chat stays in the build this phase**, demoted: no
   keybinding, reachable only from a `Legacy chat panel` setting that defaults
   off.
4. **Delete the chat stack.** The exact file list is in the plan's Part 3, along
   with the modules that look chat-only but are not (`markdown.js`,
   `codeBlocks.js`, `handoff.js`, `notify.js`, `usage.js`, `controlProto.js` —
   check each consumer before deleting). Delete each test with its subject in
   the same commit; do not leave skipped files. Rewrite `README.md`,
   `PRODUCT.md` (Positioning claim 3, the Panels line, Product Purpose and
   Users paragraphs — the plan's Risks section spells out the replacement
   claims) and `idea.md`.
5. **Settings rebuild.** Turn `settingsModal.js`'s `SECTIONS` schema into a
   sidebar + dedicated panes layout: left rail switches panes, only the active
   pane mounts (lazily, cached — do not fire the peers/updates/cli/zmx probes
   all at once on open), a search box filters the rail and highlights hits,
   deep links via `openSettings("terminal")` with the last pane persisted in
   `uistate.js`. `role="tablist"`/`role="tabpanel"`, ↑/↓ moves, keep the
   `asDialog` focus trap. The "Claude" section becomes **Agents**: default
   runtime plus per-runtime command templates, with model and permission mode
   scoped per runtime instead of the top-level `claudeModel`/`claudePermMode`.
   Migrate the existing `claude*` keys — do not silently drop a user's
   configured permission mode.

Constraints:

- `controlProto.js` and the FIFO write path in `agents.rs` **stay** — cron
  agents still need permission answers, and interactive per-tool approval is
  officially undocumented, so nothing there gets hand-rolled further.
- Match the surrounding code: these files carry long explanatory header
  comments that state *why*. Write those for anything new, and update the ones
  whose claims your change falsifies (`dashboard.js:1-20` and `agents.rs:1-12`
  both describe behavior this work changes).
- `bun test` in `ui/` and `cargo test` in `src-tauri/` must pass at every phase
  boundary. Run them; don't assume.

Start with phase 1. Show me the plan for it before you write code.
