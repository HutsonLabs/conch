// git: the read side of the git capability that the first slice moves out of
// src-tauri: the anchor's status readout and the current branch. Everything
// shells out to the host's `git` with prompts and optional locks off, so a
// status poll never blocks on a credential prompt or fights the user's own
// git for index.lock. That runner (`run`) is public
// because the app's other local git commands go through it too, until they
// move here in later slices.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::thread::JoinHandle;
use std::time::Duration;

use serde::Serialize;

use crate::CoreError;

/// The anchor's status readout. A git failure is not "clean": `error` carries
/// git's stderr. `op` is "merge", "rebase" or "cherry-pick" while one is in
/// progress.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Status {
    /// `rev-parse --abbrev-ref HEAD`: "HEAD" when detached, None outside a
    /// repo or on an unborn branch.
    pub branch: Option<String>,
    pub dirty: bool,
    pub error: Option<String>,
    pub op: Option<&'static str>,
}

/// One finished git run: stdout, stderr (both lossily decoded), and whether
/// it exited 0.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Output {
    pub stdout: String,
    pub stderr: String,
    pub success: bool,
}

/// How long a git invocation may run before it's declared hung. Network
/// commands get a longer leash; everything else is local index/tree work,
/// where 15 s already means something is wedged.
pub fn timeout(args: &[&str]) -> Duration {
    match args.first() {
        Some(&"push") | Some(&"pull") | Some(&"fetch") => Duration::from_secs(60),
        _ => Duration::from_secs(15),
    }
}

/// Whether git may run one of the user's own programs for `args`: a
/// credential helper (the network commands) or a hook. Those get the login
/// shell's PATH, since a GUI app's is bare (/usr/bin:/bin:…) and a helper
/// like `!gh auth git-credential` would otherwise be "command not found".
fn runs_user_programs(args: &[&str]) -> bool {
    matches!(
        args.first(),
        Some(
            &"push" | &"pull" | &"fetch" | &"clone" | &"ls-remote" | &"submodule" | &"commit" | &"merge"
                | &"rebase" | &"cherry-pick" | &"revert" | &"am" | &"checkout" | &"switch" | &"worktree"
        )
    )
}

/// Run `git -C <path> <args>` (the `git` on PATH) under [`timeout`]; see
/// [`run_with`].
pub fn run(path: &Path, args: &[&str]) -> Result<Output, CoreError> {
    run_with(Path::new("git"), path, args, timeout(args))
}

/// Run `<program> -C <path> <args>`, killing it once `limit` has passed,
/// with GIT_TERMINAL_PROMPT=0 (a credential prompt fails fast instead of
/// parking a worker) and GIT_OPTIONAL_LOCKS=0 (a status poll must not
/// rewrite the index and fight the user's own git for index.lock). A
/// non-zero exit is an `Output`, not an error; failing to spawn, or running
/// past the deadline, is `Git`. `program` is a bare name looked up on PATH
/// or a path to a specific git.
pub fn run_with(
    program: &Path,
    path: &Path,
    args: &[&str],
    limit: Duration,
) -> Result<Output, CoreError> {
    spawn_git(program, path, args, limit, None)
}

/// [`run`] with `input` on git's stdin (`git apply -` reads its patch
/// there).
pub fn run_input(path: &Path, args: &[&str], input: &[u8]) -> Result<Output, CoreError> {
    spawn_git(
        Path::new("git"),
        path,
        args,
        timeout(args),
        Some(input.to_vec()),
    )
}

/// The body of [`run_with`] and [`run_input`]: stdin is `input`, or null.
fn spawn_git(
    program: &Path,
    path: &Path,
    args: &[&str],
    limit: Duration,
    input: Option<Vec<u8>>,
) -> Result<Output, CoreError> {
    let mut cmd = Command::new(program);
    if runs_user_programs(args) {
        if let Some(p) = crate::toolpath::own_path() {
            cmd.env("PATH", p);
        }
    }
    let mut child = cmd
        .arg("-C")
        .arg(path)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| CoreError::Git(e.to_string()))?;
    // Feed stdin and drain the pipes off-thread so a big patch or a chatty
    // command can't deadlock against a full pipe buffer while this thread
    // polls for exit. Dropping stdin once written is git's EOF.
    if let (Some(input), Some(mut stdin)) = (input, child.stdin.take()) {
        std::thread::spawn(move || {
            let _ = stdin.write_all(&input);
        });
    }
    let out_h = drain(child.stdout.take());
    let err_h = drain(child.stderr.take());
    let status = match wait_until(child, limit).map_err(|e| CoreError::Git(e.to_string()))? {
        Some(s) => s,
        None => {
            return Err(CoreError::Git(format!(
                "git {} timed out after {}s",
                args.first().unwrap_or(&""),
                limit.as_secs()
            )))
        }
    };
    let stdout = out_h.join().unwrap_or_default();
    let stderr = err_h.join().unwrap_or_default();
    Ok(Output {
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        success: status.success(),
    })
}

/// Wait for `child` to exit, at most `limit`: its status, or None when it ran past the deadline
/// (then it is killed and reaped). The wait itself runs on its own thread, so a command that
/// finishes in 3 ms is seen at 3 ms (a polling loop's nap added up to 25 ms to every git call).
pub(crate) fn wait_until(mut child: Child, limit: Duration) -> std::io::Result<Option<ExitStatus>> {
    let pid = child.id() as libc::pid_t;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait());
    });
    match rx.recv_timeout(limit) {
        Ok(r) => r.map(Some),
        Err(_) => {
            // SAFETY: kill(2) on our own child, which the waiter thread has not reaped yet (it
            // reports through the channel right after reaping, and that hasn't happened).
            unsafe { libc::kill(pid, libc::SIGKILL) };
            let _ = rx.recv();
            Ok(None)
        }
    }
}

/// Read a child's pipe to the end on its own thread.
pub(crate) fn drain<R: Read + Send + 'static>(pipe: Option<R>) -> JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut b = Vec::new();
        if let Some(mut p) = pipe {
            let _ = p.read_to_end(&mut b);
        }
        b
    })
}

/// Branch, dirty flag, error, and in-progress operation for `path`. A jj
/// workspace's git HEAD is always detached, so its branch is
/// `vcs::detached_label`'s ("HEAD" when that has no name either).
pub fn status(path: &Path) -> Status {
    let branch = match branch(path) {
        Some(b) if b == "HEAD" => crate::vcs::detached_label(path).or(Some(b)),
        b => b,
    };
    let (dirty, error) = match run(path, &["status", "--porcelain", "-z"]) {
        Ok(o) if o.success => (!o.stdout.is_empty(), None),
        Ok(o) => (false, Some(o.stderr.trim().to_string())),
        Err(e) => (false, Some(e.to_string())),
    };
    let op = if error.is_none() {
        operation(path)
    } else {
        None
    };
    Status {
        branch,
        dirty,
        error,
        op,
    }
}

/// The current branch name, "HEAD" when detached, None when git can't say.
pub fn branch(path: &Path) -> Option<String> {
    // Lenient on purpose: an unborn HEAD or a non-repo reads as "no branch".
    run(path, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .filter(|o| o.success)
        .map(|o| o.stdout.trim().to_string())
        .filter(|b| !b.is_empty())
}

/// Which multi-step operation is mid-flight ("merge", "rebase",
/// "cherry-pick"), from the git dir's marker files. The git dir comes from
/// `rev-parse --absolute-git-dir` because a linked worktree's `.git` is a
/// pointer file, not the directory holding the markers.
pub fn operation(path: &Path) -> Option<&'static str> {
    let o = run(path, &["rev-parse", "--absolute-git-dir"])
        .ok()
        .filter(|o| o.success)?;
    let gd = Path::new(o.stdout.trim());
    if gd.join("MERGE_HEAD").exists() {
        Some("merge")
    } else if gd.join("rebase-merge").exists() || gd.join("rebase-apply").exists() {
        Some("rebase")
    } else if gd.join("CHERRY_PICK_HEAD").exists() {
        Some("cherry-pick")
    } else {
        None
    }
}

/// Porcelain status byte → the letter the sidebar shows. An unmerged side
/// (`U`) is "C": a conflict must not read as a plain edit.
pub fn status_letter(c: u8) -> &'static str {
    match c {
        b'M' | b'T' => "M",
        b'A' | b'C' => "A",
        b'D' => "D",
        b'R' => "R",
        b'U' => "C",
        _ => "",
    }
}
