# Kickoff prompt — retire the chat panel, phase 2

Paste the block below into a fresh session at the repo root. Phase 1 is merged
and shipped in 26.8.43; branch off `main`.

---

Read `docs/plans/retire-chat.md` in full before touching anything — it is the
spec for this work. Then read `ui/src/agentCard.js`, `ui/src/dashboard.js`
(`toCardRecord` and the poll), `ui/src/titlebar.js` (the bell), `ui/src/notify.js`
and `ui/src/sessionsList.js` before proposing a diff.

We are retiring term.hut's built-in Claude chat panel. Users have gone back to
the `claude` CLI's own TUI, which they run in a terminal tab. The agent surfaces
that sat on top of chat — the fleet dashboard, agent cards, cron/unattended
agents, the diff inbox, the notification bell — must keep working without it,
and must stop assuming the agent is Claude Code specifically.

## What phase 1 already landed (verify, don't trust)

`src-tauri/src/adapters/` is the runtime seam. `meta.jsonl` declares
`{"runtime":"claude"}` at spawn; `fleet.rs`'s `enrich_entry` picks an adapter
off that field and stamps two new keys onto every `fleet_list` entry:

- `runtime` — the declared name. Absent/empty in meta ⇒ `"claude"`, which is
  every agent dir written before the field existed.
- `capabilities` — `{answerPermission, reply, usage, toolTail}`. All true for
  `claude`; all false for `generic`, which is also where an *unrecognized*
  runtime lands.

Nothing in the frontend reads either key yet. That is phase 2's job.

Two facts worth carrying: the `generic` adapter deliberately does **not** shell
out to git — `dashboard.js:431` already fills `diffstat` from
`housekeep_footprint`, which was never runtime-specific. And `exit_code` is read
opportunistically because nothing writes it yet (Claude's `run.sh` `exec`s the
CLI so the recorded pid stays the one `agent_stop` kills); the writer lands with
generic *spawning*, plan Part 2.4.

## Phase 2 — card + dashboard honesty

One commit per bullet if they separate cleanly; stop for review at the end.

1. **Capability-gate the card.** `agentCard.js` takes a record and returns DOM,
   with every verb leaving as `onAction(action, agent, value)` — keep it that
   way, and keep it free of `tauri.js` so it still runs under bun's document
   stub. Gate on capability rather than greying out: no allow/deny row without
   `answerPermission` (`actionRow`, the `needs-permission` face), no quick reply
   without `reply` (`quickReply`, the `needs-question` face), no usage rings
   without `usage` (the vitals row ~`:496` and the overlay's usage section
   ~`:583`). Absent, not present-and-dead. Render `runtime` as a chip beside the
   host tag in the header. Update the record-shape comment at `:15-31` — it is
   the contract, and it currently describes neither field.
   `STATE_META` keeps its six states; a generic adapter simply never emits
   three of them ("unknown states render as exited" already covers the tail).
2. **Carry the fields through.** `toCardRecord` (`dashboard.js:387`) is the one
   place a wire entry becomes a card record. `capabilities` and `runtime` come
   through here or the card can't see them.
3. **Rehome the bell.** `titlebar.js:507` says "called by claude.js alongside
   its …" — that comment is already stale: the live callers are `notify.js:96`
   and `:127` (per-conversation, chat-scoped) and `main.js:338` (the mono-font
   nudge, unrelated). Its new source is the fleet poll: a card entering
   `needs-permission`, `needs-question`, `error` or `finished` rings it. That is
   strictly better than today, where the bell only knows about sessions the
   panel is attached to — say so in the comment you replace. Ring on the
   *transition*, not on every poll tick, and gate the permission/question rings
   on the adapter's capability, since a generic agent's "waiting" can't happen.
4. **Promote external/TUI sessions to first-class rows.** These are already on
   the dashboard, but as a separate strip: `maybeExternal` / `renderExternalStrip`
   (`dashboard.js:490-508`) feed `sessionsList.externalSessions` into
   `agents.js renderExternalSessions`, filtered against local fleet entries by
   session id and pid, local-host only. Promotion means they become fleet rows
   alongside agent dirs — read-only, no verbs beyond "open in terminal" — not a
   second list beside the first. A TUI session a user started in a terminal tab
   is exactly what the fleet should show once chat is gone; keep the local-only
   honesty (registry rows carry no host tag).

## Constraints

- `controlProto.js` and the FIFO write path in `agents.rs` **stay** — cron
  agents still need permission answers, and interactive per-tool approval is
  officially undocumented, so nothing there gets hand-rolled further.
- Match the surrounding code: these files carry long explanatory header
  comments that state *why*. Write those for anything new, and update the ones
  whose claims your change falsifies (`agentCard.js:15-31`, `notify.js:1-6` and
  `titlebar.js:507` all describe behavior this work changes).
- `bun test` in `ui/` and `cargo test` in `src-tauri/` must pass at every phase
  boundary. Run them; don't assume. (`tests/disclaim.rs` has one failure that
  reproduces on a clean checkout in some environments — unrelated.)
- Do not start deleting the chat stack. That is phase 4, and phase 3 — the
  fleet becoming `⌘3` — must ship before it.

Show me the plan before you write code.

## After this: phases 3–5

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
