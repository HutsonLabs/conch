//! `kit hook context`: SessionStart. kit's rules when CLAUDE.md doesn't give them (hooks/rules.rs),
//! then a few lines, only those that apply: main is red; the epic
//! and its rule; other live sessions here and the files they changed; named machines; secret
//! names; how this repo releases; its trace URL; jj. Local files and git only (never the
//! network), and never fails: each line is a courtesy (Python's `quietly`).
//!
//! Python: kit/bin/kit:hook_context, context_lines, red_main, epic_line, peers, peers_line,
//! hosts_line, secrets_line, release_line, tailscale_ip, trace_line, jj_line;
//! hygiene.py:register. `context_lines` serves UserPromptSubmit too (hooks/prompt.rs).

use std::path::{Path, PathBuf};

use super::common::{cwd, head, run_hook, s_or_empty, short, toml_str, toml_truthy, R};
use super::rules::{rules, To};
use crate::core::integration::{active_epic, flow, home_branch, integration};
use crate::core::pyjson::{self, Py};
use crate::core::repo::{common_state, name_of, py_str, root_of, toplevel, MANIFEST};
use crate::core::run::{git, Cmd};
use crate::core::state::{activity, home, now, session_file, short_hash, user_config, user_state, STALE_WORKING};
use crate::pyobj;
use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    run_hook("context", |data| -> R<()> {
        let Some(top) = toplevel(&cwd(data)) else { return Ok(()) };
        let lines = context_lines(data, &top);
        if !lines.is_empty() {
            println!("{}", lines.join("\n"));
        }
        Ok(())
    })
}

/// The context lines for a session at `top`: all of them at SessionStart (`hook_event_name`
/// missing counts as SessionStart), the repo's state on a prompt.
pub fn context_lines(data: &Py, top: &Path) -> Vec<String> {
    let Some(root) = root_of(top) else { return Vec::new() };
    let start = match data.get("hook_event_name") {
        None => true,
        Some(Py::Str(e)) => e == "SessionStart",
        Some(_) => false,
    };
    if start {
        register(&root);
    }
    let session = s_or_empty(data, "session_id");
    let mut lines = vec![red_main(&root), epic_line(&root), peers_line(&root, top, &session, start)];
    if start {
        // kit's load(): the manifest as tomllib reads it, whatever its keys hold.
        let cfg: toml::Table = std::fs::read_to_string(root.join(MANIFEST))
            .ok()
            .and_then(|t| toml::from_str(&t).ok())
            .unwrap_or_default();
        lines.insert(0, rules(&root, To::Session));
        lines.extend([hosts_line(), secrets_line(), release_line(&cfg), trace_line(&root, &cfg), jj_line(&root)]);
    }
    lines.into_iter().flatten().collect()
}

/// hygiene.py's `register`: remembers a repo a session opened, so `kit reap` finds repos outside
/// its roots. One file per repo in ~/.local/state/devkit/repos/.
pub fn register(root: &Path) {
    let d = home().join(".local").join("state").join("devkit").join("repos");
    if std::fs::create_dir_all(&d).is_err() {
        return;
    }
    let f = d.join(short_hash(&py_str(root)));
    if !f.exists() {
        let _ = std::fs::write(&f, format!("{}\n", py_str(root)));
    }
}

/// Main is red (the last verify failed).
pub fn red_main(root: &Path) -> Option<String> {
    let f = common_state(root).join("verify.json");
    let v = pyjson::loads(&std::fs::read_to_string(&f).ok()?).ok()?;
    if v.get("status") != Some(&Py::from("red")) {
        return None;
    }
    let Some(Py::Str(sha)) = v.get("sha") else { return None };
    let Some(Py::List(failed)) = v.get("failed") else { return None };
    let failed: Option<Vec<String>> = failed.iter().map(|x| if let Py::Str(s) = x { Some(s.clone()) } else { None }).collect();
    Some(format!(
        "devkit: main of {} is red at {}: {} failed. Log: {}. Fix forward on main (or revert the change that broke it) \
         before stacking new work on it.",
        name_of(root),
        head(sha, 10),
        failed?.join(", "),
        py_str(&f.with_file_name("verify.log"))
    ))
}

/// Epic flow: the active epic, its PR, and the commit rule (git config only, never the network).
pub fn epic_line(root: &Path) -> Option<String> {
    if flow(root) != "epic" {
        return None;
    }
    let (home, key) = (home_branch(root), active_epic(root));
    let Some(key) = key else {
        return Some(format!(
            "devkit: {} reaches {home} only by pull request, and no epic is active. Before work \
             that commits: `kit epic start KEY` (an existing Jira epic) or `kit epic start --new \"Summary\"`.",
            name_of(root)
        ));
    };
    let summary = git(root, &["config", &format!("branch.{key}.devkitEpicSummary")]).filter(|v| !v.is_empty());
    let pr = git(root, &["config", &format!("branch.{key}.devkitPr")]).filter(|v| !v.is_empty());
    let summary = summary.map(|s| format!(" ({})", short(&s, 60))).unwrap_or_default();
    let pr = pr.map(|p| format!(", draft PR {p}")).unwrap_or_default();
    Some(format!(
        "devkit: epic {key}{summary} on branch {key}{pr}; work lands on {key}, never on {home}. Every commit starts \
         with its Jira child issue key (`kit epic task \"Summary\"` files one and prints the key); \
         kit merge files one for a commit that has none."
    ))
}

/// An adopted repo (kit jj adopt) is worked with jj; a file check, no jj call.
pub fn jj_line(root: &Path) -> Option<String> {
    root.join(".jj").is_dir().then(|| {
        "jj repo (colocated with git): make changes with jj, not git commit/rebase/merge — see the jj skill".to_string()
    })
}

/// Files listed per peer.
pub const PEER_FILES: usize = 8;

/// One other live session in the repo.
#[derive(Debug, Clone, PartialEq)]
pub struct Peer {
    pub session: String,
    pub path: String,
    pub branch: String,
    pub files: Vec<String>,
}

/// Other live sessions in this repo (activity markers), each with what its worktree changed
/// against the integration branch, committed or not; sorted by path.
pub fn peers(root: &Path, session: &str) -> Vec<Peer> {
    let t = now();
    let mut recs: Vec<(String, String)> = activity(root)
        .into_values()
        .filter_map(|r| {
            let s = r.session.filter(|s| !s.is_empty() && s != session)?;
            (t - r.t < STALE_WORKING && Path::new(&r.path).is_dir()).then_some((s, r.path))
        })
        .collect();
    if recs.is_empty() {
        return Vec::new();
    }
    recs.sort_by(|a, b| a.1.cmp(&b.1));
    let target = integration(root);
    let mut out: Vec<Peer> = std::thread::scope(|sc| {
        let handles: Vec<_> = recs
            .iter()
            .map(|(s, p)| {
                let target = &target;
                sc.spawn(move || {
                    let path = PathBuf::from(p);
                    let branch = git(&path, &["branch", "--show-current"])
                        .filter(|b| !b.is_empty())
                        .unwrap_or_else(|| "(detached)".into());
                    let diff = git(&path, &["diff", "--name-only", "--merge-base", target]).unwrap_or_default();
                    let mut files: Vec<String> = diff.lines().filter(|f| !f.is_empty()).map(str::to_string).collect();
                    files.sort();
                    Peer { session: s.clone(), path: py_str(&path), branch, files }
                })
            })
            .collect();
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// The other sessions and their files: at SessionStart (`always`), and on a prompt only when they
/// changed since this session last heard (its session file).
pub fn peers_line(root: &Path, top: &Path, session: &str, always: bool) -> Option<String> {
    let found = peers(root, session);
    let sig = Py::List(
        found
            .iter()
            .map(|p| Py::List(vec![Py::from(&p.session), Py::from(&p.path), Py::from(p.files.clone())]))
            .collect(),
    );
    if !session.is_empty() {
        let f = session_file(root, session);
        let before = std::fs::read_to_string(&f).ok().and_then(|t| pyjson::loads(&t).ok());
        let before = match before {
            Some(Py::Obj(_)) => before.as_ref().and_then(|b| b.get("peers")).cloned(),
            Some(_) => return None, // Python: AttributeError, the line is dropped
            None => None,
        };
        if before.as_ref() != Some(&sig) {
            let _ = std::fs::write(&f, pyjson::dumps(&pyobj! { "peers" => sig.clone(), "t" => now() }));
        } else if !always {
            return None;
        }
    }
    if found.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    for p in &found {
        let path = PathBuf::from(&p.path);
        let where_ = if path == top {
            "this checkout".to_string()
        } else if path == root {
            "the main checkout".to_string()
        } else if let Ok(rel) = path.strip_prefix(root) {
            py_str(rel)
        } else {
            p.path.clone()
        };
        let mut files = p.files.iter().take(PEER_FILES).cloned().collect::<Vec<_>>().join(", ");
        if p.files.len() > PEER_FILES {
            files.push_str(&format!(" +{} more", p.files.len() - PEER_FILES));
        }
        let files = if files.is_empty() { "no changes yet".to_string() } else { files };
        parts.push(format!("{} in {where_} ({}): {files}", head(&p.session, 8), p.branch));
    }
    let n = found.len();
    let advice = if found.iter().any(|p| !p.files.is_empty()) {
        "Coordinate: don't edit these files; if you must, say so."
    } else {
        "Check `kit list` before starting overlapping work."
    };
    Some(format!(
        "devkit: {n} other live session{} in {}: {}. {advice}",
        if n > 1 { "s" } else { "" },
        name_of(root),
        parts.join("; ")
    ))
}

/// Named machines from ~/.config/devkit/hosts.toml, at most 12.
pub fn hosts_line() -> Option<String> {
    let cfg = user_config("hosts.toml");
    let hosts = cfg.get("host").filter(|h| toml_truthy(h))?.as_table()?;
    let empty = toml::Table::new();
    let mut parts = Vec::new();
    for (name, h) in hosts.iter().take(12) {
        let h = h.as_table().unwrap_or(&empty);
        let addr = match h.get("addrs").filter(|a| toml_truthy(a)) {
            None => String::new(),
            Some(toml::Value::Array(a)) => a.first().map(toml_str).unwrap_or_default(),
            Some(toml::Value::String(s)) => s.chars().next().map(String::from).unwrap_or_default(),
            Some(_) => return None, // Python: not subscriptable
        };
        let user = h.get("user").filter(|u| toml_truthy(u)).map(toml_str);
        let where_ = match (&user, addr.is_empty()) {
            (Some(u), false) => format!("{u}@{addr}"),
            (_, false) => addr.clone(),
            (Some(u), true) => u.clone(),
            (None, true) => "?".into(),
        };
        let note = h
            .get("note")
            .filter(|n| toml_truthy(n))
            .map(|n| format!(" ({})", short(toml_str(n).split(';').next().unwrap_or(""), 32)))
            .unwrap_or_default();
        parts.push(format!("{name}={where_}{note}"));
    }
    Some(format!("machines: {} — use `kit host NAME` / `kit ssh NAME`; never guess user@ip", parts.join(", ")))
}

/// Secret names from ~/.config/devkit/secrets.toml (never their values), at most 20.
pub fn secrets_line() -> Option<String> {
    let cfg = user_config("secrets.toml");
    let names: Vec<&String> = match cfg.get("secret").filter(|s| toml_truthy(s)) {
        None => return None,
        Some(toml::Value::Table(t)) => t.keys().collect(),
        Some(_) => return None,
    };
    let first = names.first()?;
    let list: Vec<&str> = names.iter().take(20).map(|s| s.as_str()).collect();
    Some(format!(
        "secrets: {} — read with `kit secret get NAME` inline (e.g. TOKEN=$(kit secret get {first})); never print them",
        list.join(", ")
    ))
}

/// How this repo releases (`[release]`).
pub fn release_line(cfg: &toml::Table) -> Option<String> {
    let rel = cfg.get("release")?.as_table()?;
    let run = rel.get("run").filter(|v| toml_truthy(v)).or_else(|| rel.get("command").filter(|v| toml_truthy(v)));
    let targets: Vec<String> = match rel.get("devices").filter(|v| toml_truthy(v)) {
        None => Vec::new(),
        Some(toml::Value::String(s)) => vec![s.clone()],
        Some(toml::Value::Array(a)) => a.iter().map(toml_str).collect(),
        Some(toml::Value::Table(t)) => t.keys().cloned().collect(),
        Some(_) => return None,
    };
    let mut what = vec![run.map_or_else(|| "runs the release".to_string(), |r| format!("runs {}", toml_str(r))),
                        "waits for Spaces + :latest".to_string()];
    if !targets.is_empty() {
        what.push(format!("deploys {}", targets.join(", ")));
    }
    Some(format!("release: `kit release` ({}); don't hand-roll it or poll with sleep", what.join(", ")))
}

/// Seconds a Tailscale address is reused, so a hook doesn't run the CLI each time.
pub const TS_CACHE: f64 = 600.0;

/// This machine's Tailscale IPv4 (local CLI, cached), or None. `KIT_TAILSCALE_IP` overrides
/// (empty: none).
pub fn tailscale_ip() -> Option<String> {
    if let Some(v) = std::env::var_os("KIT_TAILSCALE_IP") {
        let v = v.to_string_lossy().into_owned();
        return (!v.is_empty()).then_some(v);
    }
    let cache = user_state().join("tailscale.json");
    if let Some(c) = std::fs::read_to_string(&cache).ok().and_then(|t| pyjson::loads(&t).ok()) {
        let t = match c.get("t") {
            Some(Py::Int(n)) => Some(*n as f64),
            Some(Py::Float(f)) => Some(*f),
            _ => None,
        };
        if let (Some(t), Some(ip)) = (t, c.get("ip")) {
            if now() - t < TS_CACHE {
                return if let Py::Str(s) = ip { Some(s.clone()) } else { None };
            }
        }
    }
    let mut ip = None;
    let app = PathBuf::from("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
    for cli in [crate::core::jj::which("tailscale"), Some(app)].into_iter().flatten() {
        if is_executable(&cli) {
            let o = Cmd::new(&cli).args(["ip", "-4"]).timeout(std::time::Duration::from_secs(1)).output();
            if o.code != 124 {
                ip = o.stdout.split_whitespace().next().map(str::to_string);
            }
            break;
        }
    }
    let _ = std::fs::write(&cache, pyjson::dumps(&pyobj! { "ip" => ip.clone(), "t" => now() }));
    ip
}

fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
}

/// The repo's trace URLs (`[trace]`) and its open comments.
pub fn trace_line(root: &Path, cfg: &toml::Table) -> Option<String> {
    let tr = cfg.get("trace")?.as_table()?;
    let port = tr.get("port").map_or_else(|| "12049".to_string(), toml_str);
    let host = tr.get("host").map_or_else(|| "127.0.0.1".to_string(), toml_str);
    let ts = if host == "0.0.0.0" || host == "::" { tailscale_ip() } else { None };
    let mut urls: Vec<String> = ts.map(|ip| format!("http://{ip}:{port}/ (tailscale)")).into_iter().collect();
    urls.push(format!("http://127.0.0.1:{port}/"));
    let f = common_state(root).join("trace").join("comments.json");
    let n = match std::fs::read_to_string(&f).ok().map(|t| pyjson::loads(&t)) {
        Some(Ok(Py::List(cs))) => {
            let mut n = 0;
            for c in &cs {
                if !matches!(c, Py::Obj(_)) {
                    return None; // Python: AttributeError, the line is dropped
                }
                if c.get("state") != Some(&Py::from("done")) {
                    n += 1;
                }
            }
            n
        }
        // Python iterates whatever it got: a non-empty dict or string fails (the line is dropped).
        Some(Ok(Py::Obj(o))) if o.is_empty() => 0,
        Some(Ok(Py::Str(t))) if t.is_empty() => 0,
        Some(Ok(_)) => return None,
        _ => 0,
    };
    let open = if n > 0 { format!("; {n} open comment{}", if n != 1 { "s" } else { "" }) } else { String::new() };
    Some(format!("trace: {}{open} — `kit trace status`, skill trace-comments", urls.join(", ")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_lines() {
        let cfg: toml::Table = toml::from_str("[release]\nrun = \"scripts/release.sh\"\ndevices = [\"tv\", \"iphone\"]\n").unwrap();
        assert_eq!(
            release_line(&cfg).unwrap(),
            "release: `kit release` (runs scripts/release.sh, waits for Spaces + :latest, deploys tv, iphone); don't hand-roll it or poll with sleep"
        );
        let cfg: toml::Table = toml::from_str("[release]\ncommand = \"x\"\ndevices = \"tv\"\n").unwrap();
        assert!(release_line(&cfg).unwrap().contains("(runs x, waits for Spaces + :latest, deploys tv)"));
        let cfg: toml::Table = toml::from_str("[release]\n").unwrap();
        assert!(release_line(&cfg).unwrap().contains("(runs the release, waits"));
        assert_eq!(release_line(&toml::Table::new()), None);
    }

    #[test]
    fn trace_lines_without_comments() {
        let dir = std::env::temp_dir().join(format!("kit-trace-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::process::Command::new("git").args(["init", "-q"]).current_dir(&dir).output().unwrap();
        let cfg: toml::Table = toml::from_str("[trace]\nport = 4401\n").unwrap();
        assert_eq!(
            trace_line(&dir, &cfg).unwrap(),
            "trace: http://127.0.0.1:4401/ — `kit trace status`, skill trace-comments"
        );
        let st = common_state(&dir).join("trace");
        std::fs::create_dir_all(&st).unwrap();
        std::fs::write(st.join("comments.json"), r#"[{"state": "open"}, {"state": "done"}, {}]"#).unwrap();
        assert!(trace_line(&dir, &cfg).unwrap().contains("; 2 open comments — "));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
