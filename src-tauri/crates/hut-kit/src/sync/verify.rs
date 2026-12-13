//! `kit verify [DIR]`: run main's checks now, in the foreground, and record the result where
//! `kit status`, `kit list`, the statusline and the context hook read it.
//!
//! Python: kit/bin/kit `supersede`, `verify`, and main's `verify` branch.
//!
//! State, in the common git dir's `devkit/` (one per repo):
//! - `verify.json` (`json.dumps(indent=1)`): `sha`, `started`, `status` (running, red, green),
//!   `failed` (names; `sync` when sync --check found drift), `green` (check name → the sha it last
//!   passed at), `unavailable` (checks that exited 127, only when there are some), `finished`.
//! - `verify.log`: `verify <repo> @ <sha10>`, then each check's section (sync/check.rs).
//! - `verify.pid`, `verify.lock`: one verify per repo; a newer one stops the running one.
//!
//! A repo with no `[[check]]` records green (or red for sync drift) like any other: what follows
//! main moving (core::kit::after_main_moved) runs it whenever a verify state exists, so a landing
//! that removes the last check doesn't leave an old red behind.

use std::fs::File;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use super::check::{run_check, Ran, RUNNING};
use super::sync::{bad_pattern, locked_sync, sync, Fail};
use crate::core::config::load;
use crate::core::notify::notify;
use crate::core::pyjson::{dumps_with, loads, Py};
use crate::core::repo::{common_state, name_of, py_str, root_of, toplevel};
use crate::core::run::git_check;
use crate::core::state::now;
use crate::Outcome;

extern "C" fn stop(_: libc::c_int) {
    let pgid = RUNNING.load(Ordering::SeqCst);
    // SAFETY: killpg and _exit are async-signal-safe.
    unsafe {
        if pgid > 0 {
            libc::killpg(pgid, libc::SIGTERM);
        }
        libc::_exit(143);
    }
}

/// One verify per repo: stop the running one (it stops its check) and wait for it to exit. The
/// lock is held while the returned file is open.
fn supersede(st: &Path) -> Result<File, Fail> {
    let pidf = st.join("verify.pid");
    if let Some(pid) = std::fs::read_to_string(&pidf).ok().and_then(|t| t.trim().parse::<i32>().ok()) {
        if pid != std::process::id() as i32 {
            // SAFETY: a plain kill; errors (no such process, not ours) are ignored as Python does.
            unsafe { libc::kill(pid, libc::SIGTERM) };
        }
    }
    let lock = File::create(st.join("verify.lock")).map_err(|e| format!("verify.lock: {e}"))?;
    // SAFETY: flock on a descriptor we own.
    unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) };
    std::fs::write(&pidf, std::process::id().to_string()).map_err(|e| format!("verify.pid: {e}"))?;
    Ok(lock)
}

/// What a verify found.
pub struct Verdict {
    pub status: String,
    pub failed: Vec<String>,
}

struct Record {
    sha: String,
    started: f64,
    status: String,
    failed: Vec<String>,
    green: Py,
    unavailable: Vec<String>,
    finished: Option<f64>,
}

impl Record {
    fn json(&self) -> String {
        let mut o = crate::pyobj! {
            "sha" => self.sha.as_str(), "started" => self.started, "status" => self.status.as_str(),
            "failed" => self.failed.clone(), "green" => self.green.clone(),
        };
        if !self.unavailable.is_empty() {
            o.set("unavailable", self.unavailable.clone());
        }
        if let Some(f) = self.finished {
            o.set("finished", f);
        }
        dumps_with(&o, Some(1), false)
    }
}

fn short(s: &str, n: usize) -> &str {
    s.char_indices().nth(n).map_or(s, |(i, _)| &s[..i])
}

/// Run main's checks on the main checkout at its HEAD; record the result in the common git dir.
pub fn verify(root: &Path) -> Result<Verdict, Fail> {
    let cfg = load(root)?.unwrap_or_default();
    let st = common_state(root);
    // SAFETY: installing a handler that only calls async-signal-safe functions.
    unsafe { libc::signal(libc::SIGTERM, stop as *const () as libc::sighandler_t) };
    let _lock = supersede(&st)?;
    let sha = git_check(root, &["rev-parse", "HEAD"])?;
    let name = name_of(root);
    let log: PathBuf = st.join("verify.log");
    let vf = st.join("verify.json");
    let prev = if vf.exists() {
        let text = std::fs::read_to_string(&vf).map_err(|e| format!("{}: {e}", py_str(&vf)))?;
        loads(&text)?
    } else {
        Py::Obj(Vec::new())
    };
    let mut rec = Record {
        sha: sha.clone(),
        started: now(),
        status: "running".into(),
        failed: Vec::new(),
        green: prev.get("green").cloned().unwrap_or(Py::Obj(Vec::new())),
        unavailable: Vec::new(),
        finished: None,
    };
    let write = |rec: &Record| std::fs::write(&vf, rec.json()).map_err(|e| format!("{}: {e}", py_str(&vf)));
    write(&rec)?;
    let mut out = File::create(&log).map_err(|e| format!("{}: {e}", py_str(&log)))?;
    let _ = writeln!(out, "verify {name} @ {}", short(&sha, 10));

    locked_sync(root, false, true)?;
    let drift = sync(root, true, false)?;
    if !drift.is_empty() {
        rec.failed.push("sync".into());
        let _ = write!(out, "== sync --check: out of line (edit the source, then `kit sync`)\n{}\n", drift.join("\n"));
    }

    for c in &cfg.check {
        let last = match rec.green.get(&c.name) {
            Some(Py::Str(s)) => Some(s.clone()),
            _ => None,
        };
        match run_check(root, c, last.as_deref(), &sha, &mut out) {
            Ran::Skipped => {}
            Ran::Unavailable => rec.unavailable.push(c.name.clone()),
            Ran::Failed => rec.failed.push(c.name.clone()),
            Ran::Passed => rec.green.set(&c.name, sha.as_str()),
        }
    }
    drop(out);
    rec.status = if rec.failed.is_empty() { "green" } else { "red" }.into();
    rec.finished = Some(now());
    write(&rec)?;
    if !rec.failed.is_empty() {
        notify(
            &format!("{name}: main is red"),
            &format!("{} failed at {}. Log: {}", rec.failed.join(", "), short(&sha, 8), py_str(&log)),
        );
    } else if matches!(prev.get("status"), Some(Py::Str(s)) if s == "red") {
        notify(&format!("{name}: main is green again"), short(&sha, 8));
    }
    Ok(Verdict { status: rec.status, failed: rec.failed })
}

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    let args: Vec<&String> = rest.iter().filter(|a| !a.starts_with("--")).collect();
    let here = crate::core::repo::cwd();
    let Some(top) = toplevel(args.first().map_or(here.as_path(), |a| Path::new(a.as_str()))) else {
        eprintln!("kit: not in a git checkout");
        return Outcome::Exit(2);
    };
    let root = root_of(&top).unwrap_or_else(|| top.clone());
    match load(&root) {
        Ok(cfg) => {
            if let Some(e) = cfg.as_ref().and_then(bad_pattern) {
                eprintln!("kit verify: {e}");
                return Outcome::Exit(1);
            }
        }
        Err(e) => {
            eprintln!("kit verify: {e}");
            return Outcome::Exit(1);
        }
    }
    match verify(&root) {
        Ok(v) => {
            let failed = if v.failed.is_empty() { String::new() } else { format!(": {}", v.failed.join(", ")) };
            println!("{}{failed}  (log: {})", v.status, py_str(&common_state(&top).join("verify.log")));
            Outcome::Exit(if v.failed.is_empty() { 0 } else { 1 })
        }
        Err(e) => {
            eprintln!("kit verify: {e}");
            Outcome::Exit(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn record_keys_in_pythons_order() {
        let mut r = Record {
            sha: "abc".into(),
            started: 1.5,
            status: "running".into(),
            failed: vec![],
            green: crate::pyobj! { "t" => "abc" },
            unavailable: vec![],
            finished: None,
        };
        assert_eq!(
            r.json(),
            "{\n \"sha\": \"abc\",\n \"started\": 1.5,\n \"status\": \"running\",\n \"failed\": [],\n \"green\": {\n  \"t\": \"abc\"\n }\n}"
        );
        r.unavailable.push("lint".into());
        r.failed.push("sync".into());
        r.status = "red".into();
        r.finished = Some(2.0);
        let j = r.json();
        assert!(j.ends_with("\"unavailable\": [\n  \"lint\"\n ],\n \"finished\": 2.0\n}"), "{j}");
        assert!(j.contains("\"failed\": [\n  \"sync\"\n ]"), "{j}");
    }
}
