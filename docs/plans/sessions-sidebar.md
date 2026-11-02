# Sessions in the sidebar — landing inventory

What it takes to land the approved mockup `docs/mockups/agent-sidebar.html`
(commit `f4d14f9`) in the app (`ui/`). Written 2026-10-21 from the owner's trace
comments on the mockup and a read of the current code; nothing here is built yet.
Open the mockup on the mockups server (`bun --watch docs/mockups/serve.ts`,
http://127.0.0.1:4747/agent-sidebar.html) next to the app (`/app/`) while working.

## Ground rules

- **The app's sizing wins.** The mockup's title-bar capsule, panel tabs and other
  chrome measure a little differently from the app's. That is mockup drift, not
  design: landing this changes no existing size, padding or font (owner comment,
  2026-10-22). Only the items below change.
- **No agent control — except the notch's prompts.** The owner decision of
  2026-09-26 ("Agent control leaves the UI") stands for stopping and deleting.
  Answering a permission prompt came back on 2026-10-26 (owner: "build this into
  term.hut"), in one place only: the notch (`src-tauri/src/notch.rs`,
  `hut_core::notch`), through Claude Code's own `PermissionRequest` hook rather
  than keystrokes into the PTY, with the terminal's prompt up the whole time —
  whichever is answered first wins. The Sessions cards still don't answer.
  Before that: nothing answered a permission prompt, stopped or deleted an agent
  from the UI. `ui/test/noAgentControl.test.js` and `src-tauri/tests/no_agent_control.rs`
  forbid the old commands (`sessions_list`, `agent_answer_permission`, `agent_stop`,
  …) — none may come back. Ending a session came back on 2026-11-01 (owner
  request): the card's menu and ⌫ end one, the ⋯ menu every finished or idle
  one, behind a confirm, by stopping its tmux shell (`tmux_kill`, the Shell
  sessions panel's Stop) — not through any of those commands. The mockup is consistent with this: a waiting card *shows*
  the ask and says "Answer it in the session's terminal"; answering happens in the
  terminal itself. Don't add allow/deny buttons to the card.
- Desktop first. The mobile layout (`html.mobile`, `mobileUi.js`) keeps its own
  sidebar views; add Sessions there only if it falls out cheaply.

## Landed (2026-10-21)

Built test-first; the mockup is deleted (it lives on at `f4d14f9`).

- **Data source: (a), a shell running an agent.** A session is a window in the
  tmux listing (`listSessions`) whose foreground program is Claude Code, Codex,
  Gemini or aider. Status, the ask and the subagent count are read off the
  pane's screen with the existing read-only `tmux_capture` (history 0): the
  permission dialog's header and command → *waiting* + the ask; "esc to
  interrupt" → *working*, with running `Task(`s (or "Waiting on N subagents")
  as the count; a background workflow's progress line in the footer under
  the prompt (`◯ name ▰▱… 3/11 · 7m08s`) → *working* too, a progress row on
  the card, and its unfinished agents in the count — a Stream fanned out to
  subagents leaves the prompt idle and has no interrupt hint; an idle screen
  ending in "API Error" or a dead pane →
  *error*; a BEL on its tab or activity in the last 10 min → *finished*; else
  *idle*. No new backend command; the listing gained the pane's own title
  (`pane_title`, hut-core `SESSIONS_FORMAT`) so a shell no tab shows still
  gets its task name. Detached `th agent run` agents (`agents_list`) are not
  cards yet.
- **Claude Code's own files, where they reach** (`hut_core::claude_state`, the
  local `claude_state` command). `~/.claude/sessions/<pid>.json` is one live
  process: its *current* cwd (it follows the session into a worktree),
  busy/idle, name, kind and job; `jobs/<id>/state.json` a background job's
  one-line detail; `projects/…/<sessionId>/subagents/workflows/<wf>/
  journal.jsonl` a workflow's agents (`started` / `result`) and each agent's
  worktree (`agent-<id>.meta.json`). A pane matches its session through the
  process tree — the pane's shell is an ancestor of the `claude` whose pid
  names the file; a `claude agents` client (the fleet view showing a
  background job) by the session name in its title, the one whose repo is
  the pane's directory first. Each cwd goes through `git rev-parse` to its
  repo and, in a linked worktree, that worktree and branch, so a card shows
  `⑂ worktree` and a session no pane shows is still a card ("background")
  under the project holding its repo. The file's `status` decides first:
  `waiting` (with `waitingFor`) → *waiting*; `busy`, `shell` (an idle prompt
  with a background shell still running) or a running workflow → *working*.
  The transcript's last tool call without a result says what: the question
  and its options (AskUserQuestion), the tool to approve, or for a busy
  session what it runs — the card's chip qualifies the status ("question for
  you", "approve Bash", "running a command", "background shell", "thinking",
  "stream running"), and a background job's running shells show by command.
  The screen's ask is the fallback. SSH hosts, and anything the files don't
  match, keep the screen reading below. Not a documented interface: every
  read is forgiving and falls back.
- Rules: `ui/src/agentSessions.js` (pinned by `ui/test/agentSessions.test.js`);
  the view: `ui/src/agentSessionsUi.js`; wiring: `tree.js` `setView`;
  segment and root: `index.html`; options: `settings.js` `sessions*`;
  e2e: `ui/e2e/sessionsSidebar.test.js`; demo cast: `docs/mockups/app/demo.ts`
  (remote cards list once their host is reached, as in the app).
- Not done: §4's follow-on (`SHELL_ICON` → app-window) waits on the owner's
  confirmation, as this plan asks. Mobile keeps two segments.

## Already landed (before)

- `#git-toggle` reads **Git** instead of Changes (`ui/index.html:3395`). The Git
  view's own "Staged" / "Changes" section headings stay (`tree.js:490-502`).

## Inventory

### 1. Third segment: Files | Git | Sessions, icons and counts only

- Markup: `ui/index.html:3393-3395` (`#tree-tabs` > `#files-view`, `#git-toggle`).
  Add `#sessions-view` after Git, with the Sessions icon and a `.seg-count`
  (the number of sessions waiting on you; hidden at 0).
- Sessions icon — the owner's robot, filled, 32-unit grid (`fill="currentColor"`):
  ```
  <path d="M13.472 26h5.056C19.34 26 20 25.326 20 24.5s-.66-1.5-1.472-1.5h-5.056C12.66 23 12 23.674 12 24.5s.66 1.5 1.472 1.5M10.5 10a4.5 4.5 0 1 0 0 9h11a4.5 4.5 0 1 0 0-9zm.75 2c.69 0 1.25.56 1.25 1.25v2.5a1.25 1.25 0 1 1-2.5 0v-2.5c0-.69.56-1.25 1.25-1.25m8.25 1.25a1.25 1.25 0 1 1 2.5 0v2.5a1.25 1.25 0 1 1-2.5 0z"/>
  <path d="M4 4.915a1.5 1.5 0 1 0-1 0v7.355a2 2 0 0 0-1 1.728v7.004c0 .736.403 1.382 1 1.729v1.319A6.945 6.945 0 0 0 9.95 31h12.1A6.943 6.943 0 0 0 29 24.06v-1.39c.597-.347 1-.994 1-1.73v-7.01c0-.736-.403-1.383-1-1.73V5.018a1.55 1.55 0 1 0-1 0v3.396A7.02 7.02 0 0 0 21.98 5h-1.065q.084-.236.085-.5A1.5 1.5 0 0 0 19.5 3h-7a1.5 1.5 0 0 0-1.415 2H10.03C7.47 5 5.23 6.369 4 8.414zm1 7.115A5.03 5.03 0 0 1 10.03 7h11.95A5.03 5.03 0 0 1 27 12.03v12.03A4.943 4.943 0 0 1 22.05 29H9.95A4.945 4.945 0 0 1 5 24.05z"/>
  ```
  (viewBox `0 0 32 32`; also in the mockup's `I.sessions`.)
- **Icons and counts only** for all three segments: the `.seg-label` stays in the
  DOM, visually hidden (the clip pattern, not `display:none`), so the accessible
  name holds; `title` keeps the tooltip. Today desktop shows labels
  (`index.html:2305`) and the narrow sidebar hides them (`:2313`) — desktop now
  always hides them.
- Thumb: `index.html:2290-2298` is a two-column grid with a half-width `::before`
  moved by `translateX(100%)` for git. Make it three equal columns and a third-wide
  thumb at 0 / 1 / 2 thirds (mockup CSS: "the third segment", ~line 470). Keep the
  segment's existing height and radius.
- Wiring: `tree.js:2372-2393` `setView("files" | "git")` sets `#sidebar[data-view]`
  and the active class. Add `"sessions"`; it shows a new `#sessions-root` and hides
  the tree and git roots. Every other caller that forces a view — `tree.js:265-270`,
  `:1669`, `:2430`, `:2503`, `titlebar.js:692`, `mobileUi.js:1306-1307` — assumes two
  views; check each still does the right thing when Sessions is showing.
- The filter bar (filter, +, ⋯) stays under all three; in Sessions it filters cards,
  + starts a new agent (the existing ⌘⇧N dialog, `newAgent.js`), and ⋯ holds the
  view options (5).

### 2. The Sessions view: the B3 cards

One card per session, newest activity first (mockup `card()` ~line 874, "Sessions" CSS):

- Line one: status dot and the session's name (its task title).
- Line two: status badge (`waiting on you`, `working`, `error`, `finished`, `idle`),
  the host (`This Mac` or the server's name), then the counts (4).
- A waiting card expands to show the ask — the tool and its command (e.g. *Bash wants
  to run `cargo publish -p provenance`*) — and "Answer it in the session's
  terminal ↵". Clicking the card or pressing ↵ opens that terminal. Nothing on the
  card answers it.
- Selecting a card makes it the current session (3).
- Right-click: the mockup's `sessionMenu` (~line 1152) — **Open terminal**, **Show
  changes**, **Rename…**, **New shell in this session**, and since 2026-11-01
  **End session…** (its tmux shell, behind a confirm). Not **Remove session**.
- Empty state: "No sessions" with a pointer to ⌘⇧N. The mockup's ⌘N "New session…"
  is the app's existing ⌘⇧N new-agent dialog; don't take ⌘N.

**Data source — the decision to make first.** The mockup's fields, against what
exists:

| Field | Source today |
|---|---|
| name, host, project | Shell sessions (`shellSessions.js` / `shellPersist.js` `listSessions`: tmux windows with `session`, `project`, `command`, `cwd`, `activity`) and `agentIcons.js` (which program a shell runs, its title) |
| agent's shells, shell count | the same listing, grouped by project/session |
| working / idle | `activity` from the listing; `agentIcons` knows the foreground program |
| waiting on you | only the tab's BEL mark (`terminals.js:934-944`, `pane.rang`) — Claude Code rings when it finishes or wants input. Not distinguishable from "finished" without reading the agent's output |
| the ask (tool + command) | **nothing.** Would need reading the agent's prompt from its screen or stream. Read-only, so allowed — but new |
| subagent count | **nothing** |
| error | **nothing** beyond a dead pane |
| detached agents (`th agent run`) | `agents_list` (`{ id, live, pid, bytes, mtime, meta }`, this Mac only on desktop — `src-tauri/src/agents.rs:829`), used by ⌘⇧Y review |

So the owner should pick what a "session" is before this is built: **(a)** a shell
running an agent (tmux listing + `agentIcons`; waiting = BEL), **(b)** a detached
agent from `agents_list`, or **(c)** both, merged. And whether to land cards
without the ask and the subagent count first, or add a read-only status source for
them (new backend work). Whatever reads them must stay read-only (see Ground rules).

### 3. Selection drives the panel and the title bar

- Selecting a session shows its shells as the panel's tabs, the agent's tab first
  and named for its task, using the app's existing tab strip (`panels.js`,
  `terminals.js`). No new tab chrome — the mockup's tabs only stand in for the
  app's.
- The title-bar capsule (`titlebar.js`, `anchors.js`) follows the selected session's
  host › project › branch. Selecting a session in another project switches the
  active anchor the same way the Shell sessions panel does
  (`shellSessionsUi.js`: `setActiveAnchor`, `focusShell`).
- In Files and Git, the tree and the changes are the selected session's project
  (that is today's behaviour for the active anchor).

### 4. Icons for subagents and shells

- Running subagents: Tabler **robot** (outline), with the count.
- Open shells: Tabler **app-window** (outline), with the count. **Not** a `>_` —
  the owner: shells "can't use the app logo or anything resembling it".
- Both are in the mockup's `I.robot` / `I.shell`.
- Follow-on in the app itself: `SHELL_ICON` (`ui/src/agentIcons.js:14`, used at
  `:94` for every plain shell tab) is the term.hut mark's `>_`. By the same rule it
  becomes app-window (`ui/test/agentIcons.test.js` doesn't pin the glyph).
  Confirm with the owner first: the comment was left on the mockup.

### 5. The ⋯ view options

From the mockup's `moreMenu` (~line 1164), persisted with the other settings
(`settings.js`): **Group by server**, **Show the ask on waiting cards**, **Show
subagent and shell counts**, then **New session…** (⌘⇧N here).

### 6. The `/app/` demo backend

`docs/mockups/app/demo.ts` reports tmux unavailable (`tmux_probe` → `available:
false`, `tmux_list` → `[]`, ~line 238) and fakes three `agents_list` rows (~line
269). For `/app/` to show the Sessions view with content, fake the chosen source:
a handful of sessions across This Mac and two servers, one waiting with an ask, one
working with subagents, one errored, one finished, one idle — the mockup's `S[]`
is the cast.

### 7. Tests

- Unit (`bun test ui/test`, preload in `bunfig.toml`): agent icons
  (`agentIcons.test.js`), the session rules (`shellSessions.test.js`), the
  no-control scan (`noAgentControl.test.js`) — add one for whatever turns a listing
  into cards (status, the ask, counts).
- E2E (`ui/e2e`, Playwright + Chromium, `bun install` in `ui/e2e` first):
  `sidebar.test.js` (tree tabs; its `["Staged", "Changes"]` check is the Git
  view's headings and stays), `sessions.test.js` (the Shell sessions panel),
  `titlebarSync.test.js`, `servers.test.js`, `mobile.test.js`. Add: three segments
  switch views and move the thumb; labels hidden but named; a waiting card shows
  its ask and opens its terminal; selecting a card switches the panel and the
  capsule.

## When it has landed

1. Delete `docs/mockups/agent-sidebar.html`. The mockups index (`serve.ts`
   `mockups()`) lists every loose `.html` in `docs/mockups/`, so that removes it
   from the :4747 site; nothing else links to it.
2. On the running mockups server, check `/app/` (it serves this tree's `ui/` and
   reloads on change): Files | Git | Sessions as icons and counts, the robot on
   Sessions, the thumb on the right third, cards from the demo backend, a waiting
   card's ask, robot and window counts, selecting a card switches the panel's tabs
   and the title-bar capsule, and the title bar, tabs and panel are the same size
   as before (compare a screenshot from before the change).
3. Run `bun test ui/test` and the e2e suites above.
