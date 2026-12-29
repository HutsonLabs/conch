//! `kit status [--json] [--all] [PATH...]`: per repo, main's verify, the integration branch, jj,
//! each agent worktree with its land target and pending count, and the trace URL.
//!
//! Python: kit/bin/kit `status_main`, `repo_status`, `print_status`, `trace_url`,
//! `tailscale_ip`. `--all` adds kit reap's list of repos (install/reap.rs's `Reaper::repos`).

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::core::config::load;
use crate::core::pyjson::{dumps, dumps_with, loads, Py};
use crate::core::repo::{cwd, name_of, py_str, root_of, toplevel};
use crate::core::state::{now, user_state};
use crate::pyobj;
use crate::ws::list::{listing, py_text};
use crate::Outcome;

/// How long a Tailscale address is reused, so a hook doesn't run the CLI each time.
pub const TS_CACHE: f64 = 600.0;

/// This machine's Tailscale IPv4 (local CLI, cached in ~/.local/state/devkit/tailscale.json), or
/// None. `KIT_TAILSCALE_IP` overrides ("" = none).
pub fn tailscale_ip() -> Option<String> {
    if let Some(v) = std::env::var_os("KIT_TAILSCALE_IP") {
        return Some(v.to_string_lossy().into_owned()).filter(|v| !v.is_empty());
    }
    let cache = user_state().join("tailscale.json");
    if let Some(c) = std::fs::read_to_string(&cache).ok().and_then(|t| loads(&t).ok()) {
        let t = match c.get("t") {
            Some(Py::Float(f)) => Some(*f),
            Some(Py::Int(n)) => Some(*n as f64),
            _ => None,
        };
        if let (Some(t), Some(ip)) = (t, c.get("ip")) {
            if now() - t < TS_CACHE {
                return match ip {
                    Py::Str(s) => Some(s.clone()),
                    _ => None,
                };
            }
        }
    }
    let mut ip = None;
    let app = PathBuf::from("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
    let cli = crate::core::jj::which("tailscale").into_iter().chain([app]).find(|p| p.is_file());
    if let Some(cli) = cli {
        let o = crate::core::run::Cmd::new(cli).args(["ip", "-4"]).timeout(std::time::Duration::from_secs(1)).output();
        ip = o.stdout.split_whitespace().next().map(str::to_string);
    }
    let _ = std::fs::write(&cache, dumps(&pyobj! { "ip" => ip.clone(), "t" => now() }));
    ip
}

/// The URL `kit trace url` prints for a repo with `[trace]` in .devkit.toml, else None. Bound wide
/// (0.0.0.0): the Tailscale address when there is one.
pub fn trace_url(raw: &toml::Table) -> Option<String> {
    let tr = raw.get("trace")?.as_table()?;
    let port = match tr.get("port") {
        None => "12049".to_string(),
        Some(toml::Value::String(s)) => s.clone(),
        Some(other) => toml_text(other),
    };
    let host = match tr.get("host") {
        None => "127.0.0.1".to_string(),
        Some(other) => toml_text(other),
    };
    if host == "0.0.0.0" || host == "::" {
        if let Some(ts) = tailscale_ip() {
            return Some(format!("http://{ts}:{port}/"));
        }
    } else if host != "127.0.0.1" && host != "localhost" {
        return Some(format!("http://{host}:{port}/"));
    }
    Some(format!("http://127.0.0.1:{port}/"))
}

/// What `kit release` runs here (`[release]` run, or command), else None.
fn release(raw: &toml::Table) -> Option<String> {
    let rel = raw.get("release")?.as_table()?;
    let run = |k: &str| rel.get(k).and_then(toml::Value::as_str).filter(|v| !v.is_empty());
    run("run").or_else(|| run("command")).map(str::to_string)
}

/// Python's `str()` of a TOML value.
fn toml_text(v: &toml::Value) -> String {
    match v {
        toml::Value::String(s) => s.clone(),
        toml::Value::Integer(n) => n.to_string(),
        toml::Value::Float(f) => crate::core::pyjson::dumps(&Py::Float(*f)),
        toml::Value::Boolean(b) => if *b { "True" } else { "False" }.into(),
        _ => String::new(),
    }
}

/// `kit status --json`'s object for one repo.
pub fn repo_status(top: &Path) -> Py {
    let data = listing(top);
    let root = data.root.clone();
    let m = &data.main;
    let mut rows = Vec::new();
    for r in &data.rows {
        if Path::new(&r.path) == root {
            continue;
        }
        let d = r.dirty.unwrap_or_default();
        rows.push(pyobj! {
            "name" => r.workspace.clone().unwrap_or_else(|| name_of(Path::new(&r.path))),
            "path" => r.path.as_str(),
            "kind" => if r.workspace.is_some() { "jj" } else { "git" },
            "branch" => r.branch.clone(), "target" => r.target.as_str(), "pending" => r.ahead, "behind" => r.behind,
            "state" => r.state, "dirty" => d.any(), "conflicted" => d.conflicted, "activity" => r.activity,
            "session" => r.session.clone(), "prunable" => r.prunable,
        });
    }
    let current = m.sha.as_ref().is_some_and(|s| matches!(&m.verify_sha, Py::Str(v) if v == s));
    let raw = load(&root).ok().flatten().map(|c| c.raw).unwrap_or_default();
    pyobj! {
        "name" => name_of(&root), "root" => py_str(&root), "integration" => m.branch.as_str(),
        "main" => pyobj! { "branch" => m.branch.as_str(), "sha" => m.sha.clone(), "verify" => m.verify.clone(),
                           "verify_sha" => m.verify_sha.clone(), "current" => current, "failed" => m.failed.clone() },
        "jj" => root.join(".jj").is_dir(), "worktrees" => Py::List(rows), "trace" => trace_url(&raw),
        "release" => release(&raw),
    }
}

fn s(v: Option<&Py>) -> String {
    v.map(py_text).unwrap_or_default()
}

/// The human lines for one repo.
pub fn print_status(st: &Py) -> String {
    let m = st.get("main").cloned().unwrap_or(Py::Null);
    let failed = m.get("failed").cloned().unwrap_or(Py::Null);
    let mut verify = s(m.get("verify"));
    if failed.truthy() {
        if let Py::List(l) = &failed {
            verify = format!("{verify} ({})", l.iter().map(py_text).collect::<Vec<_>>().join(", "));
        }
    }
    let sha = match m.get("sha") {
        Some(Py::Str(x)) if !x.is_empty() => format!(" @ {}", x.chars().take(8).collect::<String>()),
        _ => String::new(),
    };
    let jj = if st.get("jj").is_some_and(Py::truthy) { "  jj" } else { "" };
    let mut out = format!("{}  {}{sha}  main: {verify}{jj}  ({})\n", s(st.get("name")), s(m.get("branch")), s(st.get("root")));
    if let Some(Py::Str(t)) = st.get("trace") {
        out.push_str(&format!("  trace {t}\n"));
    }
    let rows = match st.get("worktrees") {
        Some(Py::List(l)) => l.clone(),
        _ => Vec::new(),
    };
    for w in &rows {
        let flag = |k: &str, word: &str| if w.get(k).is_some_and(Py::truthy) { word.to_string() } else { String::new() };
        let bits = [
            format!("→ {}", s(w.get("target"))),
            format!("{} pending", s(w.get("pending"))),
            w.get("state").filter(|v| v.truthy()).map(py_text).unwrap_or_default(),
            flag("dirty", "dirty"),
            w.get("activity").filter(|v| v.truthy()).map(py_text).unwrap_or_default(),
            flag("prunable", "prunable"),
        ];
        let bits: Vec<String> = bits.into_iter().filter(|b| !b.is_empty()).collect();
        out.push_str(&format!("  {}  {}\n", s(w.get("name")), bits.join("  ")));
    }
    if rows.is_empty() {
        out.push_str("  no agent workspaces\n");
    }
    out
}

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    let as_json = rest.iter().any(|a| a == "--json");
    if let Some(bad) = rest.iter().find(|a| a.starts_with('-') && *a != "--json" && *a != "--all") {
        eprintln!("kit status: unknown option {bad} (kit status [--json] [--all] [PATH...])");
        return Outcome::Exit(2);
    }
    let mut paths: Vec<String> = rest.iter().filter(|a| !a.starts_with('-')).cloned().collect();
    if rest.iter().any(|a| a == "--all") {
        // Every repo kit knows: kit reap's (hygiene.toml's roots and those a session opened).
        let all = crate::install::reap::Reaper::new(true).repos();
        paths.extend(all.iter().map(|p| p.to_string_lossy().into_owned()));
    }
    if paths.is_empty() {
        paths.push(cwd().to_string_lossy().into_owned());
    }
    let (mut rc, mut seen) = (0, HashSet::new());
    for p in paths {
        let path = PathBuf::from(&p);
        let top = if path.exists() { toplevel(&crate::core::repo::resolve(&path)) } else { None };
        let Some(top) = top else {
            rc = 2;
            if as_json {
                println!("{}", dumps(&pyobj! { "root" => py_str(&path), "error" => "not a git checkout" }));
            } else {
                eprintln!("kit status: {}: not a git checkout", py_str(&path));
            }
            continue;
        };
        let root = root_of(&top).unwrap_or_else(|| top.clone());
        if !seen.insert(root) {
            continue;
        }
        let st = repo_status(&top);
        if as_json {
            println!("{}", dumps_with(&st, None, true));
        } else {
            print!("{}", print_status(&st));
        }
    }
    Outcome::Exit(rc)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table(text: &str) -> toml::Table {
        toml::from_str(text).unwrap()
    }

    #[test]
    fn trace_urls() {
        assert_eq!(trace_url(&table("")), None);
        assert_eq!(trace_url(&table("trace = 1")), None);
        assert_eq!(trace_url(&table("[trace]\nport = 12345\n")).as_deref(), Some("http://127.0.0.1:12345/"));
        assert_eq!(trace_url(&table("[trace]\nhost = \"box.lan\"\n")).as_deref(), Some("http://box.lan:12049/"));
        assert_eq!(trace_url(&table("[trace]\nhost = \"localhost\"\n")).as_deref(), Some("http://127.0.0.1:12049/"));
    }

    #[test]
    fn the_release_command() {
        assert_eq!(release(&table("")), None);
        assert_eq!(release(&table("[release]\n")), None);
        assert_eq!(release(&table("[release]\nrun = \"\"\ncommand = \"x y\"\n")).as_deref(), Some("x y"));
    }

    #[test]
    fn human_lines() {
        let st = pyobj! {
            "name" => "repo", "root" => "/r", "integration" => "main",
            "main" => pyobj! { "branch" => "main", "sha" => "0123456789", "verify" => "red", "verify_sha" => Py::Null, "current" => false, "failed" => vec!["tests"] },
            "jj" => true,
            "worktrees" => Py::List(vec![pyobj! { "name" => "a", "target" => "main", "pending" => 2, "state" => "ahead", "dirty" => true, "activity" => Py::Null, "prunable" => false }]),
            "trace" => "http://127.0.0.1:1/",
        };
        assert_eq!(
            print_status(&st),
            "repo  main @ 01234567  main: red (tests)  jj  (/r)\n  trace http://127.0.0.1:1/\n  a  → main  2 pending  ahead  dirty\n"
        );
    }
}
