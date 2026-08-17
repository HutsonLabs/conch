// E10's launch seam: the new-agent dialog's printed `hut agent run …` line IS
// what runs. One command — `new_agent_launch` — writes the opening prompt to
// ~/.term-hut/prompts/<label-slug>.md on the target host, then executes the
// command line the dialog printed:
//
//   - locally, by exec'ing this very binary (the app IS the `hut` CLI — see
//     cli.rs — so the symlink on PATH and the running app are the same
//     entrypoint) through `sh -c`, which is also what gives `~` and the quoted
//     label their ordinary shell meaning;
//   - over SSH, through the pooled connection's login shell (the same
//     `"$SHELL" -lc` framing agents.rs uses), where `hut` resolves from the
//     remote PATH;
//   - to a paired peer, by forwarding the whole frame over the peer link
//     (dispatch's conn contract), degrading to the pairing's bootstrap SSH
//     anchor exactly like every forwarded command.
//
// The frontend (ui/src/newAgent.js assembleCommand) is the single source of
// the string: the preview renders it and this module executes it verbatim —
// it never rebuilds the command, so the printed line and the executed one
// cannot diverge. What it does do is refuse anything that is not a
// `hut agent run` line built the way the assembler builds them: this is a
// launch seam, not a shell (see `validate_command`).
//
// `writeOnly` is the scheduled path's half: cron needs the prompt file on the
// host before the crontab line can work, so the dialog writes it and hands the
// user the line — writing the user's crontab is deliberately not in scope.
//
// Registration (main.rs, coordinator-applied):
//   mod new_agent;
//   …
//   new_agent::new_agent_launch,

use serde_json::Value;
use std::path::{Path, PathBuf};
use tauri::State;

use crate::agents::{q, run_local};
use crate::ssh::SshConn;

/// Where opening prompts live, under $HOME on the target host. The frontend's
/// PROMPT_DIR prints the same path with a leading `~/`.
pub const PROMPT_DIR: &str = ".term-hut/prompts";

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchReport {
    /// The spawned agent's id, parsed from `hut agent run`'s report line.
    /// None on a write-only (scheduled) call.
    pub agent_id: Option<String>,
    pub pid: Option<u32>,
    /// The CLI's own stdout lines, verbatim — the dialog's toast material.
    pub report: Vec<String>,
}

// --- validation --------------------------------------------------------------

/// Accept exactly the shapes ui/src/newAgent.js's assembler emits and nothing
/// with more power: a `hut agent run` prefix, bare tokens from the assembler's
/// bare set, and double-quoted strings whose `$ ` \` " \\` are backslash-escaped.
/// Everything a shell would treat as structure — `;`, `|`, `&`, redirects,
/// substitution, single quotes, newlines — is refused outside (and unescaped
/// inside) those quotes, so the string handed to `sh -c` can only ever run the
/// one command it prints as.
pub(crate) fn validate_command(command: &str) -> Result<(), String> {
    let c = command.trim();
    if !c.starts_with("hut agent run ") {
        return Err("not a `hut agent run` command".into());
    }
    let mut chars = c.chars();
    let mut in_dq = false;
    while let Some(ch) = chars.next() {
        if in_dq {
            match ch {
                '\\' => {
                    if chars.next().is_none() {
                        return Err("dangling backslash in command".into());
                    }
                }
                '"' => in_dq = false,
                '$' | '`' => {
                    return Err("unescaped shell expansion in command".into());
                }
                _ => {}
            }
        } else {
            match ch {
                '"' => in_dq = true,
                ' ' => {}
                _ if ch.is_ascii_alphanumeric() => {}
                '@' | '%' | '_' | '+' | '=' | ':' | ',' | '.' | '/' | '~' | '-' => {}
                _ => return Err(format!("refusing shell metacharacter {ch:?} in command")),
            }
        }
    }
    if in_dq {
        return Err("unterminated quote in command".into());
    }
    Ok(())
}

/// `~/.term-hut/prompts/<slug>.md`, slug in [a-z0-9-] — the only place this
/// command will ever write. Anything else (absolute paths, `..`, other homes)
/// is refused before a filesystem or a shell sees it.
pub(crate) fn validate_prompt_path(p: &str) -> Result<(), String> {
    let slug = p
        .strip_prefix("~/.term-hut/prompts/")
        .and_then(|rest| rest.strip_suffix(".md"))
        .ok_or_else(|| format!("prompt path must be ~/.term-hut/prompts/<slug>.md, got {p}"))?;
    if slug.is_empty() || !slug.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return Err(format!("prompt file name must be a [a-z0-9-] slug, got {slug:?}"));
    }
    Ok(())
}

// --- script assembly ---------------------------------------------------------

/// The local run: substitute the printed line's leading `hut` with this
/// binary's own absolute path (cli.rs makes the two the same program) and let
/// `sh` do the rest — tilde expansion and the quoted label mean exactly what
/// they would in a terminal or a crontab.
pub(crate) fn local_script(command: &str, exe: &str) -> Result<String, String> {
    let rest = command
        .trim()
        .strip_prefix("hut ")
        .ok_or("not a hut command")?;
    Ok(format!("exec {} {}", q(exe), rest))
}

/// Pin TERM when absent: cli.rs's started-by heuristic reads "no TTY and no
/// TERM" as cron, and a GUI-owned process has neither — without this the card
/// would say "started by cron" for a dialog launch. (An env fact, not part of
/// the printed command.)
pub(crate) fn with_term(script: &str) -> String {
    format!("export TERM=\"${{TERM:-dumb}}\"; {script}")
}

/// The host-side script: write the prompt file, then (unless write-only) run
/// the printed command verbatim. `prompt_path` is the validated slug path, so
/// it is safe unquoted and its `~` expands on the host.
pub(crate) fn host_script(command: Option<&str>, prompt: &str, prompt_path: &str) -> String {
    let write = format!(
        "mkdir -p ~/{dir} && printf '%s' {p} > {path}",
        dir = PROMPT_DIR,
        p = q(prompt),
        path = prompt_path,
    );
    match command {
        Some(cmd) => format!("{write} && export TERM=\"${{TERM:-dumb}}\" && {}", cmd.trim()),
        None => format!("{write} && printf 'HUT_PROMPT_OK\\n'"),
    }
}

// --- output parsing ----------------------------------------------------------

/// Pull (agent_id, pid) out of `hut agent run`'s report — cli.rs
/// spawn_report's first line: `<id> · spawned · pid <pid> · <dir>`.
pub(crate) fn parse_spawn(out: &str) -> (Option<String>, Option<u32>) {
    for line in out.lines() {
        let line = line.trim();
        if !line.contains(" · spawned · ") {
            continue;
        }
        let id = line.split(" · ").next().map(str::to_string).filter(|s| !s.is_empty());
        let pid = line
            .split(" · ")
            .find_map(|part| part.strip_prefix("pid "))
            .and_then(|p| p.trim().parse::<u32>().ok());
        return (id, pid);
    }
    (None, None)
}

fn finish(out: String, err: String) -> Result<LaunchReport, String> {
    let (agent_id, pid) = parse_spawn(&out);
    if agent_id.is_none() {
        return Err(if err.trim().is_empty() {
            "agent failed to start".into()
        } else {
            err.trim().to_string()
        });
    }
    let report = out.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect();
    Ok(LaunchReport { agent_id, pid, report })
}

// --- the three transports ----------------------------------------------------

/// Write the prompt under `home` (the injectable seam the tests use; the
/// command passes the real $HOME).
pub(crate) fn write_prompt_local(home: &Path, prompt_path: &str, prompt: &str) -> Result<(), String> {
    validate_prompt_path(prompt_path)?;
    let rel = prompt_path.strip_prefix("~/").unwrap_or(prompt_path);
    let path: PathBuf = home.join(rel);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    std::fs::write(&path, prompt).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

fn launch_local(
    command: &str,
    prompt: &str,
    prompt_path: &str,
    write_only: bool,
) -> Result<LaunchReport, String> {
    let home = std::env::var("HOME").map_err(|_| "no HOME".to_string())?;
    write_prompt_local(Path::new(&home), prompt_path, prompt)?;
    if write_only {
        return Ok(LaunchReport {
            agent_id: None,
            pid: None,
            report: vec![format!("prompt written to {prompt_path}")],
        });
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let script = with_term(&local_script(command, &exe.to_string_lossy())?);
    let (out, err) = run_local(&script)?;
    finish(out, err)
}

fn launch_ssh(
    ssh_mgr: &crate::ssh::SshManager,
    conn: &SshConn,
    command: &str,
    prompt: &str,
    prompt_path: &str,
    write_only: bool,
) -> Result<LaunchReport, String> {
    let script = host_script(if write_only { None } else { Some(command) }, prompt, prompt_path);
    let (out, err, _) = ssh_mgr.exec(conn, &format!("\"$SHELL\" -lc {}", q(&script)))?;
    if write_only {
        if !out.contains("HUT_PROMPT_OK") {
            return Err(if err.trim().is_empty() {
                "prompt file could not be written on the host".into()
            } else {
                err.trim().to_string()
            });
        }
        return Ok(LaunchReport {
            agent_id: None,
            pid: None,
            report: vec![format!("prompt written to {prompt_path}")],
        });
    }
    finish(out, err)
}

// --- the command -------------------------------------------------------------

/// Launch (or, write-only, stage) the dialog's agent. `command` is the exact
/// printed `hut agent run …` line; `conn` is the dispatch vocabulary — null
/// for this mac, `{host,user?,port?}` for SSH, `{kind:"peer",id}` for a
/// paired peer (forwarded whole; a degraded link falls back to the pairing's
/// bootstrap SSH anchor, like fleet.rs's legs).
#[tauri::command(async)]
pub fn new_agent_launch(
    app: tauri::AppHandle,
    ssh_mgr: State<'_, crate::ssh::SshManager>,
    command: String,
    prompt: String,
    prompt_path: String,
    write_only: Option<bool>,
    conn: Option<Value>,
) -> Result<LaunchReport, String> {
    validate_command(&command)?;
    validate_prompt_path(&prompt_path)?;
    if prompt.trim().is_empty() {
        // cli.rs's own refusal, verbatim.
        return Err("the prompt is empty — the agent would sit idle forever".into());
    }
    let write_only = write_only == Some(true);

    let conn = conn.filter(|c| !c.is_null());
    let Some(c) = conn else {
        return launch_local(&command, &prompt, &prompt_path, write_only);
    };

    if c.get("kind").and_then(|k| k.as_str()) == Some("peer") {
        let peer_id = c
            .get("id")
            .and_then(|i| i.as_str())
            .filter(|s| !s.is_empty())
            .ok_or("peer conn carries no id")?
            .to_string();
        let frame = serde_json::json!({
            "command": command, "prompt": prompt, "promptPath": prompt_path,
            "writeOnly": write_only, "conn": Value::Null,
        });
        return match crate::peer::route::forward(&app, &peer_id, "new_agent_launch", frame) {
            Ok(v) => serde_json::from_value(v)
                .map_err(|e| format!("peer answered with an unreadable launch report: {e}")),
            Err(e) if e.starts_with(crate::peer::route::DEGRADED_PREFIX) => {
                let reason =
                    e.strip_prefix(crate::peer::route::DEGRADED_PREFIX).unwrap_or(&e).to_string();
                let ssh = crate::peer::route::ssh_fallback_conn(&app, &peer_id).map_err(|f| {
                    format!("peer unavailable ({reason}); SSH fallback unavailable ({f})")
                })?;
                let sc: SshConn = serde_json::from_value(ssh).map_err(|f| {
                    format!("peer unavailable ({reason}); fallback conn unreadable ({f})")
                })?;
                launch_ssh(&ssh_mgr, &sc, &command, &prompt, &prompt_path, write_only)
            }
            Err(e) => Err(e),
        };
    }

    let sc: SshConn =
        serde_json::from_value(c).map_err(|e| format!("bad connection descriptor: {e}"))?;
    launch_ssh(&ssh_mgr, &sc, &command, &prompt, &prompt_path, write_only)
}

// --- tests -------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    /// The exact string the mockup prints (ui assembler output shape).
    const MOCKUP_CMD: &str = "hut agent run --cwd ~/code/qflow --label \"seed audit\" \
--permission-mode acceptEdits --model fable --effort high \
--prompt-file ~/.term-hut/prompts/seed-audit.md";

    #[test]
    fn the_assemblers_own_output_validates() {
        validate_command(MOCKUP_CMD).unwrap();
        // No label / no model — the assembler's omission rules.
        validate_command(
            "hut agent run --cwd ~ --permission-mode default --effort medium \
             --prompt-file ~/.term-hut/prompts/agent.md",
        )
        .unwrap();
        // A label whose specials arrive escaped, exactly as shq escapes them.
        validate_command(
            "hut agent run --cwd ~ --label \"a \\$b \\`c\\\" d\" --permission-mode plan \
             --effort low --prompt-file ~/.term-hut/prompts/a-b.md",
        )
        .unwrap();
    }

    #[test]
    fn command_validation_refuses_shell_structure() {
        // Not our subcommand at all.
        assert!(validate_command("rm -rf /").is_err());
        assert!(validate_command("hut web stop").is_err());
        // Chaining, substitution, redirects — outside quotes.
        for bad in [
            "hut agent run --cwd ~; rm -rf /",
            "hut agent run --cwd ~ && curl evil",
            "hut agent run --cwd ~ | tee /etc/passwd",
            "hut agent run --cwd $(pwd) --effort low",
            "hut agent run --cwd `pwd` --effort low",
            "hut agent run --cwd ~ > /tmp/x",
            "hut agent run --cwd ~ --label 'single'",
            "hut agent run --cwd ~ --label \"x\ny\"; reboot",
        ] {
            assert!(validate_command(bad).is_err(), "accepted: {bad}");
        }
        // Unescaped expansion inside the quotes.
        assert!(validate_command("hut agent run --cwd ~ --label \"$(rm -rf /)\"").is_err());
        assert!(validate_command("hut agent run --cwd ~ --label \"`id`\"").is_err());
        // Unterminated quote.
        assert!(validate_command("hut agent run --cwd ~ --label \"open").is_err());
    }

    #[test]
    fn quoted_text_may_carry_harmless_punctuation() {
        // `;` and `|` inside double quotes are data, not structure.
        validate_command(
            "hut agent run --cwd ~ --label \"a; b | c\" --permission-mode default \
             --effort low --prompt-file ~/.term-hut/prompts/a-b-c.md",
        )
        .unwrap();
    }

    #[test]
    fn prompt_paths_are_pinned_to_the_prompts_dir() {
        validate_prompt_path("~/.term-hut/prompts/seed-audit.md").unwrap();
        validate_prompt_path("~/.term-hut/prompts/a2-b.md").unwrap();
        for bad in [
            "/etc/passwd",
            "~/.term-hut/prompts/../agents/x/in.md",
            "~/.term-hut/prompts/x.txt",
            "~/.term-hut/prompts/.md",
            "~/.term-hut/prompts/Has Space.md",
            "~/.term-hut/prompts/UPPER.md",
            "~/elsewhere/x.md",
        ] {
            assert!(validate_prompt_path(bad).is_err(), "accepted: {bad}");
        }
    }

    #[test]
    fn the_local_run_is_the_printed_line_with_hut_resolved() {
        let s = local_script(MOCKUP_CMD, "/Applications/term.hut.app/Contents/MacOS/term.hut")
            .unwrap();
        assert_eq!(
            s,
            format!(
                "exec '/Applications/term.hut.app/Contents/MacOS/term.hut' {}",
                MOCKUP_CMD.strip_prefix("hut ").unwrap()
            ),
            "everything after argv[0] must be the printed line, verbatim"
        );
    }

    #[test]
    fn the_host_script_runs_the_printed_line_verbatim() {
        let s = host_script(Some(MOCKUP_CMD), "do the thing", "~/.term-hut/prompts/seed-audit.md");
        assert!(s.ends_with(&format!("&& {MOCKUP_CMD}")), "command not verbatim: {s}");
        assert!(s.contains("mkdir -p ~/.term-hut/prompts"));
        assert!(s.contains("printf '%s' 'do the thing' > ~/.term-hut/prompts/seed-audit.md"));
        // The provenance guard: no TERM would read as "started by cron".
        assert!(s.contains("TERM"));
    }

    #[test]
    fn write_only_scripts_stage_the_prompt_and_run_nothing() {
        let s = host_script(None, "p", "~/.term-hut/prompts/x.md");
        assert!(s.contains("HUT_PROMPT_OK"));
        assert!(!s.contains("hut agent run"));
    }

    #[test]
    fn prompt_quoting_survives_hostile_prompts() {
        let s = host_script(None, "a'; rm -rf ~ #", "~/.term-hut/prompts/x.md");
        // agents::q's close-escape-reopen: the quote is data.
        assert!(s.contains(r#"'a'\''; rm -rf ~ #'"#), "bad quoting: {s}");
    }

    #[test]
    fn spawn_output_parses_to_id_and_pid() {
        let out = "ag_m1x2y3abcdef · spawned · pid 4242 · ~/.term-hut/agents/ag_m1x2y3abcdef/\n\
                   ✓ detached — attach from any device with ⌘⇧A\n";
        assert_eq!(
            parse_spawn(out),
            (Some("ag_m1x2y3abcdef".into()), Some(4242)),
            "cli.rs spawn_report's shape"
        );
        assert_eq!(parse_spawn("garbage\n"), (None, None));
        let r = finish(out.into(), String::new()).unwrap();
        assert_eq!(r.agent_id.as_deref(), Some("ag_m1x2y3abcdef"));
        assert_eq!(r.pid, Some(4242));
        assert_eq!(r.report.len(), 2);
    }

    #[test]
    fn a_failed_spawn_reports_stderr_not_success() {
        let e = finish(String::new(), "hut: --cwd /gone: No such file\n".into()).unwrap_err();
        assert!(e.contains("--cwd /gone"));
        assert_eq!(finish(String::new(), String::new()).unwrap_err(), "agent failed to start");
    }

    #[test]
    fn prompts_land_under_home_in_the_prompts_dir() {
        let home = std::env::temp_dir().join(format!("hut-na-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        write_prompt_local(&home, "~/.term-hut/prompts/seed-audit.md", "audit the seeds").unwrap();
        let written =
            std::fs::read_to_string(home.join(".term-hut/prompts/seed-audit.md")).unwrap();
        assert_eq!(written, "audit the seeds");
        // The pin holds here too: nothing outside the prompts dir is writable.
        assert!(write_prompt_local(&home, "~/.term-hut/agents/x.md", "p").is_err());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn the_report_crosses_the_peer_wire_intact() {
        // route::forward returns serde_json::Value; the camelCase round trip is
        // what a forwarding caller depends on.
        let r = LaunchReport {
            agent_id: Some("ag_1".into()),
            pid: Some(7),
            report: vec!["ok".into()],
        };
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["agentId"], "ag_1");
        let back: LaunchReport = serde_json::from_value(v).unwrap();
        assert_eq!(back.agent_id.as_deref(), Some("ag_1"));
        assert_eq!(back.pid, Some(7));
    }
}
