# term.hut's remote server (hut-server)

When you open a workspace on a remote server (server menu ▸
**+ Connect a server…**, which opens **Connect to a remote server** and
connects over SSH using your `~/.ssh` keys and config; after that, select the
server in the server menu and use the project menu's **+ Open folder on
{server}…** for each project), term.hut runs a small server
there, `hut-server`, the way Zed runs its remote server. It holds the files,
git, search, file watching and language servers for the workspace, and it keeps
running across dropped connections. When your laptop sleeps or the Wi-Fi
changes, term.hut reconnects to the same server and resends whatever was in
flight, and language servers stay warm. What it recovers from on its own is
in [remote-recovery.md](remote-recovery.md). This page covers what the
server needs from a host, and what to do when it can't start.

## What gets installed, and where

- **The binary.** `~/.hut_server/hut-server-{channel}-{version}`, for example
  `~/.hut_server/hut-server-stable-26.9.11`. Its version always matches the
  app's exactly, so updating term.hut installs a new server the next time you
  connect. The previous version is kept, and older ones are pruned when the
  disk fills up.
- **Supported hosts.** Linux on `x86_64-unknown-linux-musl` or
  `aarch64-unknown-linux-musl` (static binaries that run on any distro,
  Alpine included), and Apple Silicon macOS (`aarch64-apple-darwin`). Other
  hosts are refused before anything is downloaded, and SSH terminals still
  work on them.
- **Where it comes from.** The host downloads the release asset itself, with
  `curl` and then `wget`, from the term.hut release site (which redirects to
  the GitHub release asset):

  ```
  https://termhut.hutsonlabs.com/releases/download/v<version>/hut-server-stable-<version>-<target>.gz
  ```

  If the host can't reach it, term.hut downloads the asset on your machine
  (caching it in `~/.term-hut/server-cache/`) and uploads it over SFTP, or SCP
  if SFTP is unavailable. Either way the binary's SHA-256 must match the
  manifest compiled into the app before it is ever run.
- **Runtime state.** Sockets and the pid file are in
  `~/.local/share/term-hut/server_state/<id>/` on Linux
  (`~/Library/Application Support/term-hut/…` on macOS). If `$HOME` is too
  long for a socket path, or is on NFS, they move to
  `$XDG_RUNTIME_DIR/hut/` or `/tmp/hut-<uid>/`. The log is
  `server-<id>.log`, in `~/.local/share/term-hut/logs/` on Linux or
  `~/Library/Logs/term-hut/` on macOS. An idle server exits after 10 minutes
  with no connection. `<id>` is a short hash of the host and of this app
  install (a random id kept in `~/.term.hut/remote/` on your Mac), so two Macs,
  or a release and a dev build, working on the same account each run their own
  server instead of replacing each other's.

## Settings

- **`remote.server_dir`** (Settings ▸ General ▸ Remote ▸ server directory). Where the
  server is installed when `~/.hut_server` can't run programs, such as a
  `noexec` home directory. term.hut tries `$XDG_DATA_HOME/term-hut/server`
  first, then this directory. It must be absolute or start with `~/`, and it
  must be private to you, because nobody else may be able to swap the binary
  between its check and its launch.
- **`remote.upload_binary_over_ssh`**. Download the server on your machine and
  upload it, instead of having the host download it. Use it for hosts with no
  outbound internet access. The "Upload instead of download" button turns it
  on for one host; `th remote install` and `th remote doctor` take it as
  `--upload-binary-over-ssh`.

## When the server can't start

Terminals on a remote server don't go through the server. They use their own SSH
channel, as in Zed, so **a terminal on the host still works when the server is
down**. You can use it to fix whatever stopped the server. The channel runs
`hut-server attach <pane>`, which joins the pane's shell holder (its own
`hut-server hold` process, never the daemon). A holder pane lives on through a dropped connection, an app restart
and a killed daemon. From any plain terminal, `ssh -t <host>
~/.hut_server/hut-server-stable-<version> attach <pane>` (the installed
binary; see `remote.server_dir` for where else it may be) joins the same
shell (`~.` after Enter detaches, leaving it running), and `… holders`
lists the host's panes. A host the server can't be
installed on gets plain shells. (A tmux window left on a host by a
term.hut from before holders runs on as a legacy pane until it ends; no new
one is made.)

term.hut retries on its own first. It retries downloads, falls back to
uploading, reinstalls a corrupt binary once, moves off a `noexec` home, prunes
old versions when the disk is full, and restarts a crashed server. It keeps
retrying in the background after a disconnect. Only when all of that fails do
you see one message per workspace. The message says which step failed and on
which host, lists what was already tried, and offers the buttons below.

### `th remote doctor`

```sh
th remote doctor [user@]host[:port]          # or a ~/.ssh/config alias
th remote doctor --json build-box            # the report as JSON
th remote doctor --server-dir /opt/hut build-box
```

Doctor runs each stage of a connection in order and prints pass or fail for
each: connect, auth, probe, install, spawn, handshake, ping, and one read. A
failed stage shows the same error the app would show, including what was
tried and the suggested remedy. It uses its own server identifier, so it never
replaces a workspace's running server. It exits non-zero when a stage fails.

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
and reopening term.hut does, without the restart. Requests the old server
never answered are sent again if they only read, and edits it may or may not
have made are checked on the host, as after a crash. Open files, watches and
language servers are given back to the new server.

Use it when the workspace looks connected but nothing it asks for comes back.
The server answers the heartbeat on its own, so a request stuck on a hung
disk or a lock doesn't show as a lost connection, and Retry would resume the
same stuck server. After a request goes unanswered for 30 seconds (10 minutes
for searches, installs, copies and git's network operations) term.hut says
so, and after three in a row it offers Restart server. The incident message
offers it too when the server stopped answering. ⌘⇧R restarts the server
instead of retrying when requests have been timing out, or when you press it
again within two minutes of the last time.

### Reinstall server

Discards the installed binary on the host and installs it again, checking its
hash, then retries. Use it when the error says the binary failed verification,
or when `version` printed the wrong thing. term.hut already does this once on
its own, so a second failure usually means something on the host keeps
changing the file.

### Upload instead of download

Turns on `remote.upload_binary_over_ssh` for this host. term.hut then
downloads the server on your machine and uploads it over SSH, then retries.
It is offered when the host couldn't download from GitHub, for example because
it has no route out, a proxy blocks it, GitHub rate-limited it, or it has
neither `curl` nor `wget`.

### Set server directory…

Opens Settings ▸ General on its Remote row, where you set `remote.server_dir` to a directory on
the host that can run programs and that only you can write to. Retry
afterwards installs there. It is offered when `~/.hut_server` and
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

Copies the same report `th remote doctor` prints for this host to the
clipboard, followed by where the workspace's connection stands (its state,
its last error, requests waiting for an answer, timeouts in a row) and the
last 200 lines of term.hut's own log about this host. Every failure message
offers it. Paste the report into a bug report, since it names the failing
stage, what was tried, the host's platform, and what the app was waiting on.

term.hut's own log is `~/Library/Logs/term-hut/app.log` on macOS and
`~/.local/share/term-hut/logs/app.log` on Linux, kept to three files of
about 5 MB. It records each workspace's connection states and their errors,
every connect attempt, remedies, wake and network-change retries, request
timeouts, and the SSH connections dialed and dropped. Set `TERM_HUT_LOG`
(for example `TERM_HUT_LOG=debug`) before launching to record more.

### Copy install command

Copies the shell command that installs the server by hand: `curl` the release
asset from GitHub, then unpack it into place the way the automatic install
does. Paste it into a terminal on the host, adapting the download if the host
needs a proxy. It is offered when every automatic route failed: the host
couldn't download, the local download failed too, and no cached copy matched
this version. Retry then checks the binary's hash as usual, and uses it.
