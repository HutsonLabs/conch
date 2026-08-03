# SSH remote workspaces — implementation contract

Goal: an anchor (workspace) may point at a remote host over SSH, and all
existing tooling (terminal, file tree, editor, search, Claude panel, LSP, git)
keeps working. Local anchors must behave EXACTLY as before — every dispatch is
additive, gated on the presence of a connection.

## Connection model (shared by all phases)

An anchor gains an optional `connection`. Absence ⇒ local (current behavior).

Frontend anchor schema (`ui/src/anchors.js`, frontend-owned, persisted via
`anchors_apply` ops):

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
  host). Auth is key-only — there is no password path into an anchor.
- Host key: verified against `~/.ssh/known_hosts`. Trust-on-first-use is
  deliberate, not automatic — an unknown key aborts the connection and is
  reported with its fingerprint, and only the connect modal's explicit "Trust"
  click re-dials under `TrustNew` to record it. A *changed* key is never
  accepted under any policy.
- Failures are reported as a tagged `Diagnosis`, not a string, so the connect
  modal can map each one to a single named cause and a single fix. Adding a
  variant means adding a matching `state_*` method in `ui/src/sshModal.js`; the
  wire shape is pinned by `ssh::tests::diagnosis_wire_shape`.
- Library: `russh` + `russh-sftp` (pure Rust async, uses the existing tokio
  runtime). Expose helpers the other phases need:
  - `pty_channel(conn, cwd, cols, rows) -> channel` (request-pty + shell, cd to cwd)
  - `exec(conn, cmd) -> (stdout, stderr, code)` (one-shot)
  - `exec_stream(conn, cmd) -> channel` (long-lived stdio, for LSP/claude)
  - `sftp(conn) -> SftpSession`
  - `remote_forward(conn, remote_port, local_port)` (Phase 3 IDE socket)
  - `probe(conn, trust_host_key) -> ProbeResult` (connect-modal preflight;
    seeds the pool on success so the new anchor opens instantly)
  - `install_pubkey(conn, password, pubkey)` — the one-time-password step. A
    password authenticates a single throwaway connection whose only purpose is
    appending our public key to the remote's `authorized_keys`; it is never
    persisted and never becomes the anchor's credential.

## Gates (every phase)

1. `cd src-tauri && cargo check` passes.
2. Local anchors unaffected: the `None` arm of every command is the original
   code, and every existing command stays registered in `main.rs`.
3. New commands registered in the `generate_handler!` list.

Keep the house style: terse comments explaining WHY, hsl() colors if any CSS,
no new JS build tooling (vanilla ES modules, `window.__TAURI__`).
