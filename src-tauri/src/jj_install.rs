//! Installing jj (Jujutsu) on this machine: the official release, pinned
//! ([`VERSION`], [`ASSETS`]) and checked against a sha256 kept here, put at
//! `~/.local/bin/jj` (where toolpath always looks, whatever PATH says).
//!
//! Two callers: turning kit on in Settings (kit.rs), and the `jj_install`
//! command, for a machine whose kit the switch can't touch and for the
//! source-control card. Neither does anything while a jj Conch can use
//! (`hut_core::vcs::MIN_JJ`) is already found.
//!
//! A `~/.local/bin/jj` that Conch didn't put there is never replaced: what
//! it did put there is recorded by hash in `~/.conch/jj-install.json`, and
//! any other file is the person's. Turning kit off leaves jj in place: the
//! repos made with it still need it.

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::remote::install::sha256_file;

/// The release installed.
pub const VERSION: &str = "0.48.0";
const RELEASES: &str = "https://github.com/jj-vcs/jj/releases/download";

/// (OS, arch, the release's target triple, its .tar.gz's sha256), OS and arch
/// as `std::env::consts` spells them. The hashes are of the v0.48.0 assets,
/// the same as GitHub's own digests for them.
const ASSETS: [(&str, &str, &str, &str); 4] = [
    ("macos", "aarch64", "aarch64-apple-darwin", "b07c08bb399066b4997322f368a2b55c0cac904e20027a2cd8ba0dbbcca65ede"),
    ("macos", "x86_64", "x86_64-apple-darwin", "1e7073ad1a591eec68cbdbe00706fcb2f1078505c5f687af3cb3b66e8a8d32f7"),
    ("linux", "aarch64", "aarch64-unknown-linux-musl", "70e76772b37f5ef6bab8f896958b9bff9c9ace880b7219f7ca22a31887603dd9"),
    ("linux", "x86_64", "x86_64-unknown-linux-musl", "8b9f6a597d9c06a6e12cc4462438ce0b19c8bf493344423f8d66a099601ffd2e"),
];

/// One install at a time from this process.
static ONE: Mutex<()> = Mutex::new(());

/// The release for `os` and `arch`: its URL and sha256.
fn asset(os: &str, arch: &str) -> Result<(String, &'static str), String> {
    let (_, _, triple, sha) = ASSETS
        .iter()
        .find(|(o, a, ..)| *o == os && *a == arch)
        .ok_or_else(|| format!("there is no jj {VERSION} build for {os} on {arch}; install jj yourself"))?;
    Ok((format!("{RELEASES}/v{VERSION}/jj-v{VERSION}-{triple}.tar.gz"), sha))
}

/// Where it goes, for `home`.
fn dest(home: &Path) -> PathBuf {
    home.join(".local/bin/jj")
}

/// What Conch put at [`dest`].
#[derive(Debug, Default, Serialize, Deserialize)]
struct Record {
    version: String,
    sha256: String,
}

fn record_path(home: &Path) -> PathBuf {
    hut_core::app_dir::under(home).join("jj-install.json")
}

/// Whether the file at [`dest`] is, byte for byte, the one Conch put there.
/// A link never is: Conch writes a plain file.
fn ours(home: &Path) -> bool {
    let at = dest(home);
    let recorded = std::fs::read_to_string(record_path(home)).ok().and_then(|t| serde_json::from_str::<Record>(&t).ok());
    std::fs::symlink_metadata(&at).is_ok_and(|m| m.is_file())
        && recorded.is_some_and(|r| sha256_file(&at).is_some_and(|h| h == r.sha256))
}

/// Whether anything (a dangling link too) is at [`dest`] that isn't Conch's.
fn taken(home: &Path) -> bool {
    std::fs::symlink_metadata(dest(home)).is_ok() && !ours(home)
}

/// The jj that would still run after an install: the first on `dirs`, when
/// that dir comes before `~/.local/bin`.
fn shadowed_by(dirs: &[PathBuf], home: &Path) -> Option<PathBuf> {
    let bin = home.join(".local/bin");
    dirs.iter()
        .take_while(|d| **d != bin)
        .map(|d| d.join("jj"))
        .find(|p| std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0))
}

/// Download `url` to `to`, over HTTPS alone, redirects included.
fn curl(url: &str, to: &Path) -> Result<(), String> {
    let out = Command::new("curl")
        .args(["-f", "-L", "-sS", "--proto", "=https", "--connect-timeout", "15"])
        .args(["--speed-limit", "1", "--speed-time", "30", "--max-time", "600", "-o"])
        .arg(to)
        .arg(url)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("downloading jj: running curl: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let err = String::from_utf8_lossy(&out.stderr);
    Err(format!("downloading jj: {}", err.lines().last().filter(|l| !l.trim().is_empty()).unwrap_or("curl failed").trim()))
}

/// Put the jj of the .tar.gz `fetch` gets (its sha256 must be `sha`) at
/// [`dest`]. Everything is written beside it first; only a jj that runs is
/// moved in, and never over a file that isn't Conch's.
fn install(home: &Path, url: &str, sha: &str, fetch: impl Fn(&str, &Path) -> Result<(), String>) -> Result<(), String> {
    let to = dest(home);
    let foreign = || format!("{} is already there and isn't Conch's; update or remove it, then try again", to.display());
    if taken(home) {
        return Err(foreign());
    }
    let dir = to.parent().ok_or("no bin dir")?;
    let io = |what: &Path, e: std::io::Error| format!("{}: {e}", what.display());
    std::fs::create_dir_all(dir).map_err(|e| io(dir, e))?;
    // A private dir on the same file system, gone however this ends.
    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let tmp = Tmp(dir.join(format!(".conch-jj-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&tmp.0);
    std::fs::create_dir(&tmp.0).map_err(|e| io(&tmp.0, e))?;

    let archive = tmp.0.join("jj.tar.gz");
    fetch(url, &archive)?;
    let got = sha256_file(&archive).unwrap_or_default();
    if got != sha {
        return Err(format!("the jj download isn't the expected file (sha256 {got}, expected {sha}); nothing was installed"));
    }
    // Only the binary, through stdout: no path in the archive is written to.
    let bin = tmp.0.join("jj");
    let file = std::fs::File::create(&bin).map_err(|e| io(&bin, e))?;
    let tar = Command::new("tar")
        .arg("-xzOf")
        .arg(&archive)
        .arg("./jj")
        .stdin(Stdio::null())
        .stdout(file)
        .stderr(Stdio::null())
        .status()
        .map_err(|e| format!("unpacking jj: running tar: {e}"))?;
    if !tar.success() {
        return Err("unpacking jj: tar failed".into());
    }
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).map_err(|e| io(&bin, e))?;
    let mut probe = Command::new(&bin);
    probe.arg("--version").env("HOME", home);
    let runs = hut_core::toolpath::run_within(probe, Duration::from_secs(20))
        .filter(|o| o.status.success())
        .and_then(|o| hut_core::vcs::parse_version(&String::from_utf8_lossy(&o.stdout)))
        .is_some_and(hut_core::vcs::version_ok);
    if !runs {
        return Err("the downloaded jj doesn't run on this machine; nothing was installed".into());
    }

    let record = Record { version: VERSION.into(), sha256: sha256_file(&bin).ok_or("reading jj back")? };
    let replacing = ours(home);
    if replacing {
        std::fs::rename(&bin, &to).map_err(|e| io(&to, e))?;
    } else {
        // A link, not a rename: it fails when something took the name since.
        std::fs::hard_link(&bin, &to).map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists { foreign() } else { io(&to, e) }
        })?;
    }
    let at = record_path(home);
    let text = serde_json::to_string(&record).map_err(|e| e.to_string())?;
    let wrote = std::fs::create_dir_all(at.parent().unwrap_or(home)).and_then(|_| std::fs::write(&at, text + "\n"));
    if let Err(e) = wrote {
        // It runs all the same; a later update will only treat it as the person's.
        tracing::warn!("jj: {}: {e}", at.display());
    }
    Ok(())
}

fn version() -> Option<String> {
    hut_core::vcs::jj_version().filter(|v| hut_core::vcs::version_ok(*v)).map(|(a, b, c)| format!("{a}.{b}.{c}"))
}

/// Install jj unless this machine has one Conch can use; the version it has
/// now. Synchronous: the webview's command runs it on a blocking thread, a
/// browser's dispatch already is one.
pub fn install_now() -> Result<String, String> {
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    if crate::hostspawn::under_flatpak() {
        return Err("The Flatpak can't install jj. Conch runs version control inside the sandbox, which can't reach a jj on this machine.".into());
    }
    // One installed from a terminal a moment ago counts.
    hut_core::vcs::reprobe();
    if let Some(v) = version() {
        return Ok(v);
    }
    let home = std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from).ok_or("no HOME")?;
    if let Some(p) = shadowed_by(&hut_core::toolpath::env().dirs, &home) {
        return Err(format!("{} is too old for Conch, which needs jj {}.{} or newer; update it", p.display(), hut_core::vcs::MIN_JJ.0, hut_core::vcs::MIN_JJ.1));
    }
    let (url, sha) = asset(std::env::consts::OS, std::env::consts::ARCH)?;
    install(&home, &url, sha, curl)?;
    hut_core::vcs::reprobe();
    version().ok_or_else(|| format!("jj was installed at {}, but Conch can't run it", dest(&home).display()))
}

/// Install jj on this machine; answers its version. Works whoever manages
/// kit here.
#[tauri::command]
pub async fn jj_install() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(install_now).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_exec(p: &Path, body: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, body).unwrap();
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// A release archive laid out as jj's, whose `jj` is a script; its sha256.
    fn release(dir: &Path, says: &str) -> (PathBuf, String) {
        let src = dir.join("src");
        write_exec(&src.join("jj"), &format!("#!/bin/sh\necho '{says}'\n"));
        std::fs::write(src.join("README.md"), "readme").unwrap();
        let at = dir.join("jj.tar.gz");
        let ok = Command::new("tar").arg("-czf").arg(&at).arg("-C").arg(&src).arg(".").status().unwrap();
        assert!(ok.success());
        let sha = sha256_file(&at).unwrap();
        (at, sha)
    }

    fn put(home: &Path, archive: &Path, sha: &str) -> Result<(), String> {
        install(home, "https://example.invalid/jj", sha, |_, to| std::fs::copy(archive, to).map(|_| ()).map_err(|e| e.to_string()))
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        v.sort();
        v
    }

    #[test]
    fn every_platform_conch_ships_for_has_a_pinned_asset() {
        for (os, arch, triple) in [
            ("macos", "aarch64", "aarch64-apple-darwin"),
            ("linux", "x86_64", "x86_64-unknown-linux-musl"),
        ] {
            let (url, sha) = asset(os, arch).unwrap();
            assert_eq!(url, format!("https://github.com/jj-vcs/jj/releases/download/v0.48.0/jj-v0.48.0-{triple}.tar.gz"));
            assert_eq!(sha.len(), 64);
        }
        assert!(asset("freebsd", "x86_64").unwrap_err().contains("no jj"));
        assert!(hut_core::vcs::version_ok(hut_core::vcs::parse_version(&format!("jj {VERSION}")).unwrap()));
    }

    #[test]
    fn only_the_binary_is_installed_and_ours_is_replaced() {
        let t = tempfile::tempdir().unwrap();
        let home = t.path().join("home");
        let (a, sha) = release(&t.path().join("a"), "jj 0.48.0");
        put(&home, &a, &sha).unwrap();
        assert_eq!(names(&home.join(".local/bin")), ["jj"], "nothing else is left there");
        assert_eq!(std::fs::metadata(dest(&home)).unwrap().permissions().mode() & 0o777, 0o755);
        assert!(ours(&home));

        let (b, sha) = release(&t.path().join("b"), "jj 0.49.0");
        put(&home, &b, &sha).unwrap();
        assert!(std::fs::read_to_string(dest(&home)).unwrap().contains("0.49.0"));
        assert!(ours(&home));
    }

    #[test]
    fn a_jj_that_isnt_conchs_is_never_overwritten() {
        let t = tempfile::tempdir().unwrap();
        let home = t.path().join("home");
        let (a, sha) = release(t.path(), "jj 0.48.0");
        write_exec(&dest(&home), "mine");
        assert!(put(&home, &a, &sha).unwrap_err().contains("isn't Conch's"));
        assert_eq!(std::fs::read_to_string(dest(&home)).unwrap(), "mine");

        // Ours, changed since: the person's now.
        std::fs::remove_file(dest(&home)).unwrap();
        put(&home, &a, &sha).unwrap();
        std::fs::write(dest(&home), "edited").unwrap();
        assert!(put(&home, &a, &sha).is_err());
        assert_eq!(std::fs::read_to_string(dest(&home)).unwrap(), "edited");

        // A link, even a dangling one, and one that appears mid-download.
        std::fs::remove_file(dest(&home)).unwrap();
        std::os::unix::fs::symlink("/nowhere/jj", dest(&home)).unwrap();
        assert!(put(&home, &a, &sha).is_err());
        std::fs::remove_file(dest(&home)).unwrap();
        let raced = install(&home, "u", &sha, |_, to| {
            write_exec(&dest(&home), "raced");
            std::fs::copy(&a, to).map(|_| ()).map_err(|e| e.to_string())
        });
        assert!(raced.unwrap_err().contains("isn't Conch's"));
        assert_eq!(std::fs::read_to_string(dest(&home)).unwrap(), "raced");
    }

    #[test]
    fn a_wrong_hash_a_failed_download_or_a_jj_that_wont_run_installs_nothing() {
        let t = tempfile::tempdir().unwrap();
        let home = t.path().join("home");
        let (a, sha) = release(&t.path().join("a"), "jj 0.48.0");
        assert!(put(&home, &a, &"0".repeat(64)).unwrap_err().contains("isn't the expected file"));
        assert_eq!(install(&home, "u", &sha, |_, _| Err("offline".into())).unwrap_err(), "offline");
        let (old, sha) = release(&t.path().join("old"), "jj 0.30.0");
        assert!(put(&home, &old, &sha).unwrap_err().contains("doesn't run"));
        assert!(names(&home.join(".local/bin")).is_empty());
        assert!(!record_path(&home).exists());
    }

    /// The real download, into a temp home: run by hand after a version bump
    /// (`cargo test -p conch --lib -- --ignored the_pinned_release`).
    #[test]
    #[ignore = "downloads the release from GitHub"]
    fn the_pinned_release_installs_here() {
        let t = tempfile::tempdir().unwrap();
        let (url, sha) = asset(std::env::consts::OS, std::env::consts::ARCH).unwrap();
        install(t.path(), &url, sha, curl).unwrap();
        let out = Command::new(dest(t.path())).arg("--version").env("HOME", t.path()).output().unwrap();
        assert!(String::from_utf8_lossy(&out.stdout).starts_with(&format!("jj {VERSION}")), "{out:?}");
    }

    #[test]
    fn an_older_jj_earlier_on_the_path_would_still_win() {
        let t = tempfile::tempdir().unwrap();
        let (home, brew) = (t.path().join("home"), t.path().join("brew"));
        write_exec(&brew.join("jj"), "");
        let bin = home.join(".local/bin");
        assert_eq!(shadowed_by(&[brew.clone(), bin.clone()], &home), Some(brew.join("jj")));
        assert_eq!(shadowed_by(&[bin, brew], &home), None);
    }
}
