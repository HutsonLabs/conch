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
//! * **Tier 3a — shell holders.** One `conch-server hold` per pane owns the
//!   shell outside the app, so the process, its jobs and its output outlive
//!   us (holders.rs here, remote::holders on an SSH host). The commands
//!   below are the pane seam's (panes.rs) Tauri face: list and stop, here
//!   and on a host; a spawn attaches through pty_spawn.
//!
//! A pane's name is its durable key (`hut_sh_…`, scoped by the install id
//! on a host, shellKeys.js), and its project the folder it was opened in.
//! The rule that keeps this safe: we only ever create or stop panes in the
//! `hut_` namespace.

use std::path::PathBuf;
use std::process::Command;

use hut_core::pty::{self as core_pty, PaneSession};

/// Pane names reach an argv, a socket and a script. Keep them to a shape
/// that cannot mean anything but a name (hut_core::pty::check_session),
/// re-checked here because the frontend's guard is a convenience and this is
/// the boundary.
pub fn check_session(name: &str) -> Result<(), String> {
    core_pty::check_session(name).map_err(|e| e.to_string())
}

/// Project session names come from a folder's basename (shellKeys.js
/// projectSession sanitises it); see hut_core::pty::check_project.
pub fn check_project(name: &str) -> Result<(), String> {
    core_pty::check_project(name).map_err(|e| e.to_string())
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

/// `$HOME`, whose `.term-hut` holds the install id and the snapshots.
fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| "no HOME".to_string())
}

/// The app dir: `~/.conch` (hut_core::app_dir; `~/.term-hut` until moved).
fn hut_dir() -> Result<PathBuf, String> {
    Ok(hut_core::app_dir::under(&home()?))
}

/// The deadline on the remote pane questions a workspace waits on (a
/// host's listing, a stop): a wedged host — a hung filesystem under
/// `$HOME` — answers none of them while the SSH link stays perfectly
/// healthy, and an unbounded exec held `hostReady`, and every terminal of
/// the workspace behind it, for the rest of the run (ssh::EXEC_DEADLINE has
/// the general case).
pub(crate) const REMOTE_PANE_DEADLINE: std::time::Duration = std::time::Duration::from_secs(15);

// --- Shell integration: OSC 133 / OSC 7 for plain shells -------------------

/// The `shellIntegration` setting, as the page last sent it (at launch,
/// before the first spawn, and on every change). On until told otherwise.
static SHELL_INTEGRATION: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// Turn shell integration (hut_core::shell_integration) on or off for the
/// plain login shells spawned from now on. A shell already running keeps
/// what it started with.
#[tauri::command]
pub fn shell_integration(enabled: bool) {
    SHELL_INTEGRATION.store(enabled, std::sync::atomic::Ordering::Relaxed);
}

/// Whether the `shellIntegration` setting is on: a remote pane's holder is
/// told to integrate its login shell (remote::holders::spawn_script) when
/// it is, the host's scripts being the host's own business.
pub fn integration_on() -> bool {
    SHELL_INTEGRATION.load(std::sync::atomic::Ordering::Relaxed)
}

/// How a local login shell starts (plain, or a holder's): integrated when
/// the setting is on
/// and the scripts could be written under `$HOME/.term-hut`, `-l` and
/// nothing more otherwise. Not under Flatpak, where the shell runs on the
/// host and the sandbox's `$HOME` and environment aren't its.
pub fn plain_launch(shell: &str) -> hut_core::shell_integration::Launch {
    use hut_core::shell_integration as si;
    let dir = if integration_on() && !crate::hostspawn::under_flatpak() {
        home().ok().map(|h| si::dir(&h)).filter(|d| si::install(d).is_ok())
    } else {
        None
    };
    si::launch(shell, dir.as_deref(), |k| std::env::var(k).ok())
}

// --- Panes: list, kill ----------------------------------------------------

/// Every pane on this machine, raw (panes::list_line's lines: the holders,
/// then any legacy pane). Parsed in JS, where the parser is unit-tested
/// (shellReconcile.js). None yet is an empty list.
#[tauri::command(async)]
pub fn pane_list() -> Result<String, String> {
    crate::panes::backend().list_raw()
}

/// Every term.hut shell on this machine, parsed, with what the Shell
/// sessions panel (shellSessionsUi.js) and `th sessions` show: project,
/// pid, cwd, foreground program, last activity, attached clients. Stopping
/// one is pane_kill with its `session`.
#[tauri::command(async)]
pub fn pane_sessions() -> Result<Vec<PaneSession>, String> {
    crate::panes::list_every()
}

/// `th sessions` / `th sessions kill`: the same list and kill, from a shell.
pub fn cli_sessions() -> Result<Vec<PaneSession>, String> {
    pane_sessions()
}

/// Stop panes by name — the orphan sweep, closing a pane, ⌘R, and the
/// Shell sessions panel's Stop.
///
/// Takes an explicit list rather than a "kill everything" flag: a bulk
/// action can then only ever reach what the caller actually enumerated.
/// Names outside our namespace are skipped.
#[tauri::command(async)]
pub fn pane_kill(sessions: Vec<String>) -> Result<(), String> {
    crate::panes::kill_every(&sessions)
}

/// A pane's screen as plain text, and `history` lines above it (none by
/// default): what the Shell sessions list reads an agent's state off (its ask,
/// its spinner; agentSessionsUi.js). From the pane's holder's snapshot
/// (holders::capture), a legacy pane's from its window. A read: nothing
/// attaches to, sizes, writes to or signals the pane.
#[tauri::command(async)]
pub fn pane_capture(session: String, history: Option<u32>) -> Result<String, String> {
    check_session(&session)?;
    let history = history.unwrap_or(0).min(hut_core::screen::MAX_HISTORY);
    #[cfg(desktop)]
    {
        if let Some(text) = crate::holders::capture(&session, history)? {
            return Ok(text);
        }
        if let Some(text) = crate::legacy_tmux::capture(&session, history) {
            return Ok(text);
        }
    }
    #[cfg(not(desktop))]
    let _ = history;
    Err(format!("{session} has no holder here"))
}

/// A UTF-8 locale for the shells we start, or `None` when the environment
/// already carries one and nothing needs doing.
///
/// A launchd daemon (which is what the app is — see the LaunchAgent) has no
/// `LANG` or `LC_*` at all, and neither `/etc/zprofile` nor `~/.zshrc` sets
/// one; Terminal.app and iTerm inject it themselves. Without it zsh refuses
/// `\u` escapes and every TUI falls back to ASCII. So the terminal does what the other terminals do:
/// hands the shell a UTF-8 locale. The system's own region when that locale
/// exists, else the universal fallbacks.
pub fn utf8_locale() -> Option<String> {
    for key in ["LC_ALL", "LC_CTYPE", "LANG"] {
        if let Ok(v) = std::env::var(key) {
            if !v.is_empty() {
                let lower = v.to_ascii_lowercase();
                if lower.contains("utf-8") || lower.contains("utf8") {
                    return None;
                }
                // Something else is set on purpose; not ours to override.
                if key == "LC_ALL" {
                    return None;
                }
            }
        }
    }
    static CHOSEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    Some(CHOSEN.get_or_init(pick_utf8_locale).clone())
}

// Off macOS the AppleLocale push is cfg'd out, leaving new-then-push.
#[cfg_attr(not(target_os = "macos"), allow(clippy::vec_init_then_push))]
fn pick_utf8_locale() -> String {
    let installed: Vec<String> = Command::new("locale")
        .arg("-a")
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).lines().map(|l| l.trim().to_string()).collect())
        .unwrap_or_default();
    let mut candidates: Vec<String> = Vec::new();
    #[cfg(target_os = "macos")]
    if let Ok(o) = Command::new("defaults").args(["read", "-g", "AppleLocale"]).output() {
        // "en_GB" or "en_GB@rg=uszzzz": the region tag is not a POSIX locale.
        let region = String::from_utf8_lossy(&o.stdout).trim().to_string();
        let region = region.split('@').next().unwrap_or("").to_string();
        if !region.is_empty() {
            candidates.push(format!("{region}.UTF-8"));
        }
    }
    candidates.push("en_US.UTF-8".into());
    candidates.push("C.UTF-8".into());
    candidates
        .iter()
        .find(|c| installed.iter().any(|i| i.eq_ignore_ascii_case(c)))
        .cloned()
        .unwrap_or_else(|| "en_US.UTF-8".into())
}

// --- Panes on an SSH host --------------------------------------------------

/// A host's panes, raw: the same lines as pane_list, so the same parser
/// (shellReconcile.js) reads them. Over the workspace's SSH connection
/// (remote::holders).
#[tauri::command(async)]
pub fn pane_list_remote(
    ssh_mgr: tauri::State<'_, crate::ssh::SshManager>,
    conn: crate::ssh::SshConn,
) -> Result<String, String> {
    crate::panes::backend().list_remote(&ssh_mgr, &conn)
}

/// The remote orphan sweep and the remote half of closing a pane. Names are
/// re-checked against our namespace where they become part of a script.
#[tauri::command(async)]
pub fn pane_kill_remote(
    ssh_mgr: tauri::State<'_, crate::ssh::SshManager>,
    conn: crate::ssh::SshConn,
    sessions: Vec<String>,
) -> Result<(), String> {
    crate::panes::backend().kill_remote(&ssh_mgr, &conn, &sessions)
}

/// A host's pane's screen as text, as pane_capture reads one here
/// (remote::holders::capture_remote): over the workspace's session when its
/// term cap carries the host, else over the host's SSH channel.
#[tauri::command(async)]
pub fn pane_capture_remote(
    ssh_mgr: tauri::State<'_, crate::ssh::SshManager>,
    conn: crate::ssh::SshConn,
    session: String,
    history: Option<u32>,
) -> Result<String, String> {
    crate::remote::holders::capture_remote(&ssh_mgr, &conn, &session, history.unwrap_or(0))
}

// --- Install identity ------------------------------------------------------

/// A short, stable id for this term.hut install, minted once and kept in
/// `$HOME/.term-hut/install-id`.
///
/// It exists only so remote pane names can say who minted them (rule 3 in
/// shellReconcile.js). Deliberately NOT in uistate: localStorage is per
/// webview and a served browser page keeps its own, so two clients of one
/// install would claim different identities and sweep each other's panes —
/// the exact failure this is meant to prevent, moved one level down.
///
/// Lowercase alphanumeric, matching INSTALL_ID_RE in shellKeys.js.
#[tauri::command(async)]
pub fn install_id() -> Result<String, String> {
    let dir = hut_dir()?;
    let path = dir.join("install-id");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let id = existing.trim().to_string();
        if is_install_id(&id) {
            return Ok(id);
        }
    }
    let id = mint_install_id();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Best-effort write: an id we could not persist still works for this run,
    // and failing the call would take remote persistence down with it.
    let _ = std::fs::write(&path, &id);
    Ok(id)
}

fn is_install_id(id: &str) -> bool {
    (4..=24).contains(&id.len()) && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

/// 12 base-36 characters from the system clock and the process id. Not a
/// cryptographic identity — it only has to differ between machines sharing a
/// remote host, and a collision costs a swept window, not a security hole.
fn mint_install_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mixed = (nanos as u64) ^ ((std::process::id() as u64) << 32);
    let mut n = mixed;
    let mut out = String::new();
    while out.len() < 12 {
        out.push(char::from_digit((n % 36) as u32, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            n = mixed.rotate_left(17) | 1;
        }
    }
    out
}

// --- Tier 1: scrollback snapshots ------------------------------------------

/// `$HOME/.term-hut/shells`, beside the agents directory the same reasoning
/// put there: state that belongs to the host and outlives any one client.
/// (Explicitly NOT uistate — that is the webview's localStorage, which a
/// served browser page keeps its own copy of and which never sees the disk.)
fn shells_dir() -> Result<PathBuf, String> {
    Ok(hut_dir()?.join("shells"))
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
///
/// Each save gets a temp name of its own (`snapshot_tmp_name`). With one fixed
/// `.tmp` name, two saves of the same pane at once (the 45 s timer and
/// `pagehide`) both opened it with O_TRUNC and both wrote: the shorter write
/// left the longer one's tail behind it, and the rename published garbage
/// JSON. Now the two never share a file, and whichever renames last wins
/// with a whole document.
#[tauri::command(async)]
pub fn shell_snapshot_save(pane_key: String, json: String) -> Result<(), String> {
    let path = snapshot_path(&pane_key)?;
    let dir = path.parent().ok_or("no parent")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(snapshot_tmp_name(&pane_key));
    if let Err(e) = std::fs::write(&tmp, json) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

/// `{pane_key}.json.{pid}.{n}.tmp`: unique across this process's concurrent
/// saves (the counter) and across processes sharing the directory (the pid —
/// `th web` and the app can both be up). Never ends in `.json`, so the prune
/// below can't take one for a snapshot.
fn snapshot_tmp_name(pane_key: &str) -> String {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("{pane_key}.json.{}.{n}.tmp", std::process::id())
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
        assert!(check_session("dev").is_err()); // the user's own window
        assert!(check_session("hut_").is_err());
        assert!(check_session("hut_a b").is_err());
        assert!(check_session("hut_a;id").is_err());
        assert!(check_session("hut_a$(id)").is_err());
        assert!(check_session("hut_a/../b").is_err());
        assert!(check_session("hut_a\nb").is_err());
        assert!(check_session("--force").is_err());
        assert!(check_session(&format!("hut_{}", "a".repeat(200))).is_err());
    }

    /// Project names are folder basenames after sanitising; the guard pins
    /// what shellKeys.js projectSession is allowed to produce.
    #[test]
    fn check_project_accepts_sanitised_folder_names_only() {
        assert!(check_project("term-hut").is_ok());
        assert!(check_project("my_app2").is_ok());
        assert!(check_project("a").is_ok());
        assert!(check_project("").is_err());
        assert!(check_project("term.hut").is_err()); // never '.'
        assert!(check_project("a:b").is_err()); // and ':'
        assert!(check_project("a b").is_err());
        assert!(check_project("a;id").is_err());
        assert!(check_project("-flag").is_err());
        assert!(check_project("hut_sh_abc123").is_err()); // reserved for windows
        assert!(check_project(&"a".repeat(49)).is_err());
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

    /// Whatever the machine has, the pick is a UTF-8 locale: that is the one
    /// property everything downstream (zsh's `\u`, TUIs) keys on.
    #[test]
    fn locale_pick_is_utf8() {
        let l = pick_utf8_locale();
        assert!(l.to_ascii_lowercase().contains("utf-8"), "{l}");
    }

    #[test]
    fn snapshot_saves_never_share_a_temp_file() {
        let a = snapshot_tmp_name("sh_abc");
        let b = snapshot_tmp_name("sh_abc");
        assert_ne!(a, b, "two saves of one pane must not write the same temp file");
        for t in [&a, &b] {
            assert!(t.starts_with("sh_abc.json."), "{t}");
            assert!(t.ends_with(".tmp"), "{t}");
            // The prune only ever looks at `*.json`.
            assert!(t.strip_suffix(".json").is_none(), "{t}");
        }
    }

    #[test]
    fn concurrent_snapshot_saves_publish_a_whole_document() {
        // Many writers of different lengths on one pane: with a shared temp
        // name the short ones left the long ones' tails behind. Whatever wins
        // must be exactly one of the documents written.
        let dir = std::env::temp_dir().join(format!("th-snap-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("sh_race.json");
        let docs: Vec<String> = (0..16).map(|i| format!("{{\"n\":\"{}\"}}", "x".repeat(i * 997))).collect();
        std::thread::scope(|s| {
            for d in &docs {
                let (dir, path) = (&dir, &path);
                s.spawn(move || {
                    let tmp = dir.join(snapshot_tmp_name("sh_race"));
                    std::fs::write(&tmp, d).unwrap();
                    std::fs::rename(&tmp, path).unwrap();
                });
            }
        });
        let got = std::fs::read_to_string(&path).unwrap();
        assert!(docs.contains(&got), "a torn snapshot: {} bytes", got.len());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Pins the shape shellKeys.js's INSTALL_ID_RE expects. A mismatch would
    /// mean every remote name silently falls back to the unscoped shape,
    /// which is the shared-host hazard the id exists to remove.
    #[test]
    fn minted_install_ids_match_the_frontends_shape() {
        for _ in 0..64 {
            let id = mint_install_id();
            assert!(is_install_id(&id), "bad id: {id}");
            assert_eq!(id.len(), 12);
            assert!(id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()));
        }
        assert!(!is_install_id("abc")); // too short
        assert!(!is_install_id("ABCDEF")); // uppercase
        assert!(!is_install_id(&"a".repeat(25))); // too long
        assert!(!is_install_id("ab-cdef")); // separator
    }
}
