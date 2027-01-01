# This Mac

The iPad build (TestFlight) also runs on an Apple silicon Mac. There it is
sandboxed, so it can't run a shell with your own file access. A `conch-server`
outside the sandbox, kept running by launchd, does that, and the app reaches it as a server called
**This Mac**. SSH plays no part.

## How it connects

- The link is the direct one: TLS 1.3 with X25519MLKEM768 only, a pinned server
  certificate, and the app's own Ed25519 key.
- The server listens on `127.0.0.1` and `::1` only (`remote.direct` is
  `"loopback"`) and isn't announced on the network.
- Files, git, search, agents and shells all ride that one session. Shells live
  in holders, so they outlast both the app and the server. When the link drops,
  a terminal waits and then carries on from the byte it had reached. What you
  type meanwhile is refused, not saved up.

## The window

macOS gives an iPad app a title bar and draws it at 77%. On a Mac the app undoes
both (`src-tauri/src/ios_mac_window.rs`): the page is zoomed back to the Mac's
own size, and runs up under a clear title bar with the window buttons where the
Mac app has them, in full screen and after a trip to another Space too. It also
empties the keyboard bar that UIKit docks along the bottom (`ios_keyboard.rs`)
and turns off the blur UIKit lays under an iPad's status bar. WebKit is
kept from treating a trip to another Space as the background, where it drops the
page's picture (`never_background`). The sidebar and top bar slide as one
finished picture, with the panels laid out once (`ui/src/shellSlide.js`). The
window part uses AppKit by name at run time,
since the iOS SDK doesn't have it: check it against App Review before a Mac
release.

## Setting it up

On a Mac the app has This Mac where the Mac app has the machine itself: first
in the server menu, and where **Open terminal**, **Open folder…** and **No
project** go. Until it is set up, any of them asks for that first.

1. In the app choose **Open terminal**, or **Set up This Mac…** in the server
   menu.
2. Copy the command and run it in Terminal, once. The app notices and connects,
   and the Terminal window can be closed.

The command is one line for `/bin/sh`, so it works from any shell. It:

1. downloads the `conch-server` of the app's own release, unless it is already
   installed. The app's manifest has the SHA-256 of the download and of the
   binary in it, and nothing runs, or takes the server's name, without both;
2. installs it in `~/.hutsonlabs/conch/server`, where Conch installs servers on
   any host;
3. runs `conch-server link ed25519:… --to '…/this-mac-link.json'`.

`link` admits the app's key, turns the loopback listener on, and installs the
LaunchAgent `dev.hutsonlabs.conch-server.this-mac`. That needs no sudo. It
starts the server now and at every login, and again if it stops. Once the
server answers, `link` leaves its identity in the app's own folder and ends. If
it can't (the port is taken, or macOS won't start it) it says why, and no
LaunchAgent is left. Running it again replaces the one before.

The identity is the server's address and certificate, nothing secret. It comes
through the app's folder because another account on the Mac could be listening
on the port, but can't write there. The command also prints it, to paste into
the sheet if the app doesn't pick it up.

A debug build of the app has no release to download: its command is
`conch-server link …`, with the one on your `PATH`. `link --foreground` serves
in the Terminal until Control-C and installs nothing; on Linux it always does.

## Updates

The app and the server can hold a session while their protocol version
(`PROTO_VERSION`) is the same, whichever release each is. So after the app
updates, it still connects to the older server, and asks it to update
(`server.update`):

- The app sends its release's version and hashes. The server builds the download
  address itself, and refuses anything that isn't a release version or is older
  than what it runs.
- It checks both hashes, and that the new binary runs and says the right
  version, before the new one takes the old one's place by rename. Then it
  exits, and launchd starts the new one. Shells are in their holders, so they
  keep running and carry on where they were.
- If any step before that fails, the old server stays and the app says why. It
  asks once each time the app runs, and doesn't retry.

Only the server launchd runs as This Mac offers this (the `update` capability).
An older server without it, or with an older protocol version, can't be asked:
the app opens the setup sheet, and its command installs the right one.

## Undoing it

    ~/.hutsonlabs/conch/server/conch-server-this-mac unlink

This stops the server and removes its LaunchAgent, turns the loopback listener
off and removes the app's key. Shells that are running stay.

## Limits today

- The first install is still a command to copy into Terminal. The plan is a
  signed helper app that replaces it with one Allow click.
- If a new server passes its checks but can't stay up, nothing goes back to the
  old one. Running the setup command again reinstalls it.
- Port forwarding and the host facts in ⌘I still need SSH, so they don't work
  for This Mac.

## In the code

| Part | Where |
|---|---|
| `conch-server link`, `unlink` | `crates/conch-server/src/link.rs` |
| The LaunchAgent | `crates/conch-server/src/agent.rs` |
| Updating itself | `crates/conch-server/src/update.rs`, `crates/hut-proto/src/update.rs` |
| Loopback listener | `crates/conch-server/src/direct/mod.rs` |
| Pane list and projects | `term.list`, `crates/hut-proto/src/term.rs` |
| The app's side | `src-tauri/src/remote/this_mac.rs` |
| The sheet | `ui/src/thisMac.js`, `ui/src/thisMacSheet.js` |
| Its place in the menus | `onMac` in `ui/src/platform.js`, `home` in `ui/src/locations.js` |
