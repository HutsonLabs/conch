# This Mac

**No build of Conch uses this today.** It was made for the iPad app running on
an Apple silicon Mac, and was taken out of that app on 2026-12-31: the iPad app
is for the iPad, and the Mac app runs its own shells. What is left is the part a
sandboxed Mac app could use, with no way to it in the page:
`this_mac::available` answers false. The setup sheet, the menus and the code
that made the iPad app's window a Mac's are in the history, up to `726dbeef`.

An app in the App Sandbox can't run a shell with your own file access. A
`conch-server` outside the sandbox, kept running by launchd, does that, and the
app reaches it as a server called **This Mac**. SSH plays no part.

An iPad app that had This Mac saved drops it, with its projects, the next time
it starts (`drop_this_mac` in `src-tauri/src/anchors.rs`). On a Mac where the
setup command was run, the server stays until you [undo it](#undoing-it).

## How it connects

- The link is the direct one: TLS 1.3 with X25519MLKEM768 only, a pinned server
  certificate, and the app's own Ed25519 key.
- The server listens on `127.0.0.1` and `::1` only (`remote.direct` is
  `"loopback"`) and isn't announced on the network.
- Files, git, search, agents and shells all ride that one session. Shells live
  in holders, so they outlast both the app and the server. When the link drops,
  a terminal waits and then carries on from the byte it had reached. What you
  type meanwhile is refused, not saved up.

## Setting it up

The backend command `this_mac` gives the page a command to show, which the
person copies into Terminal and runs once. It answers that it is set up when the
server does.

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
on the port, but can't write there. The command also prints it, which
`this_mac` takes as `identity` if the file doesn't arrive.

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
`this_mac` answers `outdated`, and the setup command installs the right one.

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
| Dropping a saved one | `drop_this_mac` in `src-tauri/src/anchors.rs` |
