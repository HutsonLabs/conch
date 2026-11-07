//! hut-core pty (plan Phase 6, T6.3): plain login shells on this machine's
//! ptys, with the app's hangup behavior. The shell is `/bin/sh` so the
//! output doesn't depend on anyone's zsh setup.

mod support;

use std::sync::Arc;
use std::time::Duration;

use hut_core::pty::{Ptys, SpawnPty};
use serde_json::Value;

use support::{eventually, Recorder, TempDir};

const WAIT: Duration = Duration::from_secs(10);

fn ptys() -> (Ptys, Arc<Recorder>) {
    // Plain shells are login shells of this process's $HOME: make it a
    // temp one before any starts.
    support::isolate();
    let rec = Recorder::new();
    (Ptys::new(rec.sink()), rec)
}

fn req(term_id: &str) -> SpawnPty {
    SpawnPty {
        term_id: term_id.into(),
        cwd: None,
        cols: 80,
        rows: 24,
        shell: Some("/bin/sh".into()),
        env: vec![],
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

/// A login shell on the pty. Input goes in, output comes out
/// as `pty://output/<id>` { gen, bytes }, and a kill ends in
/// `pty://exit/<id>` { gen }.
#[test]
fn a_plain_shell_runs_and_exits() {
    let (p, rec) = ptys();
    let gen = p.spawn(req("t1")).unwrap();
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
    let (p, rec) = ptys();
    let mut r = req("t1");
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
    let (p, rec) = ptys();
    let gen = p.spawn(req("t1")).unwrap();
    p.resize("t1", 100, 30).unwrap();
    run(&p, "t1", "echo \"size:$(stty size):$((2+2))\"");
    assert!(saw(&rec, "t1", gen, "size:30 100:4"), "{:?}", output(&rec, "t1", gen));
    p.kill("t1");
}

/// A shell that exits on its own ends in an exit event too.
#[test]
fn a_shell_that_exits_reports_it() {
    let (p, rec) = ptys();
    let gen = p.spawn(req("t1")).unwrap();
    run(&p, "t1", "exit");
    assert!(exited(&rec, "t1", gen), "no exit event");
}

/// Spawning over a live id replaces it: a new, larger generation, and the
/// old shell's exit event carries the old one.
#[test]
fn a_respawn_replaces_the_terminal() {
    let (p, rec) = ptys();
    let g1 = p.spawn(req("t1")).unwrap();
    let g2 = p.spawn(req("t1")).unwrap();
    assert!(g2 > g1);
    assert!(exited(&rec, "t1", g1), "the replaced shell never exited");
    run(&p, "t1", "echo second-$((3*3))");
    assert!(saw(&rec, "t1", g2, "second-9"), "{:?}", output(&rec, "t1", g2));
    p.kill("t1");
}

/// An unknown id: write and resize are "no pty session", kill is a no-op.
#[test]
fn unknown_terminals() {
    let (p, _rec) = ptys();
    assert_eq!(p.write("nope", b"x").unwrap_err().to_string(), "no pty session");
    assert_eq!(p.resize("nope", 80, 24).unwrap_err().to_string(), "no pty session");
    p.kill("nope");
}

/// Output bytes are raw: a UTF-8 character split across reads arrives
/// whole once the payloads are joined.
#[test]
fn output_is_raw_bytes() {
    let (p, rec) = ptys();
    let gen = p.spawn(req("t1")).unwrap();
    run(&p, "t1", "printf '\\342\\234\\223 ok-%s\\n' $((8*8))");
    assert!(saw(&rec, "t1", gen, "✓ ok-64"), "{:?}", output(&rec, "t1", gen));
    let any: Vec<Value> = rec.named("pty://output/t1");
    assert!(any.iter().all(|p| p["bytes"].is_array()));
    p.kill("t1");
}

// --- hanging up -----------------------------------------------------------------

/// A foreground job that ignores SIGHUP and SIGTERM (a stuck TUI) does not
/// outlive its terminal: it is escalated to SIGKILL even after the shell in
/// front of it has gone, and the terminal then reports its exit.
#[test]
fn a_foreground_job_that_ignores_hangup_is_killed() {
    let (p, rec) = ptys();
    let gen = p.spawn(req("t1")).unwrap();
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
