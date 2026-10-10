# term.hut mobile — spec (draft)

Mockups: [docs/mockups/mobile/index.html](mockups/mobile/index.html). Open it in a browser.

## What it is

term.hut for iPhone, iPad and Android: the desktop app minus "this machine".
It connects over SSH **straight to each server**, runs the same `hut-server`
there, and attaches to the same tmux sessions. Nothing else needs to be up:
no `th web` host, no relay, and no Mac left awake. The one dependency is the
server you're working on, because that is where the code and the agents live.

On iPhone it follows iOS 27 navigation rather than copying the desktop
titlebar. On iPad it *is* the Mac app, in an iPadOS 27 window.

## Jobs, in priority order

1. **See what's waiting on you** across connected servers (fleet sheet).
2. **Unblock it in the live TUI**: open the project's tmux pane that is
   running that session, and answer there.
3. **Read what an agent changed**: agent review, as an editor view tab.
4. **Run a quick command** in the project's tmux session.
5. Read code with LSP, and make small edits.

## Non-goals

- **"This machine."** iOS can't spawn a shell. To reach your Mac's projects,
  turn on Remote Login and add the Mac as a server.
- **`th web` as a dependency.** It stays the route for a browser, and only that.
- **Push notifications or alerts outside the app** (removed 09-26, declined again 10-08).
- **Approve, stop or delete agent buttons.** The app is a viewer, not the
  owner, so you answer in the TUI.
- A split editor; drawing and BPMN editing (they open as read-only previews).

## Stack

| Layer | Choice | Status |
|---|---|---|
| Shell | Tauri 2 mobile from the **same `src-tauri` crate**, with a mobile entry point; iOS 17+, Android 10+ | new target |
| Local-only code | A `cfg(mobile)` switch turns off `portable-pty`, local tmux, `th` CLI and install, `th web`, local LSP, fonts and the updater | new switches |
| SSH | `russh` + `russh-sftp` in `ssh.rs`. Pure Rust, never runs the system `ssh` | exists |
| Remote server | `hut-proto`, `hut-client`, `hut-server`, `remote/transport.rs`, `remote/wake.rs` | exists |
| Terminals | SSH exec channel + tmux `-L hut` grouped sessions (`remote_attach_cmd`) | exists |
| UI | Same `ui/` over real Tauri IPC, plus an `html.mobile` layout | new layout |
| Keys | A P-256 key in the Secure Enclave or Android Keystore (`ecdsa-sha2-nistp256`), with a signer behind the same interface the ssh-agent path uses | new |
| Host config | An in-app server list replaces `~/.ssh/config`; known hosts in app storage | new |
| Plugins | `biometric`, `haptics`, `deep-link` (official), plus a small Keychain/Keystore plugin for the key handle | new |

### Why not…

- **Phone → `th web` host → servers.** That relies on a second machine being
  up and reachable, which is the problem we're solving. It stays the browser
  path, nothing more.
- **Native Swift/Kotlin.** That means rebuilding the UI twice and losing the
  shared `ui/` and Rust stack. Revisit only if xterm.js input on iOS proves
  unworkable.
- **React Native / Flutter.** A toolchain the repo deliberately avoids, and
  the terminal would still be xterm.js in a webview.

## Work list

### Rust

1. **Mobile build.** Add a `lib.rs` entry point
   (`#[cfg_attr(mobile, tauri::mobile_entry_point)]`), switch the local-only
   modules off with `cfg(mobile)`, and leave out commands that only make sense
   locally. Local-only crates must not end up in the iOS link.
2. **Device-key signer.** `ssh.rs` authenticates through an agent signer
   (`authenticate_publickey_with`). Add a signer backed by the Secure Enclave
   or Keystore. The key is created on first run, the public half is exported
   as OpenSSH text, and each use is gated by Face ID once per unlock. Importing
   a key file (passphrase in the Keychain) is the fallback.
3. **Host config and known hosts.** `ssh.rs` reads `~/.ssh/config` and
   `~/.ssh/known_hosts`. Put that behind a small `HostStore` trait: files on
   desktop, app storage on mobile. Trust on first use and the explicit Trust
   flow are unchanged; a changed key is still refused.
4. **"Password once" key install.** Authenticate with a password, append the
   device's public key to `~/.ssh/authorized_keys` over the same connection,
   and never store the password.
5. **Jump host (ProxyJump).** New for both apps: an SSH channel opened through
   a first connection.
6. **tmux size policy.** Mobile terminals attach with `-f ignore-size`
   (tmux ≥ 3.2), so a desktop's pane never reflows to phone width. A per-pane
   "fit to phone" reattaches without the flag.
7. **Foreground = wake.** Feed the app-resumed event into `remote/wake.rs`,
   so each connected server does a `--reconnect`. Server installs are keyed by
   an id per app install, so the phone runs its own `hut-server` instance and
   never replaces the desktop's.
8. **Agent → pane mapping.** Record which tmux window a TUI was opened in for
   a session, so the fleet can jump to it. If there isn't one, fall back to
   `claude --resume`, as ↵ does on desktop.

### UI

**iPhone (iOS 27).** There's no breadcrumb. The title says where you are,
the back button returns you, and the accessory takes you to where you were.

- **Tab bar, three tabs:** Servers · Fleet · Search. Search is the
  prominent tab inside the bar (iOS 27 moved it back in) and expands in
  place into a bottom search field.
- **Servers** is a navigation stack: the server list → a project → folders.
  A project's title (`term.hut ⌄`, subtitle `studio · main`) opens a menu of
  branches, worktrees and the server's other projects. That menu replaces
  the desktop's project menu.
- **Project views:** a bottom glass toolbar switches between Terminal,
  Files and Editor, with one contextual button beside it (keyboard / new
  file / edit). It isn't a second tab bar. The tmux windows are glass
  capsules under the nav bar. The editor's open tabs live in the title menu.
- **Return paths:**
  - Back, or swipe from the edge.
  - Press and hold Back for the whole stack.
  - A **bottom accessory** above the tab bar (Music's mini player pattern)
    reopens the last project at its view and pane.
  - Fleet and Search push onto the Servers stack, so Back from there leads
    where you came from.
- **Fleet tab:** grouped by state, with waiting on you first. Tapping a
  row opens the terminal on the agent's pane. Press and hold for Review,
  Open Project and Copy Session ID. There's no answer, stop or delete.
- **Typing:** the keyboard replaces the toolbar. Above it are a glass key
  row (Esc, sticky Ctrl, Tab, arrows, `| ~`) and, at a shell prompt
  (OSC 133), a compose line.
- **Styling:** iOS 27 Liquid Glass at the system default, which follows the
  user's clear-to-tinted slider. That means:
  - Native glass for bars, sheets, menus and the keyboard.
  - The hard scroll-edge blur.
  - The app's peach as the tint.
  - Catppuccin only inside terminal, code and diff content.

**iPad (iPadOS 27).** The macOS layout, so muscle memory carries over:

- The desktop titlebar in the same order: tree toggle · server · folder ·
  branch + ahead/behind + diff · LSP ·· palette · settings · more.
- The same panes, tab strips, ⌘1/⌘2, Split, ⌘⇧A palette and ⌘P.
- iPadOS 27 adaptations: traffic lights on the window, a left-aligned menu
  bar carrying the Mac app's menus (so ⌘ shortcuts are discoverable), an
  edge-to-edge sidebar, Settings as its own window, and Stage Manager for
  two projects side by side.
- A compact-width window falls back to the iPhone navigation.

**Shared:**

- `html.mobile` / `html.ipad` are set by the shell. New modules, pure logic
  with `ui/test` tests: `mobileNav.js` (tab stacks, back history,
  accessory state), `keyRow.js`, `composeLine.js`, `deviceKey.js`,
  `hostForm.js`.
- Reused as they are: `connectStages.js`, `serverPicker.js`, the fleet
  data, `agentReviewUi.js`, `keys.js`, `remoteIncident.js`.
- Native chrome (tab bar, nav bar, sheets, menus) should be real UIKit via
  a Tauri plugin where the webview can't match glass faithfully. Decide
  per component in Phase 0.

## Phases

| Phase | Scope | Exit criterion |
|---|---|---|
| 0 | iOS build boots the UI over IPC. Import a key file, add a server, connect, Terminal tab with key row and compose line, `ignore-size`, foreground reconnect. | Connect to a Linux box and the Mac from a phone over Tailscale, and type into a live Claude TUI. |
| 1 | Secure Enclave key, Face ID, password-once install, fleet sheet + agent → pane jump, Files and Editor tabs, agent review. | TestFlight; daily use for a week. |
| 2 | iPad layout, ProxyJump, Android. | — |

## Open questions

1. **Distribution:** TestFlight only, or the App Store? App review will need a
   demo server to connect to.
2. **Android timing:** Phase 2 as drafted, or alongside iOS? Tauri builds it
   cheaply, but it needs test hardware.
3. **Unattended agents stalled on a prompt** have no TUI to jump to. The draft
   keeps desktop behaviour: show the pending ask and offer nothing that
   pretends to answer it.
4. **License:** PolyForm Noncommercial on a store listing. How does a
   commercial user get a license?
