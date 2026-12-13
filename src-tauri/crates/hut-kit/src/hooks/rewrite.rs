//! (not dispatched): Bash command rewrites for the guard (no-op `cd` prefix, `kit run` wrapping); a helper of `guard`, not a hook of its own.
//!
//! Python: kit/bin/rewrite.py:rewrite.
//!
//! Agents often open a command with a `cd` to the directory they are already in, which Claude
//! Code's worktree isolation refuses when it can't resolve it from the text (`cd . && git log`,
//! `cd "$PWD" && ...`); the guard drops that prefix. A run_in_background command is wrapped as
//! `kit run -- '<cmd>'` unless it is a kit command already or starts a server. The rewrite carries
//! no permissionDecision: who approves the command is unchanged.

use std::sync::LazyLock;

use regex::Regex;

use super::guard::json::Value;
use super::guard::kit::R;
use super::guard::{is_site, py, simple_commands};

/// `cd TARGET` then `;`, `&&` or a newline. TARGET is $PWD, or one shell word: bare, '...' or "..."
/// with no $, `, \ or globs inside, so the word means the same to us as to the shell.
static NOOP_CD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\A\s*cd\s+("?\$\{?PWD\}?"?|(?:'[^']*'|"[^"$`\\]*"|[^\s;&|<>()$`'"*?\[\\])+)\s*(?:;|&&|\n)\s*"#)
        .unwrap()
});

fn same_dir(word: &str, cwd: &str) -> bool {
    if word.contains("PWD") {
        return matches!(word, "$PWD" | "${PWD}" | "\"$PWD\"" | "\"${PWD}\"");
    }
    let target = match py::split(word).as_deref() {
        Ok([t]) => t.clone(),
        _ => return false,
    };
    if target.is_empty() || target == "-" {
        return false;
    }
    py::samefile(&py::join(cwd, &py::expanduser(&target)), cwd)
}

/// cmd without leading `cd <cwd>` prefixes (repeated ones too), or None when there is none to drop
/// or nothing would be left.
pub fn strip_noop_cd(cmd: &str, cwd: &str) -> Option<String> {
    if cmd.is_empty() || cwd.is_empty() || !py::isdir(cwd) {
        return None;
    }
    let mut rest = cmd;
    let mut changed = false;
    while let Some(c) = NOOP_CD.captures(rest) {
        if !same_dir(&c[1], cwd) {
            break;
        }
        rest = &rest[c.get(0).unwrap().end()..];
        changed = true;
    }
    if !changed || rest.trim_matches(py::is_space).is_empty() {
        return None;
    }
    Some(rest.to_string())
}

/// True when cmd starts a dev or static server (hygiene.SITE): those are meant to keep running.
fn is_server(cmd: &str, cwd: &str) -> bool {
    let here = if cwd.is_empty() { "/" } else { cwd };
    simple_commands(cmd, here, None).iter().any(|(_, argv)| is_site(&argv.join(" ")))
}

/// `kit run -- 'cmd'` for a run_in_background command, or None (already kit, or a server).
fn wrap_background(cmd: &str, cwd: &str) -> Option<String> {
    if cmd.trim_matches(py::is_space).is_empty()
        || cmd.trim_start_matches(py::is_space).starts_with("kit ")
        || is_server(cmd, cwd)
    {
        return None;
    }
    Some(format!("kit run -- {}", py::quote(cmd)))
}

/// The hook output that rewrites a Bash command, or None.
pub fn rewrite(data: &Value) -> R<Option<Value>> {
    match data.get("tool_name")? {
        None => {}
        Some(Value::Str(s)) if s == "Bash" => {}
        Some(_) => return Ok(None),
    }
    let tool_input = match data.get("tool_input")? {
        Some(v) if v.truthy() => v.clone(),
        _ => Value::Obj(Vec::new()),
    };
    let cwd = match data.get("cwd")? {
        Some(v) if v.truthy() => v.as_str().ok_or("TypeError: cwd is not a string")?.to_string(),
        _ => String::new(),
    };
    let mut cmd = match tool_input.get("command")? {
        Some(v) if v.truthy() => v.as_str().ok_or("TypeError: command is not a string")?.to_string(),
        _ => String::new(),
    };
    let mut notes = Vec::new();
    if let Some(rest) = strip_noop_cd(&cmd, &cwd) {
        cmd = rest;
        notes.push(format!(
            "kit guard dropped a leading `cd {cwd}`: Bash already runs there. Start \
             commands without it; a compound command can be refused by worktree isolation."
        ));
    }
    if tool_input.get("run_in_background")?.is_some_and(Value::truthy) {
        if let Some(wrapped) = wrap_background(&cmd, &cwd) {
            cmd = wrapped;
            notes.push(
                "kit guard wrapped this background command in `kit run`: output goes to \
                 .scratch/runs/<name>.log, the run ends when the command exits (leftover children \
                 are stopped), after 5m without output, or after 20m, and prints the log's tail. \
                 Pass `kit run --done RE` (stop once the work is done), `--fail RE`, `--ready RE` \
                 (leave a server running once it's up) or `--timeout 1h --idle 0` yourself."
                    .into(),
            );
        }
    }
    if notes.is_empty() {
        return Ok(None);
    }
    let Value::Obj(mut fields) = tool_input else { unreachable!("tool_input.get succeeded") };
    match fields.iter_mut().find(|(k, _)| k == "command") {
        Some(slot) => slot.1 = Value::Str(cmd),
        None => fields.push(("command".into(), Value::Str(cmd))),
    }
    Ok(Some(Value::Obj(vec![(
        "hookSpecificOutput".into(),
        Value::Obj(vec![
            ("hookEventName".into(), Value::Str("PreToolUse".into())),
            ("updatedInput".into(), Value::Obj(fields)),
            ("additionalContext".into(), Value::Str(notes.join(" "))),
        ]),
    )])))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hooks::guard::json::loads;

    struct Tmp(String);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn tmpdir() -> Tmp {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let d = std::env::temp_dir().join(format!("kit-rewrite-{}-{n}", std::process::id()));
        std::fs::create_dir_all(d.join("sub")).unwrap();
        Tmp(py::realpath(&d.to_string_lossy()))
    }

    // test_rewrite.StripNoopCdTest
    #[test]
    fn drops_cd_to_own_cwd_before_semicolon_or_and() {
        let t = tmpdir();
        let cwd = &t.0;
        let strip = |c: &str| strip_noop_cd(c, cwd);
        assert_eq!(strip(&format!("cd {cwd}; export X=1; cargo test -p x")).as_deref(), Some("export X=1; cargo test -p x"));
        assert_eq!(strip(&format!("cd {cwd} && git status")).as_deref(), Some("git status"));
        assert_eq!(strip(&format!("  cd '{cwd}'  &&  ls")).as_deref(), Some("ls"));
        assert_eq!(strip(&format!("cd \"{cwd}/\"\nls")).as_deref(), Some("ls"));
        assert_eq!(strip("cd . && ls").as_deref(), Some("ls"));
    }

    #[test]
    fn spellings_isolation_cannot_resolve() {
        let _env = crate::hooks::guard::tests::env_lock();
        let t = tmpdir();
        let cwd = &t.0;
        let strip = |c: &str| strip_noop_cd(c, cwd);
        assert_eq!(strip("cd \"$PWD\" && git log -1").as_deref(), Some("git log -1"));
        assert_eq!(strip("cd ${PWD}; git log -1").as_deref(), Some("git log -1"));
        assert_eq!(strip("cd sub/.. && git log -1").as_deref(), Some("git log -1"));
        // `cd ~/<name>`, HOME the cwd's parent (the env lock is held: no other test reads HOME now)
        let (parent, name) = cwd.rsplit_once('/').unwrap();
        let saved = std::env::var_os("HOME");
        std::env::set_var("HOME", parent);
        let got = strip(&format!("cd ~/{name} && git log -1"));
        let other = strip(&format!("cd ~/{name}x && git log -1"));
        match saved {
            Some(h) => std::env::set_var("HOME", h),
            None => std::env::remove_var("HOME"),
        }
        assert_eq!(got.as_deref(), Some("git log -1"));
        assert_eq!(other, None);
    }

    #[test]
    fn repeated_prefixes_and_symlinked_spelling() {
        let t = tmpdir();
        let cwd = &t.0;
        assert_eq!(strip_noop_cd(&format!("cd {cwd} && cd . ; ls"), cwd).as_deref(), Some("ls"));
        let link = format!("{cwd}/sub/back");
        std::os::unix::fs::symlink(cwd, &link).unwrap();
        assert_eq!(strip_noop_cd(&format!("cd {link} && ls"), cwd).as_deref(), Some("ls"));
    }

    #[test]
    fn leaves_real_moves_and_other_shapes_alone() {
        let t = tmpdir();
        let cwd = &t.0;
        for cmd in [
            format!("cd {cwd}/sub && ls"),
            "cd sub; ls".into(),
            format!("cd {cwd} || exit 1; ls"),
            format!("cd {cwd} | ls"),
            "cd $HOME && ls".into(),
            "cd - && ls".into(),
            format!("cd {cwd}"),
            format!("cd {cwd} && "),
            "ls && cd . && ls".into(),
            format!("cd {cwd}/missing && ls"),
            "cd && ls".into(),
            format!("cd {cwd}& ls"),
            "cd $PWDX && ls".into(),
            "cd $OLDPWD && ls".into(),
            "cd PWD && ls".into(),
        ] {
            assert_eq!(strip_noop_cd(&cmd, cwd), None, "{cmd}");
        }
    }

    fn rw(json: &str) -> Option<Value> {
        rewrite(&loads(json).unwrap()).unwrap()
    }

    fn out(v: &Option<Value>) -> &Value {
        v.as_ref().unwrap().get("hookSpecificOutput").unwrap().unwrap()
    }

    #[test]
    fn hook_output_keeps_other_fields() {
        let t = tmpdir();
        let cwd = &t.0;
        let d = rw(&format!(
            r#"{{"tool_name": "Bash", "cwd": "{cwd}", "tool_input": {{"command": "cd {cwd} && ls", "description": "List", "timeout": 5}}}}"#
        ));
        let o = out(&d);
        assert_eq!(o.get("hookEventName").unwrap().unwrap().as_str(), Some("PreToolUse"));
        assert_eq!(
            json::dumps(o.get("updatedInput").unwrap().unwrap()),
            r#"{"command": "ls", "description": "List", "timeout": 5}"#
        );
        assert!(o.get("permissionDecision").unwrap().is_none());
        assert!(rw(&format!(r#"{{"tool_name": "Monitor", "cwd": "{cwd}", "tool_input": {{"command": "cd {cwd} && ls"}}}}"#)).is_none());
    }

    use super::super::guard::json;

    fn bg(cmd: &str, background: bool, cwd: &str) -> Option<Value> {
        let v = Value::Obj(vec![
            ("tool_name".into(), Value::Str("Bash".into())),
            ("cwd".into(), Value::Str(cwd.into())),
            (
                "tool_input".into(),
                Value::Obj(vec![
                    ("command".into(), Value::Str(cmd.into())),
                    ("run_in_background".into(), Value::Bool(background)),
                ]),
            ),
        ]);
        rewrite(&v).unwrap()
    }

    // test_rewrite.BackgroundWrapTest
    #[test]
    fn background_commands_run_under_kit_run() {
        let d = bg("python3 build.py --all 2>&1 | tail -5", true, "/");
        let o = out(&d);
        let ui = o.get("updatedInput").unwrap().unwrap();
        assert_eq!(ui.get("command").unwrap().unwrap().as_str(), Some("kit run -- 'python3 build.py --all 2>&1 | tail -5'"));
        assert_eq!(ui.get("run_in_background").unwrap(), Some(&Value::Bool(true)));
        assert!(o.get("additionalContext").unwrap().unwrap().as_str().unwrap().contains("--done"));
    }

    #[test]
    fn background_left_alone() {
        assert!(bg("python3 build.py", false, "/").is_none());
        assert!(bg("kit run --done ok -- make", true, "/").is_none());
        assert!(bg("kit trace serve", true, "/").is_none());
        assert!(bg("npm run dev", true, "/").is_none());
        assert!(bg("cd site && python3 -m http.server 8000", true, "/").is_none());
        assert!(bg("npx vite --port 3000", true, "/").is_none());
        assert!(bg("npx vite build", true, "/").is_some());
    }

    #[test]
    fn background_after_the_noop_cd_is_dropped() {
        let t = tmpdir();
        let d = bg(&format!("cd {} && make test", t.0), true, &t.0);
        let ui = out(&d).get("updatedInput").unwrap().unwrap();
        assert_eq!(ui.get("command").unwrap().unwrap().as_str(), Some("kit run -- 'make test'"));
    }
}
