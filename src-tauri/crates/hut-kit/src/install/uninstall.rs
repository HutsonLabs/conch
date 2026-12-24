//! `kit uninstall [--profile generic|ops|all]`: undo what installed.json records, and only what is
//! still kit's: a value, file or link the user changed since is left, and listed. ops implies
//! generic, so uninstalling generic removes ops too. Idempotent.
//!
//! Python: kit/bin/kit:main (profile parsing), uninstall, undo_record.
//!
//! A record written by the Python kit undoes the same way: its hooks are recognised by shape
//! (context.rs), its files by sha256.

use std::path::{Path, PathBuf};

use super::context;
use super::install::{git_global, profile_arg, read_installed, schedule_allowed, sha256_file, write_installed};
use super::reap;
use crate::core::jj;
use crate::core::pyjson::{self, Py};
use crate::core::state::home;
use crate::Outcome;

/// Undoes `profile` ("generic", "ops" or "all"). (done, left): lines saying what.
pub fn uninstall(home: &Path, profile: &str, schedule: bool) -> Result<(Vec<String>, Vec<String>), String> {
    let mut data = read_installed(home);
    let mut done = Vec::new();
    let mut left = Vec::new();
    let own = crate::core::data::dir(home);
    let kit = crate::core::kit::find_kit_dir().ok().flatten().or_else(|| own.is_dir().then(|| own.clone()));
    let profiles: &[&str] = if profile == "ops" { &["ops"] } else { &["ops", "generic"] };
    for p in profiles {
        let rec = data.get_mut("items").and_then(|items| items.remove(p));
        if let Some(rec) = rec {
            undo_record(home, kit.as_deref(), &rec, &mut done, &mut left, schedule);
            done.push(format!("profile {p} uninstalled"));
            if *p == "generic" && crate::core::data::remove(home) {
                remove_libexec_dir(&own);
            }
        }
    }
    write_installed(home, &mut data).map_err(|e| format!("{}: {e}", super::install::installed_file(home).display()))?;
    Ok((done, left))
}

fn text_of(v: Option<&Py>) -> Option<String> {
    v.and_then(Py::as_str).map(String::from)
}

fn items(rec: &Py, key: &str) -> Vec<Py> {
    match rec.get(key) {
        Some(Py::List(l)) => l.clone(),
        _ => Vec::new(),
    }
}

/// Reverses one profile's record (blank_record's keys).
pub fn undo_record(home: &Path, kit: Option<&Path>, rec: &Py, done: &mut Vec<String>, left: &mut Vec<String>, schedule: bool) {
    let kit_s = kit.map(|k| k.to_string_lossy().into_owned());
    let legacy = kit_s.as_deref();
    if let Some(sf) = text_of(rec.get("settings_file")).filter(|s| !s.is_empty()).map(PathBuf::from) {
        let text = if sf.is_file() { std::fs::read_to_string(&sf).unwrap_or_default() } else { String::new() };
        if let Some(mut s) = (!text.trim().is_empty()).then(|| pyjson::loads(&text).ok()).flatten() {
            let before = pyjson::dumps_with(&s, None, true);
            let rec_hooks = items(rec, "hooks");
            if !rec_hooks.is_empty() && matches!(s.get("hooks"), Some(Py::Obj(_))) {
                let hooks = s.get_mut("hooks").unwrap();
                let mut events: Vec<String> = Vec::new();
                for h in &rec_hooks {
                    if let Some(e) = text_of(h.get("event")) {
                        if !events.contains(&e) {
                            events.push(e);
                        }
                    }
                }
                for event in events {
                    if let Some(entries) = hooks.get(&event).cloned() {
                        let stripped = context::strip_kit_hooks(&entries, legacy);
                        if stripped.truthy() {
                            hooks.set(&event, stripped);
                        } else {
                            hooks.remove(&event);
                        }
                    }
                }
                if !hooks.truthy() {
                    s.remove("hooks");
                }
            }
            if rec.get("statusline").is_some_and(Py::truthy) && s.get("statusLine").is_some_and(Py::truthy) {
                let cmd = s.get("statusLine").and_then(|l| l.get("command")).and_then(Py::as_str).unwrap_or("").to_string();
                if context::kit_statusline_command(&cmd, legacy) {
                    s.remove("statusLine");
                } else {
                    left.push(format!("{}: statusLine is no longer kit's, kept", sf.display()));
                }
            }
            for item in items(rec, "settings") {
                let Some(k) = text_of(item.get("key")) else { continue };
                let value = item.get("value").cloned().unwrap_or(Py::Null);
                match s.get(&k) {
                    Some(cur) if *cur == value => {
                        if item.get("had").is_some_and(Py::truthy) {
                            s.set(&k, item.get("previous").cloned().unwrap_or(Py::Null));
                        } else {
                            s.remove(&k);
                        }
                    }
                    Some(_) => left.push(format!("{}: {k} changed since install, kept", sf.display())),
                    None => {}
                }
            }
            let deny = items(rec, "deny");
            if !deny.is_empty() {
                if let Some(perms @ Py::Obj(_)) = s.get_mut("permissions") {
                    if let Some(Py::List(d)) = perms.get_mut("deny") {
                        d.retain(|x| !deny.contains(x));
                        if d.is_empty() {
                            perms.remove("deny");
                        }
                        if !perms.truthy() {
                            s.remove("permissions");
                        }
                    }
                }
            }
            if pyjson::dumps_with(&s, None, true) != before && std::fs::write(&sf, pyjson::dumps_with(&s, Some(2), false) + "\n").is_ok() {
                done.push(format!("{}: kit's entries removed", sf.display()));
            }
        }
    }
    for b in items(rec, "blocks") {
        let (Some(path), Some(begin), Some(end)) = (text_of(b.get("path")), text_of(b.get("begin")), text_of(b.get("end"))) else { continue };
        let path = PathBuf::from(path);
        let text = if path.is_file() { std::fs::read_to_string(&path).unwrap_or_default() } else { String::new() };
        if let Some(rest) = context::without_block(&text, &begin, &end) {
            let _ = if rest.is_empty() { std::fs::remove_file(&path) } else { std::fs::write(&path, rest + "\n") };
            done.push(format!("{}: kit's block removed", path.display()));
        }
    }
    for f in items(rec, "files") {
        let Some(path) = text_of(f.get("path")).map(PathBuf::from) else { continue };
        if !path.is_file() || path.is_symlink() {
            continue;
        }
        if sha256_file(&path).ok() == text_of(f.get("sha256")) {
            if std::fs::remove_file(&path).is_ok() {
                done.push(format!("removed {}", path.display()));
                if path == context::installed_bin(home) {
                    remove_libexec_dir(&path);
                }
            }
        } else {
            left.push(format!("{}: changed since install, kept", path.display()));
        }
    }
    let kit_real = kit.map(crate::core::repo::resolve);
    for l in items(rec, "links") {
        let Some(path) = text_of(l.get("path")).map(PathBuf::from) else { continue };
        if path.is_symlink() {
            let target = std::fs::read_link(&path).unwrap_or_default();
            let ours = text_of(l.get("target")).is_some_and(|t| Path::new(&t) == target)
                || kit_real.as_ref().is_some_and(|k| crate::core::repo::resolve(&path.parent().unwrap_or(Path::new("/")).join(&target)).starts_with(k));
            if ours {
                let _ = std::fs::remove_file(&path);
                done.push(format!("unlinked {}", path.display()));
            } else {
                left.push(format!("{}: points elsewhere now, kept", path.display()));
            }
        }
        if let Some(aside) = text_of(l.get("aside")).map(PathBuf::from) {
            if aside.exists() && !path.exists() && !path.is_symlink() && std::fs::rename(&aside, &path).is_ok() {
                done.push(format!("restored {}", path.display()));
            }
        }
        if path.parent().is_some_and(|d| d == context::installed_bin(home).parent().unwrap()) {
            remove_libexec_dir(&path);
        }
    }
    for c in items(rec, "git_config") {
        let Some(key) = text_of(c.get("key")) else { continue };
        let cur = git_global(home, &["--get", &key]);
        if cur != text_of(c.get("value")) {
            if cur.is_some() {
                left.push(format!("git config {key}: changed since install, kept"));
            }
            continue;
        }
        let prev = text_of(c.get("previous"));
        match &prev {
            None => git_global(home, &["--unset", &key]),
            Some(p) => git_global(home, &[&key, p]),
        };
        done.push(format!("git config {key} {}", if prev.is_none() { "unset" } else { "restored" }));
    }
    for c in items(rec, "jj_config") {
        let (Some(key), Some(value)) = (text_of(c.get("key")), text_of(c.get("value"))) else { continue };
        if jj::out(home, &["config", "get", &key], false).unwrap_or_default().trim() == value {
            jj::run(home, &["config", "unset", "--user", &key], false, &[]);
            done.push(format!("jj config {key} unset"));
        }
    }
    for l in items(rec, "lines") {
        let (Some(path), Some(line)) = (text_of(l.get("path")), text_of(l.get("line"))) else { continue };
        let path = PathBuf::from(path);
        if !path.is_file() {
            continue;
        }
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        let lines: Vec<&str> = text.split_inclusive('\n').collect();
        let keep: Vec<&str> = lines.iter().copied().filter(|x| x.strip_suffix('\n').unwrap_or(x) != line).collect();
        if keep.len() != lines.len() {
            let rest = keep.concat();
            let _ = if rest.trim().is_empty() && l.get("created").is_some_and(Py::truthy) {
                std::fs::remove_file(&path)
            } else {
                std::fs::write(&path, rest)
            };
            done.push(format!("{}: {line} removed", path.display()));
        }
    }
    for a in items(rec, "appends") {
        let (Some(path), Some(added)) = (text_of(a.get("path")), text_of(a.get("text"))) else { continue };
        let path = PathBuf::from(path);
        let text = if path.is_file() { std::fs::read_to_string(&path).unwrap_or_default() } else { String::new() };
        let Some(i) = text.rfind(&added) else {
            if path.is_file() {
                left.push(format!("{}: kit's lines changed since install, kept", path.display()));
            }
            continue;
        };
        let rest = format!("{}{}", &text[..i], &text[i + added.len()..]);
        let _ = if rest.trim().is_empty() && a.get("created").is_some_and(Py::truthy) {
            std::fs::remove_file(&path)
        } else {
            std::fs::write(&path, rest)
        };
        done.push(format!("{}: kit's lines removed", path.display()));
    }
    if let Some(sch) = rec.get("schedule").filter(|s| s.truthy()) {
        let kind = text_of(sch.get("kind")).unwrap_or_default();
        if schedule {
            reap::unschedule(sch);
            done.push(format!("reap schedule removed ({kind})"));
        } else {
            left.push(format!("reap schedule ({kind}) left alone: KIT_NO_SCHEDULE is set"));
        }
    }
}

/// ~/.local/libexec/kit once nothing of kit's is left in it (the Python kit had no such dir).
fn remove_libexec_dir(inside: &Path) {
    if let Some(dir) = inside.parent() {
        let _ = std::fs::remove_dir(dir);
    }
}

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    let profile = match profile_arg("uninstall", rest, "all", &["generic", "ops", "all"]) {
        Ok(p) => p,
        Err(code) => return Outcome::Exit(code),
    };
    let (done, left) = match uninstall(&home(), &profile, schedule_allowed()) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("kit uninstall: {e}");
            return Outcome::Exit(1);
        }
    };
    for line in &done {
        println!("kit: {line}");
    }
    for line in &left {
        println!("kit: kept {line}");
    }
    if done.is_empty() && left.is_empty() {
        let what = if profile == "all" { String::new() } else { format!(" for profile {profile}") };
        println!("kit: nothing to uninstall{what}");
    }
    Outcome::Exit(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("kit-undo-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn settings_go_back_to_the_users_own() {
        let d = tmp("settings");
        let sf = d.join("settings.json");
        let installed = r#"{"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "echo mine"}]},
                              {"hooks": [{"type": "command", "command": "'/h/.local/libexec/kit/kit' hook stop"}]}],
                     "SessionEnd": [{"hooks": [{"type": "command", "command": "'/h/.local/libexec/kit/kit' hook session-end"}]}]},
           "statusLine": {"type": "command", "command": "'/h/.local/libexec/kit/kit' statusline"},
           "attribution": {"commit": "", "pr": ""}, "includeCoAuthoredBy": false,
           "permissions": {"deny": ["Bash(rm -rf /)", "Bash(git push -f *)"]}}"#;
        std::fs::write(&sf, installed).unwrap();
        let rec = pyjson::loads(&format!(
            r#"{{"settings_file": {}, "hooks": [{{"event": "Stop", "command": "x"}}, {{"event": "SessionEnd", "command": "x"}}],
                "statusline": "x", "deny": ["Bash(git push -f *)"],
                "settings": [{{"key": "attribution", "value": {{"commit": "", "pr": ""}}, "had": false, "previous": null}},
                             {{"key": "includeCoAuthoredBy", "value": false, "had": true, "previous": true}}]}}"#,
            pyjson::string(&sf.to_string_lossy())
        ))
        .unwrap();
        let (mut done, mut left) = (Vec::new(), Vec::new());
        undo_record(&d, None, &rec, &mut done, &mut left, false);
        assert_eq!(
            std::fs::read_to_string(&sf).unwrap(),
            "{\n  \"hooks\": {\n    \"Stop\": [\n      {\n        \"hooks\": [\n          {\n            \"type\": \"command\",\n            \"command\": \"echo mine\"\n          }\n        ]\n      }\n    ]\n  },\n  \"includeCoAuthoredBy\": true,\n  \"permissions\": {\n    \"deny\": [\n      \"Bash(rm -rf /)\"\n    ]\n  }\n}\n"
        );
        assert_eq!(done, vec![format!("{}: kit's entries removed", sf.display())]);
        assert!(left.is_empty());
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn what_the_user_changed_is_kept_and_listed() {
        let d = tmp("changed");
        let sf = d.join("settings.json");
        std::fs::write(&sf, r#"{"statusLine": {"command": "my-line"}, "attribution": {"commit": "by me"}}"#).unwrap();
        let f = d.join("wrapper");
        std::fs::write(&f, "edited").unwrap();
        let rec = pyjson::loads(&format!(
            r#"{{"settings_file": {}, "statusline": "x",
                "settings": [{{"key": "attribution", "value": {{"commit": "", "pr": ""}}, "had": false, "previous": null}}],
                "files": [{{"path": {}, "sha256": "00"}}], "schedule": {{"kind": "launchd"}}}}"#,
            pyjson::string(&sf.to_string_lossy()),
            pyjson::string(&f.to_string_lossy())
        ))
        .unwrap();
        let (mut done, mut left) = (Vec::new(), Vec::new());
        undo_record(&d, None, &rec, &mut done, &mut left, false);
        assert!(done.is_empty(), "{done:?}");
        assert_eq!(
            left,
            vec![
                format!("{}: statusLine is no longer kit's, kept", sf.display()),
                format!("{}: attribution changed since install, kept", sf.display()),
                format!("{}: changed since install, kept", f.display()),
                "reap schedule (launchd) left alone: KIT_NO_SCHEDULE is set".to_string(),
            ]
        );
        assert!(f.exists());
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn blocks_lines_and_appends_come_out() {
        let d = tmp("text");
        let md = d.join("CLAUDE.md");
        std::fs::write(&md, "# mine\n\n<!-- devkit:begin -->\nrules\n<!-- devkit:end -->\n").unwrap();
        let ignore = d.join("ignore");
        std::fs::write(&ignore, "*.log\n.worktrees/\n").unwrap();
        let cargo = d.join("config.toml");
        std::fs::write(&cargo, "[net]\ngit-fetch-with-cli = true\n").unwrap();
        let rec = pyjson::loads(&format!(
            r#"{{"blocks": [{{"path": {md}, "begin": "<!-- devkit:begin -->", "end": "<!-- devkit:end -->"}}],
                "lines": [{{"path": {ig}, "line": ".worktrees/", "created": false}}],
                "appends": [{{"path": {cg}, "text": "[net]\ngit-fetch-with-cli = true\n", "created": true}}]}}"#,
            md = pyjson::string(&md.to_string_lossy()),
            ig = pyjson::string(&ignore.to_string_lossy()),
            cg = pyjson::string(&cargo.to_string_lossy())
        ))
        .unwrap();
        let (mut done, mut left) = (Vec::new(), Vec::new());
        undo_record(&d, None, &rec, &mut done, &mut left, false);
        assert_eq!(std::fs::read_to_string(&md).unwrap(), "# mine\n");
        assert_eq!(std::fs::read_to_string(&ignore).unwrap(), "*.log\n");
        assert!(!cargo.exists());
        assert_eq!(done.len(), 3, "{done:?}");
        // idempotent: nothing left to do
        let (mut done, mut left2) = (Vec::new(), Vec::new());
        undo_record(&d, None, &rec, &mut done, &mut left2, false);
        assert!(done.is_empty() && left.is_empty() && left2.is_empty(), "{done:?} {left2:?}");
        std::fs::remove_dir_all(&d).unwrap();
    }
}
