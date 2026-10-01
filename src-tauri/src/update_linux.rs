//! The Linux side of in-place updates; main.rs owns the shared flow (the
//! watcher, the pill, the "Check for Updates…" dialogs).
//!
//! Only a deb install can replace itself: the updater downloads the signed
//! deb named by latest.json's `linux-<arch>-deb` entry and runs `dpkg -i`
//! behind pkexec. Everything else is told where the new version is instead:
//!
//! - the Flatpak is a single-file bundle with no remote, so `flatpak update`
//!   has nothing to pull — the next bundle comes from the release page;
//! - WSL runs that same Flatpak, installed by termhut-wsl, which is also what
//!   updates it;
//! - a binary that didn't come out of a package (a source build) has nothing
//!   to install over.

use tauri::AppHandle;

const RELEASES: &str = "https://github.com/HutsonLabs/termhut.hutsonlabs.com/releases";

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Delivery {
    Deb,
    Flatpak { wsl: bool },
    Unpackaged,
}

pub fn delivery() -> Delivery {
    // First: a Flatpak's binary is the deb's, so it carries the deb's bundle
    // marker too.
    if crate::hostspawn::under_flatpak() {
        return Delivery::Flatpak { wsl: under_wsl() };
    }
    match tauri::utils::platform::bundle_type() {
        Some(tauri::utils::config::BundleType::Deb) => Delivery::Deb,
        _ => Delivery::Unpackaged,
    }
}

/// The latest.json entry to read. A deb leaves it to the updater, which looks
/// up `linux-<arch>-deb` from the bundle marker; the others never install, but
/// have no marker to look up by, so they read the deb's entry for its version.
pub fn lookup_target(d: Delivery) -> Option<String> {
    (d != Delivery::Deb).then(|| format!("linux-{}-deb", std::env::consts::ARCH))
}

/// WSL's kernel says so in /proc/version, which a Flatpak sandbox shares.
fn under_wsl() -> bool {
    std::fs::read_to_string("/proc/version")
        .map(|v| v.to_ascii_lowercase().contains("microsoft"))
        .unwrap_or(false)
}

pub fn release_url(version: &str) -> String {
    format!("{RELEASES}/tag/v{version}")
}

/// What to do instead of "Install & Relaunch", for the installs that can't.
pub fn manual_steps(d: Delivery, version: &str) -> String {
    let arch = std::env::consts::ARCH;
    match d {
        Delivery::Flatpak { wsl: true } => {
            "Update from Windows by running termhut-wsl.cmd again, or run `termhut-wsl install` inside WSL."
                .into()
        }
        Delivery::Flatpak { wsl: false } => format!(
            "Download term.hut_{version}_{arch}.flatpak from the release page and install it over this one:\n\nflatpak install --user ./term.hut_{version}_{arch}.flatpak"
        ),
        Delivery::Deb | Delivery::Unpackaged => {
            "This copy wasn't installed from a package, so it can't update itself. The release page has the deb and the Flatpak."
                .into()
        }
    }
}

/// Relaunch on the freshly installed binary.
///
/// The plain restart (spawn the new binary, exit 0) is wrong for the `th web`
/// daemon `install-login` runs as a systemd unit — the process a desktop
/// launch's window lands in: exit 0 doesn't trip Restart=on-failure, and the
/// unit's stop kills the spawned child with the rest of its cgroup. So there
/// the unit is restarted instead, and a launch is queued a few seconds out to
/// hand the window back to the new daemon through single-instance.
pub fn relaunch(app: &AppHandle) {
    if in_login_unit() && restart_login_unit() {
        return; // systemd stops this process
    }
    app.restart();
}

fn in_login_unit() -> bool {
    std::fs::read_to_string("/proc/self/cgroup")
        .map(|c| c.contains(&format!("/{}", crate::cli::SYSTEMD_UNIT)))
        .unwrap_or(false)
}

fn restart_login_unit() -> bool {
    use std::process::Command;
    // Not std::env::current_exe: dpkg just replaced the file, and Linux
    // reports the running image as "<path> (deleted)". Tauri kept the path
    // from startup.
    let exe = tauri::utils::platform::current_exe()
        .unwrap_or_else(|_| "/usr/bin/term-hut".into());
    // The transient unit gets the user manager's environment, not ours, so
    // carry over what a GUI needs to find the session.
    let mut run = Command::new("systemd-run");
    run.args(["--user", "--collect", "--quiet", "--on-active=5"]);
    for var in ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY"] {
        if let Ok(v) = std::env::var(var) {
            run.arg(format!("--setenv={var}={v}"));
        }
    }
    let queued = run.arg(&exe).status().map(|s| s.success()).unwrap_or(false);
    if !queued {
        eprintln!("update: couldn't queue the relaunch; restarting in place");
        return false;
    }
    Command::new("systemctl")
        .args(["--user", "--no-block", "restart", crate::cli::SYSTEMD_UNIT])
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_deb_lets_the_updater_pick_its_entry() {
        assert_eq!(lookup_target(Delivery::Deb), None);
        let want = Some(format!("linux-{}-deb", std::env::consts::ARCH));
        assert_eq!(lookup_target(Delivery::Flatpak { wsl: false }), want);
        assert_eq!(lookup_target(Delivery::Flatpak { wsl: true }), want);
        assert_eq!(lookup_target(Delivery::Unpackaged), want);
    }

    #[test]
    fn the_flatpak_steps_name_this_arch_and_version() {
        let s = manual_steps(Delivery::Flatpak { wsl: false }, "26.10.1");
        assert!(s.contains(&format!("term.hut_26.10.1_{}.flatpak", std::env::consts::ARCH)), "{s}");
        assert!(manual_steps(Delivery::Flatpak { wsl: true }, "26.10.1").contains("termhut-wsl"));
        assert_eq!(release_url("26.10.1"), format!("{RELEASES}/tag/v26.10.1"));
    }
}
