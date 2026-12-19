# How Conch recovers a remote workspace

What Conch does on its own when something goes wrong between the app and a
remote host's `conch-server` ([remote-server.md](remote-server.md) covers
installing it and the buttons you see when recovery runs out). This page used
to be part of the remote-server design plan. `src-tauri/tests/failure_matrix.rs`
reads the two sections below. Every row of the table and every guarantee must
point there at a test that runs, so change the wording of a row in both places.

### Forgive automatically

Each recovery is ordered, bounded, and logged. A recovery never repeats
forever, and never happens without leaving a record.

| Failure | Automatic recovery |
| --- | --- |
| Remote download fails (no route to GitHub, 403/429, TLS, proxy) | Retry with backoff (1 s, 4 s), then `wget`, then download locally and upload via SFTP, falling back to SCP, as Zed does. The local copy is cached at `~/.term-hut/server-cache/` and verified, so the next host needs no download. |
| Local download fails too | Use the cache if the version matches. Otherwise the error is `Fixable` and offers "Copy install command". |
| Interrupted transfer / partial `.gz` | Temp names plus atomic `mv` mean nothing half-written is ever used. The retry starts clean. |
| Existing binary corrupt (hash mismatch, or `version` fails or prints the wrong version) | Delete it and reinstall **once**. A second failure is `Bug`, with both hashes in `tried[]`. |
| `$HOME` mounted `noexec` / exec permission denied | Try `$XDG_DATA_HOME/term-hut/server`, then a `remote.server_dir` setting. If both fail, the error is `Fixable` and names the setting. |
| Disk full / quota | Prune every `conch-server-*` (and legacy `hut-server-*`) version older than the current one (holders on an old one keep running from the deleted file; every successful install prunes the same way), then retry once. Otherwise `Fixable`, with the path and the free space. |
| Socket path too long (>~100 bytes) or `$HOME` on NFS | Short state dir at `$XDG_RUNTIME_DIR/hut` or `/tmp/hut-<uid>` (0700, owner-checked). |
| Stale pid file / orphan sockets / old daemon still running | Clean up and restart (the Zed proxy behavior). |
| Proto mismatch at handshake | Because of the exact-version rule, this means an old daemon is running: kill it, start the right one, retry once. |
| Daemon crash (panic) | The proxy restarts it and the client rehydrates the session. Crash-loop breaker: 3 crashes in 5 min → stop, `Bug`, with the panic text from the server log. |
| Link drop / sleep / Wi-Fi change | Zed's heartbeat, reconnect, and flush. **In addition,** after the 3 Zed attempts, keep a slow background retry (every 30 s, backing off to 5 min). The attempt counter resets on macOS wake and on network-reachability changes. |
| Host outside the supported targets | `Unsupported`, detected at `Probe` before any download. |
| Long sleep with a busy shell (its output outran the holder's buffer) | On wake the pane resumes from the last byte its tab showed (`from_seq`), on its own channel while the session reconnects. The holder answers `Gap`, so the pane gets the holder's snapshot and is repainted to its current screen, not left blank or started fresh. Modes a program left on (alternate screen, mouse) are turned off first, and scrollback stays. Then the pane goes back to the session. |
| Daemon crash mid-output in a shell | The pane's own `conch-server attach` takes over from the last byte its tab showed. If the holder no longer has it, the `Gap` repaints the pane from the holder's snapshot. Once a fresh daemon runs, the pane goes back to it from where the tab is. |
| Another device on the same daemon drops and rejoins | Each device has its own session and replay buffer on the daemon it shares (one per host account × version), so one device's drop and `--reconnect` never touches another's. A pane both show is re-attached from where the rejoining tab is; the other tab drops the output it already showed, so neither loses or repeats a byte. |
| Daemon crash with two devices on it | Both resumes find no daemon, so both connect afresh: the first starts a new daemon and the second joins it (the daemon records a device before its session answers, so a second fresh connect never takes the new daemon for nobody's and replaces it). Each pane re-attaches from where its tab is. |
| Restart server while another device shares the daemon | Restart server (`proxy --replace`) is the one fresh connect that replaces a shared daemon. Holders keep every shell. The other devices' resumes are refused by the new daemon, so they start a fresh session there, joining it. |
| Two app versions on one host account | Each version runs its own daemon (another identifier, another installed binary), and both reach the same shell holders, which belong to the account. One version's daemon dying leaves the other's devices working. |
| Replay overflow (the daemon's event budget dropped a shell's output) | Output past the next byte the pane expected, or a `term.gap`, makes the pane ask for `term.snapshot` and repaint from it. Terminals are never forced fresh. When the session itself starts again with a fresh daemon, the rest of it restarts as before, while each pane attaches from where its tab is and repaints from a snapshot if the holder no longer has those bytes. |
| Tailnet link drops mid-session (Tailscale down on either device, or `conch-server tailnet off`) | Each attempt dials the host's tailnet listener first and takes SSH when nothing answers there, so the session resumes over SSH: the same client and session, and the replay buffer delivers what was in flight once. When the tailnet answers again, the next resume goes back to it. Each pane re-attaches from where its tab is, so no output is lost or shown twice. |
| Tailnet connection refused (another Tailscale login, a tagged node, a caller not on a tailnet address, the host's tailscaled unreachable) | The host closes the connection before reading a byte, and its log says why (`tailnet: refused <address>: <reason>`). The app takes that silence as a refusal and goes over SSH for the next 60 s, so a refusing listener never stands in front of a working SSH. While tailscaled can't be asked nobody is admitted; once it answers again the owner is, with no restart. |

### Never lose work

- **Requests made while reconnecting are queued,** not failed. They go into
  the replay buffer (Zed's model) and are sent after the flush. The UI shows
  "reconnecting" instead of an error. They fail only when the workspace
  reaches `disconnected`, and even then with one grouped message, not one per
  request.
- **Exactly-once holds within one daemon lifetime.** If the daemon itself died,
  an unacknowledged **read** is retried automatically. An unacknowledged
  **mutation** (write, rename, trash, create, agent launch) is never retried
  blindly. The client first checks the result (stat, hash, agent dir), then
  reports "done" or "not done, retry?".
- **Saves are conflict-checked.** `fs.write` carries the base hash the editor
  loaded. The server refuses the write if the file changed underneath,
  instead of silently overwriting. The UI then offers keep-mine, take-theirs,
  or diff.
- **Offline editing.** In `disconnected`, open buffers stay editable. Dirty
  contents are backed up locally (Zed behavior) and survive an app restart.
  On reconnect, dirty buffers are re-checked against the remote base hash and
  saved, or conflict-flagged, only when the user saves.
- **Rehydration after a daemon restart.** The client keeps a registry of what
  it had asked for: open LSP documents and watches. It replays that
  registry into a fresh daemon, so a restart looks like a slow reconnect,
  not a reset.

### Also recovered without a restart

These recoveries came later than the table above:

- **A request the server never answers** times out: after 30 s, or 10 min for
  search, git network operations and installs. It fails with a "didn't answer"
  error, and the rest of the workspace keeps working. After three timeouts in a
  row, Conch offers **Restart server**.
- **A server that is alive but can't be resumed.** After two failed resumes,
  Conch starts a fresh session, as an app restart would. Reads are resent,
  and mutations are checked rather than retried. When other devices share
  the server, the fresh session joins it rather than replacing it under
  them; only if joining fails too (no answer, another protocol) is the
  server replaced. **Restart server** always replaces it, shared or not: the
  other devices recover on their own, as after a crash, and shells live on
  in their holders.
- **Large transfers on a slow link** count as traffic, so they don't look like
  a dead link, and a resend that is still arriving isn't cut off.
- **Retry and ⌘⇧R** reconnect even a link that looks healthy, and cancel a
  first connect that is stuck. ⌘⇧R escalates to **Restart server** when
  pressed twice within 2 minutes.
- **SSH.** Reconnecting really closes the old connection. Dials use TCP
  keepalive plus a ping watchdog. Remote commands have deadlines. When the
  host refuses a new channel, Conch redials once. A failed holders probe is
  asked again later instead of being remembered for the rest of the run.
- **Wake and network changes** are never dropped while a connect is running,
  and Linux watches for network changes too.
- **The app keeps a log**, `app.log`, next to the server logs
  (`~/Library/Logs/term-hut/` on macOS, `~/.local/share/term-hut/logs/` on
  Linux). **Copy diagnostics** includes its recent lines for the host.
