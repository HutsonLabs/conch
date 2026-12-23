// Retiring the Claude Code hook Conch used to install.
//
// Earlier releases added a `PermissionRequest` hook to ~/.claude/settings.json
// and a link at `<app dir>/bin/hut-hook` that pointed at the app (or
// conch-server) binary. That feature is gone, but those files outlive it: a
// left-over entry would run the binary on every permission prompt with an
// argument it no longer knows. `retire` takes our entry out of settings.json
// and removes the link. Everything else in the file, and anything the user
// put there, is kept. It does nothing once there is nothing of ours to remove.

use std::path::Path;

use serde_json::Value;

use crate::{app_dir, json_edit, CoreError};

/// The command our entries were written with, in either name the app dir has
/// had. Matching the path rather than the whole command keeps the entries of
/// every release that wrote one.
const MARKERS: [&str; 2] = [".term-hut/bin/hut-hook", ".conch/bin/hut-hook"];

fn is_ours(entry: &Value) -> bool {
    entry.get("hooks").and_then(Value::as_array).is_some_and(|hs| {
        hs.iter().any(|h| {
            h.get("command").and_then(Value::as_str).is_some_and(|c| MARKERS.iter().any(|m| c.contains(m)))
        })
    })
}

/// settings.json's text with our `PermissionRequest` entries taken out; None
/// when there are none. Text that doesn't parse is refused, never rewritten.
pub fn settings_without_legacy_hook(text: &str) -> Result<Option<String>, CoreError> {
    if text.trim().is_empty() {
        return Ok(None);
    }
    let refuse = |why: String| CoreError::Refused(format!("refusing to modify ~/.claude/settings.json: {why}"));
    let mut root: Value =
        serde_json::from_str(text).map_err(|e| refuse(format!("existing content is not valid JSON ({e})")))?;
    let Some(obj) = root.as_object_mut() else { return Err(refuse("top level is not a JSON object".into())) };
    let Some(hooks) = obj.get_mut("hooks").and_then(Value::as_object_mut) else { return Ok(None) };
    let Some(entries) = hooks.get_mut("PermissionRequest").and_then(Value::as_array_mut) else { return Ok(None) };
    let before = entries.len();
    entries.retain(|e| !is_ours(e));
    if entries.len() == before {
        return Ok(None);
    }
    if entries.is_empty() {
        hooks.remove("PermissionRequest");
    }
    if hooks.is_empty() {
        obj.remove("hooks");
    }
    serde_json::to_string_pretty(&root).map(|t| Some(t + "\n")).map_err(|e| CoreError::Io(e.to_string()))
}

/// Take our hook out of `home`'s settings and remove its link. Safe to run at
/// every start.
pub fn retire(home: &Path) -> Result<(), CoreError> {
    json_edit::edit_json_file(&home.join(".claude/settings.json"), false, settings_without_legacy_hook)?;
    let link = app_dir::under(home).join("bin/hut-hook");
    if std::fs::symlink_metadata(&link).is_ok_and(|m| m.file_type().is_symlink()) {
        let _ = std::fs::remove_file(&link);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const OURS: &str = r#""hooks": {"PermissionRequest": [{"matcher": "*", "hooks": [{"type": "command", "command": "\"$HOME/.term-hut/bin/hut-hook\" hook 2>/dev/null || true"}]}]}"#;

    #[test]
    fn our_entry_goes_and_the_rest_stays() {
        let text = format!(r#"{{"theme": "dark", {OURS}}}"#);
        let out: Value = serde_json::from_str(&settings_without_legacy_hook(&text).unwrap().unwrap()).unwrap();
        assert_eq!(out, serde_json::json!({ "theme": "dark" }));
    }

    #[test]
    fn a_users_own_permission_hook_stays() {
        let text = format!(
            r#"{{"hooks": {{"PermissionRequest": [{{"matcher": "*", "hooks": [{{"type": "command", "command": "~/bin/mine"}}]}}]}}}}"#
        );
        assert_eq!(settings_without_legacy_hook(&text).unwrap(), None);
    }

    #[test]
    fn ours_next_to_the_users_keeps_the_users() {
        let text = r#"{"hooks": {"PermissionRequest": [
            {"matcher": "*", "hooks": [{"type": "command", "command": "\"$HOME/.conch/bin/hut-hook\" hook"}]},
            {"matcher": "Bash", "hooks": [{"type": "command", "command": "~/bin/mine"}]}]}}"#;
        let out: Value = serde_json::from_str(&settings_without_legacy_hook(text).unwrap().unwrap()).unwrap();
        assert_eq!(out["hooks"]["PermissionRequest"].as_array().unwrap().len(), 1);
        assert_eq!(out["hooks"]["PermissionRequest"][0]["matcher"], "Bash");
    }

    #[test]
    fn nothing_to_do_changes_nothing() {
        assert_eq!(settings_without_legacy_hook("").unwrap(), None);
        assert_eq!(settings_without_legacy_hook("{}").unwrap(), None);
        assert_eq!(settings_without_legacy_hook(r#"{"hooks": {"Stop": []}}"#).unwrap(), None);
    }

    #[test]
    fn unreadable_settings_are_refused() {
        assert!(settings_without_legacy_hook("{ nope").is_err());
        assert!(settings_without_legacy_hook("[]").is_err());
    }
}
