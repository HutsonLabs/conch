// The login shell is read even when this process has a controlling
// terminal — `th web` started from one, a dev build, cargo test, a
// conch-server under a pty. An interactive shell that isn't in the
// terminal's foreground stops itself on SIGTTIN the moment it touches the
// terminal, which used to cost every reading its full timeout and then
// the rc file's PATH. The test re-runs itself on a pty to get one.

use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, CommandBuilder, PtySize};

const NAME: &str = "an_interactive_login_shell_is_read_under_a_controlling_terminal";

#[test]
fn an_interactive_login_shell_is_read_under_a_controlling_terminal() {
    if std::env::var_os("HUT_TTY_CHILD").is_some() {
        return on_the_terminal();
    }
    let pair = native_pty_system().openpty(PtySize::default()).expect("a pty");
    let mut cmd = CommandBuilder::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", NAME, "--nocapture", "--test-threads=1"]);
    cmd.env("HUT_TTY_CHILD", "1");
    let mut child = pair.slave.spawn_command(cmd).expect("spawn on the pty");
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().unwrap();
    let out = std::thread::spawn(move || {
        let mut s = Vec::new();
        let _ = reader.read_to_end(&mut s);
        String::from_utf8_lossy(&s).into_owned()
    });
    let status = child.wait().unwrap();
    drop(pair.master);
    let out = out.join().unwrap();
    assert!(status.success(), "on the pty:\n{out}");
}

/// Runs with the pty as its controlling terminal.
fn on_the_terminal() {
    let home = std::env::temp_dir().join(format!("hut-toolpath-tty-{}", std::process::id()));
    std::fs::create_dir_all(&home).unwrap();
    // As interactive shells do: touch the terminal. In the terminal's
    // session but not its foreground, that is SIGTTIN; in a session of its
    // own there is no terminal and it moves on. GOBIN marks the -i reading.
    let shell = home.join("fake-shell");
    std::fs::write(
        &shell,
        "#!/bin/sh\nif [ \"$1\" = -ilc ]; then read x < /dev/tty 2>/dev/null; export GOBIN=/from-the-rc-file; fi\nshift\nexec /bin/sh -c \"$1\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::env::set_var("SHELL", &shell);
    std::env::set_var("HOME", &home);

    let t = Instant::now();
    let env = hut_core::toolpath::env();
    let took = t.elapsed();
    std::fs::remove_dir_all(&home).unwrap();
    assert!(
        env.vars.iter().any(|(k, v)| k == "GOBIN" && v == "/from-the-rc-file"),
        "the interactive reading was lost: {:?}",
        env.vars
    );
    assert!(took < Duration::from_secs(3), "the reading took {took:?}");
}
