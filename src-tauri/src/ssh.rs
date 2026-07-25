// SSH remote-workspace connection manager (Phase 1 owns it; later phases reuse
// it). A single pool of authenticated russh client handles, keyed by
// user@host:port, is shared by every fs/process command so connections are
// established lazily and reused. All russh usage is confined to this module;
// the rest of the app deals only in the small `SshConn` value and the helper
// methods below.
//
// russh is fully async and drives each session on a background task it spawns
// on the (tauri-owned) tokio runtime. Our Tauri commands are synchronous, so we
// cross the sync↔async boundary with a single `block_on` per public call — safe
// because non-async Tauri commands run off the async executor.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use russh::client::{self, AuthResult, Handle};
use russh::keys::agent::client::AgentClient;
use russh::keys::known_hosts::{check_known_hosts, learn_known_hosts};
use russh::keys::{load_secret_key, HashAlg, PrivateKeyWithHashAlg, PublicKey};
use russh::ChannelMsg;
use tauri::async_runtime::block_on;
use tauri::Emitter;

// The shared connection descriptor, carried by every fs/process command.
// Absence (a `None` on the command) means "local"; presence routes to SSH.
#[derive(serde::Deserialize, Clone, Hash, Eq, PartialEq, Debug)]
pub struct SshConn {
    pub host: String,
    pub user: Option<String>,
    pub port: Option<u16>,
}

impl SshConn {
    // Pool key. Derived from the raw anchor fields (alias + optional overrides)
    // so repeated commands against the same anchor share one connection.
    fn key(&self) -> String {
        format!(
            "{}@{}:{}",
            self.user.clone().unwrap_or_default(),
            self.host,
            self.port.unwrap_or(0)
        )
    }
}

// A live remote terminal: the writable half of a russh PTY channel. The
// readable half is consumed by a background task (see `spawn_pty`) that mirrors
// the local PTY's `pty://output` / `pty://exit` events. Dropping this closes
// the channel, so an anchor switch tears the remote shell down just like the
// local one.
pub struct RemotePty {
    write: russh::ChannelWriteHalf<client::Msg>,
}

impl RemotePty {
    // Route keystrokes to the remote shell. Blocks briefly on the channel send.
    pub fn write(&self, data: &[u8]) -> Result<(), String> {
        block_on(self.write.data_bytes(data.to_vec())).map_err(|e| e.to_string())
    }

    // Propagate an xterm resize to the remote PTY.
    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        block_on(self.write.window_change(cols as u32, rows as u32, 0, 0))
            .map_err(|e| e.to_string())
    }
}

// Our client-side handler. Its only real job is host-key verification.
struct Client {
    host: String,
    port: u16,
}

impl client::Handler for Client {
    type Error = russh::Error;

    // TOFU (trust-on-first-use) host keys: accept an unknown host and record it
    // to ~/.ssh/known_hosts, matching how a first `ssh` connection behaves after
    // the interactive prompt. Tradeoff: this offers no protection against a
    // man-in-the-middle on the *first* connection, and here we also accept a
    // *changed* key rather than hard-failing — acceptable for this first cut,
    // but a hardened build should reject `Err(KeyChanged)` and surface it.
    async fn check_server_key(&mut self, key: &PublicKey) -> Result<bool, Self::Error> {
        match check_known_hosts(&self.host, self.port, key) {
            Ok(true) => Ok(true), // known and matching
            Ok(false) => {
                // Unknown host — record and trust (TOFU).
                let _ = learn_known_hosts(&self.host, self.port, key);
                Ok(true)
            }
            Err(_) => {
                // Key changed or unparsable. Phase-1 leniency: record + accept.
                let _ = learn_known_hosts(&self.host, self.port, key);
                Ok(true)
            }
        }
    }
}

#[derive(Default)]
pub struct SshManager {
    // ConnKey (user@host:port) -> authenticated handle, reused across commands.
    pool: Mutex<HashMap<String, Arc<Handle<Client>>>>,
}

// Resolved connection parameters after merging the anchor's SshConn with any
// matching ~/.ssh/config Host block.
struct Resolved {
    hostname: String,
    user: String,
    port: u16,
    identities: Vec<PathBuf>,
}

impl SshManager {
    // --- Public helper API (sync wrappers; one block_on each) ---

    // Open an interactive login shell on the remote in `cwd` and stream its
    // output as `pty://output` / `pty://exit` (same events, raw bytes, and
    // generation semantics as the local PTY). Returns the writable half so the
    // caller can route keystrokes/resizes.
    pub fn spawn_pty(
        &self,
        app: tauri::AppHandle,
        conn: &SshConn,
        cwd: Option<String>,
        cols: u16,
        rows: u16,
        my_gen: u64,
    ) -> Result<RemotePty, String> {
        block_on(async {
            let handle = self.connection(conn).await?;
            let channel = handle
                .channel_open_session()
                .await
                .map_err(|e| e.to_string())?;
            channel
                .request_pty(true, "xterm-256color", cols as u32, rows as u32, 0, 0, &[])
                .await
                .map_err(|e| e.to_string())?;
            // A login shell started in `cwd`. We `exec` a shell rather than
            // `request_shell` so we can cd first; `exec` with a PTY attached is
            // still fully interactive. Single-quote the path (escaping embedded
            // quotes) so odd characters can't break out of the command.
            let cmd = match cwd.as_deref().filter(|s| !s.is_empty()) {
                Some(dir) => format!(
                    "cd '{}' 2>/dev/null; exec \"$SHELL\" -l",
                    dir.replace('\'', "'\\''")
                ),
                None => "exec \"$SHELL\" -l".to_string(),
            };
            channel.exec(true, cmd).await.map_err(|e| e.to_string())?;

            let (mut read, write) = channel.split();
            // Reader task: forward raw remote bytes to the webview, then emit the
            // replaced/exited signal keyed by generation (frontend filters stale).
            tauri::async_runtime::spawn(async move {
                loop {
                    match read.wait().await {
                        Some(ChannelMsg::Data { data }) => {
                            let _ = app.emit("pty://output", data.to_vec());
                        }
                        Some(ChannelMsg::ExtendedData { data, .. }) => {
                            let _ = app.emit("pty://output", data.to_vec());
                        }
                        Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
                        Some(_) => {}
                    }
                }
                let _ = app.emit("pty://exit", serde_json::json!({ "gen": my_gen }));
            });

            Ok(RemotePty { write })
        })
    }

    // One-shot command. Returns (stdout, stderr, exit_code). Used by the fs and
    // git phases for their remote equivalents.
    #[allow(dead_code)] // wired in a later phase
    pub fn exec(&self, conn: &SshConn, cmd: &str) -> Result<(String, String, i32), String> {
        block_on(async {
            let handle = self.connection(conn).await?;
            let mut channel = handle
                .channel_open_session()
                .await
                .map_err(|e| e.to_string())?;
            channel.exec(true, cmd).await.map_err(|e| e.to_string())?;
            let (mut out, mut err, mut code) = (Vec::new(), Vec::new(), 0i32);
            while let Some(msg) = channel.wait().await {
                match msg {
                    ChannelMsg::Data { data } => out.extend_from_slice(&data),
                    ChannelMsg::ExtendedData { data, ext: 1 } => err.extend_from_slice(&data),
                    ChannelMsg::ExitStatus { exit_status } => code = exit_status as i32,
                    ChannelMsg::Eof | ChannelMsg::Close => break,
                    _ => {}
                }
            }
            Ok((
                String::from_utf8_lossy(&out).into_owned(),
                String::from_utf8_lossy(&err).into_owned(),
                code,
            ))
        })
    }

    // Long-lived stdio channel (LSP / claude in later phases). Caller drives it
    // via `.wait()` / `.make_writer()` / `.into_stream()`.
    #[allow(dead_code)] // wired in a later phase
    pub fn exec_stream(
        &self,
        conn: &SshConn,
        cmd: &str,
    ) -> Result<russh::Channel<client::Msg>, String> {
        block_on(async {
            let handle = self.connection(conn).await?;
            let channel = handle
                .channel_open_session()
                .await
                .map_err(|e| e.to_string())?;
            channel.exec(true, cmd).await.map_err(|e| e.to_string())?;
            Ok(channel)
        })
    }

    // An SFTP session over the connection (remote file tree / editor phase).
    #[allow(dead_code)] // callers below use sftp_session directly
    pub fn sftp(&self, conn: &SshConn) -> Result<russh_sftp::client::SftpSession, String> {
        block_on(self.sftp_session(conn))
    }

    // Open a fresh SFTP subsystem channel. Async internal so the remote fs
    // helpers below can drive session + operations under a single block_on
    // (nesting block_on on the tauri runtime would deadlock).
    async fn sftp_session(
        &self,
        conn: &SshConn,
    ) -> Result<russh_sftp::client::SftpSession, String> {
        let handle = self.connection(conn).await?;
        let channel = handle
            .channel_open_session()
            .await
            .map_err(|e| e.to_string())?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|e| e.to_string())?;
        russh_sftp::client::SftpSession::new(channel.into_stream())
            .await
            .map_err(|e| e.to_string())
    }

    // --- Remote fs command backends (Phase 2). Each is the `Some(conn)` arm of
    // the matching fs_* Tauri command; the `None` arm keeps the original local
    // std::fs code. One block_on per call, mirroring the sync helper contract. ---

    // SFTP readdir → (is_dir, name) pairs, matching what the local fs_list
    // collects before sorting. `.`/`..` are skipped. Symlinks are stat-followed
    // so a link to a directory reads as a dir, exactly like the local path's
    // `entry.path().is_dir()` (which follows). That costs one extra round-trip
    // per symlink only.
    pub fn sftp_list(&self, conn: &SshConn, path: &str) -> Result<Vec<(bool, String)>, String> {
        block_on(async {
            let sftp = self.sftp_session(conn).await?;
            let rd = sftp.read_dir(path).await.map_err(|e| e.to_string())?;
            let mut out = Vec::new();
            for entry in rd {
                let name = entry.file_name();
                if name == "." || name == ".." {
                    continue;
                }
                let ft = entry.file_type();
                let is_dir = if ft.is_symlink() {
                    let full = join_posix(path, &name);
                    sftp.metadata(full).await.map(|m| m.is_dir()).unwrap_or(false)
                } else {
                    ft.is_dir()
                };
                out.push((is_dir, name));
            }
            Ok(out)
        })
    }

    // SFTP read of a UTF-8 text file. Same guards/messages as local fs_read_text
    // (dir rejection, 12 MB cap, non-UTF-8 rejection).
    pub fn sftp_read_text(&self, conn: &SshConn, path: &str) -> Result<String, String> {
        const MAX: u64 = 12 * 1024 * 1024; // 12 MB
        block_on(async {
            let sftp = self.sftp_session(conn).await?;
            let meta = sftp.metadata(path).await.map_err(|e| e.to_string())?;
            if meta.is_dir() {
                return Err("path is a directory".into());
            }
            if meta.len() > MAX {
                return Err(format!("file too large ({} bytes)", meta.len()));
            }
            let bytes = sftp.read(path).await.map_err(|e| e.to_string())?;
            String::from_utf8(bytes).map_err(|_| "not a UTF-8 text file".into())
        })
    }

    // SFTP write (autosave). Like local fs_write_text, refuses to create a new
    // file or clobber a directory — the path must already be a regular file.
    pub fn sftp_write_text(&self, conn: &SshConn, path: &str, contents: &str) -> Result<(), String> {
        block_on(async {
            let sftp = self.sftp_session(conn).await?;
            match sftp.metadata(path).await {
                Ok(m) if m.is_dir() => return Err("path is a directory".into()),
                Ok(_) => {}
                Err(e) => return Err(e.to_string()),
            }
            sftp.write(path, contents.as_bytes()).await.map_err(|e| e.to_string())
        })
    }

    // SFTP create of an empty file or a directory. Never clobbers: an existing
    // path is an error, matching local fs_create semantics.
    pub fn sftp_create(&self, conn: &SshConn, path: &str, is_dir: bool) -> Result<(), String> {
        block_on(async {
            let sftp = self.sftp_session(conn).await?;
            if sftp.try_exists(path).await.unwrap_or(false) {
                let name = path.rsplit('/').next().unwrap_or(path);
                return Err(format!("\"{name}\" already exists"));
            }
            if is_dir {
                sftp.create_dir(path).await.map_err(|e| e.to_string())
            } else {
                // create() opens+truncates a regular file; drop closes it.
                sftp.create(path).await.map(|_| ()).map_err(|e| e.to_string())
            }
        })
    }

    // SFTP rename/move. `to` must not already exist so a rename can't silently
    // destroy a sibling (same guard as local fs_rename).
    pub fn sftp_rename(&self, conn: &SshConn, from: &str, to: &str) -> Result<(), String> {
        block_on(async {
            let sftp = self.sftp_session(conn).await?;
            if !sftp.try_exists(from).await.unwrap_or(false) {
                return Err("source no longer exists".into());
            }
            if sftp.try_exists(to).await.unwrap_or(false) {
                let name = to.rsplit('/').next().unwrap_or(to);
                return Err(format!("\"{name}\" already exists"));
            }
            sftp.rename(from, to).await.map_err(|e| e.to_string())
        })
    }

    // Remote delete. Degrades from the local Trash: a remote host has no macOS
    // Trash, so this is a permanent `rm -rf` over exec (dirs and files alike).
    // We shell out rather than SFTP-remove so we can recurse into directories in
    // one round-trip. Single-quote the path so odd characters can't break out.
    pub fn remote_trash(&self, conn: &SshConn, path: &str) -> Result<(), String> {
        let cmd = format!("rm -rf -- {}", shell_quote(path));
        let (_, err, code) = self.exec(conn, &cmd)?;
        if code == 0 {
            Ok(())
        } else {
            Err(err.trim().to_string())
        }
    }

    // Best-effort remote gitignore probe: one `git check-ignore -z` over exec,
    // names passed as args (relative to `dir` via -C). Same semantics as the
    // local batched call — empty outside a repo or on any error. Returns the
    // subset of `names` that git ignores.
    pub fn remote_git_ignored(
        &self,
        conn: &SshConn,
        dir: &str,
        names: &[String],
    ) -> std::collections::HashSet<String> {
        if names.is_empty() {
            return std::collections::HashSet::new();
        }
        let args: String = names.iter().map(|n| shell_quote(n)).collect::<Vec<_>>().join(" ");
        let cmd = format!("git -C {} check-ignore -z -- {}", shell_quote(dir), args);
        let Ok((out, _, _)) = self.exec(conn, &cmd) else {
            return std::collections::HashSet::new();
        };
        out.split('\0').filter(|s| !s.is_empty()).map(String::from).collect()
    }

    // Remote content search for the @-mention typeahead. We do NOT walk SFTP
    // (per-entry round-trips are far too slow); instead run ripgrep on the host
    // and fall back to grep/find when rg is absent. Returns root-relative paths.
    pub fn remote_search(&self, conn: &SshConn, root: &str, query: &str) -> Result<Vec<String>, String> {
        let q = shell_quote(query);
        let r = shell_quote(root);
        // rg content match (files-with-matches); grep -rl fallback; and when the
        // query is empty rg/grep would error, so `find` lists files instead.
        // All emit NUL-separated paths, sliced back to root-relative and capped.
        let cmd = format!(
            "cd {r} && \
             if command -v rg >/dev/null 2>&1; then rg --files-with-matches --null -i -- {q} . 2>/dev/null; \
             elif [ -n {q} ]; then grep -rlZ -i -- {q} . 2>/dev/null; \
             else find . -type f -print0 2>/dev/null; fi | head -c 100000"
        );
        let (out, _, _) = self.exec(conn, &cmd)?;
        let mut paths: Vec<String> = out
            .split('\0')
            .filter(|s| !s.is_empty())
            .map(|s| s.strip_prefix("./").unwrap_or(s).to_string())
            .collect();
        paths.truncate(30);
        Ok(paths)
    }

    // Ask the server to forward `remote_port` back to us (Phase 3 IDE socket).
    // Phase 1 only establishes the forward request; wiring accepted channels to
    // a local port belongs to the phase that needs it (it requires handling
    // `server_channel_open_forwarded_tcpip` in the Handler).
    #[allow(dead_code)] // wired in a later phase
    pub fn remote_forward(
        &self,
        conn: &SshConn,
        remote_port: u32,
        _local_port: u16,
    ) -> Result<(), String> {
        block_on(async {
            let handle = self.connection(conn).await?;
            handle
                .tcpip_forward("", remote_port)
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        })
    }

    // --- Internals ---

    // Get (or lazily establish) the pooled handle for a connection.
    async fn connection(&self, conn: &SshConn) -> Result<Arc<Handle<Client>>, String> {
        let key = conn.key();
        // Reuse a live handle if we have one; drop the lock before any await.
        {
            let pool = self.pool.lock().unwrap();
            if let Some(h) = pool.get(&key) {
                if !h.is_closed() {
                    return Ok(h.clone());
                }
            }
        }
        let handle = Arc::new(self.establish(conn).await?);
        self.pool.lock().unwrap().insert(key, handle.clone());
        Ok(handle)
    }

    // TCP-connect + authenticate a fresh handle.
    async fn establish(&self, conn: &SshConn) -> Result<Handle<Client>, String> {
        let r = resolve(conn);
        let config = Arc::new(client::Config::default());
        let client = Client {
            host: r.hostname.clone(),
            port: r.port,
        };
        let mut handle = client::connect(config, (r.hostname.as_str(), r.port), client)
            .await
            .map_err(|e| format!("ssh connect to {}:{} failed: {e}", r.hostname, r.port))?;

        // Auth order: ssh-agent, then each candidate identity file.
        if try_agent(&mut handle, &r.user).await {
            return Ok(handle);
        }
        for id in &r.identities {
            if try_key(&mut handle, &r.user, id).await {
                return Ok(handle);
            }
        }
        Err(format!("ssh authentication failed for {}@{}", r.user, r.hostname))
    }
}

// Authenticate every identity the running ssh-agent holds.
async fn try_agent(handle: &mut Handle<Client>, user: &str) -> bool {
    let Ok(mut agent) = AgentClient::connect_env().await else {
        return false;
    };
    let Ok(idents) = agent.request_identities().await else {
        return false;
    };
    for id in idents {
        let pk = id.public_key().into_owned();
        if let Ok(AuthResult::Success) = handle
            .authenticate_publickey_with(user, pk, None, &mut agent)
            .await
        {
            return true;
        }
    }
    false
}

// Authenticate with a private key file (unencrypted keys only for this cut).
async fn try_key(handle: &mut Handle<Client>, user: &str, path: &PathBuf) -> bool {
    let Ok(key) = load_secret_key(path, None) else {
        return false;
    };
    // For RSA, pick the strongest hash the server advertised (SHA-2), else the
    // key defaults to legacy SHA-1 which many servers now reject.
    let hash: Option<HashAlg> = if key.algorithm().is_rsa() {
        handle.best_supported_rsa_hash().await.ok().flatten().flatten()
    } else {
        None
    };
    let key = PrivateKeyWithHashAlg::new(Arc::new(key), hash);
    matches!(
        handle.authenticate_publickey(user, key).await,
        Ok(AuthResult::Success)
    )
}

// Merge the anchor's SshConn with any matching ~/.ssh/config Host block and
// fill in defaults (current user, port 22, default key paths).
fn resolve(conn: &SshConn) -> Resolved {
    let cfg = parse_ssh_config(&conn.host);
    let home = std::env::var("HOME").unwrap_or_default();
    let hostname = cfg.hostname.clone().unwrap_or_else(|| conn.host.clone());
    let user = conn
        .user
        .clone()
        .or(cfg.user.clone())
        .or_else(|| std::env::var("USER").ok())
        .unwrap_or_else(|| "root".into());
    let port = conn.port.or(cfg.port).unwrap_or(22);

    // IdentityFile from config first, else the usual default keys.
    let mut identities: Vec<PathBuf> = cfg.identities.clone();
    if identities.is_empty() {
        for name in ["id_ed25519", "id_ecdsa", "id_rsa"] {
            let p = PathBuf::from(&home).join(".ssh").join(name);
            if p.exists() {
                identities.push(p);
            }
        }
    }
    Resolved { hostname, user, port, identities }
}

#[derive(Default)]
struct HostConfig {
    hostname: Option<String>,
    user: Option<String>,
    port: Option<u16>,
    identities: Vec<PathBuf>,
}

// Minimal ~/.ssh/config parser: walk Host blocks, honor the first one whose
// pattern list matches `alias` (supporting a leading/trailing `*` glob), and
// collect HostName/User/Port/IdentityFile. Deliberately small — full OpenSSH
// config semantics (Match, includes, per-key precedence) are out of scope here.
fn parse_ssh_config(alias: &str) -> HostConfig {
    let mut out = HostConfig::default();
    let home = std::env::var("HOME").unwrap_or_default();
    let path = PathBuf::from(&home).join(".ssh").join("config");
    let Ok(text) = std::fs::read_to_string(&path) else {
        return out;
    };
    let mut in_match = false;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (key, val) = match line.split_once(char::is_whitespace) {
            Some((k, v)) => (k.to_ascii_lowercase(), v.trim()),
            None => continue,
        };
        if key == "host" {
            in_match = val.split_whitespace().any(|pat| host_matches(pat, alias));
            continue;
        }
        if !in_match {
            continue;
        }
        match key.as_str() {
            "hostname" => out.hostname = Some(val.to_string()),
            "user" => out.user = Some(val.to_string()),
            "port" => out.port = val.parse().ok(),
            "identityfile" => out.identities.push(PathBuf::from(expand_tilde(val, &home))),
            _ => {}
        }
    }
    out
}

// Simple glob match for a single Host pattern: exact, or `*` wildcards.
fn host_matches(pattern: &str, alias: &str) -> bool {
    if pattern == "*" || pattern == alias {
        return true;
    }
    if let Some(suffix) = pattern.strip_prefix('*') {
        return alias.ends_with(suffix);
    }
    if let Some(prefix) = pattern.strip_suffix('*') {
        return alias.starts_with(prefix);
    }
    false
}

// Join a POSIX remote directory and a child name with '/'. Remote paths are
// always POSIX regardless of the local platform's separator.
fn join_posix(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

// Single-quote a string for a POSIX shell so arbitrary paths/queries can't break
// out of the command (closes the quote, escapes the literal ', reopens).
fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn expand_tilde(path: &str, home: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/") {
        format!("{home}/{rest}")
    } else if path == "~" {
        home.to_string()
    } else {
        path.to_string()
    }
}
