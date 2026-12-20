//! (not dispatched): Bash command rewrites for the guard (no-op `cd` prefix, `kit run` wrapping); a helper of `guard`, not a hook of its own.
//!
//! Python: kit/bin/rewrite.py:rewrite.
//!
//! Agents often open a command with a `cd` to the directory they are already in, which Claude
//! Code's worktree isolation refuses when it can't resolve it from the text (`cd . && git log`,
//! `cd "$PWD" && ...`); the guard drops that prefix. A run_in_background command is wrapped as
//! `kit run -- '<cmd>'` unless it is a kit command already (`kit run …` included, behind any `cd`,
//! `env` or `VAR=x` prefix) or starts a server; a known long quiet wait (spaces-dispatch.sh
//! --wait, land-milestone.sh) gets `kit run --timeout 2h --idle 0`. The rewrite carries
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

/// What comes before a command's own first word: `cd DIR &&` (or `;`) prefixes, `env`, and
/// `NAME=value` assignments (a value bare, '...' or "..." with no `, \ or command substitution).
static LEAD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"\A\s*(?:cd\s+(?:'[^']*'|"[^"`\\]*"|[^\s;&|<>()`'"\\])+\s*(?:&&|;)\s*)*(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"`\\]*"|[^\s;&|<>()`'"\\])*\s+)*"#,
    )
    .unwrap()
});

/// True when cmd's first command is a kit command (`kit run …`, `kit release`), after any `cd`,
/// `env` or `VAR=x` prefix: kit's own commands bound their own runs, and wrapping `kit run` again
/// put a 5m idle limit around one that had turned it off.
fn is_kit(cmd: &str) -> bool {
    let rest = LEAD.find(cmd).map_or(cmd, |m| &cmd[m.end()..]);
    rest.strip_prefix("kit").is_some_and(|r| r.starts_with([' ', '\t']))
}

/// Commands known to wait quietly for a long time (a Spaces run followed to its end polls
/// silently for half an hour or more): wrapped with no idle limit and a 2h cap.
static LONG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:\A|[\s/])(?:spaces-dispatch\.sh\s[^\n;&|]*--wait\b|land-milestone\.sh\b)").unwrap()
});

/// `kit run -- 'cmd'` for a run_in_background command (`kit run --timeout 2h --idle 0 -- 'cmd'`
/// for a known long wait), or None (already kit, or a server).
fn wrap_background(cmd: &str, cwd: &str) -> Option<String> {
    if cmd.trim_matches(py::is_space).is_empty() || is_kit(cmd) || is_server(cmd, cwd) {
        return None;
    }
    let limits = if LONG.is_match(cmd) { "--timeout 2h --idle 0 " } else { "" };
    Some(format!("kit run {limits}-- {}", py::quote(cmd)))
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
            let limits = if wrapped.starts_with("kit run --") && !wrapped.starts_with("kit run -- ") {
                "after 2h (a long wait: no idle limit)"
            } else {
                "after 5m without output, or after 20m"
            };
            cmd = wrapped;
            notes.push(format!(
                "kit guard wrapped this background command in `kit run`: output goes to \
                 .scratch/runs/<name>.log, the run ends when the command exits (leftover children \
                 are stopped), {limits}, and prints the log's tail. \
                 Pass `kit run --done RE` (stop once the work is done), `--fail RE`, `--ready RE` \
                 (leave a server running once it's up) or `--timeout 1h --idle 0` yourself."
            ));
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

    fn bg_cmd(cmd: &str) -> Option<String> {
        bg(cmd, true, "/").map(|d| out(&Some(d)).get("updatedInput").unwrap().unwrap().get("command").unwrap().unwrap().as_str().unwrap().to_string())
    }

    /// A `kit run` the agent wrote itself (its own --timeout/--idle), behind `VAR=x`, `env` or a
    /// `cd`, is not wrapped again: the guard's 5m idle limit killed a 35-minute `kit release`
    /// (exit 124) that had asked for `--idle 0`.
    #[test]
    fn a_kit_command_behind_assignments_or_a_cd_is_not_wrapped_again() {
        for cmd in [
            "kit run --timeout 2h --idle 0 -- kit release",
            "MARKETING=27.1 kit run --timeout 2h --idle 0 -- kit release",
            "MARKETING=27.1 kit release",
            "A=1 B='two words' C=\"x y\" kit run -- make",
            "env KIT_NO_NOTIFY=1 kit release",
            "X= kit run -- make",
            "cd ../main && kit release",
            "cd /tmp; A=1 kit run --idle 0 -- sleep 100",
            "\n  kit run -- make",
        ] {
            assert_eq!(bg_cmd(cmd), None, "{cmd}");
        }
        for (cmd, want) in [
            ("kitty --version", "kit run -- 'kitty --version'"),
            ("A=1 make kit", "kit run -- 'A=1 make kit'"),
            ("echo kit run", "kit run -- 'echo kit run'"),
            ("A=$(kit secret get x) make", "kit run -- 'A=$(kit secret get x) make'"),
            ("make && kit run -- x", "kit run -- 'make && kit run -- x'"),
        ] {
            assert_eq!(bg_cmd(cmd).as_deref(), Some(want), "{cmd}");
        }
    }

    /// Known long, quiet waits get no idle limit and a 2h cap: a release run followed to its end
    /// polls Spaces silently for half an hour.
    #[test]
    fn known_long_waits_get_no_idle_limit() {
        for cmd in [
            "scripts/spaces-dispatch.sh release.yml dry_run=false --wait",
            "SPACES_REF=x bash scripts/spaces-dispatch.sh ui.yml --wait 2>&1",
            "scripts/land-milestone.sh M05",
        ] {
            let got = bg_cmd(cmd).unwrap();
            assert_eq!(got, format!("kit run --timeout 2h --idle 0 -- {}", py::quote(cmd)), "{cmd}");
        }
        let d = bg("scripts/spaces-dispatch.sh release.yml --wait", true, "/");
        assert!(out(&d).get("additionalContext").unwrap().unwrap().as_str().unwrap().contains("after 2h (a long wait: no idle limit)"));
        assert_eq!(bg_cmd("scripts/spaces-dispatch.sh ui.yml").as_deref(), Some("kit run -- 'scripts/spaces-dispatch.sh ui.yml'"));
        assert_eq!(bg_cmd("scripts/spaces-dispatch.sh ui.yml; echo --wait").as_deref(), Some("kit run -- 'scripts/spaces-dispatch.sh ui.yml; echo --wait'"));
    }

    #[test]
    fn background_after_the_noop_cd_is_dropped() {
        let t = tmpdir();
        let d = bg(&format!("cd {} && make test", t.0), true, &t.0);
        let ui = out(&d).get("updatedInput").unwrap().unwrap();
        assert_eq!(ui.get("command").unwrap().unwrap().as_str(), Some("kit run -- 'make test'"));
    }
}
