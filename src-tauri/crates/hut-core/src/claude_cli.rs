// claude_cli: the Claude Code CLI's own state on this host, ported from
// src-tauri/src/claude.rs for hut-server (the app's copy still serves its
// local and SSH hosts; until it moves here a fix to one belongs in both).
//
// - Workspace trust. Headless sessions in a dir the user never trusted
//   interactively skip hooks, statusLine and repo-scoped allow rules; the
//   CLI's documented bypass is `projects[<cwd>].hasTrustDialogAccepted:
//   true` in ~/.claude.json, which `trust_status` reads and `trust_grant`
//   sets. The CLI keys `projects` by the cwd string verbatim (never
//   slash-terminated), so the only normalization is trimming trailing
//   slashes.
// - The registry: `claude agents --json`, every claude running on the host
//   (not just the ones term.hut spawned), each row stamped `live` from its
//   pid, because the CLI leaves the rows of crashed sessions behind.

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use crate::agents::Host;
use crate::CoreError;

/// How long `claude agents --json` gets before it counts as wedged.
const REGISTRY_TIMEOUT: Duration = Duration::from_secs(15);

// --- workspace trust -----------------------------------------------------------------

/// The `projects` key for `path`: verbatim minus trailing slashes, "/"
/// left intact.
fn trust_key(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        "/"
    } else {
        trimmed
    }
}

/// Whether ~/.claude.json's text marks `path` trusted; unparseable content
/// reads as not trusted (status is a read; only a grant refuses).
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

/// ~/.claude.json's text with `path` trusted, every other key kept. An
/// empty file is `{}`; content that doesn't parse is refused, since a file
/// we can't read back faithfully must never be rewritten.
fn grant_in_text(text: &str, path: &str) -> Result<String, CoreError> {
    let refuse = |why: String| CoreError::Refused(format!("refusing to modify ~/.claude.json: {why}"));
    let mut root: Value = if text.trim().is_empty() {
        Value::Object(Map::new())
    } else {
        serde_json::from_str(text).map_err(|e| refuse(format!("existing content is not valid JSON ({e})")))?
    };
    let obj = root.as_object_mut().ok_or_else(|| refuse("top level is not a JSON object".into()))?;
    let projects = obj
        .entry("projects")
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| refuse("\"projects\" is not an object".into()))?;
    let entry = projects
        .entry(trust_key(path).to_string())
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| refuse("the project entry is not an object".into()))?;
    entry.insert("hasTrustDialogAccepted".into(), Value::Bool(true));
    // The CLI writes the file with a 2-space indent; a grant must not
    // reflow the user's whole config onto one line.
    serde_json::to_string_pretty(&root).map_err(|e| CoreError::Io(e.to_string()))
}

/// `{ trusted, exists }` for `path`, from `home`'s ~/.claude.json.
pub fn trust_status(home: &Path, path: &str) -> Result<Value, CoreError> {
    Ok(match std::fs::read_to_string(home.join(".claude.json")) {
        Ok(t) => json!({ "trusted": trust_in_text(&t, path), "exists": true }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({ "trusted": false, "exists": false }),
        Err(e) => return Err(CoreError::Io(e.to_string())),
    })
}

/// Mark `path` trusted in `home`'s ~/.claude.json. Atomic: a temp file
/// beside it, the original's permissions (0600 for a new file, as the CLI
/// makes it), then a rename over.
///
/// Grants in this process run one at a time: hut-server serves each
/// request on its own thread, and two read-modify-writes interleaved would
/// lose one grant while both report success. Each write still takes a temp
/// name of its own (as `pty::write_conf` does), so nothing can rename
/// another write's file into place.
pub fn trust_grant(home: &Path, path: &str) -> Result<(), CoreError> {
    use std::os::unix::fs::PermissionsExt;
    static GRANTS: Mutex<()> = Mutex::new(());
    static SEQ: AtomicU64 = AtomicU64::new(0);
    // Poisoning carries no state here: the file is re-read under the lock.
    let _one_at_a_time = GRANTS.lock().unwrap_or_else(|e| e.into_inner());
    let file = home.join(".claude.json");
    let (text, perms) = match std::fs::read_to_string(&file) {
        Ok(t) => (t, std::fs::metadata(&file)?.permissions()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (String::new(), std::fs::Permissions::from_mode(0o600)),
        Err(e) => return Err(CoreError::Io(format!("reading {}: {e}", file.display()))),
    };
    let updated = grant_in_text(&text, path)?;
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = home.join(format!(".claude.json.hut-tmp-{}-{seq}", std::process::id()));
    std::fs::write(&tmp, &updated).map_err(|e| CoreError::Io(format!("writing {}: {e}", tmp.display())))?;
    let failed = |what: &str, e: std::io::Error| {
        let _ = std::fs::remove_file(&tmp);
        CoreError::Io(format!("{what}: {e}"))
    };
    std::fs::set_permissions(&tmp, perms)
        .map_err(|e| failed(&format!("setting permissions on {}", tmp.display()), e))?;
    std::fs::rename(&tmp, &file).map_err(|e| failed(&format!("replacing {}", file.display()), e))
}

// --- the registry --------------------------------------------------------------------

/// Run `claude agents --json` on `host` with the registry's deadline:
/// (stdout, stderr, exit code). The pipes drain on threads, so a full one
/// can't wedge the wait.
fn run_registry(host: &Host) -> Result<(String, String, i32), CoreError> {
    let script = r#"c=$(command -v claude || true)
if [ -z "$c" ]; then echo "claude CLI not found on PATH" >&2; exit 127; fi
exec "$c" agents --json"#;
    let mut child = Command::new("/bin/sh")
        .args(["-c", script])
        .env("HOME", &host.home)
        .env("PATH", &host.path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let drain = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut s = String::new();
            if let Some(mut p) = pipe {
                let _ = p.read_to_string(&mut s);
            }
            s
        })
    };
    let out = drain(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let err = drain(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let deadline = Instant::now() + REGISTRY_TIMEOUT;
    let code = loop {
        match child.try_wait()? {
            Some(status) => break status.code().unwrap_or(-1),
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CoreError::Process("claude agents --json timed out after 15s".into()));
            }
            None => std::thread::sleep(Duration::from_millis(50)),
        }
    };
    Ok((out.join().unwrap_or_default(), err.join().unwrap_or_default(), code))
}

/// The CLI's agent registry, passed through as parsed, each row stamped
/// `live`. A row with no usable pid stays live: an old CLI that reports no
/// pid says nothing, and nothing must not read as dead.
pub fn agents_registry(host: &Host) -> Result<Value, CoreError> {
    let (out, err, code) = run_registry(host)?;
    let stderr = err.trim();
    if code != 0 {
        return Err(CoreError::Process(if stderr.is_empty() {
            format!("claude agents --json failed (exit {code})")
        } else {
            stderr.to_string()
        }));
    }
    let mut parsed: Value = serde_json::from_str(&out).map_err(|e| {
        CoreError::Process(if stderr.is_empty() {
            format!("claude agents --json produced unparseable output: {e}")
        } else {
            format!("claude agents --json produced unparseable output: {e} (stderr: {stderr})")
        })
    })?;
    if let Some(rows) = parsed.as_array_mut() {
        for row in rows.iter_mut() {
            let live = match row.get("pid").and_then(Value::as_i64) {
                Some(p) if p > 0 => pid_alive(p),
                _ => true,
            };
            if let Some(o) = row.as_object_mut() {
                o.insert("live".into(), Value::Bool(live));
            }
        }
    }
    Ok(parsed)
}

/// `kill(pid, 0)`: success is ours and alive, EPERM is alive but another
/// user's, anything else is gone.
fn pid_alive(pid: i64) -> bool {
    if pid <= 0 || pid > i64::from(i32::MAX) {
        return false;
    }
    // Signal 0 sends nothing; the pid is range-checked above.
    if unsafe { libc::kill(pid as libc::pid_t, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}
