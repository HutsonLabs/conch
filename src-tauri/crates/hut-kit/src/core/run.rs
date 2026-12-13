//! Running git, jj and shell commands the way kit's Python does.
//!
//! - [`git`] / [`git_ok`] / [`git_check`]: kit's `git()` (stdout stripped, None on failure, or an
//!   error `git <args>: <stderr>` for `check=True`), and [`run_git`] (`run_git()`: the whole
//!   result). No timeouts unless asked for ([`Cmd::timeout`]): kit's Python sets none either.
//! - [`Cmd`]: any command with env, stdin and a deadline, for jj ([`crate::core::jj`]), `sh -c`
//!   and the like.
//!
//! Output is decoded lossily (Python's `surrogateescape` keeps undecodable bytes; here they become
//! U+FFFD, which only matters for diffs fed to `git patch-id`, which [`Cmd::output_bytes`] keeps
//! as bytes).

use std::ffi::OsStr;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// A finished command: its exit code (124 after a timeout, 127 when it couldn't start, as a
/// shell reports them) and its output.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Out {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl Out {
    /// Exit 0.
    pub fn ok(&self) -> bool {
        self.code == 0
    }

    /// `(stderr or stdout).strip()`: the words kit quotes from a failed command.
    pub fn words(&self) -> String {
        if self.stderr.is_empty() { &self.stdout } else { &self.stderr }.trim().to_string()
    }

    /// stdout stripped when it exited 0 (kit's `out()` helpers), else None.
    pub fn text(&self) -> Option<String> {
        self.ok().then(|| self.stdout.trim().to_string())
    }
}

/// A command to run: program, args, cwd, extra env, stdin and an optional deadline.
pub struct Cmd {
    cmd: Command,
    input: Option<Vec<u8>>,
    timeout: Option<Duration>,
    label: String,
}

impl Cmd {
    pub fn new(program: impl AsRef<OsStr>) -> Cmd {
        let label = program.as_ref().to_string_lossy().into_owned();
        Cmd { cmd: Command::new(program), input: None, timeout: None, label }
    }

    pub fn arg(mut self, a: impl AsRef<OsStr>) -> Cmd {
        self.cmd.arg(a);
        self
    }

    pub fn args<I, S>(mut self, args: I) -> Cmd
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        self.cmd.args(args);
        self
    }

    pub fn cwd(mut self, dir: impl AsRef<Path>) -> Cmd {
        self.cmd.current_dir(dir);
        self
    }

    pub fn env(mut self, k: impl AsRef<OsStr>, v: impl AsRef<OsStr>) -> Cmd {
        self.cmd.env(k, v);
        self
    }

    pub fn envs<'a>(mut self, vars: impl IntoIterator<Item = &'a (&'a str, &'a str)>) -> Cmd {
        for (k, v) in vars {
            self.cmd.env(k, v);
        }
        self
    }

    /// Bytes for its stdin (else stdin is closed).
    pub fn input(mut self, data: impl Into<Vec<u8>>) -> Cmd {
        self.input = Some(data.into());
        self
    }

    /// Kill it after `limit` (exit 124, `<program> <first arg> timed out after Ns` on stderr).
    pub fn timeout(mut self, limit: Duration) -> Cmd {
        self.timeout = Some(limit);
        self
    }

    /// Run it, capturing both streams.
    pub fn output(self) -> Out {
        let (code, out, err) = self.output_bytes();
        Out { code, stdout: String::from_utf8_lossy(&out).into_owned(), stderr: String::from_utf8_lossy(&err).into_owned() }
    }

    /// [`Cmd::output`] with stdout and stderr as bytes.
    pub fn output_bytes(mut self) -> (i32, Vec<u8>, Vec<u8>) {
        let label = self.label.clone();
        let mut child = match self
            .cmd
            .stdin(if self.input.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => return (127, Vec::new(), format!("{label}: {e}").into_bytes()),
        };
        if let (Some(data), Some(mut stdin)) = (self.input.take(), child.stdin.take()) {
            std::thread::spawn(move || {
                let _ = stdin.write_all(&data);
            });
        }
        let out_h = drain(child.stdout.take());
        let err_h = drain(child.stderr.take());
        let status = match self.timeout {
            None => child.wait().ok(),
            Some(limit) => {
                let deadline = Instant::now() + limit;
                loop {
                    match child.try_wait() {
                        Ok(Some(s)) => break Some(s),
                        Ok(None) if Instant::now() >= deadline => {
                            let _ = child.kill();
                            let _ = child.wait();
                            let what = self.cmd.get_args().find(|a| !a.to_string_lossy().starts_with('-'));
                            let what = what.map(|a| a.to_string_lossy().into_owned()).unwrap_or_default();
                            let msg = format!("{label} {what} timed out after {}s", limit.as_secs());
                            return (124, out_h.join().unwrap_or_default(), msg.into_bytes());
                        }
                        Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                        Err(_) => break None,
                    }
                }
            }
        };
        let out = out_h.join().unwrap_or_default();
        let err = err_h.join().unwrap_or_default();
        (exit_code(status), out, err)
    }

    /// Run it with this process's stdout and stderr (or stdout sent to stderr), returning the
    /// exit code. 127 when it couldn't start.
    pub fn status(mut self, stdout_to_stderr: bool) -> i32 {
        self.cmd.stdin(Stdio::null());
        if stdout_to_stderr {
            if let Ok(fd) = dup_stderr() {
                self.cmd.stdout(fd);
            }
        }
        match self.cmd.status() {
            Ok(s) => exit_code(Some(s)),
            Err(_) => 127,
        }
    }

    /// Start it detached: its own session, stdin closed, output to `log` (appended) or nowhere.
    /// Doesn't wait.
    pub fn spawn_detached(mut self, log: Option<&Path>) -> bool {
        use std::os::unix::process::CommandExt;
        let (out, err) = match log.and_then(|l| std::fs::OpenOptions::new().create(true).append(true).open(l).ok()) {
            Some(f) => match f.try_clone() {
                Ok(f2) => (Stdio::from(f), Stdio::from(f2)),
                Err(_) => (Stdio::null(), Stdio::null()),
            },
            None => (Stdio::null(), Stdio::null()),
        };
        // SAFETY: setsid in the child before exec; async-signal-safe.
        unsafe {
            self.cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        self.cmd.stdin(Stdio::null()).stdout(out).stderr(err).spawn().is_ok()
    }
}

fn dup_stderr() -> std::io::Result<Stdio> {
    use std::os::fd::{AsFd, OwnedFd};
    let fd: OwnedFd = std::io::stderr().as_fd().try_clone_to_owned()?;
    Ok(Stdio::from(fd))
}

/// A Unix exit code the way Python's subprocess reports one, except that a signal gives
/// 128 + signal (Python: -signal).
fn exit_code(status: Option<std::process::ExitStatus>) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    match status {
        Some(s) => s.code().unwrap_or_else(|| 128 + s.signal().unwrap_or(0)),
        None => 1,
    }
}

fn drain<R: Read + Send + 'static>(pipe: Option<R>) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut b = Vec::new();
        if let Some(mut p) = pipe {
            let _ = p.read_to_end(&mut b);
        }
        b
    })
}

// --- git ----------------------------------------------------------------------------------

/// `git -C <cwd> <args>`, ready for env, input or a timeout.
pub fn git_cmd<S: AsRef<OsStr>>(cwd: &Path, args: &[S]) -> Cmd {
    Cmd::new("git").arg("-C").arg(cwd).args(args)
}

/// kit's `run_git(cwd, *args)`: the whole result.
pub fn run_git<S: AsRef<OsStr>>(cwd: &Path, args: &[S]) -> Out {
    git_cmd(cwd, args).output()
}

/// kit's `run_git(cwd, *args, env=...)`.
pub fn run_git_env<S: AsRef<OsStr>>(cwd: &Path, args: &[S], env: &[(&str, &str)]) -> Out {
    git_cmd(cwd, args).envs(env).output()
}

/// kit's `git(cwd, *args, check=False)`: stdout stripped, None when git failed.
pub fn git<S: AsRef<OsStr>>(cwd: &Path, args: &[S]) -> Option<String> {
    run_git(cwd, args).text()
}

/// Whether `git <args>` exits 0.
pub fn git_ok<S: AsRef<OsStr>>(cwd: &Path, args: &[S]) -> bool {
    run_git(cwd, args).ok()
}

/// kit's `git(cwd, *args)` (check=True): stdout stripped, or `git <args>: <stderr stripped>`.
pub fn git_check<S: AsRef<OsStr>>(cwd: &Path, args: &[S]) -> Result<String, String> {
    let o = run_git(cwd, args);
    if o.ok() {
        Ok(o.stdout.trim().to_string())
    } else {
        let joined: Vec<String> = args.iter().map(|a| a.as_ref().to_string_lossy().into_owned()).collect();
        Err(format!("git {}: {}", joined.join(" "), o.stderr.trim()))
    }
}

/// `git -C <cwd> <args>` with extra env, killed after `timeout`: the whole std Output (None: git
/// couldn't start, or timed out). For callers that read raw bytes or the status themselves.
pub fn git_out<S: AsRef<OsStr>>(cwd: &Path, args: &[S], env: &[(&str, String)], timeout: Option<Duration>) -> Option<std::process::Output> {
    let mut c = Command::new("git");
    c.arg("-C").arg(cwd).args(args);
    for (k, v) in env {
        c.env(k, v);
    }
    super::sys::run_capture(c, None, timeout).ok().flatten()
}

/// `sh -c <command>` in `cwd` (Python's `subprocess.run(cmd, shell=True)`).
pub fn shell(command: &str, cwd: &Path) -> Cmd {
    Cmd::new("/bin/sh").arg("-c").arg(command).cwd(cwd)
}

/// The last non-blank line of stderr (else stdout), stripped, else `exit N` (tidy's `last_line`).
pub fn last_line(o: &Out) -> String {
    let text = if o.stderr.is_empty() { &o.stdout } else { &o.stderr };
    text.trim()
        .lines()
        .rfind(|l| !l.trim().is_empty())
        .map(|l| l.trim().to_string())
        .unwrap_or_else(|| format!("exit {}", o.code))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_and_reports() {
        let o = shell("echo hi; echo err >&2; exit 3", Path::new("/")).output();
        assert_eq!((o.code, o.stdout.as_str(), o.stderr.as_str()), (3, "hi\n", "err\n"));
        assert_eq!(o.words(), "err");
        assert_eq!(o.text(), None);
        assert_eq!(last_line(&o), "err");
        let o = Cmd::new("/nonexistent/x").output();
        assert_eq!(o.code, 127);
    }

    #[test]
    fn input_and_timeout() {
        let o = Cmd::new("cat").input("abc").output();
        assert_eq!(o.stdout, "abc");
        let o = Cmd::new("sleep").arg("5").timeout(Duration::from_millis(100)).output();
        assert_eq!(o.code, 124);
        assert!(o.stderr.contains("timed out"), "{}", o.stderr);
    }

    #[test]
    fn last_line_falls_back_to_the_exit_code() {
        let o = Out { code: 7, stdout: String::new(), stderr: "  \n".into() };
        assert_eq!(last_line(&o), "exit 7");
        let o = Out { code: 1, stdout: "a\nb\n".into(), stderr: String::new() };
        assert_eq!(last_line(&o), "b");
    }
}
