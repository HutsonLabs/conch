//! `conch-server hold --shell-integration` (#13): a held login shell on a host
//! gets the OSC 133 marks and OSC 7 cwd reports a local shell gets
//! (hut_core::shell_integration), its scripts installed under the host's own
//! `$HOME`, so an SSH workspace's command blocks, exit chips and compose line
//! work on a stock host. Without the flag, or for an argv that isn't a login
//! shell, the shell starts as given; a prompt that already marks itself is
//! left alone. Every test's name starts with `hold_`.
//!
//! Each test runs a real shell in a real holder with a temp `$HOME` (passed
//! as the holder's env, so the developer's dotfiles are never read). A shell
//! that isn't installed skips its test.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use hut_proto::hold::{read_frame, write_frame, Reply, Request, HOLD_PROTO};
use conch_server::holders::{spawn_with, HolderRecord, HoldersDir, SpawnOpts};

const BIN: &str = env!("CARGO_BIN_EXE_conch-server");
const WAIT: Duration = Duration::from_secs(15);

const A: &str = "\x1b]133;A\x07";
const B: &str = "\x1b]133;B\x07";
const C: &str = "\x1b]133;C\x07";

fn find(name: &str) -> Option<PathBuf> {
    let found = ["/bin", "/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"]
        .map(|d| Path::new(d).join(name))
        .into_iter()
        .find(|p| p.is_file());
    if found.is_none() {
        eprintln!("skipped: {name} is not installed");
    }
    found
}

/// A held shell, its home and what it has printed. Dropping it kills the
/// holder and the shell's process group.
struct Held {
    _tmp: tempfile::TempDir,
    home: PathBuf,
    dir: HoldersDir,
    rec: HolderRecord,
    stream: std::os::unix::net::UnixStream,
    out: Arc<Mutex<Vec<u8>>>,
    _rx: Receiver<()>,
}

impl Drop for Held {
    fn drop(&mut self) {
        if self.dir.lookup(&self.rec.pane).ok().flatten().is_some_and(|r| r.pid == self.rec.pid) {
            unsafe {
                libc::kill(-(self.rec.shell_pid as i32), libc::SIGKILL);
                libc::kill(self.rec.pid as i32, libc::SIGKILL);
            }
        }
    }
}

impl Held {
    /// Hold `argv` with `home`'s dotfiles, integrated or not, and attach.
    fn start(argv: &[&str], dotfiles: &[(&str, &str)], integrate: bool) -> Held {
        let tmp = tempfile::Builder::new().prefix("hsi").tempdir_in("/tmp").unwrap();
        let home = tmp.path().join("home");
        for (rel, body) in dotfiles {
            let p = home.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, body).unwrap();
        }
        std::fs::create_dir_all(&home).unwrap();
        let dir = HoldersDir::at(tmp.path().join("holders"));
        let s = |p: &Path| p.to_string_lossy().into_owned();
        let opts = SpawnOpts {
            pane: "p1".into(),
            cwd: home.clone(),
            env: vec![
                ("HOME".into(), s(&home)),
                ("XDG_CONFIG_HOME".into(), s(&home.join(".config"))),
                // No ZDOTDIR of the developer's leaks in.
                ("ZDOTDIR".into(), String::new()),
                ("BASH_SILENCE_DEPRECATION_WARNING".into(), "1".into()),
            ],
            argv: argv.iter().map(|a| a.to_string()).collect(),
            cols: 120,
            rows: 40,
            buffer: None,
            linger: Some(Duration::from_millis(100)),
            shell_integration: integrate,
        };
        let rec = spawn_with(BIN.as_ref(), &dir, &opts).expect("holder starts");
        let mut stream = std::os::unix::net::UnixStream::connect(&rec.socket).expect("connect");
        let mut reader = stream.try_clone().unwrap();
        let out = Arc::new(Mutex::new(Vec::new()));
        let (tx, rx) = channel();
        let sink = out.clone();
        std::thread::spawn(move || {
            while let Ok(Some(r)) = read_frame::<Reply>(&mut reader) {
                if let Reply::Output { bytes, .. } = r {
                    sink.lock().unwrap().extend(bytes);
                }
            }
            let _ = tx.send(());
        });
        write_frame(&mut stream, &Request::Hello { proto: HOLD_PROTO }).unwrap();
        write_frame(&mut stream, &Request::Attach { from_seq: 0 }).unwrap();
        Held { _tmp: tmp, home, dir, rec, stream, out, _rx: rx }
    }

    fn output(&self) -> String {
        String::from_utf8_lossy(&self.out.lock().unwrap()).into_owned()
    }

    fn saw(&self, needle: &str) -> bool {
        let deadline = Instant::now() + WAIT;
        while Instant::now() < deadline {
            if self.output().contains(needle) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    fn run(&mut self, cmd: &str) {
        write_frame(&mut self.stream, &Request::Write { bytes: format!("{cmd}\n").into_bytes() }).unwrap();
    }

    fn scripts(&self) -> PathBuf {
        hut_core::shell_integration::dir(&self.home)
    }
}

/// Marks around a command with its exit, OSC 7 for the cwd, the user's
/// startup file run (`rc-ran-42`), the scripts in the host's HOME.
fn assert_integrated(h: &mut Held) {
    assert!(h.saw("rc-ran-42"), "the user's startup file didn't run: {:?}", h.output());
    assert!(h.saw(B), "no prompt mark: {:?}", h.output());
    assert!(h.output().contains(A), "{:?}", h.output());
    assert!(h.output().contains("\x1b]7;file://"), "no OSC 7: {:?}", h.output());
    h.run("false");
    assert!(h.saw("\x1b]133;D;1\x07"), "no D with false's status: {:?}", h.output());
    assert!(h.output().contains(C), "{:?}", h.output());
    h.run("echo \"guard[$CONCH_SHELL_INTEGRATION$TERM_HUT_SHELL_INTEGRATION]-$((6*7))\"");
    assert!(h.saw("guard[]-42"), "the guard leaked to the shell's children: {:?}", h.output());
    assert!(h.scripts().join("bash/term-hut.bash").is_file(), "the scripts are under the host's HOME");
}

#[test]
fn hold_integrates_a_login_bash() {
    let Some(bash) = find("bash") else { return };
    let profile = "PS1='bash$ '\necho rc-ran-$((40+2))\n";
    let mut h = Held::start(&[bash.to_str().unwrap(), "-l"], &[(".bash_profile", profile)], true);
    assert_integrated(&mut h);
}

#[test]
fn hold_integrates_a_login_zsh() {
    let Some(zsh) = find("zsh") else { return };
    let rc = "PS1='zsh$ '\necho rc-ran-$((40+2))\n";
    // `<shell>` alone is a login shell too ($SHELL with no argv).
    let mut h = Held::start(&[zsh.to_str().unwrap()], &[(".zshrc", rc)], true);
    assert_integrated(&mut h);
    h.run("echo \"zd[$ZDOTDIR]\"");
    assert!(h.saw("zd[]"), "ZDOTDIR is the user's (unset) again: {:?}", h.output());
}

#[test]
fn hold_without_the_flag_starts_the_plain_login_shell() {
    let Some(bash) = find("bash") else { return };
    let profile = "PS1='bash$ '\necho rc-ran-$((40+2))\n";
    let mut h = Held::start(&[bash.to_str().unwrap(), "-l"], &[(".bash_profile", profile)], false);
    assert!(h.saw("rc-ran-42"), "{:?}", h.output());
    h.run("echo done-$((1+1))");
    assert!(h.saw("done-2"), "{:?}", h.output());
    assert!(!h.output().contains("\x1b]133;"), "marks without the flag: {:?}", h.output());
    assert!(!h.scripts().exists(), "nothing installed without the flag");
}

#[test]
fn hold_leaves_a_prompt_that_marks_itself_alone() {
    let Some(bash) = find("bash") else { return };
    let profile = "PROMPT_COMMAND='printf \"\\e]133;A;mine\\a\"'\necho rc-ran-$((40+2))\n";
    let mut h = Held::start(&[bash.to_str().unwrap(), "-l"], &[(".bash_profile", profile)], true);
    assert!(h.saw("rc-ran-42"), "{:?}", h.output());
    assert!(h.saw("133;A;mine"), "{:?}", h.output());
    h.run("echo done-$((1+1))");
    assert!(h.saw("done-2"), "{:?}", h.output());
    assert!(!h.output().contains(A) && !h.output().contains(C), "double marks: {:?}", h.output());
}

#[test]
fn hold_integrates_only_a_login_shell() {
    let Some(bash) = find("bash") else { return };
    let h = Held::start(&[bash.to_str().unwrap(), "-c", "echo ran-$((40+2)); exec sleep 30"], &[], true);
    assert!(h.saw("ran-42"), "{:?}", h.output());
    assert!(!h.output().contains("\x1b]133;"), "{:?}", h.output());
    assert!(!h.scripts().exists(), "a command isn't integrated: nothing installed");
}
