# This Mac

The iPad build (TestFlight) also runs on an Apple silicon Mac. There it is
sandboxed, so it can't run a shell with your own file access. A `conch-server`
outside the sandbox does that, and the app reaches it as a server called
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

## Setting it up (prototype)

On a Mac the app has This Mac where the Mac app has the machine itself: first
in the server menu, and where **Open terminal**, **Open folder…** and **No
project** go. Until it is set up, any of them asks for that first.

1. In the app choose **Open terminal**, or **Set up This Mac…** in the server
   menu.
2. Copy the command and run it in Terminal:

       conch-server link ed25519:… --to '…/this-mac-link.json'

   It admits the app's key, turns the loopback listener on, leaves its identity
   in the app's own folder, and serves until you press Control-C. The app
   notices and connects.

The identity is the server's address and certificate, nothing secret. It comes
through the app's folder because another account on the Mac could be listening
on the port, but can't write there. The command also prints it, to paste into
the sheet if the app doesn't pick it up.

To undo it, run `conch-server direct off`, then find the app with
`conch-server devices list` and remove it with `conch-server devices revoke`.

## Limits today

- You start the server yourself, and it has to be on your `PATH` or run by its
  path. The plan is a signed helper app that installs it, keeps it running and
  replaces the copy and paste with one Allow click.
- The app can't update or restart the server over its own link.
- Port forwarding and the host facts in ⌘I still need SSH, so they don't work
  for This Mac.

## In the code

| Part | Where |
|---|---|
| `conch-server link` | `crates/conch-server/src/link.rs` |
| Loopback listener | `crates/conch-server/src/direct/mod.rs` |
| Pane list and projects | `term.list`, `crates/hut-proto/src/term.rs` |
| The app's side | `src-tauri/src/remote/this_mac.rs` |
| The sheet | `ui/src/thisMac.js`, `ui/src/thisMacSheet.js` |
| Its place in the menus | `onMac` in `ui/src/platform.js`, `home` in `ui/src/locations.js` |
