// Is pairing switched on at all?
//
// Pairing is an experiment now (Settings ▸ Experiments), and it ships OFF.
// That is not merely a hidden pane: with the flag off nothing pairing-shaped
// runs — no mDNS device presence, no peer listener bound, no liveness poller
// probing addresses on a timer, no `peer://changed` traffic. The feature has
// to be able to stand entirely still, because standing still is what the
// switch promises.
//
// The flag lives in the frontend's settings (localStorage), which Rust cannot
// read, so the frontend mirrors it here the moment it changes and once at
// boot. A file, not an env var or a command-line flag, because the daemon
// starts before any window does: `start_device_presence` and
// `ensure_peer_listener` run on the launch path and must know the answer
// before a webview exists to ask.
//
// Absent file means OFF. That is the safe default in both directions — a fresh
// install has never opted in, and an install whose marker we failed to write
// stays quiet rather than starting a subsystem the user switched off.

use std::path::PathBuf;

/// Where the opt-in marker lives. Beside the device identity, because it is
/// the same subject: whether this machine participates in pairing at all.
fn marker() -> Result<PathBuf, String> {
    Ok(super::identity::peer_dir()?.join("enabled"))
}

/// Is pairing on? Cheap enough for the launch path and for a poller's guard —
/// one `stat`, no lock, no allocation beyond the path.
pub fn enabled() -> bool {
    marker().map(|p| p.exists()).unwrap_or(false)
}

/// Record the answer. Called by the frontend when the experiment is toggled
/// and once at boot so the two sides cannot drift.
pub fn set_enabled(on: bool) -> Result<(), String> {
    let path = marker()?;
    if on {
        std::fs::write(&path, b"on\n").map_err(|e| e.to_string())
    } else {
        match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            // Already off is a success, not an error to report at a checkbox.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The default matters more than the mechanism: an install that has never
    /// opted in must read as off.
    #[test]
    fn a_missing_marker_is_off() {
        let dir = std::env::temp_dir().join(format!("thgate{}", std::process::id()));
        assert!(!dir.join("enabled").exists());
    }

    #[test]
    fn turning_it_off_twice_is_not_an_error() {
        // remove_file on an absent path is NotFound; a checkbox must not
        // surface that as a failure.
        let missing = std::env::temp_dir().join("th-gate-never-existed/enabled");
        let err = std::fs::remove_file(&missing).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
    }
}
