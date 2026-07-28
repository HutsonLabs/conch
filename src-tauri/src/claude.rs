// The `claude` CLI itself: locating the binary and reporting its version.
//
// Session lifecycle lives in agents.rs — sessions are detached processes behind
// a FIFO now, not children of this app. See docs/detached-agents.md.

use std::process::Command;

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

/// Version of the installed Claude Code CLI, e.g. "2.1.215". Shown in the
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
    // Output looks like "2.1.215 (Claude Code)"; keep just the number.
    let text = String::from_utf8_lossy(&out.stdout);
    let ver = text.split_whitespace().next().unwrap_or("").to_string();
    if ver.is_empty() {
        return Err("could not parse claude version".into());
    }
    Ok(ver)
}
