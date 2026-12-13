//! The `[[check]]` runner `kit verify` uses: skip a check whose inputs are unchanged since it last
//! passed, else run it in its own process group with its output in verify's log.
//!
//! Python: kit/bin/kit `verify` (the loop over `cfg["check"]`).

use std::fs::File;
use std::io::Write;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::Instant;

use crate::core::config::{match_globs, CheckRule};
use crate::core::run::git;

/// The process group of the check running now (0: none), for verify's SIGTERM handler to stop.
pub static RUNNING: AtomicI32 = AtomicI32::new(0);

/// How one check went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ran {
    /// Its inputs didn't change since it last passed.
    Skipped,
    /// Exit 127: a tool it needs isn't installed (not main's fault).
    Unavailable,
    Passed,
    Failed,
}

/// Whether `check` can be skipped: it passed at `last` and nothing it reads changed since.
pub fn unchanged(root: &Path, check: &CheckRule, last: Option<&str>, sha: &str) -> bool {
    let (Some(last), Some(inputs)) = (last.filter(|l| !l.is_empty()), check.inputs.as_ref().filter(|i| !i.is_empty())) else {
        return false;
    };
    match git(root, &["diff", "--name-only", &format!("{last}..{sha}")]) {
        Some(changed) => {
            let paths: Vec<String> = changed.lines().map(str::to_string).collect();
            match_globs(&paths, inputs).is_empty()
        }
        None => false,
    }
}

fn short(s: &str, n: usize) -> &str {
    s.char_indices().nth(n).map_or(s, |(i, _)| &s[..i])
}

/// Run (or skip) one check at `sha`, writing its section of the log to `out`.
pub fn run_check(root: &Path, check: &CheckRule, last: Option<&str>, sha: &str, out: &mut File) -> Ran {
    let name = &check.name;
    if unchanged(root, check, last, sha) {
        let _ = writeln!(out, "== {name}: inputs unchanged since {}, skipped", short(last.unwrap_or(""), 10));
        return Ran::Skipped;
    }
    let _ = writeln!(out, "== {name}: {}", check.run);
    let t = Instant::now();
    let mut cmd = Command::new("/bin/sh");
    cmd.arg("-c").arg(&check.run).current_dir(root);
    if let (Ok(o), Ok(e)) = (out.try_clone(), out.try_clone()) {
        cmd.stdout(Stdio::from(o)).stderr(Stdio::from(e));
    }
    // SAFETY: setsid in the child before exec; async-signal-safe.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let code = match cmd.spawn() {
        Ok(mut child) => {
            RUNNING.store(child.id() as i32, Ordering::SeqCst);
            let status = child.wait();
            RUNNING.store(0, Ordering::SeqCst);
            use std::os::unix::process::ExitStatusExt;
            status.ok().map_or(1, |s| s.code().unwrap_or_else(|| -s.signal().unwrap_or(1)))
        }
        Err(_) => 127,
    };
    if code == 127 {
        let _ = writeln!(out, "== {name}: UNAVAILABLE (command not found)");
        return Ran::Unavailable;
    }
    let secs = t.elapsed().as_secs_f64();
    let _ = writeln!(out, "== {name}: {} in {secs:.0}s", if code == 0 { "ok" } else { "FAILED" });
    if code == 0 {
        Ran::Passed
    } else {
        Ran::Failed
    }
}

pub fn run(_cmd: &str, _args: &[String]) -> crate::Outcome {
    crate::Outcome::Unported // a helper, not a command
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command as P;

    fn repo(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("kit-check-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let d = std::fs::canonicalize(&d).unwrap();
        let g = |args: &[&str]| {
            P::new("git").args(args).current_dir(&d).env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@t")
                .env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@t").output().unwrap()
        };
        g(&["init", "-q"]);
        std::fs::write(d.join("a"), "1").unwrap();
        g(&["add", "-A"]);
        g(&["commit", "-qm", "one"]);
        d
    }

    fn head(d: &Path) -> String {
        git(d, &["rev-parse", "HEAD"]).unwrap()
    }

    #[test]
    fn skips_when_inputs_are_unchanged_and_reports_each_outcome() {
        let d = repo("skip");
        let first = head(&d);
        std::fs::write(d.join("b"), "2").unwrap();
        P::new("git").args(["add", "b"]).current_dir(&d).output().unwrap();
        P::new("git").args(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "b"]).current_dir(&d).output().unwrap();
        let sha = head(&d);
        let log = d.join("log");
        let mut out = File::create(&log).unwrap();
        let c = |run: &str, inputs: &[&str]| CheckRule {
            name: "t".into(),
            run: run.into(),
            inputs: Some(inputs.iter().map(|s| s.to_string()).collect()),
        };
        assert_eq!(run_check(&d, &c("true", &["a"]), Some(&first), &sha, &mut out), Ran::Skipped);
        assert_eq!(run_check(&d, &c("true", &["b"]), Some(&first), &sha, &mut out), Ran::Passed);
        assert_eq!(run_check(&d, &c("echo hi; exit 3", &[]), Some(&first), &sha, &mut out), Ran::Failed);
        assert_eq!(run_check(&d, &c("exit 127", &[]), None, &sha, &mut out), Ran::Unavailable);
        let text = std::fs::read_to_string(&log).unwrap();
        let want = format!(
            "== t: inputs unchanged since {}, skipped\n== t: true\n== t: ok in 0s\n== t: echo hi; exit 3\nhi\n== t: FAILED in 0s\n== t: exit 127\n== t: UNAVAILABLE (command not found)\n",
            &first[..10]
        );
        assert_eq!(text, want);
        let _ = std::fs::remove_dir_all(&d);
    }
}
