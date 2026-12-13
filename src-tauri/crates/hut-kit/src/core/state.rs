//! kit's state files: activity markers, session files, per-user config and state.
//!
//! Python: kit/bin/kit `activity_file`, `set_activity`, `clear_activity`, `activity`,
//! `is_working`, `STALE_WORKING`, `session_file`, `user_config`, `user_state`.
//!
//! Activity: one JSON file per worktree in `<common git dir>/devkit/activity/`, named for the
//! sha1 of the worktree's path (first 16 hex digits), `{"path", "state", "session", "t"}`, so
//! parallel sessions never write the same file. Sessions: `<common git dir>/devkit/sessions/
//! <sha1(session)[:16]>.json`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use sha1::{Digest, Sha1};

use super::pyjson::{dumps, Py};
use super::repo::{common_state, py_str, root_of};

/// A "working" marker older than this is stale (a session killed before SessionEnd left it).
pub const STALE_WORKING: f64 = 12.0 * 3600.0;

/// Seconds since the epoch, as `time.time()`.
pub fn now() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64())
}

/// Now in local time through C's strftime (`time.strftime(fmt)`), e.g. `%F %T` or
/// `%Y-%m-%dT%H:%M:%S%z`.
pub fn local_time(fmt: &str) -> String {
    let Ok(f) = std::ffi::CString::new(fmt) else { return String::new() };
    let mut buf = [0u8; 128];
    // SAFETY: localtime_r and strftime write into values we own; buf's length is passed.
    let n = unsafe {
        let t = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&t, &mut tm);
        libc::strftime(buf.as_mut_ptr().cast(), buf.len(), f.as_ptr(), &tm)
    };
    String::from_utf8_lossy(&buf[..n]).into_owned()
}

/// The first 16 hex digits of sha1(text).
pub fn short_hash(text: &str) -> String {
    let d = Sha1::digest(text.as_bytes());
    d.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// One activity marker.
#[derive(Debug, Clone, PartialEq)]
pub struct Activity {
    pub path: String,
    pub state: Option<String>,
    pub session: Option<String>,
    /// When it was written (seconds since the epoch); 0 when missing.
    pub t: f64,
}

impl Activity {
    /// kit's `is_working`: "working", and fresher than [`STALE_WORKING`].
    pub fn is_working(&self) -> bool {
        self.state.as_deref() == Some("working") && now() - self.t < STALE_WORKING
    }
}

/// [`Activity::is_working`] for a marker that may be missing.
pub fn is_working(rec: Option<&Activity>) -> bool {
    rec.is_some_and(Activity::is_working)
}

/// `<common devkit dir>/activity/<sha1(path)[:16]>.json` (the dir created).
pub fn activity_file(root: &Path, path: &Path) -> PathBuf {
    let d = common_state(root).join("activity");
    let _ = std::fs::create_dir(&d);
    d.join(format!("{}.json", short_hash(&py_str(path))))
}

/// Mark the checkout `top` as `state` for `session` (written atomically).
pub fn set_activity(top: &Path, state: &str, session: Option<&str>) -> std::io::Result<()> {
    let root = root_of(top).unwrap_or_else(|| top.to_path_buf());
    let f = activity_file(&root, top);
    let rec = crate::pyobj! { "path" => py_str(top), "state" => state, "session" => session, "t" => now() };
    let tmp = f.with_extension(format!("{}.tmp", std::process::id()));
    std::fs::write(&tmp, dumps(&rec))?;
    std::fs::rename(&tmp, &f)
}

/// Drop `top`'s marker if `session` wrote it (or whoever did, without a session).
pub fn clear_activity(top: &Path, session: Option<&str>) {
    let root = root_of(top).unwrap_or_else(|| top.to_path_buf());
    let f = activity_file(&root, top);
    let Some(rec) = read_activity(&f) else { return };
    if session.is_none_or(|s| s.is_empty()) || rec.session.as_deref() == session {
        let _ = std::fs::remove_file(&f);
    }
}

fn read_activity(f: &Path) -> Option<Activity> {
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(f).ok()?).ok()?;
    let path = v.get("path")?.as_str()?.to_string();
    Some(Activity {
        path,
        state: v.get("state").and_then(|s| s.as_str()).map(str::to_string),
        session: v.get("session").and_then(|s| s.as_str()).map(str::to_string),
        t: v.get("t").and_then(|t| t.as_f64()).unwrap_or(0.0),
    })
}

/// Every marker in the repo: worktree path → marker.
pub fn activity(root: &Path) -> HashMap<String, Activity> {
    let d = common_state(root).join("activity");
    let mut out = HashMap::new();
    let Ok(rd) = std::fs::read_dir(&d) else { return out };
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().is_some_and(|x| x == "json") {
            if let Some(rec) = read_activity(&p) {
                out.insert(rec.path.clone(), rec);
            }
        }
    }
    out
}

/// The marker for the worktree at `path` (`marks.get(str(path))`).
pub fn marker<'a>(marks: &'a HashMap<String, Activity>, path: &Path) -> Option<&'a Activity> {
    marks.get(&py_str(path))
}

/// `<common devkit dir>/sessions/<sha1(session)[:16]>.json` (the dir created).
pub fn session_file(root: &Path, session: &str) -> PathBuf {
    let d = common_state(root).join("sessions");
    let _ = std::fs::create_dir(&d);
    d.join(format!("{}.json", short_hash(session)))
}

/// `$XDG_CONFIG_HOME` (else ~/.config).
pub fn config_home() -> PathBuf {
    std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".config"))
}

/// $HOME.
pub fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

/// `~/.config/devkit/<name>` parsed; empty when missing or broken.
pub fn user_config(name: &str) -> toml::Table {
    std::fs::read_to_string(config_home().join("devkit").join(name))
        .ok()
        .and_then(|t| toml::from_str(&t).ok())
        .unwrap_or_default()
}

/// `~/.local/state/devkit`, created.
pub fn user_state() -> PathBuf {
    let d = home().join(".local").join("state").join("devkit");
    let _ = std::fs::create_dir_all(&d);
    d
}

/// A marker as JSON, for callers that print or store one.
pub fn activity_json(a: &Activity) -> Py {
    crate::pyobj! { "path" => a.path.as_str(), "state" => a.state.clone(), "session" => a.session.clone(), "t" => a.t }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_match_python() {
        // python3 -c 'import hashlib; print(hashlib.sha1(b"/r/.worktrees/a").hexdigest()[:16])'
        assert_eq!(short_hash("abc"), "a9993e364706816a");
    }

    #[test]
    fn markers_round_trip_and_go_stale() {
        let dir = std::env::temp_dir().join(format!("kit-act-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::process::Command::new("git").args(["init", "-q"]).current_dir(&dir).output().unwrap();
        let dir = std::fs::canonicalize(&dir).unwrap();
        set_activity(&dir, "working", Some("s1")).unwrap();
        let all = activity(&dir);
        let rec = all.get(&py_str(&dir)).expect("a marker");
        assert!(rec.is_working());
        assert_eq!(rec.session.as_deref(), Some("s1"));
        clear_activity(&dir, Some("other"));
        assert_eq!(activity(&dir).len(), 1, "another session's clear keeps it");
        clear_activity(&dir, Some("s1"));
        assert!(activity(&dir).is_empty());
        let old = Activity { path: "x".into(), state: Some("working".into()), session: None, t: now() - STALE_WORKING - 1.0 };
        assert!(!old.is_working());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
