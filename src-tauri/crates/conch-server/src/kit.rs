// The `kit` this server carries (crates/hut-kit, built for the same target: build.rs embeds it when
// `CONCH_KIT_BINS` names the built ones, as scripts/build-conch-server.sh does; a plain cargo build
// carries none). When the daemon starts it updates a kit already installed on this host
// (hut_core::kit_refresh); `conch-server kit ARGS…` runs it, which is how kit is first installed on
// a remote host: `conch-server kit install --profile generic`.
//
// `CONCH_KIT` names another kit to run instead.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use crate::log::{log, Level};

mod embedded {
    include!(concat!(env!("OUT_DIR"), "/kit_bin.rs"));
}

const PREFIX: &str = "kit-server-";

/// The kit to run: `CONCH_KIT`, else the carried one, written once per version to
/// `~/.conch/bin/kit-server-<version>` (older servers' go).
fn bin(home: &Path) -> Result<PathBuf, String> {
    if let Some(p) = hut_core::env::var_os(hut_core::env::KIT).filter(|p| !p.is_empty()) {
        return Ok(PathBuf::from(p));
    }
    let bytes = embedded::KIT.ok_or("this build of conch-server carries no kit")?;
    write_out(&hut_core::app_dir::under(home).join("bin"), env!("CARGO_PKG_VERSION"), bytes).map_err(|e| format!("writing kit: {e}"))
}

fn write_out(dir: &Path, version: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let to = dir.join(format!("{PREFIX}{version}"));
    if std::fs::metadata(&to).is_ok_and(|m| m.len() == bytes.len() as u64 && m.permissions().mode() & 0o111 != 0) {
        return Ok(to);
    }
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".{PREFIX}{}", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
    std::fs::rename(&tmp, &to)?;
    for e in std::fs::read_dir(dir)?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.strip_prefix(PREFIX).is_some_and(|v| hut_core::claude_mods::newer(version, v)) {
            let _ = std::fs::remove_file(e.path());
        }
    }
    Ok(to)
}

/// The start-up refresh, on the calling thread (claude_mods::spawn_sync's). What it did or why it
/// failed goes to the server log.
pub fn refresh() {
    let Some(home) = std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from) else { return };
    if !hut_core::kit_refresh::installed(&home) {
        return; // before the login shell is asked for its environment
    }
    let Some(ctx) = crate::claude_mods::ctx() else { return };
    match hut_core::kit_refresh::refresh(&home, &ctx.env, || bin(&home)) {
        Ok(None) => {}
        Ok(Some(did)) => log(Level::Info, format_args!("{did}")),
        Err(e) => log(Level::Warn, format_args!("kit: {e}")),
    }
}

/// `conch-server kit ARGS…`: becomes that kit.
pub fn cli(args: Vec<OsString>) -> ExitCode {
    use std::os::unix::process::CommandExt;
    let Some(home) = std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from) else {
        eprintln!("conch-server kit: no HOME");
        return ExitCode::FAILURE;
    };
    let e = match bin(&home) {
        Ok(kit) => format!("{}: {}", kit.display(), std::process::Command::new(&kit).args(args).exec()),
        Err(e) => e,
    };
    eprintln!("conch-server kit: {e}");
    ExitCode::FAILURE
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn written_once_per_version_and_older_ones_go() {
        let t = tempfile::tempdir().unwrap();
        let old = write_out(t.path(), "261220.1.1", b"old").unwrap();
        std::fs::write(t.path().join("kit-261220.1.1"), "the app's").unwrap();
        let new = write_out(t.path(), "261224.1.1", b"newer").unwrap();
        assert_eq!(std::fs::read(&new).unwrap(), b"newer");
        assert!(!old.exists() && t.path().join("kit-261220.1.1").exists());
        let at = std::fs::metadata(&new).unwrap().modified().unwrap();
        assert_eq!(write_out(t.path(), "261224.1.1", b"newer").unwrap(), new);
        assert_eq!(std::fs::metadata(&new).unwrap().modified().unwrap(), at, "not written again");
        std::fs::write(&new, "cut").unwrap();
        write_out(t.path(), "261224.1.1", b"newer").unwrap();
        assert_eq!(std::fs::read(&new).unwrap(), b"newer", "a cut-short copy is replaced");
    }
}
