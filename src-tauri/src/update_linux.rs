//! The Linux side of in-place updates; main.rs owns the shared flow (the
//! watcher, the pill, the "Check for Updates…" dialogs).
//!
//! A deb, an rpm or an Arch install replaces itself. For a deb or rpm the
//! updater downloads the signed package named by latest.json's
//! `linux-<arch>-deb` (or `-rpm`) entry and runs `dpkg -i` (`rpm -U`) behind
//! pkexec. The Arch package (conch-bin) is the deb's contents, bundle
//! marker included, but pacman owns the files, so a `dpkg -i` there would be
//! wrong: it reads `linux-<arch>-pacman` instead, and [`install`] downloads
//! that package (its signature checked like every update's) and runs
//! `pacman -U` on it behind pkexec. Everything else is told where the new
//! version is instead:
//!
//! - a Flatpak (releases through 26.10.14 shipped one) has no newer bundle to
//!   move to, so it is pointed at the package that replaces it;
//! - WSL runs the package conch-wsl installed (the Flatpak, before), and
//!   conch-wsl is also what updates it: pkexec has no password dialog there;
//! - a binary that didn't come out of a package (a source build) has nothing
//!   to install over.
//!
//! The packages were term-hut (deb, rpm) and term-hut-bin (Arch) before they
//! became conch and conch-bin; latest.json names only the conch ones. A deb
//! replaces term-hut (Conflicts + Replaces) and an rpm obsoletes it, so an
//! older install's own `dpkg -i` / `rpm -U` moves it over. pacman asks before
//! removing a conflicting package and an older build's `--noconfirm` answers
//! no, so an Arch install from before the rename fails the update once with
//! the `sudo pacman -U` to run by hand; this build answers yes (`--ask 4`).

use tauri::AppHandle;

const RELEASES: &str = "https://hutsonlabs.com/conch/releases";
const AUR_PACKAGE: &str = "conch-bin";
/// The Arch package's name before the rename, which an install from then
/// still has until its first update.
const LEGACY_AUR_PACKAGE: &str = "term-hut-bin";

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Delivery {
    Deb,
    Rpm,
    Aur,
    Flatpak,
    /// Installed in WSL by conch-wsl, which updates it.
    Wsl,
    Unpackaged,
}

pub fn delivery() -> Delivery {
    if under_wsl() && conch_wsl_installed() {
        return Delivery::Wsl;
    }
    // Before the marker: a Flatpak's binary is the deb's, so it carries the deb's bundle
    // marker too.
    if crate::hostspawn::under_flatpak() {
        return Delivery::Flatpak;
    }
    match tauri::utils::platform::bundle_type() {
        Some(tauri::utils::config::BundleType::Deb) if pacman_owns() => Delivery::Aur,
        Some(tauri::utils::config::BundleType::Deb) => Delivery::Deb,
        Some(tauri::utils::config::BundleType::Rpm) => Delivery::Rpm,
        _ => Delivery::Unpackaged,
    }
}

impl Delivery {
    /// Can the updater install over this copy itself?
    pub fn installs_in_place(self) -> bool {
        matches!(self, Delivery::Deb | Delivery::Rpm | Delivery::Aur)
    }
}

/// The Arch package is installed, under its name or its old one: pacman
/// keeps a `<name>-<ver>-<rel>` directory per installed package.
fn pacman_owns() -> bool {
    std::fs::read_dir("/var/lib/pacman/local")
        .map(|dir| dir.flatten().any(|e| is_arch_package_dir(&e.file_name().to_string_lossy())))
        .unwrap_or(false)
}

/// `dir` is pacman's record of the Arch package (`conch-bin-<ver>-<rel>`, or
/// `term-hut-bin-…` from before the rename). The version starts with a digit,
/// so no other package whose name starts the same way matches.
fn is_arch_package_dir(dir: &str) -> bool {
    [AUR_PACKAGE, LEGACY_AUR_PACKAGE].iter().any(|name| {
        dir.strip_prefix(name)
            .and_then(|rest| rest.strip_prefix('-'))
            .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()))
    })
}

/// The latest.json entry to read. A deb or rpm leaves it to the updater, which
/// looks up `linux-<arch>-<deb|rpm>` from the bundle marker; the Arch package
/// carries the deb's marker, so it names its own `linux-<arch>-pacman`; the
/// others never install, so they read the deb's entry just for its version.
pub fn lookup_target(d: Delivery) -> Option<String> {
    let arch = std::env::consts::ARCH;
    match d {
        Delivery::Deb | Delivery::Rpm => None,
        Delivery::Aur => Some(format!("linux-{arch}-pacman")),
        Delivery::Flatpak | Delivery::Wsl | Delivery::Unpackaged => Some(format!("linux-{arch}-deb")),
    }
}

/// Download and install `update` over this copy. The deb and rpm go through
/// the updater's own installer; the Arch package is written out and handed to
/// `pacman -U`, which pkexec asks the password for.
pub async fn install(update: &tauri_plugin_updater::Update) -> Result<(), String> {
    if delivery() != Delivery::Aur {
        return update.download_and_install(|_, _| {}, || {}).await.map_err(|e| e.to_string());
    }
    // download() checks the signature against tauri.conf.json's pubkey.
    let bytes = update.download(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    let dir = std::env::temp_dir().join(format!("conch-update-{}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let pkg = dir.join(pacman_file(&update.version));
    std::fs::write(&pkg, bytes).map_err(|e| e.to_string())?;
    // `--ask 4` answers yes to removing a conflicting package, which
    // --noconfirm alone answers no: term-hut-bin, on an install from before
    // the rename, which conch-bin replaces.
    let status = tokio::process::Command::new("pkexec")
        .args(["pacman", "-U", "--noconfirm", "--ask", "4"])
        .arg(&pkg)
        .status()
        .await
        .map_err(|e| format!("pkexec: {e}"));
    let done = match status {
        Ok(s) if s.success() => Ok(()),
        // pkexec's own codes: the password dialog was dismissed, or refused.
        Ok(s) if matches!(s.code(), Some(126 | 127)) => Err("the password prompt was cancelled".into()),
        Ok(s) => Err(format!("pacman didn't install it ({s}); try: sudo pacman -U {}", pkg.display())),
        Err(e) => Err(e),
    };
    if done.is_ok() {
        let _ = std::fs::remove_dir_all(&dir);
    }
    done
}

/// The Arch package's file name, as scripts/build-arch.sh stages it.
fn pacman_file(version: &str) -> String {
    format!("{AUR_PACKAGE}-{version}-1-{}.pkg.tar.zst", std::env::consts::ARCH)
}

/// WSL's kernel says so in /proc/version, which a Flatpak sandbox shares.
fn under_wsl() -> bool {
    std::fs::read_to_string("/proc/version")
        .map(|v| v.to_ascii_lowercase().contains("microsoft"))
        .unwrap_or(false)
}

/// conch-wsl.ps1 keeps its script here in the distro. A package installed in
/// WSL by hand has none, and updates itself as on any Linux.
fn conch_wsl_installed() -> bool {
    std::env::var_os("HOME").is_some_and(|h| std::path::Path::new(&h).join(".local/bin/conch-wsl").exists())
}

pub fn release_url(version: &str) -> String {
    format!("{RELEASES}/tag/v{version}")
}

/// What to do instead of "Install & Relaunch", for the installs that can't.
pub fn manual_steps(d: Delivery) -> String {
    match d {
        Delivery::Wsl => {
            "Update from Windows by running conch-wsl.cmd again, or run `conch-wsl install` inside WSL."
                .into()
        }
        Delivery::Flatpak => format!(
            "Conch no longer ships a Flatpak. Install the package for your distro, then remove this one:\n\ncurl -fsSL {RELEASES}/latest/download/conch-install.sh | sh\nflatpak uninstall com.hutsonlabs.termhut"
        ),
        Delivery::Deb | Delivery::Rpm | Delivery::Aur | Delivery::Unpackaged => {
            "This copy wasn't installed from a package, so it can't update itself. The release page has the deb, the rpm and the Arch package."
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
    if let Some(unit) = login_unit() {
        if restart_login_unit(unit) {
            return; // systemd stops this process
        }
    }
    app.restart();
}

/// The login unit this process runs in: `conch-web.service`, or the
/// `termhut-web.service` an install through 26.12.15 left (it is replaced
/// at the next `conch web install-login`).
fn login_unit() -> Option<&'static str> {
    let cgroup = std::fs::read_to_string("/proc/self/cgroup").ok()?;
    [crate::cli::SYSTEMD_UNIT, crate::cli::LEGACY_SYSTEMD_UNIT].into_iter().find(|u| cgroup.contains(&format!("/{u}")))
}

fn restart_login_unit(unit: &str) -> bool {
    use std::process::Command;
    // Not std::env::current_exe: dpkg (rpm) just replaced the file, and Linux
    // reports the running image as "<path> (deleted)". Tauri kept the path
    // from startup.
    let exe = tauri::utils::platform::current_exe()
        .unwrap_or_else(|_| "/usr/bin/conch".into());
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
        .args(["--user", "--no-block", "restart", unit])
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
        assert_eq!(lookup_target(Delivery::Rpm), None);
        let want = Some(format!("linux-{}-deb", std::env::consts::ARCH));
        assert_eq!(lookup_target(Delivery::Flatpak), want);
        assert_eq!(lookup_target(Delivery::Wsl), want);
        assert_eq!(lookup_target(Delivery::Unpackaged), want);
    }

    #[test]
    fn the_arch_package_updates_itself_from_its_own_entry() {
        assert!(Delivery::Aur.installs_in_place());
        let arch = std::env::consts::ARCH;
        assert_eq!(lookup_target(Delivery::Aur), Some(format!("linux-{arch}-pacman")));
        // The name scripts/latest-json-linux.sh points the entry at.
        assert_eq!(pacman_file("26.11.10"), format!("conch-bin-26.11.10-1-{arch}.pkg.tar.zst"));
    }

    /// An install from before the rename still has term-hut-bin: it updates
    /// in place (to conch-bin) like a current one.
    #[test]
    fn the_arch_package_is_known_by_its_name_and_its_old_one() {
        assert!(is_arch_package_dir("conch-bin-261219.1200.3-1"));
        assert!(is_arch_package_dir("term-hut-bin-26.12.15-1"));
        assert!(!is_arch_package_dir("conch-bin-extras-1.0-1"));
        assert!(!is_arch_package_dir("conch-1.0-1"));
        assert!(!is_arch_package_dir("term-hut-1.0-1"));
    }

    #[test]
    fn the_manual_steps_name_an_installer_every_release_ships() {
        let s = manual_steps(Delivery::Flatpak);
        assert!(s.contains("latest/download/conch-install.sh"), "{s}");
        assert!(manual_steps(Delivery::Wsl).contains("conch-wsl"));
        assert!(!Delivery::Wsl.installs_in_place());
        assert_eq!(release_url("26.10.1"), format!("{RELEASES}/tag/v26.10.1"));
    }
}
