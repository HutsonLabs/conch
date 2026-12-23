//! A headless `term-hut web` daemon with its own `$HOME`, and a WebSocket
//! client for it.
//!
//! This is the seam the integration suites drive the app through. The command
//! functions (`fs_list`, `lsp_hover`, `new_agent_launch`, …) take
//! `tauri::State` and live in the binary crate, so an integration test can't
//! call them, and adding a `lib` target would change the app build. What the
//! suites do instead is boot the real binary as `th web` on a Unix socket and
//! send the same `{type:"invoke", cmd, args}` frames a browser sends. Those frames land in `web::dispatch`, which calls the same command
//! bodies the webview IPC does.
//!
//! Each daemon gets an isolated `$HOME` under `/tmp`, so it has its own
//! `~/.ssh`, its own `~/.term.hut`, and its own agent directory. Nothing from the user's real home leaks in,
//! and nothing the daemon writes leaks out. `/tmp` rather than `$TMPDIR`
//! because the socket path must stay under the 104-byte `sun_path` limit, and
//! macOS's `$TMPDIR` alone eats half of it. `/tmp` is shared with every other
//! user, so the home is made fresh, with an unguessable name, mode 0700, and
//! never reused: nobody else can plant a `.ssh/config` or a stub `claude` in
//! it first.
//!
//! Nor does anything else of the user's: every daemon runs with
//!
//! - a minimal `PATH` (the system directories, after `~/.local/bin` of its
//!   own home), whose `~/.local/bin` holds a stub `claude` (echoes its
//!   stdin, spawns nothing) and the fixture's stub `th`
//!   (docker/sshd-test/stub-th.sh), so an agent launch or a conch-server's
//!   `th agent run` never reaches the user's real CLIs;
//! - its own tmux socket directory (`TMUX_TMPDIR` inside the home), so a
//!   terminal it or its conch-server opens never lands on the user's
//!   `tmux -L hut` server, and the tmux servers there are killed with it;
//! - none of the developer's `HUT_*`, `XDG_*`, `TMUX*` or `CLAUDE_*`
//!   variables: a daemon is configured by its [`DaemonOpts`] only.
//!
//! When the test process exits, the wrapper stops the app, kills the tmux
//! servers, conch-server daemons and local shell holders that ran under its
//! home (by the home's name in their command line), and removes the home.
//! [`Daemon::relaunch`] quits the app alone and starts it again on the same
//! home, as a user's quit and relaunch would.
//!
//! On Linux, `th web` still initializes GTK, so CI has to provide a display
//! (Xvfb), as docker/entrypoint.sh does.

use std::collections::VecDeque;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::{self, Message, WebSocket};

/// One running `term-hut web`.
pub struct Daemon {
    /// The daemon's `$HOME`. Removed when the test process exits.
    pub home: PathBuf,
    sock: PathBuf,
    log: PathBuf,
    // Held so the wrapper shell's stdin stays open. When the test process
    // exits the pipe closes, and the wrapper kills the app and removes the
    // temp home, so no stray daemon outlives `cargo test`.
    _stdin: Mutex<ChildStdin>,
    _child: Mutex<Child>,
}

/// How to start a daemon, beyond the isolated home every daemon gets.
#[derive(Default)]
pub struct DaemonOpts {
    /// Extra environment for the daemon. `{home}` in a value becomes the
    /// daemon's home, for settings that point inside it, and `{real_home}`
    /// the same home with its links resolved (macOS's `/tmp` is a link to
    /// `/private/tmp`), for a `$HOME` whose paths are compared with ones the
    /// server resolved.
    pub env: Vec<(String, String)>,
    /// Replace the daemon's `PATH` ([`Daemon::path`] by default) with this
    /// one.
    pub path: Option<String>,
}

/// A stand-in for the Claude CLI: it echoes its stdin (the agent's FIFO) to
/// stdout (the agent's out.ndjson), line by line, like the one cli.rs's own
/// agent tests use.
pub const STUB_CLAUDE: &str = "#!/bin/sh\nwhile IFS= read -r l; do printf '%s\\n' \"$l\"; done\n";

/// The developer's variables no daemon inherits (by prefix): they would
/// point it at the user's own state, or switch its mode behind a case's
/// back.
const SCRUBBED_PREFIXES: [&str; 5] = ["HUT_", "XDG_", "TMUX", "CLAUDE_", "SSH_AUTH_SOCK"];

impl Daemon {
    /// Start a daemon whose home is a new `/tmp/hut-<name>-<pid>-<random>`.
    /// `setup` runs on the fresh, empty home before the app starts, to write
    /// whatever it should find there (an ssh config, stub binaries, …).
    pub fn start(name: &str, opts: DaemonOpts, setup: impl FnOnce(&Path)) -> Daemon {
        let home = private_home(name);
        let bin = home.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        write_executable(&bin.join("claude"), STUB_CLAUDE);
        let stub_th = Path::new(env!("CARGO_MANIFEST_DIR")).join("../docker/sshd-test/stub-th.sh");
        write_executable(&bin.join("th"), &std::fs::read_to_string(stub_th).expect("docker/sshd-test/stub-th.sh"));
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new().mode(0o700).create(home.join(".tmux")).unwrap();
        }
        setup(&home);
        Daemon::launch(home, opts)
    }

    /// Quit the app the way a user does (the process ends; its home, and
    /// any shell holder it started, stay) and start it again on the same
    /// home with `opts`.
    pub fn relaunch(self, opts: DaemonOpts) -> Daemon {
        let Daemon { home, _stdin, _child, .. } = self;
        {
            use std::io::Write;
            let mut stdin = _stdin.into_inner().unwrap();
            stdin.write_all(b"keep\n").expect("tell the wrapper to keep the home");
        }
        _child.into_inner().unwrap().wait().expect("the wrapper exits once the app has");
        Daemon::launch(home, opts)
    }

    /// Run `term-hut web` on `home` under the wrapper (see the module
    /// comment).
    fn launch(home: PathBuf, opts: DaemonOpts) -> Daemon {
        let sock = home.join("web.sock");
        let log = home.join("web.log");
        // The wrapper finds the conch-server daemons by the home's name in
        // their command line (their log path): one whose state went to the
        // shared /tmp/hut-<uid>, because the home is too long for its
        // sockets, has no pid file under the home.
        let mut cmd = Command::new("/bin/sh");
        cmd.args([
            "-c",
            r#""$0" web --socket-path "$1" --no-token >"$2" 2>&1 &
               pid=$!
               read line || true
               kill "$pid" 2>/dev/null
               # A relaunch: the app goes, everything else stays.
               if [ "$line" = keep ]; then wait "$pid"; exit 0; fi
               for s in "$3"/.tmux/tmux-*/*; do
                 [ -S "$s" ] || continue
                 for t in /opt/homebrew/bin/tmux /usr/local/bin/tmux /usr/bin/tmux /bin/tmux; do
                   [ -x "$t" ] && { "$t" -S "$s" kill-server 2>/dev/null; break; }
                 done
               done
               for p in $(pgrep -f -- "${3##*/}/"); do
                 case "$(ps -o comm= -p "$p")" in
                   *conch-server*|*conch-server*) kill "$p" 2>/dev/null ;;
                   # A local shell holder (the app's own binary, copied
                   # into the home as hold-<version>); its shell hangs
                   # up with it.
                   */hold-*|hold-*) kill -9 "$p" 2>/dev/null ;;
                 esac
               done
               rm -rf "$3""#,
            env!("CARGO_BIN_EXE_conch"),
        ])
        .arg(&sock)
        .arg(&log)
        .arg(&home)
        .stdin(Stdio::piped());
        for (key, _) in std::env::vars_os() {
            if SCRUBBED_PREFIXES.iter().any(|p| key.to_string_lossy().starts_with(p)) {
                cmd.env_remove(key);
            }
        }
        let real_home = std::fs::canonicalize(&home).expect("canonical home");
        cmd.env("HOME", &home)
            .env("TMUX_TMPDIR", real_home.join(".tmux"))
            .env("PATH", Daemon::path(&real_home));
        for (k, v) in &opts.env {
            let v = v.replace("{real_home}", &real_home.to_string_lossy());
            cmd.env(k, v.replace("{home}", &home.to_string_lossy()));
        }
        if let Some(path) = &opts.path {
            cmd.env("PATH", path);
        }
        let mut child = cmd.spawn().expect("spawn term-hut web");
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
        Daemon { home, sock, log, _stdin: Mutex::new(stdin), _child: Mutex::new(child) }
    }

    /// The `PATH` a daemon whose home is `home` gets unless its
    /// [`DaemonOpts`] say otherwise: its own `~/.local/bin` (the stub
    /// `claude` and `th`), then the system directories, enough for `sh`,
    /// `git`, `python3` and the agent spawn script, and nothing from the
    /// user's own setup.
    pub fn path(home: &Path) -> String {
        format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", home.join(".local/bin").display())
    }

    /// A fresh WebSocket client, as a browser tab would open one.
    pub fn client(&self) -> WsClient {
        let stream = UnixStream::connect(&self.sock).expect("connect web socket");
        // Generous but finite: a wedged command fails the case instead of
        // hanging the run. The large-file cases move ~13 MB.
        stream.set_read_timeout(Some(Duration::from_secs(120))).unwrap();
        let (mut ws, _) =
            tungstenite::client::client("ws://localhost/ws", stream).expect("websocket handshake");
        let hello = json!({ "type": "hello", "client": format!("it-{}", std::process::id()) });
        ws.send(Message::text(hello.to_string())).unwrap();
        WsClient { ws, next_id: 1, log: self.log.clone(), events: VecDeque::new() }
    }

    /// The daemon's own log so far, for failure messages.
    pub fn log(&self) -> String {
        std::fs::read_to_string(&self.log).unwrap_or_default()
    }
}

fn write_executable(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(path, body).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// Create `/tmp/hut-<name>-<pid>-<random>`, mode 0700. The create is
/// exclusive: a path that already exists, whoever made it, is never used, and
/// another random suffix is tried instead.
fn private_home(name: &str) -> PathBuf {
    use std::hash::{BuildHasher, RandomState};
    use std::os::unix::fs::DirBuilderExt;
    for attempt in 0u32..100 {
        // RandomState is seeded from the OS's randomness per process, and the
        // attempt number varies it within one.
        let suffix = RandomState::new().hash_one((attempt, Instant::now())) & 0xffff_ffff;
        let home = PathBuf::from(format!("/tmp/hut-{name}-{}-{suffix:08x}", std::process::id()));
        match std::fs::DirBuilder::new().mode(0o700).create(&home) {
            Ok(()) => return home,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => panic!("cannot create {}: {e}", home.display()),
        }
    }
    panic!("no free /tmp/hut-{name}-* home after 100 tries");
}

/// A WebSocket client to one daemon's `web::dispatch`.
pub struct WsClient {
    ws: WebSocket<UnixStream>,
    next_id: u64,
    log: PathBuf,
    /// Broadcast events that arrived while waiting for a reply, oldest first.
    events: VecDeque<(String, Value)>,
}

impl WsClient {
    /// Invoke `cmd` with `args`: `Ok(result)` or `Err(message)`, with the same
    /// JSON shapes the frontend sees.
    pub fn call(&mut self, cmd: &str, args: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let frame = json!({ "id": id, "type": "invoke", "cmd": cmd, "args": args });
        self.ws.send(Message::text(frame.to_string())).expect("send invoke");
        loop {
            let v = self.read_frame().unwrap_or_else(|e| {
                panic!(
                    "{cmd}: no reply ({e}); app log:\n{}",
                    std::fs::read_to_string(&self.log).unwrap_or_default()
                )
            });
            if v.get("id") != Some(&json!(id)) {
                self.keep_event(v);
                continue;
            }
            if let Some(err) = v.get("err") {
                return Err(err.as_str().map(String::from).unwrap_or_else(|| err.to_string()));
            }
            return Ok(v.get("ok").cloned().unwrap_or(Value::Null));
        }
    }

    /// The first broadcast event, buffered or still to come, for which `want`
    /// holds, within `timeout`. Events that don't match stay buffered.
    pub fn wait_event(
        &mut self,
        timeout: Duration,
        want: impl Fn(&str, &Value) -> bool,
    ) -> Option<(String, Value)> {
        if let Some(i) = self.events.iter().position(|(n, p)| want(n, p)) {
            return self.events.remove(i);
        }
        let deadline = Instant::now() + timeout;
        let result = loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break None;
            }
            self.ws.get_ref().set_read_timeout(Some(left)).unwrap();
            let Ok(v) = self.read_frame() else { break None };
            if v.get("type").and_then(|t| t.as_str()) != Some("event") {
                continue;
            }
            let name = v["event"].as_str().unwrap_or_default().to_string();
            let payload = v.get("payload").cloned().unwrap_or(Value::Null);
            if want(&name, &payload) {
                break Some((name, payload));
            }
            self.events.push_back((name, payload));
        };
        self.ws.get_ref().set_read_timeout(Some(Duration::from_secs(120))).unwrap();
        result
    }

    /// What terminal `term` has painted (its `pty://output/<term>` bytes)
    /// until it shows `want`, or `within` runs out.
    pub fn painted_until(&mut self, term: &str, want: &str, within: Duration) -> String {
        let event = format!("pty://output/{term}");
        let deadline = Instant::now() + within;
        let mut seen = Vec::new();
        while !String::from_utf8_lossy(&seen).contains(want) {
            let left = deadline.saturating_duration_since(Instant::now());
            let Some((_, p)) = self.wait_event(left, |n, _| n == event) else { break };
            seen.extend(hut_core::pane_io::output_bytes(&p).unwrap_or_default());
        }
        String::from_utf8_lossy(&seen).into_owned()
    }

    fn read_frame(&mut self) -> Result<Value, Box<tungstenite::Error>> {
        loop {
            if let Message::Text(text) = self.ws.read().map_err(Box::new)? {
                return Ok(serde_json::from_str(&text).expect("frame is JSON"));
            }
        }
    }

    /// Buffer a broadcast event that arrived during a call. Bounded: a case
    /// that never asks for events must not grow this without limit.
    fn keep_event(&mut self, v: Value) {
        if v.get("type").and_then(|t| t.as_str()) != Some("event") {
            return;
        }
        if self.events.len() >= 1000 {
            self.events.pop_front();
        }
        let name = v["event"].as_str().unwrap_or_default().to_string();
        self.events.push_back((name, v.get("payload").cloned().unwrap_or(Value::Null)));
    }
}
