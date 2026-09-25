// One hut-server session per SSH workspace (docs/plans/remote-server.md,
// D3.2 and D4.1).
//
// Every SSH command whose `hut_proto::caps` route is `fs`, `search` or `git`
// runs on the workspace's `RemoteClient` instead of the legacy SFTP/exec
// arms in ssh.rs. The session for a conn is created lazily by its first
// command and connected exactly once, whatever the number of commands that
// raced to create it: the per-key gate pattern `SshManager` uses for its
// pool, so five commands fired at launch open one proxy, not five (each
// fresh proxy would kill the daemon the previous one started).
//
// The app contract the UI builds against:
// - events `remote://state` {conn, state, status?, error?} on every change
//   of the workspace chip's state ('connecting' | 'connected' |
//   'reconnecting' | 'disconnected'), with the connect stage in progress as
//   `status` (a `ConnectStatus`) and the `RemoteError` when disconnected;
//   `remote://incident` {conn, error} once per incident; and
//   `remote://restarted` {conn, rehydrated} when a fresh daemon replaced one
//   that died. `conn` is the anchor's `{host, user?, port?}`;
// - `remote_state {conn}` answers the current state object, and
//   `remote_remedy {conn, remedy}` runs a `Remedy` by its variant name
//   (`Retry`, `ShowServerLog`, `CopyDiagnostics`, ...) and answers its JSON;
// - results and error strings are the ones the legacy arms return, so the
//   frontend can't tell the carrier apart, except where hut-server is right
//   and legacy was not (saves truncate and land before the reply, gitignore
//   flags, search skips ignored files);
// - `fs_read_text` answers `{text, hash}` when called with `withHash: true`
//   (the plain string otherwise), and `fs_write_text` with a stale
//   `baseHash` fails with `conflict:` followed by the JSON `{remoteHash}`;
// - `fs_copy_in`'s `src` is a path on THIS machine (a Finder drop): the
//   client reads it and sends its contents to the server.
//
// Test hooks, read from the environment when the app starts:
// - `HUT_REMOTE_LEGACY=1` keeps the legacy SSH arms (the conformance
//   suite's `legacy_ssh` mode) until Phase 8 deletes them;
// - `HUT_REMOTE_MEM_SERVER` / `HUT_REMOTE_MEM_HOME`: every SSH conn's
//   session runs over `MemTransport` with that `hut-server` binary and
//   `$HOME` on this machine instead of over SSH (the `server_mem` mode);
// - `HUT_REMOTE_HEARTBEAT_MS`, `HUT_REMOTE_RECONNECT_TIMEOUT_MS` and
//   `HUT_REMOTE_BACKGROUND_RETRY_MS` shorten Zed's 5 s heartbeat, the 30 s
//   reconnect attempt, and the first 30 s background retry, so the chaos
//   suite can walk a link through disconnected and back in seconds.

use std::sync::Arc;

use hut_client::{RemoteClient, Transport};
use hut_proto::RemoteError;
use serde_json::Value;

use crate::ssh::SshConn;

/// Keep the legacy SSH arms when set to `1`.
pub const LEGACY_ENV: &str = "HUT_REMOTE_LEGACY";
/// The `hut-server` binary for `MemTransport` sessions.
pub const MEM_SERVER_ENV: &str = "HUT_REMOTE_MEM_SERVER";
/// The `$HOME` `MemTransport` sessions run in.
pub const MEM_HOME_ENV: &str = "HUT_REMOTE_MEM_HOME";
/// Ping interval and ping timeout, in ms (Zed: 5000 each).
pub const HEARTBEAT_ENV: &str = "HUT_REMOTE_HEARTBEAT_MS";
/// How long one reconnect attempt may take, in ms (Zed: 30000).
pub const RECONNECT_TIMEOUT_ENV: &str = "HUT_REMOTE_RECONNECT_TIMEOUT_MS";
/// The first background retry after the reconnect attempts ran out, in ms
/// (30000, doubling to 5 min).
pub const BACKGROUND_RETRY_ENV: &str = "HUT_REMOTE_BACKGROUND_RETRY_MS";

/// Makes the transport a conn's session runs over.
pub type TransportFor = Arc<dyn Fn(&SshConn) -> Arc<dyn Transport> + Send + Sync>;

/// Emits an app event (`remote://state`, ...) to every window.
pub type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// Every SSH workspace's session.
pub struct Sessions {
    transport_for: TransportFor,
    emit: Emit,
}

impl Sessions {
    pub fn new(transport_for: TransportFor, emit: Emit) -> Self {
        Self { transport_for, emit }
    }

    /// `conn`'s session, created and connected by the first caller; every
    /// concurrent caller waits for that one. A failed first connect leaves
    /// the session `disconnected` with its incident until a `Retry`.
    pub async fn client(&self, conn: &SshConn) -> Result<Arc<RemoteClient>, RemoteError> {
        todo!("Sessions::client {conn:?}")
    }

    /// Run a routed command on `conn`'s session, with the app's result and
    /// error shapes (see the module comment).
    pub async fn call(&self, conn: &SshConn, cmd: &str, args: Value) -> Result<Value, String> {
        todo!("Sessions::call {conn:?} {cmd} {args}")
    }

    /// The `remote_state` object for `conn`.
    pub fn state(&self, conn: &SshConn) -> Value {
        todo!("Sessions::state {conn:?}")
    }

    /// Run the remedy named `remedy` (a `hut_proto::Remedy` variant name)
    /// for `conn`: `Retry` starts a new round of attempts, `ShowServerLog`
    /// answers the daemon's log lines, `CopyDiagnostics` the doctor report.
    pub async fn remedy(&self, conn: &SshConn, remedy: &str) -> Result<Value, String> {
        todo!("Sessions::remedy {conn:?} {remedy}")
    }
}

/// Whether `cmd` runs through hut-server for an SSH workspace: its
/// `COMMAND_CAPS` route is the `fs`, `search` or `git` capability.
pub fn routes_through_server(cmd: &str) -> bool {
    todo!("routes_through_server {cmd}")
}

/// The `conn` of the `remote://*` events: `{host, user?, port?}`, the
/// optional fields only when the anchor sets them.
pub fn conn_json(conn: &SshConn) -> Value {
    todo!("conn_json {conn:?}")
}

/// The `--identifier` of `conn`'s workspace daemon: stable for the anchor,
/// distinct between anchors, and short and plain enough for a socket path
/// (Zed's `workspace-<id>`).
pub fn identifier(conn: &SshConn) -> String {
    todo!("identifier {conn:?}")
}

#[cfg(test)]
mod tests {
    //! The session manager over `MemTransport`: the real `hut-server proxy`
    //! and daemon, run on this machine in a temp `$HOME`, so the tests need
    //! no SSH host. The SSH carrier itself is covered by
    //! tests/remote_route.rs against the sshd fixture.

    use super::*;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Mutex, OnceLock};

    use hut_client::transport::BoxFuture;
    use hut_client::{Connection, MemTransport, StatusSink};
    use hut_proto::caps::{command_caps, Cap, Route};
    use serde_json::json;
    use sha2::{Digest, Sha256};

    /// The `hut-server` binary, built once per test process with the same
    /// cargo, profile and target dir as this test (Cargo only gives
    /// `CARGO_BIN_EXE_*` to the package that owns a binary).
    fn server_bin() -> PathBuf {
        static BIN: OnceLock<PathBuf> = OnceLock::new();
        BIN.get_or_init(|| {
            let exe = std::env::current_exe().expect("current_exe");
            let profile_dir = exe.parent().and_then(Path::parent).expect("target/<profile>").to_path_buf();
            let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
            let mut cmd = std::process::Command::new(cargo);
            cmd.args(["build", "--quiet", "-p", "hut-server", "--bin", "hut-server"])
                .current_dir(env!("CARGO_MANIFEST_DIR"))
                .env("CARGO_TARGET_DIR", profile_dir.parent().expect("target dir"));
            if profile_dir.file_name().is_some_and(|n| n == "release") {
                cmd.arg("--release");
            }
            assert!(cmd.status().expect("run cargo build -p hut-server").success(), "building hut-server failed");
            profile_dir.join("hut-server")
        })
        .clone()
    }

    /// A fresh `/tmp/hut-sess-<pid>-<n>`, canonical (macOS's /tmp is a
    /// link), removed with the daemons it holds when dropped.
    struct Home(PathBuf);

    impl Home {
        fn new() -> Self {
            static N: AtomicUsize = AtomicUsize::new(0);
            let dir = PathBuf::from(format!(
                "/tmp/hut-sess-{}-{}",
                std::process::id(),
                N.fetch_add(1, Ordering::SeqCst)
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(std::fs::canonicalize(&dir).unwrap())
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            // The test daemons idle out on their own (HUT_SERVER_IDLE_MS).
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A transport that counts the proxies it starts.
    struct Counting {
        inner: MemTransport,
        fresh: AtomicUsize,
        reconnects: AtomicUsize,
    }

    impl Transport for Counting {
        fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
            let counter = if reconnect { &self.reconnects } else { &self.fresh };
            counter.fetch_add(1, Ordering::SeqCst);
            self.inner.connect(reconnect, status)
        }
    }

    /// Sessions whose every conn runs `bin` in `home`, the transports they
    /// made (by conn host), and the events they emitted.
    struct Harness {
        sessions: Arc<Sessions>,
        transports: Arc<Mutex<Vec<(String, Arc<Counting>)>>>,
        events: Arc<Mutex<Vec<(String, Value)>>>,
    }

    impl Harness {
        fn new(home: &Home) -> Self {
            Self::with_bin(home, server_bin())
        }

        fn with_bin(home: &Home, bin: PathBuf) -> Self {
            let transports: Arc<Mutex<Vec<(String, Arc<Counting>)>>> = Arc::default();
            let events: Arc<Mutex<Vec<(String, Value)>>> = Arc::default();
            let home = home.path().to_path_buf();
            let made = transports.clone();
            let transport_for: TransportFor = Arc::new(move |conn: &SshConn| {
                let t = Arc::new(Counting {
                    inner: MemTransport::new(bin.clone(), home.clone(), identifier(conn))
                        .with_env("HUT_SERVER_IDLE_MS", "20000"),
                    fresh: AtomicUsize::new(0),
                    reconnects: AtomicUsize::new(0),
                });
                made.lock().unwrap().push((conn.host.clone(), t.clone()));
                t as Arc<dyn Transport>
            });
            let sink = events.clone();
            let emit: Emit = Arc::new(move |name: &str, payload: Value| {
                sink.lock().unwrap().push((name.to_string(), payload));
            });
            Self { sessions: Arc::new(Sessions::new(transport_for, emit)), transports, events }
        }

        /// Proxies started for `host`, fresh ones, over every transport made
        /// for it.
        fn fresh_connects(&self, host: &str) -> usize {
            let t = self.transports.lock().unwrap();
            t.iter().filter(|(h, _)| h == host).map(|(_, c)| c.fresh.load(Ordering::SeqCst)).sum()
        }

        fn events(&self, name: &str) -> Vec<Value> {
            self.events.lock().unwrap().iter().filter(|(n, _)| n == name).map(|(_, p)| p.clone()).collect()
        }
    }

    fn conn(host: &str) -> SshConn {
        SshConn { host: host.to_string(), user: None, port: None }
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Wait up to 10 s for `cond`.
    async fn eventually(mut cond: impl FnMut() -> bool) -> bool {
        for _ in 0..200 {
            if cond() {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        cond()
    }

    // ---- routing -----------------------------------------------------------

    #[test]
    fn exactly_the_fs_search_and_git_commands_route_through_the_server() {
        for c in command_caps() {
            let want = matches!(c.route, Route::Cap(Cap::Fs | Cap::Search | Cap::Git));
            assert_eq!(routes_through_server(c.name), want, "{}", c.name);
        }
        // Commands that take no conn never reach a session.
        assert!(!routes_through_server("cli_status"));
        assert!(!routes_through_server("no_such_command"));
    }

    #[test]
    fn the_event_conn_is_the_anchor_with_only_the_fields_it_sets() {
        assert_eq!(conn_json(&conn("box")), json!({ "host": "box" }));
        let full = SshConn { host: "box".into(), user: Some("me".into()), port: Some(2222) };
        assert_eq!(conn_json(&full), json!({ "host": "box", "user": "me", "port": 2222 }));
    }

    #[test]
    fn identifiers_are_stable_distinct_and_socket_safe() {
        let a = conn("box");
        let b = SshConn { host: "box".into(), user: Some("me".into()), port: None };
        let c = SshConn { host: "box".into(), user: None, port: Some(2222) };
        assert_eq!(identifier(&a), identifier(&conn("box")), "stable for the anchor");
        let ids = [identifier(&a), identifier(&b), identifier(&c), identifier(&conn("other"))];
        for (i, x) in ids.iter().enumerate() {
            assert!(
                !x.is_empty() && x.len() <= 32 && x.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-'),
                "{x:?} must be short and plain enough for a socket path"
            );
            for y in &ids[i + 1..] {
                assert_ne!(x, y, "anchors must not share a daemon");
            }
        }
    }

    // ---- one session per conn (T3.2) -----------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn five_concurrent_first_commands_open_one_session() {
        let home = Home::new();
        std::fs::create_dir_all(home.path().join("d/sub")).unwrap();
        let h = Harness::new(&home);
        let dir = home.path().join("d").to_string_lossy().into_owned();

        let calls: Vec<_> = (0..5)
            .map(|_| {
                let sessions = h.sessions.clone();
                let dir = dir.clone();
                tokio::spawn(async move { sessions.call(&conn("box"), "fs_list", json!({ "path": dir })).await })
            })
            .collect();
        for call in calls {
            let listing = call.await.unwrap().expect("fs_list over the session");
            assert_eq!(listing["entries"][0]["name"], "sub", "{listing}");
        }
        assert_eq!(h.fresh_connects("box"), 1, "five first commands, one proxy");

        // Later commands, and `client`, reuse the same session.
        let a = h.sessions.client(&conn("box")).await.unwrap();
        let b = h.sessions.client(&conn("box")).await.unwrap();
        assert!(Arc::ptr_eq(&a, &b));
        h.sessions.call(&conn("box"), "fs_list", json!({ "path": dir })).await.unwrap();
        assert_eq!(h.fresh_connects("box"), 1);

        // The chip went connecting → connected once, naming the anchor.
        let states = h.events("remote://state");
        assert_eq!(states.first().map(|s| s["state"].clone()), Some(json!("connecting")), "{states:?}");
        assert_eq!(states.iter().filter(|s| s["state"] == "connected").count(), 1, "{states:?}");
        assert!(states.iter().all(|s| s["conn"] == json!({ "host": "box" })), "{states:?}");
        assert!(
            states.iter().any(|s| s["status"] == "starting_proxy"),
            "the connect stages ride on remote://state: {states:?}"
        );
        assert!(h.events("remote://incident").is_empty());
        assert_eq!(h.sessions.state(&conn("box"))["state"], "connected");
        assert_eq!(h.sessions.state(&conn("box"))["conn"], json!({ "host": "box" }));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn each_anchor_gets_its_own_session() {
        let home = Home::new();
        let h = Harness::new(&home);
        let path = home.path().to_string_lossy().into_owned();
        let other_user = SshConn { host: "box".into(), user: Some("me".into()), port: None };
        for c in [conn("box"), conn("other"), other_user.clone(), conn("box")] {
            h.sessions.call(&c, "fs_list", json!({ "path": path })).await.unwrap();
        }
        let a = h.sessions.client(&conn("box")).await.unwrap();
        let b = h.sessions.client(&other_user).await.unwrap();
        assert!(!Arc::ptr_eq(&a, &b), "a different user is a different workspace");
        assert_eq!(h.fresh_connects("box"), 2, "box twice (two users), each once");
        assert_eq!(h.fresh_connects("other"), 1);
    }

    /// A first connect that fails fails every command waiting on it with the
    /// same error, as ONE incident, and is not retried by later commands
    /// (each would be another failed connect and another message) until the
    /// user presses Retry.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_failed_first_connect_is_one_incident_until_retry() {
        let home = Home::new();
        let h = Harness::with_bin(&home, home.path().join("no-such-hut-server"));
        let path = home.path().to_string_lossy().into_owned();

        let calls: Vec<_> = (0..5)
            .map(|_| {
                let sessions = h.sessions.clone();
                let path = path.clone();
                tokio::spawn(async move { sessions.call(&conn("dead"), "fs_list", json!({ "path": path })).await })
            })
            .collect();
        let mut errors = Vec::new();
        for call in calls {
            errors.push(call.await.unwrap().expect_err("the server can't start"));
        }
        assert!(errors.iter().all(|e| !e.is_empty() && e == &errors[0]), "one failure, one message: {errors:?}");
        assert_eq!(h.fresh_connects("dead"), 1);

        let incidents = h.events("remote://incident");
        assert_eq!(incidents.len(), 1, "{incidents:?}");
        assert_eq!(incidents[0]["conn"], json!({ "host": "dead" }));
        assert_eq!(incidents[0]["error"]["stage"], "spawn", "{incidents:?}");
        let state = h.sessions.state(&conn("dead"));
        assert_eq!(state["state"], "disconnected", "{state}");
        assert_eq!(state["error"], incidents[0]["error"], "{state}");
        let last = h.events("remote://state").last().cloned().unwrap();
        assert_eq!(last["state"], "disconnected");
        assert_eq!(last["error"]["stage"], "spawn");

        h.sessions.call(&conn("dead"), "fs_list", json!({ "path": path })).await.expect_err("still down");
        assert_eq!(h.fresh_connects("dead"), 1, "a later command doesn't start another failing connect");

        h.sessions.remedy(&conn("dead"), "Retry").await.expect("Retry is a remedy");
        assert!(eventually(|| h.fresh_connects("dead") == 2).await, "Retry makes a new attempt");
        assert!(eventually(|| h.sessions.state(&conn("dead"))["state"] == "disconnected").await);
        assert_eq!(h.events("remote://incident").len(), 1, "the same incident, not a second message");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unknown_remedy_is_an_error() {
        let home = Home::new();
        let h = Harness::new(&home);
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call(&conn("box"), "fs_list", json!({ "path": path })).await.unwrap();
        assert!(h.sessions.remedy(&conn("box"), "MakeItWork").await.is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn show_server_log_answers_the_daemons_log() {
        let home = Home::new();
        let h = Harness::new(&home);
        let path = home.path().to_string_lossy().into_owned();
        h.sessions.call(&conn("box"), "fs_list", json!({ "path": path })).await.unwrap();
        let mut log = Value::Null;
        let mut seen = false;
        for _ in 0..100 {
            log = h.sessions.remedy(&conn("box"), "ShowServerLog").await.expect("ShowServerLog");
            seen = log.as_str().is_some_and(|l| l.contains("client hello"));
            if seen {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(seen, "the log the daemon streamed: {log}");
    }

    // ---- the app's result shapes ----------------------------------------------

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn read_text_answers_the_hash_only_when_asked() {
        let home = Home::new();
        let h = Harness::new(&home);
        let file = home.path().join("doc.txt");
        std::fs::write(&file, "héllo\n").unwrap();
        let path = file.to_string_lossy().into_owned();

        let plain = h.sessions.call(&conn("box"), "fs_read_text", json!({ "path": path })).await.unwrap();
        assert_eq!(plain, json!("héllo\n"));
        let hashed =
            h.sessions.call(&conn("box"), "fs_read_text", json!({ "path": path, "withHash": true })).await.unwrap();
        assert_eq!(hashed, json!({ "text": "héllo\n", "hash": sha256_hex("héllo\n".as_bytes()) }));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stale_base_hash_is_a_conflict_with_the_remote_hash() {
        let home = Home::new();
        let h = Harness::new(&home);
        let file = home.path().join("doc.txt");
        std::fs::write(&file, "loaded\n").unwrap();
        let path = file.to_string_lossy().into_owned();
        let loaded = sha256_hex(b"loaded\n");
        std::fs::write(&file, "theirs\n").unwrap();

        let e = h
            .sessions
            .call(&conn("box"), "fs_write_text", json!({ "path": path, "contents": "mine\n", "baseHash": loaded }))
            .await
            .expect_err("a stale base hash must not overwrite");
        let body = e.strip_prefix("conflict:").unwrap_or_else(|| panic!("a conflict: error, got {e:?}"));
        let body: Value = serde_json::from_str(body.trim()).unwrap_or_else(|_| panic!("JSON after conflict:, got {e:?}"));
        assert_eq!(body["remoteHash"], sha256_hex(b"theirs\n"), "{e}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "theirs\n");

        // The current hash saves, with the app's null reply.
        let fresh = sha256_hex(b"theirs\n");
        let saved = h
            .sessions
            .call(&conn("box"), "fs_write_text", json!({ "path": path, "contents": "mine\n", "baseHash": fresh }))
            .await
            .unwrap();
        assert_eq!(saved, Value::Null);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "mine\n");
    }

    /// A Finder drop names a path on this machine: the client reads it and
    /// streams its contents; the destination is on the server.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn copy_in_sends_the_local_file_or_folder() {
        let server_home = Home::new();
        let local = Home::new();
        let h = Harness::new(&server_home);
        let dest = server_home.path().join("dest");
        std::fs::create_dir_all(&dest).unwrap();
        let dest_s = dest.to_string_lossy().into_owned();

        std::fs::write(local.path().join("drop.txt"), "dropped\n").unwrap();
        std::fs::create_dir_all(local.path().join("folder/inner")).unwrap();
        std::fs::write(local.path().join("folder/inner/b.bin"), [0u8, 1, 2, 255]).unwrap();
        std::fs::write(local.path().join("folder/a.txt"), "alpha\n").unwrap();

        let file = local.path().join("drop.txt").to_string_lossy().into_owned();
        let got = h
            .sessions
            .call(&conn("box"), "fs_copy_in", json!({ "src": file, "destDir": dest_s, "overwrite": false, "keepBoth": false }))
            .await
            .unwrap();
        assert_eq!(got, json!({ "path": format!("{dest_s}/drop.txt") }));
        assert_eq!(std::fs::read_to_string(dest.join("drop.txt")).unwrap(), "dropped\n");

        let folder = local.path().join("folder").to_string_lossy().into_owned();
        let got = h
            .sessions
            .call(&conn("box"), "fs_copy_in", json!({ "src": folder, "destDir": dest_s, "overwrite": false, "keepBoth": false }))
            .await
            .unwrap();
        assert_eq!(got, json!({ "path": format!("{dest_s}/folder") }));
        assert_eq!(std::fs::read_to_string(dest.join("folder/a.txt")).unwrap(), "alpha\n");
        assert_eq!(std::fs::read(dest.join("folder/inner/b.bin")).unwrap(), [0, 1, 2, 255]);

        // The same drop again: `exists:`, as for a rename.
        let e = h
            .sessions
            .call(&conn("box"), "fs_copy_in", json!({ "src": file, "destDir": dest_s, "overwrite": false, "keepBoth": false }))
            .await
            .unwrap_err();
        assert_eq!(e, r#"exists: "drop.txt" already exists"#);

        // A source missing on this machine fails here, before the server.
        let gone = local.path().join("gone.txt").to_string_lossy().into_owned();
        let e = h
            .sessions
            .call(&conn("box"), "fs_copy_in", json!({ "src": gone, "destDir": dest_s, "overwrite": false, "keepBoth": false }))
            .await
            .unwrap_err();
        assert!(!e.is_empty());
        assert!(!dest.join("gone.txt").exists());
    }
}
