// The `claude` CLI itself: locating the binary and reporting its version.
//
// Session lifecycle lives in agents.rs — sessions are detached processes behind
// a FIFO now, not children of this app. See docs/detached-agents.md.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{json, Map, Value};

use crate::ssh::SshConn;

/// Where `claude` lives on this host. GUI apps don't inherit the shell's
/// PATH, so ask the one login-PATH resolver LSPs and kit already use
/// (`hut_core::toolpath`: the user's own login shell, `-ilc`, so bash, fish
/// and a PATH set in .zshrc all count), then fall back to the installers'
/// usual locations.
pub(crate) fn find_claude() -> Option<PathBuf> {
    let resolved = if hut_core::toolpath::probe("claude") { hut_core::toolpath::resolve("claude") } else { None };
    let home = std::env::var("HOME").ok();
    pick_claude(resolved, home.as_deref(), |p| p.is_file())
}

/// The resolver's answer, else the first fallback that exists.
fn pick_claude(resolved: Option<PathBuf>, home: Option<&str>, exists: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    if resolved.is_some() {
        return resolved;
    }
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Some(home) = home {
        cands.push(format!("{home}/.local/bin/claude").into());
        cands.push(format!("{home}/.claude/local/claude").into());
    }
    cands.push("/usr/local/bin/claude".into());
    cands.push("/opt/homebrew/bin/claude".into());
    cands.into_iter().find(|p| exists(p))
}

/// Where `claude` is on this machine, for ⌥⌘T's agent tab (the shell it
/// types into may not have the login PATH the resolver reads), or None.
#[tauri::command(async)]
pub fn claude_path() -> Option<String> {
    find_claude().map(|p| p.to_string_lossy().into_owned())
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

// --- The skin: Claude Code in the app's theme (hut_core::claude_skin) ---------
//
// ui/src/claudeSkin.js calls these on boot, on every committed theme pick
// and when Settings ▸ Terminal ▸ Claude Code is switched. Each takes a
// `conn`; an SSH host's run on its hut-server (hut_proto::caps, `agents`).

fn home_dir() -> Result<PathBuf, String> {
    std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from).ok_or_else(|| "$HOME is not set".into())
}

fn skin_source(source: Value) -> Result<hut_core::claude_skin::Source, String> {
    serde_json::from_value(source).map_err(|e| format!("not a theme source: {e}"))
}

/// Write Claude Code's `conch` theme (themes/conch.json) from `source` and
/// the app's resolved `accent`, when Claude Code is installed here.
/// `{ installed, changed, theme }`.
#[tauri::command(async)]
pub fn claude_skin_apply(source: Value, accent: Option<String>, conn: Option<SshConn>) -> Result<Value, String> {
    crate::remote::local_only(conn.as_ref())?;
    let src = skin_source(source)?;
    hut_core::claude_skin::apply_on_host(&home_dir()?, find_claude().is_some(), &src, accent.as_deref())
        .map_err(|e| e.to_string())
}

/// Point Claude Code's `theme` setting at the skin (`on`, when installed) or
/// put back what it said before. `{ installed, enabled }`.
#[tauri::command(async)]
pub fn claude_skin_enable(on: bool, conn: Option<SshConn>) -> Result<Value, String> {
    crate::remote::local_only(conn.as_ref())?;
    let installed = on && find_claude().is_some();
    hut_core::claude_skin::enable_on_host(&home_dir()?, installed, on).map_err(|e| e.to_string())
}

/// The skin for `source`, without writing anything: Settings' preview row.
#[tauri::command(async)]
pub fn claude_skin_preview(source: Value, accent: Option<String>) -> Result<Value, String> {
    hut_core::claude_skin::skin(&skin_source(source)?, accent.as_deref()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_claude_prefers_the_login_path_resolver() {
        let got = pick_claude(Some("/x/bin/claude".into()), Some("/h"), |_| true);
        assert_eq!(got, Some(PathBuf::from("/x/bin/claude")));
    }

    #[test]
    fn find_claude_falls_back_to_install_locations_in_order() {
        let got = pick_claude(None, Some("/h"), |p| p == Path::new("/opt/homebrew/bin/claude"));
        assert_eq!(got, Some(PathBuf::from("/opt/homebrew/bin/claude")));
        let got = pick_claude(None, Some("/h"), |p| p.starts_with("/h") || p.starts_with("/usr"));
        assert_eq!(got, Some(PathBuf::from("/h/.local/bin/claude")));
        assert_eq!(pick_claude(None, None, |_| false), None);
    }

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
