//! What kit is doing in a repo now, for a program that shows it (`kit jobs --json`): a landing
//! (`kit merge`, the stop hooks' too), a release, a `kit run`.
//!
//! One JSON file per job in `<common git dir>/devkit/jobs/<kind>-<pid>-<n>.json`, written whole at
//! each step: `kind` (merge, release, run), `name`, `pid`, `started`, `step`, `log`, and once it
//! ended `finished`, `ok`, `note`. A job whose process died under it has no `finished`; the reader
//! says `lost`. Verify keeps its own state (sync/verify.rs), which `kit jobs` reads as a job too.
//!
//! Best effort throughout: a job that can't be written changes nothing about the work. No command
//! line is kept, only the name `kit run` gives its log.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use super::pyjson::{dumps, loads, Py};
use super::repo::state_dir;
use super::state::now;
use crate::pyobj;

/// Seconds a finished job is still listed.
pub const KEEP: f64 = 3600.0;
/// The most a step or note says.
const MAX_TEXT: usize = 300;

/// One job under way. Dropped without [`Job::finish`], it is forgotten: nothing was done.
pub struct Job {
    file: Option<PathBuf>,
    rec: Py,
}

fn first_line(text: &str) -> String {
    text.lines().next().unwrap_or("").chars().take(MAX_TEXT).collect()
}

impl Job {
    pub fn start(top: &Path, kind: &str, name: &str, step: &str) -> Job {
        static N: AtomicU32 = AtomicU32::new(0);
        let pid = std::process::id();
        let file = state_dir(top, true).map(|d| d.join("jobs")).and_then(|d| {
            std::fs::create_dir_all(&d).ok()?;
            prune(&d);
            Some(d.join(format!("{kind}-{pid}-{}.json", N.fetch_add(1, Ordering::Relaxed))))
        });
        let rec = pyobj! {
            "kind" => kind, "name" => first_line(name), "pid" => i64::from(pid), "started" => now(), "step" => first_line(step),
        };
        let job = Job { file, rec };
        job.write();
        job
    }

    /// One that is kept nowhere.
    pub fn none() -> Job {
        Job { file: None, rec: Py::obj() }
    }

    pub fn log(&mut self, log: &str) {
        self.rec.set("log", log);
        self.write();
    }

    pub fn step(&mut self, step: &str) {
        self.rec.set("step", first_line(step));
        self.write();
    }

    pub fn finish(mut self, ok: bool, note: &str) {
        self.rec.set("finished", now());
        self.rec.set("ok", ok);
        self.rec.set("note", first_line(note));
        self.write();
        self.file = None;
    }

    fn write(&self) {
        let Some(f) = &self.file else { return };
        let tmp = f.with_extension("tmp");
        if std::fs::write(&tmp, dumps(&self.rec)).is_ok() {
            let _ = std::fs::rename(&tmp, f);
        }
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        if let Some(f) = &self.file {
            let _ = std::fs::remove_file(f);
        }
    }
}

fn num(v: &Py, key: &str) -> Option<f64> {
    v.get(key).and_then(|n| n.float().or_else(|| n.int().map(|i| i as f64)))
}

pub fn alive(pid: i64) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
    // SAFETY: signal 0 only checks.
    pid > 0 && (unsafe { libc::kill(pid, 0) } == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM))
}

fn records(dir: &Path) -> Vec<(PathBuf, Py)> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .filter_map(|p| Some((p.clone(), loads(&std::fs::read_to_string(&p).ok()?).ok()?)))
        .collect()
}

/// When a record stops being worth listing: [`KEEP`] after its end, or after its start once its
/// process is gone.
fn is_old(rec: &Py) -> bool {
    let running = rec.get("finished").is_none() && rec.get("pid").and_then(Py::int).is_some_and(alive);
    let last = num(rec, "finished").or_else(|| num(rec, "started")).unwrap_or(0.0);
    !running && now() - last > KEEP
}

fn prune(dir: &Path) {
    for (f, rec) in records(dir) {
        if is_old(&rec) {
            let _ = std::fs::remove_file(f);
        }
    }
}

/// The repo's jobs, newest first, each with `state`: running, ok, failed or lost.
pub fn jobs(top: &Path) -> Vec<Py> {
    let Some(dir) = state_dir(top, true).map(|d| d.join("jobs")) else { return Vec::new() };
    let mut out: Vec<Py> = records(&dir).into_iter().map(|(_, r)| r).filter(|r| !is_old(r)).collect();
    for r in &mut out {
        let state = match (r.get("ok"), r.get("pid").and_then(Py::int)) {
            (Some(ok), _) if ok.truthy() => "ok",
            (Some(_), _) => "failed",
            (None, Some(pid)) if alive(pid) => "running",
            _ => "lost",
        };
        r.set("state", state);
    }
    out.sort_by(|a, b| num(b, "started").unwrap_or(0.0).total_cmp(&num(a, "started").unwrap_or(0.0)));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("kit-jobs-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        std::process::Command::new("git").args(["init", "-q"]).current_dir(&d).output().unwrap();
        d
    }

    fn said(j: &Py) -> (String, String, String) {
        let s = |k: &str| j.get(k).and_then(Py::as_str).unwrap_or("").to_string();
        (s("state"), s("step"), s("note"))
    }

    #[test]
    fn a_job_is_listed_from_its_start_to_an_hour_past_its_end() {
        let d = repo("life");
        let mut job = Job::start(&d, "merge", "agent-a", "rebasing");
        assert_eq!(said(&jobs(&d)[0]), ("running".into(), "rebasing".into(), "".into()));
        job.step("moving main\nmore");
        assert_eq!(said(&jobs(&d)[0]).1, "moving main");
        job.finish(false, "conflicts");
        assert_eq!(said(&jobs(&d)[0]), ("failed".into(), "moving main".into(), "conflicts".into()));
        drop(Job::start(&d, "merge", "agent-b", "looking"));
        assert_eq!(jobs(&d).len(), 1, "one that did nothing leaves nothing");

        let dir = state_dir(&d, true).unwrap().join("jobs");
        let put = |name: &str, rec: Py| std::fs::write(dir.join(name), dumps(&rec)).unwrap();
        // No process has pid 2^31 - 1 (macOS stops at 99999, Linux at 2^22).
        put("run-a.json", pyobj! { "kind" => "run", "pid" => 2_147_483_647_i64, "started" => now() - 5.0, "step" => "" });
        put("run-b.json", pyobj! { "kind" => "run", "pid" => 1_i64, "started" => 1.0, "finished" => 2.0, "ok" => true });
        put("run-c.json", pyobj! { "kind" => "run", "pid" => 2_147_483_647_i64, "started" => 1.0 });
        std::fs::write(dir.join("run-d.json"), "{").unwrap();
        let states: Vec<String> = jobs(&d).iter().map(|j| said(j).0).collect();
        assert_eq!(states, ["failed", "lost"]);
        Job::start(&d, "run", "x", "").finish(true, "");
        assert!(!dir.join("run-b.json").exists() && !dir.join("run-c.json").exists() && dir.join("run-a.json").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn outside_a_repo_nothing_is_kept() {
        let d = std::env::temp_dir().join(format!("kit-jobs-none-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        Job::start(&d, "run", "x", "").finish(true, "");
        assert!(jobs(&d).is_empty() && std::fs::read_dir(&d).unwrap().next().is_none());
        let _ = std::fs::remove_dir_all(&d);
    }
}
