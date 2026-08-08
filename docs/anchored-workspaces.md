# Anchored Workspaces

Design spec for turning the file-explorer sidebar into a workspace switcher that
ties each anchored directory to its own Claude Code session, terminal, and git
branch/worktree.

Status: **implemented** (all five phases). This document is the reference; the
code landed in the phases below, one commit each (see [Phasing](#phasing)).

> **Update (2026-07):** two decisions below have since changed. Terminal
> persistence via bundled **zmx has been removed** — each anchor now runs a plain
> login shell (scrollback/jobs no longer survive an anchor switch). And the app
> now **does create worktrees** for app-initiated autonomous background agents
> (`create_worktree` → `hut/<slug>` branch), in addition to following the ones
> Claude makes. Superseded passages are marked **~~struck through~~** with the
> current behavior noted inline.
>
> **Update (2026-08):** the UI now *parks* an anchor's terminal tabs on switch
> instead of killing them — the xterms and their live shells stay hidden, keyed
> by anchor (LRU-capped, `termRetainAnchors`), so returning to a recent anchor
> restores its tabs with scrollback and jobs intact (`ui/src/terminals.js`,
> `ui/src/anchorRetain.js`). This is buffer/process retention *within a run*
> only; the zmx-style persistence across app restarts remains removed.
>
> **Update (2026-08, later):** persistence across restarts is back — but
> **unbundled**, which is what makes it a different decision from the one
> reversed above. zmx is now discovered on `PATH` and entirely optional: with
> it, shells and their jobs survive quitting the app; without it, a restart
> replays a saved scrollback tail into a fresh shell. The 2 MB of bundle that
> got the original decision reversed is not spent. Two consequences for this
> document: split trees now persist **leaf identity** as well as structure
> (a pane's shell is findable across launches), and LRU eviction of a parked
> workspace no longer costs its shells. See
> [persistent-shells.md](persistent-shells.md).

## Motivation

Today the sidebar derives a single root from the shell's `cwd` (via
`session_info`) and auto-follows the shell as it `cd`s. Everything in the app is
**singular and global**:

- Exactly one Claude child process — `ClaudeState.session: Mutex<Option<…>>`;
  `claude_start` kills the old one before spawning a new one.
- Exactly one PTY shell (`main.rs`).
- The chat panel's state (`sessionId`, `started`, `busy`, the log DOM) is all
  module-global in `claude.js`.

Because there is only one of everything, an "anchor" could only ever be a file
tree root. The goal is to make an anchor a **workspace**: a directory *plus* its
Claude session, its terminal, and its branch — with several of them alive at
once and switchable.

## Core model: an anchor is a workspace

Selecting an anchor swaps the entire context at once:

- the **file tree** (re-rooted to the anchor)
- the **chat conversation** (the anchor's Claude session)
- the **terminal** (the anchor's login shell — a fresh shell per switch since zmx
  was removed)
- the **branch / status** readout

The switcher lives at the top of the sidebar, above the tree.

A key existing affordance to lean on: **Claude Code already partitions session
history by cwd** (`~/.claude/projects/<escaped-cwd>/*.jsonl`). An anchored
directory *is* a Claude project folder already, so "sessions per anchor" is
something we *surface*, not something we invent.

### Data model (persisted to disk, app config dir)

```
Anchor {
  id,                 // stable id
  path,               // absolute directory path
  lastSessionId,      // Claude session to --resume for this anchor
  permMode,           // per-anchor permission mode
  parentId?,          // set for Claude-created worktrees -> nested display
  runningAtQuit       // reserved (unused under lazy start)
}

State {
  anchors: Anchor[],
  activeAnchorId
}
```

Persistence is a small custom Rust command pair (`anchors_load` /
`anchors_apply`) writing JSON to the app config dir — consistent with the
app's existing custom-command style, no store plugin. The backend owns the
file: `anchors_apply` takes op batches (upsert / patch / remove / setActive),
serializes every client's mutations under one lock, persists via tmp+rename,
preserves a corrupt file as `anchors.json.corrupt-<ts>` instead of silently
starting empty, and broadcasts `anchors://changed` so GUI and serve-web
clients converge.

## Decisions

Every decision below was made deliberately; the rejected alternative is noted so
the reasoning survives.

| Area | Decision | Rejected alternative / why |
|------|----------|----------------------------|
| **Concurrency** | **Concurrent agent per anchor.** `ClaudeState` becomes a map keyed by anchor; each anchor's agent keeps running when you switch away. | Single live agent swapped on switch — simple, but there is no true *background*, so alerts are meaningless. Dead end for what this feature is about. |
| **Chat binding** | **Chat is locked to the active anchor's session.** Switching swaps the whole conversation. | Free-floating chat pointed at arbitrary sessions (today's drawer behavior) — looser, not "tied nicely." |
| **Directory picker** | **Native OS folder dialog** (`tauri-plugin-dialog`). | In-app browser built from `fs_list` — more UI, no dependency, but worse UX. |
| **Terminal `cd`** | **Ignored entirely.** Anchors are 100% manual. | Auto-anchor cwd / live cwd anchor — conflicts with explicit anchor selection. |
| **Persistence (anchors)** | **Yes, to disk.** | Session-only. |
| **@-mentions** | **Relative to the active anchor.** | Relative to session cwd / absolute. |
| **Terminal persistence** | ~~**Require zmx**, bundled (~2 MB). Per-anchor persistent shells.~~ **Removed — plain login shell per anchor** (dropped as bloat; scrollback/jobs no longer survive a switch). | tmux (pane machinery is dead weight — the app is the window manager); Zellij (full UI chrome fights our own). |
| **Persistence split** | ~~**Agent via Claude `--resume`; shell via zmx.**~~ **Agent via Claude `--resume`; shell is ephemeral** (no terminal persistence layer). | Persist everything ourselves — a VT layer would corrupt the NDJSON and buys nothing; Claude already persists sessions. |
| **Startup** | **Lazy — active anchor only** resumes on launch; others resume on first switch. | Eager resume-all (N processes at once); remember-per-anchor (bookkeeping). |
| **Background permission prompt** | **Queue + badge "needs input"** + OS notification. Never auto-escalate. | Require autonomous mode (cedes per-tool approval); per-anchor policy (more UI). |
| **Alerts** | **OS notifications + in-app badges** (`tauri-plugin-notification`). | Badges only (must have app visible); needs-input-only notifications. |
| **Worktree ownership** | ~~**App follows Claude — detects, never creates.**~~ **App follows Claude *and* creates worktrees** for app-initiated autonomous background agents (`create_worktree`). Both surface as child anchors; the follow-watcher de-dupes by path. | (Original) App creates worktrees — feared two competing creators; in practice the app only creates on explicit "run in background," so they don't compete. |
| **Worktree display** | **Nested under the parent repo anchor.** | Flat auto-add (list grows long); flat ask-first (more clicks). |
| ~~**zmx shipping**~~ | ~~**Bundle the binary** by absolute path.~~ **Removed.** | Preflight + guided/auto install — friction, PATH lookup, at 2 MB not worth it. |
| **Empty state** | Last anchor may be removed → sidebar shows just "+ Add folder". | Always keep one — less resettable. |

## Why zmx (not tmux) — *historical, zmx since removed*

> This section documents the original terminal-persistence rationale. zmx was
> removed as bloat; the terminal is now a plain per-anchor login shell with no
> persistence layer. Kept for context on the tradeoff that was given up.

[zmx](https://github.com/neurosnap/zmx) does **only attach/detach + terminal
state restore** — no windows, panes, or tabs; it "defers window management to
your OS wm." This app *is* the window manager, so tmux's pane machinery is dead
weight and zmx is exactly the missing piece.

- **Daemon + unix socket per session** → maps 1:1 to one persistent terminal per
  anchor, with crash isolation between them.
- Rehydrates via **libghostty-vt** by "receiving all the same data the client
  receives" — a transparent wrapper around a PTY's byte stream, which is exactly
  how the app already pipes bytes to xterm.js. Reattach restores full scrollback
  and running processes.
- Scriptable attach/detach CLI (`zsm` TUI, `gmx` Ghostty multiplexer are built on
  it) — drivable from Rust.

**Size (v0.6.0, macOS prebuilt):** aarch64 625 KB download / ~2 MB on disk;
x86_64 727 KB / ~2 MB. Single self-contained Zig binary, libghostty-vt statically
linked, no runtime or shared libs. Bundling adds ~2 MB (one arch) / ~4 MB
(universal) — negligible next to the webview, and it sidesteps the PATH-lookup
dance `find_claude` already fights.

**Boundary (historical):** zmx persisted the *interactive shell* + its jobs only.
The Claude agent stays spawned directly so we keep its structured stdio for
stream-json; agent continuity comes from Claude's own `--resume`. With zmx gone,
the shell no longer persists at all.

## Worktrees: follow Claude, and create for background agents

Claude Code already manages worktrees — the `EnterWorktree` tool, the
`.claude/worktrees/<name>` layout, and background-job isolation guidance. This
very app runs from `.claude/worktrees/claude-panel`. The original design had the
app **only follow** Claude's worktrees, out of fear that two creators would
nest/compete/confuse.

The app still **follows**: anchor the repo root, fs-watch `.claude/worktrees/`
under it, and auto-surface each worktree Claude spins up as its own switchable
context (own tree, own branch, own session), **nested under the parent repo
anchor**.

It now **also creates** worktrees — but only on an explicit *"run in background"*
action, which spins the composer prompt off as an autonomous agent in a fresh
`hut/<slug>` worktree (`create_worktree`, accept-edits mode, off-screen). Because
creation is explicit and app-initiated (never per-anchor-automatic), the two
paths don't compete; the follow-watcher de-dupes by path so an app-created
worktree isn't added twice. Either way, every worktree is an isolated directory,
so concurrent-per-anchor agents stay collision-free.

## Alert states (per-anchor badge)

Derived directly from the tagged event stream, shown on each anchor chip:

| State | Trigger |
|-------|---------|
| idle | no session running |
| working | assistant turn streaming (spinner) |
| **needs-input** | `can_use_tool` control_request arrived while anchor inactive → also OS notification |
| done | `result` message while anchor inactive → OS notification |
| error | `stderr` / `exit` → OS notification |

The existing fork-on-conflict logic (`"currently running as a background agent"`
→ `--fork-session`) is kept and surfaced as its own badge.

## Implementation surface

### Backend (Rust)

- **`ClaudeState`: `Mutex<Option<session>>` → `Mutex<Map<anchorId, session>>`.**
  Every emitted event (`claude://message`, `claude://stderr`, `claude://exit`)
  gains an **anchor-id tag** so the UI routes inactive anchors' streams to badges.
- **PTY → per-anchor, plain login shell.** ~~Backed by bundled zmx (`zmx attach
  hut-<hash>`).~~ zmx removed; `pty_spawn` starts a login shell in the anchor's
  cwd and replaces it on switch (no reattach, no persistence).
- **New commands:** `anchors_load` / `anchors_apply`; native folder dialog
  (`tauri-plugin-dialog`, capability `dialog:default`); git branch + dirty
  readout; OS notifications (`tauri-plugin-notification`); `create_worktree`
  (app-initiated background-agent worktrees).
- **Worktree watcher:** fs-watch `.claude/worktrees/` under each anchored repo;
  new entries → child anchors nested under the parent (de-duped by path against
  app-created worktrees).
- `session_info` stays for the shell; it is simply no longer wired to the sidebar.

### Frontend (JS)

- `claude.js` global state (`sessionId`, `started`, `busy`, log DOM) → **per-anchor
  map**; switching swaps the whole conversation view (rebuild or park in hidden
  containers).
- Sidebar gains an **anchor switcher** (with nesting) above the tree; chips show
  the live badge above.
- `tree.js`: re-root to active anchor; @-mentions relative to it; **delete** the
  5-second `cd`-polling `setInterval` and the `session_info`-driven root logic.
- The sessions drawer becomes "history for *this* anchor" (filtered to its
  project folder) plus a global list.

### Tauri wiring

- `withGlobalTauri: true` already exposes plugin JS on `window.__TAURI__`, so
  `tauri.js` adds `export const dialog = T.dialog` / `export const notification =
  T.notification` — no npm packages.
- ~~Bundle zmx as a resource; resolve its path at runtime and invoke by absolute
  path.~~ Removed — no sidecar; the `externalBin` entry is gone from
  `tauri.conf.json`.

## Phasing

Each phase is independently shippable and does not prejudge the next. All five
have landed (one commit each).

1. ✅ **Anchors foundation** — native picker + disk persistence + tree re-root +
   @-mentions. Chat/terminal stay global. Self-contained; ships value alone.
2. ✅ **Bind chat to anchor** — `ClaudeState` → map, tagged events, per-anchor
   conversation swap, lazy resume.
3. ✅ **Per-anchor terminals** — ~~bundle zmx, attach/detach per anchor~~ *(zmx
   later removed; now a plain login shell per anchor).*
4. ✅ **Alerts** — per-anchor badges + OS notifications + background permission
   queue.
5. ✅ **Worktree awareness** — branch/dirty readout, `.claude/worktrees/` watcher,
   nested display.

**Known limitation (Phase 5):** the worktree watcher attaches to
`.claude/worktrees/` when it exists at anchor time, else to `.claude/`. A repo
anchored before it has any `.claude/worktrees/` dir is re-scanned on the next
switch/restart rather than live — the common case (the dir already exists) is
fully live. **Not runtime-verified in a GUI:** ~~zmx reattach,~~ the folder picker
and OS notifications were validated by compile + logic review only; all plugin
wiring was confirmed against upstream docs/binaries.

## References

- ~~zmx — <https://github.com/neurosnap/zmx>, <https://zmx.sh/> (removed)~~
- ~~zmx release sizes — GitHub releases API, tag `v0.6.0`~~
- Zellij session resurrection (considered, rejected) —
  <https://zellij.dev/documentation/session-resurrection.html>
