//! The escape-fidelity harness's tmux capture (scripts/fidelity, Spaces #38).
//!
//! Runs a fixture program in a pane the way the desktop app does — through
//! `hut_core::pty::Ptys` on a tmux server with the config `render_conf`
//! generates, attached by a pty client, the window tapped for OSC 9/777/99
//! by this very binary (`osc-tap`, as the app's own binary is) — and prints
//! every read of the client's pty, which is exactly what the app emits on
//! `pty://output/<id>` and hands to terminals.js.
//!
//!   fidelity_capture <fixture.sh> <done-text>
//!
//! stdout, one JSON object per line: first `{"tmux": version, "conf": text}`,
//! then `{"chunk": [bytes]}` per read, then `{"end": true}` once the client
//! has printed `<done-text>` (or `{"end": false}` on timeout). Each stdin line
//! is hex bytes to type into the pane's client (the stream layer's repaint
//! key). The server runs on its own socket (`hutfid-<pid>`) with a temp
//! $HOME, never `-L hut`, and is killed on the way out.

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::process::{Command, ExitCode};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use hut_core::pty::{find_tmux, probe_version, Ptys, SpawnPty, Tmux, TmuxPane};
use serde_json::{json, Value};

const TERM: &str = "fid";
const WAIT: Duration = Duration::from_secs(60);
/// After `<done-text>`: the tap's re-sends trail the program.
const GRACE: Duration = Duration::from_millis(800);

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some(hut_core::osc_tap::SUBCOMMAND) {
        return ExitCode::from(hut_core::osc_tap::main(args.get(2).cloned()) as u8);
    }
    let (Some(fixture), Some(done)) = (args.get(1), args.get(2)) else {
        eprintln!("usage: fidelity_capture <fixture.sh> <done-text>");
        return ExitCode::from(2);
    };
    let Some(bin) = find_tmux(None) else {
        eprintln!("fidelity_capture: tmux is not installed");
        return ExitCode::from(3);
    };
    let version = probe_version(&bin).unwrap_or_default();

    let home = std::env::temp_dir().join(format!("hutfid-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).expect("temp home");
    let socket = format!("hutfid-{}", std::process::id());
    let exe = std::env::current_exe().expect("current_exe");
    let tmux = Tmux::new(&socket, &home).expect("tmux").with_tap(exe);

    let out = Arc::new(Mutex::new(std::io::stdout()));
    let seen = Arc::new(Mutex::new(Vec::<u8>::new()));
    let sink = {
        let (out, seen) = (out.clone(), seen.clone());
        move |event: &str, payload: Value| {
            if event != format!("pty://output/{TERM}") {
                return;
            }
            let bytes: Vec<u8> =
                payload["bytes"].as_array().into_iter().flatten().filter_map(|b| b.as_u64().map(|b| b as u8)).collect();
            seen.lock().unwrap().extend_from_slice(&bytes);
            let mut o = out.lock().unwrap();
            let _ = writeln!(o, "{}", json!({ "chunk": bytes }));
            let _ = o.flush();
        }
    };
    let ptys = Arc::new(Ptys::new(Some(tmux), Arc::new(sink)));
    let gen = ptys.spawn(SpawnPty {
        term_id: TERM.into(),
        cwd: Some(home.to_string_lossy().into_owned()),
        cols: 80,
        rows: 24,
        shell: Some("/bin/sh".into()),
        env: vec![],
        tmux: Some(TmuxPane { project: "fidelity".into(), session: "hut_fidelity".into() }),
        integration: None,
    });
    let conf = std::fs::read_to_string(hut_core::pty::conf_path(&home)).unwrap_or_default();
    {
        let mut o = out.lock().unwrap();
        let _ = writeln!(o, "{}", json!({ "tmux": version, "conf": conf }));
        let _ = o.flush();
    }
    let ok = match gen {
        Ok(_) => {
            // Keys from the stream layer, as the app's pty_write.
            let p = ptys.clone();
            std::thread::spawn(move || {
                for line in std::io::stdin().lock().lines().map_while(Result::ok) {
                    let bytes: Vec<u8> = (0..line.trim().len() / 2)
                        .filter_map(|i| u8::from_str_radix(&line.trim()[2 * i..2 * i + 2], 16).ok())
                        .collect();
                    let _ = p.write(TERM, &bytes);
                }
            });
            // The shell's prompt first, then the fixture: the typed line's
            // echo never holds the fixture's bytes, only its path.
            wait_for(&seen, b"$", Duration::from_secs(10));
            let _ = ptys.write(TERM, format!("/bin/sh '{}'\n", fixture.replace('\'', "'\\''")).as_bytes());
            let ok = wait_for(&seen, done.as_bytes(), WAIT);
            std::thread::sleep(GRACE);
            ok
        }
        Err(e) => {
            eprintln!("fidelity_capture: spawn: {e}");
            false
        }
    };
    ptys.kill(TERM);
    let _ = Command::new(&bin).args(["-L", &socket, "kill-server"]).env_remove("TMUX").output();
    let _ = std::fs::remove_file(socket_path(&socket));
    let _ = std::fs::remove_dir_all(&home);
    let mut o = out.lock().unwrap();
    let _ = writeln!(o, "{}", json!({ "end": ok }));
    let _ = o.flush();
    if ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn wait_for(seen: &Mutex<Vec<u8>>, needle: &[u8], limit: Duration) -> bool {
    let t = Instant::now();
    while t.elapsed() < limit {
        if seen.lock().unwrap().windows(needle.len()).any(|w| w == needle) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

/// `${TMUX_TMPDIR:-/tmp}/tmux-<uid>/<name>`: kill-server leaves it behind.
fn socket_path(name: &str) -> PathBuf {
    let dir = std::env::var_os("TMUX_TMPDIR").filter(|d| !d.is_empty()).unwrap_or_else(|| "/tmp".into());
    PathBuf::from(dir).join(format!("tmux-{}", unsafe { libc::getuid() })).join(name)
}
