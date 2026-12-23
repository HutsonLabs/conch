// AI inline completion: one `claude -p` per request, on behalf of the editor.
//
// The provider is the user's own `claude` binary in headless print mode —
// never an HTTP call of ours. PRODUCT.md: the app "contains zero Anthropic
// auth code"; the CLI reads its own keychain and ~/.claude credentials, and
// we inherit that by spawning it (find_claude, as agent launches do). The price
// of that is a whole process per suggestion — seconds, not milliseconds — so
// this module is mostly about not waiting for the wrong one:
//
//   * stdin is closed. With it open the CLI waits three seconds for piped
//     input before it starts thinking, which is most of a completion's
//     budget gone before the model has seen the prompt.
//   * `--tools ""`: a completion must never edit files or run commands, and
//     skipping the tool preamble is faster besides. `--no-session-persistence`
//     keeps hundreds of one-line completions out of `claude --resume`.
//   * a hard timeout kills the child; the editor shows a "…" marker while it
//     waits, and a suggestion that arrives after the caret has moved on is
//     worthless, so the frontend also cancels (claude_complete_cancel), which
//     kills the child by id.
//   * the cwd is the temp dir, not the file's project: `-p` in a project dir
//     loads its CLAUDE.md and hooks, which the model doesn't need for eight
//     lines of code and the user doesn't want to pay for on every keystroke.
//
// Never logged: the prompt (it carries the user's code) and the answer.

use hut_core::sync::LockExt;
use std::collections::HashMap;
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::Duration;

use tauri::State;

use crate::claude::find_claude;

/// The frontend's default; matches ghostTextUi.js's TIMEOUT_MS.
pub const DEFAULT_TIMEOUT_MS: u64 = 12_000;
/// Below this a request could never succeed — the CLI's own startup is a
/// good fraction of a second.
pub const MIN_TIMEOUT_MS: u64 = 1_000;
/// Above this a "…" marker in the editor is a lie: nobody is still waiting.
pub const MAX_TIMEOUT_MS: u64 = 60_000;

/// The typed error the UI turns into its one-time "needs the claude CLI"
/// toast. A string rather than an enum because Tauri command errors cross
/// as strings and the frontend matches on this exact value.
pub const ERR_MISSING: &str = "claude-missing";
/// The child was killed by claude_complete_cancel — the editor moved on.
pub const ERR_CANCELLED: &str = "cancelled";
/// The child outlived the timeout and was killed.
pub const ERR_TIMEOUT: &str = "timeout";

/// In-flight children by request id, so a cancel can reach the process.
/// The `Child` lives here, not in the waiting thread: kill() needs it, and
/// the waiter reads stdout through a handle taken off it before insertion.
#[derive(Default)]
pub struct CompleteState {
    children: Mutex<HashMap<u64, Child>>,
}

/// The argv after the binary. `-p` and the prompt come first so that a
/// prompt beginning with a dash still reads as the prompt's text and not a
/// flag — clap-style parsers stop treating an arg as an option once it is
/// the value of `-p`.
pub(crate) fn complete_args(prompt: &str, model: Option<&str>) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        prompt.to_string(),
        "--output-format".into(),
        "text".into(),
        "--tools".into(),
        "".into(),
        "--no-session-persistence".into(),
    ];
    if let Some(m) = model.filter(|m| !m.trim().is_empty()) {
        args.push("--model".into());
        args.push(m.to_string());
    }
    args
}

/// The frontend's timeout, held to [MIN, MAX]; absent means the default.
pub(crate) fn clamp_timeout(ms: Option<u64>) -> Duration {
    Duration::from_millis(ms.unwrap_or(DEFAULT_TIMEOUT_MS).clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS))
}

pub(crate) fn missing_error() -> String {
    ERR_MISSING.to_string()
}

/// The error for a child that exited non-zero: its status and the tail of
/// its stderr, where the CLI puts the reason. The prompt is never part of
/// it.
pub(crate) fn failure_message(code: Option<i32>, stderr: &str) -> String {
    let tail: Vec<&str> = stderr.lines().rev().take(3).collect::<Vec<_>>().into_iter().rev().collect();
    let tail = tail.join(" ").trim().to_string();
    let status = code.map(|c| c.to_string()).unwrap_or_else(|| "signal".into());
    if tail.is_empty() {
        format!("claude exited with status {status}")
    } else {
        format!("claude exited with status {status}: {tail}")
    }
}

/// Take the child out of the map and reap it. None when a cancel (or the
/// timeout, or an earlier completion) already did.
fn take(state: &CompleteState, id: u64) -> Option<Child> {
    state.children.lock_unpoisoned().remove(&id)
}

/// Kill and reap the child for `id`, if it is still ours. Killing before
/// removing is safe: the map holds the unreaped `Child`, so its pid cannot
/// have been reused.
fn kill(state: &CompleteState, id: u64) -> bool {
    match take(state, id) {
        Some(mut child) => {
            let _ = child.kill();
            let _ = child.wait();
            true
        }
        None => false,
    }
}

/// Run one completion. Returns the CLI's stdout, or one of the typed errors
/// (ERR_MISSING / ERR_CANCELLED / ERR_TIMEOUT) or a failure message.
#[tauri::command(async)]
pub fn claude_complete(
    state: State<'_, CompleteState>,
    id: u64,
    prompt: String,
    model: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<String, String> {
    let bin = find_claude().ok_or_else(missing_error)?;
    let mut child = Command::new(bin)
        .args(complete_args(&prompt, model.as_deref()))
        .current_dir(std::env::temp_dir())
        // The CLI refuses to nest inside a Claude Code session; the app
        // may have been launched from one.
        .env_remove("CLAUDECODE")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut stdout = child.stdout.take().ok_or("no stdout")?;
    let mut stderr = child.stderr.take().ok_or("no stderr")?;
    state.children.lock_unpoisoned().insert(id, child);

    // Readers on their own threads: the child's pipes must drain whatever
    // happens, and a killed child closes them, which ends the read.
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = String::new();
        let _ = stdout.read_to_string(&mut out);
        let _ = tx.send(out);
    });
    let err_thread = std::thread::spawn(move || {
        let mut err = String::new();
        let _ = stderr.read_to_string(&mut err);
        err
    });

    let out = match rx.recv_timeout(clamp_timeout(timeout_ms)) {
        Ok(out) => out,
        Err(_) => {
            // Ours to kill, unless a cancel got there first.
            return Err(if kill(&state, id) { ERR_TIMEOUT } else { ERR_CANCELLED }.into());
        }
    };
    // EOF on stdout: exited, or killed by a cancel that also took it out of
    // the map. Only the former leaves a child for us to reap.
    let Some(mut child) = take(&state, id) else {
        return Err(ERR_CANCELLED.into());
    };
    let status = child.wait().map_err(|e| e.to_string())?;
    let err = err_thread.join().unwrap_or_default();
    if !status.success() {
        return Err(failure_message(status.code(), &err));
    }
    Ok(out)
}

/// Kill the in-flight completion `id`, if there is one. A no-op for an id
/// that already finished — the editor cancels on every caret move and most
/// of those have nothing to cancel.
#[tauri::command(async)]
pub fn claude_complete_cancel(state: State<'_, CompleteState>, id: u64) {
    kill(&state, id);
}

// ---- Host facts, for the terminal's ⌘I ------------------------------------
//
// The terminal's "describe it, get the command" (ui/src/termAskUi.js) runs
// the same `claude_complete` above with its own prompt; the one thing it
// needs that the webview can't know is what the anchor's host *is*. A remote
// workspace's shell is on that host, so the answer must be too — `uname`,
// the distro and the login shell over the pooled SSH connection, not this
// Mac's: GNU `find` on a Linux box, BSD `find` on a Mac. Not a conch-server
// command (it isn't in `routes_through_server`), so it runs here and reaches
// the host by `SshManager::exec`, as remote::holders' listing does.

/// The probe. `key<TAB>value` lines, so a missing tool is a missing line
/// rather than a parse error. `sw_vers` names macOS by its product version
/// (uname only says Darwin); os-release names the distro, which decides apt
/// vs dnf vs pacman.
const HOST_FACTS_SCRIPT: &str = r#"printf 'os\t%s\n' "$(uname -srm 2>/dev/null)"
printf 'shell\t%s\n' "${SHELL:-}"
if command -v sw_vers >/dev/null 2>&1; then printf 'distro\tmacOS %s\n' "$(sw_vers -productVersion)"
elif [ -r /etc/os-release ]; then (. /etc/os-release; printf 'distro\t%s\n' "${PRETTY_NAME:-$NAME}"); fi"#;

/// What the prompt says about the host. Any field may be empty: a host that
/// answered nothing is still a host, and the prompt just says less.
#[derive(serde::Serialize, Default, Debug, PartialEq)]
pub struct HostFacts {
    pub os: String,
    pub distro: String,
    pub shell: String,
}

pub(crate) fn parse_host_facts(out: &str) -> HostFacts {
    let mut facts = HostFacts::default();
    for line in out.lines() {
        let Some((key, val)) = line.split_once('\t') else { continue };
        let val = val.trim().to_string();
        match key.trim() {
            "os" => facts.os = val,
            "distro" => facts.distro = val,
            "shell" => facts.shell = val,
            _ => {}
        }
    }
    facts
}

/// The anchor's host: this machine when `conn` is absent, else the SSH host.
/// Never an error — a probe that fails answers empty facts and the prompt
/// goes without them.
#[tauri::command(async)]
pub fn host_facts(ssh_mgr: State<'_, crate::ssh::SshManager>, conn: Option<crate::ssh::SshConn>) -> HostFacts {
    match conn {
        Some(conn) => ssh_mgr
            .exec(&conn, HOST_FACTS_SCRIPT)
            .map(|(out, _, _)| parse_host_facts(&out))
            .unwrap_or_default(),
        None => {
            let out = crate::hostspawn::command("sh")
                .arg("-c")
                .arg(HOST_FACTS_SCRIPT)
                .stdin(Stdio::null())
                .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
                .unwrap_or_default();
            let mut facts = parse_host_facts(&out);
            // The shell a pane actually gets (main.rs pty_spawn): under a
            // Flatpak the host's passwd entry, not the runtime's $SHELL.
            if let Some(shell) = crate::hostspawn::login_shell() {
                facts.shell = shell;
            }
            facts
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_facts_are_read_by_key_and_missing_lines_are_empty() {
        let out = "os\tLinux 6.8.0-45-generic x86_64\nshell\t/usr/bin/zsh\ndistro\tUbuntu 24.04.1 LTS\n";
        assert_eq!(
            parse_host_facts(out),
            HostFacts {
                os: "Linux 6.8.0-45-generic x86_64".into(),
                distro: "Ubuntu 24.04.1 LTS".into(),
                shell: "/usr/bin/zsh".into(),
            }
        );
        // A login banner on stdout, no os-release, an unset $SHELL: what is
        // there is read, the rest stays empty.
        let facts = parse_host_facts("welcome to box\nos\tDarwin 27.0.0 arm64\nshell\t\n");
        assert_eq!(facts.os, "Darwin 27.0.0 arm64");
        assert_eq!(facts.shell, "");
        assert_eq!(facts.distro, "");
    }

    #[test]
    fn the_probe_script_names_this_machine() {
        let out = Command::new("sh").arg("-c").arg(HOST_FACTS_SCRIPT).output().unwrap();
        let facts = parse_host_facts(&String::from_utf8_lossy(&out.stdout));
        assert!(!facts.os.is_empty(), "{facts:?}");
        #[cfg(target_os = "macos")]
        assert!(facts.distro.starts_with("macOS "), "{facts:?}");
    }

    #[test]
    fn argv_is_headless_text_with_no_tools_and_no_session() {
        let args = complete_args("PROMPT", None);
        // -p first, the prompt right after it, so nothing else can be
        // mistaken for the prompt.
        assert_eq!(&args[..2], ["-p", "PROMPT"]);
        assert!(args.windows(2).any(|w| w == ["--output-format", "text"]));
        // No tools: a completion must never edit files or run commands, and
        // the tool preamble would only slow the answer down.
        assert!(args.windows(2).any(|w| w == ["--tools", ""]));
        // No session on disk: hundreds of one-line completions must not
        // litter `claude --resume`.
        assert!(args.iter().any(|a| a == "--no-session-persistence"));
        assert!(!args.iter().any(|a| a == "--model"));
    }

    #[test]
    fn model_is_passed_only_when_given() {
        let args = complete_args("PROMPT", Some("haiku"));
        assert!(args.windows(2).any(|w| w == ["--model", "haiku"]));
        // An empty model name is "unset", not `--model ""`.
        let args = complete_args("PROMPT", Some(""));
        assert!(!args.iter().any(|a| a == "--model"));
    }

    #[test]
    fn timeout_is_clamped_to_a_sane_band() {
        assert_eq!(clamp_timeout(None), Duration::from_millis(DEFAULT_TIMEOUT_MS));
        assert_eq!(clamp_timeout(Some(12_000)), Duration::from_millis(12_000));
        assert_eq!(clamp_timeout(Some(0)), Duration::from_millis(MIN_TIMEOUT_MS));
        assert_eq!(clamp_timeout(Some(10)), Duration::from_millis(MIN_TIMEOUT_MS));
        assert_eq!(clamp_timeout(Some(u64::MAX)), Duration::from_millis(MAX_TIMEOUT_MS));
    }

    #[test]
    fn a_missing_binary_is_the_typed_error_the_ui_toasts_on() {
        assert_eq!(missing_error(), ERR_MISSING);
        assert_eq!(ERR_MISSING, "claude-missing");
    }

    #[test]
    fn a_dead_child_reports_by_status_and_stderr_tail_never_the_prompt() {
        let msg = failure_message(Some(1), "boom\nsecond line");
        assert!(msg.contains("1"));
        assert!(msg.contains("second line"));
        // Long stderr is trimmed to its tail: the last lines are where the
        // CLI puts the reason.
        let long = (0..50).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n");
        let msg = failure_message(Some(2), &long);
        assert!(msg.contains("line 49"));
        assert!(!msg.contains("line 0\n"));
    }

    #[test]
    fn cancel_kills_a_child_and_a_second_cancel_is_a_no_op() {
        // A real child that would otherwise outlive the test: `sleep`.
        let state = CompleteState::default();
        let child = Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let pid = child.id();
        state.children.lock_unpoisoned().insert(7, child);
        assert!(kill(&state, 7));
        assert!(!kill(&state, 7));
        // Reaped: kill -0 must fail now.
        assert_ne!(unsafe { libc::kill(pid as i32, 0) }, 0);
    }
}
