//! Remote conformance suite (docs/plans/remote-server.md, T0.1).
//!
//! One set of cases pins what a remote workspace's file, search and git
//! commands return, and every transport must return the same thing. Each
//! case runs once per [`Mode`]:
//!
//! - `legacy_ssh`: today's path. The app calls russh helpers directly
//!   (SFTP plus `exec`, in `ssh.rs`). This is the only wired mode for now.
//!   Its cases record current behavior, so they pass by design.
//! - `server_mem`, `server_ssh`, `server_peer`: the hut-server transports.
//!   They are listed but `#[ignore]`d until their phase lands (T4.1 wires
//!   Mem/Ssh, Phase 7 wires Peer). Wiring one means filling in its
//!   [`Mode::connect`] arm and removing its `ignore`. The cases stay as they
//!   are: the expectations here are the spec for every mode.
//!
//! ## The seam
//!
//! The command functions (`fs_list`, `content_search`, `git_status`, …) take
//! `tauri::State` and live in the binary crate, so an integration test can't
//! call them. Adding a `lib` target would change the app build. What this
//! suite drives instead is the real `term-hut` binary running `th web`
//! headless: it boots the app with an isolated `$HOME` and a Unix socket, then
//! sends the same `{type:"invoke", cmd, args}` WebSocket frames a browser or a
//! paired peer sends. Those frames land in `web::dispatch`, which calls the
//! same command bodies the webview IPC does, with the `conn` argument
//! routing them to `SshManager`. Nothing in the app changes for the test, and
//! the path under test is the one users run. The isolated `$HOME` contains
//! an `~/.ssh/config` host entry for the fixture, the fixture's pinned
//! `known_hosts`, and no ssh-agent, so no personal keys or hosts leak in.
//!
//! ## Running it
//!
//! Gated behind `HUT_SSH_IT=1`. Without it, every case returns immediately
//! and says why. With it, the suite starts (or reuses) the Debian sshd
//! fixture through `scripts/sshd-fixture.sh`, as container
//! `hut-conformance-<distro>`. Set `HUT_SSH_IT_DISTRO=alpine` to use the
//! Alpine image instead. Setup and verification go through the system `ssh`
//! client with the fixture's key. That oracle is independent of the code
//! under test.
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test remote_conformance
//! ```
//!
//! Read-only cases use the seeded `~/repo` (docker/sshd-test/seed-repo.sh).
//! Cases that write get a fresh `~/work/<mode>/<case>` directory each.
//! Legacy commands run one at a time (see `LEGACY_CALLS`). On Linux, `th web`
//! still initializes GTK, so CI has to provide a display (Xvfb), as
//! docker/entrypoint.sh does.
//!
//! T0.1 in the plan also lists LSP hover/diagnostics, `new_agent_launch`
//! reports, and a peer (`dispatch/1`) run of these cases. None of those are
//! covered here yet.
//!
//! ## Known legacy defects
//!
//! Characterizing the legacy path turned up behavior that is plainly wrong.
//! Those cases pin the legacy result, so the suite stays green today, and
//! require the correct result from every other mode. hut-server must not
//! inherit these defects. Each one is guarded by [`Ctx::legacy_defect`]:
//!
//! - **SFTP writes don't truncate.** `fs_write_text` over a longer file
//!   leaves the old tail in place, and writing `""` changes nothing
//!   (`write_text_shorter`, `write_text_empty`). The cause:
//!   `russh_sftp::SftpSession::write` opens with `WRITE` only, never `TRUNCATE`.
//! - **SFTP writes report success before they land, and can lose their
//!   tail.** `fs_write_text` returns once the last chunk is *queued*: the
//!   pipelined write acks are never awaited, and the file handle, SFTP
//!   session and channel are all dropped straight away. Chunks still in
//!   flight arrive late, or never. A 1.7 MB save was seen to stop for good at
//!   1,044,480 bytes, a clean prefix, while the call reported success. An
//!   error on those chunks (ENOSPC, for one) is lost too. For legacy,
//!   `write_text_large` accepts any non-empty prefix, and the other
//!   `write_text_*` cases allow the content a moment to arrive. Every other
//!   mode must have the exact bytes in place when the call returns.
//! - **Remote gitignore flags are always false.** The probe runs
//!   `git check-ignore -z` without `--stdin`, which git rejects ("-z only
//!   makes sense with --stdin"). So nothing is flagged, and
//!   `includeIgnored: false` hides nothing (`fs_list_root`,
//!   `fs_list_hide_ignored`).
//! - **Remote content search ignores .gitignore** when the host has no `rg`,
//!   so ignored files return hits that the local arm drops
//!   (`content_search_*`).
//! - **Remote content search finds nothing on busybox hosts** (Alpine) that
//!   have no `rg`. The grep fallback passes `--exclude-dir`, busybox grep
//!   rejects the flag, and the error and exit status are discarded, so every
//!   search returns an empty result that looks like success
//!   (`content_search_*` with `HUT_SSH_IT_DISTRO=alpine`).

use std::collections::HashMap;
use std::io::Write;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio_tungstenite::tungstenite::{self, Message, WebSocket};

// --- modes --------------------------------------------------------------------

/// The transports a remote workspace can be reached over. Every case runs
/// in every mode, and every mode must produce the same results.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    /// The current app: russh SFTP plus `exec`, driven from the laptop.
    LegacySsh,
    /// hut-server in-process over `MemTransport` (Phase 4, T4.1).
    ServerMem,
    /// hut-server over a real SSH exec channel (Phase 4, T4.1).
    ServerSsh,
    /// hut-server on a paired device over mTLS (Phase 7, WS-E).
    ServerPeer,
}

impl Mode {
    /// Short name used in scratch paths, so modes never share a directory.
    fn slug(self) -> &'static str {
        match self {
            Mode::LegacySsh => "legacy-ssh",
            Mode::ServerMem => "server-mem",
            Mode::ServerSsh => "server-ssh",
            Mode::ServerPeer => "server-peer",
        }
    }

    /// A client for this mode: something that takes an app command name and
    /// its JSON args and returns the command's JSON result.
    fn connect(self, fx: &Fixture) -> Box<dyn Remote> {
        match self {
            Mode::LegacySsh => Box::new(LegacySsh::connect(fx)),
            Mode::ServerMem | Mode::ServerSsh | Mode::ServerPeer => {
                panic!("{self:?} is not wired yet; see the module docs")
            }
        }
    }
}

/// A connected client for one mode. `call` has the app's invoke contract:
/// `Ok(result)` or `Err(message)`, with the same JSON shapes the frontend
/// sees.
trait Remote {
    fn call(&mut self, cmd: &str, args: Value) -> Result<Value, String>;
    /// The `conn` value that routes a command to the fixture host.
    fn conn(&self) -> Value;
}

// --- the gate ------------------------------------------------------------------

/// Whether the suite should run. Otherwise it explains the skip, once per
/// process, so a green `cargo test` doesn't look like coverage it isn't.
fn enabled() -> bool {
    static NOTED: OnceLock<()> = OnceLock::new();
    if std::env::var("HUT_SSH_IT").as_deref() == Ok("1") {
        return true;
    }
    // Straight to the stderr handle, not eprintln!: libtest captures the
    // macro's output from passing tests, which would hide the skip.
    NOTED.get_or_init(|| {
        let _ = writeln!(
            std::io::stderr(),
            "remote_conformance: skipped. These cases need the docker sshd \
             fixture; run with HUT_SSH_IT=1 (see docker/sshd-test/README.md)."
        );
    });
    false
}

// --- fixture -------------------------------------------------------------------

/// The running sshd container, as described by `sshd-fixture.sh up`.
struct Fixture {
    env: HashMap<String, String>,
}

impl Fixture {
    /// Start the fixture container, or reuse it, once per test process.
    fn get() -> &'static Fixture {
        static FX: OnceLock<Fixture> = OnceLock::new();
        FX.get_or_init(|| {
            let distro = std::env::var("HUT_SSH_IT_DISTRO").unwrap_or_else(|_| "debian".into());
            let script = repo_root().join("scripts/sshd-fixture.sh");
            let out = Command::new(&script)
                .args(["up", "--distro", &distro, "--name", &format!("hut-conformance-{distro}")])
                .output()
                .unwrap_or_else(|e| panic!("cannot run {}: {e}", script.display()));
            assert!(
                out.status.success(),
                "sshd-fixture.sh up failed:\n{}",
                String::from_utf8_lossy(&out.stderr)
            );
            let env = String::from_utf8_lossy(&out.stdout)
                .lines()
                .filter_map(|l| l.split_once('='))
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            Fixture { env }
        })
    }

    fn var(&self, key: &str) -> &str {
        self.env.get(key).unwrap_or_else(|| panic!("fixture env has no {key}"))
    }

    /// The fixture image flavour: "debian" or "alpine".
    fn distro(&self) -> &str {
        self.var("HUT_SSH_IT_DISTRO")
    }

    /// The remote user's home directory.
    fn home(&self) -> &str {
        self.var("HUT_SSH_IT_HOME")
    }

    /// The seeded repo.
    fn repo(&self) -> String {
        format!("{}/repo", self.home())
    }

    /// Run `script` on the fixture over the system ssh client (the oracle),
    /// returning stdout. Panics on a non-zero exit: oracle setup failures are
    /// harness bugs, not findings.
    fn sh(&self, script: &str) -> String {
        let out = self.sh_raw(script, None);
        assert!(
            out.status.success(),
            "oracle command failed ({}): {script}\n{}",
            out.status,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// `sh` with optional stdin, returning the raw output.
    fn sh_raw(&self, script: &str, stdin: Option<&[u8]>) -> std::process::Output {
        let mut child = Command::new("ssh")
            .args([
                "-i",
                self.var("HUT_SSH_IT_KEY"),
                "-p",
                self.var("HUT_SSH_IT_PORT"),
                "-o",
                "IdentitiesOnly=yes",
                "-o",
                "BatchMode=yes",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                &format!("UserKnownHostsFile={}", self.var("HUT_SSH_IT_KNOWN_HOSTS")),
                &format!("{}@{}", self.var("HUT_SSH_IT_USER"), self.var("HUT_SSH_IT_HOST")),
                script,
            ])
            .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn ssh");
        if let Some(bytes) = stdin {
            child.stdin.take().unwrap().write_all(bytes).expect("write oracle stdin");
        }
        child.wait_with_output().expect("wait ssh")
    }

    /// SHA-256 of a remote file, per the oracle.
    fn sha256(&self, path: &str) -> String {
        let out = self.sh(&format!("sha256sum {}", q(path)));
        out.split_whitespace().next().unwrap_or_default().to_string()
    }

    fn exists(&self, path: &str) -> bool {
        self.sh(&format!("if [ -e {p} ] || [ -L {p} ]; then echo y; else echo n; fi", p = q(path)))
            .trim()
            == "y"
    }

    fn cat(&self, path: &str) -> String {
        self.sh(&format!("cat {}", q(path)))
    }

    /// A remote file's raw bytes, for content that may not be valid UTF-8.
    fn bytes(&self, path: &str) -> Vec<u8> {
        let out = self.sh_raw(&format!("cat {}", q(path)), None);
        assert!(out.status.success(), "oracle cat {path} failed");
        out.stdout
    }
}

/// POSIX single-quote for oracle scripts.
fn q(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// Assert that the remote file at `path` holds exactly `want`, per the
/// oracle. For legacy only, allow a few seconds for a write the app already
/// reported as done to actually land (see "SFTP writes report success
/// before they land").
fn assert_remote_bytes(c: &Ctx, path: &str, want: &[u8]) {
    let want_sha = sha256_hex(want);
    if c.legacy_defect("sftp writes report success before they land") {
        let deadline = Instant::now() + Duration::from_secs(10);
        while c.fx.sha256(path) != want_sha && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let got = c.fx.sha256(path);
    assert_eq!(got, want_sha, "{path} does not hold the expected {} bytes", want.len());
}

// --- legacy mode: `th web` over a Unix socket -----------------------------------

/// One headless `term-hut web` for the whole test process, with an isolated
/// `$HOME` that knows exactly one ssh host: the fixture.
struct WebApp {
    sock: PathBuf,
    log: PathBuf,
    // Held so the wrapper shell's stdin stays open. When the test process
    // exits the pipe closes, and the wrapper kills the app and removes the
    // temp home, so no stray daemon outlives `cargo test`.
    _stdin: Mutex<ChildStdin>,
    _child: Mutex<Child>,
}

/// The ~/.ssh/config alias the isolated app knows the fixture by.
const HOST_ALIAS: &str = "hut-conformance";

impl WebApp {
    fn get(fx: &Fixture) -> &'static WebApp {
        static APP: OnceLock<WebApp> = OnceLock::new();
        APP.get_or_init(|| WebApp::start(fx))
    }

    fn start(fx: &Fixture) -> WebApp {
        // /tmp rather than $TMPDIR: the socket path must stay under the
        // 104-byte sun_path limit, and macOS's $TMPDIR alone eats half of it.
        let home = PathBuf::from(format!("/tmp/hut-conformance-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let ssh = home.join(".ssh");
        std::fs::create_dir_all(&ssh).unwrap();
        std::fs::write(
            ssh.join("config"),
            format!(
                "Host {HOST_ALIAS}\n  HostName {}\n  Port {}\n  User {}\n  IdentityFile {}\n",
                fx.var("HUT_SSH_IT_HOST"),
                fx.var("HUT_SSH_IT_PORT"),
                fx.var("HUT_SSH_IT_USER"),
                fx.var("HUT_SSH_IT_KEY"),
            ),
        )
        .unwrap();
        std::fs::copy(fx.var("HUT_SSH_IT_KNOWN_HOSTS"), ssh.join("known_hosts")).unwrap();

        let sock = home.join("web.sock");
        let log = home.join("web.log");
        let mut child = Command::new("/bin/sh")
            .args([
                "-c",
                r#""$0" web --socket-path "$1" --no-token >"$2" 2>&1 &
                   pid=$!
                   read _ || true
                   kill "$pid" 2>/dev/null
                   rm -rf "$3""#,
                env!("CARGO_BIN_EXE_term-hut"),
            ])
            .arg(&sock)
            .arg(&log)
            .arg(&home)
            .env("HOME", &home)
            .env_remove("SSH_AUTH_SOCK")
            .stdin(Stdio::piped())
            .spawn()
            .expect("spawn term-hut web");
        let stdin = child.stdin.take().unwrap();

        let deadline = Instant::now() + Duration::from_secs(60);
        while UnixStream::connect(&sock).is_err() {
            if Instant::now() > deadline {
                panic!(
                    "term-hut web never listened on {}:\n{}",
                    sock.display(),
                    std::fs::read_to_string(&log).unwrap_or_default()
                );
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        WebApp { sock, log, _stdin: Mutex::new(stdin), _child: Mutex::new(child) }
    }
}

/// Legacy commands run one at a time across the whole suite. Each one opens a
/// fresh channel on the app's single pooled SSH connection, and sshd refuses
/// channels past `MaxSessions` (default 10) with "Failed to open channel
/// (ConnectFailed)". The parallel cases would hit that limit. It is a real
/// legacy limit, but not what these cases pin.
static LEGACY_CALLS: Mutex<()> = Mutex::new(());

/// A WebSocket client to the app's `web::dispatch`, one per case.
struct LegacySsh {
    ws: WebSocket<UnixStream>,
    next_id: u64,
    log: PathBuf,
}

impl LegacySsh {
    fn connect(fx: &Fixture) -> LegacySsh {
        let app = WebApp::get(fx);
        let stream = UnixStream::connect(&app.sock).expect("connect web socket");
        // Generous but finite: a wedged command fails the case instead of
        // hanging the run. The large-file cases move ~13 MB over SFTP.
        stream.set_read_timeout(Some(Duration::from_secs(120))).unwrap();
        let (mut ws, _) =
            tungstenite::client::client("ws://localhost/ws", stream).expect("websocket handshake");
        let hello = json!({ "type": "hello", "client": format!("conformance-{}", std::process::id()) });
        ws.send(Message::text(hello.to_string())).unwrap();
        LegacySsh { ws, next_id: 1, log: app.log.clone() }
    }
}

impl Remote for LegacySsh {
    fn call(&mut self, cmd: &str, args: Value) -> Result<Value, String> {
        // A panicking case poisons the lock but leaves nothing inconsistent.
        let _one_at_a_time = LEGACY_CALLS.lock().unwrap_or_else(|p| p.into_inner());
        let id = self.next_id;
        self.next_id += 1;
        let frame = json!({ "id": id, "type": "invoke", "cmd": cmd, "args": args });
        self.ws.send(Message::text(frame.to_string())).expect("send invoke");
        loop {
            let msg = self.ws.read().unwrap_or_else(|e| {
                panic!(
                    "{cmd}: no reply ({e}); app log:\n{}",
                    std::fs::read_to_string(&self.log).unwrap_or_default()
                )
            });
            let Message::Text(text) = msg else { continue };
            let v: Value = serde_json::from_str(&text).expect("reply is JSON");
            // Broadcast events (ssh://state, …) share the socket; skip them.
            if v.get("id") != Some(&json!(id)) {
                continue;
            }
            if let Some(err) = v.get("err") {
                return Err(err.as_str().map(String::from).unwrap_or_else(|| err.to_string()));
            }
            return Ok(v.get("ok").cloned().unwrap_or(Value::Null));
        }
    }

    fn conn(&self) -> Value {
        json!({ "host": HOST_ALIAS })
    }
}

// --- per-case context ----------------------------------------------------------

/// What a case gets: a client for the mode under test, the oracle, and paths.
struct Ctx {
    mode: Mode,
    fx: &'static Fixture,
    remote: Box<dyn Remote>,
}

impl Ctx {
    /// Invoke `cmd` with `args` plus this mode's `conn`.
    fn call(&mut self, cmd: &str, mut args: Value) -> Result<Value, String> {
        args["conn"] = self.remote.conn();
        self.remote.call(cmd, args)
    }

    fn ok(&mut self, cmd: &str, args: Value) -> Value {
        let shown = args.to_string();
        self.call(cmd, args).unwrap_or_else(|e| panic!("{cmd} {shown} failed: {e}"))
    }

    fn err(&mut self, cmd: &str, args: Value) -> String {
        let shown = args.to_string();
        match self.call(cmd, args) {
            Ok(v) => panic!("{cmd} {shown} succeeded ({v}) but should have failed"),
            Err(e) => e,
        }
    }

    fn repo(&self) -> String {
        self.fx.repo()
    }

    /// True when the mode under test is the legacy path, which has the named
    /// defect (listed in the module docs). The case then pins the legacy
    /// result, and every other mode must get the correct one.
    fn legacy_defect(&self, _defect: &str) -> bool {
        self.mode == Mode::LegacySsh
    }

    /// A fresh, empty scratch directory for `case` in this mode.
    fn scratch(&self, case: &str) -> String {
        let dir = format!("{}/work/{}/{case}", self.fx.home(), self.mode.slug());
        self.fx.sh(&format!("rm -rf {d} && mkdir -p {d}", d = q(&dir)));
        dir
    }

    fn fs_list(&mut self, path: &str, extra: Value) -> Value {
        let mut args = json!({ "path": path });
        if let Value::Object(m) = extra {
            for (k, v) in m {
                args[k] = v;
            }
        }
        self.ok("fs_list", args)
    }

    fn search(&mut self, query: &str, is_regex: bool, case_sensitive: bool, whole_word: bool) -> Value {
        let root = self.repo();
        self.ok(
            "content_search",
            json!({
                "root": root, "query": query, "isRegex": is_regex,
                "caseSensitive": case_sensitive, "wholeWord": whole_word,
            }),
        )
    }
}

/// Run one case in one mode.
fn run(mode: Mode, case: fn(&mut Ctx)) {
    if !enabled() {
        return;
    }
    let fx = Fixture::get();
    let remote = mode.connect(fx);
    let mut ctx = Ctx { mode, fx, remote };
    case(&mut ctx);
}

/// Declare the cases once and get one `#[test]` per case per mode, e.g.
/// `legacy_ssh::fs_list_root` and `server_ssh::fs_list_root`.
macro_rules! conformance {
    ($($case:ident),* $(,)?) => {
        mod legacy_ssh {
            $( #[test] fn $case() { super::run(super::Mode::LegacySsh, super::cases::$case) } )*
        }
        mod server_mem {
            $(
                #[test]
                #[ignore = "server/Mem mode is wired in Phase 4 (T4.1)"]
                fn $case() { super::run(super::Mode::ServerMem, super::cases::$case) }
            )*
        }
        mod server_ssh {
            $(
                #[test]
                #[ignore = "server/Ssh mode is wired in Phase 4 (T4.1)"]
                fn $case() { super::run(super::Mode::ServerSsh, super::cases::$case) }
            )*
        }
        mod server_peer {
            $(
                #[test]
                #[ignore = "server/Peer mode is wired in Phase 7 (WS-E)"]
                fn $case() { super::run(super::Mode::ServerPeer, super::cases::$case) }
            )*
        }
    };
}

conformance! {
    fs_list_root,
    fs_list_hide_ignored,
    fs_list_symlinks,
    fs_list_sort_type,
    fs_list_sort_mtime,
    fs_list_cap,
    fs_list_token_echo,
    fs_list_missing_dir,
    fs_list_not_a_dir,
    realpath_home,
    read_text_utf8,
    read_text_empty,
    read_text_non_utf8_rejected,
    read_text_directory_rejected,
    read_text_missing,
    read_text_too_large,
    read_bytes_binary,
    read_bytes_large,
    write_text_roundtrip_utf8,
    write_text_large,
    write_text_empty,
    write_text_shorter,
    write_text_missing_refused,
    write_text_directory_refused,
    create_file_and_dir,
    create_existing_refused,
    rename_simple,
    rename_conflict_refused,
    rename_overwrite_file,
    rename_overwrite_dir,
    rename_keep_both,
    rename_missing_source,
    trash_file_and_dir,
    trash_missing_path,
    trash_refuses_shallow_paths,
    content_search_literal_case_insensitive,
    content_search_case_sensitive,
    content_search_whole_word,
    content_search_regex,
    content_search_utf16_ranges,
    content_search_ignored_and_excluded,
    content_search_empty_query,
    content_search_bad_regex,
    git_status_repo,
    git_status_not_a_repo,
    git_changed_files_repo,
}

// --- helpers for assertions ------------------------------------------------------

/// A listing's entries without `mtime`, which the fixture can't hold still.
/// `mtime` is checked separately as present or null.
fn rows(listing: &Value) -> Vec<Value> {
    listing["entries"]
        .as_array()
        .expect("entries array")
        .iter()
        .map(|e| {
            let mut e = e.clone();
            e.as_object_mut().unwrap().remove("mtime");
            e
        })
        .collect()
}

fn names(listing: &Value) -> Vec<String> {
    listing["entries"]
        .as_array()
        .expect("entries array")
        .iter()
        .map(|e| e["name"].as_str().unwrap().to_string())
        .collect()
}

fn entry<'a>(listing: &'a Value, name: &str) -> &'a Value {
    listing["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["name"] == name)
        .unwrap_or_else(|| panic!("no entry {name} in {listing}"))
}

/// Search hits as (path, line, text, ranges), sorted. The remote arm runs
/// `grep -r` or `rg`, which walk in directory order. That order is not part
/// of the contract (filesystems differ), so results are compared as a set.
fn hits(result: &Value) -> Vec<(String, u64, String, Value)> {
    let mut v: Vec<_> = result["matches"]
        .as_array()
        .expect("matches array")
        .iter()
        .map(|m| {
            (
                m["path"].as_str().unwrap().to_string(),
                m["lineNumber"].as_u64().unwrap(),
                m["lineText"].as_str().unwrap().to_string(),
                m["ranges"].clone(),
            )
        })
        .collect();
    v.sort_by(|a, b| (&a.0, a.1).cmp(&(&b.0, b.1)));
    v
}

fn hit(path: &str, line: u64, text: &str, ranges: Value) -> (String, u64, String, Value) {
    (path.to_string(), line, text.to_string(), ranges)
}

/// The seeded repo's gitignored files that contain search hits.
const IGNORED_HITS: [&str; 2] = ["build/out.txt", "debug.log"];

/// The legacy search's expected hits, `want`, adjusted for `c`'s mode and
/// host. Legacy returns hits in ignored files, and on busybox hosts returns
/// nothing at all (both known defects). Every other mode must drop ignored
/// files, as the local arm does, on every host.
fn search_want<T>(c: &Ctx, want: Vec<T>, path: impl Fn(&T) -> &str) -> Vec<T> {
    if c.fx.distro() == "alpine" && c.legacy_defect("remote content search finds nothing on busybox") {
        return Vec::new();
    }
    if c.legacy_defect("remote content search ignores .gitignore") {
        return want;
    }
    want.into_iter().filter(|h| !IGNORED_HITS.contains(&path(h))).collect()
}

// --- the cases ------------------------------------------------------------------

mod cases {
    use super::*;

    // fs_list ----------------------------------------------------------------

    /// The repo root: directories first, each group ordered case-insensitively.
    /// Hidden entries are included, `.git` and `node_modules` are dropped by
    /// name, and gitignored entries are flagged, not dropped.
    pub fn fs_list_root(c: &mut Ctx) {
        let repo = c.repo();
        let l = c.fs_list(&repo, json!({}));
        let flagged = !c.legacy_defect("remote gitignore flags are always false");
        assert_eq!(l["capped"], false);
        assert_eq!(l["total"], 21);
        assert_eq!(l["token"], Value::Null);
        let f = |name: &str, size: u64| {
            json!({ "name": name, "isDir": false, "ignored": false, "size": size, "symlink": false })
        };
        let d = |name: &str, ignored: bool, symlink: bool| {
            json!({ "name": name, "isDir": true, "ignored": ignored, "size": null, "symlink": symlink })
        };
        assert_eq!(
            rows(&l),
            vec![
                d(".config", false, false),
                d("build", flagged, false),
                d("link-to-src", false, true),
                d("src", false, false),
                f(".gitignore", 13),
                f(".hidden", 12),
                f("alpha.txt", 6),
                f("Beta.txt", 5),
                json!({ "name": "broken-link", "isDir": false, "ignored": false, "size": null, "symlink": true }),
                f("café.txt", 7),
                f("data.bin", 12),
                json!({ "name": "debug.log", "isDir": false, "ignored": flagged, "size": 14, "symlink": false }),
                f("empty.txt", 0),
                f("latin1.txt", 5),
                json!({ "name": "link-to-readme", "isDir": false, "ignored": false, "size": 26, "symlink": true }),
                f("new.txt", 10),
                f("notes with spaces.txt", 7),
                f("README.md", 26),
                f("staged.txt", 7),
                f("utf8.txt", 35),
                f("zeta.txt", 5),
            ]
        );
        for e in l["entries"].as_array().unwrap() {
            let dangling = e["name"] == "broken-link";
            assert_eq!(e["mtime"].is_u64(), !dangling, "mtime of {}", e["name"]);
        }
    }

    /// `includeIgnored: false` drops ignored entries before counting, and the
    /// entries left are all flagged not-ignored.
    pub fn fs_list_hide_ignored(c: &mut Ctx) {
        let repo = c.repo();
        let l = c.fs_list(&repo, json!({ "includeIgnored": false }));
        let n = names(&l);
        if c.legacy_defect("remote gitignore flags are always false") {
            assert_eq!(l["total"], 21);
            assert!(n.contains(&"build".to_string()) && n.contains(&"debug.log".to_string()), "{n:?}");
        } else {
            assert_eq!(l["total"], 19);
            assert!(!n.contains(&"build".to_string()) && !n.contains(&"debug.log".to_string()), "{n:?}");
        }
        assert!(l["entries"].as_array().unwrap().iter().all(|e| e["ignored"] == false));
    }

    /// Symlinks are stat-followed for isDir/size, but keep `symlink: true`.
    /// A dangling link is a non-directory with null size and mtime.
    pub fn fs_list_symlinks(c: &mut Ctx) {
        let repo = c.repo();
        let l = c.fs_list(&repo, json!({}));
        assert_eq!(entry(&l, "link-to-src")["isDir"], true);
        assert_eq!(entry(&l, "link-to-src")["symlink"], true);
        assert_eq!(entry(&l, "link-to-readme")["size"], 26);
        assert_eq!(entry(&l, "broken-link")["mtime"], Value::Null);
        // Listing through the directory link shows the target's children.
        let through = c.fs_list(&format!("{repo}/link-to-src"), json!({}));
        assert_eq!(names(&through), vec!["nested", "lib.rs", "main.rs"]);
    }

    /// `sort: "type"`: directories stay name-ordered, and files are ordered
    /// by extension, then name. Extensionless names and dotfiles (no stem)
    /// sort as the empty extension, so they come first.
    pub fn fs_list_sort_type(c: &mut Ctx) {
        let repo = c.repo();
        let l = c.fs_list(&repo, json!({ "sort": "type" }));
        assert_eq!(
            names(&l),
            vec![
                ".config", "build", "link-to-src", "src",
                ".gitignore", ".hidden", "broken-link", "link-to-readme",
                "data.bin", "debug.log", "README.md",
                "alpha.txt", "Beta.txt", "café.txt", "empty.txt", "latin1.txt",
                "new.txt", "notes with spaces.txt", "staged.txt", "utf8.txt", "zeta.txt",
            ]
        );
    }

    /// `sort: "mtime"`: directories first, then newest first, ties by name.
    pub fn fs_list_sort_mtime(c: &mut Ctx) {
        let dir = c.scratch("fs_list_sort_mtime");
        c.fx.sh(&format!(
            "cd {} && mkdir d-old d-new && touch old new mid tie-b tie-a && \
             touch -t 202001010000 old d-old && touch -t 202201010000 mid tie-a tie-b && \
             touch -t 202401010000 new d-new",
            q(&dir)
        ));
        let l = c.fs_list(&dir, json!({ "sort": "mtime" }));
        assert_eq!(names(&l), vec!["d-new", "d-old", "new", "mid", "tie-a", "tie-b", "old"]);
        assert_eq!(entry(&l, "old")["mtime"], 1577836800);
    }

    /// Past 500 entries the listing is cut and `capped` set, and `total` is
    /// the pre-cap count.
    pub fn fs_list_cap(c: &mut Ctx) {
        let dir = c.scratch("fs_list_cap");
        c.fx.sh(&format!("cd {} && i=0; while [ $i -lt 600 ]; do : > f$i; i=$((i+1)); done", q(&dir)));
        let l = c.fs_list(&dir, json!({}));
        assert_eq!(l["capped"], true);
        assert_eq!(l["total"], 600);
        assert_eq!(l["entries"].as_array().unwrap().len(), 500);
        // Name order is plain string order, not natural order.
        assert_eq!(names(&l)[..4], ["f0", "f1", "f10", "f100"]);
    }

    /// A request token is echoed back unchanged.
    pub fn fs_list_token_echo(c: &mut Ctx) {
        let repo = c.repo();
        let l = c.fs_list(&format!("{repo}/src"), json!({ "token": 7 }));
        assert_eq!(l["token"], 7);
        assert_eq!(names(&l), vec!["nested", "lib.rs", "main.rs"]);
    }

    pub fn fs_list_missing_dir(c: &mut Ctx) {
        let repo = c.repo();
        let e = c.err("fs_list", json!({ "path": format!("{repo}/nope") }));
        assert_eq!(e, "No such file: No such file");
    }

    /// Listing a regular file fails with the same text as a missing path.
    /// OpenSSH's sftp-server maps ENOTDIR to the same `SSH_FX_NO_SUCH_FILE`
    /// status as ENOENT.
    pub fn fs_list_not_a_dir(c: &mut Ctx) {
        let repo = c.repo();
        let e = c.err("fs_list", json!({ "path": format!("{repo}/README.md") }));
        assert_eq!(e, "No such file: No such file");
    }

    /// `~` resolves to the login user's absolute home.
    pub fn realpath_home(c: &mut Ctx) {
        let home = c.fx.home().to_string();
        assert_eq!(c.ok("ssh_realpath", json!({ "path": "~" })), json!(home));
        assert_eq!(c.ok("ssh_realpath", json!({ "path": "~/repo/src/.." })), json!(format!("{home}/repo")));
    }

    // read ---------------------------------------------------------------------

    pub fn read_text_utf8(c: &mut Ctx) {
        let repo = c.repo();
        let t = c.ok("fs_read_text", json!({ "path": format!("{repo}/utf8.txt") }));
        assert_eq!(t, "héllo wörld\n日本語\n🎉 party\n");
    }

    pub fn read_text_empty(c: &mut Ctx) {
        let repo = c.repo();
        assert_eq!(c.ok("fs_read_text", json!({ "path": format!("{repo}/empty.txt") })), "");
    }

    /// Binary and invalid-UTF-8 files are refused, not decoded lossily.
    pub fn read_text_non_utf8_rejected(c: &mut Ctx) {
        let repo = c.repo();
        for f in ["data.bin", "latin1.txt"] {
            let e = c.err("fs_read_text", json!({ "path": format!("{repo}/{f}") }));
            assert_eq!(e, "not a UTF-8 text file", "{f}");
        }
    }

    pub fn read_text_directory_rejected(c: &mut Ctx) {
        let repo = c.repo();
        let e = c.err("fs_read_text", json!({ "path": format!("{repo}/src") }));
        assert_eq!(e, "path is a directory");
    }

    pub fn read_text_missing(c: &mut Ctx) {
        let repo = c.repo();
        let e = c.err("fs_read_text", json!({ "path": format!("{repo}/nope.txt") }));
        assert_eq!(e, "No such file: No such file");
    }

    /// The text read cap is 12 MiB, checked against the size before any bytes
    /// move.
    pub fn read_text_too_large(c: &mut Ctx) {
        let dir = c.scratch("read_text_too_large");
        let path = format!("{dir}/big.txt");
        c.fx.sh(&format!("head -c 13000000 /dev/zero | tr '\\0' a > {}", q(&path)));
        let e = c.err("fs_read_text", json!({ "path": path }));
        assert_eq!(e, "file too large (13000000 bytes)");
    }

    /// Raw bytes come back base64-framed as `{"$bin": …}` on the web bridge.
    pub fn read_bytes_binary(c: &mut Ctx) {
        let repo = c.repo();
        let v = c.ok("fs_read_bytes", json!({ "path": format!("{repo}/data.bin") }));
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(v["$bin"].as_str().expect("$bin frame"))
            .unwrap();
        assert_eq!(bytes, b"\x00\x01\x02\xff\xfeneedle\x00");
    }

    /// A >1 MB binary read is byte-exact.
    pub fn read_bytes_large(c: &mut Ctx) {
        let dir = c.scratch("read_bytes_large");
        let path = format!("{dir}/blob.bin");
        c.fx.sh(&format!("head -c 1500000 /dev/urandom > {}", q(&path)));
        let want = c.fx.sha256(&path);
        let v = c.ok("fs_read_bytes", json!({ "path": path }));
        let bytes = base64::engine::general_purpose::STANDARD.decode(v["$bin"].as_str().unwrap()).unwrap();
        assert_eq!(bytes.len(), 1_500_000);
        assert_eq!(sha256_hex(&bytes), want);
    }

    // write --------------------------------------------------------------------

    pub fn write_text_roundtrip_utf8(c: &mut Ctx) {
        let dir = c.scratch("write_text_roundtrip_utf8");
        let path = format!("{dir}/f.txt");
        c.fx.sh(&format!(": > {}", q(&path)));
        let text = "ünïcödé ✓\r\nline two\n\tτab 🎉\n";
        assert_eq!(c.ok("fs_write_text", json!({ "path": path, "contents": text })), Value::Null);
        assert_remote_bytes(c, &path, text.as_bytes());
        assert_eq!(c.ok("fs_read_text", json!({ "path": path })), text);
    }

    /// A >1 MB write (many pipelined SFTP chunks) must land byte-exact and
    /// read back identically. Legacy can report success and still keep only
    /// a prefix (see "can lose their tail"), so for legacy the case pins
    /// just that: a non-empty prefix of what was sent, never other bytes.
    pub fn write_text_large(c: &mut Ctx) {
        let dir = c.scratch("write_text_large");
        let path = format!("{dir}/big.txt");
        c.fx.sh(&format!(": > {}", q(&path)));
        let text: String = (0..40_000).map(|i| format!("line {i:05} — ✓ mixed ascii and ünicode\n")).collect();
        assert!(text.len() > 1_500_000);
        c.ok("fs_write_text", json!({ "path": path, "contents": text }));
        if c.legacy_defect("sftp writes can lose their tail") {
            // Let late chunks land, then take whatever stayed.
            let deadline = Instant::now() + Duration::from_secs(3);
            while c.fx.sha256(&path) != sha256_hex(text.as_bytes()) && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(100));
            }
            let got = c.fx.bytes(&path);
            assert!(!got.is_empty(), "nothing was written");
            assert!(text.as_bytes().starts_with(&got), "{} bytes landed but are not a prefix", got.len());
            return;
        }
        assert_remote_bytes(c, &path, text.as_bytes());
        assert_eq!(c.ok("fs_read_text", json!({ "path": path })), json!(text));
    }

    pub fn write_text_empty(c: &mut Ctx) {
        let dir = c.scratch("write_text_empty");
        let path = format!("{dir}/f.txt");
        c.fx.sh(&format!("printf 'old contents' > {}", q(&path)));
        c.ok("fs_write_text", json!({ "path": path, "contents": "" }));
        let want = if c.legacy_defect("sftp writes don't truncate") { "old contents" } else { "" };
        assert_remote_bytes(c, &path, want.as_bytes());
    }

    /// Writing shorter contents over a longer file must replace it entirely.
    /// Legacy overwrites only the first bytes in place and keeps the tail.
    pub fn write_text_shorter(c: &mut Ctx) {
        let dir = c.scratch("write_text_shorter");
        let path = format!("{dir}/f.txt");
        c.fx.sh(&format!("printf 'a much longer original body' > {}", q(&path)));
        c.ok("fs_write_text", json!({ "path": path, "contents": "short" }));
        let want = if c.legacy_defect("sftp writes don't truncate") {
            "shorth longer original body"
        } else {
            "short"
        };
        assert_remote_bytes(c, &path, want.as_bytes());
    }

    /// Autosave never creates files: a missing path is an error and stays
    /// missing.
    pub fn write_text_missing_refused(c: &mut Ctx) {
        let dir = c.scratch("write_text_missing_refused");
        let path = format!("{dir}/new.txt");
        let e = c.err("fs_write_text", json!({ "path": path, "contents": "x" }));
        assert_eq!(e, "No such file: No such file");
        assert!(!c.fx.exists(&path));
    }

    pub fn write_text_directory_refused(c: &mut Ctx) {
        let dir = c.scratch("write_text_directory_refused");
        let e = c.err("fs_write_text", json!({ "path": dir, "contents": "x" }));
        assert_eq!(e, "path is a directory");
    }

    // create -------------------------------------------------------------------

    pub fn create_file_and_dir(c: &mut Ctx) {
        let dir = c.scratch("create_file_and_dir");
        assert_eq!(c.ok("fs_create", json!({ "path": format!("{dir}/a.txt"), "isDir": false })), Value::Null);
        assert_eq!(c.ok("fs_create", json!({ "path": format!("{dir}/sub"), "isDir": true })), Value::Null);
        assert_eq!(c.fx.sh(&format!("cd {} && ls -p && wc -c < a.txt", q(&dir))), "a.txt\nsub/\n0\n");
    }

    /// Create never clobbers. An existing name gets the machine-readable
    /// `exists:` error, whether the kind matches or not.
    pub fn create_existing_refused(c: &mut Ctx) {
        let dir = c.scratch("create_existing_refused");
        c.fx.sh(&format!("cd {} && printf keep > a.txt && mkdir sub", q(&dir)));
        let e = c.err("fs_create", json!({ "path": format!("{dir}/a.txt"), "isDir": false }));
        assert_eq!(e, r#"exists: "a.txt" already exists"#);
        let e = c.err("fs_create", json!({ "path": format!("{dir}/sub"), "isDir": false }));
        assert_eq!(e, r#"exists: "sub" already exists"#);
        assert_eq!(c.fx.cat(&format!("{dir}/a.txt")), "keep");
        let e = c.err("fs_create", json!({ "path": format!("{dir}/.."), "isDir": true }));
        assert_eq!(e, "invalid name");
    }

    // rename -------------------------------------------------------------------

    fn rename(c: &mut Ctx, from: &str, to: &str, overwrite: bool, keep_both: bool) -> Result<Value, String> {
        c.call("fs_rename", json!({ "from": from, "to": to, "overwrite": overwrite, "keepBoth": keep_both }))
    }

    pub fn rename_simple(c: &mut Ctx) {
        let dir = c.scratch("rename_simple");
        c.fx.sh(&format!("cd {} && printf one > a.txt && mkdir d", q(&dir)));
        let r = rename(c, &format!("{dir}/a.txt"), &format!("{dir}/d/b.txt"), false, false).unwrap();
        assert_eq!(r, json!({ "path": format!("{dir}/d/b.txt") }));
        assert!(!c.fx.exists(&format!("{dir}/a.txt")));
        assert_eq!(c.fx.cat(&format!("{dir}/d/b.txt")), "one");
    }

    /// A taken destination is refused with `exists:`, and both files stay
    /// as they were.
    pub fn rename_conflict_refused(c: &mut Ctx) {
        let dir = c.scratch("rename_conflict_refused");
        c.fx.sh(&format!("cd {} && printf src > a.txt && printf dst > b.txt", q(&dir)));
        let e = rename(c, &format!("{dir}/a.txt"), &format!("{dir}/b.txt"), false, false).unwrap_err();
        assert_eq!(e, r#"exists: "b.txt" already exists"#);
        assert_eq!(c.fx.cat(&format!("{dir}/a.txt")), "src");
        assert_eq!(c.fx.cat(&format!("{dir}/b.txt")), "dst");
    }

    /// `overwrite` removes the destination permanently (the remote has no
    /// Trash) and moves the source into its place.
    pub fn rename_overwrite_file(c: &mut Ctx) {
        let dir = c.scratch("rename_overwrite_file");
        c.fx.sh(&format!("cd {} && printf src > a.txt && printf dst > b.txt", q(&dir)));
        let r = rename(c, &format!("{dir}/a.txt"), &format!("{dir}/b.txt"), true, false).unwrap();
        assert_eq!(r["path"], format!("{dir}/b.txt"));
        assert_eq!(c.fx.sh(&format!("cd {} && ls -A", q(&dir))), "b.txt\n");
        assert_eq!(c.fx.cat(&format!("{dir}/b.txt")), "src");
    }

    /// Overwriting a non-empty directory replaces it wholesale. Nothing is
    /// merged.
    pub fn rename_overwrite_dir(c: &mut Ctx) {
        let dir = c.scratch("rename_overwrite_dir");
        c.fx.sh(&format!(
            "cd {} && mkdir -p s d/inner && printf new > s/only-src && printf old > d/inner/only-dst",
            q(&dir)
        ));
        let r = rename(c, &format!("{dir}/s"), &format!("{dir}/d"), true, false).unwrap();
        assert_eq!(r["path"], format!("{dir}/d"));
        assert_eq!(c.fx.sh(&format!("cd {} && find . | sort", q(&dir))), ".\n./d\n./d/only-src\n");
    }

    /// `keepBoth` picks the first free "name N" sibling: " 2" goes before the
    /// extension for files, at the end for directories and extensionless
    /// names, and after the whole name for dotfiles.
    pub fn rename_keep_both(c: &mut Ctx) {
        let dir = c.scratch("rename_keep_both");
        c.fx.sh(&format!(
            "cd {} && mkdir -p src && cd src && printf 1 > r1 && printf 2 > r2 && printf 3 > env && mkdir d1 && \
             cd .. && printf taken > report.txt && printf taken > '.env' && mkdir docs",
            q(&dir)
        ));
        let to = |n: &str| format!("{dir}/{n}");
        let from = |n: &str| format!("{dir}/src/{n}");
        assert_eq!(rename(c, &from("r1"), &to("report.txt"), false, true).unwrap()["path"], to("report 2.txt"));
        assert_eq!(rename(c, &from("r2"), &to("report.txt"), false, true).unwrap()["path"], to("report 3.txt"));
        assert_eq!(rename(c, &from("env"), &to(".env"), false, true).unwrap()["path"], to(".env 2"));
        assert_eq!(rename(c, &from("d1"), &to("docs"), false, true).unwrap()["path"], to("docs 2"));
        assert_eq!(c.fx.cat(&to("report.txt")), "taken");
        assert_eq!(c.fx.cat(&to("report 3.txt")), "2");
    }

    pub fn rename_missing_source(c: &mut Ctx) {
        let dir = c.scratch("rename_missing_source");
        let e = rename(c, &format!("{dir}/ghost"), &format!("{dir}/b"), false, false).unwrap_err();
        assert_eq!(e, "source no longer exists");
    }

    // trash --------------------------------------------------------------------

    /// Remote trash is a permanent recursive delete. Files and non-empty
    /// directories both go.
    pub fn trash_file_and_dir(c: &mut Ctx) {
        let dir = c.scratch("trash_file_and_dir");
        c.fx.sh(&format!("cd {} && printf x > f && mkdir -p d/e && printf y > d/e/g && printf k > keep", q(&dir)));
        assert_eq!(c.ok("fs_trash", json!({ "path": format!("{dir}/f") })), Value::Null);
        assert_eq!(c.ok("fs_trash", json!({ "path": format!("{dir}/d") })), Value::Null);
        assert_eq!(c.fx.sh(&format!("cd {} && ls -A", q(&dir))), "keep\n");
    }

    /// A path that is already gone succeeds (`rm -rf` semantics). The local
    /// arm reports "path no longer exists" here: a known divergence.
    pub fn trash_missing_path(c: &mut Ctx) {
        let dir = c.scratch("trash_missing_path");
        assert_eq!(c.ok("fs_trash", json!({ "path": format!("{dir}/ghost") })), Value::Null);
    }

    /// The lexical guard refuses roots, home, relative paths, and anything
    /// shallower than three components, before any command runs.
    pub fn trash_refuses_shallow_paths(c: &mut Ctx) {
        for (path, why) in [
            ("/", "refusing to delete a root path"),
            ("~", "refusing to delete a root path"),
            ("~/", "refusing to delete a root path"),
            ("relative/path/x", "refusing to delete a relative path"),
            ("/home/nonexistent-conformance", "refusing to delete a top-level path"),
            ("/a/b/../../..", "refusing to delete a path that escapes its root"),
        ] {
            assert_eq!(c.err("fs_trash", json!({ "path": path })), why, "{path}");
        }
    }

    // content_search -------------------------------------------------------------

    /// Case-insensitive literal search. Ranges are UTF-16 code units. Binary
    /// files are skipped, and `.git`/`node_modules` are excluded.
    pub fn content_search_literal_case_insensitive(c: &mut Ctx) {
        let r = c.search("needle", false, false, false);
        assert_eq!(r["capped"], false);
        let want = search_want(
            c,
            vec![
                hit("build/out.txt", 1, "needle in build", json!([[0, 6]])),
                hit("debug.log", 1, "needle in log", json!([[0, 6]])),
                hit("src/main.rs", 2, "    let needle = \"Needle\";", json!([[8, 14], [18, 24]])),
                hit("src/main.rs", 3, "    // needles and NEEDLE", json!([[7, 13], [19, 25]])),
                hit("src/main.rs", 4, "    println!(\"{}\", needle);", json!([[19, 25]])),
                hit("src/main.rs", 6, "// 🎉 needle after emoji", json!([[6, 12]])),
                hit("src/main.rs", 7, "// needle1 needle22", json!([[3, 9], [11, 17]])),
                hit("src/nested/deep.txt", 1, "needle deep", json!([[0, 6]])),
            ],
            |h| h.0.as_str(),
        );
        assert_eq!(hits(&r), want);
    }

    pub fn content_search_case_sensitive(c: &mut Ctx) {
        let r = c.search("Needle", false, true, false);
        let want = search_want(c, vec![hit("src/main.rs", 2, "    let needle = \"Needle\";", json!([[18, 24]]))], |h| &h.0);
        assert_eq!(hits(&r), want);
    }

    /// Whole-word: "needles", "needle1" and "needle22" don't match "needle".
    pub fn content_search_whole_word(c: &mut Ctx) {
        let r = c.search("needle", false, false, true);
        let h: Vec<_> = hits(&r).into_iter().map(|(p, l, _, r)| (p, l, r)).collect();
        let want = search_want(
            c,
            vec![
                ("build/out.txt".into(), 1, json!([[0, 6]])),
                ("debug.log".into(), 1, json!([[0, 6]])),
                ("src/main.rs".into(), 2, json!([[8, 14], [18, 24]])),
                ("src/main.rs".into(), 3, json!([[19, 25]])),
                ("src/main.rs".into(), 4, json!([[19, 25]])),
                ("src/main.rs".into(), 6, json!([[6, 12]])),
                ("src/nested/deep.txt".into(), 1, json!([[0, 6]])),
            ],
            |h: &(String, u64, Value)| h.0.as_str(),
        );
        assert_eq!(h, want);
    }

    /// Regex mode. The host's grep chooses the lines, using ERE. The app's
    /// regex re-derives the ranges.
    pub fn content_search_regex(c: &mut Ctx) {
        let r = c.search("needle[0-9]+", true, true, false);
        let want = search_want(c, vec![hit("src/main.rs", 7, "// needle1 needle22", json!([[3, 10], [11, 19]]))], |h| &h.0);
        assert_eq!(hits(&r), want);
    }

    /// A hit after an astral-plane character is offset by its two UTF-16
    /// units, not its four UTF-8 bytes.
    pub fn content_search_utf16_ranges(c: &mut Ctx) {
        let r = c.search("after emoji", false, true, false);
        let want = search_want(c, vec![hit("src/main.rs", 6, "// 🎉 needle after emoji", json!([[13, 24]]))], |h| &h.0);
        assert_eq!(hits(&r), want);
    }

    /// `node_modules` is never searched, and neither is binary `data.bin`.
    /// Legacy's grep fallback doesn't apply .gitignore, so it also returns
    /// hits from ignored `build/` and `debug.log` (a known defect).
    pub fn content_search_ignored_and_excluded(c: &mut Ctx) {
        let r = c.search("needle in", false, true, false);
        let paths: Vec<_> = hits(&r).into_iter().map(|h| h.0).collect();
        let want = search_want(c, vec!["build/out.txt".to_string(), "debug.log".to_string()], |p| p);
        assert_eq!(paths, want);
    }

    pub fn content_search_empty_query(c: &mut Ctx) {
        assert_eq!(c.search("", false, false, false), json!({ "matches": [], "capped": false }));
    }

    /// A pattern the app's regex rejects fails before anything runs remotely.
    pub fn content_search_bad_regex(c: &mut Ctx) {
        let root = c.repo();
        let e = c.err(
            "content_search",
            json!({ "root": root, "query": "(", "isRegex": true, "caseSensitive": false, "wholeWord": false }),
        );
        assert!(e.starts_with("bad pattern: "), "{e}");
    }

    // git ------------------------------------------------------------------------

    pub fn git_status_repo(c: &mut Ctx) {
        let repo = c.repo();
        assert_eq!(
            c.ok("git_status", json!({ "path": repo })),
            json!({ "branch": "main", "dirty": true, "error": null, "op": null })
        );
    }

    /// Outside a repo: no branch, not dirty, and git's own error text.
    pub fn git_status_not_a_repo(c: &mut Ctx) {
        let dir = c.scratch("git_status_not_a_repo");
        let s = c.ok("git_status", json!({ "path": dir }));
        assert_eq!(s["branch"], Value::Null);
        assert_eq!(s["dirty"], false);
        assert_eq!(s["op"], Value::Null);
        let err = s["error"].as_str().expect("error string");
        assert!(err.starts_with("fatal: not a git repository"), "{err}");
    }

    /// Per-file status in porcelain order, with the index and work-tree
    /// letters split. Untracked entries report `U` on the work side, and
    /// `orig` is set only for renames and copies.
    pub fn git_changed_files_repo(c: &mut Ctx) {
        let repo = c.repo();
        let files = c.ok("git_changed_files", json!({ "path": repo }));
        let want = c.fx.sh(&format!("cd {} && git status --porcelain", q(&repo)));
        assert_eq!(
            want,
            " M README.md\n D gone.txt\nA  staged.txt\n?? broken-link\n?? link-to-readme\n\
             ?? link-to-src\n?? new.txt\n?? node_modules/\n",
            "the seeded repo drifted; update seed-repo.sh or this case"
        );
        let row = |path: &str, status: &str, index: &str, work: &str| {
            json!({ "path": path, "status": status, "index": index, "work": work,
                    "conflicted": false, "orig": null })
        };
        assert_eq!(
            files,
            json!([
                row("README.md", "M", "", "M"),
                row("gone.txt", "D", "", "D"),
                row("staged.txt", "A", "A", ""),
                row("broken-link", "U", "", "U"),
                row("link-to-readme", "U", "", "U"),
                row("link-to-src", "U", "", "U"),
                row("new.txt", "U", "", "U"),
                row("node_modules/", "U", "", "U"),
            ])
        );
    }
}
