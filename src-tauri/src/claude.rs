// The `claude` CLI itself: locating the binary and reporting its version.
//
// Session lifecycle lives in agents.rs — sessions are detached processes behind
// a FIFO now, not children of this app. See docs/detached-agents.md.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::ssh::{SshConn, SshManager};

pub(crate) fn find_claude() -> Option<std::path::PathBuf> {
    // GUI apps on macOS don't inherit the shell PATH; ask a login shell,
    // then fall back to common install locations.
    if let Ok(out) = Command::new("/bin/zsh")
        .args(["-lc", "command -v claude"])
        .output()
    {
        if out.status.success() {
            let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !p.is_empty() {
                return Some(p.into());
            }
        }
    }
    let home = std::env::var("HOME").ok()?;
    for cand in [
        format!("{home}/.local/bin/claude"),
        "/usr/local/bin/claude".into(),
        "/opt/homebrew/bin/claude".into(),
    ] {
        let p = std::path::PathBuf::from(&cand);
        if p.exists() {
            return Some(p);
        }
    }
    None
}

/// Version of the installed Claude Code CLI, e.g. "2.1.223". Shown in the
/// chat context row; cached by the frontend so this runs once per launch.
#[tauri::command(async)]
pub fn claude_version() -> Result<String, String> {
    let bin = find_claude().ok_or("claude CLI not found")?;
    let out = Command::new(bin)
        .arg("--version")
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err("claude --version failed".into());
    }
    // Output looks like "2.1.223 (Claude Code)"; keep just the number.
    let text = String::from_utf8_lossy(&out.stdout);
    let ver = text.split_whitespace().next().unwrap_or("").to_string();
    if ver.is_empty() {
        return Err("could not parse claude version".into());
    }
    Ok(ver)
}

// --- Workspace trust (~/.claude.json) ---------------------------------------
//
// Headless (`-p`) sessions in a dir the user never trusted interactively skip
// hooks, statusLine, repo-scoped allow rules and additionalDirectories. The
// CLI's own documented bypass (docs/claude-2.1.226-protocol-notes.md §1/§6) is
// `projects[<cwd>].hasTrustDialogAccepted: true` in ~/.claude.json, which the
// two commands below read and grant.
//
// Path-key convention: the CLI keys `projects` by the session's absolute cwd
// string *verbatim* — it records `process.cwd()`, which is never
// slash-terminated (except "/" itself). So the only normalization we apply is
// trimming trailing slashes; no symlink resolution, no case folding. Callers
// must pass the same absolute path they will spawn the agent with.

/// Normalize a path into the `projects` key the CLI uses: the string verbatim
/// minus any trailing slashes ("/a/b/" → "/a/b"), with "/" left intact.
fn trust_key(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        "/"
    } else {
        trimmed
    }
}

/// Absolute path of the CLI's global config on this machine.
fn claude_json_path() -> Result<PathBuf, String> {
    let home = std::env::var("HOME").map_err(|_| "HOME not set".to_string())?;
    Ok(PathBuf::from(home).join(".claude.json"))
}

/// Whether parsed ~/.claude.json content marks `path` trusted. Unparseable
/// content reads as not-trusted here (status is a read; only grant refuses).
fn trust_in_text(text: &str, path: &str) -> bool {
    serde_json::from_str::<Value>(text)
        .ok()
        .as_ref()
        .and_then(|v| v.get("projects"))
        .and_then(|p| p.get(trust_key(path)))
        .and_then(|e| e.get("hasTrustDialogAccepted"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// The read-modify-write core, pure text → text so tests can drive it without
/// touching real files. Preserves every unknown key at every level: the file
/// is parsed as `serde_json::Value` and only
/// projects[<key>].hasTrustDialogAccepted is inserted/overwritten, creating
/// the `projects` object and the per-project object if missing. A missing or
/// empty file is `{}`; content that fails to parse is an Err — we never
/// clobber a file we can't read back faithfully.
fn grant_in_text(text: &str, path: &str) -> Result<String, String> {
    let mut root: Value = if text.trim().is_empty() {
        Value::Object(Map::new())
    } else {
        serde_json::from_str(text).map_err(|e| {
            format!("refusing to modify ~/.claude.json: existing content is not valid JSON ({e})")
        })?
    };
    let obj = root
        .as_object_mut()
        .ok_or("refusing to modify ~/.claude.json: top level is not a JSON object")?;
    let projects = obj
        .entry("projects")
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or("refusing to modify ~/.claude.json: \"projects\" is not an object")?;
    let entry = projects
        .entry(trust_key(path).to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or("refusing to modify ~/.claude.json: the project entry is not an object")?;
    entry.insert("hasTrustDialogAccepted".into(), Value::Bool(true));
    // The CLI writes this file pretty-printed (2-space indent); match it so a
    // grant doesn't reflow the user's whole config into one line.
    serde_json::to_string_pretty(&root).map_err(|e| e.to_string())
}

/// Local grant against an explicit file path (injectable for tests). Atomic:
/// write a temp file in the same directory, copy the original's permissions
/// (0600 for a fresh file, matching how the CLI creates it), then rename over.
fn grant_at(file: &Path, path: &str) -> Result<(), String> {
    let (text, orig_perms) = match std::fs::read_to_string(file) {
        Ok(t) => (t, Some(std::fs::metadata(file).map_err(|e| e.to_string())?.permissions())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (String::new(), None),
        Err(e) => return Err(format!("reading {}: {e}", file.display())),
    };
    let updated = grant_in_text(&text, path)?;

    let dir = file.parent().ok_or("claude.json path has no parent directory")?;
    let tmp = dir.join(format!(
        ".{}.hut-tmp-{}",
        file.file_name().and_then(|n| n.to_str()).unwrap_or("claude.json"),
        std::process::id()
    ));
    std::fs::write(&tmp, &updated).map_err(|e| format!("writing {}: {e}", tmp.display()))?;
    let perms = orig_perms.unwrap_or_else(|| {
        use std::os::unix::fs::PermissionsExt;
        std::fs::Permissions::from_mode(0o600)
    });
    if let Err(e) = std::fs::set_permissions(&tmp, perms) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("setting permissions on {}: {e}", tmp.display()));
    }
    std::fs::rename(&tmp, file).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("replacing {}: {e}", file.display())
    })
}

/// Trust state of `path` for the CLI: `trusted` =
/// projects[<path>].hasTrustDialogAccepted === true in ~/.claude.json,
/// `exists` = whether ~/.claude.json itself exists. An SSH workspace's is
/// read on the host by its hut-server (`hut_core::claude_cli`).
#[tauri::command(async)]
pub fn claude_trust_status(path: String, conn: Option<SshConn>) -> Result<Value, String> {
    crate::remote::local_only(conn.as_ref())?;
    let text = match std::fs::read_to_string(claude_json_path()?) {
        Ok(t) => Some(t),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    Ok(match text {
        Some(t) => json!({ "trusted": trust_in_text(&t, &path), "exists": true }),
        None => json!({ "trusted": false, "exists": false }),
    })
}

/// Mark `path` trusted in ~/.claude.json (the CLI's documented headless-trust
/// bypass). Preserves every other key in the file; refuses if the existing
/// file doesn't parse. Temp file + rename in $HOME, permissions copied from
/// the original (0600 when creating). An SSH workspace's grant is its
/// hut-server's.
#[tauri::command(async)]
pub fn claude_trust_grant(path: String, conn: Option<SshConn>) -> Result<(), String> {
    crate::remote::local_only(conn.as_ref())?;
    grant_at(&claude_json_path()?, &path)
}

// --- CLI agent registry (`claude agents --json`) -----------------------------

/// How long we give `claude agents --json` before declaring it wedged.
const REGISTRY_TIMEOUT: Duration = Duration::from_secs(15);

/// Run `claude agents --json` locally with a hard timeout. std has no
/// wait_timeout, so stdout/stderr drain on threads (a full pipe would
/// deadlock try_wait polling) while we poll the child and kill on deadline.
fn registry_local() -> Result<(String, String, i32), String> {
    let bin = find_claude().ok_or("claude CLI not found")?;
    let mut child = Command::new(bin)
        .args(["agents", "--json"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let out_h = std::thread::spawn(move || {
        let mut s = String::new();
        use std::io::Read;
        let _ = stdout.read_to_string(&mut s);
        s
    });
    let err_h = std::thread::spawn(move || {
        let mut s = String::new();
        use std::io::Read;
        let _ = stderr.read_to_string(&mut s);
        s
    });

    let deadline = std::time::Instant::now() + REGISTRY_TIMEOUT;
    let code = loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(status) => break status.code().unwrap_or(-1),
            None if std::time::Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("claude agents --json timed out after 15s".into());
            }
            None => std::thread::sleep(Duration::from_millis(50)),
        }
    };
    Ok((
        out_h.join().unwrap_or_default(),
        err_h.join().unwrap_or_default(),
        code,
    ))
}

/// The CLI's own agent registry, passed through verbatim: the parsed output
/// of `claude agents --json` (observed 2.1.226: a top-level array of
/// `{ pid, cwd, kind, startedAt (epoch ms), sessionId, name }`; 2.1.237 adds
/// optional `status` ("busy"/"idle"), `state`, and a short `id` on background
/// jobs — claude-2.1.237-protocol-notes.md §3). This sees
/// every running claude on the machine — term.hut's drawer only knows the
/// sessions it spawned. `--json` has no TTY/trust gate (protocol notes §1).
/// An SSH workspace's registry is its hut-server's.
#[tauri::command(async)]
pub fn claude_agents_registry(
    ssh_mgr: tauri::State<'_, SshManager>,
    conn: Option<SshConn>,
) -> Result<Value, String> {
    crate::remote::local_only(conn.as_ref())?;
    let (out, err, code) = registry_local()?;
    if code != 0 {
        return Err(if err.trim().is_empty() {
            format!("claude agents --json failed (exit {code})")
        } else {
            err.trim().to_string()
        });
    }
    let mut parsed: Value = serde_json::from_str(&out).map_err(|e| {
        let stderr = err.trim();
        if stderr.is_empty() {
            format!("claude agents --json produced unparseable output: {e}")
        } else {
            format!("claude agents --json produced unparseable output: {e} (stderr: {stderr})")
        }
    })?;
    stamp_registry_liveness(&mut parsed, &ssh_mgr, None);
    Ok(parsed)
}

/// Stamp each registry row with `live`, probed from its pid.
///
/// The registry is a file the CLI writes when a session starts; a session that
/// crashed, was SIGKILLed, or died with the terminal it ran in leaves its row
/// behind. term.hut only *watches* these sessions — there is no agent dir and
/// no verb to clear one — so a row nobody prunes shows up in the fleet forever.
/// Reading the pid is the only way to tell a running session from a headstone,
/// and the frontend drops the ones that come back dead.
///
/// A row with no usable pid keeps `live: true`: an old CLI that reports no pid
/// is telling us nothing, and "nothing" must not read as "dead" — better a row
/// that lingers than a live session hidden from its own dashboard.
///
/// The pids are this machine's: a registry on an SSH host (`conn`) is read,
/// and stamped, by its hut-server, so one handed here is left alone. The
/// `SshManager` is unused since that arm went to hut-server; the unit tests
/// still pass one.
fn stamp_registry_liveness(parsed: &mut Value, _ssh: &SshManager, conn: Option<&SshConn>) {
    let Some(rows) = parsed.as_array_mut() else { return };
    if conn.is_some() {
        return;
    }
    let pids: Vec<i64> =
        rows.iter().filter_map(|r| r.get("pid").and_then(Value::as_i64)).filter(|p| *p > 0).collect();
    if pids.is_empty() {
        return;
    }
    let dead: Vec<i64> = pids.into_iter().filter(|p| !pid_alive_local(*p)).collect();
    apply_liveness(rows, &dead);
}

/// Write `live` onto every row, given the pids known to be gone. Split out so
/// the marking rule is testable without a process or an SSH manager.
fn apply_liveness(rows: &mut [Value], dead: &[i64]) {
    for row in rows.iter_mut() {
        let live = match row.get("pid").and_then(Value::as_i64) {
            Some(p) if p > 0 => !dead.contains(&p),
            _ => true,
        };
        if let Some(o) = row.as_object_mut() {
            o.insert("live".into(), Value::Bool(live));
        }
    }
}

/// `kill(pid, 0)`: Ok means ours and alive, EPERM means alive but someone
/// else's (a session started under another user), anything else means gone.
fn pid_alive_local(pid: i64) -> bool {
    if pid <= 0 || pid > i64::from(i32::MAX) {
        return false;
    }
    // SAFETY: signal 0 sends nothing — it only runs the kernel's permission
    // and existence checks — and pid is range-checked above.
    if unsafe { libc::kill(pid as libc::pid_t, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A unique temp file path; the returned guard deletes it (and the tmp
    /// sibling pattern) on drop so failed tests don't litter /tmp.
    struct TmpFile(PathBuf);
    impl Drop for TmpFile {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
    fn tmp(name: &str) -> TmpFile {
        let p = std::env::temp_dir().join(format!(
            "hut-trust-test-{}-{}-{name}.json",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .subsec_nanos()
        ));
        TmpFile(p)
    }

    #[test]
    fn grant_preserves_unknown_keys() {
        let f = tmp("preserve");
        std::fs::write(
            &f.0,
            r#"{
  "numStartups": 42,
  "tipsHistory": { "x": 1 },
  "projects": {
    "/a/b": { "allowedTools": ["*"], "hasTrustDialogAccepted": false },
    "/other": { "hasTrustDialogAccepted": true }
  }
}"#,
        )
        .unwrap();
        grant_at(&f.0, "/a/b").unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&f.0).unwrap()).unwrap();
        assert_eq!(v["numStartups"], 42);
        assert_eq!(v["tipsHistory"]["x"], 1);
        assert_eq!(v["projects"]["/a/b"]["hasTrustDialogAccepted"], true);
        // Sibling key inside the project entry survives the flip.
        assert_eq!(v["projects"]["/a/b"]["allowedTools"][0], "*");
        // Unrelated project untouched.
        assert_eq!(v["projects"]["/other"]["hasTrustDialogAccepted"], true);
    }

    #[test]
    fn grant_creates_missing_chain() {
        let f = tmp("chain");
        // File doesn't exist at all: {} → projects → entry → flag.
        grant_at(&f.0, "/new/dir").unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&f.0).unwrap()).unwrap();
        assert_eq!(v["projects"]["/new/dir"]["hasTrustDialogAccepted"], true);
        // Fresh file gets 0600.
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&f.0).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn grant_refuses_corrupt_file() {
        let f = tmp("corrupt");
        std::fs::write(&f.0, "{ not json at all").unwrap();
        let err = grant_at(&f.0, "/a").unwrap_err();
        assert!(err.contains("not valid JSON"), "unexpected error: {err}");
        // The corrupt file was left byte-for-byte alone.
        assert_eq!(std::fs::read_to_string(&f.0).unwrap(), "{ not json at all");
    }

    #[test]
    fn trailing_slash_normalizes_to_cli_key() {
        let f = tmp("slash");
        grant_at(&f.0, "/a/b/").unwrap();
        let text = std::fs::read_to_string(&f.0).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        // Stored under the CLI's convention (no trailing slash)…
        assert_eq!(v["projects"]["/a/b"]["hasTrustDialogAccepted"], true);
        assert!(v["projects"].get("/a/b/").is_none());
        // …and both spellings read back trusted.
        assert!(trust_in_text(&text, "/a/b"));
        assert!(trust_in_text(&text, "/a/b/"));
        // Root stays "/".
        assert_eq!(trust_key("/"), "/");
        assert_eq!(trust_key("///"), "/");
    }
}

/// The registry liveness stamp: the fleet's only defence against a row the CLI
/// never pruned. See `stamp_registry_liveness`.
#[cfg(test)]
mod registry_liveness_tests {
    use super::*;

    fn row(pid: Value) -> Value {
        json!({ "pid": pid, "sessionId": "s", "cwd": "/w" })
    }

    #[test]
    fn our_own_process_is_alive_and_a_reaped_child_is_not() {
        assert!(pid_alive_local(i64::from(std::process::id() as u32)));

        // A child we spawned and waited on is gone for certain — unlike a
        // made-up pid, which could belong to anything.
        let mut child = Command::new("/bin/sh").args(["-c", "exit 0"]).spawn().expect("spawn");
        let dead = i64::from(child.id());
        child.wait().expect("wait");
        assert!(!pid_alive_local(dead), "a reaped child must not read as alive");
    }

    #[test]
    fn nonsense_pids_are_dead_not_probed() {
        // 0 is "every process in our group" to kill(2) and must never be sent
        // signal 0 by accident; negatives are process groups for the same
        // reason. Neither is a session we can resume.
        assert!(!pid_alive_local(0));
        assert!(!pid_alive_local(-1));
        assert!(!pid_alive_local(i64::from(i32::MAX) + 1));
    }

    #[test]
    fn rows_are_marked_from_the_dead_set() {
        let mut rows = vec![row(json!(11)), row(json!(22))];
        apply_liveness(&mut rows, &[22]);
        assert_eq!(rows[0]["live"], json!(true));
        assert_eq!(rows[1]["live"], json!(false), "a probed-dead pid marks its row");
    }

    #[test]
    fn a_row_without_a_usable_pid_stays_live() {
        // An old CLI reports no pid. "We know nothing" must not render as
        // "dead" — that would hide a running session from its own dashboard.
        let mut rows = vec![row(Value::Null), row(json!("x")), row(json!(0))];
        apply_liveness(&mut rows, &[0]);
        for r in &rows {
            assert_eq!(r["live"], json!(true), "unknown liveness is not death: {r}");
        }
    }

    #[test]
    fn a_registry_that_is_not_an_array_is_left_alone() {
        // `claude agents --json` is documented as an array; anything else is a
        // shape we don't understand, and rewriting it would be worse than
        // passing it through.
        let mgr = SshManager::default();
        let mut parsed = json!({ "error": "nope" });
        stamp_registry_liveness(&mut parsed, &mgr, None);
        assert_eq!(parsed, json!({ "error": "nope" }));
    }
}
