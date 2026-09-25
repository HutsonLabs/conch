// git: the read side of the git capability that the first slice moves out of
// src-tauri: the anchor's status readout, the changed-files list, and the
// current branch. Everything shells out to the host's `git` with prompts and
// optional locks off, so a status poll never blocks on a credential prompt
// or fights the user's own git for index.lock. That runner (`run`) is public
// because the app's other local git commands go through it too, until they
// move here in later slices.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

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

/// One changed path, as the sidebar's git view shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChangedFile {
    /// The new path for a rename.
    pub path: String,
    /// Combined letter: M/A/D/R, U untracked, C conflicted.
    pub status: &'static str,
    /// Staged side's letter, "" for none.
    pub index: &'static str,
    /// Work-tree side's letter, "" for none.
    pub work: &'static str,
    pub conflicted: bool,
    /// The original path, for renames and copies only.
    pub orig: Option<String>,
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
    let mut child = Command::new(program)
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
    let deadline = Instant::now() + limit;
    let status = loop {
        match child
            .try_wait()
            .map_err(|e| CoreError::Git(e.to_string()))?
        {
            Some(s) => break s,
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CoreError::Git(format!(
                    "git {} timed out after {}s",
                    args.first().unwrap_or(&""),
                    limit.as_secs()
                )));
            }
            None => std::thread::sleep(Duration::from_millis(25)),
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

/// Read a child's pipe to the end on its own thread.
fn drain<R: Read + Send + 'static>(pipe: Option<R>) -> JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut b = Vec::new();
        if let Some(mut p) = pipe {
            let _ = p.read_to_end(&mut b);
        }
        b
    })
}

/// Branch, dirty flag, error, and in-progress operation for `path`.
pub fn status(path: &Path) -> Status {
    let branch = branch(path);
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

/// Changed files from `git status --porcelain -z`, in git's order. A git
/// failure is an error (`CoreError::Git`), never "no changes".
pub fn changed_files(path: &Path) -> Result<Vec<ChangedFile>, CoreError> {
    let o = run(path, &["status", "--porcelain", "-z"])?;
    if !o.success {
        return Err(CoreError::Git(o.stderr.trim().to_string()));
    }
    Ok(parse_status_z(&o.stdout))
}

/// The porcelain XY pairs that mean "unmerged" (git-status(1)): both
/// modified, both added, both deleted, and the added/deleted-by-us/them
/// mixes.
fn is_conflict(xy: &str) -> bool {
    matches!(xy, "DD" | "AU" | "UD" | "UA" | "DU" | "AA" | "UU")
}

/// Parse `git status --porcelain -z`. Paths are verbatim; a rename or copy
/// record is followed by one more record holding the original path.
pub fn parse_status_z(stdout: &str) -> Vec<ChangedFile> {
    let mut files = vec![];
    let mut records = stdout.split('\0');
    while let Some(rec) = records.next() {
        if rec.len() < 4 || rec.as_bytes()[2] != b' ' {
            continue;
        }
        let (xy, rest) = rec.split_at(2);
        let (x, y) = (xy.as_bytes()[0], xy.as_bytes()[1]);
        let orig = if x == b'R' || x == b'C' || y == b'R' || y == b'C' {
            records.next().filter(|o| !o.is_empty()).map(str::to_string)
        } else {
            None
        };
        let conflicted = is_conflict(xy);
        let status = if conflicted {
            "C"
        } else {
            match xy {
                "??" => "U",
                s if s.contains('D') => "D",
                s if s.contains('R') => "R",
                s if s.contains('A') => "A",
                _ => "M",
            }
        };
        // A conflicted path isn't meaningfully "staged"; it shows on the
        // work-tree side only, so the stage button doesn't invite a
        // half-merge.
        let (index, work) = if conflicted {
            ("", "C")
        } else if xy == "??" {
            ("", "U")
        } else {
            (status_letter(x), status_letter(y))
        };
        files.push(ChangedFile {
            path: rest[1..].to_string(),
            status,
            index,
            work,
            conflicted,
            orig,
        });
    }
    files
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
