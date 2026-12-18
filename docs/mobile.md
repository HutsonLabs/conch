# Conch mobile — spec

The iOS/iPadOS app ships (TestFlight, from the same `src-tauri` crate); this
was its design spec and is kept because the code cites its sections. Where it
and the code disagree, the code wins. Since it was written, remote terminals
moved from tmux to `hut-server` shell holders (`hut-server attach <pane>`),
so read "tmux window" below as "holder pane". Android was never built.
`?mobile=1` previews the phone layout in any browser, and
`bun ui/e2e/mobileShots.js` renders it.

TestFlight builds (`scripts/testflight.sh`, the release workflow's
`testflight` job) carry the release's ID, `YYMMDD.HHMM.N`
(`scripts/version.sh`), as their build number (CFBundleVersion), the same
version the app reports everywhere else. Their marketing version
(CFBundleShortVersionString, what TestFlight shows) is the number the next App
Store version will have, `yy.m`, asked of App Store Connect
(`scripts/asc_beta.py --next-marketing`): the open App Store version's, else
the month after the last approved one, else next month's. So every build in
December 2026 is 27.1, each with its own build number.

## What it is

Conch for iPhone, iPad and Android: the desktop app minus "this machine".
It connects over SSH **straight to each server**, runs the same `hut-server`
there, and attaches to the same shell holders. Nothing else needs to be up:
no `conch web` host, no relay, and no Mac left awake. The one dependency is the
server you're working on, because that is where the code and the agents live.

On iPhone it follows iOS 27 navigation rather than copying the desktop
titlebar. On iPad it *is* the Mac app, in an iPadOS 27 window.

## Jobs, in priority order

1. **See what's waiting on you**: waiting and working counts on each
   project row in the server list.
2. **Unblock it in the live TUI**: open the project's terminal tab that is
   running that session, and answer there.
3. **Read what an agent changed**: agent review, as an editor view tab.
4. **Run a quick command** in one of the project's shells.
5. Read code with LSP, and make small edits.

## Non-goals

- **"This machine."** iOS can't spawn a shell. To reach your Mac's projects,
  turn on Remote Login and add the Mac as a server.
- **`conch web` as a dependency.** It stays the route for a browser, and only that.
- **Push notifications or alerts outside the app** (removed 09-26, declined again 10-08).
- **Approve, stop or delete agent buttons.** The app is a viewer, not the
  owner, so you answer in the TUI.
- **Split terminals.** One shell per terminal tab, on iPhone and iPad.
- A split editor; drawing and BPMN editing (they open as read-only previews).

## Stack

| Layer | Choice | Status |
|---|---|---|
| Shell | Tauri 2 mobile from the **same `src-tauri` crate**, with a mobile entry point; iOS 17+, Android 10+ | new target |
| Local-only code | A `cfg(mobile)` switch turns off `portable-pty`, local shells, `conch` CLI and install, `conch web`, local LSP, fonts and the updater | done |
| SSH | `russh` + `russh-sftp` in `ssh.rs`. Pure Rust, never runs the system `ssh` | exists |
| Remote server | `hut-proto`, `hut-client`, `hut-server`, `remote/transport.rs`, `remote/wake.rs` | exists |
| Terminals | SSH exec channel running `hut-server attach <pane>` into the pane's shell holder | exists |
| UI | Same `ui/` over real Tauri IPC, plus an `html.mobile` layout | new layout |
| Keys | A P-256 key in the Secure Enclave or Android Keystore (`ecdsa-sha2-nistp256`), with a signer behind the same interface the ssh-agent path uses | new |
| Host config | An in-app server list replaces `~/.ssh/config`; known hosts in app storage | new |
| Plugins | `biometric`, `haptics`, `deep-link` (official), plus a small Keychain/Keystore plugin for the key handle | new |

### Why not…

- **Phone → `conch web` host → servers.** That relies on a second machine being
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
6. **Size policy** (first drafted for tmux; holders keep the same rule). A phone
   attaching while a desktop is on the project reflows nothing. Using a
   terminal claims its size: the device that last focused or typed in a
   pane sets it, so a TUI like Claude Code redraws at the phone's width
   while the phone is using it, and the desktop takes its size back on a
   window focus or tab switch. Other devices letterbox the pane.
7. **Foreground = wake.** Feed the app-resumed event into `remote/wake.rs`,
   so each connected server does a `--reconnect`. Server installs are keyed by
   an id per app install, so the phone runs its own `hut-server` instance and
   never replaces the desktop's.

### UI

**iPhone (iOS 27).** There's no breadcrumb. The title says where you are,
the back button returns you, and the accessory takes you to where you were.

- **Tab bar, two tabs:** Servers · Search. Search is the
  prominent tab inside the bar (iOS 27 moved it back in) and expands in
  place into a bottom search field.
- **Servers** is a navigation stack: the server list → a project → folders.
  A project's title (`term.hut ⌄`, subtitle `studio · main`) opens a menu of
  branches, worktrees and the server's other projects. That menu replaces
  the desktop's project menu.
- **Project views:** a bottom toolbar switches between Terminal,
  Files and Editor, with one contextual button beside it (keyboard / new
  file / edit). It isn't a second tab bar. The terminal tabs are the
  desktop's tab row inside the terminal pane, each holding exactly one
  shell: there's no Split, and a tab split on the desktop arrives as
  one tab per pane. The editor's open tabs live in the title menu.
- **Return paths:**
  - Back, or swipe from the edge.
  - Press and hold Back for the whole stack.
  - A **bottom accessory** above the tab bar (Music's mini player pattern)
    reopens the last project at its view and pane.
  - Search pushes onto the Servers stack, so Back from there leads where
    you came from.
- **Search tab:** projects across connected servers and files in the
  current project (`fs_search`), current project first.
- **Scrolling:** a drag (and a flick, with momentum) moves the terminal's
  scrollback; in a full-screen program each row is a wheel notch, so the
  program scrolls itself. With the keyboard up, the bars, screens, panes and
  sheets stand on it and still scroll, and a focused field scrolls into view.
- **Settings** leave out what only works on a desktop (`desktop: true` in
  settingsModal.js): the conch CLI, updates, the quick
  terminal, editor shortcut tips, inline completion, open-elsewhere.
- **Typing:** the keyboard replaces the toolbar. Docked on its top edge is a key
  row (Esc, sticky Ctrl, Tab, arrows, `| ~`) and, at a shell prompt
  (OSC 133), a compose line.
- **Styling:** Conch's own, not imitation Liquid Glass. The app is
  Tauri, so the screen is a WKWebView: it can blur but can't lens or
  refract, and blurring over a live xterm canvas repaints every frame.
  - Opaque chrome from the desktop tokens: base bars with a surface
    hairline, mantle cards, `.modal` sheets, `.tree-menu` context menus,
    `.toast`s with a colored edge, mauve for selection and primary actions.
    44pt touch targets.
  - iOS draws only the status bar, the keyboard (dark via `color-scheme`),
    Face ID (`tauri-plugin-biometric`), the share sheet and file importer.
  - Webview chores: `env(safe-area-inset-*)`; the shell hides WKWebView's
    form accessory bar (`ios_keyboard.rs`) so the key row sits on the keyboard; edge-swipe
    back and sheet drags in `mobileNav.js`; `-webkit-touch-callout: none`
    on chrome; inputs that don't zoom on focus; Maple Mono bundled (iOS has
    no user font directory for `fontloader.js`).

**iPad (iPadOS 27).** The macOS layout, so muscle memory carries over:

- The desktop titlebar in the same order: tree toggle · server · folder ·
  branch + ahead/behind + diff · LSP ·· palette · settings.
- The same panes, tab strips, ⌘1…9 and ⌘P. Terminal tabs don't split
  (no ⌘D / ⌘⇧S): one shell per tab, as on iPhone.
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
- Reused as they are: `connectStages.js`, `serverPicker.js`,
  `agentReviewUi.js`, `keys.js`, `remoteIncident.js`.
- Native: only what a webview can't draw (above). On iPad the window
  controls and menu bar are iPadOS's; Tauri 2's menu API is desktop-only,
  so a small Swift plugin builds the menus and forwards commands.

## Phases

| Phase | Scope | Exit criterion |
|---|---|---|
| 0 | iOS build boots the UI over IPC. Import a key file, add a server, connect, Terminal tab with key row and compose line, `ignore-size`, foreground reconnect. | Connect to a Linux box and the Mac from a phone over Tailscale, and type into a live Claude TUI. |
| 1 | Secure Enclave key, Face ID, password-once install, Files and Editor tabs, agent review. | TestFlight; daily use for a week. |
| 2 | iPad layout, ProxyJump, Android. | — |

## Open questions

1. **Distribution:** TestFlight only, or the App Store? App review will need a
   demo server to connect to.
2. **Android timing:** Phase 2 as drafted, or alongside iOS? Tauri builds it
   cheaply, but it needs test hardware.
3. **License:** PolyForm Noncommercial on a store listing. How does a
   commercial user get a license?
