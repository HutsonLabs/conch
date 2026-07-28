// Plan-limit usage for the chat header rings (5-hour window + weekly).
//
// There is no supported CLI surface for these numbers: `claude` has no `usage`
// subcommand, and ~/.claude/stats-cache.json only counts messages/tokens with
// no limit to divide by. The authoritative source is the same endpoint the CLI
// itself calls, authenticated with the OAuth token Claude Code stores in the
// login keychain. That endpoint is undocumented and may change or disappear —
// every failure path here is soft, and the UI simply hides the rings when this
// returns an error. The per-conversation "session" ring is computed in the
// renderer from stream-json token counts and does not depend on any of this.
use std::io::Write;
use std::process::{Command, Stdio};

const USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
const KEYCHAIN_SERVICE: &str = "Claude Code-credentials";

/// Pull Claude Code's OAuth access token out of the login keychain.
fn oauth_token() -> Result<String, String> {
    let out = Command::new("security")
        .args(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"])
        .output()
        .map_err(|e| format!("keychain read failed: {e}"))?;
    if !out.status.success() {
        return Err("no Claude Code credentials in keychain".into());
    }
    let creds: serde_json::Value = serde_json::from_slice(&out.stdout)
        .map_err(|e| format!("credentials not JSON: {e}"))?;
    creds
        .get("claudeAiOauth")
        .and_then(|o| o.get("accessToken"))
        .and_then(|t| t.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "no OAuth access token (API-key auth?)".into())
}

/// One window's slice of the response, normalized for the renderer.
fn window(v: &serde_json::Value, key: &str) -> serde_json::Value {
    let w = v.get(key);
    serde_json::json!({
        "percent": w.and_then(|w| w.get("utilization")).and_then(|u| u.as_f64()),
        "resetsAt": w.and_then(|w| w.get("resets_at")).and_then(|r| r.as_str()),
    })
}

/// Fetch current plan utilization. Returns `{ fiveHour, week }`, each
/// `{ percent, resetsAt }`; percent is 0-100 and may be null.
#[tauri::command(async)]
pub fn usage_fetch() -> Result<serde_json::Value, String> {
    let token = oauth_token()?;

    // Feed curl a config file on stdin rather than argv so the bearer token
    // never shows up in the process list.
    let mut child = Command::new("curl")
        .arg("--config")
        .arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("curl not available: {e}"))?;
    {
        let stdin = child.stdin.as_mut().ok_or("no curl stdin")?;
        let config = format!(
            "url = \"{USAGE_URL}\"\n\
             header = \"Authorization: Bearer {token}\"\n\
             header = \"anthropic-beta: oauth-2025-04-20\"\n\
             header = \"Content-Type: application/json\"\n\
             silent\n\
             fail\n\
             max-time = 10\n"
        );
        stdin
            .write_all(config.as_bytes())
            .map_err(|e| format!("curl write failed: {e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("curl failed: {e}"))?;
    if !out.status.success() {
        return Err("usage request failed".into());
    }

    let body: serde_json::Value =
        serde_json::from_slice(&out.stdout).map_err(|e| format!("bad usage response: {e}"))?;
    Ok(serde_json::json!({
        "fiveHour": window(&body, "five_hour"),
        "week": window(&body, "seven_day"),
    }))
}
