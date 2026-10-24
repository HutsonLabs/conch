# Orca — raw research notes

Collected 2026-10-24 for `evaluation.html` (the verdicts) and the owner's
clickable mockup (`index.html`). Facts only; judgments live in the evaluation.

Sources. The docs site (https://onorca.dev/docs) is a Next.js app whose pages
are built from MDX in the repo, so every page below was read from its source:
`https://raw.githubusercontent.com/stablyai/orca/main/docs/site/content/docs/<page>.mdx`.
The public URL of each is `https://onorca.dev/docs/<page>`. UI strings were
checked against the English locale,
`src/renderer/src/i18n/locales/en.json` (17,040 strings). Repo layout from
the GitHub tree API (`repos/stablyai/orca/git/trees/HEAD?recursive=1`, 40,104
paths). Orca `package.json` version at the time: 1.4.214.

## What Orca is

- "A desktop IDE for running multiple AI coding agents side by side. Every task
  gets its own git worktree, its own agent terminal, and its own browser tab"
  (`/docs`). Self-described as an ADE, "Agent Development Environment". MIT,
  by Stably, Inc. macOS, Windows, Linux; iOS and Android companion.
- Bring-your-own agent subscription (Claude Code, Codex, Gemini, Cursor CLI,
  OpenCode, Pi, Grok, Copilot, Droid, ~20 listed). "Not a model. Not a git
  replacement. Not a hosted VPS product."
- The hero flow (`/docs/first-session`): add repo → worktree → agent → split →
  diff → ship. "Race three agents on the same task" is the "killer move"
  (`/docs/recipes/parallel-agents`).

## Architecture (from the repo tree)

| Path | Files | What |
| --- | --- | --- |
| `src/main` | 14,412 | Electron main: `runtime` (3,487), `ipc`, `native-chat`, `browser`, `daemon`, `persistence`, `codex`, `ssh`, `git`, `ai-vault` (transcript index), `claude`, `github`, `agent-hooks`, `skills`, `orcad`, `managed-server`, `acp`, `rate-limits`, `linear`, `jira`, `gitlab`, `automations`, `computer`, `emulator`, `pty`, `usage`, `plugins`, `wsl` |
| `src/renderer` | 13,443 | React UI: `terminal-pane`, `sidebar`, `editor` (Monaco), `settings`, `right-sidebar`, `native-chat`, `browser-pane`, `automations`, `status-bar`, `tab-bar`, `task-page`, `dashboard`, `cmd-j`, `diff-comments`, `pull-request-page`, `github-project`, `activity`, `new-workspace`, `floating-terminal`, `emulator-pane`, `pet`, `dictation`, `feature-wall` |
| `src/shared` | 3,780 | types shared main/renderer |
| `src/cli` | 444 | the `orca` CLI (`orca-ide` on Linux) |
| `mobile` | 4,091 | Expo/React Native app: `src/session`, `transport`, `tasks`, `terminal`, `source-control`, `worktree`; `rpc-foundation` |
| `cloud/apps` | 376 | `relay`, `relay-fence-broker`, `push`; `cloud/packages` postgres schema, push and relay contracts |
| `native` | 97 | computer-use (macOS), Windows CLI launcher / agent hook / security, Wayland clipboard |
| `skills`, `skill-guides`, `skill-stubs` | — | agent skills: `orca-cli`, `orchestration`, `computer-use`, `orca-linear`, `orca-emulator`, `orca-per-workspace-env` |

Runtime deps include `node-pty`, `@xterm/headless`, `ssh2`, `@linear/sdk`,
`@anthropic-ai/claude-agent-sdk`, `agent-browser`, `posthog-node`,
`electron-updater`. A per-repo `orca.yaml` configures setup.

## Worktrees — /docs/model/worktrees

- Model: repo has a **base ref** (usually `origin/main`); each worktree a
  **start-from ref**, own branch, own files, own terminals. Delete removes
  directory + branch, with confirmation.
- Lifecycle: Create (task name, start-from picker, optional GitHub / Linear /
  Jira / GitLab link) → Work → Review (diff vs start-from, Annotate AI Diff,
  Attribution) → Ship (commit, push, open PR, wait on checks) → Archive/delete.
- **Creation runs in the background**: the dialog closes at once; the sidebar
  shows a progress row; the worktree tab shows live setup status, cancellable,
  with Retry on failure.
- Start-from: base ref; another local branch ("stacking"); a commit SHA; an
  existing remote branch (fetched).
- Gitignored files: per-repo **Worktree Shared Paths** (APFS clone or
  symlink); `orca.yaml` `worktree.sharedDirectories` (symlink, e.g.
  `node_modules`); `.worktreeinclude` (copy, e.g. `.env`; literal paths only).
- Create dialog ("Create Workspace" / "Create worktree"): type-ahead
  **Project** (pinned "Add a new project"), **Run on** (hosts and recipes;
  "Set project location", "Connect", "Add host": "Add SSH host" / "Add Remote
  Orca Server"), **Agent** selector with **Set as default** (incl. Blank
  Terminal), **Note**, **Advanced** drawer: **Branch name** (placeholder
  `feature/my-branch`), **Parent workspace**, "Reuse branch", "Sparse
  checkout", "Create more", "Wait for setup to complete before starting agent".
  Source tabs on the name field: **Smart · GitHub · Linear · GitLab · Branch ·
  Name**; GitHub results filter All / Open / Merged / Closed. Paste an issue URL
  to link. Empty name → a marine-creature name.
- Emoji shortcodes in names (`:rocket:` → branch `rocket`).
- Branch naming: from the name, or the linked item (Linear's own branch name).
- Sidebar: grouped by project; header filter; **Show** (Hosts, projects) and
  hide toggles: Sleeping (except default branch), Default branch,
  Automation-created, CLI-created, Other-client, Detached HEAD. Search button
  opens ⌘J. Status bar shows agent activity; unread worktrees bold. Pin to top;
  right-click archive / sleep / delete; ⌘⇧⌫ delete hovered; ⌘/⇧-click
  multi-select. **N children** chip; Sleep / Delete with Descendants.
  Double-click title to rename; **Edit Worktree Details** (one linked issue).
- **Resource Manager → Clean up workspaces**: size, git state, activity,
  linked review. **Preserved branches**: toast "Review N Branches".
- Multi-repo **project groups** and **folder workspaces**.
- Plain git always works; external worktrees appear as a "hidden worktrees"
  card → "Non-Orca worktrees" dialog → **Show**. Global sources: Claude Code
  worktrees, GSD worktrees, custom locations.

## orca.yaml — /docs/model/orca-yaml

Keys: `scripts.setup`, `scripts.archive`, `setupAgentStartupPolicy`
(`start-immediately` | `wait-for-setup`), `issueCommand` (template for linked
items), `defaultTabs` (title, command, color), `worktree.sharedDirectories`,
`environmentRecipes`. Invalid YAML or a duplicate key rejects the whole file.

## Tabs, panes, splits — /docs/model/tabs-panes-splits

Tab = terminal, editor buffer, browser, diff, PR. Drag to right/bottom edge to
split; nesting; boundaries saved per worktree; switching worktree swaps the
whole pane tree. ⌘⇧] / ⌘⇧[ all tabs, ⌘⌥] / ⌘⌥[ same type, ⌃Tab recent,
⌘⌥W close editor tabs. Terminal "Split terminal right / down".

## Agents & sessions — /docs/model/agents-sessions

- Glyphs: spinner working; **amber ?** waiting on you ("Needs You"); emerald
  check/dot done; red dot blocked/failed; gray idle; none = plain shell. From
  OSC title + agent hooks.
- **Agent Dashboard** (Experimental): kanban **Needs You · Working · Done ·
  Idle** (Idle hidden by default, after ~30 min quiet). Open as In-window or
  Pop-out. Toolbar search, Filter (Project, Workspace status, PR/MR status:
  Open, Draft, Merged, Closed, No review), chips, "Clear all filters". Card:
  agent icon, conversation name, glyph; preview of last message; footer project
  icon, worktree, age. Needs You tints amber, Done green. Click → focus
  terminal. Nested subagents expandable. Row actions in source: "Send to this
  agent", "Dismiss agent".
- Launch defaults: every agent with its full-autonomy flag
  (`--dangerously-skip-permissions`, `--yolo`, …); Settings → Agents launch
  arguments with Reset. Settings also: Agent Permissions **Yolo / Manual**.
- **Restart** chip on exit rehydrates the same agent in the same cwd.

## Quick Open & Jump — /docs/model/quick-open

- **⌘P** files in the current worktree; filename-first rows; gitignored files
  as a second pass.
- **+ omnibox**: "Search open tabs, files, URLs, agents…"; `?` forces web
  search.
- **⌘J Worktree Jump Palette**: placeholder _repo/worktree_; **Tab** opens a
  host/project filter (chips, temporary). Empty query: **Recent Chats &
  Terminals** (≤6, needs-you first, then done, then idle; same badges:
  spinner, ?, bell, check; ⌘1–⌘6 jump; order frozen while open), then
  **Recent Worktrees**. Typing: projects, worktrees by repo, cached PR `#123`
  / MR `!123`, open tabs (title/content first). Interleaved sections with
  "N more → See more". **Shift-Enter** opens in a split. No match → **Create
  worktree** row.

## Chat UI — /docs/agents/native-chat

Experimental structured chat (transcript, composer, model/effort pills,
`/` slash catalog, attachments, AskUserQuestion cards with **Submit**).
"Resume in New Chat" / "Resume in New Terminal"; tab menu "Continue with
Terminal Agent" / "Continue in Chat UI"; pane header "Show terminal".

## Hibernation — /docs/agents/hibernation

Experimental. Stops a done, unfocused, untouched, resumable agent after
**Hibernate after** (default 30 min, 1 min–24 h); a worktree's panes sleep as
a unit; reopen relaunches with `claude --resume <id>` etc. Manual **Sleep**
from the sidebar. "Toggle Sleeping Workspaces" shortcut.

## Usage — /docs/agents/usage-tracking

Status-bar usage from each agent's on-disk state (`~/.claude`, `~/.codex`);
5-hour / daily / weekly windows, reset times, warning chip at 80%. Click →
**Usage** popover: provider rows (icon · name · plan · soonest reset ·
per-window bars), tightest first, refresh; **Detailed / Compact**; % used vs %
remaining (Settings → Appearance). Empty states: "Loading usage…", "not
signed in", "Usage unavailable", "No usage data". "Manage accounts". Stats:
estimated cost "• inferred pricing".

## Session history — /docs/agents/session-history

Right sidebar → **Agents** tab, header "Agent Session History", count
`12 shown · 47 recent`, search (title, cwd, branch, model, preview). Scope
**Workspace · Project · All**. View options: Agents (Select all / Clear),
Sort `Last updated` / `Created`, Group `Project` / `Folder` / `Agent`, Hide
empty sessions. Details: cwd, branch, model, message count, **First prompt**
(Copy), latest turns. Actions: **Resume**, **Copy resume command**, Copy
session ID, Copy log path, Open log, Reveal log, Open cwd. Drag a row into the
workspace to resume. "Refresh Session History". Resume is local-only.

## Diff viewer — /docs/review/diff-viewer

Combined diff (staged + unstaged + untracked), line numbers, image diffs
(side-by-side, swipe, onion-skin), HTML "Open Preview to the Side", three-way
merge UI, file tree beside hunks (resizable), Word Wrap in ⋯, compare against
any commit/branch, F7 / ⇧F7.

## Annotate AI Diff — /docs/review/annotate-ai-diff

Hover a line → **+** in the gutter (or `c`); markdown; ⌘↩ save, Esc cancel.
Popover title "Add note for the AI", "Line N" / "Lines N-M". Notes track the
line across edits. **Send to agent** at the top → **Send notes to** menu
(Active agent session / New agent); toasts "Sending notes to active agent...",
"Notes sent to active agent." **Resolve** collapses; unresolved notes go in
the next batch. Shortcuts: **Add Review Note** ⌘⇧A; **Send Review Notes to
Agent** unbound. Card: Save, Edit note, Delete note. Markdown editor: "Copy
note for agent".

## Attribution — /docs/review/attribution

Records ranges an agent writes through its tooling; AI lines get a gutter
marker; human edits flip back. Local only; exportable diff metadata.

## Commit & push — /docs/review/commit-push

Source Control panel: stage, message, **Generate with AI**, **Commit** (⌘↩),
hook output inline, **Fix with AI** on failure. **Push** sets upstream; never
silent force; **Force push with lease** as a separate action naming the count
and upstream. Hosted review composer: base, title, description, draft;
**Generate pull request details with AI**; "Stack this PR above #N". Action
recipes per repo with `{linkedIssue}`, `{stagedPatch}`… Branch context row
`branch → base` with a ± lines chip and a "Code breakdown" (Source / Tests /
Generated). Primary button morphs: Stage Files → Commit → Push / Pull / Sync.
Conflicts: **Resolve with AI**, Review conflicts, Abort merge / rebase.

## Hosted reviews, issues, Actions — /docs/review/github (and Linear, Jira)

GitHub (deepest), GitLab, Bitbucket Cloud, Azure DevOps, **Gitea** (PRs in the
sidebar and Checks panel). Linked review status in the sidebar; "Open review
page in browser"; PR tab with checks, reviews, comments; Checks panel with job
logs; reply in any thread; reactions; **Fix broken checks**; **Enable
auto-merge** / Merge when ready; stacked PRs ("Merge through #N · M PRs").
Issue drawer: browse/filter/edit; create worktree from an issue opens the
composer prefilled; **Activity** timeline. Failed Actions → red chip on the
worktree. **Tasks** sidebar = GitHub Projects board, create worktree from a
card. Linear drawer: token, teams, list vs board, group-by, **Has Workspace**
mode, status/assignee/priority/labels/estimate edits, issue images into the
agent prompt, `orca linear` CLI. Task page strings: "Start workspace", "Start
new workspace", "Open in Linear", "New GitHub issue", "Search GitHub
issues...", "Search GitHub PRs...", "Display properties", "Grouping",
"Ordering", "Close · Esc".

## Browser — /docs/browser/overview, /docs/browser/design-mode

Per-worktree Chromium pane (address bar, history, devtools, ⌘T, ⌘⇧T, find,
downloads shelf, viewport emulation, profiles, link routing, "Share as
artifact"). **Design Mode** toggle in the toolbar: cursor becomes a picker;
click captures outer HTML + neighborhood, computed CSS, a cropped screenshot,
source file/line via source maps; ships into the active agent terminal as one
attachment.

## SSH / remote — /docs/ssh, /docs/remote-servers, /docs/ways-to-run

SSH targets (OpenSSH config picker, Test, host-key checks, jump hosts,
multiplexing); installs a relay on the host; status chip green/yellow/red;
leased PTYs survive app close ("Keep terminals alive until reset"); Ports tab
(⌘⇧I) with Detected listeners. **Remote Orca Server**: one machine runs the
runtime, another is the UI, over Tailscale ("New Link", "Generate Access
Link") or `orca serve`. Cloud VMs: per-workspace environments from
`environmentRecipes`.

## CLI — /docs/cli/overview, /docs/cli/reference

`orca status`; `orca worktree ps|list|current|show|create|set|rm`
(`--agent`, `--prompt`, `--setup run|skip|inherit`, `--issue`, `--pr`,
`--parent-worktree`, `--comment`, `--workspace-status`, `--unread`);
`orca reference add|remove|list|find`; `orca terminal
list|read|send|wait --for tui-idle|create|split`; `orca file
open|diff|open-changed`; browser `goto|snapshot|click|fill|screenshot`;
`orca emulator …`; `orca ports`; `orca linear …`; `orca skills`;
`orca account`; `orca artifacts`; `orca automations`; `orca environment`;
`orca agent hooks on|off|status`. Habit: `--json`, selectors, worktree
comments as checkpoints.

## Orchestration — /docs/cli/orchestration

Experimental. **Run** (namespace + inbox), **Task** (pending / ready /
dispatched / completed / failed / blocked), **Dispatch**, **Message**
(`status`, `dispatch`, `worker_done`, `escalation`, `question`,
`heartbeat`), **Decision gate**. `run-create`, `task-create`,
`worker-start --worktree current|new-child --agent codex`, `check --wait`,
`send --type worker_done --outcome succeeded`, `ask --options`, `gate-create`,
group addresses `@all`, `@idle`, `@claude`. Federated workers `--on`.

## Automations — /docs/cli/automations

`orca automations create --name --trigger hourly|daily|weekdays|weekly|cron|RRULE
--time --timezone --prompt --provider --repo|--workspace --precheck
--reuse-session --extra-agent-args --disabled`; `list|show|edit|run|runs|remove`;
`--missed-run-grace-minutes`. Desktop **Automations** page: table with Host,
last-run result and time; search; Filters (Host, Enabled/Paused, Failed /
Succeeded / Never ran, Agents); **Create on**; **Rerun**.

## Worktree checkpoints — /docs/cli/worktree-checkpoints

Free-text **comment** on every worktree card, set by agents:
`orca worktree set --worktree active --comment "…" --workspace-status
in-progress`; statuses `todo`, `in-progress`, `in-review`, `completed`.
First line = what happened + next step; read before writing
(`orca worktree current --json`).

## Notifications & Activity — /docs/notifications, /docs/activity

Agent-finished ping (system, sound, worktree chip); header **bell** with
unread across worktrees, click jumps to worktree + pane; Dock badge; mark
unread; per-category toggles; custom sounds. **Agents** feed (Activity):
threaded feed of completions, blocking questions, worktree creation, response
previews; running threads pinned; unread badge; ⌘F filter.

## Mobile — /docs/mobile

Pairs to the desktop (code or deep link; **Orca Relay** needs sign-in; LAN
optional). Read-mostly: worktree list across hosts with status, file tree,
Chat UI or terminal, scrollback, accessory key row incl. Tab/⇧Tab, **Live**
typing, short replies, photo/file attach, dictation, **Quick Commands**,
session tab long-press close actions, Web/Mobile browser view, Source Control
(stage, commit, "Link an existing PR"), account switcher with usage and "Use
reset", Create Workspace with Smart/GitHub/Linear/GitLab/Branch/Name, host
card ⋯ (Edit, Connect, Remove), push notifications. "Intentionally not a full
editor — a remote control for the desktop".

## Settings — /docs/settings

Panes: General, Appearance, Git, Terminal, Quick Commands, Agents, Browser,
Artifacts, Integrations, Notifications, Voice, SSH, Remote Orca Servers,
Shortcuts, Repository, Floating Workspace, Plugins (Experimental),
Experimental (Activity Page, Compact worktree cards, Agent hibernation, Agent
Dashboard, Chat UI, Cloud VM). ⌘, searchable.

## Spaces (the forge replacing GitHub / Linear)

Source: `/Users/hutson/code/spaces` (read only; no live API calls).

- Rust forge, one binary `spaced`, Forgejo-shaped REST at `/api/v1` plus
  `/api/space/v1`; plain-JS SPA, no build step. Actions run by the
  **spacer** runner; workflow dirs `.workflows`, `.gitea/workflows`,
  `.github/workflows` (`crates/api-v1/src/actions/workflow.rs:18`).
- "The repo is the project" (landed 26.10.6, `docs/design/repo-as-project.md`):
  Code (Files, Pull requests, Actions, Releases), Docs (MDX in `docs/`),
  Issues (List and **Board** views of the same issues), **Milestones** as the
  spine (issues → closing PRs → checks → release). Releases contain tag,
  checks, milestone, packages. Top bar: ⌘K search, stopwatch, Inbox.
- Issues: `/repos/{o}/{r}/issues[/{n}]`, `comments`, `timeline`, `labels`,
  `blocks` / `dependencies`, `deadline`, `stopwatch/start|stop`, `times`,
  `pin`, `assets`, `reactions`, `subscriptions`; `/repos/issues/search`;
  dashboards `/api/space/v1/dashboard/issues|pulls`.
- **Issue ↔ branch** (ISS-420..424, `handlers/issue_space.rs`):
  `GET|POST /repos/{o}/{r}/issues/{n}/branches`. A branch links to issue `n`
  when its last `/` segment starts `n-` (`links_to`); default name
  `<n>-<slug of title, ≤50>` (`default_branch_name`). So `hut/42-fix-login`
  links to #42.
- Pulls: `/pulls[/{n}]`, `files`, `tree`, `merge-status`, `auto-merge`,
  `linked-issues`, `reviews[/{id}/comments]`, `review-comments`,
  `suggestions/apply`, `comments/{id}/resolution`, `viewed`, `actions-trust`.
- Statuses: `/commits/{ref}/status|statuses`, `/statuses/{sha}`.
- Actions: `/actions/runs[/{id}]` (`jobs`, `logs`, `artifacts`, `rerun`,
  `rerun-failed`, `cancel`, `prioritize`), `/actions/jobs/{id}/logs|rerun`,
  `/actions/workflows/{file}/dispatches`, runners at repo, org and user level
  (`/actions/runners`, `/runners/jobs`).
- Releases: `/releases`, `latest`, `by-tag`, `assets`; milestone →
  `/milestones/{id}/release`.
- Notifications: `/notifications` threads; live stream
  `GET /api/space/v1/user/events` (SSE, NOTIF-310..317: unread count,
  running stopwatches).
- Already shared with term.hut: **Open in term.hut** (`termhut://clone`
  ticket → `POST /api/space/v1/termhut/redeem`; contract
  `docs/plans/spaces-open.md`). `work_on_issue` checks out `issue-<n>`
  (differs from ISS-422's `<n>-<slug>`). Spaces is an OAuth2 provider
  (`crates/oauth2`); no device-code grant found.

## term.hut inventory used for the verdicts

- `PRODUCT.md` principles; `README.md`; `docs/plans/sessions-sidebar.md`
  (landed 2026-10-21; **no agent control**, pinned by
  `ui/test/noAgentControl.test.js` and `src-tauri/tests/no_agent_control.rs`);
  `docs/plans/spaces-open.md`.
- Worktrees: `src-tauri/src/worktrees.rs` — follows `.worktrees/` and
  `.claude/worktrees/` (`hut_core::repo::WORKTREE_DIRS`) as child anchors;
  `create_worktree` → `hut/<slug>` off HEAD; removal deletes only `hut/`
  branches; `git_commit`, `git_push`.
- Agents: ⌘⇧N new-agent dialog (`newAgent.js`, sugar over `th agent run`);
  ⌘⇧Y review (`agentReview*.js`: per-turn attribution, j/k, ⌥⌫ undo, ⌥S
  stage, ⌥↩ keep); Sessions sidebar (`agentSessions*.js`: waiting on you /
  working / error / finished / idle, the ask, subagent counts, from tmux
  capture + `~/.claude/sessions`); agent context card; Shell sessions panel /
  `th sessions`; tmux `-L hut` persistence.
- Navigation: ⌘O quick open, ⌘P project picker, command palette, ⌘⇧H
  command history, ⌘⇧I broadcast input, quick terminal hotkey.
- Remote: hut-server, ports scan/forward, reconnect cards, `th remote
  doctor`; `th web`; iOS/iPad layout (`mobileUi.js`, every project remote).
- `th` verbs: `open`, `agent run`, `remote install|doctor`, `sessions
  [kill]`, `web [status|stop|token|install-login]`, `install-cli`.
- Absent: system notifications / Dock badge, usage readout, embedded browser,
  issue/PR integration beyond Open in term.hut, review notes.
