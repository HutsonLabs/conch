//! Output, subprocesses and paths the way Python's standard library has them, for the commands
//! ported from kit/bin/*.py: `print` (a closed pipe ignored), `subprocess.run` with captured
//! output, `shutil.which`, `os.path`'s `expanduser`/`abspath`/`realpath`, `os.execvp`,
//! `e.strerror`, `str.splitlines`, `int()` of an argument, and a temporary directory.
//!
//! git and kit's own runners are [`super::run`] (exit codes as a shell reports them); [`run`] and
//! [`run_capture`] here keep Python's (a program that can't start is an error, a signal is
//! `-N`), which the ported commands print.

use std::env;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

// --- output -----------------------------------------------------------------------------------

/// Writes text to stdout as is; a closed pipe is ignored.
pub fn print(text: &str) {
    let mut o = std::io::stdout().lock();
    let _ = o.write_all(text.as_bytes());
    let _ = o.flush();
}

/// Python's `print(text)`: stdout, a newline, flushed, a closed pipe ignored.
pub fn println(text: &str) {
    print(&format!("{text}\n"));
}

/// Python's `print(text, file=sys.stderr)`.
pub fn eprintln(text: &str) {
    let mut e = std::io::stderr().lock();
    let _ = e.write_all(format!("{text}\n").as_bytes());
    let _ = e.flush();
}

// --- text -------------------------------------------------------------------------------------

/// `s[:n]` (code points, as Python slices).
pub fn take(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// `str.splitlines()`: every line boundary Python knows, no terminators kept.
pub fn splitlines(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut it = s.char_indices().peekable();
    while let Some((i, c)) = it.next() {
        let end = match c {
            '\r' => {
                if let Some((_, '\n')) = it.peek() {
                    it.next();
                    i + 2
                } else {
                    i + 1
                }
            }
            '\n' | '\x0b' | '\x0c' | '\x1c' | '\x1d' | '\x1e' | '\u{85}' | '\u{2028}' | '\u{2029}' => i + c.len_utf8(),
            _ => continue,
        };
        out.push(&s[start..i]);
        start = end;
    }
    if start < s.len() {
        out.push(&s[start..]);
    }
    out
}

/// `int(s)` for an argparse `type=int` argument: optional sign, ASCII digits, surrounding
/// whitespace and `_` between digits. None where Python would raise.
pub fn py_int(s: &str) -> Option<i64> {
    let t = s.trim();
    let (neg, digits) = match t.as_bytes().first()? {
        b'-' => (true, &t[1..]),
        b'+' => (false, &t[1..]),
        _ => (false, t),
    };
    if digits.is_empty()
        || digits.starts_with('_')
        || digits.ends_with('_')
        || digits.contains("__")
        || !digits.chars().all(|c| c.is_ascii_digit() || c == '_')
    {
        return None;
    }
    let v: i64 = digits.replace('_', "").parse().ok()?;
    Some(if neg { -v } else { v })
}

/// Bytes as text, lossily.
pub fn text(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

// --- processes --------------------------------------------------------------------------------

/// What a finished subprocess said.
#[derive(Debug, Clone, Default)]
pub struct Ran {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

impl Ran {
    pub fn ok(&self) -> bool {
        self.code == 0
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

/// Runs a command with stdin closed (or fed `input`), capturing its output, killed after
/// `timeout`. Ok(None): it timed out. Err: it couldn't start.
pub fn run_capture(mut cmd: Command, input: Option<&[u8]>, timeout: Option<Duration>) -> std::io::Result<Option<Output>> {
    cmd.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    if let (Some(data), Some(mut stdin)) = (input, child.stdin.take()) {
        // A writer thread, so a child that fills its output pipes before reading all of stdin
        // can't deadlock us.
        let data = data.to_vec();
        std::thread::spawn(move || {
            let _ = stdin.write_all(&data);
        });
    }
    let t1 = drain(child.stdout.take());
    let t2 = drain(child.stderr.take());
    let status = match timeout {
        None => child.wait()?,
        Some(t) => {
            let end = Instant::now() + t;
            loop {
                if let Some(s) = child.try_wait()? {
                    break s;
                }
                if Instant::now() >= end {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Ok(None);
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    };
    Ok(Some(Output { status, stdout: t1.join().unwrap_or_default(), stderr: t2.join().unwrap_or_default() }))
}

/// `subprocess.run(argv, capture_output=True, text=True, input=input)` with extra env. A
/// program that can't start is Err (Python's OSError).
pub fn run(argv: &[&str], input: Option<&str>, envs: &[(&str, &str)]) -> std::io::Result<Ran> {
    let mut cmd = Command::new(argv[0]);
    cmd.args(&argv[1..]);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    match run_capture(cmd, input.map(str::as_bytes), None)? {
        Some(o) => Ok(Ran { code: o.status.code().unwrap_or(-1), stdout: text(&o.stdout), stderr: text(&o.stderr) }),
        None => Err(std::io::Error::from(std::io::ErrorKind::TimedOut)),
    }
}

/// Like [`run`], but stdin inherited (Python's subprocess.run without input=).
pub fn run_inherit_stdin(argv: &[&str], envs: &[(&str, &str)]) -> std::io::Result<Ran> {
    let mut cmd = Command::new(argv[0]);
    cmd.args(&argv[1..]).stdout(Stdio::piped()).stderr(Stdio::piped());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let out = cmd.output()?;
    Ok(Ran { code: out.status.code().unwrap_or(-1), stdout: text(&out.stdout), stderr: text(&out.stderr) })
}

/// A shell command (`subprocess.run(cmd, shell=True)`), output streamed to ours; its exit code
/// (a signal: -N, as Python reports it).
pub fn sh(cmd: &str, cwd: &Path, env: &[(&str, &str)]) -> i32 {
    let mut c = Command::new("/bin/sh");
    c.arg("-c").arg(cmd).current_dir(cwd);
    for (k, v) in env {
        c.env(k, v);
    }
    match c.status() {
        Ok(s) => code_of(s),
        Err(_) => 127,
    }
}

/// An exit status as Python's `returncode` (a signal: -N).
pub fn code_of(s: std::process::ExitStatus) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    if let Some(sig) = s.signal() {
        return -sig;
    }
    s.code().unwrap_or(1)
}

/// kit as a subprocess: `$KIT_BIN` (tests put a fake there), else this binary.
pub fn kit_command(args: &[&str]) -> Command {
    let exe = env::var_os("KIT_BIN")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::current_exe().ok())
        .unwrap_or_else(|| PathBuf::from("kit"));
    let mut c = Command::new(exe);
    c.args(args);
    c
}

/// Replaces this process with argv (`os.execvp`); returns the error if it can't.
pub fn exec(argv: &[String], envs: Option<&[(String, String)]>) -> std::io::Error {
    use std::os::unix::process::CommandExt;
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..]);
    for (k, v) in envs.unwrap_or_default() {
        cmd.env(k, v);
    }
    cmd.exec()
}

/// The strerror text Python shows for an OSError (`e.strerror`).
pub fn strerror(e: &std::io::Error) -> String {
    match e.raw_os_error() {
        // SAFETY: strerror returns a pointer to a NUL-terminated message.
        Some(n) => unsafe { std::ffi::CStr::from_ptr(libc::strerror(n)).to_string_lossy().into_owned() },
        None => e.to_string(),
    }
}

// --- paths ------------------------------------------------------------------------------------

/// `shutil.which(name)`: an executable file on PATH (or name itself if it has a slash).
pub fn which(name: &str) -> Option<PathBuf> {
    if name.contains('/') {
        let p = PathBuf::from(name);
        return is_executable(&p).then_some(p);
    }
    let path = env::var_os("PATH")?;
    env::split_paths(&path).map(|d| d.join(name)).find(|p| is_executable(p))
}

/// An executable regular file (directories don't count, as for which).
pub fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// `os.access(p, os.X_OK)`.
pub fn access_x(p: &Path) -> bool {
    let Ok(c) = std::ffi::CString::new(p.as_os_str().as_encoded_bytes()) else {
        return false;
    };
    // SAFETY: a valid NUL-terminated path.
    unsafe { libc::access(c.as_ptr(), libc::X_OK) == 0 }
}

/// `os.path.expanduser`.
pub fn expanduser(p: &str) -> PathBuf {
    if p == "~" {
        return super::state::home();
    }
    if let Some(rest) = p.strip_prefix("~/") {
        return super::state::home().join(rest);
    }
    PathBuf::from(p)
}

/// `os.path.abspath`: absolute, `.`/`..` folded lexically (no symlinks resolved).
pub fn abspath(p: &Path) -> PathBuf {
    let base = if p.is_absolute() { PathBuf::new() } else { env::current_dir().unwrap_or_else(|_| PathBuf::from("/")) };
    normalize(&base.join(p))
}

/// `os.path.normpath` for an absolute path.
pub fn normalize(p: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::from("/");
    for c in p.components() {
        match c {
            Component::RootDir | Component::Prefix(_) | Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(n) => out.push(n),
        }
    }
    out
}

/// `os.path.realpath`: symlinks resolved as far as the path exists.
pub fn realpath(p: &Path) -> PathBuf {
    let p = abspath(p);
    if let Ok(r) = std::fs::canonicalize(&p) {
        return r;
    }
    // Resolve the longest existing prefix, then append the rest.
    let mut tail = Vec::new();
    let mut cur = p.as_path();
    while let Some(parent) = cur.parent() {
        tail.push(cur.file_name().map(|s| s.to_os_string()).unwrap_or_default());
        if let Ok(mut out) = std::fs::canonicalize(parent) {
            for t in tail.iter().rev() {
                out.push(t);
            }
            return out;
        }
        cur = parent;
    }
    p
}

/// Reads all of stdin as text.
pub fn read_stdin() -> String {
    let mut s = Vec::new();
    let _ = std::io::stdin().read_to_end(&mut s);
    text(&s)
}

/// True when fd 0 is a terminal.
pub fn stdin_isatty() -> bool {
    // SAFETY: isatty only inspects the descriptor.
    unsafe { libc::isatty(0) == 1 }
}

/// A fresh private directory under $TMPDIR (tempfile.TemporaryDirectory); removed when dropped.
pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new(prefix: &str) -> std::io::Result<TempDir> {
        use std::os::unix::fs::DirBuilderExt;
        let base = env::temp_dir();
        let seed = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        for i in 0..100u32 {
            let p = base.join(format!("{prefix}{:x}{:x}{i}", seed & 0xffff_ffff, std::process::id()));
            match std::fs::DirBuilder::new().mode(0o700).create(&p) {
                Ok(()) => return Ok(TempDir(p)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
        Err(std::io::Error::other("no temporary directory"))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn python_text_and_ints() {
        assert_eq!(py_int(" 12 "), Some(12));
        assert_eq!(py_int("1_0"), Some(10));
        assert_eq!(py_int("x"), None);
        assert_eq!(splitlines("a\r\nb\rc\n"), vec!["a", "b", "c"]);
        assert_eq!(take("héllo", 2), "hé");
    }

    #[test]
    fn runs_and_paths() {
        let r = run(&["sh", "-c", "cat; echo e >&2; exit 3"], Some("in"), &[]).unwrap();
        assert_eq!((r.code, r.stdout.as_str(), r.stderr.as_str()), (3, "in", "e\n"));
        assert!(run(&["/nonexistent/x"], None, &[]).is_err());
        let mut slow = Command::new("sleep");
        slow.arg("5");
        assert!(run_capture(slow, None, Some(Duration::from_millis(50))).unwrap().is_none());
        assert_eq!(normalize(Path::new("/a/./b/../c")), PathBuf::from("/a/c"));
        assert!(which("sh").is_some());
    }
}
