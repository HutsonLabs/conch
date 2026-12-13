//! `kit statusline`: Claude Code's status line (JSON on stdin): branch, dirty flags, ahead/behind
//! main, main's verify. Local only; a status bar never shows an error (anything wrong prints the
//! current directory's name).
//!
//! Python: kit/bin/kit:main (`statusline`), statusline.

use std::io::Read;
use std::path::{Path, PathBuf};

use crate::core::integration::integration;
use crate::core::jj;
use crate::core::pyjson::{self, Py};
use crate::core::repo::{cwd, name_of, rev, root_of, state_dir, toplevel};
use crate::core::run::git;
use crate::core::worktree::{ws_target, Worktree};
use crate::ws::list::dirty_flags;
use crate::Outcome;

/// The status line for the hook input `data`; None where the Python would raise.
pub fn statusline(data: &Py) -> Option<String> {
    let ws = data.get("workspace").filter(|w| w.truthy());
    if ws.is_some_and(|w| !matches!(w, Py::Obj(_))) {
        return None;
    }
    let pick = |v: Option<&Py>| v.filter(|v| v.truthy()).cloned();
    let cwd_v = pick(ws.and_then(|w| w.get("current_dir"))).or_else(|| pick(data.get("cwd")));
    let cwd = match cwd_v {
        None => cwd(),
        Some(Py::Str(s)) => PathBuf::from(s),
        Some(_) => return None,
    };
    let top = if cwd.exists() { toplevel(&cwd) } else { None };
    let Some(top) = top else { return Some(name_of(&cwd)) };
    let root = root_of(&top).unwrap_or_else(|| top.clone());
    let target = integration(&root);
    let mut branch = git(&top, &["branch", "--show-current"])
        .filter(|b| !b.is_empty())
        .or_else(|| git(&top, &["rev-parse", "--short", "HEAD"]).filter(|b| !b.is_empty()))
        .unwrap_or_else(|| "?".into());
    let d = dirty_flags(&top);
    let mut flags = String::new();
    for (on, f) in [(d.conflicted, "✘"), (d.staged, "+"), (d.modified, "!"), (d.untracked, "?")] {
        if on {
            flags.push_str(f);
        }
    }
    let mut work = None;
    let mut land_on = target.clone();
    if top != root && jj::is_workspace(&top) {
        // a jj workspace: its name, ↑ its pending changes on its target
        let name = name_of(&top);
        branch = format!("{name}@");
        let w = Worktree { path: top.clone(), jj: Some(name), ..Default::default() };
        land_on = ws_target(&root, &w, &target).0;
        let changes = jj::pending(&top, &land_on, "@");
        if changes.iter().any(|c| c.conflict) && !flags.contains('✘') {
            flags = format!("✘{flags}");
        }
        work = Some(changes);
    }
    let mut parts = vec![if flags.is_empty() { branch.clone() } else { format!("{branch} {flags}") }];
    if let Some(work) = &work {
        let behind: i64 = git(&top, &["rev-list", "--count", &format!("HEAD..{land_on}")]).and_then(|s| s.parse().ok()).unwrap_or(0);
        let ab = ab_text(work.len() as i64, behind);
        if !ab.is_empty() {
            parts.push(ab);
        }
        if land_on != target {
            parts.push(format!("→ {land_on}"));
        }
    } else if branch != target && rev(&root, &target).is_some() {
        if let Some(counts) = git(&top, &["rev-list", "--left-right", "--count", &format!("{target}...HEAD")]).filter(|c| !c.is_empty()) {
            let n: Vec<i64> = counts.split_whitespace().filter_map(|x| x.parse().ok()).collect();
            if let [behind, ahead] = n[..] {
                let ab = ab_text(ahead, behind);
                if !ab.is_empty() {
                    parts.push(ab);
                }
            }
        }
    }
    let v = state_dir(&root, true).unwrap_or_else(|| root.join(".git").join("devkit")).join("verify.json");
    let status = if v.exists() {
        let rec = pyjson::loads(&std::fs::read_to_string(&v).ok()?).ok()?;
        if !matches!(rec, Py::Obj(_)) {
            return None;
        }
        rec.get("status").and_then(Py::as_str).map(String::from)
    } else {
        None
    };
    let mark = match status.as_deref() {
        Some("green") => "✓",
        Some("red") => "✗ red",
        Some("running") => "…",
        _ => "",
    };
    parts.push(format!("{target} {mark}").trim_end().to_string());
    Some(parts.join(" · "))
}

/// `↑ahead ↓behind`, each only when non-zero.
fn ab_text(ahead: i64, behind: i64) -> String {
    let mut v = Vec::new();
    if ahead != 0 {
        v.push(format!("↑{ahead}"));
    }
    if behind != 0 {
        v.push(format!("↓{behind}"));
    }
    v.join(" ")
}

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    let mut input = String::new();
    let line = std::io::stdin()
        .read_to_string(&mut input)
        .ok()
        .and_then(|_| pyjson::loads(if input.is_empty() { "{}" } else { &input }).ok())
        .and_then(|data| statusline(&if matches!(data, Py::Obj(_)) { data } else { Py::Obj(Vec::new()) }));
    println!("{}", line.unwrap_or_else(|| name_of(Path::new(&cwd()))));
    Outcome::Exit(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ahead_and_behind() {
        assert_eq!(ab_text(0, 0), "");
        assert_eq!(ab_text(1, 0), "↑1");
        assert_eq!(ab_text(0, 2), "↓2");
        assert_eq!(ab_text(3, 2), "↑3 ↓2");
    }

    #[test]
    fn outside_git_is_the_directory_name() {
        let d = std::env::temp_dir().join(format!("kit-sl-plain-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let data = crate::pyobj! { "workspace" => crate::pyobj! { "current_dir" => d.to_string_lossy().as_ref() } };
        assert_eq!(statusline(&data).as_deref(), Some(name_of(&d).as_str()));
        let gone = crate::pyobj! { "cwd" => "/nonexistent/kit-sl/missing" };
        assert_eq!(statusline(&gone).as_deref(), Some("missing"));
        assert_eq!(statusline(&crate::pyobj! { "workspace" => "x" }), None);
        std::fs::remove_dir_all(&d).unwrap();
    }
}
