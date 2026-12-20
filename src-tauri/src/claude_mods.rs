//! Conch's Claude Code mods (claude-mods/ at the repo root): a Claude Code
//! plugin marketplace named `conch` the app ships, registers with the user's
//! Claude Code, and turns on and off from Settings › Claude mods.
//!
//! Where the bundled marketplace is ([`bundled_candidates`]):
//!   - macOS: `Conch.app/Contents/Resources/claude-mods`
//!     (tauri.macos.conf.json `bundle.macOS.files`);
//!   - a deb, rpm or Arch package: `/usr/lib/conch/claude-mods`
//!     (scripts/build-linux.sh), the Flatpak `/app/lib/conch/claude-mods`;
//!   - a dev build: the checkout's `claude-mods/`;
//!   - `CONCH_CLAUDE_MODS`, when set, wins.
//!
//! A dev build without it, or a package from before it shipped, has none,
//! and everything here then quietly does nothing; release readiness
//! (tests/release_readiness.rs) is what insists a release carries it.
//!
//! Claude Code reads the marketplace from a stable copy, `~/.conch/claude-mods`
//! (hut_core::app_dir), not from the bundle: a translocated or renamed .app,
//! or the Flatpak's `/app` the host can't see, would leave it pointing at
//! nothing. Every launch, in the background ([`spawn_sync`], never in the
//! UI's way), [`sync`]:
//!   1. copies the bundled marketplace to the stable dir when the app's
//!      version differs from the one that copied it last (or it is gone);
//!   2. makes sure Claude Code knows the marketplace, at that dir
//!      (`claude plugin marketplace add`), and after a copy refreshes it
//!      (`claude plugin marketplace update conch`);
//!   3. installs, once per mod, each mod the catalog (`catalog.json`:
//!      `[{name, title, description, defaultEnabled}]`) turns on by default,
//!      and records every mod it has seen in `~/.conch/claude-mods.json`, so
//!      a mod the user turned off is never turned back on, and one added by
//!      a later release still gets its first install.
//!
//! It all goes through the `claude` CLI (`claude plugin … --json`), found as
//! the rest of the app finds it (claude.rs); with no `claude`, nothing runs.
//! Settings' two commands, [`claude_mods_list`] and [`claude_mods_set`],
//! answer the same [`ModsState`]; `th web` serves them too
//! (web/dispatch.rs), as does the design site's demo backend
//! (design/app/demo.ts).

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The marketplace's name, in Claude Code's `<plugin>@conch` ids.
pub const MARKETPLACE: &str = "conch";
/// The bundled dir's name, and the stable copy's under the app dir.
pub const DIR: &str = "claude-mods";
/// The Linux packages' place for it, under the prefix `bin/` sits in.
const LINUX_LIB: &str = "lib/conch/claude-mods";
/// What the sync records, under the app dir.
const STATE: &str = "claude-mods.json";
/// The override: a marketplace dir to ship instead of the bundled one.
pub const ENV_DIR: &str = "CONCH_CLAUDE_MODS";
/// How long one `claude plugin` command may take (an install copies the
/// plugin into Claude Code's cache).
const LIMIT: Duration = Duration::from_secs(60);

/// One `claude …` at a time from here: the launch sync and a switch in
/// Settings both write Claude Code's settings.
static ONE: Mutex<()> = Mutex::new(());

/// Whether anything changed Claude Code's mods since the app started: a
/// running session picks it up after `/reload-plugins` or a restart.
static CHANGED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

// --- where things are ------------------------------------------------------------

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

/// A marketplace dir: one with `.claude-plugin/marketplace.json`.
pub fn is_marketplace(dir: &Path) -> bool {
    dir.join(".claude-plugin/marketplace.json").is_file()
}

/// This app's bundled marketplace, if it has one.
pub fn bundled() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os(ENV_DIR).filter(|p| !p.is_empty()) {
        let p = PathBuf::from(p);
        return is_marketplace(&p).then_some(p);
    }
    let exe = std::env::current_exe().ok()?;
    let exe = std::fs::canonicalize(&exe).unwrap_or(exe);
    bundled_candidates(&exe).into_iter().find(|p| is_marketplace(p))
}

/// The stable copy Claude Code reads, for `home`.
pub fn stable_dir(home: &Path) -> PathBuf {
    hut_core::app_dir::under(home).join(DIR)
}

fn state_path(home: &Path) -> PathBuf {
    hut_core::app_dir::under(home).join(STATE)
}

// --- what the app keeps --------------------------------------------------------

/// `~/.conch/claude-mods.json`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct State {
    /// The app version that last copied the marketplace.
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
}

pub fn read_state(home: &Path) -> State {
    std::fs::read_to_string(state_path(home)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn write_state(home: &Path, st: &State) -> Result<(), String> {
    let path = state_path(home);
    let tmp = path.with_extension("json.tmp");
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
    std::fs::read_to_string(dir.join("catalog.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Vec<CatalogEntry>>(&t).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|e| valid_name(&e.name))
        .collect()
}

/// A plugin name as a `claude` argument: plain, nothing a flag or a path.
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

/// Copy `from` over `to`: into a fresh sibling first, then swapped in, so
/// Claude Code never reads half a marketplace.
pub fn copy_marketplace(from: &Path, to: &Path) -> Result<(), String> {
    let parent = to.parent().ok_or("no parent dir")?;
    std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    let tmp = parent.join(format!(".{DIR}.new-{}", std::process::id()));
    let old = parent.join(format!(".{DIR}.old-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    copy_dir(from, &tmp).map_err(|e| format!("copying {}: {e}", from.display()))?;
    let _ = std::fs::remove_dir_all(&old);
    if to.exists() {
        std::fs::rename(to, &old).map_err(|e| format!("{}: {e}", to.display()))?;
    }
    std::fs::rename(&tmp, to).map_err(|e| format!("{}: {e}", to.display()))?;
    let _ = std::fs::remove_dir_all(&old);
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

// --- the claude CLI ---------------------------------------------------------------

/// What one run of the mods code works with: the seams the tests replace.
#[derive(Debug, Clone)]
pub struct Ctx {
    pub home: PathBuf,
    /// The `claude` binary, None when it isn't installed.
    pub claude: Option<PathBuf>,
    /// The bundled marketplace, None when this build has none.
    pub bundled: Option<PathBuf>,
    /// The app's version.
    pub version: String,
    /// The environment `claude` runs with (the login PATH, HOME).
    pub env: Vec<(String, String)>,
}

impl Ctx {
    /// This app, now.
    pub fn now() -> Option<Ctx> {
        let home = std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from)?;
        let mut env = hut_core::toolpath::env().vars.clone();
        if !env.iter().any(|(k, _)| k == "PATH") {
            env.push(("PATH".into(), hut_core::toolpath::env().path()));
        }
        Some(Ctx {
            home,
            claude: crate::claude::find_claude(),
            bundled: bundled(),
            version: env!("CARGO_PKG_VERSION").into(),
            env,
        })
    }

    fn claude(&self, args: &[&str]) -> Result<crate::kit::KitOutput, String> {
        let bin = self.claude.as_deref().ok_or("Claude Code isn't installed")?;
        crate::kit::run(bin, args, &self.env, Some(&self.home), LIMIT)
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
    fn installed(&self) -> Result<std::collections::BTreeMap<String, bool>, String> {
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

// --- the launch sync ----------------------------------------------------------------

/// What a sync did.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Synced {
    /// Skipped: no `claude`, or no bundled marketplace.
    pub skipped: Option<&'static str>,
    pub copied: bool,
    pub added: bool,
    pub updated: bool,
    pub installed: Vec<String>,
}

/// The launch sync (see the module docs). Idempotent: a second run with
/// nothing new runs only the two listings.
pub fn sync(ctx: &Ctx) -> Result<Synced, String> {
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let mut did = Synced::default();
    if ctx.claude.is_none() {
        did.skipped = Some("no claude");
        return Ok(did);
    }
    let Some(bundled) = ctx.bundled.as_deref() else {
        did.skipped = Some("no bundled marketplace");
        return Ok(did);
    };
    let dir = stable_dir(&ctx.home);
    let mut st = read_state(&ctx.home);
    if st.version.as_deref() != Some(ctx.version.as_str()) || !is_marketplace(&dir) {
        copy_marketplace(bundled, &dir)?;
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
    if did.copied || did.added || did.updated || !did.installed.is_empty() {
        CHANGED.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    Ok(did)
}

/// The launch sync on a thread of its own: never in the UI's way, and
/// silent but for the log.
pub fn spawn_sync() {
    std::thread::spawn(|| {
        let Some(ctx) = Ctx::now() else { return };
        match sync(&ctx) {
            Ok(s) if s.skipped.is_some() => {}
            Ok(s) => tracing::info!("claude mods: {s:?}"),
            Err(e) => tracing::warn!("claude mods: {e}"),
        }
    });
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
    /// Something changed since the app started: running sessions pick it
    /// up after `/reload-plugins` or a restart.
    pub reload: bool,
    pub mods: Vec<ModRow>,
    pub error: Option<String>,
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
            catalog = read_catalog(b);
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
        bundled: ctx.bundled.is_some(),
        reload: CHANGED.load(std::sync::atomic::Ordering::Relaxed),
        mods,
        error: error.or(list_error),
    }
}

/// Turn mod `name` on (installing it first if it isn't) or off, through
/// Claude Code, and remember it as seen so a sync leaves it be.
pub fn set(ctx: &Ctx, name: &str, enabled: bool) -> Result<(), String> {
    if ctx.claude.is_none() {
        return Err("Claude Code isn't installed".into());
    }
    let dir = stable_dir(&ctx.home);
    let known = read_catalog(&dir).into_iter().chain(ctx.bundled.iter().flat_map(|b| read_catalog(b))).any(|m| m.name == name);
    if !known || !valid_name(name) {
        return Err(format!("no Claude mod named {name}"));
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let id = format!("{name}@{MARKETPLACE}");
    if enabled && !ctx.installed()?.contains_key(name) {
        if ctx.marketplace_path()?.is_none_or(|p| Path::new(&p) != dir) {
            drop(_one);
            sync(ctx)?;
            return set(ctx, name, enabled);
        }
        ctx.claude_json(&["plugin", "install", &id])?;
    } else {
        ctx.claude_json(&["plugin", if enabled { "enable" } else { "disable" }, &id])?;
    }
    let mut st = read_state(&ctx.home);
    st.seen.insert(name.to_string());
    write_state(&ctx.home, &st)?;
    CHANGED.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(())
}

/// The commands' bodies, synchronous: the webview's commands run them on a
/// blocking thread, a browser's dispatch (web/dispatch.rs) already is one.
pub fn list_now() -> ModsState {
    match Ctx::now() {
        Some(ctx) => list(&ctx, None),
        None => ModsState {
            claude: ClaudeInfo::default(),
            dir: String::new(),
            bundled: false,
            reload: false,
            mods: vec![],
            error: Some("no HOME".into()),
        },
    }
}

pub fn set_now(name: &str, enabled: bool) -> ModsState {
    let Some(ctx) = Ctx::now() else { return list_now() };
    let error = set(&ctx, name, enabled).err();
    list(&ctx, error)
}

/// Settings › Claude mods: Claude Code, the mods and whether each is on.
#[tauri::command]
pub async fn claude_mods_list() -> Result<ModsState, String> {
    tauri::async_runtime::spawn_blocking(list_now).await.map_err(|e| e.to_string())
}

/// Turn one mod on or off; answers the new state (its `error` says why a
/// switch failed).
#[tauri::command]
pub async fn claude_mods_set(name: String, enabled: bool) -> Result<ModsState, String> {
    tauri::async_runtime::spawn_blocking(move || set_now(&name, enabled)).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// A fake `claude` on PATH: `claude plugin …` as Claude Code 2.1.353
    /// answers it, its state in files under `$FAKE`, every call in
    /// `$FAKE/calls.log`.
    const FAKE_CLAUDE: &str = r#"#!/bin/sh
F="$FAKE"
echo "$*" >> "$F/calls.log"
mkdir -p "$F/inst"
case "$1 $2 $3" in
  "--version  ") echo "2.1.353 (Claude Code)"; exit 0 ;;
  "plugin marketplace list")
    if [ -f "$F/mk" ]; then printf '[{"name":"conch","source":"directory","path":"%s","installLocation":"%s"}]\n' "$(cat "$F/mk")" "$(cat "$F/mk")"; else echo '[]'; fi ;;
  "plugin marketplace add") printf '%s' "$4" > "$F/mk"; echo '{"command":"marketplace-add","outcome":"ok","marketplace":"conch"}' ;;
  "plugin marketplace update") echo '{"command":"marketplace-update","outcome":"ok","marketplace":"conch"}' ;;
  "plugin install "*)
    n="${3%@conch}"; [ -f "$F/fail-$n" ] && { echo '{"command":"install","outcome":"failed","message":"boom"}'; exit 1; }
    echo true > "$F/inst/$n"; echo '{"command":"install","outcome":"ok"}' ;;
  "plugin enable "*|"plugin disable "*)
    n="${3%@conch}"; v=false; [ "$2" = enable ] && v=true
    if [ -f "$F/inst/$n" ] && [ "$(cat "$F/inst/$n")" = "$v" ]; then
      echo "{\"command\":\"$2\",\"outcome\":\"failed\",\"alreadyInGoalState\":true}"; exit 1
    fi
    echo $v > "$F/inst/$n"; echo "{\"command\":\"$2\",\"outcome\":\"ok\"}" ;;
  "plugin list --json")
    printf '['; sep=''
    for p in "$F"/inst/*; do [ -f "$p" ] || continue
      printf '%s{"id":"%s@conch","enabled":%s}' "$sep" "$(basename "$p")" "$(cat "$p")"; sep=','
    done
    printf '%s{"id":"other@elsewhere","enabled":true}]\n' "$sep" ;;
  *) echo "unknown: $*" >&2; exit 2 ;;
esac
"#;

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
            Fixture { _tmp: tmp, root }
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
                bundled: Some(self.root.join("bundle")),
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
        for k in ["claude", "dir", "bundled", "reload", "mods", "error"] {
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
        let st = set_state_after_failure(&ctx);
        assert_eq!(st.error.as_deref(), Some(err.as_str()), "the state carries why");
    }

    /// What claude_mods_set answers after a failed switch: the state, with
    /// the reason.
    fn set_state_after_failure(ctx: &Ctx) -> ModsState {
        let error = set(ctx, "conch-b", true).err();
        list(ctx, error)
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
}
