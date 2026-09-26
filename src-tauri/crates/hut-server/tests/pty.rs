//! T6.3: hut-server serves `pty` for peers (docs/plans/remote-server.md,
//! Phase 6). SSH terminals never come here (they keep their own channel,
//! as in Zed); a paired device's terminals do.
//!
//! The commands are the web dispatch's, minus `conn`:
//! - `pty_spawn { termId, cwd, cols, rows, session?, project? }` → the spawn
//!   generation; with `session`/`project` the shell is a window in the
//!   daemon host's tmux (`hut_core::pty`), without them a plain login shell;
//! - `pty_write { termId, data }`, `pty_resize { termId, cols, rows }`,
//!   `pty_kill { termId }`;
//! - output and exit are pushed as `pty://output/<termId>` `{ gen, bytes }`
//!   and `pty://exit/<termId>` `{ gen }`.
//!
//! Each test runs its own tmux server (`HUT_SERVER_TMUX_SOCKET`, a unique
//! `tmux -L` name) and kills it at the end, removing its socket file; the
//! user's `tmux -L hut` is never touched. Shells are `/bin/sh` (`SHELL`) in the test's temp `$HOME`.
//!
//! What is pinned (T6.3): spawn, output, resize, write, kill, exit; the
//! tmux session outlives both the proxy and the daemon; failure paths (an
//! unknown terminal, a bad session name); a kill that answers while a
//! write to the same terminal is blocked on a full tty input queue.

mod support;

use std::time::Duration;

use serde_json::{json, Value};

use support::*;

struct Fx {
    home: Home,
    client: Client,
    tmux: TmuxGuard,
}

impl Fx {
    fn new(tag: &str) -> Self {
        let mut home = Home::new();
        let tmux = TmuxGuard { socket: unique_tmux_socket(tag) };
        home.set_env(hut_server::TMUX_SOCKET_ENV, &tmux.socket);
        home.set_env("SHELL", "/bin/sh");
        let client = Client::connect(&home, "peer");
        Self { home, client, tmux }
    }

    fn cwd(&self) -> String {
        std::fs::canonicalize(self.home.scratch("cwd")).unwrap().to_string_lossy().into_owned()
    }

    fn spawn(&mut self, term_id: &str, extra: Value) -> u64 {
        let mut args = json!({ "termId": term_id, "cwd": self.cwd(), "cols": 80, "rows": 24 });
        args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        let gen = self.client.ok("pty_spawn", args);
        gen.as_u64().unwrap_or_else(|| panic!("pty_spawn answers the generation, got {gen}"))
    }

    fn write(&mut self, term_id: &str, data: &str) {
        assert_eq!(self.client.ok("pty_write", json!({ "termId": term_id, "data": data })), Value::Null);
    }

    /// Wait until the terminal's output contains `needle`. The shell echoes
    /// what is typed, so a needle must be something only running the input
    /// prints (the tests compute theirs with `$((…))`).
    fn wait_output(&mut self, term_id: &str, needle: &str, timeout: Duration) -> String {
        let name = format!("pty://output/{term_id}");
        let ok = wait_until(timeout, || {
            self.client.settle(Duration::from_millis(50));
            pty_text(&self.client.events, term_id).contains(needle)
        });
        let text = pty_text(&self.client.events, term_id);
        assert!(ok, "no {needle:?} in {name} within {timeout:?}; got {text:?}");
        text
    }
}

/// Test hygiene: a test's tmux server leaves no socket file behind once
/// torn down (`kill-server` doesn't remove it, so every run would add a
/// `hutsrv-*` to the tmux socket dir).
#[test]
fn a_torn_down_tmux_server_leaves_no_socket_file() {
    let socket = {
        let mut fx = Fx::new("hygiene");
        let socket = fx.tmux.socket_path();
        fx.spawn("t1", json!({ "session": "hut_hygiene", "project": "proj" }));
        fx.write("t1", "echo up-$((20+22))\n");
        fx.wait_output("t1", "up-42", WAIT);
        let reported = fx.tmux.ctl(&["list-sessions", "-F", "#{socket_path}"]);
        assert_eq!(
            std::fs::canonicalize(reported.lines().next().unwrap_or_default()).ok(),
            std::fs::canonicalize(&socket).ok(),
            "the server's socket is where teardown looks for it"
        );
        socket
    };
    assert!(!socket.exists(), "{} was left behind", socket.display());
}

/// A plain shell: spawn answers the generation, keystrokes run, output is
/// pushed as `pty://output/<termId>` `{ gen, bytes }` with that generation.
#[test]
fn a_shell_spawns_runs_input_and_pushes_output() {
    let mut fx = Fx::new("plain");
    let gen = fx.spawn("t1", json!({}));
    fx.write("t1", "echo hut-$((6*7))\n");
    fx.wait_output("t1", "hut-42", WAIT);
    let outs: Vec<&Pushed> = fx.client.events.iter().filter(|e| e.name == "pty://output/t1").collect();
    assert!(!outs.is_empty());
    for e in outs {
        assert_eq!(e.payload["gen"], gen, "{}", e.payload);
        assert_eq!(e.payload.as_object().unwrap().len(), 2, "payload is exactly {{ gen, bytes }}: {}", e.payload);
    }
}

/// The shell starts in `cwd`.
#[test]
fn the_shell_starts_in_cwd() {
    let mut fx = Fx::new("cwd");
    fx.spawn("t1", json!({}));
    fx.write("t1", "echo \"at:$(pwd -P):\"\n");
    let cwd = fx.cwd();
    fx.wait_output("t1", &format!("at:{cwd}:"), WAIT);
}

/// `pty_resize` reaches the shell's terminal.
#[test]
fn resize_reaches_the_terminal() {
    let mut fx = Fx::new("resize");
    fx.spawn("t1", json!({}));
    assert_eq!(fx.client.ok("pty_resize", json!({ "termId": "t1", "cols": 101, "rows": 31 })), Value::Null);
    fx.write("t1", "echo \"size:$(stty size):\"\n");
    fx.wait_output("t1", "size:31 101:", WAIT);
}

/// A shell that exits pushes `pty://exit/<termId>` `{ gen }`.
#[test]
fn an_exiting_shell_pushes_pty_exit() {
    let mut fx = Fx::new("exit");
    let gen = fx.spawn("t1", json!({}));
    fx.write("t1", "exit\n");
    let e = fx
        .client
        .wait_event(WAIT, |e| e.name == "pty://exit/t1")
        .unwrap_or_else(|| panic!("no pty://exit/t1: {:?}", fx.client.events));
    assert_eq!(e.payload, json!({ "gen": gen }));
}

/// `pty_kill` hangs the terminal up: its exit is pushed, and writes to it
/// are "no pty session" errors after.
#[test]
fn kill_ends_the_terminal() {
    let mut fx = Fx::new("kill");
    fx.spawn("t1", json!({}));
    assert_eq!(fx.client.ok("pty_kill", json!({ "termId": "t1" })), Value::Null);
    assert!(fx.client.wait_event(WAIT, |e| e.name == "pty://exit/t1").is_some(), "no pty://exit after pty_kill");
    let e = fx.client.err("pty_write", json!({ "termId": "t1", "data": "x" }));
    assert!(e.message.contains("no pty session"), "{e:?}");
}

/// A second spawn under the same id replaces the shell with a new
/// generation.
#[test]
fn a_respawn_is_a_new_generation() {
    let mut fx = Fx::new("respawn");
    let first = fx.spawn("t1", json!({}));
    let second = fx.spawn("t1", json!({}));
    assert!(second > first, "{first} then {second}");
    fx.write("t1", "echo second-$((1+1))-shell\n");
    fx.wait_output("t1", "second-2-shell", WAIT);
}

/// Failure paths: writing to or resizing a terminal that doesn't exist is
/// an error, and killing one is a no-op.
#[test]
fn an_unknown_terminal_is_no_pty_session() {
    let mut fx = Fx::new("unknown");
    let e = fx.client.err("pty_write", json!({ "termId": "nope", "data": "x" }));
    assert!(e.message.contains("no pty session"), "{e:?}");
    let e = fx.client.err("pty_resize", json!({ "termId": "nope", "cols": 80, "rows": 24 }));
    assert!(e.message.contains("no pty session"), "{e:?}");
    assert_eq!(fx.client.ok("pty_kill", json!({ "termId": "nope" })), Value::Null);
}

/// Failure path: a tmux session name outside the `hut_` namespace is
/// refused before anything runs.
#[test]
fn a_bad_session_name_is_refused() {
    let mut fx = Fx::new("badname");
    let cwd = fx.cwd();
    let e = fx.client.err(
        "pty_spawn",
        json!({ "termId": "t1", "cwd": cwd, "cols": 80, "rows": 24, "session": "-t evil", "project": "proj" }),
    );
    assert_eq!(e.message, "bad session name: -t evil", "hut-core's refusal: {e:?}");
    assert!(fx.tmux.windows().is_empty(), "a window was created: {:?}", fx.tmux.windows());
}

/// T6.3: a tmux pane's shell outlives the proxy AND the daemon. After both
/// are killed -9, a fresh daemon's spawn of the same session attaches the
/// same shell, whose state (a variable set before) is still there.
#[test]
fn a_tmux_session_outlives_the_proxy_and_the_daemon() {
    let mut fx = Fx::new("persist");
    let pane = json!({ "session": "hut_t6persist", "project": "proj" });
    fx.spawn("t1", pane.clone());
    fx.write("t1", "HUT_MARK=still-$((40+2)); echo set-$((1+1))-mark\n");
    fx.wait_output("t1", "set-2-mark", WAIT);
    assert!(fx.tmux.windows().contains(&"hut_t6persist".to_string()), "no tmux window: {:?}", fx.tmux.windows());

    let daemon = fx.home.daemon_pid("peer");
    fx.client.kill_proxy();
    assert!(fx.tmux.windows().contains(&"hut_t6persist".to_string()), "the window died with the proxy");
    signal(daemon, libc::SIGKILL);
    assert!(wait_dead(daemon, WAIT));
    std::thread::sleep(Duration::from_millis(300));
    assert!(
        fx.tmux.windows().contains(&"hut_t6persist".to_string()),
        "the window died with the daemon: {:?}",
        fx.tmux.windows()
    );

    fx.client = Client::connect(&fx.home, "peer");
    fx.spawn("t1", pane);
    fx.write("t1", "echo \"mark=$HUT_MARK\"\n");
    fx.wait_output("t1", "mark=still-42", Duration::from_secs(10));
}

/// A tmux pane survives a proxy kill -9 with the daemon alive: after
/// `--reconnect` the same terminal takes input without a respawn, and its
/// output while detached is replayed.
#[test]
fn a_terminal_survives_a_proxy_reconnect() {
    let mut fx = Fx::new("reconnect");
    fx.spawn("t1", json!({ "session": "hut_t6recon", "project": "proj" }));
    fx.write("t1", "echo ready-$((0+1))\n");
    fx.wait_output("t1", "ready-1", WAIT);
    fx.write("t1", "sleep 1; echo while-$((2+2))-away\n");
    fx.client.kill_proxy();
    std::thread::sleep(Duration::from_millis(1800));
    fx.client.reconnect(&fx.home, "peer");
    fx.wait_output("t1", "while-4-away", WAIT);
    fx.write("t1", "echo after-$((3+3))-reconnect\n");
    fx.wait_output("t1", "after-6-reconnect", WAIT);
    assert!(fx.client.gaps.is_empty(), "holes in the server's ids: {:?}", fx.client.gaps);
}

/// Keystrokes reach the shell in the order they were typed: one character
/// per `pty_write`, all sent before any reply is read (as a fast typist's
/// keystrokes arrive), must run as the line they spell.
#[test]
fn back_to_back_writes_reach_the_shell_in_order() {
    let mut fx = Fx::new("order");
    fx.spawn("t1", json!({}));
    // Long enough that one thread per request would reorder some of it.
    let tail = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".repeat(12);
    let line = format!("printf '%s-%s\\n' ORDER {tail}\n");
    let ids: Vec<u32> = line
        .chars()
        .map(|ch| fx.client.send(request_with("pty_write", &json!({ "termId": "t1", "data": ch.to_string() }))))
        .collect();
    for id in ids {
        let reply = fx.client.wait_reply(id, WAIT);
        assert_eq!(reply_result("pty_write", reply).unwrap(), Value::Null);
    }
    // The echo of the typed line has a space where the output has a dash.
    fx.wait_output("t1", &format!("ORDER-{tail}"), WAIT);
}

/// A write can block for good: a foreground program that doesn't read its
/// input (here `sleep` on a raw-mode tty) lets the tty's input queue fill,
/// and the write parks until something drains it. The user's way out is
/// closing the terminal, so `pty_kill` must not wait behind that write: it
/// answers, the exit is pushed, the blocked write is answered too (the
/// hangup ends it), and the id can be spawned again.
#[test]
fn a_kill_answers_while_a_write_is_blocked() {
    let mut fx = Fx::new("blocked");
    fx.spawn("t1", json!({}));
    fx.write("t1", "stty raw -echo; echo RAW-$((1+1)); sleep 600\n");
    fx.wait_output("t1", "RAW-2", WAIT);

    let flood = "x".repeat(128 * 1024);
    let write = fx.client.send(request_with("pty_write", &json!({ "termId": "t1", "data": flood })));
    std::thread::sleep(Duration::from_millis(500));
    let kill = fx.client.send(request_with("pty_kill", &json!({ "termId": "t1" })));
    let reply = fx.client.wait_reply(kill, Duration::from_secs(5));
    assert_eq!(reply_result("pty_kill", reply).unwrap(), Value::Null);
    assert!(
        fx.client.wait_event(Duration::from_secs(5), |e| e.name == "pty://exit/t1").is_some(),
        "no pty://exit/t1 after the kill"
    );
    // Answered either way; what matters is that it no longer holds the lane.
    fx.client.wait_reply(write, Duration::from_secs(5));

    fx.spawn("t1", json!({}));
    fx.write("t1", "echo again-$((2+3))-alive\n");
    fx.wait_output("t1", "again-5-alive", WAIT);
}
