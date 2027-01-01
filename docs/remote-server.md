# Conch's remote server (conch-server)

When you open a workspace on a remote server (server menu ▸
**+ Connect a server…**, which opens **Connect to a remote server** and
connects over SSH using your `~/.ssh` keys and config; after that, select the
server in the server menu and use the project menu's **+ Open folder on
{server}…** for each project), Conch runs a small server
there, `conch-server`, the way Zed runs its remote server. It holds the files,
git, search, file watching and language servers for the workspace, and it keeps
running across dropped connections. When your laptop sleeps or the Wi-Fi
changes, Conch reconnects to the same server and resends whatever was in
flight, and language servers stay warm. What it recovers from on its own is
in [remote-recovery.md](remote-recovery.md). This page covers what the
server needs from a host, and what to do when it can't start.

## What a Linux host needs

Nothing beyond what the install already runs: the server is a static binary
(the `x86_64`/`aarch64` musl builds) with no shared libraries, so the install
does not install `libpam` or any other package on the host. Those builds are
made without the `pam` feature, so **password admission is refused** on a Linux
host (`method_not_allowed`); every key-based admission path works. Password
admission is available only in a build with the `pam` feature (default on for
macOS, which uses the system PAM stack); a Linux build that enables it needs
libpam at link time (`libpam0g-dev` on Debian/Ubuntu, `pam-devel` on Fedora)
and libpam at run time (`libpam0g` / `pam`). The desktop app does not link
libpam, so building Conch on Linux needs no PAM package.

## What gets installed, and where

- **The binary.** `~/.hutsonlabs/conch/server/conch-server-{channel}-{version}`, for example
  `~/.hutsonlabs/conch/server/conch-server-stable-26.9.11`. Its version always matches the
  app's exactly, so updating Conch installs a new server the next time you
  connect. Only the latest version is kept: each install deletes older ones
  (a pane still running on one keeps running), and empties and removes
  `~/.hut_server`, where releases through 26.11.10 installed. A newer version
  stays, so an older Conch on another machine never deletes it.
- **The old name.** Releases through 26.12.15 called the server `conch-server`
  and installed `hut-server-{channel}-{version}` in `~/.hutsonlabs/term.hut/server`.
  A host set up by one of those keeps working: a binary of this exact version
  there, under either name, is used as it is and where it is; older ones are
  pruned like any other, the old dir goes once it is empty, and a daemon or
  shell still running from one keeps running until you close it. Releases through
  26.12.15 stay downloadable under their `hut-server-…` asset names. The
  server's environment variables are `CONCH_SERVER_*`; the `HUT_SERVER_*`
  name of each is still read when the new one is unset.
- **The app dir.** History, agents, opening prompts, pane projects and the
  shell-integration scripts live in `~/.conch` on each host (`conch` and `th`
  are linked in its `bin/`). Releases through 26.12.15 used `~/.term-hut`: a
  host that has one keeps using it, and on a fresh host `~/.term-hut` is a
  link to `~/.conch`, so a command line or hook naming the old path works
  everywhere. On the Mac, Conch moves its own `~/.term-hut` to `~/.conch` at
  launch once no shell is running from it, and leaves the old path a link.
- **Supported hosts.** Linux on `x86_64-unknown-linux-musl` or
  `aarch64-unknown-linux-musl` (static binaries that run on any distro,
  Alpine included), and Apple Silicon macOS (`aarch64-apple-darwin`). Other
  hosts are refused before anything is downloaded, and SSH terminals still
  work on them.
- **Where it comes from.** The host downloads the release asset itself, with
  `curl` and then `wget`, from the Conch release site (which redirects to
  the GitHub release asset):

  ```
  https://hutsonlabs.com/conch/releases/download/v<version>/conch-server-stable-<version>-<target>.gz
  ```

  If the host can't reach it, Conch downloads the asset on your machine
  (caching it in `~/.conch/server-cache/`) and uploads it over SFTP, or SCP
  if SFTP is unavailable. Either way the binary's SHA-256 must match the
  manifest compiled into the app before it is ever run.
- **Runtime state.** Sockets and the pid file are in
  `~/.local/share/term-hut/server_state/<id>/` on Linux
  (`~/Library/Application Support/term-hut/…` on macOS). If `$HOME` is too
  long for a socket path, or is on NFS, they move to
  `$XDG_RUNTIME_DIR/hut/` or `/tmp/hut-<uid>/`. The log is
  `server-<id>.log`, in `~/.local/share/term-hut/logs/` on Linux or
  `~/Library/Logs/Conch/` on macOS. An idle server exits after 10 minutes
  with no connection. `<id>` is a short hash of the server version and the
  SSH account (`user@host:port`), so every device on one version shares one
  server per account (see below), while another version, or a dev build, runs
  its own beside it.

## One server, every device

A Mac and an iPad working on the same host account at the same version use
the same server. It serves any number of devices at once: each has its own
session, with its own replay buffer, so one device dropping off, sleeping or
reconnecting never disturbs another. Pushed updates (file changes, git
status, terminal output) go to every device, and a reply only to the one
that asked. A device that stops reading altogether is dropped once its
backlog passes 32 MB, and catches up when it reconnects, rather than holding
up the others.

- **A fresh connect joins.** When a device connects and finds the server
  already holding another device's session, it attaches to it as a new
  session. Only a server no other device holds a session in is replaced on
  a fresh connect, as before.
- **Terminals are shared.** A shell holder pane can be open on several
  devices at once. Each shows every byte once; the device that last focused
  or typed in a pane sets its size, and the others letterbox it.
- **Versions don't mix.** After you update Conch on one device, it
  installs and starts the new version's server; a device still on the old
  version keeps its own. Both reach the same shells, because shell holders
  belong to the account, not to a version.

To see who a server is serving, run on the host:

```sh
~/.hutsonlabs/conch/server/conch-server-stable-<version> status --identifier <id> [--json]
```

It prints whether the server runs, its pid, and the devices (client ids) it
holds a session for. `conch remote doctor` prints the same as its `daemon`
line.

## Reaching a server over Tailscale (opt-in)

SSH is the default and stays the only way to install a server. A host can
also open a second door: a tailnet listener in conch-server that carries the
same hut-proto frames into the same daemon, so a device with a Tailscale login
but no SSH keys (an iPad, say) reaches the same sessions, replay and shells.

- **Off by default.** Nothing listens until you turn it on for that host
  (the server's Tailscale toggle in the app, or `conch-server tailnet on|off|status`
  on the host).
- **Tailnet addresses only.** It binds the host's own Tailscale addresses
  (`100.x.y.z`, `fd7a:115c:a1e0::/48`), never `0.0.0.0` or a LAN address.
- **Who gets in: the host's owner, and only them.** For each connection
  conch-server asks the host's `tailscaled` (its LocalAPI WhoIs) who is
  calling, and admits it only when that is the Tailscale login that owns the
  host. Tagged devices, other users of the tailnet, a WhoIs that fails, and a
  host where `tailscaled` isn't running are all refused.
- **What stays on SSH.** Installing and upgrading the server, and the SHA-256
  check against the app's manifest, happen only over SSH; the listener serves
  a server that is already installed, at the app's exact version.
- **What stays gone.** Device pairing, invites, discovery and mTLS
  certificates don't come back: Tailscale's identity is the only one trusted.
  `src-tauri/tests/no_peer.rs` pins this.

## Settings

- **`remote.server_dir`** (Settings ▸ General ▸ Remote ▸ server directory). Where the
  server is installed when `~/.hutsonlabs/conch/server` can't run programs, such as a
  `noexec` home directory. Conch tries `$XDG_DATA_HOME/term-hut/server`
  first, then this directory. It must be absolute or start with `~/`, and it
  must be private to you, because nobody else may be able to swap the binary
  between its check and its launch.
- **`remote.upload_binary_over_ssh`**. Download the server on your machine and
  upload it, instead of having the host download it. Use it for hosts with no
  outbound internet access. The "Upload instead of download" button turns it
  on for one host; `conch remote install` and `conch remote doctor` take it as
  `--upload-binary-over-ssh`.

## When the server can't start

Terminals on a remote server don't go through the server. They use their own SSH
channel, as in Zed, so **a terminal on the host still works when the server is
down**. You can use it to fix whatever stopped the server. The channel runs
`conch-server attach <pane>`, which joins the pane's shell holder (its own
`conch-server hold` process, never the daemon). A holder pane lives on through a dropped connection, an app restart
and a killed daemon. From any plain terminal, `ssh -t <host>
~/.hutsonlabs/conch/server/conch-server-stable-<version> attach <pane>` (the installed
binary; see `remote.server_dir` for where else it may be) joins the same
shell (`~.` after Enter detaches, leaving it running), and `… holders`
lists the host's panes. A host the server can't be
installed on gets plain shells. (A tmux window left on a host by a
Conch from before holders runs on as a legacy pane until it ends; no new
one is made.)

Conch retries on its own first. It retries downloads, falls back to
uploading, reinstalls a corrupt binary once, moves off a `noexec` home, prunes
old versions when the disk is full, and restarts a crashed server. It keeps
retrying in the background after a disconnect. Only when all of that fails do
you see one message per workspace. The message says which step failed and on
which host, lists what was already tried, and offers the buttons below.

### `conch remote doctor`

```sh
conch remote doctor [user@]host[:port]          # or a ~/.ssh/config alias
conch remote doctor --json build-box            # the report as JSON
conch remote doctor --server-dir /opt/hut build-box
```

Doctor runs each stage of a connection in order and prints pass or fail for
each: connect, auth, probe, install, spawn, handshake, ping, and one read. A
failed stage shows the same error the app would show, including what was
tried and the suggested remedy. It uses its own server identifier, so it never
replaces a workspace's running server. Once the install passed it also prints
the host's live shell holders per version (`holders`) and the workspace's
server for this account and version (`daemon`: its identifier, whether it
runs, its pid, and the devices it serves). It exits non-zero when a stage
fails.

## The buttons

### Retry

Tries the whole connection again right away: connect, install if needed, start
the server, and resend queued requests. Every failure message offers it except
a host that can't run the server at all: after you fix the cause elsewhere
(add your key with `ssh-add`, trust the host key, set the server directory),
Retry is how the workspace picks the fix up. Waking your Mac or changing
networks triggers the same retry on its own, and so do the server menu's
"Reconnect" (⌘⇧R) and a successful check in the Remote server connection
dialog.

Retry never waits behind a connection attempt that is stuck (a slow upload,
a half-dead SSH connection): it abandons that attempt and starts a new one at
once. On a workspace that looks connected, Retry drops the link and resumes
the server on a new one.

### Restart server

Kills the server on the host and starts a fresh one, which is what quitting
and reopening Conch does, without the restart. Requests the old server
never answered are sent again if they only read, and edits it may or may not
have made are checked on the host, as after a crash. Open files, watches and
language servers are given back to the new server.

It is the one connect that replaces a server other devices share
(`conch-server proxy --replace`); an ordinary connect would join it. Shells are
untouched, since they live in their holders. The other devices see their
server go, find they can't resume their old session on the new one, and
start a fresh session there, joining it, on their own.

Use it when the workspace looks connected but nothing it asks for comes back.
The server answers the heartbeat on its own, so a request stuck on a hung
disk or a lock doesn't show as a lost connection, and Retry would resume the
same stuck server. After a request goes unanswered for 30 seconds (10 minutes
for searches, installs, copies and git's network operations) Conch says
so, and after three in a row it offers Restart server. The incident message
offers it too when the server stopped answering. ⌘⇧R restarts the server
instead of retrying when requests have been timing out, or when you press it
again within two minutes of the last time.

### Reinstall server

Discards the installed binary on the host and installs it again, checking its
hash, then retries. Use it when the error says the binary failed verification,
or when `version` printed the wrong thing. Conch already does this once on
its own, so a second failure usually means something on the host keeps
changing the file.

### Upload instead of download

Turns on `remote.upload_binary_over_ssh` for this host. Conch then
downloads the server on your machine and uploads it over SSH, then retries.
It is offered when the host couldn't download from GitHub, for example because
it has no route out, a proxy blocks it, GitHub rate-limited it, or it has
neither `curl` nor `wget`.

### Set server directory…

Opens Settings ▸ General on its Remote row, where you set `remote.server_dir` to a directory on
the host that can run programs and that only you can write to. Retry
afterwards installs there. It is offered when `~/.hutsonlabs/conch/server` and
`$XDG_DATA_HOME/term-hut/server` are both mounted `noexec`, or both refuse to
run the binary.

### Open terminal on host

Opens a terminal on the host over its own SSH channel. That works while the
server is down, so you can check disk space, permissions or mounts, or run the
install command yourself. It is offered for every workspace failure.

### Show server log

Opens the server's recent log lines, which the server streams to the app, in
an editor tab, where you can search and copy them (a crash's panic text is
there). It is offered when the server started but then stopped answering or
crashed. The
full log is `server-<id>.log` on the host (see "Runtime state" above).

### Copy diagnostics

Copies the same report `conch remote doctor` prints for this host to the
clipboard, followed by where the workspace's connection stands (its state,
its last error, requests waiting for an answer, timeouts in a row) and the
last 200 lines of Conch's own log about this host. Every failure message
offers it. Paste the report into a bug report, since it names the failing
stage, what was tried, the host's platform, and what the app was waiting on.

Conch's own log is `~/Library/Logs/Conch/app.log` on macOS and
`~/.local/share/term-hut/logs/app.log` on Linux, kept to three files of
about 5 MB. It records each workspace's connection states and their errors,
every connect attempt, remedies, wake and network-change retries, request
timeouts, and the SSH connections dialed and dropped. Set `CONCH_LOG`
(for example `CONCH_LOG=debug`; `TERM_HUT_LOG` still works) before launching to record more.

### Copy install command

Copies the shell command that installs the server by hand: `curl` the release
asset from GitHub, then unpack it into place the way the automatic install
does. Paste it into a terminal on the host, adapting the download if the host
needs a proxy. It is offered when every automatic route failed: the host
couldn't download, the local download failed too, and no cached copy matched
this version. Retry then checks the binary's hash as usual, and uses it.

## Decisions

The direct-link plan (`design/plans/conch-direct.html`, §3) resolved these on
2026-12-18. D2–D9 are the plan's text in short; D1 reverses the 2026-09-26
decision that there is no device identity and no discovery.

- **D1, device identity and discovery come back.** A running conch-server is
  discoverable. Only the first install uses SSH. A new device is admitted only
  by proving it can log in to the host account the server runs as (root or any
  other user). No approvals by other devices, no invites, no codes.
  `src-tauri/tests/no_peer.rs` allows device keys and discovery and still
  forbids device-to-device approval, invites and peer RPC.
- **D2, channel crypto.** TLS 1.3 with rustls 0.23 and aws-lc-rs,
  `X25519MLKEM768` only. Pinned keys (raw public keys, or pinned self-signed
  certificates if the spike says so).
- **This Mac.** An app in the App Sandbox could reach a `conch-server` on its own
  Mac over the same direct link on loopback only, admitted by a command the
  person runs (`conch-server link`). No build does today. See
  [this-mac.md](this-mac.md).
- **D3, where the server listens.** All interfaces, for intranets and tailnets.
  Every byte after TLS requires an admitted device. The port is `direct.port`,
  default 7488.
- **D4, server lifetime.** The server survives reboots. On Linux that is
  `systemd --user` with `loginctl enable-linger` via sudo at install; no sudo
  means the install stops, with no degraded mode. On macOS (an assumption) it
  is a LaunchDaemon with `UserName` set to the account, also via sudo.
- **D5, what SSH is for.** The first install only (and a reinstall if the
  server is wiped), plus a user-approved investigation when conch-server can't
  be reached but the host can. Upgrade, restart, holders and terminals move to
  the direct link before the default flips.
- **D6, discovery.** mDNS/Bonjour on the LAN, tailnet peers (probing this
  account's peers on the conch port), or a typed address. Not synced between
  devices. Only host name, port and server key fingerprint are announced, never
  account names.
- **D7, bastion-only hosts.** Not supported, and nothing is offered. Install
  refuses SSH routes through ProxyJump or ProxyCommand, and rolls back if the
  direct dial fails.
- **D8, upgrades.** Over the direct link, following from D5. Moved into phase 3,
  before the flip.
- **D9, plaintext tailnet listener.** Retired, and replaced by the PQ TLS
  listener on all interfaces. Tailscale WhoIs is no longer an identity, and the
  Tailscale toggle goes away.
