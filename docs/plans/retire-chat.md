# Retire the chat panel; make the agent surfaces runtime-agnostic; rebuild Settings

Status: proposed. Suggested branch `retire-chat`.

Two changes that are cleaner done together than apart:

1. **Delete the in-app Claude chat panel.** Interactive agent work goes back to
   the real `claude` TUI, run in a term.hut terminal tab.
2. **Free the agent surfaces from it.** The dashboard, fleet, agent cards, cron
   agents, diff inbox and notifications keep working — and stop assuming the
   agent is Claude Code.

Settings then absorbs what the chat panel used to configure inline, which is why
it gets the sidebar + panes treatment in the same release.

---

## The keystone decision

**The agent directory is already the contract. Chat was only ever a viewer.**

This is what makes the removal subtraction rather than a redesign. `agents.rs`
spawns each agent `nohup`'d behind a FIFO in `~/.term-hut/agents/<id>/` and the
dashboard never attaches — `dashboard.js:9-12` says so out loud, and `fleet.rs`
reads `out.ndjson` / `err.log` / `meta.jsonl` tails per host. `dashboard.js`,
`newAgent.js`, `fleetPalette.js` and `usage.js` are mounted from `main.js` and
`keys.js`, not from `claude.js`. The fleet stack does not import the panel.

So the coupling to Claude is not *the panel*. It is two much smaller things:

- **State derivation** (`fleet.rs`, `OUT_TAIL_CAP` and below) parses Claude's
  `stream-json` NDJSON to decide `working | needs-permission | needs-question |
  finished | error | exited`, and to lift the tool tail, diffstat and usage.
- **The interactive verbs** on an agent card (answer a permission ask, reply to
  a question) write a control frame into that agent's FIFO — the CLI's control
  protocol, spoken from `controlProto.js`.

Generalize the first; scope the second down to what a non-attached observer can
honestly offer. Everything else in the fleet is filesystem facts.

---

## Part 1 — What replaces the panel

**Two moves: the TUI goes in an ordinary terminal tab, and `⌘3` becomes the
fleet.**

The panel exists to render `claude -p --output-format stream-json` for a human.
The TUI already does that better, which is the whole complaint — and it needs no
panel of its own, because term.hut already has an excellent one for running
programs. So the third panel slot goes to the thing that has been living in an
overlay and deserves to be a peer of terminal and editor.

### 1.1 The agent runs in a terminal tab

- `claude` (or another runtime — Part 2) runs in a normal PTY tab in the
  anchor's cwd/worktree. No special pane, no special tab kind.
- Persistence comes from the tier that already exists: `zmx` (Settings ▸
  Terminal ▸ Persistent shells). A restart reattaches the live TUI where zmx is
  installed and replays scrollback where it isn't — the same honest fallback
  every other shell in the app gets.
- The anchor's `agentId` binding (`anchors.rs:3`, `:22`) survives untouched: it
  keeps naming the detached agent dir, and `lastSessionId` is what a tab is
  resumed against. "Open in terminal" on a fleet card is then a one-liner:
  spawn a tab running `claude --resume <id>` on that agent's host.
- `spawnGate.js` (already a `terminals.js` consumer) is where "this tab is an
  agent tab" policy belongs, if any is wanted — a badge on the tab, mostly.

### 1.2 `⌘3` is the fleet

`PANELS` becomes `terminal | editor | fleet`. Concretely, in `dashboard.js`:

- Delete the cover mechanism: `body.dataset.dashboard`, the `#dashboard-pane`
  cover CSS (`dashboard.js:1195+`), and `ensureWired`'s rule that any
  `show-panel` event dismisses the dashboard (`:1163-1170`). The pane becomes an
  ordinary flex sibling, so **Split works on it for free** — fleet beside a
  terminal is a genuinely good layout and today is impossible.
- `openDashboard`/`closeDashboard` collapse into `setPanel("fleet", …)` in
  `main.js:166`; the `POLL_MS` timer starts and stops with the panel's
  visibility, as it does now.
- `⌘⇧D` and the titlebar button stay as aliases — muscle memory is cheap to
  keep.
- **The one real tension**: panel state is per-workspace (`panelsByRoot`,
  `main.js:120-137`) while the fleet spans every workspace. That is fine and
  should be stated rather than solved — the panel set records *what is on
  screen here*, not *what the panel is about*. The tree/sidebar stays visible
  now that the fleet no longer covers the window, which is a small extra change
  to the cover rules' neighbors.
- `TAB_ACTIONS` (`main.js:178-191`) loses its `claude` entry and gains
  `fleet: { open: openNewAgent }` — `⌘T` in the fleet means "new agent", which
  is exactly the parallel of "new shell" and "new file". `dashboard.js` already
  exports `openNewAgent` (`:632`). Cycle/select stay unbound; the fleet has host
  chips and view modes, not tabs.

**Interactive vs unattended splits cleanly.** A human at a keyboard gets the TUI
and answers its own approval prompts. Cron and background agents stay headless
behind the FIFO exactly as today — nothing about `hut agent run`, `new_agent.rs`
or the crontab story changes. What disappears is the middle case term.hut
invented: headless-plus-a-custom-renderer.

**What is genuinely lost** (say this in the release notes, don't bury it):
`/btw` side questions in a panel, the turn rail, focus fold, the rewind UI,
inline plan/permission cards for *interactive* sessions, chat-tab renaming
through `/rename`, and drag-and-drop attachments into a composer. The TUI has
its own answers for most of these. The cards survive for *unattended* agents,
where there is no TUI to prompt anyone.

---

## Part 2 — Runtime-agnostic agents

The goal: an agent in the fleet is "a long-running process in a directory doing
work on a repo", not "a Claude Code session".

### 2.1 Declare the runtime

`meta.jsonl` is already a last-wins merged patch log (`agents.rs:1934-1973`) and
already carries shaped identity (`origin: { kind: "human" }`, `agents.rs:2065`).
Add one field at spawn:

```json
{"agent_id":"…","runtime":"claude","runtime_version":"2.1.237","capabilities":["stream-json","control","usage"]}
```

`runtime: "claude"` is the default for anything already on disk with no field —
existing agent dirs keep working with no migration.

### 2.2 An adapter seam in Rust

`fleet.rs` gets an adapter chosen by `runtime`, behind one trait:

```rust
trait AgentAdapter {
    fn snapshot(&self, out_tail: &[u8], err_tail: &[u8], meta: &Meta) -> AgentSnapshot;
    fn capabilities(&self) -> Caps;   // can_answer_permission, can_reply, has_usage, has_tool_tail
}
```

- **`claude`** — today's parser, moved verbatim. No behavior change, and its
  existing tests move with it.
- **`generic`** — the honest floor, and the one that makes any runtime work:
  process liveness (`pid`), `meta.jsonl` mtime as heartbeat, exit code from
  `run.sh`, the last N lines of `out.ndjson`/stdout as the tail, and `git
  status --porcelain` + `git diff --numstat` in the agent's cwd for the branch
  and diffstat the card already renders. States collapse to `working |
  finished | error | exited`. No `needs-permission`, no `needs-question`, no
  usage rings.
- Additional adapters (Codex, Aider, Gemini CLI, a plain script) are then a
  file each, not a refactor.

### 2.3 Make the card honest about capability

`agentCard.js` is already pure and data-driven (`agentCard.js:7-13`) — it takes
a record and returns DOM, and every verb leaves as an `onAction` callback. So
the change is small and mostly *removal of assumptions*:

- Render the runtime as a chip beside the host tag.
- Gate the verbs on `capabilities`: no Answer/Reply buttons when the adapter
  can't deliver them; no usage rings when there are no usage numbers. Absent,
  not greyed-out-and-mysterious.
- `STATE_META` keeps its six states; a generic adapter simply never emits three
  of them. "Unknown states render as exited — quiet, never alarming" already
  covers the tail risk.

### 2.4 Launching a non-Claude agent

`new_agent.rs` executes the exact `hut agent run …` line the dialog printed and
refuses anything else (`validate_command`) — that seam stays. Add
`--runtime <name>` to `hut agent run`, and a runtime picker in `newAgent.js`'s
`assembleCommand`. The runtime's command template lives in settings (Part 4), so
adding a runtime is configuration, not a build.

### 2.5 Observing sessions term.hut didn't start

`sessionsList.js` / `agents.js` already surface *external* sessions from the
CLI's own registry (`externalSessions`, the `external`/`background` pills). This
is exactly the seam that makes the TUI visible in the dashboard, so it survives
chat removal and gets promoted: TUI sessions a user started in a terminal tab
should appear in the fleet as first-class read-only rows.

---

## Part 3 — Disposition of the chat stack

~15k LOC across `ui/src` plus its share of ~14k LOC of tests, the `#chat-*`
markup in `ui/index.html` (≈148 references, one inline `<style>` block at
`:61-2918`), and the attach half of `agents.rs`.

**Delete** — panel-only, no other consumer:

```
claude.js  chatChrome.js  chatLinks.js  chatRefs.js  chatStatus.js
composerDraft.js  contextBar.js  contextCard.js  contextDrift.js  convs.js
elicitCard.js  elicitProto.js  genGate.js  planCard.js  planApproval.js
questionCard.js  reattach.js  resultErrors.js  resultFold.js  rewind.js
rewindProto.js  sendState.js  sideQuestion.js  sideQuestionProto.js
slashPop.js  stream.js  todoStrip.js  turnRail.js  focusFold.js
attachments.js  attachKinds.js  claudeTrust.js  permCard.js
```

…plus their `ui/test/*.test.js` twins and the `#chat-*` markup.

`keys.js` is rewritten rather than trimmed: `:72-74` (the "chat" context probe)
and `:331-342` (`⌃⌥F` focus fold, `⌃⌥↑/↓/⏎` fold walking) go; `:93-94` becomes
`⌘1 ⌘2 ⌘3 → terminal / editor / fleet`; `:114-118`'s `⌘F` drops its chat leg and
gains the fleet's filter box, which `fleetPalette.js` already backs.

**Keep, cut the chat import** — these have non-chat consumers today:

| Module | Real consumer |
|---|---|
| `markdown.js`, `codeBlocks.js` | `preview.js`, `lspUi.js` |
| `handoff.js` | `terminals.js`, `editor.js` |
| `notify.js` | titlebar bell — rehome its `convs.js` dependency onto agent ids |
| `usage.js` | `main.js:408` (`initUsage`) — becomes adapter-gated |
| `diffInbox.js` / `diffInboxPanel.js` | keep the model, remount the panel on the dashboard rather than the composer |
| `agents.js` | keep `renderExternalSessions`, drop the panel wiring |
| `controlProto.js` | keep for **unattended** agents only |

**Keep untouched:** `agentContextCard.js`, `fleetPalette.js`, `newAgent.js`,
`sessionTree.js`, `sessionsList.js`, `unattended.js`, `spawnGate.js`,
`housekeeping.js`, `refs*.js`.

**Keep, but changed by Part 1.2:** `dashboard.js` (overlay → panel) and
`agentCard.js` (capability gating, "Open in terminal").

**Rust:** `agents.rs` keeps spawn/list/prune and the FIFO write path (cron
agents still need answering); the attach/replay/follow machinery and the
`claude://` event emitters go with the panel. `claude.rs` shrinks to binary
discovery + version. `answers.rs`, `agent_context.rs`, `usage.rs` move behind
the adapter's capability flags. `fleet.rs` gains the adapter split.

**The bell** (`titlebar.js:507`, "called by claude.js alongside its …") loses its
caller. Its new source is the fleet poll: a card entering `needs-permission`,
`needs-question`, `error` or `finished` rings it. That is strictly better —
today the bell only knows about sessions the panel is attached to.

---

## Part 4 — Settings: sidebar + dedicated panes

`settingsModal.js` is already schema-driven (`SECTIONS`, one entry per
preference) and `build()` renders every section into one flat `settings-body`.
The redesign is a router over the schema it already has.

### Structure

```
┌──────────────────────────────────────┐
│ Settings          [search…]     [x]  │
├────────────┬─────────────────────────┤
│ Appearance │  Terminal               │
│ Terminal  ◀│  ─────────────────────  │
│ Agents     │  Cursor      [ block ▾] │
│ Editor     │  Blink cursor    [ ● ]  │
│ LSP        │  Scrollback  [ 10000 ]  │
│ Keeping    │  Persistent shells      │
│ Peers      │   zmx installed ✓       │
│ hut CLI    │                         │
│ Updates    │                         │
└────────────┴─────────────────────────┘
```

- `SECTIONS` gains `id`, `icon`, and optional `render(pane)` for sections that
  outgrow a field list. Only the active pane mounts; panes are built lazily and
  cached, so the `peers`/`updates`/`cli`/`zmx` rows keep their existing async
  refresh without four probes firing on open.
- **Search** filters the rail to sections with a matching field and highlights
  hits in the pane. Cheap because every field already carries `label` + `hint`.
- **Deep links**: `openSettings("terminal")`, `⌘,` restores the last pane,
  `hut open settings/agents` via `nav.rs`. Persist last pane in `uistate.js`.
- **a11y**: rail is `role="tablist"`, panes `role="tabpanel"`; ↑/↓ moves,
  ⌘F focuses search. `asDialog` (`a11y.js`) keeps the focus trap. Reset moves
  into a per-pane "Reset this section" plus a global one in the footer — a
  single "Reset to defaults" is a much bigger gun once the panes are deep.

### Sections after the change

| Pane | Contents |
|---|---|
| Appearance | theme, fonts, UI scale, term/editor sizes (unchanged) |
| Terminal | cursor, scrollback, copy-on-select, parked anchors, zmx |
| **Agents** *(replaces "Claude")* | default runtime + per-runtime command templates; default model/permission mode become *runtime-scoped* rather than top-level `claudeModel`/`claudePermMode`; notifications, per-turn cost, peer-message policy — each gated on adapter capability |
| Editor | indent, wrap, sticky scroll, external-file policy (drop `editorFollow`, which followed the chat's edits) |
| LSP | enable, signature help |
| Housekeeping | auto-clean, retention days |
| Peers | the pairing table, with room to grow |
| hut CLI | symlink install |
| Updates | GUI only, unchanged guard on `window.__TAURI__` |

Settings keys: keep the `claude*` names on disk and map them in `settings.js`,
or write a one-shot migration in `DEFAULTS` load. Do not silently drop a user's
configured permission mode.

---

## Part 5 — Sequencing

Each phase ships on its own; nothing below is a big-bang cutover.

1. **Adapter seam, no behavior change.** Add `runtime` to `meta.jsonl`; move
   the Claude parser behind `AgentAdapter`; add capability flags to the record;
   land the `generic` adapter with tests. Fleet output is byte-identical for
   existing agents.
2. **Card + dashboard honesty.** Capability-gate the verbs, usage rings and
   runtime chip. Move the bell's source to the fleet poll. Promote external/TUI
   sessions to first-class fleet rows.
3. **Promote the fleet to a panel — the interim release.** `⌘3` opens the fleet
   (Part 1.2), `⌘T` there makes an agent, cards gain "Open in terminal", and
   `⌘⇧D` stays as an alias. **Chat is still present in this release**, demoted:
   it keeps its markup and modules but loses `⌘3`, reachable only from a
   setting (Agents ▸ "Legacy chat panel", default off). One release where both
   exist is what makes step 4 safe and gives your users a fallback if the TUI
   workflow has a gap nobody predicted.
4. **Delete the chat stack.** The file list in Part 3, the markup, the tests,
   the attach half of `agents.rs`, and the legacy setting from step 3. Update
   `README.md` (the "Claude chat panel" section is most of it), `PRODUCT.md`
   (Positioning claim 3 and the Panels line both name agent chat — rewrite
   both), `idea.md`.
5. **Settings rebuild.** Router + panes + search + deep links; the new Agents
   pane lands with the runtime templates step 1 introduced.
6. **Release.** Notes must state plainly what was removed and where it went.

Steps 1–2 and step 5 are independent; 3 must precede 4.

## Risks

- **Positioning** (rewrite approved, step 4). `PRODUCT.md`'s Positioning claim 3
  is "One surface … agent chat share state in a single window", and the
  Operating Context line names the panels as **Terminal / Split / Claude**. The
  replacement claims, in the same three-part shape:
  1. Detached agents that outlive the app — *unchanged, and now runtime-agnostic*.
  2. Anchored workspaces — *unchanged*.
  3. One surface: terminal, tree, LSP-backed editor and **the fleet** in one
     window, with the agent running in its own real TUI rather than a
     reimplementation of it.

  Panels become **Terminal / Editor / Fleet** (Split composes them). The Product
  Purpose paragraph ("…and a Claude Code chat panel in one window") and the
  Users paragraph's assumption of Claude Code specifically both need the same
  pass. Net: the app stops claiming to be a chat client and starts claiming to
  be the place agents are launched, watched and landed — which is what the fleet
  already does.
- **Unattended answering.** Cron agents still need permission answers and
  `controlProto.js` is the only thing that speaks that protocol. Keep it, keep
  its tests, and keep the note that interactive per-tool approval is officially
  undocumented.
- **Test suite.** Roughly half of `ui/test` targets deleted modules. Delete them
  with their subject in the same commit; do not leave skipped files.
- **Users mid-session.** A user upgrading with a live attached chat session
  loses the panel, not the agent — the agent dir is intact and `claude --resume`
  reaches it. Say so in the release notes, and have step 3's setting default to
  the new behavior for one release before the code goes.
