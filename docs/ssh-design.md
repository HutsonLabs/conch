# SSH remote workspaces — implementation contract

Goal: an anchor (workspace) may point at a remote host over SSH, and all
existing tooling (terminal, file tree, editor, search, Claude panel, LSP, git)
keeps working. Local anchors must behave EXACTLY as before — every dispatch is
additive, gated on the presence of a connection.

## Connection model (shared by all phases)

An anchor gains an optional `connection`. Absence ⇒ local (current behavior).

Frontend anchor schema (`ui/src/anchors.js`, frontend-owned, persisted via
`anchors_save`):

```
Anchor {
  id, path, lastSessionId, permMode, parentId?, runningAtQuit,
  connection?: { host: string, user?: string, port?: number }  // absent ⇒ local
}
```

- For a remote anchor, `path` is the REMOTE absolute path (e.g. `/home/me/proj`).
- The frontend passes a `conn` argument to every backend command that touches
  files or processes, derived from the active anchor:
  `conn = anchor.connection ?? null`.

Rust side — a shared type used by every command:

```rust
#[derive(serde::Deserialize, Clone, Hash, Eq, PartialEq)]
pub struct SshConn { pub host: String, pub user: Option<String>, pub port: Option<u16> }
```

Every fs/process command gains `conn: Option<SshConn>`. Dispatch rule:
`match conn { None => <existing local code, unchanged>, Some(c) => <ssh path> }`.

## `ssh.rs` — connection manager (Phase 1 owns it; later phases reuse it)

- Tauri managed state `SshManager` holding a pool:
  `Mutex<HashMap<ConnKey, Arc<Handle>>>` where `ConnKey = user@host:port`.
  Connections are lazily established and reused across commands.
- Auth order: ssh-agent (`SSH_AUTH_SOCK`) → `IdentityFile` from `~/.ssh/config`
  → default keys (`~/.ssh/id_ed25519`, `~/.ssh/id_rsa`). Parse `~/.ssh/config`
  for at least `HostName`, `User`, `Port`, `IdentityFile` (honor the aliased
  host). Host key: accept-and-record to `~/.ssh/known_hosts` (TOFU); do not
  hard-fail on unknown host in this first cut, but comment the tradeoff.
- Library: `russh` + `russh-sftp` (pure Rust async, uses the existing tokio
  runtime). Expose helpers the other phases need:
  - `pty_channel(conn, cwd, cols, rows) -> channel` (request-pty + shell, cd to cwd)
  - `exec(conn, cmd) -> (stdout, stderr, code)` (one-shot)
  - `exec_stream(conn, cmd) -> channel` (long-lived stdio, for LSP/claude)
  - `sftp(conn) -> SftpSession`
  - `remote_forward(conn, remote_port, local_port)` (Phase 3 IDE socket)

## Gates (every phase)

1. `cd src-tauri && cargo check` passes.
2. Local anchors unaffected: the `None` arm of every command is the original
   code, and every existing command stays registered in `main.rs`.
3. New commands registered in the `generate_handler!` list.

Keep the house style: terse comments explaining WHY, hsl() colors if any CSS,
no new JS build tooling (vanilla ES modules, `window.__TAURI__`).
