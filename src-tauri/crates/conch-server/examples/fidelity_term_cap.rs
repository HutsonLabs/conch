//! The escape-fidelity harness's term-cap capture (scripts/fidelity, Spaces
//! #51): a fixture program in a real holder pane, read over the `term`
//! capability the way the app's remote::term `TermPane` reads it.
//!
//! The daemon's own `Terms` (src/term.rs) runs in-process, its event sink in
//! place of the session: `term.spawn` starts a real `conch-server hold` (this
//! binary re-execs `<conch-server> hold …`, since `Terms` starts holders from
//! `current_exe`), and every `term.*` request and pushed event goes through
//! JSON as it does on the wire. The pane is then shown as `TermPane::
//! attach_cap` does: `term.resize` to the tab, `term.snapshot` painted,
//! `term.attach` from the snapshot's seq, and each `term.output` painted from
//! the tab's rendered seq on (`take_output`: output below it dropped, a jump
//! past it, or a `term.gap`, a hole the app would repaint over with a
//! snapshot). Each painted piece is what the app emits on the tab's
//! `pty://output` and so what terminals.js hands xterm.
//!
//!   fidelity_term_cap <conch-server> <fixture.sh> <done-text>
//!
//! stdout, one JSON object per line: first `{"server": version}`, then
//! `{"chunk": [bytes]}` per paint (the snapshot first), `{"hole": text}` for
//! anything the app would have repainted over, then `{"end": true}` once
//! the shell has exited after `<done-text>` (or `{"end": false}`). Each stdin
//! line is hex bytes for the pane's input (`term.write`). The holder runs in
//! a scratch holders dir under /tmp, never the host's, and is gone, with the
//! dir, on the way out.

use std::io::{BufRead, Write as _};
use std::path::Path;
use std::process::{Command, ExitCode};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use hut_proto::term::{self, Gap, Output, Snapshot, Write};
use conch_server::holders::HoldersDir;
use conch_server::term::Terms;
use serde_json::{json, Value};

const PANE: &str = "hut_fidelity";
const HOLD_BIN_ENV: &str = "HUT_FIDELITY_HOLD_BIN";
const WAIT: Duration = Duration::from_secs(60);

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    // `Terms` starting a holder: the real one.
    if args.get(1).map(String::as_str) == Some("hold") {
        use std::os::unix::process::CommandExt;
        let bin = std::env::var(HOLD_BIN_ENV).unwrap_or_default();
        let e = Command::new(&bin).args(&args[1..]).exec();
        eprintln!("fidelity_term_cap: exec {bin}: {e}");
        return ExitCode::from(2);
    }
    let (Some(server), Some(fixture), Some(done)) = (args.get(1), args.get(2), args.get(3)) else {
        eprintln!("usage: fidelity_term_cap <conch-server> <fixture.sh> <done-text>");
        return ExitCode::from(2);
    };
    std::env::set_var(HOLD_BIN_ENV, server);
    let version = Command::new(server).arg("version").output().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    say(&json!({ "server": version.unwrap_or_default() }));

    // Under /tmp: the holder's socket path must stay short.
    let scratch = tempdir();
    let dir = HoldersDir::at(scratch.join("holders"));
    let ok = run(&dir, &scratch, fixture, done.as_bytes());

    // Leave nothing behind: stop the holder (it lingers after its shell
    // exits) and wait until it is gone.
    let terms = Terms::new(dir.clone(), Arc::new(|_: &str, _: Value| {}));
    let _ = Arc::new(terms).run(term::KILL, &json!({ "pane": PANE }));
    let t = Instant::now();
    while matches!(dir.lookup(PANE), Ok(Some(_))) && t.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = std::fs::remove_dir_all(&scratch);
    say(&json!({ "end": ok }));
    if ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn run(dir: &HoldersDir, scratch: &Path, fixture: &str, done: &[u8]) -> bool {
    if let Err(e) = dir.prepare() {
        eprintln!("fidelity_term_cap: holders dir: {e}");
        return false;
    }
    // The session's events, as the wire carries them: JSON.
    let (tx, rx) = mpsc::channel::<(String, Vec<u8>)>();
    let tx = Mutex::new(tx);
    let sink = move |name: &str, v: Value| {
        let _ = tx.lock().unwrap().send((name.to_string(), serde_json::to_vec(&v).unwrap()));
    };
    let terms = Arc::new(Terms::new(dir.clone(), Arc::new(sink)));
    let call = |cmd: &str, args: Value| -> Result<Value, String> {
        let args: Value = serde_json::from_slice(&serde_json::to_vec(&args).unwrap()).unwrap();
        terms.run(cmd, &args).map(|v| serde_json::from_slice(&serde_json::to_vec(&v).unwrap()).unwrap()).map_err(|e| e.detail)
    };

    // The shell waits for a key, so every byte the fixture prints is live
    // output after the attach, not part of the snapshot.
    let spawn = json!({
        "pane": PANE, "cwd": scratch.to_string_lossy(), "cols": 80, "rows": 24,
        "argv": ["/bin/sh", "-c", "read _ && exec /bin/sh \"$0\"", fixture],
    });
    let attached = call(term::SPAWN, spawn)
        .and_then(|_| call(term::RESIZE, json!({ "pane": PANE, "cols": 80, "rows": 24 })))
        .and_then(|_| call(term::SNAPSHOT, json!({ "pane": PANE })))
        .and_then(|v| serde_json::from_value::<Snapshot>(v).map_err(|e| e.to_string()))
        .and_then(|snap| {
            say(&json!({ "chunk": snap.screen_vt }));
            call(term::ATTACH, json!({ "pane": PANE, "from_seq": snap.seq })).map(|_| snap.seq)
        });
    let mut rendered = match attached {
        Ok(seq) => seq,
        Err(e) => {
            eprintln!("fidelity_term_cap: {e}");
            return false;
        }
    };

    // Keys, as the app's `term.write`.
    {
        let terms = terms.clone();
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines().map_while(Result::ok) {
                let line = line.trim();
                let bytes: Vec<u8> =
                    (0..line.len() / 2).filter_map(|i| u8::from_str_radix(&line[2 * i..2 * i + 2], 16).ok()).collect();
                let w = serde_json::to_value(Write { pane: PANE.into(), bytes }).unwrap();
                if let Err(e) = terms.run(term::WRITE, &w) {
                    eprintln!("fidelity_term_cap: term.write: {}", e.detail);
                }
            }
        });
    }

    let mut seen = Vec::<u8>::new();
    let deadline = Instant::now() + WAIT;
    loop {
        let Some(left) = deadline.checked_duration_since(Instant::now()) else { return false };
        let Ok((name, payload)) = rx.recv_timeout(left) else { return false };
        match name.as_str() {
            term::OUTPUT => {
                let out: Output = serde_json::from_slice(&payload).unwrap();
                let end = out.seq + out.bytes.len() as u64;
                if end <= rendered {
                    continue;
                }
                if out.seq > rendered {
                    say(&json!({ "hole": format!("term.output at {} past the rendered seq {rendered}", out.seq) }));
                    rendered = out.seq;
                }
                let bytes = &out.bytes[(rendered - out.seq) as usize..];
                seen.extend_from_slice(bytes);
                say(&json!({ "chunk": bytes }));
                rendered = end;
            }
            term::GAP => {
                let gap: Gap = serde_json::from_slice(&payload).unwrap();
                say(&json!({ "hole": format!("term.gap [{}, {})", gap.from, gap.to) }));
                rendered = rendered.max(gap.to);
            }
            term::EXITED => return seen.windows(done.len()).any(|w| w == done),
            _ => {}
        }
    }
}

fn say(v: &Value) {
    let mut o = std::io::stdout().lock();
    let _ = writeln!(o, "{v}");
    let _ = o.flush();
}

fn tempdir() -> std::path::PathBuf {
    let p = Path::new("/tmp").join(format!("hutcap-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).expect("scratch dir");
    p
}
