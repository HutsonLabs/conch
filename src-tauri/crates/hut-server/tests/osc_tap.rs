//! Spaces #35: OSC 9/777/99 messages reach the tab through tmux, by way of
//! the pane's tap (hut_core::osc_tap) — `hut-server osc-tap`, the binary a
//! remote pane's window runs — and the link the daemon keeps to it.
//!
//! The delivery test runs hut-core's own tmux pane (`Ptys` on a `Tmux` with
//! this crate's binary as the tap) on a scratch socket and home, the way
//! hut-core's pty suite does, and reads what the pane's attached client
//! prints: that is the stream the tab parses. Skipped without tmux.

mod support;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use hut_core::pty::{Ptys, SpawnPty, Tmux, TmuxPane};
use serde_json::Value;

use support::*;

const PROJECT: &str = "tap-proj";

/// Each terminal's event name and the output collected for it.
type Outputs = Arc<Mutex<Vec<(String, Arc<Output>)>>>;

/// Every `pty://output/<id>` payload's bytes, in order.
#[derive(Default)]
struct Output(Mutex<Vec<u8>>);

impl Output {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }

    fn wait_for(&self, needle: &str) -> bool {
        let end = Instant::now() + WAIT;
        while Instant::now() < end {
            if self.text().contains(needle) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        false
    }
}

/// A tmux server on a socket nobody else uses, killed (socket file and all)
/// when dropped.
struct Server {
    bin: PathBuf,
    socket: String,
}

impl Server {
    fn ctl(&self, args: &[&str]) -> String {
        let out = Command::new(&self.bin).arg("-L").arg(&self.socket).args(args).env_remove("TMUX").output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let path = PathBuf::from(self.ctl(&["display-message", "-p", "#{socket_path}"]));
        let _ = Command::new(&self.bin).args(["-L", &self.socket, "kill-server"]).output();
        if path.is_absolute() {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn spawn(p: &Ptys, home: &Path, term_id: &str, session: &str) -> u64 {
    p.spawn(SpawnPty {
        term_id: term_id.into(),
        cwd: Some(home.to_string_lossy().into_owned()),
        cols: 80,
        rows: 24,
        shell: Some("/bin/sh".into()),
        env: vec![],
        tmux: Some(TmuxPane { project: PROJECT.into(), session: session.into() }),
        integration: None,
    })
    .unwrap()
}

/// A pane printing OSC 777 (which tmux drops) yields exactly one copy of it
/// on that pane's client and none on its neighbour's; a message the program
/// wrapped itself arrives once too (in band, not again from the tap); and a
/// second attach of the same window leaves its one tap in place.
#[test]
fn a_pane_message_reaches_its_own_client_once() {
    let Some(bin) = hut_core::pty::find_tmux(None) else {
        eprintln!("skipped: tmux is not installed");
        return;
    };
    let home = Home::new();
    let srv = Server { bin, socket: format!("huttap-{}", std::process::id()) };
    let outputs: Outputs = Arc::default();
    let out_for = |id: &str| {
        let o = Arc::new(Output::default());
        outputs.lock().unwrap().push((format!("pty://output/{id}"), o.clone()));
        o
    };
    let (a, b) = (out_for("t1"), out_for("t2"));
    let sink_outputs = outputs.clone();
    let sink = move |name: &str, payload: Value| {
        for (event, o) in sink_outputs.lock().unwrap().iter() {
            if event == name {
                let bytes = payload["bytes"].as_array().unwrap().iter().map(|b| b.as_u64().unwrap() as u8);
                o.0.lock().unwrap().extend(bytes);
            }
        }
    };
    let tmux = Tmux::new(&srv.socket, home.path()).unwrap().with_tap(PathBuf::from(BIN));
    let p = Ptys::new(Some(tmux), Arc::new(sink));
    spawn(&p, home.path(), "t1", "hut_sh_tap");
    spawn(&p, home.path(), "t2", "hut_sh_other");
    p.write("t1", b"echo up-$((3*3))\n").unwrap();
    assert!(a.wait_for("up-9"), "{:?}", a.text());
    let window = format!("={PROJECT}:={PROJECT}/1");
    assert_eq!(srv.ctl(&["display-message", "-p", "-t", &window, "#{pane_pipe}"]), "1");

    // The typed line echoes `\033` as text: only a delivery is ESC.
    p.write("t1", b"printf '\\033]777;notify;Build;done\\007'; echo sent-$((2*4))\n").unwrap();
    assert!(a.wait_for("sent-8"), "{:?}", a.text());
    let msg = "\x1b]777;notify;Build;done\x07";
    assert!(a.wait_for(msg), "never delivered: {:?}", a.text());
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(a.text().matches(msg).count(), 1, "{:?}", a.text());
    assert!(!b.text().contains("777;notify"), "reached another pane: {:?}", b.text());

    // Wrapped by the program itself: in band once, not again from the tap.
    p.write("t1", b"printf '\\033Ptmux;\\033\\033]9;Wrapped\\007\\033\\\\'; echo wrapped-$((3*3))\n").unwrap();
    assert!(a.wait_for("wrapped-9"), "{:?}", a.text());
    assert!(a.wait_for("\x1b]9;Wrapped\x07"), "{:?}", a.text());
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(a.text().matches("\x1b]9;Wrapped\x07").count(), 1, "{:?}", a.text());

    // A re-attach keeps the one tap: still exactly one copy per message.
    spawn(&p, home.path(), "t1", "hut_sh_tap");
    p.write("t1", b"printf '\\033]99;i=1;hi\\033\\\\'; echo again-$((5*5))\n").unwrap();
    assert!(a.wait_for("again-25"), "{:?}", a.text());
    assert!(a.wait_for("\x1b]99;i=1;hi\x1b\\"), "{:?}", a.text());
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(a.text().matches("\x1b]99;i=1;hi\x1b\\").count(), 1, "{:?}", a.text());
    p.kill("t1");
    p.kill("t2");
}

/// The daemon points ~/.term-hut/bin/hut-tap at its own binary as it
/// starts: the remote attach looks for the tap there.
#[test]
fn the_daemon_links_the_tap() {
    let home = Home::new();
    let p = home.run_paths("s");
    let mut daemon = home.spawn_run(&p);
    let _link = connect(&p);
    let link = home.path().join(hut_core::osc_tap::LINK);
    let end = Instant::now() + WAIT;
    while std::fs::read_link(&link).is_err() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(25));
    }
    let target = std::fs::read_link(&link).expect("no tap link");
    assert_eq!(target.canonicalize().unwrap(), Path::new(BIN).canonicalize().unwrap());
    let _ = daemon.kill();
    let _ = daemon.wait();
}
