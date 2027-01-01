# Conch mobile — spec

The iOS/iPadOS app ships (TestFlight, from the same `src-tauri` crate); this
was its design spec and is kept because the code cites its sections. Where it
and the code disagree, the code wins. Since it was written, remote terminals
moved from tmux to `conch-server` shell holders (`conch-server attach <pane>`),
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
the month after the last approved one, else next month's, and never lower than
a version TestFlight already has. So every build in
December 2026 is 27.1, each with its own build number.

## What it is

Conch for iPhone, iPad and Android: the desktop app minus "this machine".
It connects over SSH **straight to each server**, runs the same `conch-server`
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
| Remote server | `hut-proto`, `hut-client`, `conch-server` (the `conch-server` binary), `remote/transport.rs`, `remote/wake.rs` | exists |
| Terminals | SSH exec channel running `conch-server attach <pane>` into the pane's shell holder | exists |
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
   an id per app install, so the phone runs its own `conch-server` instance and
   never replaces the desktop's.

### UI

**iPhone (iOS 27).** The design is [design/iphone](../design/iphone/)
(the mockups) and [design/plans/iphone-redesign.md](../design/plans/iphone-redesign.md)
(the plan); `bun ui/e2e/mobileShots.js` shoots every screen under its
mockup ID (`now-A`, `session-F`). There's no breadcrumb: the title says
where you are, Back returns you, and the accessory takes you back to the
session you were in. A router (`mobileRouter.js`) draws every screen from
its own module (`mobileView<Name>.js`); `mobileNav.js` keeps a push stack
per tab and the place the app reopens on.

- **Tab bar:** a floating glass capsule with **Now · Projects · Settings**,
  and **Search** as a separate circle at its end. Scrolling a list down
  minimizes the bar to the current tab's circle. Now's tab carries a badge:
  how many agents are waiting on you.
- **The accessory:** the last live session, riding above the tab bar on the
  tab roots (not on Search, not on a pushed screen): what's in it, its
  project and server, and whether it waits on you. A tap opens it.
- **Now:** every agent on every connected server, grouped Waiting on you ·
  Working · Done recently, each a row that opens its session. Above them a
  strip of the servers; a tap on one (or the filter circle) narrows the list
  to it, and the filter is kept on this device.
- **Projects:** one section per server, its health as a shape and a word,
  with the server's ⋯ (Add project, Edit server, Install key, Forget
  server). Each project row shows its branch, ↑/↓, and how many of its
  agents wait or work. Add server is the + in the top bar. A server that
  can't be reached keeps its header and an inline error row with Reconnect,
  and lists no projects.
- **Pushed screens** hide the tab bar and the accessory. Back, a swipe from
  the left edge, or a press and hold on Back for the whole stack:
  - **Project:** the name as the large title, the branch capsule (its
    branch sheet) and the server with its health, then Sessions · Files ·
    Changes (remembered per project). Sessions lists the agents first (in
    the session bar's order, then the agents no tab here shows), then the
    shells. Files browses the project on its server with a find field and
    opens a file in the editor; Changes stages, unstages (or swipe), commits,
    and syncs or pushes with one button, and Discard asks first. New agent
    (the one primary button) and New shell sit at the bottom.
  - **Session:** the terminal full bleed, with glass over it: Back, a title
    capsule (the session · its project, and its state), ⋯, and at the bottom
    the session bar (the project's sessions; swipe it sideways to move
    between them) beside the keyboard button. The keyboard never opens by
    itself: a tap in the terminal or the button brings it. With it up, the
    key row docks on it (Esc, sticky Ctrl, Tab, arrows, combos like ^C) and,
    at a prompt the shell announced (OSC 133) or an agent's input box, a
    compose line where nothing is sent until Return. On its side with the
    keyboard up the layout goes short (no compose line). ⋯ holds the
    terminal's text size (A− · 13 pt · A+), Rename, Copy screen, Select
    text, Customize keys, the D-pad, Review changes (an agent's), and Close
    session.
  - **Review:** what one agent changed, read-only: a summary, every file it
    touched (its kind of change, the turn that made it, +/−), its commits,
    and apart, what changed in the tree while it ran but wasn't its doing.
    A file opens its diff with folding hunks (the folds are this device's
    view state only) and a pager over the files. Press and hold a line for
    Quote in session (into the session's compose line), Copy line, Copy
    path:line and Open the file. There's no Keep, Undo or Approve: to ask
    for a change, open the session and say so.
- **Search:** the bar becomes one field at the bottom, the other tabs folded
  into a circle. It finds sessions, projects, commands and files across
  every connected server, with scopes and counts; opened, it shows your
  recent searches and the places you recently opened from it (kept on this
  device). Return opens the first result, and Back comes back to Search.
  The field isn't focused until you tap it.
- **Settings:** one grouped list — your servers (a tap pushes the server:
  its state, address, Reconnect and projects), this iPhone's key (Copy,
  Share, and install it on a server with its password, once), Display
  (Appearance, the terminal text size, Keyboard), then the rest of the app's
  settings one push away. Appearance holds the theme grid (Dark / Light),
  the app icon, the terminal text with a preview, and the fonts. Settings
  leave out what only works on a desktop (`desktop: true` in
  settingsModal.js), and the UI scale is hidden: the phone's text follows
  Dynamic Type. Claude mods are a connected server's: a switch per mod, with a
  host picker when more than one is connected. The Claude button's sheet on a
  session has Mods settings, which opens it on that session's server.
- **Settings › Keyboard:** everything about sending keys: the key row (its
  editor is the same sheet as ⋯ › Customize keys) and the D-pad — a
  preview, the switch, the hand, the size, and the fade and repeat, each
  with its timing in words (`mobile.dpad`, `.hand`, `.size`, `.fade`,
  `.repeat`).
- **The D-pad:** four arrow wedges round a center Enter on one circle of
  thin glass over the terminal, with the keyboard down. It sends keys and
  nothing else. A press sends at once and holding repeats (after 400ms,
  every 83ms); untouched for 4s it fades to 35% (not under VoiceOver,
  Increase Contrast or Reduce Transparency), and a faded pad's first touch
  still sends. Drag it by its grabber to one of four spots (remembered per
  orientation), or flick it to the edge to tuck it into a tab. Turned on
  from the session bar's switch or ⋯, the top and the bar stay until your
  first press folds them; the title capsule brings them back. On its side
  with the keyboard down it becomes a 160pt column on the hand's side with
  the title and tools.
- **Other devices' agents:** Now, Projects and Search show every agent on
  every server, whichever device started it. Opening one that runs in a
  pane on the server attaches that pane here, read-write, so you answer it
  right there; ⋯ › Close tab closes it on this phone and the session runs
  on where it started. An agent no pane shows (a background Claude session,
  a `conch agent run` agent) opens a new shell in its project on its server
  running the `mobile.agentsCommand` setting (default
  `claude agents --dangerously-skip-permissions`; blank, just the shell).
- **Close session** (⋯, last and red; the ✕ on a project's Sessions row)
  ends any session with a shell, whichever device started it, and always
  asks first: "Close “<name>”?", saying it ends the shell (and the agent
  running in it, whether that agent is waiting or working, and that another
  device started it) and closes its tab, on every device. It ends the holder
  as the desktop's Shell sessions panel does, or a plain shell by closing its tab.
  A project's ⋯ › Close all sessions ends them all behind one question. The
  last one closes like any other: a project can stand without a terminal,
  and the phone starts one only when you ask (New shell, New agent, or
  opening an agent no pane shows).
- **States,** in plain words with the one next step: first run (no servers
  yet: what the app does, a worked example, and Add server); a session's server connecting, in
  stages ("Step 2 of 3"); a dropped link (a banner says what's safe, the
  terminal dims but stays readable, typing waits, Retry now); an
  unreachable server (its header and error row, no projects); offline (the
  bar drops its badge and accessory); and an agent that ended (its
  transcript stays, "Ended · 9:27", with New session and Review). Every
  state is a shape and a word, never colour alone.
- **Accessibility:** every control is 44pt to the finger (an invisible hit
  slop where it's drawn smaller) and has a name; a row is one element that
  VoiceOver reads as one sentence, the session bar and the server strip are
  adjustables. Larger Text up to the accessibility sizes; there the bars
  keep their size and a long press shows the large content viewer, and the
  D-pad starts Large. Reduce Motion stills the working ring and turns
  slides into fades; Reduce Transparency makes the glass solid with a
  border; Increase Contrast strengthens labels, hairlines and glass. State
  words keep 4.5:1 contrast in light and dark themes. News that arrives
  without a tap (an agent starts waiting, finishes; a server drops and comes
  back) is spoken once, politely.
- **Scrolling:** a drag (and a flick, with momentum) moves the terminal's
  scrollback; in a full-screen program each row is a wheel notch, so the
  program scrolls itself. A long press on the terminal opens its menu (Paste,
  Select text).
- **Styling:** Conch's own glass controls over solid content, from the
  desktop's theme tokens; every theme, light or dark, paints it. The app is
  Tauri, so the screen is a WKWebView: it can blur but can't lens or
  refract. iOS draws only the status bar, the keyboard, Face ID, the share
  sheet and the file importer. Webview chores: `env(safe-area-inset-*)`;
  the shell hides WKWebView's form accessory bar (`ios_keyboard.rs`) so the
  key row sits on the keyboard; `-webkit-touch-callout: none` on chrome;
  inputs that don't zoom on focus; Maple Mono bundled (iOS has no user font
  directory for `fontloader.js`).

**iPad (iPadOS 27).** The macOS layout, so muscle memory carries over:

- The desktop titlebar in the same order: tree toggle · server · folder ·
  branch + ahead/behind + diff · LSP ·· palette · settings.
- The same panes, tab strips, ⌘1…9 and ⌘P. Terminal tabs don't split
  (no ⌘D / ⌘⇧S): one shell per tab, as on iPhone.
- iPadOS 27 adaptations: traffic lights on the window, a left-aligned menu
  bar carrying the Mac app's menus (so ⌘ shortcuts are discoverable), an
  edge-to-edge sidebar, Settings as its own window, and Stage Manager for
  two projects side by side.
- UIKit says the device is an iPad (`__HUT_IPAD__`), not the user agent.
- It is for the iPad. Run on a Mac it has servers only, no shell on the Mac
  itself and no window of the Mac's own; the Mac app is for that.
- Every panel shows, as on the Mac. In a window under 700pt (Slide Over, a
  small Stage Manager window) one shows, and the sidebar slides over it.
- The sidebar and top bar slide as one finished picture, the panels laid out
  once (`shellSlide.js`), so a terminal doesn't refit on every frame.
- With no trackpad or mouse the top bar stays pinned and dialogs take a
  finger's sizes.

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
