//! Persistent shells: the host-side half of the restart-survival ladder.
//!
//! Two independent rungs live here, deliberately, because they fail
//! independently:
//!
//! * **Tier 1 — snapshots.** A scrollback tail per pane under
//!   `$HOME/.term-hut/shells/`, written while the app is alive and replayed
//!   into a fresh shell on the way back in. No dependencies at all, which is
//!   the whole point: it is the rung that catches the fall when every other
//!   one is unavailable.
//!
//! * **Tier 3a — zmx.** An optional, user-installed multiplexer that owns the
//!   shell in its own daemon, so the process, its jobs, and its real
//!   scrollback outlive us. term.hut does not bundle it (it was bundled once
//!   and removed as bloat — see docs/anchored-workspaces.md); it is probed on
//!   PATH and silently absent, which is why Tier 1 has to stand alone.
//!
//! The rule that keeps this safe: we only ever touch sessions in the `hut_`
//! namespace. A user's own `zmx attach dev` shares the same socket directory,
//! and reaping or resizing one would be us destroying state we never created.

use std::path::PathBuf;
use std::process::Command;

/// Session names reach a shell in an argv. Keep them to a shape that cannot
/// mean anything but a name — the same discipline agents::check_id applies to
/// `ag_` ids, re-applied here because the frontend's guard is a convenience
/// and this is the boundary.
pub fn check_session(name: &str) -> Result<(), String> {
    let ok = name.starts_with("hut_")
        && name.len() > 4
        && name.len() <= 64
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if ok {
        Ok(())
    } else {
        Err(format!("bad session name: {name}"))
    }
}

/// Pane keys reach the filesystem as a snapshot filename. Narrower than
/// check_session: this is a name we minted ourselves.
fn check_pane_key(key: &str) -> Result<(), String> {
    let ok = key.starts_with("sh_")
        && key.len() > 3
        && key.len() <= 64
        && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if ok {
        Ok(())
    } else {
        Err(format!("bad pane key: {key}"))
    }
}

// --- Finding zmx -----------------------------------------------------------

/// Where to look beyond `PATH`.
///
/// A GUI app launched from Finder or the Dock does NOT inherit the shell's
/// environment: `PATH` is the bare launchd default (`/usr/bin:/bin:/usr/sbin:
/// /sbin`), with no Homebrew, no nix, no mise. A plain PATH lookup would
/// therefore report "zmx not installed" to every user who has it installed,
/// permanently pinning the app to Tier 1 and — worse — orphaning the sessions
/// a previous terminal-launched run created. So the search falls back to the
/// prefixes the documented install methods actually use.
fn extra_bin_dirs() -> Vec<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"), // Homebrew, Apple silicon
        PathBuf::from("/usr/local/bin"),    // Homebrew, Intel + manual installs
        PathBuf::from("/run/current-system/sw/bin"), // NixOS
    ];
    if let Some(h) = home {
        dirs.push(h.join(".nix-profile/bin"));
        dirs.push(h.join(".local/share/mise/shims"));
        dirs.push(h.join(".local/bin"));
    }
    dirs
}

/// Absolute path to the `zmx` binary, or None when it isn't installed.
pub fn zmx_path() -> Option<PathBuf> {
    let from_path = std::env::var_os("PATH")
        .into_iter()
        .flat_map(|p| std::env::split_paths(&p).collect::<Vec<_>>());
    for dir in from_path.chain(extra_bin_dirs()) {
        let cand = dir.join("zmx");
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

/// A zmx invocation with the environment pinned.
///
/// `ZMX_SESSION_PREFIX` is the one that matters: zmx prepends it to every
/// session name, so a user who sets it in their shell profile would have our
/// `hut_sh_x` silently become `workhut_sh_x`. Attach would still work, but
/// `ls` would report a name reconciliation cannot map back to a pane — so
/// every launch would strand its predecessor's sessions and orphan-sweep
/// nothing. Clearing it makes our namespace mean exactly what we think.
fn zmx_cmd() -> Result<Command, String> {
    let bin = zmx_path().ok_or("zmx is not installed")?;
    let mut cmd = Command::new(bin);
    cmd.env_remove("ZMX_SESSION_PREFIX");
    Ok(cmd)
}

fn run_zmx(args: &[&str]) -> Result<String, String> {
    let out = zmx_cmd()?.args(args).output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() { format!("zmx {} failed", args.join(" ")) } else { err });
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

// --- Probe -----------------------------------------------------------------

#[derive(serde::Serialize, Default)]
pub struct ZmxInfo {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub socket_dir: Option<String>,
    /// What to tell the user to run. Homebrew primary, matching the app's
    /// existing install hints (fonts, language servers) — never a curl|sh.
    pub install_hint: String,
}

/// Parse `zmx version`'s stdout: `key`, one or more TABs, `value`, per line —
/// with `zmx` and `log_dir` using two tabs where the others use one, which is
/// why this splits on the FIRST tab and trims rather than splitting on all of
/// them. Rendering the real output with the tabs written out:
///
/// ```text
/// zmx        <TAB><TAB>0.7.0
/// ghostty_vt <TAB>ghostty-1.3.2-dev-...
/// socket_dir <TAB>/var/folders/.../T/zmx-501
/// log_dir    <TAB><TAB>/Users/h/.local/state/zmx/logs
/// ```
pub fn parse_version(stdout: &str) -> (Option<String>, Option<String>) {
    let mut version = None;
    let mut socket_dir = None;
    for line in stdout.lines() {
        let mut it = line.splitn(2, '\t');
        let key = it.next().unwrap_or("").trim();
        let val = it.next().unwrap_or("").trim();
        if val.is_empty() {
            continue;
        }
        match key {
            "zmx" => version = Some(val.to_string()),
            "socket_dir" => socket_dir = Some(val.to_string()),
            _ => {}
        }
    }
    (version, socket_dir)
}

pub const INSTALL_HINT: &str = "brew install neurosnap/tap/zmx";

/// Is zmx installed, and which one. Never errors: "not installed" is an
/// ordinary answer that puts the ladder on Tier 1, not a failure.
#[tauri::command(async)]
pub fn zmx_probe() -> ZmxInfo {
    let Some(bin) = zmx_path() else {
        return ZmxInfo { install_hint: INSTALL_HINT.into(), ..Default::default() };
    };
    let (version, socket_dir) = run_zmx(&["version"])
        .map(|s| parse_version(&s))
        .unwrap_or((None, None));
    ZmxInfo {
        // A binary that will not report a version is a binary we should not
        // hand a live shell to: treat it as absent rather than guess.
        available: version.is_some(),
        path: Some(bin.to_string_lossy().into_owned()),
        version,
        socket_dir,
        install_hint: INSTALL_HINT.into(),
    }
}

/// Session list, raw. Parsed in JS (shellReconcile.js), where the parser is
/// unit-tested against captured output — this side just runs the command.
/// `short` picks `ls --short` (bare names) over `ls` (full `k=v` rows).
#[tauri::command(async)]
pub fn zmx_list(short: bool) -> Result<String, String> {
    if short {
        run_zmx(&["ls", "--short"])
    } else {
        run_zmx(&["ls"])
    }
}

/// Kill sessions by name — the orphan sweep, and the drawer's bulk action.
///
/// Takes an explicit list rather than a "kill everything" flag, the same
/// discipline agents_stop_all follows: a bulk action can then only ever reach
/// what the caller actually enumerated. Every name is re-checked against our
/// namespace here, so even a caller that lost its mind cannot make this
/// collect a session the user created.
#[tauri::command(async)]
pub fn zmx_kill(sessions: Vec<String>) -> Result<(), String> {
    let names: Vec<String> = sessions
        .into_iter()
        .filter(|n| check_session(n).is_ok())
        .collect();
    if names.is_empty() {
        return Ok(());
    }
    let mut args: Vec<&str> = vec!["kill"];
    args.extend(names.iter().map(|s| s.as_str()));
    args.push("--force");
    // A name that has already gone away makes zmx exit nonzero; that is the
    // outcome we wanted anyway, so a failed sweep is not an error.
    let _ = run_zmx(&args);
    Ok(())
}

// --- Tier 1: scrollback snapshots ------------------------------------------

/// `$HOME/.term-hut/shells`, beside the agents directory the same reasoning
/// put there: state that belongs to the host and outlives any one client.
/// (Explicitly NOT uistate — that is the webview's localStorage, which a
/// served browser page keeps its own copy of and which never sees the disk.)
fn shells_dir() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").ok_or("no HOME")?;
    Ok(PathBuf::from(home).join(".term-hut/shells"))
}

fn snapshot_path(pane_key: &str) -> Result<PathBuf, String> {
    check_pane_key(pane_key)?;
    Ok(shells_dir()?.join(format!("{pane_key}.json")))
}

/// Write a pane's scrollback snapshot. `json` is opaque here — the shape is
/// owned and validated by shellRestore.js — so this stays a dumb key/value
/// store and the format can change without touching Rust.
///
/// Written to a temp file and renamed, because the moment this most needs to
/// be correct is a save racing an app quit: a half-written file is exactly
/// what you would find, and parseSnapshot would then throw away history that
/// was fine a moment earlier.
#[tauri::command(async)]
pub fn shell_snapshot_save(pane_key: String, json: String) -> Result<(), String> {
    let path = snapshot_path(&pane_key)?;
    let dir = path.parent().ok_or("no parent")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{pane_key}.json.tmp"));
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// Read a pane's snapshot, or None when there isn't one (or it is
/// unreadable). Never an error: a missing snapshot means "empty shell", which
/// is exactly what the app did before Tier 1 existed.
#[tauri::command(async)]
pub fn shell_snapshot_load(pane_key: String) -> Option<String> {
    let path = snapshot_path(&pane_key).ok()?;
    std::fs::read_to_string(path).ok()
}

/// Delete the snapshots of panes that no longer exist.
///
/// `keep` is the full set of live pane keys, so this is a sweep rather than a
/// delete-by-id: a pane closed while the app was not running leaves a file
/// nothing will ever ask for again, and without a sweep the directory grows
/// without bound. Only files matching our own naming are ever removed.
#[tauri::command(async)]
pub fn shell_snapshot_prune(keep: Vec<String>) -> Result<u32, String> {
    let dir = shells_dir()?;
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(0); // nothing written yet
    };
    let keep: std::collections::HashSet<String> = keep.into_iter().collect();
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let Some(key) = name.strip_suffix(".json") else { continue };
        if check_pane_key(key).is_err() || keep.contains(key) {
            continue;
        }
        if std::fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The argv guard. `check_session` is the last thing standing between a
    /// persisted string and a command line.
    #[test]
    fn check_session_holds_the_namespace_and_the_argv() {
        assert!(check_session("hut_sh_abc123").is_ok());
        assert!(check_session("hut_LEGACY_7").is_ok());
        assert!(check_session("dev").is_err()); // the user's own session
        assert!(check_session("hut_").is_err());
        assert!(check_session("hut_a b").is_err());
        assert!(check_session("hut_a;id").is_err());
        assert!(check_session("hut_a$(id)").is_err());
        assert!(check_session("hut_a/../b").is_err());
        assert!(check_session("hut_a\nb").is_err());
        assert!(check_session("--force").is_err());
        assert!(check_session(&format!("hut_{}", "a".repeat(200))).is_err());
    }

    /// Pane keys become filenames; traversal must be impossible by shape.
    #[test]
    fn check_pane_key_cannot_escape_the_shells_dir() {
        assert!(check_pane_key("sh_abc123").is_ok());
        assert!(check_pane_key("../agents/ag_x").is_err());
        assert!(check_pane_key("sh_../x").is_err());
        assert!(check_pane_key("ag_abc123").is_err()); // an agent, not a shell
        assert!(check_pane_key("sh_").is_err());
        assert!(snapshot_path("../../etc/passwd").is_err());
    }

    /// The frontend mints `hut_<paneKey>` (shellKeys.js sessionName); this
    /// pins that the two shapes agree, since only Rust guards the argv.
    #[test]
    fn the_frontends_session_shape_passes_the_argv_guard() {
        assert!(check_session("hut_sh_abc123").is_ok());
        assert!(check_pane_key("sh_abc123").is_ok());
    }

    /// Captured verbatim from zmx 0.7.0. Note `log_dir` uses two tabs and
    /// `zmx` itself uses two — the parser must split on the FIRST tab only.
    #[test]
    fn parse_version_reads_real_zmx_output() {
        let out = "zmx\t\t0.7.0\n\
                   ghostty_vt\tghostty-1.3.2-dev-5UdBC5\n\
                   socket_dir\t/var/folders/kl/T/zmx-501\n\
                   log_dir\t\t/Users/h/.local/state/zmx/logs\n";
        let (v, sock) = parse_version(out);
        assert_eq!(v.as_deref(), Some("0.7.0"));
        assert_eq!(sock.as_deref(), Some("/var/folders/kl/T/zmx-501"));
    }

    #[test]
    fn parse_version_tolerates_junk() {
        assert_eq!(parse_version(""), (None, None));
        assert_eq!(parse_version("not a version"), (None, None));
        assert_eq!(parse_version("zmx\t"), (None, None));
    }
}
