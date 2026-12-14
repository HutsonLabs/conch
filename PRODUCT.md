# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

Delivered as a Tauri v2 macOS desktop app whose entire UI is a WKWebview. The
design language is a native-feeling Mac app, but the implementation surface is
HTML/CSS/JS — not UIKit or SwiftUI, so native-platform component guidance does
not apply.

## Users

macOS developers who live in a terminal and run coding agents — Claude Code by
default, though nothing in the app assumes it. They are working inside a
repository — often several at once, some of them on remote hosts over SSH —
moving between shell commands, reading and editing files, and delegating work to
an agent. They are expected to be expert with terminals and with their agent's
own CLI; they are not expected to have seen term.hut's anchored-workspace model
before.

Intended for general public distribution to that audience, not as a personal
tool. First-run comprehension of the anchor model is therefore a real design
problem, not one that can be assumed away.

## Product Purpose

A local, agent-aware terminal for macOS: PTY shell, file tree, code editor with
LSP, and the agents working on it in one window, working identically against a
local directory or a remote host over SSH. The agent itself runs in its own real
TUI, in an ordinary terminal tab.

It exists because running an agent in a plain terminal loses the context the
agent needs and the context the human needs — which directory, which branch,
which session, which files. term.hut makes that binding explicit and durable.

Success is that a developer can leave, close the app, come back (or arrive from
another device over SSH) and find their work — agent session included — still
running and still attached to the right place.

## Positioning

Three claims together, none of which a neighboring terminal (Ghostty, iTerm,
Warp) or the bare Claude Code CLI can truthfully make as a set:

1. **Detached agents that outlive the app.** Agent sessions are not child
   processes. They run `nohup`'d behind a FIFO in `~/.term-hut/agents/<id>/` on
   whichever host owns them, appending to `out.ndjson`. Closing term.hut leaves
   them running; reopening — or another device over SSH — finds them again. An
   agent is a long-running process in a directory doing work on a repo, whatever
   runtime it happens to be; the app is a viewer, not the owner.
2. **Anchored workspaces.** An anchored directory binds its own agent session,
   terminal, editor, and git branch/worktree. Switching the anchor switches all
   of it at once, local or remote.
3. **One surface.** Terminal, tree, LSP-backed editor, and agent review share state
   in a single window rather than in juggled apps and panes — with the agent
   running in its own real TUI rather than a reimplementation of one.

Auth is inherited, never re-implemented: the spawned CLI reads its own keychain
and `~/.claude` credentials, so term.hut contains zero Anthropic auth code.

## Operating Context

- The user's real day is inside a repo: run a command, read a diff, jump to a
  definition, hand a task to the agent, switch to another repo, come back.
- Panels: shells, files and agents share a panel's tab row; ⌘1…9 jump to the
  focused panel's tabs. A terminal tab is one shell; to see two things side
  by side, open a new panel to the right (⌘D) or below (⌘⇧D) and drag the
  divider. Panels nest as deep as the window has room for, and a remote
  workspace's panels follow its host, so a Mac and an iPad on the same
  hut-server show the same ones. The terminal session stays alive in every
  view.
- Interactive agent work happens in the `claude` TUI running in an ordinary
  terminal tab, in the anchor's cwd or worktree. Persistence is the tier every
  other shell in the app gets: a shell holder per shell (`hut-server hold`)
  reattaches the live TUI across a restart, and scrollback replays where a
  host can't run one — on a remote anchor as well as a local one, with the
  holder on whichever host owns the shell. Nothing to install. (Shells left
  in term.hut's old tmux server at upgrade run on as legacy until they end.)
- Multiple concurrent workspaces, some local and some remote over SSH; every
  file/process backend command takes an optional connection, and local behavior
  is unchanged when it is absent.
- Terminal and editor tabs deliberately are not renameable — the shell owns one
  title via OSC 0/2, the filesystem owns the other. An agent is named by the
  label it was launched with, which ⌘⇧Y review shows.
- Shell integration: OSC 133 markers are parsed and re-emitted as
  `shell-integration` DOM events — the hook agent-awareness builds on.
- Permission mode is chosen when an agent is launched (accept edits / default /
  plan / bypass). An interactive session answers its own per-tool prompts in the
  TUI; nothing in the app answers an unattended agent's prompt, so an
  unattended run wants a mode that won't stall.

## Capabilities and Constraints

Confirmed capabilities: PTY shell (`portable-pty`) rendered with xterm.js; file
tree with git status; CodeMirror editor with LSP (definitions, references,
diagnostics, hover, completion, signature help, code actions) and sticky
scroll; project-wide search (`fs_search`, SSH-aware); detached local and
remote agents with a per-turn review of what each changed (⌘⇧Y); anchored workspaces with worktree creation
(`create_worktree` → `hut/<slug>`); SSH remote workspaces; quick-open, terminal
find, keyboard layer, toasts; read-only previews for the files the editor can't
hold (images, audio/video, Jupyter
notebooks, a hex dump, and the head of an oversized text file), with PDFs and
unviewable binaries handed to the desktop app that owns the type.

Durable constraints — future design work must not violate these:

- **No build step, no framework.** Vanilla JS, no bundler, no package manager,
  no `node_modules`. Tauri's API arrives via `withGlobalTauri`. Third-party code
  is vendored under `ui/vendor/` as UMD/static files. The shipped dmg is ~5.4 MB
  and should stay in that class.
- **One token set is the binding palette.** The `--ctp-*` token set authored
  in `index.html`'s `:root` (Catppuccin's slot names, kept as generic slots)
  is the single color identity across terminal, editor, and chrome. Default —
  Neutral Dark's greys with a violet accent — is the one built-in theme; every
  other theme is one of Gogh's 1,250 (`ui/themes/gogh.json`, MIT), and
  `ui/src/themes.js` derives the whole token set from any theme's 19 colors,
  so every surface — the embedded diagram and drawing editors included —
  follows it rather than assuming a dark appearance. Chrome colors are
  `hsl()`/`hsla()`, the ANSI 16 the theme's own hex; JS
  consumers read them through `ui/src/theme.js`, which normalizes to
  comma-form `rgba()` because xterm cannot parse anything else with alpha.
- **Native macOS feel.** Overlay titlebar, real traffic lights, system window
  behavior, Mac-standard shortcuts. It must read as a Mac app, never as a web
  page in a frame.
- **Keyboard-first.** It is a terminal before it is anything else; every action
  should be reachable without the mouse.

Technical: xterm.js over libghostty is a settled decision (Tauri's UI is a
webview; libghostty's C API is alpha and renderer-less as of mid-2026). A WASM
frontend is likewise rejected — it would still wrap xterm.js through JS interop.

Undecided: the public download/marketing surface (see Evidence on Hand). No
pricing, licensing, or distribution terms have been established.

## Brand Commitments

- Name: **term.hut**, lowercase, with the dot. Bundle identifier
  `com.hutsonlabs.termhut`. Owned by HutsonLabs.
- The Default theme as the visual identity (see Constraints).
- Existing app icon at `src-tauri/icons/`.
- The README's voice — precise, technical, reasons stated, decisions justified
  with their tradeoffs — is the product's voice.

## Evidence on Hand

- Source: private repo `HutsonLabs/term.hut` on Spaces (spaces.hutson.cloud).
  Release assets: the releases of the private `github.com/HutsonLabs/term.hut`
  (releases only, no source), served to the public through
  `hutsonlabs.com/termhut`.
- Shipped artifact: one signed and notarized aarch64 dmg
  (`releases/term.hut_<version>.dmg`), minimum macOS 12.0.
- Design specs written before the code, now implemented:
  `docs/anchored-workspaces.md`, `docs/ssh-design.md`,
  `docs/detached-agents.md`.
- Deliberately absent — must not be fabricated: no users, no download counts,
  no testimonials, no case studies, no press, no benchmarks, no Homebrew tap,
  no GitHub mirror, no public website. A public marketing/download surface is
  **planned but does not exist**; building it is legitimate future work.

## Product Principles

1. **The app is a viewer, not the owner.** Sessions, shells, and agents belong
   to the host and outlive the window. Design must never imply that closing
   term.hut ends work.
2. **Context is bound, not remembered.** Directory, agent session, branch, and
   editor move as one unit. Anything that lets them drift apart is a bug.
3. **Remote is not a lesser mode.** An SSH workspace behaves exactly like a
   local one; local behavior is never degraded to accommodate it.
4. **Inherit, don't reimplement.** Auth, session naming, permission modes, and
   the agent protocol come from the agent's own CLI, and interactive work goes
   to that CLI's own TUI rather than a rendering of it. Prefer the official
   mechanism over a hand-rolled one, and say so when declining an undocumented
   surface.
5. **Weight is a feature.** No build step, no framework, small bundle, instant
   launch. Every addition is measured against that.
