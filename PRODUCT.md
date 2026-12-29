# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

One HTML/CSS/JS UI (`ui/`) and one Rust crate (`src-tauri/`), shipped as:

- **macOS desktop app** (the primary target): Tauri v2 in a WKWebView, a
  signed and notarized Apple Silicon dmg, minimum macOS 11.
- **Linux desktop app**: the same app in WebKitGTK, as a deb, an rpm, a
  Flatpak bundle and the AUR's `conch-bin`.
- **iPhone and iPad app** (iOS/iPadOS 17+, TestFlight): the same crate's
  mobile build and the same `ui/` in a WKWebView, reaching servers over SSH
  only (iOS can't spawn a local shell). iPhone gets its own navigation
  (`html.mobile`); iPad keeps the Mac layout (`html.ipad`).
- **conch-server**: the headless daemon Conch installs on each remote host
  (Linux musl, Apple Silicon macOS); it holds files, git, LSP and shell
  holders for every device. No UI of its own.
- **Browser** (`conch web`, and the container image): the same `ui/` served
  over HTTP from a desktop or a Linux box.

The implementation surface is HTML/CSS/JS everywhere — not AppKit, UIKit,
SwiftUI or GTK — so native-platform component guidance does not apply. Which
platform's conventions a surface follows is set per platform (see "Native
feel" under Constraints).

## Users

Developers — on macOS first, Linux too, with an iPhone or iPad for checking
in on remote work — who live in a terminal and run coding agents — Claude Code by
default, though nothing in the app assumes it. They are working inside a
repository — often several at once, some of them on remote hosts over SSH —
moving between shell commands, reading and editing files, and delegating work to
an agent. They are expected to be expert with terminals and with their agent's
own CLI; they are not expected to have seen Conch's anchored-workspace model
before.

Intended for general public distribution to that audience, not as a personal
tool. First-run comprehension of the anchor model is therefore a real design
problem, not one that can be assumed away.

## Product Purpose

A local, agent-aware terminal for macOS and Linux, with an iOS/iPadOS
companion for remote hosts: PTY shell, file tree, code editor with
LSP, and the agents working on it in one window, working identically against a
local directory or a remote host over SSH. The agent itself runs in its own real
TUI, in an ordinary terminal tab.

It exists because running an agent in a plain terminal loses the context the
agent needs and the context the human needs — which directory, which branch,
which session, which files. Conch makes that binding explicit and durable.

Success is that a developer can leave, close the app, come back (or arrive from
another device over SSH) and find their work — agent session included — still
running and still attached to the right place.

## Positioning

Three claims together, none of which a neighboring terminal (Ghostty, iTerm,
Warp) or the bare Claude Code CLI can truthfully make as a set:

1. **Detached agents that outlive the app.** Agent sessions are not child
   processes. They run `nohup`'d behind a FIFO in `~/.conch/agents/<id>/` on
   whichever host owns them, appending to `out.ndjson`. Closing Conch leaves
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
and `~/.claude` credentials, so Conch contains zero Anthropic auth code.

## Operating Context

- The user's real day is inside a repo: run a command, read a diff, jump to a
  definition, hand a task to the agent, switch to another repo, come back.
- Panels: shells, files and agents share a panel's tab row; ⌘1…9 jump to the
  focused panel's tabs. A terminal tab is one shell; to see two things side
  by side, open a new panel to the right (⌘D) or below (⌘⇧D) and drag the
  divider. Panels nest as deep as the window has room for, and a remote
  workspace's panels follow its host, so a Mac and an iPad on the same
  conch-server show the same ones. The terminal session stays alive in every
  view.
- Interactive agent work happens in the `claude` TUI running in an ordinary
  terminal tab, in the anchor's cwd or worktree. Persistence is the tier every
  other shell in the app gets: a shell holder per shell (`conch-server hold`)
  reattaches the live TUI across a restart, and scrollback replays where a
  host can't run one — on a remote anchor as well as a local one, with the
  holder on whichever host owns the shell. Nothing to install. (Shells left
  in Conch's old tmux server at upgrade run on as legacy until they end.)
- Multiple concurrent workspaces, some local and some remote over SSH; every
  file/process backend command takes an optional connection, and local behavior
  is unchanged when it is absent.
- A terminal tab's title is the shell's (OSC 0/2) until the user renames
  it: double-click, F2, the tab's right-click or the palette sets a name or
  a prefix, and "automatic title" gives the shell's back. Editor tabs are not
  renameable — the filesystem owns their title. An agent is named by the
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
  is vendored under `ui/vendor/` as UMD/static files. The release bundles
  stay small (the dmg was ~5.4 MB when this was written) and should stay in
  that class. (Bun runs the tests; it is never part of what ships.)
- **One token set is the binding palette.** The `--ctp-*` token set authored
  in `index.html`'s `:root` (Catppuccin's slot names, kept as generic slots)
  is the single color identity across terminal, editor, and chrome. Default —
  Neutral Dark's greys with a violet accent — is the one built-in theme; every
  other theme is one of 57 picked from Gogh's (`ui/themes/gogh.json`, MIT), and
  `ui/src/themes.js` derives the whole token set from any theme's 19 colors,
  so every surface — the embedded diagram and drawing editors included —
  follows it rather than assuming a dark appearance. Chrome colors are
  `hsl()`/`hsla()`, the ANSI 16 the theme's own hex; JS
  consumers read them through `ui/src/theme.js`, which normalizes to
  comma-form `rgba()` because xterm cannot parse anything else with alpha.
- **Native feel, per platform.** On macOS: overlay titlebar, real traffic
  lights, system window behavior, Mac-standard shortcuts; it must read as a
  Mac app, never as a web page in a frame. On Linux: an undecorated window
  with the page's own controls, following GTK's titlebar settings
  (`desktopChrome.js`: button layout, titlebar clicks), with the same
  shortcut map as the Mac. On iPhone: iOS navigation (tab bar,
  back stack, sheets, 44pt targets), Conch's own styling rather than
  imitation system glass. On iPad: the Mac layout, adapted to iPadOS
  windows. The browser build follows whichever of these the device is.
- **Keyboard-first.** It is a terminal before it is anything else; every action
  should be reachable without the mouse (on a phone, a key row and a compose
  line stand in for the missing keys).

Technical: xterm.js over libghostty is a settled decision (Tauri's UI is a
webview; libghostty's C API is alpha and renderer-less as of mid-2026). A WASM
frontend is likewise rejected — it would still wrap xterm.js through JS interop.

Undecided: pricing and commercial licensing terms (the source license is
PolyForm Noncommercial; commercial use needs a separate license).

## Brand Commitments

- Name: **Conch** (term.hut until 27.1; the CLI is `conch`, with `th` kept). Bundle identifier
  `com.hutsonlabs.termhut`. Owned by HutsonLabs.
- The Default theme as the visual identity (see Constraints).
- Existing app icon at `src-tauri/icons/`.
- The README's voice — precise, technical, reasons stated, decisions justified
  with their tradeoffs — is the product's voice.

## Evidence on Hand

- Source: private repo `HutsonLabs/conch` on Spaces (repos.hutson.cloud).
  Release assets: the releases of the private `github.com/HutsonLabs/conch`
  (releases only, no source), served to the public through
  `hutsonlabs.com/conch`.
- Shipped artifacts per release: a signed and notarized aarch64 dmg
  (`releases/Conch_<version>.dmg`, minimum macOS 11.0) and its updater
  bundle; Linux deb and rpm (package `conch`) and Flatpak bundle, plus the
  AUR package `conch-bin` built from the debs (`packaging/aur/`); conch-server binaries
  for each supported host; the container image; the iOS/iPadOS build on
  TestFlight (`scripts/testflight.sh`).
- Distribution that exists: the download page at `hutsonlabs.com/conch`,
  the releases-only GitHub repo, and a Homebrew cask, `hl-conch` in the
  `hutsonlabs/tap` tap (`scripts/ci/brew-cask.sh`, run after each release).
- Design specs written before the code, now implemented, are in history
  (`docs/README.md` lists where): `docs/anchored-workspaces.md`,
  `docs/ssh-design.md`, `docs/detached-agents.md`.
- Deliberately absent — must not be fabricated: no users, no download counts,
  no testimonials, no case studies, no press, no benchmarks. The download
  page is the only public surface; a fuller marketing site is legitimate
  future work.

## Product Principles

1. **The app is a viewer, not the owner.** Sessions, shells, and agents belong
   to the host and outlive the window. Design must never imply that closing
   Conch ends work.
2. **Context is bound, not remembered.** Directory, agent session, branch, and
   editor move as one unit. Anything that lets them drift apart is a bug.
3. **Remote is not a lesser mode.** An SSH workspace behaves exactly like a
   local one; local behavior is never degraded to accommodate it.
4. **Inherit, don't reimplement.** Auth, session naming, permission modes, and
   the agent protocol come from the agent's own CLI, and interactive work goes
   to that CLI's own TUI rather than a rendering of it. Prefer the official
   mechanism over a hand-rolled one, and say so when declining an undocumented
   surface. One exception: the chat view (the `conch-chat` mod) draws a live
   Claude Code session as a chat. It is off by default, the session stays the
   CLI's own TUI underneath, and the terminal is one click away.
5. **Weight is a feature.** No build step, no framework, small bundle, instant
   launch. Every addition is measured against that.
