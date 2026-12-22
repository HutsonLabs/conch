//! `kit jobs [--json]`: what kit is doing in this repo now, and what ended in the last hour:
//! landings, releases, `kit run`s (core/jobs.rs) and main's verify (sync/verify.rs's state).
//!
//! `--json` prints one object, `{"now", "jobs": [{"kind", "name", "state", "step", "started",
//! "finished", "note", "log", "pid"}]}`, newest first; `state` is running, ok, failed or lost (its
//! process is gone and it never said how it ended). Keys that don't apply are left out.

use std::path::Path;

use crate::core::config::load;
use crate::core::jobs::{alive, jobs, KEEP};
use crate::core::pyjson::{dumps, loads, Py};
use crate::core::repo::{common_state, cwd, py_str, root_of, toplevel};
use crate::core::state::now;
use crate::pyobj;
use crate::sync::run::human;
use crate::Outcome;

/// Where a verify is, from its log: the check running now, and how many of `checks` it has come to.
fn verify_step(log: &str, checks: &[(String, String)]) -> String {
    let lines: Vec<&str> = log.lines().collect();
    let begun = |(name, run): &(String, String)| {
        let head = run.lines().next().unwrap_or("");
        lines.iter().any(|l| {
            l.strip_prefix("== ").and_then(|l| l.strip_prefix(name.as_str())).and_then(|l| l.strip_prefix(": ")).is_some_and(|said| {
                said == head || said.starts_with("inputs unchanged since ")
            })
        })
    };
    match checks.iter().rposition(begun) {
        Some(i) => format!("{} ({} of {})", checks[i].0, i + 1, checks.len()),
        None => "kit sync".into(),
    }
}

fn verify_job(root: &Path) -> Option<Py> {
    let st = common_state(root);
    let v = loads(&std::fs::read_to_string(st.join("verify.json")).ok()?).ok()?;
    let status = v.get("status").and_then(Py::as_str)?;
    let time = |k: &str| v.get(k).and_then(|n| n.float().or_else(|| n.int().map(|i| i as f64)));
    let started = time("started")?;
    if status != "running" && now() - time("finished").unwrap_or(started) > KEEP {
        return None;
    }
    let pid = std::fs::read_to_string(st.join("verify.pid")).ok().and_then(|t| t.trim().parse::<i64>().ok());
    let sha: String = v.get("sha").and_then(Py::as_str).unwrap_or("").chars().take(8).collect();
    let log = st.join("verify.log");
    let state = match status {
        "running" if pid.is_some_and(alive) => "running",
        "green" => "ok",
        "red" => "failed",
        _ => "lost",
    };
    if state == "lost" && now() - started > KEEP {
        return None;
    }
    let mut o = pyobj! { "kind" => "verify", "name" => format!("main @ {sha}"), "state" => state, "started" => started };
    if state == "running" {
        let checks: Vec<(String, String)> =
            load(root).ok().flatten().map(|c| c.check.into_iter().map(|c| (c.name, c.run)).collect()).unwrap_or_default();
        let text = std::fs::read(&log).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
        o.set("step", verify_step(&text, &checks));
        o.set("pid", pid);
    }
    if let Some(f) = time("finished") {
        o.set("finished", f);
    }
    if let Some(Py::List(failed)) = v.get("failed").filter(|f| f.truthy()) {
        o.set("note", failed.iter().filter_map(Py::as_str).collect::<Vec<_>>().join(", "));
    }
    o.set("log", py_str(&log));
    Some(o)
}

/// Every job of the repo `top` is in, newest first.
pub fn listed(top: &Path) -> Vec<Py> {
    let root = root_of(top).unwrap_or_else(|| top.to_path_buf());
    let started = |j: &Py| j.get("started").and_then(Py::float).unwrap_or(0.0);
    let mut out = jobs(top);
    if let Some(v) = verify_job(&root) {
        let at = out.iter().position(|j| started(j) < started(&v)).unwrap_or(out.len());
        out.insert(at, v);
    }
    out
}

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    if let Some(bad) = rest.iter().find(|a| *a != "--json") {
        eprintln!("kit jobs: unknown argument {bad} (kit jobs [--json])");
        return Outcome::Exit(2);
    }
    let Some(top) = toplevel(&cwd()) else {
        eprintln!("kit: not in a git checkout");
        return Outcome::Exit(2);
    };
    let list = listed(&top);
    if !rest.is_empty() {
        println!("{}", dumps(&pyobj! { "now" => now(), "jobs" => Py::List(list) }));
        return Outcome::Exit(0);
    }
    if list.is_empty() {
        println!("nothing running, and nothing ended in the last hour");
    }
    for j in &list {
        let s = |k: &str| j.get(k).and_then(Py::as_str).unwrap_or("");
        let t = |k: &str| j.get(k).and_then(Py::float);
        let took = human(t("finished").unwrap_or_else(now) - t("started").unwrap_or_else(now));
        let what = if s("state") == "running" { s("step") } else { s("note") };
        let bits: Vec<&str> = [s("kind"), s("name"), s("state"), &took, what].into_iter().filter(|b| !b.is_empty()).collect();
        println!("{}", bits.join("  "));
    }
    Outcome::Exit(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_verify_says_which_check_it_is_at() {
        let checks: Vec<(String, String)> =
            [("ui", "bun test"), ("rust", "cargo test\nmore"), ("lint", "x")].map(|(a, b)| (a.to_string(), b.to_string())).to_vec();
        assert_eq!(verify_step("verify r @ abc\n", &checks), "kit sync");
        assert_eq!(verify_step("verify r @ abc\n== ui: inputs unchanged since 123, skipped\n", &checks), "ui (1 of 3)");
        assert_eq!(verify_step("== ui: bun test\n== ui: ok in 3s\n== rust: cargo test\nmore\n== lint: something printed\n", &checks), "rust (2 of 3)");
    }

    #[test]
    fn mains_verify_is_a_job_while_it_runs_and_for_an_hour() {
        let d = std::env::temp_dir().join(format!("kit-jobs-verify-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        std::process::Command::new("git").args(["init", "-q"]).current_dir(&d).output().unwrap();
        assert!(listed(&d).is_empty());
        let st = common_state(&d);
        let put = |rec: Py| std::fs::write(st.join("verify.json"), dumps(&rec)).unwrap();
        std::fs::write(st.join("verify.pid"), std::process::id().to_string()).unwrap();
        put(pyobj! { "sha" => "0123456789", "started" => now() - 10.0, "status" => "running", "failed" => Py::List(vec![]) });
        let j = &listed(&d)[0];
        assert_eq!((j.get("state"), j.get("name")), (Some(&Py::from("running")), Some(&Py::from("main @ 01234567"))));
        std::fs::write(st.join("verify.pid"), "2147483647").unwrap();
        assert_eq!(listed(&d)[0].get("state"), Some(&Py::from("lost")), "its process is gone");
        put(pyobj! { "sha" => "0", "started" => 1.0, "finished" => now() - 5.0, "status" => "red", "failed" => vec!["ui", "rust"] });
        assert_eq!(listed(&d)[0].get("note"), Some(&Py::from("ui, rust")));
        put(pyobj! { "sha" => "0", "started" => 1.0, "finished" => 2.0, "status" => "green", "failed" => Py::List(vec![]) });
        assert!(listed(&d).is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }
}
