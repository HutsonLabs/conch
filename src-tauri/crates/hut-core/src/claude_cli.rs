// claude_cli: the Claude Code CLI's own state on this host, ported from
// src-tauri/src/claude.rs for conch-server (the app's copy still serves its
// local and SSH hosts; until it moves here a fix to one belongs in both).
//
// That state is workspace trust. Headless sessions in a dir the user never
// trusted interactively skip hooks, statusLine and repo-scoped allow rules;
// the CLI's documented bypass is `projects[<cwd>].hasTrustDialogAccepted:
// true` in ~/.claude.json, which `trust_status` reads and `trust_grant` sets.
// The CLI keys `projects` by the cwd string verbatim (never slash-terminated),
// so the only normalization is trimming trailing slashes.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde_json::{json, Map, Value};

use crate::CoreError;

// --- where the CLI is ----------------------------------------------------------------

/// Where `claude` lives on this host. A GUI app, a systemd unit and an
/// ssh-started daemon don't inherit the shell's PATH, so ask the login-PATH
/// resolver (`toolpath`: the user's own login shell, so bash, fish and a
/// PATH set in .zshrc all count), then fall back to the installers' usual
/// locations. The app's `find_claude` and conch-server's both.
pub fn find_claude() -> Option<std::path::PathBuf> {
    let resolved = if crate::toolpath::probe("claude") { crate::toolpath::resolve("claude") } else { None };
    let home = std::env::var("HOME").ok();
    pick_claude(resolved, home.as_deref(), |p| p.is_file())
}

/// The resolver's answer, else the first fallback that exists.
pub fn pick_claude(
    resolved: Option<std::path::PathBuf>,
    home: Option<&str>,
    exists: impl Fn(&Path) -> bool,
) -> Option<std::path::PathBuf> {
    if resolved.is_some() {
        return resolved;
    }
    let mut cands: Vec<std::path::PathBuf> = Vec::new();
    if let Some(home) = home {
        cands.push(format!("{home}/.local/bin/claude").into());
        cands.push(format!("{home}/.claude/local/claude").into());
    }
    cands.push("/usr/local/bin/claude".into());
    cands.push("/opt/homebrew/bin/claude".into());
    cands.into_iter().find(|p| exists(p))
}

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
/// Grants in this process run one at a time: conch-server serves each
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
