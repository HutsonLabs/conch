//! Conch's Claude Code mods (claude-mods/ at the repo root) on one host: a
//! Claude Code plugin marketplace named `conch` that Conch ships, registers
//! with the host's Claude Code, and turns on and off from Settings › Claude
//! mods. Shared by the app (its own Mac: src-tauri/src/claude_mods.rs) and
//! conch-server (every host it runs shells on: conch_server::claude_mods), so
//! the mods reach the Claude Code that runs in a pane wherever that pane is.
//!
//! What ships the marketplace is a [`Bundle`]: the app's bundled folder
//! (`Bundle::Dir`), or the copy conch-server carries inside its binary
//! (`Bundle::Embedded`, built from claude-mods/ by conch-server's build.rs).
//!
//! Claude Code reads the marketplace from a stable copy, `~/.conch/claude-mods`
//! ([`crate::app_dir`]), not from the bundle: a translocated or renamed .app,
//! the Flatpak's `/app` the host can't see, or a binary would leave it
//! pointing at nothing. [`sync`], run in the background when the app or the
//! server starts:
//!   1. copies the bundle to the stable dir when it is gone, or when this
//!      build is newer than the one that copied it last (only newer: an app
//!      and a server of different versions on one host would otherwise take
//!      turns replacing it);
//!   2. makes sure Claude Code knows the marketplace, at that dir
//!      (`claude plugin marketplace add`), and after a copy refreshes it
//!      (`claude plugin marketplace update conch`);
//!   3. installs, once per mod, each mod the catalog (`catalog.json`:
//!      `[{name, title, description, defaultEnabled}]`) turns on by default,
//!      and records every mod it has seen in `~/.conch/claude-mods.json`, so
//!      a mod the user turned off is never turned back on, and one added by
//!      a later release still gets its first install;
//!   4. turns back on what a sync without kit had turned off.
//!
//! The mods need kit on the host: with none, the sync does no more than turn
//! off the mods that are on, remembering which.
//!
//! One owner per host: whoever runs Conch's shells there (the app on its own
//! Mac, conch-server's daemon on a remote host) runs the sync. Where both run
//! on one machine, a lock file beside the state (`~/.conch/claude-mods.lock`)
//! makes them take turns, so each `claude plugin` write and each state write
//! is one process's at a time, and the second sync finds nothing to do.
//!
//! It all goes through the `claude` CLI (`claude plugin … --json`), found on
//! the host's login PATH ([`crate::claude_cli::find_claude`]); with no
//! `claude`, nothing runs. The one setting written directly is the agent
//! view's switch ([`set_agent_view`]), which the CLI has no command for.
//! Settings' two commands, `claude_mods_list` and
//! `claude_mods_set`, answer the same [`ModsState`] from [`list`] and [`set`].

use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::CoreError;

/// The marketplace's name, in Claude Code's `<plugin>@conch` ids.
pub const MARKETPLACE: &str = "conch";
/// The bundled dir's name, and the stable copy's under the app dir.
pub const DIR: &str = "claude-mods";
/// What the sync records, under the app dir.
const STATE: &str = "claude-mods.json";
/// The lock the app and a server on one host take turns with, under the app dir.
const LOCK: &str = "claude-mods.lock";
/// How long one `claude plugin` command may take (an install copies the
/// plugin into Claude Code's cache).
const LIMIT: Duration = Duration::from_secs(60);

/// One `claude …` at a time from this process: the launch sync and a switch
/// in Settings both write Claude Code's settings. (Other processes: the
/// lock file, [`HostLock`].)
static ONE: Mutex<()> = Mutex::new(());

/// Whether anything changed Claude Code's mods since this process started: a
/// running session picks it up after `/reload-plugins` or a restart.
static CHANGED: AtomicBool = AtomicBool::new(false);

// --- where things are ------------------------------------------------------------

/// A bundle's files, as conch-server's build.rs embeds them: paths relative to
/// the marketplace's root, `/`-separated, sorted.
pub type Files = &'static [(&'static str, &'static [u8])];

/// What ships the marketplace on this host.
#[derive(Debug, Clone)]
pub enum Bundle {
    /// A folder on disk: the app's bundled `claude-mods`, or a checkout's.
    Dir(PathBuf),
    /// The files conch-server carries in its binary.
    Embedded(Files),
}

impl Bundle {
    /// Whether it is a marketplace at all (`.claude-plugin/marketplace.json`).
    pub fn is_marketplace(&self) -> bool {
        match self {
            Bundle::Dir(d) => is_marketplace(d),
            Bundle::Embedded(files) => files.iter().any(|(p, _)| *p == ".claude-plugin/marketplace.json"),
        }
    }

    /// Its catalog; empty when it has none or it doesn't parse.
    pub fn catalog(&self) -> Vec<CatalogEntry> {
        match self {
            Bundle::Dir(d) => read_catalog(d),
            Bundle::Embedded(files) => {
                files.iter().find(|(p, _)| *p == "catalog.json").map(|(_, b)| parse_catalog(b)).unwrap_or_default()
            }
        }
    }

    /// Write its files into `to`, a fresh dir.
    fn write_into(&self, to: &Path) -> std::io::Result<()> {
        match self {
            Bundle::Dir(d) => copy_dir(d, to),
            Bundle::Embedded(files) => {
                std::fs::create_dir_all(to)?;
                for (rel, bytes) in files.iter() {
                    let rel = Path::new(rel);
                    if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
                        return Err(std::io::Error::other(format!("not a relative path: {}", rel.display())));
                    }
                    let dest = to.join(rel);
                    if let Some(parent) = dest.parent() {
                        std::fs::create_dir_all(parent)?;
                    }
                    std::fs::write(dest, bytes)?;
                }
                Ok(())
            }
        }
    }
}

/// A marketplace dir: one with `.claude-plugin/marketplace.json`.
pub fn is_marketplace(dir: &Path) -> bool {
    dir.join(".claude-plugin/marketplace.json").is_file()
}

/// The stable copy Claude Code reads, for `home`.
pub fn stable_dir(home: &Path) -> PathBuf {
    crate::app_dir::under(home).join(DIR)
}

fn state_path(home: &Path) -> PathBuf {
    crate::app_dir::under(home).join(STATE)
}

// --- what Conch keeps ------------------------------------------------------------

/// `~/.conch/claude-mods.json`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct State {
    /// The Conch version that last copied the marketplace.
    #[serde(default)]
    pub version: Option<String>,
    /// Every mod a sync or a switch has dealt with: never installed or
    /// enabled again by a sync.
    #[serde(default)]
    pub seen: BTreeSet<String>,
    /// The ones a sync installed on first sight (defaultEnabled), for the
    /// record.
    #[serde(default)]
    pub first_installed: BTreeSet<String>,
    /// The mods that were on when a sync turned them off for want of kit:
    /// turned back on when kit is.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub without_kit: BTreeSet<String>,
}

pub fn read_state(home: &Path) -> State {
    std::fs::read_to_string(state_path(home)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn write_state(home: &Path, st: &State) -> Result<(), String> {
    let path = state_path(home);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    let text = serde_json::to_string_pretty(st).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text + "\n").and_then(|_| std::fs::rename(&tmp, &path)).map_err(|e| format!("{}: {e}", path.display()))
}

/// One catalog entry (`catalog.json`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    pub name: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub default_enabled: bool,
}

/// `dir`'s catalog; empty when it has none or it doesn't parse.
pub fn read_catalog(dir: &Path) -> Vec<CatalogEntry> {
    std::fs::read(dir.join("catalog.json")).map(|b| parse_catalog(&b)).unwrap_or_default()
}

fn parse_catalog(bytes: &[u8]) -> Vec<CatalogEntry> {
    serde_json::from_slice::<Vec<CatalogEntry>>(bytes).unwrap_or_default().into_iter().filter(|e| valid_name(&e.name)).collect()
}

/// A plugin name as a `claude` argument: plain, nothing a flag or a path.
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

/// Whether version `a` is newer than `b`: Conch's `YYMMDD.HHMM.N` (or any
/// dotted numbers) compared part by part; anything else is newer when it
/// differs, as the copy rule was before versions were compared.
pub fn newer(a: &str, b: &str) -> bool {
    let parts = |s: &str| s.split('.').map(|p| p.parse::<u64>().ok()).collect::<Option<Vec<u64>>>();
    match (parts(a), parts(b)) {
        (Some(x), Some(y)) => x > y,
        _ => a != b,
    }
}

/// Copy `bundle` over `to`: into a fresh sibling first, then swapped in, so
/// Claude Code never reads half a marketplace. Every mod in the copy carries
/// `version`, the Conch build's own ([`stamp_versions`]).
pub fn copy_marketplace(bundle: &Bundle, to: &Path, version: &str) -> Result<(), String> {
    let parent = to.parent().ok_or("no parent dir")?;
    std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    let tmp = parent.join(format!(".{DIR}.new-{}", std::process::id()));
    let old = parent.join(format!(".{DIR}.old-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    bundle.write_into(&tmp).map_err(|e| format!("copying the Claude mods: {e}"))?;
    stamp_versions(&tmp, version)?;
    let _ = std::fs::remove_dir_all(&old);
    if to.exists() {
        std::fs::rename(to, &old).map_err(|e| format!("{}: {e}", to.display()))?;
    }
    std::fs::rename(&tmp, to).map_err(|e| format!("{}: {e}", to.display()))?;
    let _ = std::fs::remove_dir_all(&old);
    Ok(())
}

/// Give every mod of the marketplace at `dir` the version `version`: each
/// `plugins/*/.claude-plugin/plugin.json`, and each entry of
/// `.claude-plugin/marketplace.json`. The mods ship with Conch and change
/// with it, so `claude plugin list` names the Conch release a mod came
/// from, and a Conch update is a mod update to Claude Code too (a mod
/// whose version never moved stayed at its first copy in Claude Code's
/// cache wherever it read one).
pub fn stamp_versions(dir: &Path, version: &str) -> Result<(), String> {
    let stamp = |path: &Path, edit: &dyn Fn(&mut Value)| -> Result<(), String> {
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let mut doc: Value = serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))?;
        edit(&mut doc);
        let out = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())? + "\n";
        std::fs::write(path, out).map_err(|e| format!("{}: {e}", path.display()))
    };
    let v = Value::String(version.to_string());
    let market = dir.join(".claude-plugin/marketplace.json");
    if market.is_file() {
        stamp(&market, &|doc| {
            for p in doc.get_mut("plugins").and_then(Value::as_array_mut).into_iter().flatten() {
                if let Some(o) = p.as_object_mut() {
                    o.insert("version".into(), v.clone());
                }
            }
        })?;
    }
    let Ok(plugins) = std::fs::read_dir(dir.join("plugins")) else { return Ok(()) };
    for entry in plugins.flatten() {
        let manifest = entry.path().join(".claude-plugin/plugin.json");
        if manifest.is_file() {
            stamp(&manifest, &|doc| {
                if let Some(o) = doc.as_object_mut() {
                    o.insert("version".into(), v.clone());
                }
            })?;
        }
    }
    Ok(())
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let dest = to.join(entry.file_name());
        if ty.is_dir() {
            copy_dir(&entry.path(), &dest)?;
        } else if ty.is_file() {
            std::fs::copy(entry.path(), &dest)?;
        } else if ty.is_symlink() {
            // Followed: the copy must stand on its own.
            let target = std::fs::canonicalize(entry.path())?;
            if target.is_dir() {
                copy_dir(&target, &dest)?;
            } else {
                std::fs::copy(&target, &dest)?;
            }
        }
    }
    Ok(())
}

/// This host's turn at the mods: the in-process mutex, then the lock file
/// another Conch process on this host (an app beside a server) waits on.
pub(crate) struct HostLock {
    _file: Option<std::fs::File>,
    _one: std::sync::MutexGuard<'static, ()>,
}

pub(crate) fn host_lock(home: &Path) -> HostLock {
    let one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let dir = crate::app_dir::under(home);
    let _ = std::fs::create_dir_all(&dir);
    // A lock that can't be had (a read-only home) doesn't stop the sync:
    // it only keeps two processes from interleaving.
    let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(dir.join(LOCK)).ok();
    if let Some(f) = &file {
        // SAFETY: flock(2) on a descriptor we own; released when it closes.
        unsafe { libc::flock(std::os::unix::io::AsRawFd::as_raw_fd(f), libc::LOCK_EX) };
    }
    HostLock { _file: file, _one: one }
}

// --- the claude CLI ---------------------------------------------------------------

/// A finished command.
#[derive(Debug, Clone)]
pub struct Output {
    /// None: it ran past its limit and was killed.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Run `bin args` with `env` (and nothing of Claude Code's own session: a
/// Conch started from a Claude pane is not that session), stopped after
/// `limit`. On the host ([`crate::toolpath::wrap`]: through flatpak-spawn in
/// the Flatpak).
pub fn run(bin: &Path, args: &[&str], env: &[(String, String)], cwd: Option<&Path>, limit: Duration) -> Result<Output, String> {
    let mut cmd = Command::new(bin);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for (k, v) in env {
        cmd.env(k, v);
    }
    cmd.env_remove("CLAUDECODE").env_remove("CLAUDE_PROJECT_DIR");
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    let mut child = crate::toolpath::wrap(cmd).spawn().map_err(|e| format!("{}: {e}", bin.display()))?;
    let pid = child.id();
    let drain = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut p) = pipe {
                let _ = p.read_to_end(&mut buf);
            }
            buf
        })
    };
    let out_t = drain(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let err_t = drain(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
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
    let status = waiter.join().map_err(|_| "waiter panicked")?.map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out_t.join().unwrap_or_default()).into_owned();
    let stderr = String::from_utf8_lossy(&err_t.join().unwrap_or_default()).into_owned();
    Ok(Output { code: status.code(), stdout, stderr })
}

/// What one run of the mods code works with: the seams the tests replace.
#[derive(Debug, Clone)]
pub struct Ctx {
    pub home: PathBuf,
    /// The `claude` binary, None when it isn't installed.
    pub claude: Option<PathBuf>,
    /// The bundled marketplace, None when this build has none.
    pub bundled: Option<Bundle>,
    /// This build's version.
    pub version: String,
    /// The environment `claude` runs with (the login PATH, HOME).
    pub env: Vec<(String, String)>,
}

impl Ctx {
    /// This host, now: `$HOME`, `claude` on the login PATH, the login
    /// shell's tool environment. None without a HOME.
    pub fn on_host(bundled: Option<Bundle>, version: &str) -> Option<Ctx> {
        let home = std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from)?;
        let host = crate::toolpath::env();
        let mut env = host.vars.clone();
        if !env.iter().any(|(k, _)| k == "PATH") {
            env.push(("PATH".into(), host.path()));
        }
        if !env.iter().any(|(k, _)| k == "HOME") {
            env.push(("HOME".into(), home.to_string_lossy().into_owned()));
        }
        Some(Ctx { claude: crate::claude_cli::find_claude(), home, bundled, version: version.into(), env })
    }

    fn claude(&self, args: &[&str]) -> Result<Output, String> {
        let bin = self.claude.as_deref().ok_or("Claude Code isn't installed")?;
        run(bin, args, &self.env, Some(&self.home), LIMIT)
    }

    /// `claude <args> --json`: the result line, or why it failed. A command
    /// whose goal was already met (enable an enabled plugin) is a success.
    fn claude_json(&self, args: &[&str]) -> Result<Value, String> {
        let mut argv = args.to_vec();
        argv.push("--json");
        let out = self.claude(&argv)?;
        let last = out.stdout.lines().rev().find_map(|l| serde_json::from_str::<Value>(l.trim()).ok());
        let ok = out.code == Some(0) || last.as_ref().is_some_and(|v| v["alreadyInGoalState"] == true);
        if ok {
            return Ok(last.unwrap_or(Value::Null));
        }
        let msg = last
            .as_ref()
            .and_then(|v| v["message"].as_str().map(str::to_string))
            .or_else(|| out.stderr.lines().rev().find(|l| !l.trim().is_empty()).map(str::to_string))
            .unwrap_or_else(|| match out.code {
                Some(c) => format!("exited {c}"),
                None => "took too long and was stopped".into(),
            });
        Err(format!("claude {}: {msg}", args.join(" ")))
    }

    /// `claude plugin … --json` that prints one JSON document (a list).
    fn claude_doc(&self, args: &[&str]) -> Result<Value, String> {
        let mut argv = args.to_vec();
        argv.push("--json");
        let out = self.claude(&argv)?;
        if out.code != Some(0) {
            let why = out.stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("failed").to_string();
            return Err(format!("claude {}: {why}", args.join(" ")));
        }
        serde_json::from_str(out.stdout.trim()).map_err(|e| format!("claude {}: {e}", args.join(" ")))
    }

    /// Where Claude Code has the `conch` marketplace, if it has it.
    fn marketplace_path(&self) -> Result<Option<String>, String> {
        let list = self.claude_doc(&["plugin", "marketplace", "list"])?;
        Ok(list.as_array().into_iter().flatten().find(|m| m["name"] == MARKETPLACE).map(|m| {
            m["path"].as_str().or_else(|| m["installLocation"].as_str()).unwrap_or_default().to_string()
        }))
    }

    /// Claude Code's installed `@conch` plugins: name → enabled.
    fn installed(&self) -> Result<BTreeMap<String, bool>, String> {
        let list = self.claude_doc(&["plugin", "list"])?;
        let rows = list.get("installed").unwrap_or(&list);
        Ok(rows
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| {
                let (name, mk) = p["id"].as_str()?.rsplit_once('@')?;
                (mk == MARKETPLACE).then(|| (name.to_string(), p["enabled"].as_bool().unwrap_or(false)))
            })
            .collect())
    }

    fn version_of_claude(&self) -> Option<String> {
        let out = self.claude(&["--version"]).ok()?;
        (out.code == Some(0)).then(|| out.stdout.split_whitespace().next().unwrap_or("").to_string()).filter(|v| !v.is_empty())
    }
}

// --- the sync ---------------------------------------------------------------------

/// What a sync did.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Synced {
    /// Skipped: no `claude`, no bundled marketplace, or no telling whether
    /// kit is installed.
    pub skipped: Option<&'static str>,
    pub copied: bool,
    pub added: bool,
    pub updated: bool,
    pub installed: Vec<String>,
    /// Turned off: kit isn't installed.
    pub turned_off: Vec<String>,
    /// Turned back on: kit is again.
    pub turned_on: Vec<String>,
}

impl Synced {
    /// Whether it changed anything.
    pub fn changed(&self) -> bool {
        self.copied
            || self.added
            || self.updated
            || !(self.installed.is_empty() && self.turned_off.is_empty() && self.turned_on.is_empty())
    }
}

/// The sync (see the module docs). Idempotent: a second run with nothing
/// new runs only the two listings.
///
/// The mods need kit ([`crate::kit_refresh::known`]). A host without it has
/// nothing registered or installed, and the mods that are on are turned off
/// and remembered, to be turned back on by the first sync after kit is
/// installed. Where kit's record can't be read, everything is left as it is.
pub fn sync(ctx: &Ctx) -> Result<Synced, String> {
    let mut did = Synced::default();
    if ctx.claude.is_none() {
        did.skipped = Some("no claude");
        return Ok(did);
    }
    match crate::kit_refresh::known(&ctx.home) {
        Some(true) => {}
        Some(false) => return turn_off_without_kit(ctx),
        None => {
            did.skipped = Some("kit's record can't be read");
            return Ok(did);
        }
    }
    let Some(bundled) = ctx.bundled.as_ref().filter(|b| b.is_marketplace()) else {
        did.skipped = Some("no bundled marketplace");
        return Ok(did);
    };
    let _lock = host_lock(&ctx.home);
    let dir = stable_dir(&ctx.home);
    let mut st = read_state(&ctx.home);
    if !is_marketplace(&dir) || st.version.as_deref().is_none_or(|v| newer(&ctx.version, v)) {
        copy_marketplace(bundled, &dir, &ctx.version)?;
        st.version = Some(ctx.version.clone());
        write_state(&ctx.home, &st)?;
        did.copied = true;
    }
    let dir_s = dir.to_string_lossy().into_owned();
    match ctx.marketplace_path()? {
        Some(p) if Path::new(&p) == dir => {
            if did.copied {
                ctx.claude_json(&["plugin", "marketplace", "update", MARKETPLACE])?;
                did.updated = true;
            }
        }
        // Not known, or known at another path (an older copy, a dev
        // checkout): add points it here.
        _ => {
            ctx.claude_json(&["plugin", "marketplace", "add", &dir_s])?;
            did.added = true;
        }
    }
    let installed = ctx.installed()?;
    for m in read_catalog(&dir) {
        if st.seen.contains(&m.name) {
            continue;
        }
        if m.default_enabled && !installed.contains_key(&m.name) {
            ctx.claude_json(&["plugin", "install", &format!("{}@{MARKETPLACE}", m.name)])?;
            st.first_installed.insert(m.name.clone());
            did.installed.push(m.name.clone());
        }
        st.seen.insert(m.name);
        write_state(&ctx.home, &st)?;
    }
    // What a sync without kit turned off, but for a mod uninstalled since.
    // One that fails stays remembered for the next sync.
    let mut failed = None;
    for name in st.without_kit.clone() {
        if installed.get(&name) == Some(&false) {
            if let Err(e) = ctx.claude_json(&["plugin", "enable", &format!("{name}@{MARKETPLACE}")]) {
                failed = Some(e);
                continue;
            }
            did.turned_on.push(name.clone());
        }
        st.without_kit.remove(&name);
        write_state(&ctx.home, &st)?;
    }
    if did.changed() {
        CHANGED.store(true, Ordering::Relaxed);
    }
    failed.map_or(Ok(did), Err)
}

/// The sync on a host without kit: every `@conch` mod that is on goes off,
/// remembered first, so one cut short loses nothing. A host with none on is
/// left untouched.
fn turn_off_without_kit(ctx: &Ctx) -> Result<Synced, String> {
    let mut did = Synced::default();
    let _lock = host_lock(&ctx.home);
    // Kit may have come while this waited its turn.
    if crate::kit_refresh::known(&ctx.home) != Some(false) {
        did.skipped = Some("kit was just installed");
        return Ok(did);
    }
    let on: Vec<String> = ctx.installed()?.into_iter().filter(|(n, on)| *on && valid_name(n)).map(|(n, _)| n).collect();
    if on.is_empty() {
        did.skipped = Some("no kit");
        return Ok(did);
    }
    let mut st = read_state(&ctx.home);
    st.without_kit.extend(on.iter().cloned());
    write_state(&ctx.home, &st)?;
    let mut failed = None;
    for name in on {
        match ctx.claude_json(&["plugin", "disable", &format!("{name}@{MARKETPLACE}")]) {
            Ok(_) => did.turned_off.push(name),
            Err(e) => failed = Some(e),
        }
    }
    if did.changed() {
        CHANGED.store(true, Ordering::Relaxed);
    }
    failed.map_or(Ok(did), Err)
}

// --- Settings › Claude mods ------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ClaudeInfo {
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModRow {
    pub name: String,
    pub title: String,
    pub description: String,
    pub default_enabled: bool,
    pub enabled: bool,
    pub installed: bool,
}

/// What Settings › Claude mods shows: `claude_mods_list`'s and
/// `claude_mods_set`'s answer.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ModsState {
    pub claude: ClaudeInfo,
    /// The stable copy Claude Code reads.
    pub dir: String,
    /// Whether this build ships the mods.
    pub bundled: bool,
    /// Something changed since this process started: running sessions pick
    /// it up after `/reload-plugins` or a restart.
    pub reload: bool,
    /// Whether kit, which the mods need, is installed; null when that can't
    /// be told, missing from an older conch-server.
    pub kit: Option<bool>,
    pub mods: Vec<ModRow>,
    /// `claude agents` on this host; an older conch-server says nothing.
    #[serde(rename = "agentView")]
    pub agent_view: AgentView,
    pub error: Option<String>,
}

/// Whether Claude Code's agent view (`claude agents`) is off on a host.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct AgentView {
    pub off: bool,
    /// What sets it, where that isn't the person's own settings file: no
    /// switch of ours changes it.
    pub elsewhere: Option<String>,
}

impl ModsState {
    /// The state when there is no host to ask (no HOME).
    pub fn unavailable(why: &str) -> ModsState {
        ModsState {
            claude: ClaudeInfo::default(),
            dir: String::new(),
            bundled: false,
            reload: false,
            kit: None,
            mods: vec![],
            agent_view: AgentView::default(),
            error: Some(why.into()),
        }
    }
}

/// The state for `ctx`, with `error` (a failed switch) if any.
pub fn list(ctx: &Ctx, error: Option<String>) -> ModsState {
    let dir = stable_dir(&ctx.home);
    let claude = ClaudeInfo {
        installed: ctx.claude.is_some(),
        path: ctx.claude.as_ref().map(|p| p.display().to_string()),
        version: ctx.claude.as_ref().and_then(|_| ctx.version_of_claude()),
    };
    // The stable copy's catalog, else the bundle's (before the first sync).
    let mut catalog = read_catalog(&dir);
    if catalog.is_empty() {
        if let Some(b) = &ctx.bundled {
            catalog = b.catalog();
        }
    }
    let (installed, list_error) = if ctx.claude.is_some() {
        match ctx.installed() {
            Ok(i) => (i, None),
            Err(e) => (Default::default(), Some(e)),
        }
    } else {
        (Default::default(), None)
    };
    let mods = catalog
        .into_iter()
        .map(|m| ModRow {
            enabled: installed.get(&m.name).copied().unwrap_or(false),
            installed: installed.contains_key(&m.name),
            name: m.name,
            title: m.title,
            description: m.description,
            default_enabled: m.default_enabled,
        })
        .collect();
    ModsState {
        claude,
        dir: dir.display().to_string(),
        bundled: ctx.bundled.as_ref().is_some_and(Bundle::is_marketplace),
        reload: CHANGED.load(Ordering::Relaxed),
        kit: crate::kit_refresh::known(&ctx.home),
        mods,
        agent_view: agent_view(ctx, Path::new(MANAGED)),
        error: error.or(list_error),
    }
}

/// Turn mod `name` on (installing it first if it isn't) or off, through
/// Claude Code, and remember it as seen so a sync leaves it be. On needs kit.
pub fn set(ctx: &Ctx, name: &str, enabled: bool) -> Result<(), String> {
    if ctx.claude.is_none() {
        return Err("Claude Code isn't installed".into());
    }
    let dir = stable_dir(&ctx.home);
    let known = read_catalog(&dir).into_iter().chain(ctx.bundled.iter().flat_map(Bundle::catalog)).any(|m| m.name == name);
    if !known || !valid_name(name) {
        return Err(format!("no Claude mod named {name}"));
    }
    if enabled {
        match crate::kit_refresh::known(&ctx.home) {
            Some(true) => {}
            Some(false) => return Err("the mods need kit, which isn't set up on this host".into()),
            None => return Err("the mods need kit, and its record (~/.config/devkit/installed.json) can't be read".into()),
        }
    }
    let lock = host_lock(&ctx.home);
    let id = format!("{name}@{MARKETPLACE}");
    if enabled && !ctx.installed()?.contains_key(name) {
        if ctx.marketplace_path()?.is_none_or(|p| Path::new(&p) != dir) {
            drop(lock);
            if let Some(why) = sync(ctx)?.skipped {
                return Err(format!("can't register the Claude mods: {why}"));
            }
            return set(ctx, name, enabled);
        }
        ctx.claude_json(&["plugin", "install", &id])?;
    } else {
        ctx.claude_json(&["plugin", if enabled { "enable" } else { "disable" }, &id])?;
    }
    let mut st = read_state(&ctx.home);
    st.seen.insert(name.to_string());
    // The person's own word now, not kit's.
    st.without_kit.remove(name);
    write_state(&ctx.home, &st)?;
    CHANGED.store(true, Ordering::Relaxed);
    Ok(())
}

// --- the agent view --------------------------------------------------------------------

/// Claude Code's setting that turns `claude agents` off, and the variable
/// that does the same
/// (https://code.claude.com/docs/en/agent-view.md#turn-off-agent-view).
const AGENT_VIEW_KEY: &str = "disableAgentView";
const AGENT_VIEW_VAR: &str = "CLAUDE_CODE_DISABLE_AGENT_VIEW";

/// Where an administrator's Claude Code settings are.
#[cfg(target_os = "macos")]
const MANAGED: &str = "/Library/Application Support/ClaudeCode";
#[cfg(not(target_os = "macos"))]
const MANAGED: &str = "/etc/claude-code";

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// Whether the agent view is off for `ctx`, and what says so: `managed`'s
/// settings, then the variable (the login shell's, or the settings' `env`),
/// then the person's settings, which alone the switch writes.
fn agent_view(ctx: &Ctx, managed: &Path) -> AgentView {
    let mut files = vec![managed.join("managed-settings.json")];
    let mut more: Vec<PathBuf> =
        std::fs::read_dir(managed.join("managed-settings.d")).into_iter().flatten().flatten().map(|e| e.path()).collect();
    more.sort();
    files.extend(more.into_iter().filter(|p| p.extension().is_some_and(|x| x == "json")));
    // The last one that says anything holds.
    let by_admin = files.iter().rev().find_map(|p| read_json(p)?.get(AGENT_VIEW_KEY)?.as_bool());
    if let Some(off) = by_admin {
        return AgentView { off, elsewhere: Some("this host's managed Claude Code settings".into()) };
    }
    let own = read_json(&ctx.home.join(".claude/settings.json")).unwrap_or_default();
    let set = |v: &str| !matches!(v.trim().to_ascii_lowercase().as_str(), "" | "0" | "false" | "no" | "off");
    let in_env = ctx.env.iter().any(|(k, v)| k == AGENT_VIEW_VAR && set(v));
    if in_env || own["env"][AGENT_VIEW_VAR].as_str().is_some_and(set) {
        return AgentView { off: true, elsewhere: Some(AGENT_VIEW_VAR.into()) };
    }
    AgentView { off: own[AGENT_VIEW_KEY] == true, elsewhere: None }
}

/// `text` (settings.json) with the agent view off, or on, which is Claude
/// Code's default, so the key goes; None when it already is so.
fn settings_with_agent_view(text: &str, off: bool) -> Result<Option<String>, CoreError> {
    let refuse = |why: String| CoreError::Refused(format!("refusing to modify ~/.claude/settings.json: {why}"));
    let mut root: Value = if text.trim().is_empty() {
        Value::Object(Default::default())
    } else {
        serde_json::from_str(text).map_err(|e| refuse(format!("existing content is not valid JSON ({e})")))?
    };
    let obj = root.as_object_mut().ok_or_else(|| refuse("top level is not a JSON object".into()))?;
    if (obj.get(AGENT_VIEW_KEY) == Some(&Value::Bool(true))) == off {
        return Ok(None);
    }
    if off {
        obj.insert(AGENT_VIEW_KEY.into(), Value::Bool(true));
    } else {
        obj.remove(AGENT_VIEW_KEY);
    }
    serde_json::to_string_pretty(&root).map(|t| Some(t + "\n")).map_err(|e| CoreError::Io(e.to_string()))
}

/// Turn the agent view off or back on in the person's own settings.
fn set_agent_view(ctx: &Ctx, off: bool, managed: &Path) -> Result<(), String> {
    if ctx.claude.is_none() {
        return Err("Claude Code isn't installed".into());
    }
    if let Some(by) = agent_view(ctx, managed).elsewhere {
        return Err(format!("Claude's agent view is set by {by}"));
    }
    crate::json_edit::edit_json_file(&ctx.home.join(".claude/settings.json"), off, |text| settings_with_agent_view(text, off))
        .map_err(|e| e.to_string())
}

/// `claude_agent_view_set`: the switch, then the state.
pub fn agent_view_set_cmd(ctx: Option<&Ctx>, off: bool) -> ModsState {
    let Some(ctx) = ctx else { return list_cmd(None) };
    let error = set_agent_view(ctx, off, Path::new(MANAGED)).err();
    list(ctx, error)
}

/// `claude_mods_list` for `ctx` (None: no HOME).
pub fn list_cmd(ctx: Option<&Ctx>) -> ModsState {
    match ctx {
        Some(ctx) => list(ctx, None),
        None => ModsState::unavailable("no HOME"),
    }
}

/// `claude_mods_set`: the switch, then the state (its `error` says why a
/// switch failed).
pub fn set_cmd(ctx: Option<&Ctx>, name: &str, enabled: bool) -> ModsState {
    let Some(ctx) = ctx else { return list_cmd(None) };
    let error = set(ctx, name, enabled).err();
    list(ctx, error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// A fake `claude` on PATH: `claude plugin …` as Claude Code 2.1.353
    /// answers it, its state in files under `$FAKE`, every call in
    /// `$FAKE/calls.log`. conch-server's tests/claude_mods.rs uses the same one.
    pub const FAKE_CLAUDE: &str = include_str!("../tests/fake_claude.sh");

    #[test]
    fn the_agent_view_switch_writes_one_key_and_leaves_the_rest() {
        let f = Fixture::new();
        let (ctx, admin) = (f.ctx("1.0.0"), f.root.join("managed"));
        let file = ctx.home.join(".claude/settings.json");
        let read = || serde_json::from_str::<Value>(&std::fs::read_to_string(&file).unwrap()).unwrap();
        assert_eq!(agent_view(&ctx, &admin), AgentView::default());
        // On already, and no file: none is made.
        set_agent_view(&ctx, false, &admin).unwrap();
        assert!(!file.exists());

        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let before = serde_json::json!({ "theme": "dark", "hooks": { "Stop": [] }, "env": { "A": "1" } });
        std::fs::write(&file, before.to_string()).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        set_agent_view(&ctx, true, &admin).unwrap();
        let mut want = before.clone();
        want["disableAgentView"] = true.into();
        assert_eq!(read(), want);
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(agent_view(&ctx, &admin), AgentView { off: true, elsewhere: None });
        set_agent_view(&ctx, false, &admin).unwrap();
        assert_eq!(read(), before);

        // A file we can't read as JSON is left as it is.
        std::fs::write(&file, "{ // mine\n}").unwrap();
        assert!(set_agent_view(&ctx, true, &admin).unwrap_err().contains("not valid JSON"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{ // mine\n}");
    }

    #[test]
    fn an_agent_view_set_elsewhere_is_not_ours_to_switch() {
        let f = Fixture::new();
        let (mut ctx, admin) = (f.ctx("1.0.0"), f.root.join("managed"));
        let file = ctx.home.join(".claude/settings.json");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let by_var = AgentView { off: true, elsewhere: Some("CLAUDE_CODE_DISABLE_AGENT_VIEW".into()) };
        std::fs::write(&file, r#"{"env":{"CLAUDE_CODE_DISABLE_AGENT_VIEW":"1"}}"#).unwrap();
        assert_eq!(agent_view(&ctx, &admin), by_var);
        std::fs::write(&file, "{}").unwrap();
        ctx.env.push(("CLAUDE_CODE_DISABLE_AGENT_VIEW".into(), "0".into()));
        assert_eq!(agent_view(&ctx, &admin), AgentView::default());
        ctx.env.last_mut().unwrap().1 = "1".into();
        assert_eq!(agent_view(&ctx, &admin), by_var);
        assert!(set_agent_view(&ctx, false, &admin).unwrap_err().contains("CLAUDE_CODE_DISABLE_AGENT_VIEW"));
        // An administrator's word comes first, whichever it is.
        std::fs::create_dir_all(admin.join("managed-settings.d")).unwrap();
        std::fs::write(admin.join("managed-settings.json"), r#"{"disableAgentView":true}"#).unwrap();
        std::fs::write(admin.join("managed-settings.d/10.json"), r#"{"disableAgentView":false}"#).unwrap();
        let v = agent_view(&ctx, &admin);
        assert!(!v.off && v.elsewhere.unwrap().contains("managed"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{}");
    }

    struct Fixture {
        _tmp: tempfile::TempDir,
        root: PathBuf,
    }

    impl Fixture {
        fn new() -> Fixture {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().to_path_buf();
            for d in ["home", "bin", "fake", "bundle/.claude-plugin", "bundle/plugins/conch-a", "bundle/plugins/conch-b"] {
                std::fs::create_dir_all(root.join(d)).unwrap();
            }
            let claude = root.join("bin/claude");
            std::fs::write(&claude, FAKE_CLAUDE).unwrap();
            std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::write(root.join("bundle/.claude-plugin/marketplace.json"), r#"{"name":"conch","plugins":[]}"#).unwrap();
            std::fs::write(root.join("bundle/plugins/conch-a/hooks.json"), "{}").unwrap();
            Fixture::catalog_at(&root.join("bundle"), &[("conch-a", true), ("conch-b", false)]);
            let f = Fixture { _tmp: tmp, root };
            f.kit(Some(r#"{"profiles": ["generic"]}"#));
            f
        }

        /// kit's installed.json, or none.
        fn kit(&self, record: Option<&str>) {
            let at = self.root.join("home/.config/devkit/installed.json");
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            match record {
                Some(t) => std::fs::write(at, t).unwrap(),
                None => std::fs::remove_file(at).unwrap(),
            }
        }

        fn catalog_at(dir: &Path, mods: &[(&str, bool)]) {
            let cat: Vec<Value> = mods
                .iter()
                .map(|(n, on)| serde_json::json!({"name": n, "title": n.to_uppercase(), "description": format!("{n} does things"), "defaultEnabled": on}))
                .collect();
            std::fs::write(dir.join("catalog.json"), serde_json::to_string(&cat).unwrap()).unwrap();
        }

        /// `claude` as found on the fixture's PATH, the way a login PATH
        /// lookup finds it.
        fn ctx(&self, version: &str) -> Ctx {
            let path = format!("{}:/usr/bin:/bin", self.root.join("bin").display());
            let claude = path.split(':').map(|d| Path::new(d).join("claude")).find(|p| p.is_file());
            Ctx {
                home: self.root.join("home"),
                claude,
                bundled: Some(Bundle::Dir(self.root.join("bundle"))),
                version: version.into(),
                env: vec![
                    ("PATH".into(), path),
                    ("HOME".into(), self.root.join("home").display().to_string()),
                    ("FAKE".into(), self.root.join("fake").display().to_string()),
                ],
            }
        }

        fn calls(&self) -> Vec<String> {
            std::fs::read_to_string(self.root.join("fake/calls.log")).unwrap_or_default().lines().map(str::to_string).collect()
        }

        fn clear_calls(&self) {
            let _ = std::fs::remove_file(self.root.join("fake/calls.log"));
        }

        fn enabled(&self, name: &str) -> Option<bool> {
            std::fs::read_to_string(self.root.join("fake/inst").join(name)).ok().map(|t| t.trim() == "true")
        }
    }

    #[test]
    fn first_sync_copies_adds_and_installs_the_default_mods() {
        let f = Fixture::new();
        let ctx = f.ctx("1.0");
        let did = sync(&ctx).unwrap();
        assert_eq!((did.copied, did.added, did.updated), (true, true, false), "{did:?}");
        assert_eq!(did.installed, vec!["conch-a".to_string()]);
        let dir = stable_dir(&ctx.home);
        assert!(is_marketplace(&dir) && dir.join("plugins/conch-a/hooks.json").is_file(), "copied");
        assert_eq!(std::fs::read_to_string(f.root.join("fake/mk")).unwrap(), dir.display().to_string(), "added at the stable dir");
        assert_eq!(f.enabled("conch-a"), Some(true));
        assert_eq!(f.enabled("conch-b"), None, "a default-off mod isn't installed");
        let st = read_state(&ctx.home);
        assert_eq!(st.version.as_deref(), Some("1.0"));
        assert_eq!(st.seen.iter().map(String::as_str).collect::<Vec<_>>(), ["conch-a", "conch-b"]);
        assert_eq!(st.first_installed.iter().map(String::as_str).collect::<Vec<_>>(), ["conch-a"]);
    }

    #[test]
    fn the_copy_gives_every_mod_conchs_version() {
        let f = Fixture::new();
        let b = f.root.join("bundle");
        std::fs::write(b.join(".claude-plugin/marketplace.json"), r#"{"name":"conch","plugins":[{"name":"conch-a","source":"./plugins/conch-a","version":"0.1.0"},{"name":"conch-b","source":"./plugins/conch-b"}]}"#).unwrap();
        for m in ["conch-a", "conch-b"] {
            std::fs::create_dir_all(b.join("plugins").join(m).join(".claude-plugin")).unwrap();
            std::fs::write(b.join("plugins").join(m).join(".claude-plugin/plugin.json"), format!(r#"{{"name":"{m}","version":"0.1.0","description":"d"}}"#)).unwrap();
        }
        let ctx = f.ctx("261222.711.266");
        sync(&ctx).unwrap();
        let dir = stable_dir(&ctx.home);
        let read = |p: &str| serde_json::from_str::<Value>(&std::fs::read_to_string(dir.join(p)).unwrap()).unwrap();
        for m in ["conch-a", "conch-b"] {
            let doc = read(&format!("plugins/{m}/.claude-plugin/plugin.json"));
            assert_eq!(doc["version"], "261222.711.266", "{m}");
            assert_eq!(doc["name"], m, "the rest of the manifest stays");
        }
        let market = read(".claude-plugin/marketplace.json");
        assert!(market["plugins"].as_array().unwrap().iter().all(|p| p["version"] == "261222.711.266"), "{market}");
        assert_eq!(std::fs::read_to_string(b.join("plugins/conch-a/.claude-plugin/plugin.json")).unwrap().contains("0.1.0"), true, "the bundle itself is untouched");
        // A newer Conch copies again, at its version.
        let ctx2 = f.ctx("261223.1.267");
        assert!(sync(&ctx2).unwrap().copied);
        assert_eq!(read("plugins/conch-a/.claude-plugin/plugin.json")["version"], "261223.1.267");
    }

    #[test]
    fn a_second_sync_only_looks_and_never_undoes_a_disable() {
        let f = Fixture::new();
        let ctx = f.ctx("1.0");
        sync(&ctx).unwrap();
        set(&ctx, "conch-a", false).unwrap();
        assert_eq!(f.enabled("conch-a"), Some(false));
        f.clear_calls();
        let did = sync(&ctx).unwrap();
        assert_eq!(did, Synced::default(), "nothing to do");
        assert_eq!(f.calls(), ["plugin marketplace list --json", "plugin list --json"]);
        assert_eq!(f.enabled("conch-a"), Some(false), "the user's disable stands");

        // An upgrade: copied again and refreshed, the disable still stands,
        // and a mod new in this release gets its first install.
        Fixture::catalog_at(&f.root.join("bundle"), &[("conch-a", true), ("conch-b", false), ("conch-c", true)]);
        f.clear_calls();
        let did = sync(&f.ctx("2.0")).unwrap();
        assert!(did.copied && did.updated && !did.added, "{did:?}");
        assert_eq!(did.installed, vec!["conch-c".to_string()]);
        assert!(f.calls().contains(&"plugin marketplace update conch --json".to_string()), "{:?}", f.calls());
        assert_eq!(f.enabled("conch-a"), Some(false));
        assert_eq!(f.enabled("conch-c"), Some(true));
    }

    #[test]
    fn an_older_build_on_the_same_host_leaves_the_newer_copy_alone() {
        let f = Fixture::new();
        sync(&f.ctx("261220.1605.231")).unwrap();
        let marker = stable_dir(&f.root.join("home")).join("plugins/conch-a/hooks.json");
        std::fs::write(&marker, "newer").unwrap();
        // An older server (or app) beside it: no copy, no flip-flop.
        let did = sync(&f.ctx("261219.900.200")).unwrap();
        assert!(!did.copied && !did.updated, "{did:?}");
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "newer");
        assert_eq!(read_state(&f.root.join("home")).version.as_deref(), Some("261220.1605.231"));
        // A newer one copies.
        assert!(sync(&f.ctx("261221.1.1")).unwrap().copied);
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), "{}");
    }

    #[test]
    fn versions_compare_by_their_numbers() {
        assert!(newer("261220.1605.231", "261220.1605.99"));
        assert!(newer("261221.1.1", "261220.2359.999"));
        assert!(!newer("261220.1605.231", "261220.1605.231"));
        assert!(!newer("1.0", "2.0"));
        assert!(newer("dev", "1.0"), "not numbers: newer when different");
    }

    #[test]
    fn an_embedded_bundle_is_written_out_and_read_like_a_folder() {
        static FILES: Files = &[
            (".claude-plugin/marketplace.json", br#"{"name":"conch","plugins":[]}"#),
            ("catalog.json", br#"[{"name":"conch-a","title":"A","description":"a","defaultEnabled":true},{"name":"--bad"}]"#),
            ("plugins/conch-a/hooks/hooks.json", b"{}"),
        ];
        let b = Bundle::Embedded(FILES);
        assert!(b.is_marketplace());
        assert_eq!(b.catalog().iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["conch-a"], "an invalid name is dropped");
        let f = Fixture::new();
        let mut ctx = f.ctx("1.0");
        ctx.bundled = Some(b);
        let did = sync(&ctx).unwrap();
        assert!(did.copied && did.added, "{did:?}");
        assert_eq!(did.installed, ["conch-a"]);
        let dir = stable_dir(&ctx.home);
        assert_eq!(std::fs::read_to_string(dir.join("plugins/conch-a/hooks/hooks.json")).unwrap(), "{}");

        static EVIL: Files = &[(".claude-plugin/marketplace.json", b"{}"), ("../escape", b"x")];
        let err = copy_marketplace(&Bundle::Embedded(EVIL), &f.root.join("home/x/claude-mods"), "1.0").unwrap_err();
        assert!(err.contains("not a relative path"), "{err}");
        assert!(!f.root.join("home/x/escape").exists());
    }

    #[test]
    fn a_marketplace_known_elsewhere_is_pointed_at_the_stable_dir() {
        let f = Fixture::new();
        std::fs::write(f.root.join("fake/mk"), "/Volumes/Conch/Conch.app/Contents/Resources/claude-mods").unwrap();
        let ctx = f.ctx("1.0");
        let did = sync(&ctx).unwrap();
        assert!(did.added, "{did:?}");
        assert_eq!(std::fs::read_to_string(f.root.join("fake/mk")).unwrap(), stable_dir(&ctx.home).display().to_string());
    }

    #[test]
    fn without_claude_or_a_bundle_nothing_runs() {
        let f = Fixture::new();
        let mut ctx = f.ctx("1.0");
        ctx.claude = None;
        assert_eq!(sync(&ctx).unwrap().skipped, Some("no claude"));
        let st = list(&ctx, None);
        assert!(!st.claude.installed && st.claude.path.is_none());
        assert_eq!(st.mods.len(), 2, "the catalog still shows, from the bundle");
        assert!(st.mods.iter().all(|m| !m.enabled && !m.installed));
        assert!(set(&ctx, "conch-a", true).unwrap_err().contains("isn't installed"));

        let mut ctx = f.ctx("1.0");
        ctx.bundled = None;
        assert_eq!(sync(&ctx).unwrap().skipped, Some("no bundled marketplace"));
        assert!(f.calls().is_empty(), "{:?}", f.calls());
        assert!(!stable_dir(&ctx.home).exists());
    }

    #[test]
    fn list_and_set_answer_the_settings_shape() {
        let f = Fixture::new();
        let ctx = f.ctx("1.0");
        sync(&ctx).unwrap();
        let st = list(&ctx, None);
        assert_eq!(st.claude, ClaudeInfo { installed: true, path: ctx.claude.as_ref().map(|p| p.display().to_string()), version: Some("2.1.353".into()) });
        assert!(st.bundled && st.error.is_none());
        assert_eq!(st.dir, stable_dir(&ctx.home).display().to_string());
        let row = |st: &ModsState, n: &str| st.mods.iter().find(|m| m.name == n).cloned().unwrap();
        assert_eq!(
            row(&st, "conch-a"),
            ModRow { name: "conch-a".into(), title: "CONCH-A".into(), description: "conch-a does things".into(), default_enabled: true, enabled: true, installed: true }
        );
        let b = row(&st, "conch-b");
        assert!(!b.enabled && !b.installed && !b.default_enabled);

        // On installs a mod that isn't; off and on again enable/disable.
        set(&ctx, "conch-b", true).unwrap();
        assert!(f.calls().contains(&"plugin install conch-b@conch --json".to_string()));
        assert!(row(&list(&ctx, None), "conch-b").enabled);
        set(&ctx, "conch-b", false).unwrap();
        set(&ctx, "conch-b", false).unwrap();
        assert_eq!(f.enabled("conch-b"), Some(false), "already off is fine");
        set(&ctx, "conch-b", true).unwrap();
        assert!(f.calls().contains(&"plugin enable conch-b@conch --json".to_string()));
        assert!(list(&ctx, None).reload);

        let json = serde_json::to_value(list(&ctx, None)).unwrap();
        for k in ["claude", "dir", "bundled", "reload", "kit", "mods", "error"] {
            assert!(json.get(k).is_some(), "{k} in {json}");
        }
        for k in ["name", "title", "description", "defaultEnabled", "enabled", "installed"] {
            assert!(json["mods"][0].get(k).is_some(), "{k} in {}", json["mods"][0]);
        }
        for k in ["installed", "path", "version"] {
            assert!(json["claude"].get(k).is_some(), "{k}");
        }
    }

    #[test]
    fn set_refuses_an_unknown_mod_and_reports_a_failed_install() {
        let f = Fixture::new();
        let ctx = f.ctx("1.0");
        sync(&ctx).unwrap();
        f.clear_calls();
        for bad in ["nope", "--help", "../x"] {
            assert!(set(&ctx, bad, true).unwrap_err().contains("no Claude mod"), "{bad}");
        }
        assert!(f.calls().is_empty(), "nothing reached claude: {:?}", f.calls());
        std::fs::write(f.root.join("fake/fail-conch-b"), "").unwrap();
        let err = set(&ctx, "conch-b", true).unwrap_err();
        assert!(err.contains("boom"), "{err}");
        assert_eq!(f.enabled("conch-b"), None, "still not installed");
        let st = set_cmd(Some(&ctx), "conch-b", true);
        assert_eq!(st.error.as_deref(), Some(err.as_str()), "the state carries why");
        assert_eq!(list_cmd(None).error.as_deref(), Some("no HOME"));
    }

    #[test]
    fn set_before_any_sync_registers_the_marketplace_first() {
        let f = Fixture::new();
        let ctx = f.ctx("1.0");
        set(&ctx, "conch-b", true).unwrap();
        assert!(f.root.join("fake/mk").is_file(), "the marketplace was added");
        assert_eq!(f.enabled("conch-b"), Some(true));
        assert_eq!(f.enabled("conch-a"), Some(true), "and the first sync's defaults went in");
    }

    #[test]
    fn a_host_without_kit_gets_nothing() {
        let f = Fixture::new();
        f.kit(None);
        let ctx = f.ctx("1.0");
        assert_eq!(sync(&ctx).unwrap().skipped, Some("no kit"));
        assert_eq!(f.calls(), ["plugin list --json"]);
        assert!(!stable_dir(&ctx.home).exists() && !state_path(&ctx.home).exists());
        assert!(set(&ctx, "conch-b", true).unwrap_err().contains("need kit"));
        let st = list(&ctx, None);
        assert_eq!((st.kit, st.mods.len()), (Some(false), 2), "the catalog still shows");
        // Kit comes: a first sync like any other.
        f.kit(Some(r#"{"profiles": ["generic"]}"#));
        assert_eq!(sync(&ctx).unwrap().installed, ["conch-a"]);
        assert_eq!(list(&ctx, None).kit, Some(true));
    }

    #[test]
    fn the_mods_go_off_with_kit_and_come_back_as_they_were() {
        let f = Fixture::new();
        Fixture::catalog_at(&f.root.join("bundle"), &[("conch-a", true), ("conch-b", true), ("conch-c", true)]);
        let ctx = f.ctx("1.0");
        sync(&ctx).unwrap();
        set(&ctx, "conch-b", false).unwrap();

        f.kit(Some(r#"{"profiles": []}"#));
        assert_eq!(sync(&ctx).unwrap().turned_off, ["conch-a", "conch-c"]);
        assert_eq!((f.enabled("conch-a"), f.enabled("conch-c")), (Some(false), Some(false)));
        // Again, from another process's start: nothing more, nothing forgotten.
        assert_eq!(sync(&ctx).unwrap().skipped, Some("no kit"));
        // One uninstalled meanwhile isn't brought back.
        std::fs::remove_file(f.root.join("fake/inst/conch-c")).unwrap();

        f.kit(Some(r#"{"profiles": ["ops"]}"#));
        let did = sync(&ctx).unwrap();
        assert_eq!((did.turned_on, did.installed), (vec!["conch-a".to_string()], vec![]));
        assert_eq!((f.enabled("conch-a"), f.enabled("conch-b"), f.enabled("conch-c")), (Some(true), Some(false), None));
        assert!(read_state(&ctx.home).without_kit.is_empty());
        // And a disable after that stands.
        set(&ctx, "conch-a", false).unwrap();
        assert_eq!(sync(&ctx).unwrap(), Synced::default());
        assert_eq!(f.enabled("conch-a"), Some(false));
    }

    #[test]
    fn an_unreadable_kit_record_leaves_the_mods_alone() {
        let f = Fixture::new();
        let ctx = f.ctx("1.0");
        sync(&ctx).unwrap();
        f.clear_calls();
        for broken in ["", "{cut", r#"{"profiles": null}"#] {
            f.kit(Some(broken));
            assert!(sync(&ctx).unwrap().skipped.is_some());
            assert_eq!(list(&ctx, None).kit, None);
        }
        assert!(!f.calls().iter().any(|c| c.contains("disable")), "{:?}", f.calls());
        assert_eq!(f.enabled("conch-a"), Some(true));
        assert!(set(&ctx, "conch-b", true).unwrap_err().contains("can't be read"));
        set(&ctx, "conch-a", false).unwrap();
        assert_eq!(f.enabled("conch-a"), Some(false), "off is always the person's to say");
    }

    #[test]
    fn two_processes_take_turns_through_the_lock_file() {
        let f = Fixture::new();
        let home = f.root.join("home");
        let held = host_lock(&home);
        // Another process's view: a second descriptor can't take the lock
        // while this one holds it.
        let other = std::fs::OpenOptions::new().write(true).open(crate::app_dir::under(&home).join(LOCK)).unwrap();
        let fd = std::os::unix::io::AsRawFd::as_raw_fd(&other);
        // SAFETY: flock(2) on a descriptor we own.
        assert_eq!(unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) }, -1, "held");
        drop(held);
        assert_eq!(unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) }, 0, "released");
    }
}
