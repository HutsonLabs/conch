# Remote server: a resident `hut-server` for SSH workspaces

Plan, 2026-09-24 (rev 2). Written for an agent team working test-first.

**Owner decisions (2026-09-24):**
1. The binary is **downloaded from GitHub on the remote host the first time
   it connects**.
2. Targets: `x86_64`/`aarch64` Linux plus Apple Silicon macOS.
3. ~~**Paired devices move onto `hut-server` in v1.** There will be one
   remote agent, reached over two transports.~~ **Reversed 2026-09-26:** the
   paired-device ("peer") experiment is removed entirely. There is one remote
   agent, reached over one transport, SSH. See the Coordinator log.
4. **v1 matches Zed's remote development as closely as possible.** Wherever
   Zed has made a choice, we copy it. Every deviation is listed in the
   "Deviations from Zed" table, with its reason.
5. **The server is required, so error handling and forgiveness are part of
   the design, not a later polish pass.** See "Failure handling and
   forgiveness". No phase is accepted until its failure-matrix rows pass.

This file is the only record of these decisions. Change them here.

## Why

Before v1, an SSH workspace was driven entirely from the laptop: `ssh.rs`
kept a pool of russh handles and every command was an SFTP op or an `exec`.
**Nothing survived a drop:** a remote language server restarted cold, and
requests that were in flight were lost.

Zed solves this with a resident headless server that holds the project's state
and outlives the connection. v1 does the same for SSH hosts. (It also carried
paired devices until that experiment was removed on 2026-09-26.)

## Architecture

```
laptop (term.hut app)                         remote host
┌───────────────────────┐   transport    ┌──────────────────────────────────┐
│ UI, editor, unsaved   │  ───────────▶  │ hut-server proxy  (per connect)   │
│ buffers (backed up    │  SSH exec chan │     │ stdin/stdout/stderr .sock   │
│ locally)              │                │     ▼                              │
│ RemoteClient (hut-    │                │ hut-server run   (daemon, 10 min  │
│ proto: seq/ack/replay,│                │   idle) → fs, search, git, watch, │
│ heartbeat, reconnect) │                │   lsp, agents (hut-core)          │
└───────────────────────┘                └──────────────────────────────────┘
```

- **Crates**, with the repo converted to a Cargo workspace:
  - `src-tauri/crates/hut-proto`: prost message definitions, codec, replay buffer,
    heartbeat state machine, install planner. All pure logic.
  - `src-tauri/crates/hut-core`: the command implementations (fs, search, git, watch,
    lsp, pty, agents), extracted from `src-tauri` with **no Tauri dependency**.
    The local app and `hut-server` run the same code.
  - `src-tauri/crates/hut-server`: the binary (`run`, `proxy`, `version`), built static
    (musl) for Linux and native for `aarch64-apple-darwin`.
- **Transports.** There is one `RemoteClient` and a `Transport` trait with
  two implementations:
  - `SshTransport`: an exec channel on the pooled russh connection;
  - `MemTransport`: for tests.

  The server can't tell which transport carried a message. (`PeerTransport`,
  a pinned mTLS stream to a paired device, was removed with pairing on
  2026-09-26.)
- **The server is required, as in Zed.** An SSH workspace talks only
  to `hut-server`. There is no silent fallback to another transport. Being
  required means the system must work hard to recover by itself, and when it
  can't, it must say clearly what went wrong and what to do next. That design
  has its own section below. The legacy SFTP/exec workspace path is deleted
  in the final phase, once the parity
  harness proves the server path is equivalent. `ssh.rs` keeps connect,
  auth, host keys, install, and terminals.

## Zed behavior we copy exactly

These are the spec. Each row becomes a test.

| Area | Zed behavior (source) | term.hut v1 |
| --- | --- | --- |
| Binary location | `~/.zed_server/zed-remote-server-{channel}-{version}` | `~/.hut_server/hut-server-{channel}-{version}` (channel = `stable`/`nightly`) |
| Version rule | exact match to the client, or install | same |
| Install source | remote host downloads with `curl`, falling back to `wget`, from zed.dev | remote host downloads from the **GitHub release asset**, `curl` then `wget` |
| Install fallback | remote download fails → client downloads locally and uploads over SFTP/SCP; setting `upload_binary_over_ssh` forces this | same; setting `remote.upload_binary_over_ssh` |
| Install step | `.gz` to a temp name, then `gunzip -f && chmod && mv` (atomic) | same |
| Dev override | `ZED_BUILD_REMOTE_SERVER` builds from source and uploads | `HUT_BUILD_REMOTE_SERVER` (used by agents and CI) |
| Subcommands | `run --log-file --pid-file --stdin-socket --stdout-socket --stderr-socket`, `proxy --identifier [--reconnect]`, `version` | same flags |
| State dir | `server_state/<identifier>/{server.pid,stdin.sock,stdout.sock,stderr.sock}` | `~/.local/share/term-hut/server_state/<id>/…` (macOS: `~/Library/Application Support/term-hut/…`) |
| Logs | `logs/server-<id>.log`, rotated; the log stream is sent to the client over the stderr socket | same |
| Proxy, fresh connect | kills any existing daemon for the id, removes sockets, spawns the daemon (stdio null), polls every 20 ms for the sockets, 10 s timeout | same |
| Proxy, `--reconnect` | attaches to the existing daemon; errors if none is running | same (exit code distinguishes "server not running") |
| Daemon idle | exits after 10 min with no connection | same |
| Framing | u32 LE length + protobuf `Envelope` | same (prost) |
| Envelope | `id`, `responding_to`, `ack_id`, payload `oneof` | same fields |
| Acks | every outgoing envelope carries `ack_id = max_received`; the sender trims its buffer up to `ack_id` | same |
| Resync | on reconnect the client sends `FlushBufferedMessages`; both sides resend unacked messages; server replies `Ack` | same |
| Heartbeat | `Ping` every 5 s, 5 s timeout; any traffic resets the count; 5 misses → reconnect | same constants |
| Reconnect | max 3 attempts, then disconnected; initial connect timeout 60 s | same |
| Unsaved changes | buffers are backed up locally, so a failed reconnect loses nothing | same (the editor persists dirty remote buffers) |
| Connection UI | stages reported to a status delegate ("Starting proxy", "Downloading remote server", …) | same stages, shown in the connect dialog and workspace chip |
| Split | local: UI, highlighting, AI. Remote: files, LSP, git, search, tasks. Terminals are separate SSH sessions | same; SSH terminals stay tmux-over-SSH-channel |

## Deviations from Zed

| Deviation | Why |
| --- | --- |
| russh channel multiplexing instead of the system `ssh` binary + ControlMaster | term.hut's SSH stack is russh (auth, host keys, agent, askpass UI). Channels on one pooled session are the ControlMaster equivalent. Switching to system `ssh` is a separate project. |
| Download from GitHub releases, not a vendor server | owner decision 1 |
| SHA-256 of the binary checked against a manifest compiled into the app | Zed trusts its own HTTPS host. We add a hash check (first added because the since-removed peer transport let another device ask us to run a binary). It changes no behavior when things are correct. |
| No port-forward setting in v1 | a Zed SSH feature, not part of the remote server; track separately |
| After Zed's 3 reconnect attempts, a slow background retry that resets on wake or network change | owner decision 5: a required server must forgive a laptop that slept |
| Mutations are verified before any retry; saves carry a base hash and refuse to overwrite a changed file | never lose work when the daemon died mid-request |
| Install self-heals: reinstall a corrupt binary, fall back to an alternate dir on noexec, prune old versions when the disk is full, cache the binary locally | Zed surfaces these as errors; we recover first |
| Crash-loop breaker; rehydration of LSP docs and watches into a restarted daemon | a daemon restart should look like a slow reconnect |
| Structured `RemoteError` with remedy buttons, plus `th remote doctor` | one clear message per incident instead of raw error strings |
| `HUT_BUILD_REMOTE_SERVER` is opt-in in every build; Zed builds from source by default in debug builds. `nomusl` is dropped | the dev build is the only binary that skips the manifest hash check (it is verified against its own hash), so it must never happen by accident; hut-server only targets musl on Linux |

## Failure handling and forgiveness

The server is a new single point of failure between the user and their
files. The design principle: **the system forgives everything it can fix
itself, never loses work, and when it has to stop, it tells the user which
step failed, what it already tried, and what the user can do next.**

### 1. One error type, not strings

`hut-proto` defines `RemoteError { stage, kind, retryable, tried[], remedy }`.
Every failure anywhere in the pipeline becomes one of these. Both the UI and
the tests match on the enum, never on message text.

- **`stage`:** `Connect | Auth | HostKey | Probe | Download | Upload | Verify |
  Install | Spawn | Handshake | Session | Command`, plus the Zed status stage
  in progress at the time.
- **`kind`:** `Transient` (network, timeout, busy), `Fixable` (the user or
  the app can change something), `Unsupported` (the host can't run the
  server), or `Bug` (a server panic or protocol violation).
- **`tried[]`:** what was attempted before giving up, e.g.
  `["curl: 403", "wget: not found", "upload: sftp ok, exec: noexec"]`.
- **`remedy`:** a machine-readable action the UI renders as a button (see §5).

### 2. Forgive automatically

Each recovery is ordered, bounded, and logged. A recovery never repeats
forever, and never happens without leaving a record.

| Failure | Automatic recovery |
| --- | --- |
| Remote download fails (no route to GitHub, 403/429, TLS, proxy) | Retry with backoff (1 s, 4 s), then `wget`, then download locally and upload via SFTP, falling back to SCP, as Zed does. The local copy is cached at `~/.term-hut/server-cache/` and verified, so the next host needs no download. |
| Local download fails too | Use the cache if the version matches. Otherwise the error is `Fixable`, and T3.1 fixes the "Copy install command" remedy text. |
| Interrupted transfer / partial `.gz` | Temp names plus atomic `mv` mean nothing half-written is ever used. The retry starts clean. |
| Existing binary corrupt (hash mismatch, or `version` fails or prints the wrong version) | Delete it and reinstall **once**. A second failure is `Bug`, with both hashes in `tried[]`. |
| `$HOME` mounted `noexec` / exec permission denied | Try `$XDG_DATA_HOME/term-hut/server`, then a `remote.server_dir` setting. If both fail, the error is `Fixable` and names the setting. |
| Disk full / quota | Prune old `hut-server-*` versions (keep current + previous), then retry once. Otherwise `Fixable`, with the path and the free space. |
| Socket path too long (>~100 bytes) or `$HOME` on NFS | Short state dir at `$XDG_RUNTIME_DIR/hut` or `/tmp/hut-<uid>` (0700, owner-checked). |
| Stale pid file / orphan sockets / old daemon still running | Clean up and restart (the Zed proxy behavior). |
| Proto mismatch at handshake | Because of the exact-version rule, this means an old daemon is running: kill it, start the right one, retry once. |
| Daemon crash (panic) | The proxy restarts it and the client rehydrates the session (§4). Crash-loop breaker: 3 crashes in 5 min → stop, `Bug`, with the panic text from the server log. |
| Link drop / sleep / Wi-Fi change | Zed's heartbeat, reconnect, and flush. **In addition,** after the 3 Zed attempts, keep a slow background retry (every 30 s, backing off to 5 min). The attempt counter resets on macOS wake and on network-reachability changes. |
| Host outside the supported targets | `Unsupported`, detected at `Probe` before any download. |

### 3. Never lose work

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

### 4. Keep a way in

Terminals on SSH hosts ride their own SSH channels and tmux, not the server,
exactly as in Zed. **When the server is down, "Open terminal on host" still
works**, which gives the user a way to fix the host. Every server error
offers it for SSH workspaces.

### 5. Tell the user once, clearly

- **One incident, one message.** Messages are grouped per workspace per
  incident (the `log_once` idea from the since-removed `peer/caps.rs`), never repeated per
  command.
- **The message says:** what failed and where ("Couldn't start term.hut's
  server on build-box"), in plain language; what was already tried
  (`tried[]`, collapsed); and the remedy buttons.
- **Remedy buttons:** `Retry`, `Reinstall server`, `Upload instead of
  download`, `Set server directory…`, `Open terminal on host`, `Show server
  log`, `Copy diagnostics`.
- **`th remote doctor <host>`** runs each stage in order and prints
  pass/fail with the `RemoteError` for each: connect, auth, probe, install,
  spawn, handshake, ping, one read. The UI's `Copy diagnostics` produces the
  same report, and CI uses it as a test oracle.

### Failure matrix (the test spec)

The Test agent owns `tests/remote_faults.rs`. It combines a `FaultyTransport`
(drop, delay, truncate, or corrupt the Nth frame) with fixture switches:
- no `curl`/`wget`, no outbound network, GitHub returning 403/429;
- `noexec` home, a full tmpfs, a long `$HOME`;
- a corrupt installed binary, an old daemon running;
- the daemon killed with `-9`, a panic injected via `HUT_SERVER_FAULT`.

Every row of §2, plus the §3 guarantees, is one test asserting three things:
- the final state (`connected` / `reconnecting` / `disconnected`);
- the exact `RemoteError` (stage, kind, remedy) when the recovery didn't work;
- that no dirty buffer or acknowledged write was lost.

## Capabilities

Every command in `web/dispatch.rs` that takes a `conn` must map to exactly one
of these, or be declared local-only. A meta-test enforces this (T0.3).

| Cap | Commands move to `hut-core` |
| --- | --- |
| `fs` | list (gitignore via `ignore`), stat, read, write, create, rename, trash, realpath, upload |
| `search` | content search with the app's `regex` semantics |
| `git` | status, branch, diff summary, worktrees |
| `watch` | `notify` watcher that pushes `fs://` events |
| `lsp` | language servers owned by the daemon; `lsp://` events |
| ~~`pty`~~ | Removed on 2026-09-26 (see the Coordinator log). It served paired peers' terminals, and peers are gone; hut-server now refuses `pty_*` as unknown commands. SSH terminals keep today's tmux-over-SSH-channel path, as Zed does. |
| `agents` | detached Claude agents, the agent dir, `new_agent_launch`, the fleet listing |

## How TDD works on this team

- **The test author is not the implementer.** For every work item, the Test
  agent writes failing tests and commits them with a message starting `red:`.
  The implementer makes them pass (`green:`) and may refactor.
  Implementers **may not edit a `red:` test**. If a test is wrong, the
  coordinator must approve the change. This stops an agent from "passing" by
  weakening the test.
- **The Zed behavior table is the spec.** Each row has a named test
  (`zed_parity::<row>`), and the coordinator does not accept a phase while
  any of its rows are unticked.
- **Characterization tests before any change.** Phase 0 pinned the SSH (and,
  then, peer) behavior. A single conformance suite runs every case over
  `server/Mem` and `server/Ssh`, and the results must be identical.
- **Test layers:**
  1. *Unit:* `hut-proto` codec, replay buffer, heartbeat on a fake clock,
     install planner from canned probe output.
  2. *In-process:* client ↔ daemon over `MemTransport` and a real Unix socket
     pair in a tempdir. Tests kill the proxy mid-stream.
  3. *Real SSH:* sshd fixture containers (Debian and Alpine, amd64 + arm64)
     plus `hutson@localhost`. A **release-asset fixture** (a local HTTP server
     laid out like GitHub releases) lets install tests exercise the real
     `curl`/`wget` path offline. Gated behind `HUT_SSH_IT=1`.
  4. ~~*Peer:* two app daemons in one test process, linked by the real mTLS
     code.~~ Removed with pairing (2026-09-26).
  5. *Chaos:* `iptables DROP`/`tc netem` inside the fixture; kill -9 the
     proxy and the daemon.
  6. *UI:* `bun test` (`ui/test/`) and the headless Playwright smoke test.
- **Done means:** the new tests are green, `cargo test --workspace` and the
  `bun test` suite (in `ui/`) are green, the conformance suite is green in every mode, the
  item's Zed parity rows are ticked, **its failure-matrix rows pass**, and a
  `/code-review high` is clean.
- **Failure-first ordering inside each item:** the Test agent writes the
  failure-path tests in the same `red:` commit as the happy-path tests. An
  item never merges happy-path-only with error handling promised for later.

## Team

| Agent | Owns | Never touches |
| --- | --- | --- |
| **Coordinator** (lead) | this plan, workspace `Cargo.toml`, `main.rs`, merges, test-change approvals, phase gates | — |
| **Test agent** | every `red:` commit, the conformance suite, fixtures, chaos tests, the Zed parity tests, the failure matrix (`remote_faults.rs`, `FaultyTransport`, fixture fault switches) | implementation |
| **Proto agent** (WS-A) | `src-tauri/crates/hut-proto`, including `RemoteError` and the recovery-policy state machines (pure) | everything else |
| **Core agent** (WS-B) | `src-tauri/crates/hut-core`: extraction from `src-tauri` plus the new handlers | transport code |
| **Server agent** (WS-C) | `src-tauri/crates/hut-server`: lifecycle, the proxy, the dispatch loop | `src-tauri` |
| **Client agent** (WS-D) | `src-tauri/src/remote/` (RemoteClient, SshTransport, install and its self-healing, recovery policy, request queue, rehydration, `th remote doctor`) and `ssh.rs` | `crates/*` internals |
| ~~**Peer agent** (WS-E)~~ | removed with pairing (2026-09-26) | — |
| **Build agent** (WS-F) | cross builds, `.gz` + manifest assets, release upload, CI jobs, fixtures' images | runtime code |
| **UI agent** (WS-G) | connect-dialog stages, workspace chip, the incident message and remedy buttons, the save-conflict dialog, offline editing, local backup of unsaved remote buffers | Rust |
| **Reviewer** | `/code-review high` on every branch before merge | writing code |

Changes outside an agent's area go to the coordinator as
`docs/plans/rs-wsX-requests.md` (the pattern from `ws1-requests.md`).
Worktrees all share
`CARGO_TARGET_DIR=~/code/term.hut/src-tauri/target` and are pruned on merge.

## Phases

Items within a phase run in parallel unless an arrow says otherwise. Each line
reads *test first → implementation*.

### Phase 0: characterize, inventory, scaffold
- **T0.1** Conformance suite `tests/remote_conformance.rs`, legacy mode only.
  It pins `fs_list` (hidden files, gitignore, symlinks, order), read/write
  (UTF-8, binary, empty, >1 MB), rename/trash overwrite semantics,
  `content_search` ranges, git status, LSP hover and diagnostics, and
  `new_agent_launch` reports. The same cases also run over **peer** mode (the
  current `dispatch/1`). These start **green** because they record existing
  behavior.
- **T0.2** Fixtures: `docker/sshd-test/` images, the release-asset HTTP
  fixture, and the two-daemon peer harness. The fault switches ship now, not
  later: no `curl`/`wget`, no egress, 403/429 from the asset server, `noexec`
  home, a small tmpfs home, a long `$HOME`.
- **T0.3** Command inventory meta-test. It parses `web/dispatch.rs` and fails
  if any command taking `conn` is missing from the cap table. It starts red
  and goes green when the Core agent adds the table.
- **C0.1** Cargo workspace with empty `hut-proto`/`hut-core`/`hut-server`.
  The app, dmg, and deb builds must stay unchanged.

### Phase 1: protocol (WS-A)
- **T1.1 → A1.1** prost `Envelope` with Zed's field set; u32 LE framing.
  Covers round trips, partial reads, and an oversize length being rejected
  without allocating it.
- **T1.2 → A1.2** Replay buffer: `ack_id` is piggybacked on every send and
  trims the buffer; flush resends in order; the receiver drops duplicates
  (`id ≤ max_received`); the buffer is bounded, and overflow forces a fresh
  session.
- **T1.3 → A1.3** Heartbeat and reconnect state machine with Zed's constants,
  on a fake clock.
- **T1.4 → A1.4** Install planner. Input: `uname -sm`, a listing of
  `~/.hut_server`, the channel and version, `command -v curl wget`, and the
  `upload_binary_over_ssh` setting. Output: `UseExisting | RemoteDownload{url} |
  LocalDownloadThenUpload | Unsupported{why}`.
- **T1.5 → A1.5** Hello: `{proto, build, caps}`; proto must match exactly,
  following the exact-version rule.
- **T1.6 → A1.6** `RemoteError` and the recovery policy, as pure state
  machines on a fake clock:
  - the install fallback chain, including the reinstall-once rule;
  - the background retry schedule, with a reset on wake or network change;
  - the crash-loop breaker (3 in 5 min);
  - read-retry versus verify-before-retry for mutations;
  - incident dedupe.

  Every §2 row has a table-driven case.

### Phase 2: server lifecycle (WS-C), with build/CI in parallel (WS-F)
- **T2.x → C2.x** One test per lifecycle row of the Zed table: pid file, the
  three sockets at 0700, the 10 min idle (injectable), fresh-connect kills the
  old daemon, `--reconnect` with no daemon exits with its distinct code, the
  20 ms/10 s socket wait, stale pid cleanup, log rotation, logs on the stderr
  socket.
- **T2.9 → C2.9** Kill -9 the proxy mid-stream; `--reconnect` resumes with no
  loss and no duplicates.
- **T2.10 → C2.10** Fault behavior on the server side:
  - a socket path too long, or `$HOME` on NFS, moves the state dir to the
    short path;
  - a panic is written to the log and streamed on the stderr socket;
  - `HUT_SERVER_FAULT=panic@<cmd>` injects panics for the failure matrix;
  - the proxy exits with distinct codes per failure class, which the client
    maps to `RemoteError`.
- **F2.1** Build order: the app embeds the manifest, so the server binaries
  must exist first. `scripts/release.sh` cross-builds `hut-server` locally
  (`cargo zigbuild` for the two musl targets, plus native `aarch64-apple-darwin`)
  **before** the app build. It writes `src-tauri/hut-server-manifest.json`,
  which the release commit includes, so the CI deb built at the same tag embeds
  identical hashes. `publish-release.sh` uploads the `.gz` assets to
  `HutsonLabs/termhut.hutsonlabs.com`, and the download URL points there.
  Deliverables: musl cross builds, `hut-server-{channel}-{version}-{target}.gz`,
  `hut-server-manifest.json` (sha256 per target) embedded in the app, and CI
  uploads to the GitHub release. `HUT_BUILD_REMOTE_SERVER` dev path
  (`hut_proto::dev_build`: Zed's value rules, `cargo build` for the client's
  own platform and `cargo zigbuild` otherwise; `Manifest::verify` checks a dev
  build against its own hash and refuses unlisted hashes otherwise). The
  install channel is always `manifest::embedded().channel`.
- **F2.2** CI job on the `web-container` runner running `HUT_SSH_IT=1`.

### Phase 3: SSH bootstrap and session (WS-D) — after Phases 1 and 2
- **T3.1 → D3.1** Install over real SSH against the asset fixture: first
  connect downloads with `curl`; with no `curl`, it uses `wget`; if neither
  works, it downloads locally and uploads; the forced-upload setting skips
  the remote download; a correct existing binary means no transfer; a wrong
  sha is rejected and nothing is installed; an interrupted install leaves no
  binary at the final path.
- **T3.2 → D3.2** `RemoteClient` over `SshTransport`: hello, a `ping`, and
  the 60 s initial timeout. Five concurrent first commands open one session.
- **T3.3 → D3.3** Status stages are emitted in Zed's order; a failure reports
  its stage and the reason.
- **T3.4 → D3.4** Install self-healing against the fixture switches:
  - GitHub 403/429 → backoff, then upload;
  - no egress anywhere → the local cache is used;
  - a corrupt binary → reinstalled once, and a second corruption is `Bug`;
  - `noexec` home → the alternate dir, then the setting;
  - a full disk → prune old versions and retry;
  - an unsupported `uname` → `Unsupported` at `Probe`, with zero bytes
    transferred.

  Each case asserts `tried[]`.
- **T3.5 → D3.5** `th remote doctor` returns the same `RemoteError` as the
  UI path for every fixture switch.

### Phase 4: extract `hut-core` and serve `fs`/`search`/`git` (WS-B + WS-C + WS-D)
- **T4.1** The conformance suite gains `server/Mem` and `server/Ssh` modes.
  Every Phase 0 case is red in those modes until this phase lands.
- **B4.1** Move the implementations into `hut-core`. The **local** app now
  calls `hut-core` too, and legacy-mode local tests must stay green
  throughout.
- **C4.1/D4.1** Server handlers, plus client routing of SSH workspace
  commands to `RemoteClient`.
- **Perf gate:** with 100 ms of netem latency, `fs_list` of a 2,000-entry
  directory and a repo-wide search are at least 3× faster than legacy. Record
  the numbers here.

### Phase 5: resilience
- **T5.1 → D5.1** A 30 s link cut with requests in flight: the client
  detects it via heartbeat, reconnects with `--reconnect`, flushes, and every
  request resolves exactly once.
- **T5.2 → D5.2** After 3 failed attempts the workspace shows disconnected,
  and the background retry reconnects on its own once the link is back
  (after a 2-minute outage, with no user action). A simulated wake resets the
  counter. A daemon that has idled out starts fresh.
- **T5.3 → D5.3** Requests made while `reconnecting` are queued and succeed
  after the flush. When the workspace ends `disconnected`, they fail as **one**
  grouped incident.
- **T5.4 → D5.4** Daemon killed with a write, a rename, and an agent launch
  unacknowledged: each is verified before any retry, and none is applied
  twice. Unacknowledged reads are retried transparently.
- **T5.5 → B/D5.5** Save conflict: the remote file changes underneath a dirty
  buffer, and `fs.write` with a stale base hash is refused and surfaced as a
  conflict. It never overwrites.
- **T5.6 → D5.6** A daemon panic leads to rehydration: LSP docs reopen,
  watches re-register, and the user sees one "server restarted" note. A
  third crash within 5 min trips the breaker, which reports `Bug` with the
  panic text.
- **T5.7 → G5.7** UI: offline editing in `disconnected`; unsaved buffers
  survive a failed reconnect and an app restart; the incident message shows
  the stage, `tried[]`, and working remedy buttons; "Open terminal on host"
  works while the server is down. Covered by bun test and Playwright.

### Phase 6: `watch`, `lsp`, `pty`, `agents`
- **T6.1 → B/C6.1** `watch`: a remote `touch` produces an `fs://` event
  within 1 s; bursts are coalesced; watches survive a reconnect.
- **T6.2 → B/C6.2** `lsp`: **after a proxy kill and reconnect, the language
  server's `initialize` count is still 1**, and hover answers within 1 s.
- **T6.3 → B/C6.3** `pty` on the server host (the peer case, now removed): spawn, output,
  and a resize. The tmux session outlives both the proxy and the daemon.
- **T6.4 → B/C6.4** `agents`: `new_agent_launch` and the fleet listing are
  identical to the Phase 0 peer characterization.

### Phase 7: peers onto `hut-server` (WS-E) — REMOVED

**Removed 2026-09-26** (owner decision 3 reversed; see the Coordinator log).
Phase 7 shipped and was then deleted with the whole paired-device feature.
Its items are kept below only as a record of what was removed.

- **T7.1 → E7.1** `PeerTransport`: the peer daemon accepts a pinned mTLS
  stream and pipes it into `hut-server proxy --identifier <peer>/<workspace>`.
  The conformance suite gains `server/Peer` mode.
- **T7.2 → E7.2** On-peer install: a paired device running a different build
  downloads the client's exact version from GitHub, checks the hash, and
  serves the client. A test with two different build versions must pass. It
  fails today.
- **T7.3 → E7.3** The whole Phase 5 suite runs over mTLS: a link drop
  mid-request, queued requests, verify-before-retry, rehydration. A sleeping
  peer is `reconnecting`, then `disconnected`, with background retry. It
  reconnects on its own when the peer wakes.
- **T7.4a → E7.4a** On-peer install failures produce the same `RemoteError`s
  as SSH, with stage and `tried[]` (e.g. the peer has no GitHub access → the
  client uploads its cached copy over the link). A peer with no route at all
  gets `Transient` and "the device is offline or asleep", not a stack of
  errors.
- **T7.4 → E7.4** Event relay: the `relay_target` allowlist semantics are
  preserved (pty/lsp/fs/git verbatim, anchors re-labelled). The existing tests
  are ported, not rewritten.
- **E7.5** Bump the peer `PROTO_VERSION` to 2; `dispatch/1` forwarding is
  retired in Phase 8.

### Phase 8: cut over and ship
- **T8.1** The conformance suite drops `legacy-ssh` and peer-`dispatch/1`
  modes (and, since 2026-09-26, `server/Peer`). Delete the legacy SSH workspace path and `peer::route::forward`
  frame forwarding. T0.3 now requires every `conn` command to route through
  `RemoteClient`.
- **T8.2 → G8.2** UI: a workspace chip (`connected` / `reconnecting` /
  `disconnected`, with the failed stage and reason), plus the connect dialog's
  stages. Covered by bun test and a Playwright smoke test against the fixture
  that cuts the link and recovers.
- **Cut-over gate:** the full failure matrix is green over `server/Ssh`. Deleting the legacy path is blocked until it is.
- **F8.3** Release: the `.gz` assets and manifest are attached to every
  tagged release and nightly, and `publish-release.sh` lists them.
- **Dogfood:** one nightly used for a week on a real Linux host (10.1.2.41
  once SSH access is unblocked) and on a second Mac over SSH. Zero lost edits, and LSP
  stays warm across sleep/wake.

## Risks

- **Extracting `hut-core` from Tauri state** is the largest refactor (Phase 4).
  The legacy-mode local conformance tests guard it, and it lands command
  family by command family, never all at once.
- **The first connect needs GitHub reachable from the remote host.** Zed's
  local-download-and-upload fallback covers air-gapped hosts, and T3.1 tests it.
- **Unix sockets on an NFS `$HOME`:** the state dir falls back to
  `$XDG_RUNTIME_DIR` or `/tmp/hut-<uid>` (0700). Covered in Phase 2.
- **Hosts outside the three targets** (FreeBSD, 32-bit, musl-hostile
  kernels) can no longer open SSH workspaces once Phase 8 deletes the legacy
  path. This matches Zed. They get `Unsupported` at `Probe`, before any
  transfer, and "Open terminal on host" still works.
- **Forgiveness that hides a real problem:** every automatic recovery is
  logged with `tried[]`. A recovery that repeats (the crash-loop breaker, a
  reinstall that has already happened once) stops and reports, rather than
  looping quietly.

## Sources

- zed.dev/docs/remote-development
- zed.dev/blog/remote-development
- zed-industries/zed: `crates/remote_server/src/server.rs`,
  `crates/remote/src/{protocol,remote_client,transport/ssh,transport}.rs`

## Coordinator log

- **2026-09-25, wave 1 (Phases 0–1) merged.**
  - **Crash-loop limit is 3 in 5 min.** §2 was authoritative, and T5.6 is now
    corrected to match.
  - **Approved a harness-enabling peer change.** The peer harness needed
    `HUT_PEER_PORT`, plus a peer dial that falls back to the pairing's recorded
    address when mDNS is silent (bounded by the 10 s dial timeout and tested in
    `peer_recorded_address.rs`). Phase 7 replaces this path anyway.
  - **Characterization found legacy SSH defects.** They are pinned as legacy
    only, and every server mode must get them right:
    - saves don't truncate;
    - a save >1 MB can silently stop at about 1 MB while reporting success;
    - the gitignore flag is always false;
    - search ignores `.gitignore` without `rg`;
    - search on busybox returns empty;
    - more than 10 concurrent commands hit sshd `MaxSessions`.
  - **Known TDD blemish:** `59f97bc` contains implementer-written unit tests.
    They were accepted and not rewritten.
- **2026-09-25, wave 2 (Phase 2, F2.1/F2.2, protofix, B4.1 slice 1)
  merged.** Approved deviations from Zed:
  - **Liveness from a lock.** The pid file is flock-held, and liveness means
    the lock is held. A fresh connect never kills an unrelated process that
    happens to reuse the pid.
  - **Newest connection wins.** The newest complete proxy connection takes
    over from an attached or stalled one. The §2 sleep/Wi-Fi row needs this.
  - **Long identifiers are shortened** (prefix + FNV-1a-64 hash) so the
    socket paths stay bindable.
  - **Log backlog cap.** The log backlog held for the next client is capped at
    64 KiB; the log file keeps everything.
  - **Nightlies use the stable channel,** because they share the stable
    version train and `latest.json`.
  - **`HUT_BUILD_REMOTE_SERVER` is opt-in** in every build, and there is no
    `nomusl`.
  - **`Link::on_reconnect_failed` takes the attempt's `RemoteError`,** so
    `tried[]` carries real reasons. The transport must pass meaningful
    details.

  Follow-ups:
  - add `--remap-path-prefix` to release builds;
  - bound the disconnected replay buffer by bytes once pty/watch/lsp push
    output (Phase 6);
  - the SSH trash arm still has only the lexical guard until it routes
    through hut-server.
- **2026-09-25, route lane red (T3.2, T4.1, perf gate, T5.1–T5.4).**
  - **Perf gate baseline** (`tests/remote_perf.rs`, Debian fixture, 100 ms
    netem, median of 5): legacy `fs_list` of 2,000 entries 3,235 ms; legacy
    repo-wide `content_search` 222 ms. Server numbers go here when the lane
    is green.
  - **Perf gate, route lane green** (same setup): `fs_list` legacy 3,300 ms,
    server 119 ms (27.7×); `content_search` legacy 215 ms, server 104 ms
    (2.1×).
  - **The search half of the gate can't be 3×.** Legacy search is one exec
    channel, two round trips; a request on an open session is still one, so
    about 2× is the ceiling. The test holds search to 1.5× and `fs_list` to
    3×. Needs a coordinator decision.
  - **Server modes report the OS's error text** ("No such file or directory
    (os error 2)"), as hut-core and the local arm do; only `legacy_ssh`
    keeps SFTP's status text.
- **2026-09-25, wave 4 (routing SSH fs/search/git through hut-server,
  chaos, Phase 6 server side, UI) merged.**
  - **Perf gate amended.** `fs_list` must be at least 3× faster than legacy.
    Repo-wide search is gated at 1.5×: it measured 2.1×, and 3× is not
    reachable because legacy search is already about two round trips and one
    round trip is the floor.
  - **`fs_copy_in` over the wire.** The source is on the client. It sends
    `entries`, and larger files are staged first via `part` requests under
    `<data>/drops/<upload>`, which is 0700 and swept after 24 h.
  - **`STALL_LIMIT` (10 s):** a connection whose writes stall for that long
    is dropped and treated as detached for the event budget. This is a
    deviation from Zed.
  - **Detached event replay** is capped at 8 MiB. Overflow drops the oldest
    events only, never responses, and reports `lost_events`.
  - **Contract.** `remote_settings` fields that are left out keep their
    current value. Remedy names are accepted in snake_case or in variant
    form.
- **2026-09-25, events lane green (Phase 6 client side over SSH).**
  - **Routing.** An SSH workspace's `watch`, `lsp` and `agents` commands, and
    git's pushers (`git_status_watch`/`unwatch`/`poke`, `watch_worktrees`),
    run on its hut-server session. SSH terminals (`pty_*`) stay on their own
    SSH channel. The conn-less companions go where the command they follow
    went: `fs_unwatch` follows the same web client's `fs_watch`,
    `unwatch_worktrees` its anchor's `watch_worktrees`, and
    `lsp_install_cancel` its id's `lsp_install_start`
    (`Sessions::route`; `HUT_REMOTE_LEGACY=1` still keeps the legacy arms).
    `fs_watch_files` goes by the `conn` it names (the editor sends its local
    tabs with `conn: null`, so they stay in the app); only one that names
    none follows the client's `fs_watch`. A client's tree watch or open-file
    set that moves off a host is unwatched there by the app (the window's
    `fs_watch` replaces the last one without an unwatch), and its intents
    there are forgotten. A web client that is gone for good (its disconnect
    grace ran out, or the web surface closed) has its tree, open files and
    status watches unwatched on every host and its records dropped
    (`Sessions::release_client`). Companion records go with what they
    follow: an anchor's once its `unwatch_worktrees` runs, an install's once
    it is cancelled or its `lsp://install` says `done` or `failed`.
  - **Contract.** Server events are re-emitted under their own names with
    their payloads untouched, but only under `fs://`, `git://`, `lsp://` and
    `worktree://` (`SERVER_EVENT_NAMESPACES`); anything else a host sends is
    dropped, as the peer route's `relay_target` does. `remote://refresh
    {conn}` goes out once per resync whose `Ack` reports `lost_events`,
    after every daemon restart, and when the session's own event queue
    overflowed; the window then relists the tree's listed directories in
    place if it is on that host (selection, pending cut and filter kept) and
    pokes every git status watch there. That is all a refresh re-reads:
    lost `lsp://diagnostics` come back with the document's next edit (the
    server's sync sends nothing for an unchanged buffer, so there is no way
    to ask for a republish), and lost `worktree://changed` have no reader,
    since the window doesn't watch a remote anchor's worktrees yet
    (`registerWorktreeWatch` skips them). After a daemon restart the
    rehydrated documents do publish again.
  - **Rehydration intents** are tree and open-file watches (per client),
    status watches, worktree watches and open LSP documents (latest text
    only). `lsp_start` records none, since a document starts its own server.
    The registry changes as a command goes out (and is taken back if the
    server refuses it), so it holds what was last asked even of a daemon
    that died unanswered; a watch registration or unwatch that comes back
    `Unverified` is idempotent, so it is sent again rather than verified.
    A document comes back through `lsp_document_symbols`, which opens it with
    its latest text and so brings its diagnostics back unasked.
  - **Mem-mode identifiers include the mem home.** Two apps whose homes are
    too long for the sockets share `/tmp/hut-<uid>`, and one identifier there
    would be one daemon for both.
  - **New command `lsp_close {root, cmd, path, conn}`** (cap `lsp`,
    mutation). The editor sends it for each server a closed tab's document
    was synced to (including every tab when the pane empties). It sends
    `didClose` there, is a no-op for a document that isn't open, and never
    starts a server. The session forgets that document's intent, and holds
    at most the 64 most recently used documents in any case.
  - **`lsp://apply-edit` names its host.** Over hut-server, its WorkspaceEdit
    also carries `conn`, and the editor applies it on that host's files,
    whatever workspace is in front. Every other server event stays verbatim,
    so `lsp://diagnostics` and `git://status` for the same path on two hosts
    still can't be told apart. Edits from the app's own language servers
    carry no `conn` and still go to the active workspace.
  - **An agent launch the daemon died on is verified**, never relaunched.
    If the staged prompt is missing, or holds another prompt, the answer is
    "not done". A write-only launch with its prompt staged is done. Otherwise
    it is done only if an agent with the launch's `--label` started no
    earlier than the prompt was written; anything else is "unverified".
  - **Routing runs before the peer interception** in `web::dispatch`, so a
    browser tab's tree or open files that move to a peer are let go of on
    the SSH host they left, as the GUI's already were.
  - **Deferred: watching remote open files.** The editor still registers
    only its local tabs (`fs_watch_files {conn: null}`), and the backend
    keeps one open-file set per client, so remote buffers get no
    outside-change notice yet. Wiring it needs a set per client per host.
- **2026-09-25, peer lane review follow-up.**
  - **Peer fetches carry an id and a keepalive.** The device's `fetch` has
    an `id`; the client answers under it with `fetching` right away and
    every 5 s while its own download runs, then `sending`, the copy and
    `fetched` (or `fetch_failed`). The device's 30 s upload stall counts any
    of the client's own frames, and only the answer with the fetch's id is
    taken, so a late answer to a fetch it gave up on is dropped.
  - **Peer installs give up their turn while downloading,** the device's
    own download included, not only while a client's copy arrives. A client
    whose version is installed never waits on another's download.
  - **Rehydration covers `lsp_start` (and `lsp_restart`, replayed as a
    start) and `watch_worktrees`,** for SSH and peers alike. Open documents
    need no replay: each document request carries its text.
  - **Trust assumption, for a coordinator decision.** For peers the SHA-256
    check gives integrity, not authenticity: the device checks the binary
    against the manifest the client sends, and that client can also upload
    it. Any paired client can have any binary run under
    `~/.hut_server/hut-server-<channel>-<version>`. That is no escalation,
    since pairing already means trusted to run code (`pty`, agents), but the
    "Deviations from Zed" row's peer justification overstates it. Requiring
    the device's own manifest's `binary_sha256` when the client's version and
    channel equal it was not done: the peer harness gives the device no
    `HUT_SERVER_MANIFEST` on purpose, so its embedded 26.9.10 manifest would
    refuse this checkout's 26.9.10 build, and so would any dev build facing
    a released device of the same version.
- **2026-09-25, wave 5 integration (rs/events + rs/peer).**
  - **One event path for both kinds.** The app's sessions (SSH and peer)
    hand the server's events to the client's event sink
    (`RemoteClient::set_event_sink`), never through the bounded
    `ClientEvent` channel, so a shell's output can't crowd out the chip's
    state changes. A client with no sink still reports them as
    `ClientEvent::ServerEvent`. Each `SessionKey` relays its own: an SSH
    host's under `SERVER_EVENT_NAMESPACES` only, a paired device's by
    `peer::relay` (so `pty://` crosses from a device, never from an SSH
    host, and a device's `worktree://` doesn't). `lsp://apply-edit` names its
    `conn` for both (`{kind: "peer", id}` for a device).
  - **One intent registry.** The events lane's `hold` (applied as the
    command goes out, taken back if refused, an `Unverified` registration
    re-sent) is the only one; the peer lane's `registration` is folded into
    it. It now also records `lsp_start`/`lsp_restart` (replayed as a start),
    superseding "`lsp_start` records none" above. Keys are `fs_watch:<client>`,
    `worktrees:<anchor>`, `lsp_start:[cmd, root]`, ….
  - **Companion routing for peers.** `Sessions::route` is generic
    (`SessionKey::from_conn`, `SessionKey::served`), and the peer sessions
    keep their own records: a conn-less `fs_unwatch`, `fs_watch_files`,
    `unwatch_worktrees` or `lsp_install_cancel` follows its command to the
    paired device (web dispatch and the webview's `take_remote_invoke`), and
    a tree moving off a device is unwatched there. A gone web client is
    released on the peer sessions as well.
- **2026-09-25, cutover lane review follow-up.**
  - **A paired device's own workspace list changes in its app, for a
    coordinator decision.** "Add folder on <device>" (`anchors_apply` with
    the device's conn) used to run on the device over `dispatch/1`, and
    hut-server can't serve it: the list lives in the device app's anchor
    store, and hut-server only reads the copy the app publishes. So
    `anchors_apply` is the one `hut_proto::caps::DEVICE_COMMANDS` row
    (`Carrier::Device`): the client dials the device as a session would
    (same pinned mTLS, same hellos), and the link's first frame
    `{type: "anchors_apply", ops}` asks the device's app to apply them; it
    answers `{type: "anchors", doc}` or `{type: "error", error}` and closes
    (`peer::transport::apply_anchors`, `peer::serve::anchors_request`). A
    device on a build without this never answers it, and the client gives up
    after 10 s with an "update it" error. Nothing else runs in the device's
    app for a client. Not verify-before-retry: a link that drops before the
    answer is reported as such, and the next document shows whether it
    landed.
  - **The paired-devices pane reads the device's session.** `degraded` is
    now a session that ended on a handshake the device refused (another peer
    protocol, another certificate: `Handshake`/`Fixable`), with its detail as
    the reason. The `dispatch/1` pool that fed it before is deleted. Unpairing
    no longer cuts a live outbound link (there is no pool to evict); its next
    connect fails as not paired.
  - **Exception: the housekeeping sweep's SSH targets still run git over
    exec** (`housekeep.rs` `git_raw`/`git_out`/`remote_line_counts`, and
    `housekeep_remove`'s worktree remove and branch delete). The sweep isn't
    a conn command, and hut-server has no sweep: its git capability lists and
    removes worktrees but doesn't answer the branch questions the sweep asks
    (merged, ahead, reflog activity, dirty line counts). Follow-up: a
    hut-server `housekeep_scan`/`housekeep_remove` pair (or those git
    queries) so the sweep's SSH targets go through each host's session with
    its mutation verify-before-retry, and the exec path goes.
- **2026-09-25, cutover lane second review follow-up.**
  - **The fleet asks only connected sessions.** `fleet_list` asks an SSH
    host or a paired device for its agents only if the host's hut-server
    session is already connected (`Sessions::is_connected`, which starts
    nothing). Opening the fleet palette, the dashboard or the new-agent
    dialog never dials, installs on, or leaves background retries on a host
    nobody opened a workspace on. An anchored SSH host with no connected
    session isn't listed, as before with the pool's liveness. A paired device
    with none is listed as not asked ("not connected: open a workspace on
    it …"), with its last-known agents, dimmed, if it answered earlier in
    this run. This differs from before the cut-over, when each listing sent
    one `dispatch/1` forward to every paired device: a device's agents now
    show once a workspace on it is open. `SshManager::is_live` is gone.
  - **Only the app that serves peers publishes its workspace document.**
    The anchor store publishes `~/.term-hut/server/anchors.json` only once
    `ensure_peer_listener` has bound the peer port
    (`AnchorStore::publish_to`). Another term.hut under the same home whose
    bind fails, or that has pairing off, never overwrites the copy a paired
    client mirrors.
- **2026-09-25, post-cut-over cleanup.**
  - **Dead code.** The cut-over lanes had already deleted the legacy
    helpers and their tests (the `dispatch/1` pool, `required_cap`,
    `force_local_conn`, the remote LSP launch, the fleet's snapshot script,
    `compute_snapshot`'s SSH parameter). What was left: one needless `mut`
    in `tests/command_caps.rs`, and, once the sweep moved (below),
    `SshManager::exec_deadline`, `deadline_or` and the remote `wc` script in
    `worktrees.rs`. `cargo build --workspace --all-targets` now warns only
    where main does (`sas_string`, `DeviceIdentity`'s pem accessors,
    `peer/gate.rs`'s test import).
  - **Unpairing a device closes its session at once** (`Sessions::close`),
    superseding "Unpairing no longer cuts a live outbound link" above: the
    link drops (the device's proxy sees EOF), a held handle's requests fail
    as closed, the chip shows idle, the device's companion records go, and
    the next command opens a fresh session (which fails as not paired).
  - **The fleet asks a paired device on its session, opened for the
    listing,** superseding "The fleet asks only connected sessions" for
    devices: a device with no session, or whose last connect failed, gets
    a Retry and then `agents_list`, within the fleet's per-host deadline.
    One that can't be reached is listed like any offline host (not ok, the
    reason, its last-known agents dimmed). SSH hosts are still asked only on
    a connected session: dialing one can mean an authentication prompt.
  - **The housekeeping sweep's SSH targets run on the host's hut-server,**
    closing the exception above. New `git` rows `housekeep_scan_repo
    {repo, exclude?, now?}` (read) and `housekeep_remove_leftover {kind,
    repo, path?, branch?}` (mutation) serve one repo's scan and one
    leftover's removal (`hut_core::housekeep::{scan_repo,
    remove_leftover}`, which the app also runs for this machine's repos).
    The drawer's own commands still take many targets and no `conn`; the
    app sends each SSH target to its session. A removal the daemon died on
    is verified: a branch row whose branch is still there is "not done", a
    worktree gone from `list_worktrees` is done (its branch read from
    `git_branches`), one still listed is "unverified". No SSH workspace
    command runs git over exec any more; the SSH terminals (and their tmux
    persistence, `shells.rs`) are the only workspace traffic off the server.
- **2026-09-25, final-review fixes.**
  - **The SSH identifier is per app install.** `identifier(conn)` hashes a
    random id kept in `~/.term.hut/remote/install-id` (`install-id-dev` for a
    debug build) with the anchor's key, as the peer path's `peer-<clientFp>`
    does, so two Macs or a dev and a release build on one user@host no longer
    kill each other's daemon on every fresh connect. Daemons started under
    the old identifiers idle out; their state dirs stay on the host.
  - **Daemon session nonce.** Each daemon states a random `session` in its
    `Hello`; the client's `FlushBufferedMessages` names it, and a daemon
    holding another refuses before applying anything: an out-of-sequence
    `Ack` (id 0) with its own session, then it closes the connection
    (`Stop::Refused`). The client treats a refused resume as a daemon that is
    gone (a restart: orphans, rehydration, `Unverified`), never a merged
    sequence. Empty on either side means unknown and is never refused.
  - **Acks under a busy stream.** The client acknowledges with a `Ping`
    within a heartbeat interval of an unacked event and after every 256
    envelopes, so a connected daemon's replay buffer stays bounded while a
    shell or watcher streams and the user sends nothing.
  - **A first connect that succeeds on Retry closes its incident**, so the
    next outage is a new incident with its own error.
  - **Retry is on every incident card** but an unsupported host's, since a
    Fixable error (auth, host key, noexec) is fixed elsewhere and a failed
    first connect never retries by itself. ⌘⇧R runs the session's Retry (and
    says "Reconnected" only once the session is connected), and a successful
    check in the SSH dialog retries a workspace that is down.
  - **Show server log** opens the daemon's recent log lines in an editor tab.
  - **Peer terminals after a daemon restart.** Deviation: ptys are not in the
    rehydration registry. The window re-attaches a paired device's terminals
    itself on `remote://restarted` (the active workspace's now, parked ones
    when they come back): an ordinary `pty_spawn`, which puts a tmux client
    back on the surviving window, with the pane's generation gate restarted
    for the fresh daemon's counter. The restart note reads `rehydrated` as
    the count it is and adds the terminals re-attached.
  - **Registrations made while Disconnected** reach a resumed daemon: a
    resume after a Disconnected spell replays the registry into the same
    daemon.
  - **Initial connect timeout.** Zed's 60 s now starts when the transport
    reports `StartingProxy` (or the handshake starts); the dial, probe and
    install before it have their own step limits under a 10 min cap.

- **2026-09-26, device pairing removed (owner decision 3 reversed).**
  - **The owner removed the paired-device ("peer") experiment entirely.**
    SSH is the only remote transport. Everything that existed for pairing
    goes: `src-tauri/src/peer/` (device identity and TLS, invite, pairing
    store, gate, relay, route, serve, on-device install, `PeerTransport`,
    the pairing commands), the peer RPC listener and `peer_invoke`, the
    subnet sync's mDNS advertisement and discovery (`workspace_peers`,
    `workspace://peers`), the fleet's paired-device legs, `th peer`,
    `ConnKind::Peer` with `Carrier::Device`/`Carrier::Refused` and
    `DEVICE_COMMANDS`, the companions only a device was asked
    (`anchors_load`, `resolve_local_dir`, `nav_probe` over a conn) and the
    published workspace document behind them (`hut_core::workspace_doc`),
    and in the UI `peerPair.js`, `pairingChip.js`, the Pairing pane and its
    experiment switch, "+ Project on a device", peer badges, mirrored device
    workspaces, fleet peer groups and the titlebar pill. Dependencies only
    pairing used go too (`mdns-sd`, `rcgen`); `th web`'s TLS keeps rustls.
  - **Tests.** Phase 7's suites (`remote_peer.rs`, the two-daemon harness
    `support/{peer,relay,assets}.rs`), the conformance suite's
    `server_peer` mode and the failure matrix's peer column are deleted;
    the matrix, `command_caps.rs` and the conformance suite are SSH-only.
    `tests/no_peer.rs` and `ui/test/noPeer.test.js` pin the removal by
    scanning the sources for code (and comments describing the feature),
    with words split out of identifiers so `pair` (a pty pair, a diff line
    pair) and a socket's `peer_addr` never count.
  - **An upgraded install keeps working.** A workspace document with
    anchors on a device (`connection: {kind: "peer", …}`, mirrored ones
    included, and their worktree children) loads without error; those
    anchors are dropped with one `[anchors]` log line, an active one among
    them leaves no workspace active, and local and SSH anchors are left
    byte for byte (`anchors::drop_removed_peer_anchors`, run by the store
    on load; the next save drops them from disk). `~/.term.hut/peer/` (the
    device key, the pairing store, the experiment switch) is left on disk as
    it is: nothing reads it and nothing deletes it. A stored `expPairing`
    setting brings nothing back.
  - **The `pty` capability** on hut-server was built for peers' terminals;
    whether it stays (unused by SSH, whose terminals keep their own
    channel) is the implementing lane's call, reported back here.
    **Kept, for now.** No client reaches it any more: SSH terminals keep
    their tmux-over-SSH-channel path, as Zed's are separate SSH sessions.
    But `hut_core::pty` stays either way (the app's own shells run on it),
    so what serving it costs hut-server is the `SshTerminal` route and the
    `pty` entry in the negotiated caps, both covered by tests. Dropping it
    means deleting those tests, which is a test author's red/green pair,
    not a cleanup; it is left for the coordinator to schedule.
  - **Review follow-up.**
    - **`workspace_subscribe` is removed.** With discovery gone the command
      had no caller (nothing in the UI, the CLI or the tests), and the
      address-based dial it had become would have sent this machine's web
      token, in cleartext, to any address it was given. The sync listener
      (`--sync`, `--sync-port`) stays and still takes a connection
      authenticated by `x-hut-token`, but nothing in term.hut dials it any
      more: whether the listener goes too is for the coordinator.
    - **`Sessions` names `SshConn` directly.** The generic key (`Sessions<K>`,
      `Diagnose<K>`, `TransportFor<K>`, the dispatch helpers) existed so SSH
      and device sessions could share one manager. `SessionKey` stays as the
      one place a session reads its conn through; the routing tests name it.
    - **`Sessions::close` is test-only** (`#[cfg(test)]`): its one caller is
      the unit test written for unpairing a device. Deleting that test, then
      `close`, is for the test author.
  - **Coordinator decisions: what pairing left behind goes too.**
    - **The workspace sync listener is removed.** `th web --sync`,
      `--no-sync` and `--sync-port` (and `start_server`, the WebSocket it
      opened on 0.0.0.0 taking the document from anything that sent
      `x-hut-token`) had no dialer once discovery went; an open port nobody
      uses is only exposure. The flags now fail to parse, `th web`'s state
      file drops `sync`/`syncPort`, and the document itself stays:
      `--workspace` loads and watches it as before.
    - **hut-server's `pty` capability is removed.** It served paired
      devices' terminals only. SSH terminals keep their own channel (tmux
      over SSH), as Zed's are separate SSH sessions, so the server serves no
      terminal: `pty_*` is an unknown command there, `Cap::Pty` and the
      `pty_*` companions leave `hut_proto::caps`, and the app's `Hello` stops
      asking for `pty`. `Route::SshTerminal` stays: dispatch still takes a
      `conn` for `pty_spawn`, and the row is what sends it (and its
      companions) down the SSH channel. `hut_core::pty` stays: the app's own
      shells run on it. hut-server's `tests/pty.rs` is deleted; the event
      budget suite, which flooded a terminal, now floods a language server's
      diagnostics (`lsp://diagnostics`), which exercises the same budget.
    - **Test-only session code is removed.** `Sessions::close` and its one
      caller, the unpairing test `closing_a_session_drops_its_link_at_once`,
      go; so does `SessionKey`, whose one implementor is `SshConn` (the
      routing test calls `routes_through_server` directly). In the UI,
      `incidentMessage` takes `{ host }` with no `ssh` option, and
      `restartNote` no longer counts terminals the window re-attached (a
      paired device's; an SSH terminal never needs it).
    - **Tests.** `tests/pairing_cleanup.rs` pins all three by scanning the
      sources; `cli.rs` checks the flags are refused; hut-proto's caps
      tests, hut-server's handler tests and hut-client's hello test pin the
      missing `pty`; `ui/test/remoteIncident.test.js` pins the UI side.
    - **Review note: who deleted `Sessions::close`.** The red commit removed
      its one caller but left the `#[cfg(test)]` function itself;
      `tests/pairing_cleanup.rs` requires `fn close(` gone, so the green
      commit deleted it. That is an implementer touching test-only code, a
      minor TDD slip accepted as mechanical. From here on, red commits
      delete test-only code along with the tests that used it.

- **2026-09-26, Fleet dashboard and Notifications removed (owner request).**
  - **The owner removed the Fleet dashboard and Notifications experiments;**
    the Experiments settings page stays, empty, for future experiments. The
    ⌘⇧A fleet palette and the new-agent dialog are the surviving agent
    surfaces, so `fleet_list`, `new_agent_launch` and
    `agent_answer_permission` stay. The palette now answers an unattended
    agent's stalled permission prompt itself (⌥A allow once, ⌥D deny, over
    `agent_answer_permission` with the agent's conn), because ↵ resumes the
    session in a second process and leaves the headless one blocked.
  - **What went with them.** In the app: `announce.rs` (the
    `announce://event` poller), `tauri-plugin-notification` with its
    `notification:default` capability, `set_dock_badge`, `housekeep.rs`
    (the broom drawer's sweep, the session tree, a run's footprint) and
    `usage.rs` (`usage_fetch`, the plan-limit rings), with their Tauri
    registrations and web dispatch arms. On hut-server: the `git` rows
    `housekeep_scan_repo` and `housekeep_remove_leftover`, the `agents` rows
    `housekeep_session_tree` and `housekeep_footprint`, their handlers,
    `hut_core::housekeep` behind them, and the session's verify-before-retry
    arm for `housekeep_remove_leftover`. This supersedes the 2026-09-25
    housekeeping entries above (the SSH-exec exception and "The housekeeping
    sweep's SSH targets run on the host's hut-server"): there is no sweep
    any more, local or remote.
  - **`agent_answer_text` and `claude_agents_registry` go too.** The card's
    one-line reply field and the dashboard's and sessions drawer's view of
    every `claude` on a host were their only callers. Both leave the Tauri
    registry, web dispatch, `COMMAND_CAPS` and the hut-server handlers,
    with `hut_core::answers::answer_text` and
    `hut_core::claude_cli::agents_registry`. `tests/no_fleet_notify.rs` and
    `ui/test/noFleetNotify.test.js` pin the removal.
  - **Stop and delete move to the palette.** With the cards gone nothing
    could stop or delete an agent, so they would pile up in
    `~/.term-hut/agents` on every host. The ⌘⇧A palette now calls
    `agent_stop` (⌥⌫, a live agent; its dir stays) and `agent_forget`
    (⇧⌥⌫, behind the app's confirm), each with the entry's conn so a
    remote agent is stopped on its own host. A stale host's rows take
    neither key, nor ⌥A/⌥D.
  - **The answer names its request.** The claude adapter's permission
    `stateDetail` carries `requestId` (the CLI's exact JSON), and ⌥A/⌥D
    pass it, so `agent_answer_permission`'s guard refuses an answer to a
    prompt that changed after the render. A lost claim
    (`{sent:false, alreadyAnswered}`) is toasted as "already answered from
    <host>", never as "allowed".
  - **The card's leftovers go.** `Caps.reply`, `Caps.usage`,
    `Caps.tool_tail`, the fleet entry's `toolTail` and the adapter's
    tool-call tracking had no reader once the card went; capabilities are
    now `{answerPermission}` alone.
  - **Still registered with no UI caller:** `agents_stop_all`,
    `agents_clear_all`, `sessions_list`, `sessions_clear`,
    `session_delete` and `session_transcript` (and their hut-server rows).
    They are the agents capability's bulk-lifecycle and history verbs
    rather than dashboard views; whether they go is for the coordinator.
  - "Opening the fleet palette, the dashboard or the new-agent dialog"
    (2026-09-25, "The fleet asks only connected sessions") now reads
    without the dashboard.

- **2026-09-26, Agent control leaves the UI (owner decisions).**
  - **(A) The ⌘⇧A palette is read-only.** It lists every agent on every host
    and opens one (↵) or opens and anchors it (⌘↵); that is all. The
    permission answer (⌥A allow once, ⌥D deny), stop (⌥⌫) and delete (⇧⌥⌫,
    with its confirm), their answer row, footer hints and toasts all go. The
    waiting sub-row keeps the pending tool and command, and its hint
    (`WAIT_HINT`, one for every runtime) says the agent is waiting for
    permission without promising a way to answer it: ↵ would resume the
    session in a second process and leave the headless one blocked, so it
    must not claim to. New agents still launch from ⌘⇧N and the ⌘⇧P command
    list. This supersedes the 2026-09-26 entries above that put answering,
    stop and delete in the palette ("The palette now answers…", "Stop and
    delete move to the palette", "The answer names its request").
  - **(B) Commands with no caller are deleted everywhere** (the Tauri
    registry, web dispatch, `COMMAND_CAPS`, hut-server's handlers, and the
    hut-core code only they ran). Each was checked for callers in `ui/src`,
    `cli.rs` and Rust after the dashboard, housekeeping and diff-inbox
    removal and the palette change above:
    - `agent_answer_permission`: src/answers.rs and `hut_core::answers`; the
      fleet entry's `capabilities` (the adapters' `Caps`) and the permission
      detail's `requestId`, which existed only to gate and address it;
    - `agent_stop`, `agent_forget`, `agents_stop_all`, `agents_clear_all`:
      `hut_core::agents::stop` / `forget` and their scripts. Nothing stops or
      deletes an agent from the app now; the listing's 14-day prune of dead
      agents is what keeps `~/.term-hut/agents` from growing;
    - `sessions_list`, `sessions_clear`, `session_delete`,
      `session_transcript`, `claude_processes`: the sessions drawer's CLI
      history, main.rs's transcript parsers and `hut_core::sessions`;
    - `git_changed_files` (the diff inbox's last read):
      `hut_core::git::changed_files`, `parse_status_z` and `ChangedFile`.
      `status_letter` stays; the git status service uses it.
    - `agent_answer_text`, `claude_agents_registry`, `usage_fetch` and the
      `housekeep_*` rows were already gone and are pinned with the rest.
  - **Kept:** `fleet_list` and `agents_list` (the palette), `new_agent_launch`
    (the dialog), `agent_context`, `claude_trust_*`, and the app's
    `agents::spawn_with` path that `th agent run` uses.
  - **Caller-less, but not from this removal (left for the coordinator):**
    `create_worktree`, `remove_worktree`, `claude_version`, `serve_status`,
    `workspace_load` and `workspace_update` have had no `ui/src` caller since
    the chat panel went (or never had one); `agents_list` has no UI caller
    either but is the fleet listing's per-host leg.
  - **Tests.** `tests/no_agent_control.rs` and
    `ui/test/noAgentControl.test.js` pin the removal by scanning the sources;
    `ui/test/fleetPalette.test.js` pins that the keys do nothing and the
    hint promises nothing; hut-server's `handlers.rs` pins the commands as
    unknown there. The tests that pinned the removed behaviour (the
    palette's answer/stop/delete cases, hut-server's stop/forget, answer and
    session-history cases, hut-core's stop/forget and `changed_files` cases,
    src/answers.rs's and main.rs's unit tests, the conformance and route
    rows for `git_changed_files`) are deleted in the red commit.
