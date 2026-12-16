# term.hut desktop features review

Scope: the macOS desktop app (src-tauri/src, ui/). Read-only review against PRODUCT.md, README.md and scratchpad.md. (`design/` holds only `app/demo.ts`, `pull-guard.html` and `routes.ts`. The `docs/` tree that PRODUCT.md and README.md cite was deleted in the "clean up" commits; see item 12.)

The 13 items are ranked by value to the target user (expert terminal and coding-agent users) divided by effort.

---

## 1. Two agent models that don't meet: "+ New session" creates something the Sessions view never shows

**Today**
- The app has two kinds of "agent":
  - **Interactive:** the `claude` TUI in a shell tab. PRODUCT.md:78-84 calls this the primary workflow.
  - **Detached headless:** `th agent run`, nohup'd behind a FIFO.
- ⌘⇧N always launches the detached kind. The dialog assembles `th agent run … --prompt-file` (ui/src/newAgent.js:107-125) and requires a prompt (newAgent.js:608-613).
- The sidebar's Sessions view is built only from *shells* whose foreground program is claude/codex/gemini/aider (ui/src/agentSessions.js:1-20, `AGENTS` at :20).
- Yet its own "New session… ⌘⇧N" entry and its + button dispatch `new-agent-open` (ui/src/agentSessionsUi.js:140-142, :159). The agent this creates never appears as a card in the view that launched it.
- After launch the user gets a toast with an id and no way to go to the agent (newAgent.js:646-650). Nothing records it on the anchor: `anchor.agentId` is never written (see item 5).
- ⌘T is labelled "New shell / file / agent" (ui/src/keys.js:390), but `panelTabAction` only opens a shell or quick-open (ui/src/main.js:300-306). There is no agent option.
- No action starts an *interactive* agent tab. README.md:21-23 tells the user to type `claude --resume <session>` by hand.

**Why it matters.** Claims 1 and 2 of the positioning (detached agents, anchored workspaces) are the product's reason to exist. A first-time user who presses the obvious "+ New session" sees nothing happen in the panel they pressed it in. The one way to reach the primary workflow, typing `claude` in a tab, has no affordance.

**Recommend**
- Give the ⌘⇧N dialog a run-mode choice:
  - **In a tab** (default): a new terminal tab in the anchor's cwd or worktree, running `claude` with the chosen model, effort and permission flags, and the prompt as the first message if one was given.
  - **In the background**: today's `th agent run`, plus a Schedule option.
- Show detached agents in Sessions as cards, from `agents_list`, which agentReviewUi.js:78 and mobileUi.js:1463 already call. Give each card an "Open in terminal" action that runs `claude --resume <session>` in its cwd.
- Make the post-launch toast actionable: Open / Review.
- Fix the ⌘T label, or add the agent choice it promises.

**Value:** High · **Effort:** M

---

## 2. ⌘⇧Y review can't see interactive sessions, the primary way the product's users work with agents

**Today**
- Local history credits an on-disk change to an agent only when a *detached* agent in `~/.term-hut/agents/` wrote to its `out.ndjson` moments ago (src-tauri/crates/hut-core/src/history.rs:35-38, `Attribution` at :170-180).
- `openAgentReview` picks either `anchor.agentId` (always null) or the most recently touched detached agent whose cwd is inside the anchor (ui/src/agentReviewUi.js:105-111). Otherwise it says "No agent has worked in this project".
- A `claude` TUI running in a tab, which is what PRODUCT.md describes as the normal mode, therefore gets no turn attribution. Review either says nothing happened, or shows an older background agent's turns while the live session's edits sit "not attributed".

**Why it matters.** "A per-turn review of what each changed (⌘⇧Y)" is a confirmed capability in PRODUCT.md:123-124. The review is the payoff of the one-surface claim. It silently doesn't cover the sessions most people run.

**Recommend.** Attribute interactive sessions from Claude Code's own artifacts, in line with principle 4 (Inherit, don't reimplement):
- the session transcript at `~/.claude/projects/<slug>/<id>.jsonl`, which claudeLog.js already parses and agent_context.rs:67 already maps, or
- a `PostToolUse` hook beside the `PermissionRequest` hook term.hut already installs for the notch (README.md:57-60).

Let ⌘⇧Y open on the session in the focused tab when that tab is an agent. Let Sessions cards offer "Review changes".

**Value:** High · **Effort:** M–L

---

## 3. One click on a project's × kills every shell in it, running agents included, with no confirm

**Today**
- The project menu's chip carries an × titled "Remove anchor", which calls `removeAnchor(a.id)` immediately (ui/src/anchors.js:809-813).
- `removeAnchor` also removes the anchor's child worktree anchors (:694-698) and dispatches `anchor-removed` (:688-692).
- terminals.js then evicts those workspaces with `forget: true` (ui/src/terminals.js:3379-3391), which reaches `dropShell` and kills the holder (`destroyPane`, :2622-2628). The `claude` TUIs in that project and its worktrees end too.

**Why it matters.** This directly violates principle 1 ("Design must never imply that closing term.hut ends work"), in its most destructive form: a mis-click in a menu destroys running agent work. It is also the only place the UI says "anchor" to the user (see item 4).

**Recommend**
- Put a confirm on the × that names the count, for example "Remove project — 3 shells and 1 agent keep running / Stop them too".
- By default, keep the shells: leave them reachable from Shell sessions (⌘⇧U), which already lists orphaned "Other projects' shells" (startScreenModel.js:94-103).
- Rename the tooltip to "Remove from projects".

**Value:** High · **Effort:** S

---

## 4. First-run comprehension of the anchor model: the app never explains it

**Today**
- A first launch has no anchor, which is the "No project" state. That state is terminal-only by design and closes the sidebar (ui/src/main.js:408-420). The tree's empty state ("No project open / Add a project…", ui/src/tree.js:2316-2322) is therefore hidden behind ⌘B.
- The start screen appears only once every panel is closed (ui/src/startScreen.js:29, `panes.dataset.count === "0"`), never on first run.
- Even when it does appear, it offers only terminal, file, editor, Open project and Sessions (ui/src/startScreenModel.js:73-84). It says nothing about agents, ⌘⇧N, ⌘⇧Y or what a project binds.
- The contextual hints system is well built (ui/src/hints.js:1-30), but every hint in it is about the editor (:48-91). None covers projects, agents or the binding.
- The vocabulary drifts:
  - PRODUCT.md says "anchor" and "workspace".
  - The UI says "project" almost everywhere.
  - But the folder picker's title is "Anchor a folder" (anchors.js:421), the error toast "Cannot anchor …" (:440) and the remove tooltip "Remove anchor" (:813).
- Adding a local project opens the native folder dialog (anchors.js:413-424). Adding a *remote* one opens a keyboard picker that discovers git repos in home and `~/code` (ui/src/serverPicker.js:1-9). Here the local path is the lesser one, the reverse of principle 3, and it is less keyboard-first.

**Why it matters.** PRODUCT.md:28-30 calls first-run comprehension "a real design problem, not one that can be assumed away". Today a new user lands in what looks like a plain terminal and may never learn that projects bind shells, editor, branch and agent together.

**Recommend**
- In No project with zero anchors, show a first-run variant of the start screen in place of a bare shell:
  - one sentence on the binding ("A project keeps its shells, files, editor, branch and agents together; switching projects switches all of it, and nothing stops when you close the app");
  - the discovered local repos (reuse serverPicker's discovery against this machine) as one-keystroke rows;
  - ⌘P, ⌘⇧N and ⌘⇧Y with their keys.
- Add 2–3 hints in the hints.js registry for the workspace model, for example on the first project switch: "Your shells in X keep running — ⌘P switches back".
- Pick one user-facing word ("project") and remove "anchor" from UI strings.

**Value:** High · **Effort:** M

---

## 5. "Anchored workspaces bind agent + branch/worktree" is half-wired

**Today**
- The Anchor shape still carries `agentId`, `lastSessionId` and `permMode` (ui/src/anchors.js:39-47, :93-99), but nothing in ui/src writes `agentId` or `lastSessionId` (`updateAnchor` has no callers). These are vestiges of the removed chat panel. The binding claimed by PRODUCT.md:55-56 is in practice inferred from cwd at read time (agentReviewUi.js:105-107).
- `create_worktree` (→ `hut/<slug>`, src-tauri/src/worktrees.rs:164-178) is listed as a confirmed capability (PRODUCT.md:124-125). It is registered, and routed in web/dispatch.rs:593, but **no desktop UI calls it**. Worktree anchors appear only when something else creates them.
- Remote worktrees are not watched: `if (anchor.connection) return; // remote worktrees are a later phase` (anchors.js:314). That has been the case since 2026-07-24. `create_worktree` is `local_only` (worktrees.rs:177).

**Why it matters**
- "Switching the anchor switches all of it" is claim 2.
- "Remote is not a lesser mode" is principle 3.
- Isolating parallel agents in worktrees is a core need for users running several agents.

**Recommend**
- Add "New worktree…" to the project menu and the ⌘⇧N dialog ("Run in a new worktree"), calling `create_worktree` and registering the child anchor.
- Extend `list_worktrees` / `watch_worktrees` / `create_worktree` to hut-server.
- Either delete the dead Anchor fields, or write `agentId` and session on launch from ⌘⇧N or from the detected TUI session, so "bound" is true rather than inferred.

**Value:** High/Med · **Effort:** M

---

## 6. Keys agent users expect: Shift+Enter for a newline, and Option as Meta

**Today**
- `macOptionIsMeta: true` is hard-coded (ui/src/terminals.js:933), with no setting. The full list of options is at :928-951.
- There is no `attachCustomKeyEventHandler` anywhere in ui/src, so Shift+Enter sends a plain `\r`. In Claude Code (and Codex or Gemini) that *submits* rather than inserting a newline.

**Why it matters**
- Shift+Enter for a newline is muscle memory for the target user. iTerm2, Ghostty and VS Code all have a path for it, and Claude Code's `/terminal-setup` exists because of it.
- With Option hard-wired to Meta, users whose layout types characters with ⌥ can't type them at all. On a UK layout `#` is ⌥3, and on German `@`, `[`, `]`, `{`, `}` and `|` are ⌥ chords.

**Recommend**
- Add a Settings › Terminal option "Option key: Meta / Left Meta only / Right Meta only / Characters", as iTerm2 and Ghostty offer.
- Map Shift+Enter to `ESC CR` (which Claude Code treats as a newline) by default, with a setting to turn it off.
- Both belong in the keybinds UI that already exists (keybindsUi.js).

**Value:** High · **Effort:** S

---

## 7. Accessibility gaps in the terminal and layout

**Today**
- No xterm `screenReaderMode` anywhere (terminals.js:928-951). VoiceOver cannot read terminal output, which is the app's main surface.
- No `minimumContrastRatio`, although the app ships all 1,250 Gogh themes (PRODUCT.md:108-113). Many of them have ANSI blue or black that is unreadable on their background. A `contrast()` helper exists (ui/src/themes.js:175-176) but is only used to pick the accent (:232).
- No `prefers-contrast` / Increase Contrast handling. Reduce Transparency is handled (src-tauri/src/reduce_transparency.rs).
- Panel dividers are pointer-only: `makeGutter`, ui/src/panels.js:981-992, has no separator role and no keys. PRODUCT.md's "Keyboard-first … every action reachable without the mouse" does not hold for resizing.
- Agent state changes ("waiting on you") are painted in Sessions cards but not passed to `announce()` (a11y.js). That is only done for toasts, LSP and a few others.

**Recommend**
- Add a "Screen reader support" setting that turns on `screenReaderMode`, defaulting to on when VoiceOver is running.
- Add a minimum-contrast setting, default about 4.5. Apply it in the editor theme derivation too.
- Honour Increase Contrast.
- Make gutters `role="separator"` with arrow-key resizing (see item 8).
- `announce()` transitions to waiting or error in Sessions.

**Value:** Med–High · **Effort:** M

---

## 8. Keyboard panel management: resize, zoom, equalize, reopen a closed tab

**Today**
- ⌘D / ⌘⇧D split and ⌘⌥ arrows move focus (keys.js:151-161).
- Resizing is drag-only (panels.js:68-69, MIN_PANEL).
- There is no "zoom the focused panel" (iTerm2's ⌘⇧↩, Ghostty's toggle_split_zoom), no "equalize panels", and no "reopen closed tab". ⌘⇧T, the macOS convention for reopening a closed tab, is spent on "New shell in a new panel" (keys.js:394), which ⌘D already covers.

**Why it matters.** Expert terminal users split constantly. Temporarily zooming an agent's panel to full window and back is a daily move. Missing it contradicts the keyboard-first constraint.

**Recommend**
- Add commands with keybindable defaults: "Grow / shrink panel" (⌃⌘ arrows), "Zoom panel" (a toggle that keeps the layout), "Equalize panels" and "Reopen closed tab". The last one re-attaches a still-held shell, because holders survive.
- Consider moving ⌘⇧T to reopen.

**Value:** Med · **Effort:** M

---

## 9. Out-of-window attention: OSC 9/777/BEL only mark a tab

**Today**
- BEL and OSC 9, 777 and 99 messages call `markAttention` on the tab (ui/src/terminals.js:1150-1182). There is no macOS Notification Center post and no dock badge or bounce (no notification API used in ui/src or src-tauri/src).
- The only out-of-app signal is the notch. It is off by default (ui/src/settings.js:134), sits under Settings › Terminal, and is built around the MacBook notch.

**Why it matters.** The core loop is "hand a task to the agent, switch apps, come back when it needs you". Claude Code rings or sends OSC 9 exactly then. Ghostty and iTerm2 post those as system notifications. Here a user in a browser gets nothing.

**Recommend**
- When the window is not focused, post OSC 9/777/99 messages and agent waiting/finished transitions as system notifications. Clicking one focuses that tab.
- Badge the dock icon with the waiting count (`waitingCount` exists in agentSessions.js).
- Respect the existing Do Not Disturb toggle (keys.js:266).
- Surface the notch setting in first run (item 4).

**Value:** Med · **Effort:** S–M

---

## 10. The Claude trust modal on every new project is left over from the headless era

**Today**
- Every new local or remote anchor fires a "Trust this folder for Claude?" confirm (ui/src/claudeTrust.js:62-80; called from anchors.js:471 and :555).
- Accepting writes `hasTrustDialogAccepted` into the host's `~/.claude.json` (src-tauri/src/claude.rs:60-80).
- The rationale is that *headless* (`-p`) sessions skip hooks in untrusted dirs. Interactive TUIs, now the primary path, ask for trust themselves.

**Why it matters**
- It is the first modal a new user sees on opening their first project, before they have touched an agent. It asks about another tool's config, which muddies first-run comprehension.
- It edits another CLI's state file, which sits uneasily with principle 4 (Inherit, don't reimplement).

**Recommend.** Move the offer to the moment it is needed: inside ⌘⇧N when "In the background" is chosen for an untrusted cwd, as an inline checkbox. Drop it from anchoring.

**Value:** Med · **Effort:** S

---

## 11. Silent 12-shell cap per workspace

**Today**
- `MAX_SHELLS = 12` (ui/src/terminals.js:101), counted per workspace (`totalShells = () => tabs.length`, :148).
- At the cap `newTab` returns null (:2478) and the + button just disables (:751). Its tooltip still reads "New terminal tab (⌘T)" (ui/index.html:4102).
- Restoring persisted tabs stops at 12 (:705, :3077, :3091), so a workspace with more held shells silently loses tabs. Their holders keep running untabbed.

**Why it matters.** Users running several agents plus servers, watchers and REPLs in one repo reach 12 quickly, and nothing explains the refusal. The real limit is WebGL contexts, and that limit is already handled separately: only the active tab gets WebGL.

**Recommend**
- Raise the cap or make it a setting.
- At the cap, say so: a tooltip, plus a toast pointing to Shell sessions.
- On restore, never drop held shells silently. Show the overflow as "N more running — Shell sessions".

**Value:** Med · **Effort:** S

---

## 12. Documentation drift that misleads users and contributors

**Today**
- **Deleted docs still referenced.** `docs/` is gone from the tree ("clean up" commits; `git ls-files docs/` is empty), but it is cited:
  - in PRODUCT.md:156-157 and README.md:72, :285 (`docs/remote-server.md`) and :301 (`docs/plans/spaces-open.md`);
  - in code comments: agents.rs:1, claude.rs:4, :66, anchors.js:45, spaces_link.rs:1 and more.
- **Tab renaming.** PRODUCT.md:85 says "Terminal and editor tabs deliberately are not renameable". The app ships terminal tab rename, prefix and reset (keys.js:403-410; terminals.js:830-842, :3316) and session rename (agentSessionsUi.js:502).
- **Stopping agents.** README.md:49-50 says "Nothing in the app stops or deletes an agent". Sessions "End session…" and ⌘⇧U Stop do (agentSessionsUi.js:505).
- **Roadmap.** README.md:397+ "Agent-awareness roadmap" lists OSC 133 integration and per-command output capture as future work. Both shipped: hut-core shell_integration.rs for zsh, bash and fish; command blocks; "Send to agent".
- **Permission modes.** PRODUCT.md:90 lists four. The dialog offers six, including auto and dontAsk (newAgent.js:54-62).
- **Distribution.** PRODUCT.md:159-160 says "no GitHub mirror, no public website". HEAD (ceb394d3) publishes to github.com/HutsonLabs/term.hut releases and hutsonlabs.com/termhut.

**Why it matters.** PRODUCT.md is the brief every future design decision is checked against. When it is wrong, reviewers reject or re-litigate shipped behaviour.

**Recommend**
- Make one pass to reconcile PRODUCT.md and README.md with shipped behaviour.
- Restore or replace the referenced docs, or strip the dead links. Keeping `remote-server.md` matters, because README sends failing users there.

**Value:** Med · **Effort:** S

---

## 13. Dead and stale code paths (small cleanups, some user-visible)

**Today**
- `claude_version` (src-tauri/src/claude.rs:41-58) is registered in lib.rs:3301 and web/dispatch.rs:805, but no UI calls it. Its doc says it is "shown in the chat context row", which no longer exists.
- `find_claude` asks only `/bin/zsh -lc` (claude.rs:16) before falling back to three fixed paths. A bash or fish user whose `claude` lives elsewhere (`~/.npm-global/bin`, `~/.bun/bin`, asdf or mise shims) gets "claude CLI not found" from ⌘⇧N / `th agent run` (cli.rs:584; agents.rs:149-150) and from ghost-text completion (complete.rs:136). This is user-visible.
- The ⌘⇧N prompt file is keyed by label slug only, `~/.term-hut/prompts/<slug>.md` (newAgent.js:114). Two scheduled agents with the same (or empty → `agent.md`) label overwrite each other's cron prompt.
- The `runtime` field (agents.rs:22-24, :230-252) has only one value. No UI or CLI flag selects another, although README.md:15-18 says "nothing past the default assumes" Claude.
- Stale comments:
  - a11y.js:5 refers to the removed `questionCard.js`;
  - terminals.js:17 says eviction "hangs its shells up", which :3144-3149 contradicts;
  - anchors.js:42-46 describes agentId re-attachment that no longer happens.

**Recommend**
- Delete `claude_version`, or use it to warn in ⌘⇧N when claude is missing.
- Resolve `claude` through the user's `$SHELL -lc` (or the holder's environment).
- Suffix prompt files with a short id.
- Either expose a runtime choice in ⌘⇧N or say "Claude Code" plainly.
- Fix the stale comments.

**Value:** Low–Med · **Effort:** S
