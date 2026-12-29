//! The bundled `kit` (crates/hut-kit): Settings › Repo standards (kit), and
//! what the app shows from it per project (ui/src/kit.js, kitUi.js).
//!
//! The app ships the kit binary and runs it; it never re-implements any of
//! it. Three things are read from it:
//!
//! * `kit install --profile generic` / `kit uninstall --profile generic`, the
//!   settings switch. Only the generic profile, ever: `ops` is the owner's
//!   own tooling. Whether kit is installed, and which profiles, is
//!   `~/.config/devkit/installed.json`; while it lists `ops` the switch is
//!   locked on ("managed by your own kit install"), and kit_set_enabled
//!   refuses too, so the app can never uninstall an ops install.
//! * `kit status --json PATH`: main's verify, the agent worktrees, the trace
//!   URL, for the titlebar dot and the project menu's worktree rows.
//! * `kit jj adopt --json PATH`: "Use jj for this repo".
//!
//! Turning the switch on also installs jj where there is none Conch can use
//! (jj_install.rs), and Conch's Claude mods follow kit: off with it, back
//! with it (hut_core::claude_mods::sync).
//!
//! Where the binary is ([`locate`]):
//!   - macOS: `Conch.app/Contents/MacOS/kit` (`term.hut.app` for an install
//!     updated in place from before the rename), beside the app's own
//!     executable; Developer ID-signed by scripts/release.sh.
//!   - a deb, rpm or Arch package: `/usr/lib/conch/kit` (the app is
//!     `/usr/bin/conch`; scripts/build-linux.sh; `/usr/lib/term-hut/kit`
//!     beside `/usr/bin/term-hut` before the package was renamed). The Flatpak:
//!     `/app/lib/conch/kit`, which the host can't see, so it runs from a
//!     copy in `~/.term-hut/bin/kit-<version>` through `flatpak-spawn --host`
//!     ([`runnable`]); a package that lost the file's exec bit (an rpm) runs
//!     from that copy as well.
//!   - a dev build: `target/<profile>/kit` (`cargo build -p hut-kit`) in the
//!     target dir the app runs from, the app's own profile first.
//!   - `CONCH_KIT` (through 26.12.15 `TERM_HUT_KIT`, still read), when set,
//!     wins: a dev's own kit, or the e2e fake.
//!
//! `kit install` copies the binary it runs as to `~/.local/libexec/kit/kit`
//! and points every hook there, so nothing installed names the app bundle,
//! and an app update moves nothing out from under a hook.
//!
//! At launch an installed kit older than the app's is updated in its own
//! profile, ops included ([`refresh`]).
//!
//! Local projects only. A remote host's conch-server carries its own kit and
//! keeps an installed one current (conch_server::kit), but no conch-server
//! capability answers these commands, so the UI skips kit for SSH
//! workspaces rather than showing this machine's answer for them.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// The binary's file name, wherever it is.
pub const KIT: &str = "kit";
/// The Linux packages' place for it, relative to the prefix the app's
/// `bin/` sits in (`/usr`, the Flatpak's `/app`).
const LINUX_LIB: &str = "lib/conch/kit";
/// The only profile the app installs or removes.
pub const PROFILE: &str = "generic";
/// The owner's own profile; while installed.json lists it, hands off.
pub const OPS: &str = "ops";

/// How long one kit command may take. Status reads git for each worktree;
/// install writes a handful of files and runs git/jj config.
const STATUS_LIMIT: Duration = Duration::from_secs(20);
const INSTALL_LIMIT: Duration = Duration::from_secs(120);

// --- locating the binary -----------------------------------------------------

/// Where a bundled or built kit may be for an app binary at `exe`, in order.
/// Pure (no file system), so every layout is testable anywhere.
pub fn candidates(exe: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Some(dir) = exe.parent() else { return out };
    // The macOS bundle: Contents/MacOS/kit beside Contents/MacOS/term-hut
    // (the Mac executable keeps that name, tauri.macos.conf.json).
    // Only inside an .app: a sibling `kit` beside /usr/bin/conch would be
    // whatever else is installed under that name.
    if dir.ends_with("Contents/MacOS") {
        out.push(dir.join(KIT));
    }
    // The Linux packages: <prefix>/bin/conch → <prefix>/lib/conch/kit.
    if dir.file_name().is_some_and(|n| n == "bin") {
        if let Some(prefix) = dir.parent() {
            out.push(prefix.join(LINUX_LIB));
        }
    }
    // A dev build, or a test binary (target/<profile>/deps/…): the target
    // dir's kit, the profile the app runs as first.
    if let Some(target) = exe.ancestors().find(|a| a.file_name().is_some_and(|n| n == "target")) {
        let own = exe
            .strip_prefix(target)
            .ok()
            .and_then(|rel| rel.components().next())
            .map(|c| c.as_os_str().to_owned());
        let mut profiles: Vec<std::ffi::OsString> = Vec::new();
        if let Some(own) = own {
            profiles.push(own);
        }
        for p in ["debug", "release", "kit"] {
            if !profiles.iter().any(|x| x == p) {
                profiles.push(p.into());
            }
        }
        out.extend(profiles.into_iter().map(|p| target.join(p).join(KIT)));
    }
    out
}

/// The first of `candidates(exe)` that is a file, or `env_override` when one
/// is given (CONCH_KIT, or the old TERM_HUT_KIT) and is a file.
pub fn locate_from(exe: &Path, env_override: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = env_override.filter(|p| !p.as_os_str().is_empty()) {
        return p.is_file().then(|| p.to_path_buf());
    }
    candidates(exe).into_iter().find(|p| p.is_file())
}

/// This app's kit, if it has one (see the module docs for where).
pub fn locate() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let exe = std::fs::canonicalize(&exe).unwrap_or(exe);
    let env = hut_core::env::var_os(hut_core::env::KIT).map(PathBuf::from);
    locate_from(&exe, env.as_deref())
}

fn executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// Where a host-runnable copy of the bundled kit goes: one per version, as
/// the holder's copy (holders.rs).
pub fn copy_path(home: &Path, version: &str) -> PathBuf {
    hut_core::app_dir::under(home).join("bin").join(format!("kit-{version}"))
}

/// The path to run `bundled` from: itself, unless the host can't run it
/// there (`sandboxed`: the Flatpak, whose `/app` the host doesn't see) or it
/// lost its exec bit in packaging. Then a copy at [`copy_path`], made once
/// per version, through a temporary name and a rename so a kit already
/// running from it keeps its file.
pub fn runnable(bundled: &Path, home: &Path, version: &str, sandboxed: bool) -> Result<PathBuf, String> {
    if !sandboxed && executable(bundled) {
        return Ok(bundled.to_path_buf());
    }
    let dest = copy_path(home, version);
    let same = matches!(
        (std::fs::metadata(bundled), std::fs::metadata(&dest)),
        (Ok(a), Ok(b)) if a.len() == b.len()
    );
    if same && executable(&dest) {
        return Ok(dest);
    }
    use std::os::unix::fs::PermissionsExt;
    let dir = dest.parent().ok_or("no bin dir")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let tmp = dir.join(format!(".kit.{}", std::process::id()));
    let done = std::fs::copy(bundled, &tmp)
        .and_then(|_| std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)))
        .and_then(|_| std::fs::rename(&tmp, &dest));
    if let Err(e) = done {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("copying kit to {}: {e}", dest.display()));
    }
    Ok(dest)
}

/// The kit this app runs, ready to run on the host.
fn kit_bin() -> Result<PathBuf, String> {
    let bundled = locate().ok_or("this build has no kit (cargo build -p hut-kit for a dev build)")?;
    let home = home().ok_or("no HOME")?;
    runnable(&bundled, &home, env!("CARGO_PKG_VERSION"), crate::hostspawn::under_flatpak())
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from)
}

// --- running it --------------------------------------------------------------

/// One finished kit command.
#[derive(Debug, Clone, PartialEq)]
pub struct KitOutput {
    /// None: killed (over its time limit) or ended by a signal.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl KitOutput {
    /// The last lines of stderr (else stdout): what a failure toast says.
    pub fn why(&self) -> String {
        let text = if self.stderr.trim().is_empty() { &self.stdout } else { &self.stderr };
        let lines: Vec<&str> = text.trim().lines().collect();
        let tail = lines[lines.len().saturating_sub(4)..].join("\n");
        match (self.code, tail.is_empty()) {
            (None, _) => "kit took too long and was stopped".into(),
            (Some(c), true) => format!("kit exited {c}"),
            (Some(_), false) => tail,
        }
    }
}

/// Run `bin args…` with `env` set (HOME, PATH, …: the caller's whole say,
/// so a test never reaches the real home), stdin closed, for at most
/// `limit`; past it the process is killed. Under the Flatpak it runs on the
/// host (hostspawn), where git, jj and launchd/systemd are.
pub fn run(bin: &Path, args: &[&str], env: &[(String, String)], cwd: Option<&Path>, limit: Duration) -> Result<KitOutput, String> {
    let mut cmd = Command::new(bin);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for (k, v) in env {
        cmd.env(k, v);
    }
    // kit's guard and hooks read these; a kit run from the app is neither.
    cmd.env_remove("CLAUDECODE").env_remove("CLAUDE_PROJECT_DIR");
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    // Watched: killing flatpak-spawn over the limit ends the host's kit too.
    let mut child = crate::hostspawn::wrap_command_watched(cmd).spawn().map_err(|e| format!("{}: {e}", bin.display()))?;
    let pid = child.id();
    let out_t = drain(child.stdout.take());
    let err_t = drain(child.stderr.take());
    let (tx, rx) = std::sync::mpsc::channel();
    let waiter = std::thread::spawn(move || {
        let status = child.wait();
        let _ = tx.send(());
        status
    });
    if rx.recv_timeout(limit).is_err() {
        // SAFETY: kill(2) on our own child's pid, which the waiter thread has
        // not reaped yet (it would have sent first).
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    }
    let status = waiter.join().map_err(|_| "kit waiter panicked")?.map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out_t.join().unwrap_or_default()).into_owned();
    let stderr = String::from_utf8_lossy(&err_t.join().unwrap_or_default()).into_owned();
    Ok(KitOutput { code: status.code(), stdout, stderr })
}

/// Read a pipe to its end on a thread of its own.
fn drain<R: Read + Send + 'static>(pipe: Option<R>) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = pipe {
            let _ = p.read_to_end(&mut buf);
        }
        buf
    })
}

/// The environment a kit run from the app gets: the user's login PATH and
/// tool variables (a Finder launch has neither), over this process's own.
fn host_env() -> Vec<(String, String)> {
    let mut env = hut_core::toolpath::env().vars.clone();
    if !env.iter().any(|(k, _)| k == "PATH") {
        env.push(("PATH".into(), hut_core::toolpath::env().path()));
    }
    env
}

// --- what it says --------------------------------------------------------------

/// What `~/.config/devkit/installed.json` says about kit on this machine.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Installed {
    /// The profiles installed, as recorded (`generic`, `ops`).
    pub profiles: Vec<String>,
    /// When the last install ran, as kit wrote it.
    pub updated: Option<String>,
}

/// installed.json's path for `home`. Always under ~/.config, as kit writes it
/// (not $XDG_CONFIG_HOME).
pub fn installed_path(home: &Path) -> PathBuf {
    home.join(".config/devkit/installed.json")
}

/// installed.json's text read into [`Installed`]; missing, unreadable or
/// broken is "nothing installed".
pub fn parse_installed(text: &str) -> Installed {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(text) else { return Installed::default() };
    let profiles = v
        .get("profiles")
        .and_then(|p| p.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    let updated = v.get("updated").and_then(|u| u.as_str()).map(str::to_string);
    Installed { profiles, updated }
}

pub fn read_installed(home: &Path) -> Installed {
    std::fs::read_to_string(installed_path(home)).map(|t| parse_installed(&t)).unwrap_or_default()
}

/// `kit --version`'s "kit 26.12.11" → "26.12.11".
pub fn parse_version(stdout: &str) -> Option<String> {
    let line = stdout.lines().next()?.trim();
    let v = line.strip_prefix("kit ").unwrap_or(line).trim();
    (!v.is_empty()).then(|| v.to_string())
}

/// One repo, as `kit status --json` prints it (kit/README.md "kit status
/// --json"). Lenient: a key kit adds later is ignored, one it drops is a
/// default.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct KitStatus {
    pub name: Option<String>,
    pub root: String,
    pub integration: Option<String>,
    pub jj: bool,
    pub main: Option<KitMain>,
    pub trace: Option<String>,
    pub worktrees: Vec<KitWorktree>,
    /// Set (and nothing else) for a PATH that isn't a git checkout.
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct KitMain {
    pub branch: Option<String>,
    pub sha: Option<String>,
    /// green | red | running | never
    pub verify: Option<String>,
    pub verify_sha: Option<String>,
    /// Whether verify ran on main's tip.
    pub current: Option<bool>,
    /// The red checks' names (kit may write null).
    #[serde(deserialize_with = "names")]
    pub failed: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct KitWorktree {
    pub name: String,
    pub path: Option<String>,
    /// jj | git
    pub kind: Option<String>,
    pub branch: Option<String>,
    pub target: Option<String>,
    pub pending: Option<i64>,
    pub behind: Option<i64>,
    pub state: Option<String>,
    pub dirty: bool,
    pub conflicted: bool,
    /// working | idle | null
    pub activity: Option<String>,
    pub prunable: bool,
}

/// A list of names that may be null, or hold non-strings (shown as JSON).
fn names<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    let v = Option::<Vec<serde_json::Value>>::deserialize(d)?.unwrap_or_default();
    Ok(v.into_iter()
        .map(|x| match x {
            serde_json::Value::String(s) => s,
            other => other.to_string(),
        })
        .collect())
}

/// `kit status --json`'s JSON Lines: one repo per non-empty line. A line
/// that doesn't parse is an error (kit's output changed under us).
pub fn parse_status(stdout: &str) -> Result<Vec<KitStatus>, String> {
    stdout
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str::<KitStatus>(l).map_err(|e| format!("kit status: {e}")))
        .collect()
}

/// `kit jj adopt --json`'s line for one repo.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct KitAdopt {
    pub repo: String,
    /// adopted | already | skipped
    pub status: String,
    /// Why it was skipped: not-a-repo, no-jj, mid-rebase, mid-merge.
    pub reason: Option<String>,
    pub detail: String,
}

/// The adopt result from kit's stdout (the first JSON line) and exit code
/// (0 adopted/already, 1 skipped, 2 usage). No line is an error worth
/// showing: stderr's tail.
pub fn parse_adopt(out: &KitOutput) -> Result<KitAdopt, String> {
    let line = out.stdout.lines().find(|l| l.trim_start().starts_with('{'));
    match line {
        Some(l) => serde_json::from_str(l).map_err(|e| format!("kit jj adopt: {e}")),
        None => Err(out.why()),
    }
}

// --- the commands ---------------------------------------------------------------

/// The settings pane's view: is there a kit, which version, and what
/// installed.json says.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct KitInfo {
    /// The binary the app runs, or null when this build has none.
    pub path: Option<String>,
    pub version: Option<String>,
    pub installed: Installed,
    /// Why there is no path or version.
    pub error: Option<String>,
    /// Whether this machine has a jj Conch can use (hut_core::vcs).
    pub jj: bool,
    /// Why turning kit on couldn't install one; kit itself is installed.
    pub jj_error: Option<String>,
}

/// info for `bin` (or the error finding it) and `home`'s installed.json;
/// jj is the caller's to fill in ([`info_now`]).
pub fn info_for(bin: Result<PathBuf, String>, home: &Path, env: &[(String, String)]) -> KitInfo {
    let installed = read_installed(home);
    match bin {
        Err(e) => KitInfo { installed, error: Some(e), ..KitInfo::default() },
        Ok(bin) => {
            let out = run(&bin, &["--version"], env, None, STATUS_LIMIT);
            let (version, error) = match out {
                Ok(o) if o.code == Some(0) => (parse_version(&o.stdout), None),
                Ok(o) => (None, Some(o.why())),
                Err(e) => (None, Some(e)),
            };
            KitInfo { path: Some(bin.display().to_string()), version, installed, error, ..KitInfo::default() }
        }
    }
}

/// Install or remove the generic profile with `bin` for `home`. Refuses
/// while installed.json lists ops: that install is the owner's, and
/// `uninstall --profile generic` would take generic out from under it.
pub fn set_enabled(bin: &Path, home: &Path, env: &[(String, String)], on: bool) -> Result<KitOutput, String> {
    if read_installed(home).profiles.iter().any(|p| p == OPS) {
        return Err("kit is managed by your own kit install (the ops profile); change it with kit itself".into());
    }
    let verb = if on { "install" } else { "uninstall" };
    let out = run(bin, &[verb, "--profile", PROFILE], env, Some(home), INSTALL_LIMIT)?;
    if out.code != Some(0) {
        return Err(out.why());
    }
    Ok(out)
}

/// `kit status --json PATH` for one repo.
pub fn status_for(bin: &Path, path: &Path, env: &[(String, String)]) -> Result<Option<KitStatus>, String> {
    let p = path.to_string_lossy();
    let out = run(bin, &["status", "--json", &p], env, Some(path), STATUS_LIMIT)?;
    // 2 is "not a git checkout", which still prints its line.
    if !matches!(out.code, Some(0 | 2)) {
        return Err(out.why());
    }
    Ok(parse_status(&out.stdout)?.into_iter().next())
}

/// `kit jj adopt --json PATH`.
pub fn adopt_for(bin: &Path, path: &Path, env: &[(String, String)]) -> Result<KitAdopt, String> {
    let p = path.to_string_lossy();
    let out = run(bin, &["jj", "adopt", "--json", &p], env, Some(path), INSTALL_LIMIT)?;
    parse_adopt(&out)
}

/// The commands' bodies, synchronous: the webview's commands run them on a
/// blocking thread, a browser's dispatch (web/dispatch.rs) already is one.
pub fn info_now() -> KitInfo {
    let info = info_for(kit_bin(), &home().unwrap_or_default(), &host_env());
    KitInfo { jj: hut_core::vcs::jj_available(), ..info }
}

pub fn set_enabled_now(on: bool) -> Result<KitInfo, String> {
    let home = home().ok_or("no HOME")?;
    let bin = kit_bin()?;
    let env = host_env();
    set_enabled(&bin, &home, &env, on)?;
    // kit is installed whatever becomes of jj: the info carries why not.
    let jj_error = if on { crate::jj_install::install_now().err() } else { None };
    // The mods follow kit before this answers, so Settings and the Claude
    // sidebar read them as they now are.
    crate::claude_mods::sync_now();
    Ok(KitInfo { jj: hut_core::vcs::jj_available(), jj_error, ..info_for(Ok(bin), &home, &env) })
}

pub fn status_now(path: &str) -> Result<Option<KitStatus>, String> {
    status_for(&kit_bin()?, Path::new(path), &host_env())
}

pub fn adopt_now(path: &str) -> Result<KitAdopt, String> {
    adopt_for(&kit_bin()?, Path::new(path), &host_env())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

/// Whether this app is a packaged one, whose kit may replace an installed
/// kit: a dev build's (under `target/`) may not, unless `CONCH_KIT` names one.
fn ships_kit(exe: &Path, named: bool) -> bool {
    named || !exe.ancestors().any(|a| a.file_name().is_some_and(|n| n == "target"))
}

/// At launch, on the calling thread (claude_mods::spawn_sync's): a kit that is
/// installed here, in either profile, and older than this app's is updated
/// (hut_core::kit_refresh). Never a first install.
pub fn refresh() {
    let named = hut_core::env::var_os(hut_core::env::KIT).is_some_and(|v| !v.is_empty());
    let Ok(exe) = std::env::current_exe() else { return };
    let Some(home) = home().filter(|h| hut_core::kit_refresh::installed(h) && ships_kit(&exe, named)) else { return };
    match hut_core::kit_refresh::refresh(&home, &host_env(), kit_bin) {
        Ok(None) => {}
        Ok(Some(did)) => tracing::info!("{did}"),
        Err(e) => tracing::warn!("kit: {e}"),
    }
}

/// Is there a kit, which version, and what installed.json says.
#[tauri::command]
pub async fn kit_info() -> Result<KitInfo, String> {
    blocking(info_now).await
}

/// The settings switch: `on` installs the generic profile, and jj where there
/// is none; off removes the profile. Answers the new info, `jj_error` saying
/// why jj isn't there.
#[tauri::command]
pub async fn kit_set_enabled(on: bool) -> Result<KitInfo, String> {
    blocking(move || set_enabled_now(on)).await?
}

/// `kit status --json` for the local repo at `path`.
#[tauri::command]
pub async fn kit_status(path: String) -> Result<Option<KitStatus>, String> {
    blocking(move || status_now(&path)).await?
}

/// `kit jj adopt --json` for the local repo at `path`.
#[tauri::command]
pub async fn kit_jj_adopt(path: String) -> Result<KitAdopt, String> {
    blocking(move || adopt_now(&path)).await?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn write_exec(p: &Path, body: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, body).unwrap();
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// A fake kit: a shell script that prints canned output per subcommand
    /// and logs its argv and HOME, so a test sees what the app ran.
    fn fake_kit(dir: &Path) -> PathBuf {
        let bin = dir.join("bin/kit");
        write_exec(
            &bin,
            r#"#!/bin/sh
echo "$HOME|$*" >> "$(dirname "$0")/calls"
case "$1" in
  --version) echo "kit 26.12.11" ;;
  status) echo '{"name": "r", "root": "/r", "integration": "main", "jj": false, "main": {"branch": "main", "sha": "abc", "verify": "red", "verify_sha": "abc", "current": true, "failed": ["cargo test"]}, "trace": null, "worktrees": [{"name": "agent-1", "path": "/r/.worktrees/agent-1", "kind": "jj", "branch": null, "target": "main", "pending": 2, "behind": 1, "state": "ahead", "dirty": true, "conflicted": false, "activity": "idle", "session": null, "prunable": false}]}' ;;
  jj) echo '{"repo": "/r", "status": "skipped", "reason": "no-jj", "detail": "jj is not installed (brew install jj)"}'; echo "kit jj adopt: /r: no-jj" >&2; exit 1 ;;
  install) mkdir -p "$HOME/.config/devkit"; echo '{"version": 1, "profiles": ["generic"], "updated": "now"}' > "$HOME/.config/devkit/installed.json" ;;
  uninstall) rm -f "$HOME/.config/devkit/installed.json" ;;
  slow) exec sleep 5 ;;
  fail) echo "one" >&2; echo "boom" >&2; exit 3 ;;
esac
"#,
        );
        bin
    }

    fn env_for(home: &Path) -> Vec<(String, String)> {
        vec![("HOME".into(), home.display().to_string()), ("PATH".into(), "/usr/bin:/bin".into())]
    }

    #[test]
    fn candidates_cover_the_bundle_the_packages_and_a_dev_target() {
        // A fresh install's Conch.app, and an install updated in place from
        // before the rename, still term.hut.app: the kit beside either.
        for app in ["Conch.app", "term.hut.app"] {
            let mac = candidates(&Path::new("/Applications").join(app).join("Contents/MacOS/term-hut"));
            assert_eq!(mac[0], Path::new("/Applications").join(app).join("Contents/MacOS/kit"), "{app}");
        }

        let deb = candidates(Path::new("/usr/bin/conch"));
        assert_eq!(deb, vec![PathBuf::from("/usr/lib/conch/kit")], "never a bare /usr/bin/kit");

        let flatpak = candidates(Path::new("/app/bin/conch"));
        assert_eq!(flatpak, vec![PathBuf::from("/app/lib/conch/kit")]);

        let dev = candidates(Path::new("/src/th/src-tauri/target/release/conch"));
        assert_eq!(
            dev,
            ["release", "debug", "kit"].map(|p| PathBuf::from(format!("/src/th/src-tauri/target/{p}/kit"))).to_vec()
        );
        let test_bin = candidates(Path::new("/x/target/debug/deps/conch_lib-123"));
        assert_eq!(test_bin[0], PathBuf::from("/x/target/debug/kit"));
    }

    #[test]
    fn a_dev_builds_kit_never_replaces_the_installed_one() {
        assert!(ships_kit(Path::new("/Applications/Conch.app/Contents/MacOS/term-hut"), false));
        assert!(ships_kit(Path::new("/usr/bin/conch"), false));
        assert!(!ships_kit(Path::new("/src/th/src-tauri/target/debug/conch"), false));
        assert!(ships_kit(Path::new("/src/th/src-tauri/target/debug/conch"), true));
    }

    #[test]
    fn locate_takes_the_first_file_and_the_override_wins() {
        let t = tempfile::tempdir().unwrap();
        let exe = t.path().join("target/debug/conch");
        write_exec(&exe, "");
        assert_eq!(locate_from(&exe, None), None);
        let release = t.path().join("target/release/kit");
        write_exec(&release, "");
        assert_eq!(locate_from(&exe, None), Some(release.clone()));
        let debug = t.path().join("target/debug/kit");
        write_exec(&debug, "");
        assert_eq!(locate_from(&exe, None), Some(debug), "the app's own profile first");

        let own = t.path().join("mine/kit");
        write_exec(&own, "");
        assert_eq!(locate_from(&exe, Some(&own)), Some(own));
        assert_eq!(locate_from(&exe, Some(&t.path().join("nope"))), None, "a missing override isn't silently replaced");
        assert_eq!(locate_from(&exe, Some(Path::new(""))), Some(t.path().join("target/debug/kit")), "empty is unset");

        let app = t.path().join("term.hut.app/Contents/MacOS/term-hut");
        write_exec(&app, "");
        let bundled = t.path().join("term.hut.app/Contents/MacOS/kit");
        write_exec(&bundled, "");
        assert_eq!(locate_from(&app, None), Some(bundled));
    }

    #[test]
    fn runnable_copies_only_when_the_host_cant_run_the_bundled_file() {
        let t = tempfile::tempdir().unwrap();
        let home = t.path().join("home");
        let bundled = t.path().join("app/lib/conch/kit");
        write_exec(&bundled, "#!/bin/sh\necho hi\n");
        assert_eq!(runnable(&bundled, &home, "1.2", false).unwrap(), bundled);

        // The Flatpak: a copy in home, executable, made once.
        let copy = runnable(&bundled, &home, "1.2", true).unwrap();
        assert_eq!(copy, home.join(".conch/bin/kit-1.2"));
        assert!(executable(&copy));
        assert_eq!(std::fs::read(&copy).unwrap(), std::fs::read(&bundled).unwrap());
        assert_eq!(runnable(&bundled, &home, "1.2", true).unwrap(), copy);

        // A package that dropped the exec bit.
        std::fs::set_permissions(&bundled, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(runnable(&bundled, &home, "1.3", false).unwrap(), home.join(".conch/bin/kit-1.3"));
    }

    #[test]
    fn status_json_parses_with_nulls_and_unknown_keys() {
        let line = r#"{"name": "term.hut", "root": "/Users/me/code/term.hut", "integration": "main", "jj": true, "main": {"branch": "main", "sha": "d39370d3", "verify": "green", "verify_sha": "d39370d3", "current": true, "failed": null}, "trace": "http://127.0.0.1:12049/", "worktrees": [{"name": "agent-a29", "path": "/p", "kind": "jj", "branch": null, "target": "main", "pending": 1, "behind": 0, "state": "ahead", "dirty": false, "conflicted": true, "activity": "working", "session": "s", "prunable": false, "new_key": 1}], "added_later": {}}"#;
        let st = parse_status(&format!("{line}\n\n")).unwrap();
        assert_eq!(st.len(), 1);
        let s = &st[0];
        assert_eq!(s.name.as_deref(), Some("term.hut"));
        assert!(s.jj);
        let main = s.main.as_ref().unwrap();
        assert_eq!(main.verify.as_deref(), Some("green"));
        assert!(main.failed.is_empty());
        assert_eq!(s.trace.as_deref(), Some("http://127.0.0.1:12049/"));
        let w = &s.worktrees[0];
        assert_eq!((w.target.as_deref(), w.pending, w.behind, w.conflicted), (Some("main"), Some(1), Some(0), true));

        let err = parse_status(r#"{"root": "/tmp/x", "error": "not a git checkout"}"#).unwrap();
        assert_eq!(err[0].error.as_deref(), Some("not a git checkout"));
        assert!(err[0].main.is_none() && err[0].worktrees.is_empty());

        let failed = parse_status(r#"{"root": "/r", "main": {"verify": "red", "failed": ["clippy", {"name": "x"}]}}"#).unwrap();
        assert_eq!(failed[0].main.as_ref().unwrap().failed, vec!["clippy".to_string(), r#"{"name":"x"}"#.to_string()]);

        assert!(parse_status("not json").is_err());
    }

    #[test]
    fn adopt_json_parses_and_a_bare_failure_says_why() {
        let out = KitOutput {
            code: Some(1),
            stdout: r#"{"repo": "/r", "status": "skipped", "reason": "mid-rebase", "detail": "a rebase is in progress"}"#.into(),
            stderr: "kit jj adopt: /r: mid-rebase".into(),
        };
        let a = parse_adopt(&out).unwrap();
        assert_eq!((a.status.as_str(), a.reason.as_deref()), ("skipped", Some("mid-rebase")));
        let ok = KitOutput { code: Some(0), stdout: r#"{"repo": "/r", "status": "adopted", "reason": null, "detail": "trunk() = main"}"#.into(), stderr: String::new() };
        assert_eq!(parse_adopt(&ok).unwrap().reason, None);
        let usage = KitOutput { code: Some(2), stdout: String::new(), stderr: "kit jj adopt: usage: …".into() };
        assert_eq!(parse_adopt(&usage).unwrap_err(), "kit jj adopt: usage: …");
    }

    #[test]
    fn installed_json_and_version_parse() {
        let i = parse_installed(r#"{"version": 1, "profiles": ["generic", "ops"], "updated": "2026-12-13T10:00:00-0600", "items": {}}"#);
        assert_eq!(i.profiles, ["generic", "ops"]);
        assert_eq!(i.updated.as_deref(), Some("2026-12-13T10:00:00-0600"));
        assert_eq!(parse_installed("{broken"), Installed::default());
        assert_eq!(parse_installed(r#"{"profiles": null}"#).profiles, Vec::<String>::new());
        assert_eq!(parse_version("kit 26.12.11\n").as_deref(), Some("26.12.11"));
        assert_eq!(parse_version(""), None);
    }

    #[test]
    fn the_fake_kit_runs_in_a_temp_home() {
        let t = tempfile::tempdir().unwrap();
        let home = t.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let bin = fake_kit(t.path());
        let env = env_for(&home);

        let info = info_for(Ok(bin.clone()), &home, &env);
        assert_eq!(info.version.as_deref(), Some("26.12.11"));
        assert!(info.installed.profiles.is_empty());

        set_enabled(&bin, &home, &env, true).unwrap();
        assert_eq!(read_installed(&home).profiles, ["generic"]);
        set_enabled(&bin, &home, &env, false).unwrap();
        assert!(read_installed(&home).profiles.is_empty());

        let st = status_for(&bin, t.path(), &env).unwrap().unwrap();
        assert_eq!(st.main.unwrap().failed, ["cargo test"]);
        assert!(st.worktrees[0].dirty);

        let a = adopt_for(&bin, t.path(), &env).unwrap();
        assert_eq!(a.reason.as_deref(), Some("no-jj"));

        let calls = std::fs::read_to_string(t.path().join("bin/calls")).unwrap();
        let home_s = home.display().to_string();
        assert!(calls.lines().all(|l| l.starts_with(&format!("{home_s}|"))), "every run saw the temp HOME: {calls}");
        assert!(calls.contains("|install --profile generic"));
        assert!(calls.contains("|uninstall --profile generic"));
        assert!(calls.contains("|jj adopt --json "));
    }

    #[test]
    fn an_ops_install_is_never_touched() {
        let t = tempfile::tempdir().unwrap();
        let home = t.path().join("home");
        std::fs::create_dir_all(home.join(".config/devkit")).unwrap();
        let installed = r#"{"profiles": ["generic", "ops"]}"#;
        std::fs::write(installed_path(&home), installed).unwrap();
        let bin = fake_kit(t.path());
        let err = set_enabled(&bin, &home, &env_for(&home), false).unwrap_err();
        assert!(err.contains("your own kit install"), "{err}");
        assert_eq!(std::fs::read_to_string(installed_path(&home)).unwrap(), installed);
        assert!(!t.path().join("bin/calls").exists(), "kit never ran");
    }

    #[test]
    fn failures_and_overruns_come_back_as_words() {
        let t = tempfile::tempdir().unwrap();
        let bin = fake_kit(t.path());
        let env = env_for(t.path());
        let out = run(&bin, &["fail"], &env, None, STATUS_LIMIT).unwrap();
        assert_eq!(out.code, Some(3));
        assert_eq!(out.why(), "one\nboom");
        let slow = run(&bin, &["slow"], &env, None, Duration::from_millis(200)).unwrap();
        assert_eq!(slow.code, None);
        assert_eq!(slow.why(), "kit took too long and was stopped");
    }
}
