//! Conch's Claude Code mods (claude-mods/ at the repo root) on this Mac: the
//! app's half of hut_core::claude_mods, which does the work. The app is the
//! sync's owner on its own machine (its shells' Claude Code is this
//! machine's); on every other host Conch runs shells on, conch-server is
//! (conch_server::claude_mods, from the copy it carries in its binary).
//!
//! Where the app's bundled marketplace is ([`bundled_candidates`]):
//!   - macOS: `Conch.app/Contents/Resources/claude-mods`
//!     (tauri.macos.conf.json `bundle.macOS.files`);
//!   - a deb, rpm or Arch package: `/usr/lib/conch/claude-mods`
//!     (scripts/build-linux.sh), the Flatpak `/app/lib/conch/claude-mods`;
//!   - a dev build: the checkout's `claude-mods/`;
//!   - `CONCH_CLAUDE_MODS`, when set, wins.
//!
//! A dev build without it, or a package from before it shipped, has none,
//! and the sync then quietly does nothing; release readiness
//! (tests/release_readiness.rs) is what insists a release carries it.
//!
//! Every launch, in the background ([`spawn_sync`], never in the UI's way),
//! hut_core::claude_mods::sync copies it to `~/.conch/claude-mods`, registers
//! it and installs the default-on mods once each, where kit is installed;
//! without kit it turns them off until kit is back. Settings' two commands,
//! [`claude_mods_list`] and [`claude_mods_set`], take a `conn`: an SSH
//! host's go to its conch-server session (hut_proto::caps, `agents`), whose
//! Claude Code a pane on that host runs; without one they answer for this
//! Mac. `th web` serves them too (web/dispatch.rs), as does the design
//! site's demo backend (design/app/demo.ts).

use std::path::{Path, PathBuf};

pub use hut_core::claude_mods::{ModsState, DIR};
use hut_core::claude_mods::{Bundle, Ctx};

use crate::ssh::SshConn;

/// The Linux packages' place for it, under the prefix `bin/` sits in.
const LINUX_LIB: &str = "lib/conch/claude-mods";
/// The override: a marketplace dir to ship instead of the bundled one.
pub const ENV_DIR: &str = "CONCH_CLAUDE_MODS";

/// Where a bundled marketplace may be for an app binary at `exe`, in order.
/// Pure, so every layout is testable anywhere.
pub fn bundled_candidates(exe: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Some(dir) = exe.parent() else { return out };
    // Contents/MacOS/term-hut → Contents/Resources/claude-mods.
    if dir.ends_with("Contents/MacOS") {
        if let Some(contents) = dir.parent() {
            out.push(contents.join("Resources").join(DIR));
        }
    }
    // <prefix>/bin/conch → <prefix>/lib/conch/claude-mods.
    if dir.file_name().is_some_and(|n| n == "bin") {
        if let Some(prefix) = dir.parent() {
            out.push(prefix.join(LINUX_LIB));
        }
    }
    // A dev build (target/<profile>/conch, or a test binary under it): the
    // checkout's own claude-mods/, beside src-tauri/.
    if exe.ancestors().any(|a| a.file_name().is_some_and(|n| n == "target")) {
        out.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(DIR));
    }
    out
}

/// This app's bundled marketplace, if it has one.
pub fn bundled() -> Option<PathBuf> {
    use hut_core::claude_mods::is_marketplace;
    if let Some(p) = std::env::var_os(ENV_DIR).filter(|p| !p.is_empty()) {
        let p = PathBuf::from(p);
        return is_marketplace(&p).then_some(p);
    }
    let exe = std::env::current_exe().ok()?;
    let exe = std::fs::canonicalize(&exe).unwrap_or(exe);
    bundled_candidates(&exe).into_iter().find(|p| is_marketplace(p))
}

/// This Mac, now.
fn ctx() -> Option<Ctx> {
    Ctx::on_host(bundled().map(Bundle::Dir), env!("CARGO_PKG_VERSION"))
}

/// The launch sync on a thread of its own: never in the UI's way, and
/// silent but for the log.
pub fn spawn_sync() {
    std::thread::spawn(|| {
        // First: both write Claude Code's settings.
        crate::kit::refresh();
        sync_now();
    });
}

/// The sync, here and now: at launch, and when kit's switch turned it on or
/// off (the mods need kit).
pub fn sync_now() {
    let Some(ctx) = ctx() else { return };
    match hut_core::claude_mods::sync(&ctx) {
        Ok(s) if s.skipped.is_some() => {}
        Ok(s) => tracing::info!("claude mods: {s:?}"),
        Err(e) => tracing::warn!("claude mods: {e}"),
    }
}

/// The commands' bodies for this Mac, synchronous: the webview's commands
/// run them on a blocking thread, a browser's dispatch (web/dispatch.rs)
/// already is one. A `conn` here is one that wasn't routed to its session.
pub fn list_now(conn: Option<&SshConn>) -> Result<ModsState, String> {
    crate::remote::local_only(conn)?;
    Ok(hut_core::claude_mods::list_cmd(ctx().as_ref()))
}

pub fn set_now(name: &str, enabled: bool, conn: Option<&SshConn>) -> Result<ModsState, String> {
    crate::remote::local_only(conn)?;
    Ok(hut_core::claude_mods::set_cmd(ctx().as_ref(), name, enabled))
}

pub fn agent_view_set_now(off: bool, conn: Option<&SshConn>) -> Result<ModsState, String> {
    crate::remote::local_only(conn)?;
    Ok(hut_core::claude_mods::agent_view_set_cmd(ctx().as_ref(), off))
}

/// Settings › Claude mods: the host's Claude Code, the mods and whether each
/// is on. `conn`: an SSH host's, answered by its conch-server.
#[tauri::command]
pub async fn claude_mods_list(conn: Option<SshConn>) -> Result<ModsState, String> {
    tauri::async_runtime::spawn_blocking(move || list_now(conn.as_ref())).await.map_err(|e| e.to_string())?
}

/// Turn one mod on or off on the host; answers the new state (its `error`
/// says why a switch failed).
#[tauri::command]
pub async fn claude_mods_set(name: String, enabled: bool, conn: Option<SshConn>) -> Result<ModsState, String> {
    tauri::async_runtime::spawn_blocking(move || set_now(&name, enabled, conn.as_ref())).await.map_err(|e| e.to_string())?
}

/// Turn Claude Code's agent view (`claude agents`) off or back on for the
/// host; answers the new state.
#[tauri::command]
pub async fn claude_agent_view_set(off: bool, conn: Option<SshConn>) -> Result<ModsState, String> {
    tauri::async_runtime::spawn_blocking(move || agent_view_set_now(off, conn.as_ref())).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidates_cover_the_bundle_the_packages_and_a_dev_checkout() {
        let mac = bundled_candidates(Path::new("/Applications/Conch.app/Contents/MacOS/term-hut"));
        assert_eq!(mac, vec![PathBuf::from("/Applications/Conch.app/Contents/Resources/claude-mods")]);
        assert_eq!(bundled_candidates(Path::new("/usr/bin/conch")), vec![PathBuf::from("/usr/lib/conch/claude-mods")]);
        assert_eq!(bundled_candidates(Path::new("/app/bin/conch")), vec![PathBuf::from("/app/lib/conch/claude-mods")]);
        let dev = bundled_candidates(Path::new("/w/src-tauri/target/debug/conch"));
        assert_eq!(dev, vec![Path::new(env!("CARGO_MANIFEST_DIR")).join("../claude-mods")]);
        assert!(bundled_candidates(Path::new("/opt/x/conch")).is_empty());
    }

    #[test]
    fn an_ssh_conn_is_never_answered_for_this_mac() {
        let conn = SshConn { host: "devbox".into(), user: None, port: None };
        assert!(list_now(Some(&conn)).unwrap_err().contains("conch-server session"));
        assert!(set_now("conch-status-bridge", false, Some(&conn)).unwrap_err().contains("conch-server session"));
        assert!(agent_view_set_now(true, Some(&conn)).unwrap_err().contains("conch-server session"));
    }
}
