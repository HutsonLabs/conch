//! hut-core pty (plan Phase 6, T6.3): shells on this machine, persistent
//! through tmux, with shells.rs's layout: a session per project, a window
//! per pane, a grouped client session per pane, on a dedicated socket with
//! a generated config.
//!
//! Every test runs its own tmux server on a socket no one else uses
//! (`hutcore-<pid>-<n>`, never `hut`) with its own temp `$HOME`, and kills
//! that server when it's done and removes its socket file (tmux leaves it
//! behind), so neither the user's tmux nor term.hut's own `tmux -L hut` is
//! ever touched, and runs leave nothing in the tmux socket dir. The shell is `/bin/sh` so the output
//! doesn't depend on anyone's zsh setup.
//!
//! T6.3 asks that the session outlive the proxy and the daemon: here, that
//! it outlives the pty client (a kill) and the process that spawned it (a
//! child test process that exits without cleaning up).

mod support;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

use hut_core::pty::{Ptys, SpawnPty, Tmux, TmuxPane};
use serde_json::Value;

use support::{eventually, Recorder, TempDir};

const WAIT: Duration = Duration::from_secs(10);
const PROJECT: &str = "demo-proj";

/// A tmux binary for the tests' own inspection of the server.
fn tmux_bin() -> PathBuf {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .chain(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from))
        .map(|d| d.join("tmux"))
        .find(|p| p.is_file())
        .expect("tmux is not installed; the pty suite needs it (brew install tmux)")
}

/// Whether the tests can run tmux at all; the ones that need it otherwise
/// skip (most of this file still assumes it, see `tmux_bin`).
fn tmux_installed() -> bool {
    hut_core::pty::find_tmux(None).is_some()
}

/// Where tmux keeps the socket `-L name` names:
/// `${TMUX_TMPDIR:-/tmp}/tmux-<uid>/<name>`.
fn tmux_socket_path(name: &str) -> PathBuf {
    let dir = std::env::var_os("TMUX_TMPDIR").filter(|d| !d.is_empty()).unwrap_or_else(|| "/tmp".into());
    let uid = Command::new("id").arg("-u").output().expect("id -u").stdout;
    PathBuf::from(dir).join(format!("tmux-{}", String::from_utf8_lossy(&uid).trim())).join(name)
}

/// One test's tmux server: a unique socket and a temp home. Dropping it
/// kills the server and removes the socket file.
struct Server {
    socket: String,
    home: TempDir,
}

impl Server {
    fn new(tag: &str) -> Server {
        static N: AtomicU32 = AtomicU32::new(0);
        let socket = format!("hutcore-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed));
        let home = TempDir::new(&format!("pty-{tag}"));
        Server { socket, home }
    }

    /// Adopt a server someone else started (the helper process).
    fn adopt(socket: &str, home: &Path) -> Tmux {
        Tmux::new(socket, home).unwrap()
    }

    fn tmux(&self) -> Tmux {
        Tmux::new(&self.socket, self.home.path()).unwrap()
    }

    /// Run the tests' own tmux command against this server.
    fn ctl(&self, args: &[&str]) -> String {
        let out = Command::new(tmux_bin())
            .arg("-L")
            .arg(&self.socket)
            .args(args)
            .env_remove("TMUX")
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// `window_name` of every window, deduplicated (grouped sessions list
    /// shared windows once each).
    fn windows(&self) -> Vec<String> {
        let mut w: Vec<String> = self
            .ctl(&["list-windows", "-a", "-F", "#{window_id} #{window_name}"])
            .lines()
            .map(str::to_string)
            .collect();
        w.sort();
        w.dedup();
        w.into_iter().filter_map(|l| l.split_once(' ').map(|(_, n)| n.to_string())).collect()
    }

    /// The `@hut` identity of every window, in window-name order, `-` for
    /// a window without one.
    fn idents(&self) -> Vec<String> {
        let mut w: Vec<String> = self
            .ctl(&["list-windows", "-a", "-F", "#{window_name} #{window_id} #{?@hut,#{@hut},-}"])
            .lines()
            .map(str::to_string)
            .collect();
        w.sort();
        w.dedup();
        w.into_iter().filter_map(|l| l.rsplit_once(' ').map(|(_, h)| h.to_string())).collect()
    }

    /// `session_name session_group` of every session.
    fn sessions(&self) -> Vec<String> {
        let mut s: Vec<String> = self
            .ctl(&["list-sessions", "-F", "#{session_name} #{session_group}"])
            .lines()
            .map(str::to_string)
            .collect();
        s.sort();
        s
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = Command::new(tmux_bin()).args(["-L", &self.socket, "kill-server"]).output();
        let _ = std::fs::remove_file(tmux_socket_path(&self.socket));
    }
}

fn ptys(server: Option<&Server>) -> (Ptys, Arc<Recorder>) {
    // Plain shells are login shells of this process's $HOME: make it a
    // temp one before any starts.
    support::isolate();
    let rec = Recorder::new();
    (Ptys::new(server.map(Server::tmux), rec.sink()), rec)
}

fn pane(session: &str) -> Option<TmuxPane> {
    Some(TmuxPane { project: PROJECT.into(), session: session.into() })
}

fn req(term_id: &str, tmux: Option<TmuxPane>) -> SpawnPty {
    SpawnPty {
        term_id: term_id.into(),
        cwd: None,
        cols: 80,
        rows: 24,
        shell: Some("/bin/sh".into()),
        env: vec![],
        tmux,
        integration: None,
    }
}

/// Everything a terminal has printed so far, from generation `gen`.
fn output(rec: &Recorder, term_id: &str, gen: u64) -> String {
    let bytes: Vec<u8> = rec
        .named(&format!("pty://output/{term_id}"))
        .iter()
        .filter(|p| p["gen"] == gen)
        .flat_map(|p| {
            p["bytes"].as_array().unwrap().iter().map(|b| b.as_u64().unwrap() as u8).collect::<Vec<_>>()
        })
        .collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Wait until the terminal has printed `needle`.
fn saw(rec: &Recorder, term_id: &str, gen: u64, needle: &str) -> bool {
    eventually(WAIT, || output(rec, term_id, gen).contains(needle))
}

/// Wait for the terminal's exit event for generation `gen`.
fn exited(rec: &Recorder, term_id: &str, gen: u64) -> bool {
    rec.wait_for(&format!("pty://exit/{term_id}"), WAIT, |p| p["gen"] == gen).is_some()
}

/// Type a command whose echo differs from its output (the arithmetic is
/// only expanded in the output), so seeing the answer proves it ran.
fn run(p: &Ptys, term_id: &str, cmd: &str) {
    p.write(term_id, format!("{cmd}\n").as_bytes()).unwrap();
}

// --- plain shells -------------------------------------------------------------

// --- test hygiene ------------------------------------------------------------

/// A test's tmux server leaves no socket file behind once it is torn down:
/// `kill-server` doesn't remove it, and every run would add one more
/// `hutcore-*` to the tmux socket dir.
#[test]
fn a_torn_down_server_leaves_no_socket_file() {
    let srv = Server::new("hygiene");
    let socket = tmux_socket_path(&srv.socket);
    {
        let (p, rec) = ptys(Some(&srv));
        let gen = p.spawn(req("t1", pane("hut_sh_hygiene"))).unwrap();
        run(&p, "t1", "echo up-$((20+22))");
        assert!(saw(&rec, "t1", gen, "up-42"), "{:?}", output(&rec, "t1", gen));
        let reported = srv.ctl(&["list-sessions", "-F", "#{socket_path}"]);
        let reported = reported.lines().next().unwrap_or_default();
        assert_eq!(
            std::fs::canonicalize(reported).ok(),
            std::fs::canonicalize(&socket).ok(),
            "the server's socket is where teardown looks for it"
        );
        p.kill("t1");
    }
    drop(srv);
    assert!(!socket.exists(), "{} was left behind", socket.display());
}

/// Without tmux: a login shell on the pty. Input goes in, output comes out
/// as `pty://output/<id>` { gen, bytes }, and a kill ends in
/// `pty://exit/<id>` { gen }.
#[test]
fn a_plain_shell_runs_and_exits() {
    let (p, rec) = ptys(None);
    let gen = p.spawn(req("t1", None)).unwrap();
    assert!(gen >= 1);
    run(&p, "t1", "echo out-$((6*7))");
    assert!(saw(&rec, "t1", gen, "out-42"), "no output: {:?}", output(&rec, "t1", gen));
    let first = &rec.named("pty://output/t1")[0];
    assert_eq!(first.as_object().unwrap().len(), 2, "payload is {{ gen, bytes }}: {first}");

    p.kill("t1");
    assert!(exited(&rec, "t1", gen), "no exit event");
    assert_eq!(rec.named("pty://exit/t1")[0], serde_json::json!({ "gen": gen }));
}

/// The shell starts in `cwd`, or `$HOME` without one.
#[test]
fn a_plain_shell_starts_in_its_cwd() {
    let t = TempDir::new("pty-cwd");
    let (p, rec) = ptys(None);
    let mut r = req("t1", None);
    r.cwd = Some(t.path().to_string_lossy().into_owned());
    let gen = p.spawn(r).unwrap();
    run(&p, "t1", "echo \"at:$(pwd -P):$((1+1))\"");
    assert!(
        saw(&rec, "t1", gen, &format!("at:{}:2", t.path().display())),
        "{:?}",
        output(&rec, "t1", gen)
    );
    p.kill("t1");
}

/// A resize reaches the shell's terminal.
#[test]
fn a_resize_reaches_the_shell() {
    let (p, rec) = ptys(None);
    let gen = p.spawn(req("t1", None)).unwrap();
    p.resize("t1", 100, 30).unwrap();
    run(&p, "t1", "echo \"size:$(stty size):$((2+2))\"");
    assert!(saw(&rec, "t1", gen, "size:30 100:4"), "{:?}", output(&rec, "t1", gen));
    p.kill("t1");
}

/// A shell that exits on its own ends in an exit event too.
#[test]
fn a_shell_that_exits_reports_it() {
    let (p, rec) = ptys(None);
    let gen = p.spawn(req("t1", None)).unwrap();
    run(&p, "t1", "exit");
    assert!(exited(&rec, "t1", gen), "no exit event");
}

/// Spawning over a live id replaces it: a new, larger generation, and the
/// old shell's exit event carries the old one.
#[test]
fn a_respawn_replaces_the_terminal() {
    let (p, rec) = ptys(None);
    let g1 = p.spawn(req("t1", None)).unwrap();
    let g2 = p.spawn(req("t1", None)).unwrap();
    assert!(g2 > g1);
    assert!(exited(&rec, "t1", g1), "the replaced shell never exited");
    run(&p, "t1", "echo second-$((3*3))");
    assert!(saw(&rec, "t1", g2, "second-9"), "{:?}", output(&rec, "t1", g2));
    p.kill("t1");
}

/// An unknown id: write and resize are "no pty session", kill is a no-op.
#[test]
fn unknown_terminals() {
    let (p, _rec) = ptys(None);
    assert_eq!(p.write("nope", b"x").unwrap_err().to_string(), "no pty session");
    assert_eq!(p.resize("nope", 80, 24).unwrap_err().to_string(), "no pty session");
    p.kill("nope");
}

/// A pane asked for on a machine without tmux fails; it doesn't quietly
/// become a plain shell.
#[test]
fn a_tmux_pane_without_tmux_fails() {
    let (p, _rec) = ptys(None);
    let e = p.spawn(req("t1", pane("hut_sh_a"))).unwrap_err();
    assert_eq!(e.to_string(), "tmux is not installed");
}

// --- tmux panes ---------------------------------------------------------------

/// The layout: the project session, a window tagged with the pane's
/// identity and named after its place in the project, and the pane's
/// grouped client session, named the same, in the project's group. The shell
/// runs and answers.
#[test]
fn a_tmux_pane_uses_the_shells_layout() {
    let srv = Server::new("layout");
    let (p, rec) = ptys(Some(&srv));
    let gen = p.spawn(req("t1", pane("hut_sh_a"))).unwrap();
    run(&p, "t1", "echo in-tmux-$((5*5))");
    assert!(saw(&rec, "t1", gen, "in-tmux-25"), "{:?}", output(&rec, "t1", gen));

    assert_eq!(srv.windows(), [format!("{PROJECT}/1")]);
    assert_eq!(srv.idents(), ["hut_sh_a"]);
    assert_eq!(srv.sessions(), [format!("{PROJECT} {PROJECT}"), format!("{PROJECT}/1 {PROJECT}")]);
    let window = format!("={PROJECT}:={PROJECT}/1");
    assert_eq!(srv.ctl(&["show-options", "-w", "-t", &window, "-v", "remain-on-exit"]).trim(), "on");
    assert_eq!(srv.ctl(&["show-options", "-w", "-t", &window, "-v", "@hut_session"]).trim(), format!("{PROJECT}/1"));
    // `list` is the app's LIST_FORMAT: id, identity, project, pane_dead,
    // command, cwd.
    let listing = srv.tmux().list().unwrap();
    let row: Vec<&str> = listing.lines().next().unwrap().split('\t').collect();
    assert_eq!(row.len(), 6, "{listing:?}");
    assert!(!row[4].is_empty(), "the pane's foreground command: {listing:?}");
    assert!(row[0].starts_with('@'), "{listing:?}");
    assert_eq!(&row[1..4], ["hut_sh_a", PROJECT, "0"], "{listing:?}");
    p.kill("t1");
}

/// OSC 9;4 progress (Spaces #34): tmux reads a pane's report itself and
/// re-emits it to the attached client, the clear included, because the
/// config gives `xterm*` the `progressbar` feature. Skipped without tmux,
/// and on a tmux too old to know the report (no `pane_pb_progress`).
#[test]
fn progress_reaches_the_attached_client() {
    if !tmux_installed() {
        eprintln!("skipped: tmux is not installed");
        return;
    }
    let srv = Server::new("progress");
    let (p, rec) = ptys(Some(&srv));
    let gen = p.spawn(req("t1", pane("hut_sh_pb"))).unwrap();
    run(&p, "t1", "echo up-$((3*3))");
    assert!(saw(&rec, "t1", gen, "up-9"), "{:?}", output(&rec, "t1", gen));
    let window = format!("={PROJECT}:={PROJECT}/1");
    if srv.ctl(&["display-message", "-p", "-t", &window, "#{pane_pb_progress}"]).trim().is_empty() {
        eprintln!("skipped: this tmux does not read OSC 9;4");
        p.kill("t1");
        return;
    }
    // The typed line echoes `\033` as text: only tmux's re-emission is ESC.
    run(&p, "t1", "printf '\\033]9;4;1;40\\007'; echo set-$((2*4))");
    assert!(saw(&rec, "t1", gen, "set-8"), "{:?}", output(&rec, "t1", gen));
    assert!(saw(&rec, "t1", gen, "\x1b]9;4;1;40"), "no progress: {:?}", output(&rec, "t1", gen));
    run(&p, "t1", "printf '\\033]9;4;0\\007'; echo clear-$((3*4))");
    assert!(saw(&rec, "t1", gen, "clear-12"), "{:?}", output(&rec, "t1", gen));
    assert!(saw(&rec, "t1", gen, "\x1b]9;4;0"), "no clear: {:?}", output(&rec, "t1", gen));
    p.kill("t1");
}

/// Shell integration (Spaces #32): a NEW window's shell starts integrated,
/// and its OSC 133 / OSC 7 reach the pty through tmux (wrapped in
/// passthrough by the scripts). zsh, so skipped where there is none.
#[test]
fn a_new_tmux_window_runs_the_integrated_shell() {
    let Some(zsh) = ["/bin/zsh", "/usr/bin/zsh"].into_iter().find(|p| Path::new(p).is_file()) else {
        eprintln!("skipped: zsh is not installed");
        return;
    };
    let srv = Server::new("integrated");
    std::fs::write(srv.home.join(".zshrc"), "PS1='zsh$ '\necho rc-ran-$((40+2))\n").unwrap();
    let scripts = TempDir::new("si-tmux");
    let (p, rec) = ptys(Some(&srv));
    let home = srv.home.path().to_string_lossy().into_owned();
    let integrated = |id: &str| SpawnPty {
        shell: Some(zsh.into()),
        env: vec![("HOME".into(), home.clone())],
        integration: Some(scripts.path().to_path_buf()),
        ..req(id, pane("hut_sh_si"))
    };
    let gen = p.spawn(integrated("t1")).unwrap();
    assert!(saw(&rec, "t1", gen, "rc-ran-42"), "the user's .zshrc didn't run: {:?}", output(&rec, "t1", gen));
    // The first prompt is drawn before the client attaches (new-session
    // -d), and a passthrough with no client to pass to is dropped: the
    // marks are looked for from the next prompt on.
    run(&p, "t1", "echo ready-$((1+1))");
    assert!(saw(&rec, "t1", gen, "ready-2"), "{:?}", output(&rec, "t1", gen));
    assert!(saw(&rec, "t1", gen, "\x1b]133;A\x07"), "no OSC 133;A: {:?}", output(&rec, "t1", gen));
    assert!(saw(&rec, "t1", gen, "\x1b]7;file://"), "no OSC 7: {:?}", output(&rec, "t1", gen));
    run(&p, "t1", "false");
    assert!(saw(&rec, "t1", gen, "\x1b]133;D;1\x07"), "{:?}", output(&rec, "t1", gen));

    // A pane whose window is already there keeps the shell it has: one
    // started without integration stays without it on a reattach that asks.
    let plain = SpawnPty {
        shell: Some(zsh.into()),
        env: vec![("HOME".into(), home.clone())],
        ..req("t2", pane("hut_sh_plain"))
    };
    let gen2 = p.spawn(plain).unwrap();
    assert!(saw(&rec, "t2", gen2, "rc-ran-42"), "{:?}", output(&rec, "t2", gen2));
    p.kill("t2");
    let gen2 = p.spawn(SpawnPty { tmux: pane("hut_sh_plain"), ..integrated("t2") }).unwrap();
    run(&p, "t2", "echo again-$((2+2))");
    assert!(saw(&rec, "t2", gen2, "again-4"), "{:?}", output(&rec, "t2", gen2));
    assert!(!output(&rec, "t2", gen2).contains("133;"), "{:?}", output(&rec, "t2", gen2));
    p.kill("t1");
    p.kill("t2");
}

/// Launched from Finder, term.hut has no locale, and tmux without one
/// prints the tab in a `-F` format as `_` — the first pane then failed with
/// `tmux new-window printed "@24_3\n"`.
#[test]
fn a_tmux_pane_opens_without_a_locale() {
    fn no_locale(mut cmd: Command) -> Command {
        for k in ["LANG", "LC_ALL", "LC_CTYPE"] {
            cmd.env_remove(k);
        }
        cmd
    }
    let srv = Server::new("nolocale");
    support::isolate();
    let rec = Recorder::new();
    let tmux = Tmux::at(tmux_bin(), &srv.socket, srv.home.path(), no_locale);
    let p = Ptys::new(Some(tmux), rec.sink());
    let gen = p.spawn(req("t1", pane("hut_sh_a"))).unwrap();
    run(&p, "t1", "echo no-locale-$((6*7))");
    assert!(saw(&rec, "t1", gen, "no-locale-42"), "{:?}", output(&rec, "t1", gen));
    assert_eq!(srv.windows(), [format!("{PROJECT}/1")]);
    p.kill("t1");
}

/// Two panes of one project are two windows in one session, each shown by
/// its own client session.
#[test]
fn two_panes_share_the_project_session() {
    let srv = Server::new("two");
    let (p, rec) = ptys(Some(&srv));
    let g1 = p.spawn(req("t1", pane("hut_sh_a"))).unwrap();
    let g2 = p.spawn(req("t2", pane("hut_sh_b"))).unwrap();
    run(&p, "t1", "echo one-$((1+0))");
    run(&p, "t2", "echo two-$((1+1))");
    assert!(saw(&rec, "t1", g1, "one-1"));
    assert!(saw(&rec, "t2", g2, "two-2"));
    assert!(!output(&rec, "t1", g1).contains("two-2"), "t2's shell painted into t1");
    assert_eq!(srv.windows(), [format!("{PROJECT}/1"), format!("{PROJECT}/2")]);
    assert_eq!(srv.idents(), ["hut_sh_a", "hut_sh_b"]);
    assert_eq!(
        srv.sessions(),
        [format!("{PROJECT} {PROJECT}"), format!("{PROJECT}/1 {PROJECT}"), format!("{PROJECT}/2 {PROJECT}")]
    );
    p.kill("t1");
    p.kill("t2");
}

/// The server runs our generated config (never ~/.tmux.conf), written under
/// the given home, and the shells inside get that home.
#[test]
fn the_server_uses_the_generated_config_and_home() {
    let srv = Server::new("conf");
    let (p, rec) = ptys(Some(&srv));
    let gen = p.spawn(req("t1", pane("hut_sh_a"))).unwrap();
    let conf = std::fs::read_to_string(srv.home.join(".term-hut/tmux.conf")).expect("no generated config");
    assert!(conf.contains("set-hook -g pane-died"), "{conf}");
    assert!(conf.contains("source-file -q ~/.term-hut/tmux.local.conf"), "{conf}");
    assert_eq!(srv.ctl(&["show-options", "-g", "-v", "history-limit"]).trim(), "200000");
    run(&p, "t1", "echo \"home:$HOME:$((2*3))\"");
    assert!(
        saw(&rec, "t1", gen, &format!("home:{}:6", srv.home.path().display())),
        "{:?}",
        output(&rec, "t1", gen)
    );
    p.kill("t1");
}

/// Scrollback belongs to the outer terminal: the client never switches it
/// to the alternate screen, scrolls it with line feeds (never SU, which
/// xterm.js does not keep), leaves the mouse alone at a shell prompt, and
/// tmux's own exact history is readable through `capture`.
#[test]
fn a_tmux_pane_scrolls_into_the_outer_scrollback() {
    let srv = Server::new("scroll");
    let (p, rec) = ptys(Some(&srv));
    let gen = p.spawn(req("t1", pane("hut_sh_a"))).unwrap();
    run(&p, "t1", "seq 1 60; echo done-$((6*7))");
    assert!(saw(&rec, "t1", gen, "done-42"), "{:?}", output(&rec, "t1", gen));
    let out = output(&rec, "t1", gen);
    assert!(!out.contains("\x1b[?1049h") && !out.contains("\x1b[?47h"), "switched screens: {out:?}");
    let su = out.match_indices("\x1b[").any(|(i, _)| {
        let rest = &out[i + 2..];
        let digits = rest.chars().take_while(char::is_ascii_digit).count();
        digits > 0 && rest[digits..].starts_with('S')
    });
    assert!(!su, "scrolled with SU: {out:?}");
    assert!(!out.contains("\x1b[?1000h"), "asked for the mouse at a prompt: {out:?}");
    assert_eq!(srv.ctl(&["show-options", "-g", "-v", "mouse"]).trim(), "off");
    let text = srv.tmux().capture("hut_sh_a", None).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    for n in 1..=60 {
        assert!(lines.contains(&n.to_string().as_str()), "{n} missing from {text:?}");
    }
    // Bounded: the screen and the last 5 lines above it, not the whole
    // history — "1" scrolled off long before.
    let few = srv.tmux().capture("hut_sh_a", Some(5)).unwrap();
    let few_lines: Vec<&str> = few.lines().collect();
    assert!(few_lines.contains(&"60"), "{few:?}");
    assert!(!few_lines.contains(&"1"), "{few:?}");
    assert!(few_lines.len() < lines.len(), "{few:?}");
    // Past what tmux keeps is all of it.
    assert_eq!(srv.tmux().capture("hut_sh_a", Some(u32::MAX)).unwrap(), text);
    assert!(srv.tmux().capture("hut_sh_nope", None).is_err());
    p.kill("t1");
}

#[test]
fn a_capture_reads_a_bounded_slice_of_history() {
    use hut_core::pty::{capture_start, HISTORY_LIMIT};
    assert_eq!(capture_start(None), "-");
    assert_eq!(capture_start(Some(0)), "-0");
    assert_eq!(capture_start(Some(1200)), "-1200");
    assert_eq!(capture_start(Some(HISTORY_LIMIT)), "-");
    assert_eq!(capture_start(Some(u32::MAX)), "-");
}

/// The window starts in `cwd`, and the pane's env reaches the shell.
#[test]
fn a_pane_gets_its_cwd_and_env() {
    let srv = Server::new("env");
    let t = TempDir::new("pty-pane-cwd");
    let (p, rec) = ptys(Some(&srv));
    let mut r = req("t1", pane("hut_sh_a"));
    r.cwd = Some(t.path().to_string_lossy().into_owned());
    r.env = vec![("HUT_PANE_VAR".into(), "carried".into())];
    let gen = p.spawn(r).unwrap();
    run(&p, "t1", "echo \"pane:$(pwd -P):$HUT_PANE_VAR:$((7+1))\"");
    assert!(
        saw(&rec, "t1", gen, &format!("pane:{}:carried:8", t.path().display())),
        "{:?}",
        output(&rec, "t1", gen)
    );
    p.kill("t1");
}

/// A resize of the client resizes the pane's window.
#[test]
fn a_resize_reaches_the_window() {
    let srv = Server::new("resize");
    let (p, rec) = ptys(Some(&srv));
    let gen = p.spawn(req("t1", pane("hut_sh_a"))).unwrap();
    run(&p, "t1", "echo up-$((1+2))");
    assert!(saw(&rec, "t1", gen, "up-3"));
    p.resize("t1", 100, 30).unwrap();
    let target = format!("={PROJECT}:={PROJECT}/1");
    assert!(
        eventually(WAIT, || srv.ctl(&["display-message", "-p", "-t", &target, "#{window_width}"]).trim()
            == "100"),
        "window width is {}",
        srv.ctl(&["display-message", "-p", "-t", &target, "#{window_width}"])
    );
    p.kill("t1");
}

/// Killing the terminal hangs up the client, not the shell: the window
/// stays, and a re-attach finds the same shell (its variable still set).
#[test]
fn the_shell_outlives_its_pty() {
    let srv = Server::new("outlive");
    let (p, rec) = ptys(Some(&srv));
    let g1 = p.spawn(req("t1", pane("hut_sh_a"))).unwrap();
    run(&p, "t1", "HUT_MARK=kept; echo set-$((4+4))");
    assert!(saw(&rec, "t1", g1, "set-8"));
    p.kill("t1");
    assert!(exited(&rec, "t1", g1), "the client never exited");
    assert_eq!(srv.idents(), ["hut_sh_a"], "the window went with the client");

    let g2 = p.spawn(req("t1", pane("hut_sh_a"))).unwrap();
    run(&p, "t1", "echo \"mark:$HUT_MARK:$((4+5))\"");
    assert!(saw(&rec, "t1", g2, "mark:kept:9"), "{:?}", output(&rec, "t1", g2));
    p.kill("t1");
}

/// The Shell sessions panel's list: each pane once, with its project, a pid
/// and an attached client while its pty is up; stopping one by identity
/// ends its client (the tab sees an exit, not a lost link) and takes it off
/// the list, leaving the other running.
#[test]
fn sessions_lists_each_pane_and_kill_stops_one() {
    let srv = Server::new("sessions");
    assert_eq!(srv.tmux().sessions().unwrap(), [], "no server is an empty list");
    let (p, rec) = ptys(Some(&srv));
    let g1 = p.spawn(req("t1", pane("hut_sh_a"))).unwrap();
    let g2 = p.spawn(req("t2", pane("hut_sh_b"))).unwrap();
    run(&p, "t1", "echo one-$((1+0))");
    run(&p, "t2", "echo two-$((1+1))");
    assert!(saw(&rec, "t1", g1, "one-1"));
    assert!(saw(&rec, "t2", g2, "two-2"));
    let list = srv.tmux().sessions().unwrap();
    let names: Vec<&str> = list.iter().map(|s| s.session.as_str()).collect();
    assert_eq!(names, ["hut_sh_a", "hut_sh_b"]);
    for s in &list {
        assert_eq!(s.project, PROJECT);
        assert!(s.pid.is_some() && s.activity.is_some() && !s.dead, "{s:?}");
        assert_eq!(s.clients, 1, "{s:?}");
    }

    srv.tmux().kill(&["hut_sh_a".to_string()]).unwrap();
    assert!(exited(&rec, "t1", g1), "the stopped pane's client never exited");
    let rest: Vec<String> = srv.tmux().sessions().unwrap().into_iter().map(|s| s.session).collect();
    assert_eq!(rest, ["hut_sh_b"]);
    p.kill("t2");
}

/// The shell outlives the process that spawned it: a child test process
/// spawns a pane and exits without cleaning up; the window is still there,
/// its shell alive, and a re-attach from here finds its variable.
#[test]
fn the_shell_outlives_its_owner_process() {
    let srv = Server::new("owner");
    let out = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "owner_process_helper", "--ignored", "--nocapture", "--test-threads=1"])
        .env("HUT_PTY_HELPER_SOCKET", &srv.socket)
        .env("HUT_PTY_HELPER_HOME", srv.home.path())
        .output()
        .unwrap();
    assert!(
        String::from_utf8_lossy(&out.stdout).contains("HELPER_READY"),
        "helper failed: {}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(srv.idents(), ["hut_sh_owned"], "the window died with its owner");
    let listing = srv.tmux().list().unwrap();
    assert!(listing.lines().any(|l| l.contains("\thut_sh_owned\t") && l.split('\t').nth(3) == Some("0")),
        "the shell died with its owner: {listing:?}");

    let (p, rec) = ptys(Some(&srv));
    let gen = p.spawn(req("t1", pane("hut_sh_owned"))).unwrap();
    run(&p, "t1", "echo \"owned:$HUT_OWNED:$((9+1))\"");
    assert!(saw(&rec, "t1", gen, "owned:by-helper:10"), "{:?}", output(&rec, "t1", gen));
    p.kill("t1");
}

/// The child half of `the_shell_outlives_its_owner_process`: only does
/// anything when that test runs it.
#[test]
#[ignore = "run by the_shell_outlives_its_owner_process"]
fn owner_process_helper() {
    let (Some(socket), Some(home)) =
        (std::env::var_os("HUT_PTY_HELPER_SOCKET"), std::env::var_os("HUT_PTY_HELPER_HOME"))
    else {
        return;
    };
    let rec = Recorder::new();
    let p = Ptys::new(Some(Server::adopt(&socket.to_string_lossy(), Path::new(&home))), rec.sink());
    let gen = p.spawn(req("h1", pane("hut_sh_owned"))).unwrap();
    run(&p, "h1", "HUT_OWNED=by-helper; echo ready-$((3+3))");
    assert!(saw(&rec, "h1", gen, "ready-6"), "{:?}", output(&rec, "h1", gen));
    println!("HELPER_READY");
    // Exit without dropping anything: the owner just goes away.
    std::process::exit(0);
}

/// A shell that exits in its pane takes its window and client session with
/// it (the config's pane-died hook), and the terminal reports the exit.
#[test]
fn an_exited_pane_removes_its_window() {
    let srv = Server::new("paneexit");
    let (p, rec) = ptys(Some(&srv));
    let keep = p.spawn(req("t0", pane("hut_sh_keep"))).unwrap();
    let gen = p.spawn(req("t1", pane("hut_sh_a"))).unwrap();
    run(&p, "t0", "echo keep-$((1+1))");
    assert!(saw(&rec, "t0", keep, "keep-2"));
    // Wait for t1's shell too: on a slow runner an `exit` typed before the
    // tmux client has attached never reaches the shell.
    run(&p, "t1", "echo a-$((2+2))");
    assert!(saw(&rec, "t1", gen, "a-4"), "{:?}", output(&rec, "t1", gen));
    run(&p, "t1", "exit");
    // Failed once on the Linux runner (run 415) and not since, there or in
    // a repro: say where the pane, its window and its client got to.
    assert!(
        exited(&rec, "t1", gen),
        "no exit event; windows {:?}, sessions {:?}, panes {:?}, output {:?}",
        srv.idents(),
        srv.sessions(),
        srv.tmux().list(),
        output(&rec, "t1", gen)
    );
    assert!(
        eventually(WAIT, || srv.idents() == ["hut_sh_keep"]),
        "windows left: {:?}",
        srv.idents()
    );
    assert_eq!(srv.sessions(), [format!("{PROJECT} {PROJECT}"), format!("{PROJECT}/1 {PROJECT}")]);
    p.kill("t0");
}

/// `kill` removes named panes' windows and client sessions, but only in
/// the `hut_` namespace: a window the user opened in a project session is
/// theirs.
#[test]
fn kill_touches_only_the_hut_namespace() {
    let srv = Server::new("kill");
    let (p, rec) = ptys(Some(&srv));
    let gen = p.spawn(req("t1", pane("hut_sh_a"))).unwrap();
    run(&p, "t1", "echo k-$((2+5))");
    assert!(saw(&rec, "t1", gen, "k-7"));
    srv.ctl(&["new-window", "-d", "-t", &format!("={PROJECT}:"), "-n", "mine"]);
    assert_eq!(srv.windows(), [format!("{PROJECT}/1"), "mine".to_string()]);

    let tmux = srv.tmux();
    tmux.kill(&["mine".to_string(), "hut_sh_a".to_string(), "hut_sh_gone".to_string()]).unwrap();
    assert!(exited(&rec, "t1", gen), "the killed pane's client didn't exit");
    assert!(eventually(WAIT, || srv.windows() == ["mine"]), "windows: {:?}", srv.windows());
    assert_eq!(srv.sessions(), [format!("{PROJECT} {PROJECT}")]);
    p.kill("t1");
}

/// A window from before `@hut` — named by its identity, shown by a client
/// session of the same name — is adopted on its next attach: tagged,
/// renamed after its place in the project, its client session renamed to
/// match, and the same shell found inside. `kill` still finds one that
/// was never re-attached.
#[test]
fn a_window_from_before_the_rename_is_adopted() {
    let srv = Server::new("legacy");
    let tmux = srv.tmux();
    // Start the server on our config, then lay out two panes the old way.
    let (p, rec) = ptys(Some(&srv));
    let g0 = p.spawn(req("t0", pane("hut_sh_new"))).unwrap();
    run(&p, "t0", "echo new-$((1+1))");
    assert!(saw(&rec, "t0", g0, "new-2"));
    for old in ["hut_sh_old", "hut_sh_stale"] {
        srv.ctl(&["new-window", "-d", "-t", &format!("={PROJECT}:"), "-n", old]);
        srv.ctl(&["new-session", "-d", "-s", old, "-t", &format!("={PROJECT}")]);
    }
    srv.ctl(&["send-keys", "-t", &format!("={PROJECT}:=hut_sh_old"), "HUT_MARK=old", "Enter"]);
    assert_eq!(srv.idents(), ["hut_sh_new", "-", "-"]);

    let g1 = p.spawn(req("t1", pane("hut_sh_old"))).unwrap();
    run(&p, "t1", "echo \"mark:$HUT_MARK:$((2+2))\"");
    assert!(saw(&rec, "t1", g1, "mark:old:4"), "{:?}", output(&rec, "t1", g1));
    assert_eq!(srv.windows(), [format!("{PROJECT}/1"), format!("{PROJECT}/2"), "hut_sh_stale".to_string()]);
    assert!(srv.sessions().contains(&format!("{PROJECT}/2 {PROJECT}")), "{:?}", srv.sessions());
    assert!(!srv.sessions().iter().any(|s| s.starts_with("hut_sh_old ")), "{:?}", srv.sessions());

    tmux.kill(&["hut_sh_stale".to_string()]).unwrap();
    assert!(eventually(WAIT, || srv.idents() == ["hut_sh_new", "hut_sh_old"]), "{:?}", srv.idents());
    assert!(!srv.sessions().iter().any(|s| s.starts_with("hut_sh_stale ")), "{:?}", srv.sessions());
    p.kill("t0");
    p.kill("t1");
}

/// A client session name already taken (a client whose window went without
/// its hook) is left alone: the pane's client keeps its identity name
/// instead, and its window is still the one it attaches to.
#[test]
fn a_taken_client_name_falls_back_to_the_identity() {
    let srv = Server::new("taken");
    let (p, rec) = ptys(Some(&srv));
    let g0 = p.spawn(req("t0", pane("hut_sh_a"))).unwrap();
    run(&p, "t0", "echo a-$((1+1))");
    assert!(saw(&rec, "t0", g0, "a-2"));
    srv.ctl(&["new-session", "-d", "-s", &format!("{PROJECT}/2"), "-t", &format!("={PROJECT}")]);
    let g1 = p.spawn(req("t1", pane("hut_sh_b"))).unwrap();
    run(&p, "t1", "echo b-$((2+2))");
    assert!(saw(&rec, "t1", g1, "b-4"));
    assert!(srv.sessions().contains(&format!("hut_sh_b {PROJECT}")), "{:?}", srv.sessions());
    assert_eq!(
        srv.ctl(&["display-message", "-p", "-t", "=hut_sh_b:", "#{@hut}"]).trim(),
        "hut_sh_b",
        "the client shows another pane's window"
    );
    p.kill("t0");
    p.kill("t1");
}

/// Names become argv: anything outside the pane (`hut_…`) and project
/// shapes is refused before tmux runs.
#[test]
fn bad_names_are_refused() {
    let srv = Server::new("names");
    let (p, _rec) = ptys(Some(&srv));
    let e = p.spawn(req("t1", pane("dev"))).unwrap_err();
    assert_eq!(e.to_string(), "bad session name: dev");
    let e = p
        .spawn(req("t1", Some(TmuxPane { project: "term.hut".into(), session: "hut_sh_a".into() })))
        .unwrap_err();
    assert_eq!(e.to_string(), "bad project name: term.hut");
    let e = p
        .spawn(req("t1", Some(TmuxPane { project: "hut_x".into(), session: "hut_sh_a".into() })))
        .unwrap_err();
    assert_eq!(e.to_string(), "bad project name: hut_x");
    assert!(srv.windows().is_empty(), "a refused spawn reached tmux");
}

/// With no server running, the listing is empty and a kill is a no-op.
#[test]
fn no_server_is_an_empty_listing() {
    let srv = Server::new("empty");
    let tmux = srv.tmux();
    assert_eq!(tmux.list().unwrap(), "");
    tmux.kill(&["hut_sh_a".to_string()]).unwrap();
}

/// Output bytes are raw: a UTF-8 character split across reads arrives
/// whole once the payloads are joined.
#[test]
fn output_is_raw_bytes() {
    let (p, rec) = ptys(None);
    let gen = p.spawn(req("t1", None)).unwrap();
    run(&p, "t1", "printf '\\342\\234\\223 ok-%s\\n' $((8*8))");
    assert!(saw(&rec, "t1", gen, "✓ ok-64"), "{:?}", output(&rec, "t1", gen));
    let any: Vec<Value> = rec.named("pty://output/t1");
    assert!(any.iter().all(|p| p["bytes"].is_array()));
    p.kill("t1");
}

// --- hanging up -----------------------------------------------------------------

/// Hanging up a pane's client never types into the pane. Dropping the pty's
/// writer sends `\n` and VEOF (portable-pty's Drop) unless it is disarmed,
/// and a tmux client that hasn't acted on its SIGHUP yet forwards them as
/// C-j C-d: the shell exits, and with it the window and (exit-empty) the
/// server. It's a race, so it takes a few rounds to show: every one must
/// find the same shell.
#[test]
fn hanging_up_never_types_into_the_pane() {
    let srv = Server::new("noeof");
    let (p, rec) = ptys(Some(&srv));
    let g = p.spawn(req("t1", pane("hut_sh_eof"))).unwrap();
    run(&p, "t1", "HUT_MARK=kept; echo set-$((4+4))");
    assert!(saw(&rec, "t1", g, "set-8"));
    for n in 0..40u32 {
        p.kill("t1");
        let g = p.spawn(req("t1", pane("hut_sh_eof"))).unwrap_or_else(|e| panic!("round {n}: {e}"));
        run(&p, "t1", &format!("echo \"mark-{n}:$HUT_MARK:$(({n}+100))\""));
        let want = format!("mark-{n}:kept:{}", n + 100);
        assert!(saw(&rec, "t1", g, &want), "round {n}: {:?}", output(&rec, "t1", g));
    }
    p.kill("t1");
}

/// Dropping every terminal at once (the owner shutting down) leaves every
/// pane's shell alive, for the same reason.
#[test]
fn dropping_the_terminals_leaves_the_shells() {
    let srv = Server::new("dropall");
    for n in 0..6u32 {
        let (p, rec) = ptys(Some(&srv));
        let ga = p.spawn(req("a", pane("hut_sh_da"))).unwrap_or_else(|e| panic!("round {n}: {e}"));
        let gb = p.spawn(req("b", pane("hut_sh_db"))).unwrap_or_else(|e| panic!("round {n}: {e}"));
        if n == 0 {
            run(&p, "a", "HUT_MARK=a-kept");
            run(&p, "b", "HUT_MARK=b-kept");
        }
        run(&p, "a", &format!("echo \"da-{n}:$HUT_MARK:$(({n}+200))\""));
        run(&p, "b", &format!("echo \"db-{n}:$HUT_MARK:$(({n}+300))\""));
        assert!(saw(&rec, "a", ga, &format!("da-{n}:a-kept:{}", n + 200)), "round {n}: {:?}", output(&rec, "a", ga));
        assert!(saw(&rec, "b", gb, &format!("db-{n}:b-kept:{}", n + 300)), "round {n}: {:?}", output(&rec, "b", gb));
        drop(p);
    }
    assert_eq!(srv.idents(), ["hut_sh_da", "hut_sh_db"]);
}

/// A foreground job that ignores SIGHUP and SIGTERM (a stuck TUI) does not
/// outlive its terminal: it is escalated to SIGKILL even after the shell in
/// front of it has gone, and the terminal then reports its exit.
#[test]
fn a_foreground_job_that_ignores_hangup_is_killed() {
    let (p, rec) = ptys(None);
    let gen = p.spawn(req("t1", None)).unwrap();
    run(&p, "t1", "sh -c 'trap \"\" HUP TERM; echo \"fgpid-$$-x\"; exec sleep 60'");
    // The echo of the typed line has `$$`, only the job's output has digits.
    let pid_of = || {
        output(&rec, "t1", gen)
            .split("fgpid-")
            .skip(1)
            .find_map(|rest| rest.split_once("-x").and_then(|(n, _)| n.parse::<u32>().ok()))
    };
    assert!(eventually(WAIT, || pid_of().is_some()), "no pid: {:?}", output(&rec, "t1", gen));
    let pid = pid_of().unwrap();
    std::thread::sleep(Duration::from_millis(200));
    p.kill("t1");
    let gone = eventually(Duration::from_secs(10), || !support::alive(pid));
    if !gone {
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    }
    assert!(gone, "the foreground job {pid} outlived its terminal");
    assert!(exited(&rec, "t1", gen), "no exit event");
}

/// Concurrent first spawns each write the config: every write succeeds and
/// the file is always whole.
#[test]
fn concurrent_config_writes_all_succeed() {
    let home = TempDir::new("pty-conf");
    let want = hut_core::pty::render_conf(&Default::default(), "/usr/bin/tmux", "3.4");
    let barrier = Arc::new(std::sync::Barrier::new(16));
    let threads: Vec<_> = (0..16)
        .map(|_| {
            let home = home.path().to_path_buf();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                (0..20)
                    .map(|_| hut_core::pty::write_conf(&home, &Default::default(), "/usr/bin/tmux", "3.4"))
                    .find_map(|r| r.err())
            })
        })
        .collect();
    for t in threads {
        if let Some(e) = t.join().unwrap() {
            panic!("a concurrent write failed: {e}");
        }
    }
    let conf = hut_core::pty::conf_path(home.path());
    assert_eq!(std::fs::read_to_string(&conf).unwrap(), want);
    let dir: Vec<_> = std::fs::read_dir(conf.parent().unwrap()).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(dir, ["tmux.conf"], "temp files left behind");
}
