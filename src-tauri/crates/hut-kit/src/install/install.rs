//! `kit install [--profile generic|ops]`: wire kit in, recording every change in
//! ~/.config/devkit/installed.json (merged with earlier installs) so `kit uninstall` can undo it.
//!
//! Python: kit/bin/kit:main (profile parsing), install, cargo_config, rust_tools_note,
//! blank_record, merge_record, read_installed, write_installed, set_git_global, global_gitignore.
//!
//! generic (safe for anyone): Claude Code hooks and, if none is set, the status line in
//! ~/.claude/settings.json; ~/.local/bin/kit; the skills; jj's conf.d file; kit's merge drivers;
//! .worktrees/ in the global git ignore; unless KIT_NO_SCHEDULE, `kit reap` every 10 minutes.
//! ops (implies generic): the CLAUDE.md rules block, the settings baseline (no attribution, deny
//! list), the workflows, repo-standard/spaces-migrate/spacer-runner on PATH, Spaces
//! (repos.hutson.cloud) over SSH (git insteadOf, cargo git-fetch-with-cli) and fetch.prune. The
//! rewrite an earlier install set for Spaces' old name (spaces.hutson.cloud) is taken back, as
//! uninstall would, if it is still kit's.
//!
//! Everything runs this binary: it is copied to ~/.local/libexec/kit/kit (atomically, so a
//! running hook never sees half a file) with a `kit-dir` link beside it naming the checkout's
//! `kit/` (an older install's `python-kit` link is removed), and the hooks, status line, wrapper, merge drivers, jj merge tools
//! and the reap schedule name that copy (context.rs). Kit's earlier entries, the Python kit's
//! `'<python>' '<kit>/bin/kit' hook X` included, are recognised by shape and replaced.

use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};

use super::context::{self, installed_bin, kit_root, link, sh_word, DENY, HOOKS, TOOLS};
use super::reap;
use crate::core::drivers::DRIVER_INFO;
use crate::core::pyjson::{self, Py};
use crate::core::run::{git, Cmd};
use crate::core::state::{config_home, home, local_time};
use crate::core::pyrepr;
use crate::{pyobj, Outcome};

pub const PROFILES: [&str; 2] = ["generic", "ops"]; // ops implies generic
pub const INSTALLED_VERSION: i64 = 1;
pub const WRAPPER_MARK: &str = "# written by devkit install.sh; rerun it to change";
pub const SPACES_INSTEADOF: (&str, &str) = ("url.ssh://git@repos.hutson.cloud:2222/.insteadOf", "https://repos.hutson.cloud/");
/// The rewrite earlier installs set, for Spaces' old name, which no longer answers HTTPS.
pub const OLD_SPACES_INSTEADOF: (&str, &str) = ("url.ssh://git@spaces.hutson.cloud:2222/.insteadOf", "https://spaces.hutson.cloud/");

/// What one profile installed (blank_record's keys); installed.json keeps one under
/// items.<profile>.
#[derive(Debug, Clone, PartialEq)]
pub struct Record(pub Py);

const LIST_KEYS: [&str; 10] = ["hooks", "settings", "deny", "blocks", "files", "links", "git_config", "jj_config", "lines", "appends"];
const RECORD_KEYS: [&str; 13] = [
    "settings_file", "hooks", "statusline", "settings", "deny", "blocks", "files", "links", "git_config", "jj_config", "lines",
    "appends", "schedule",
];
/// On reinstall the first install's values of these win: what was there before kit.
const ORIGINAL: [&str; 4] = ["previous", "had", "created", "aside"];

impl Record {
    pub fn blank() -> Record {
        Record(Py::Obj(
            RECORD_KEYS
                .iter()
                .map(|k| (k.to_string(), if LIST_KEYS.contains(k) { Py::List(Vec::new()) } else { Py::Null }))
                .collect(),
        ))
    }

    /// Appends to the list at `key`.
    pub fn push(&mut self, key: &str, item: Py) {
        if let Some(Py::List(l)) = self.0.get_mut(key) {
            l.push(item);
        } else {
            self.0.set(key, Py::List(vec![item]));
        }
    }

    pub fn set(&mut self, key: &str, v: impl Into<Py>) {
        self.0.set(key, v);
    }
}

/// A list item's identity in merge_record (None: the list isn't merged by identity).
fn ident(key: &str, x: &Py) -> Option<String> {
    let f = |k: &str| pyjson::dumps(x.get(k).unwrap_or(&Py::Null));
    Some(match key {
        "settings" | "git_config" | "jj_config" => f("key"),
        "blocks" | "files" | "links" | "appends" => f("path"),
        "lines" => format!("{}\0{}", f("path"), f("line")),
        _ => return None,
    })
}

fn list(v: Option<&Py>) -> Vec<Py> {
    match v {
        Some(Py::List(l)) => l.clone(),
        _ => Vec::new(),
    }
}

/// An earlier record of a profile merged with this install's.
pub fn merge_record(old: Option<&Py>, new: &Py) -> Py {
    let Some(old) = old.filter(|o| o.truthy()) else { return new.clone() };
    let mut out = Record::blank().0;
    for k in RECORD_KEYS {
        let v = if ident(k, &Py::Null).is_some() {
            let mut items: Vec<(String, Py)> = Vec::new();
            for x in list(old.get(k)) {
                let id = ident(k, &x).unwrap_or_default();
                match items.iter_mut().find(|(i, _)| *i == id) {
                    Some(slot) => slot.1 = x,
                    None => items.push((id, x)),
                }
            }
            for x in list(new.get(k)) {
                let id = ident(k, &x).unwrap_or_default();
                match items.iter_mut().find(|(i, _)| *i == id) {
                    Some(slot) => {
                        let mut merged = x.clone();
                        for o in ORIGINAL {
                            if let Some(p) = slot.1.get(o) {
                                merged.set(o, p.clone());
                            }
                        }
                        slot.1 = merged;
                    }
                    None => items.push((id, x)),
                }
            }
            Py::List(items.into_iter().map(|(_, x)| x).collect())
        } else if k == "deny" {
            let mut seen: Vec<String> = Vec::new();
            let mut l = Vec::new();
            for x in list(old.get(k)).into_iter().chain(list(new.get(k))) {
                let id = pyjson::dumps(&x);
                if !seen.contains(&id) {
                    seen.push(id);
                    l.push(x);
                }
            }
            Py::List(l)
        } else {
            match new.get(k).filter(|v| v.truthy()) {
                Some(v) => v.clone(),
                None => old.get(k).cloned().unwrap_or(Py::Null),
            }
        };
        out.set(k, v);
    }
    out
}

pub fn installed_file(home: &Path) -> PathBuf {
    home.join(".config").join("devkit").join("installed.json")
}

/// installed.json, or an empty one.
pub fn read_installed(home: &Path) -> Py {
    if let Some(mut data) = std::fs::read_to_string(installed_file(home)).ok().and_then(|t| pyjson::loads(&t).ok()) {
        if matches!(data, Py::Obj(_)) && matches!(data.get("items").unwrap_or(&Py::Obj(Vec::new())), Py::Obj(_)) {
            if data.get("profiles").is_none() {
                data.set("profiles", Py::List(Vec::new()));
            }
            if data.get("items").is_none() {
                data.set("items", Py::Obj(Vec::new()));
            }
            return data;
        }
    }
    pyobj! { "version" => INSTALLED_VERSION, "profiles" => Py::List(Vec::new()), "items" => Py::Obj(Vec::new()) }
}

/// Writes installed.json, or deletes it when no profile is left.
pub fn write_installed(home: &Path, data: &mut Py) -> std::io::Result<()> {
    let f = installed_file(home);
    let items = data.get("items").cloned().unwrap_or(Py::Null);
    if !items.truthy() {
        match std::fs::remove_file(&f) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
            _ => return Ok(()),
        }
    }
    std::fs::create_dir_all(f.parent().unwrap_or(Path::new(".")))?;
    data.set("version", INSTALLED_VERSION);
    data.set("profiles", Py::from(PROFILES.iter().filter(|p| items.get(p).is_some()).copied().collect::<Vec<_>>()));
    data.set("updated", local_time("%Y-%m-%dT%H:%M:%S%z"));
    std::fs::write(&f, pyjson::dumps_with(data, Some(1), true) + "\n")
}

pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    let d = Sha256::digest(std::fs::read(path)?);
    Ok(d.iter().map(|b| format!("{b:02x}")).collect())
}

/// `git config --global ARGS` run in `home`: stdout stripped, None when git fails.
pub fn git_global(home: &Path, args: &[&str]) -> Option<String> {
    let mut a = vec!["config", "--global"];
    a.extend_from_slice(args);
    git(home, &a)
}

/// `git config --global key value`, failing as check=True does.
fn git_global_set(cwd: &Path, key: &str, value: &str) -> Result<(), String> {
    crate::core::run::git_check(cwd, &["config", "--global", key, value]).map(|_| ())
}

/// `git config --global key value`, recorded with the value it replaced (None: was unset).
fn set_git_global(home: &Path, rec: &mut Record, key: &str, value: &str) -> Result<(), String> {
    let prev = git_global(home, &["--get", key]);
    git_global_set(home, key, value)?;
    rec.push("git_config", pyobj! { "key" => key, "value" => value, "previous" => prev });
    Ok(())
}

pub fn global_gitignore(home: &Path) -> PathBuf {
    match git_global(home, &["core.excludesFile"]).filter(|s| !s.is_empty()) {
        Some(ex) => PathBuf::from(expanduser(&ex, home)),
        None => config_home().join("git").join("ignore"),
    }
}

fn expanduser(p: &str, home: &Path) -> String {
    match p.strip_prefix('~') {
        Some("") => home.to_string_lossy().into_owned(),
        Some(rest) if rest.starts_with('/') => format!("{}{rest}", home.to_string_lossy()),
        _ => p.to_string(),
    }
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn io<T>(r: std::io::Result<T>, what: &Path) -> Result<T, String> {
    r.map_err(|e| format!("{}: {e}", what.display()))
}

/// Copies this binary to `~/.local/libexec/kit/kit` (unless it is that file) and links the
/// checkout's `kit/` beside it (`kit-dir`), recording both. The installed path.
fn place_binary(home: &Path, kit: &Path, rec: &mut Record) -> Result<PathBuf, String> {
    let dest = installed_bin(home);
    let dir = dest.parent().unwrap_or(Path::new(".")).to_path_buf();
    io(std::fs::create_dir_all(&dir), &dir)?;
    let exe = std::env::current_exe().and_then(std::fs::canonicalize).map_err(|e| format!("this binary: {e}"))?;
    if std::fs::canonicalize(&dest).ok().as_ref() != Some(&exe) {
        use std::os::unix::fs::PermissionsExt;
        let tmp = dir.join(format!(".kit.{}", std::process::id()));
        io(std::fs::copy(&exe, &tmp), &tmp)?;
        io(std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)), &tmp)?;
        io(std::fs::rename(&tmp, &dest), &dest)?;
    }
    rec.push("files", pyobj! { "path" => s(&dest), "sha256" => io(sha256_file(&dest), &dest)? });
    io(link(rec, &dir.join(crate::core::kit::KIT_DIR_LINK), kit, false), &dir)?;
    // An install from before the port finished linked the Python kit here; nothing reads it now.
    let legacy = dir.join(crate::core::kit::LEGACY_PYTHON_KIT_LINK);
    if legacy.is_symlink() {
        let _ = std::fs::remove_file(&legacy);
    }
    Ok(dest)
}

/// What install did: the settings file, the wrapper, the installed binary, and notes to print.
pub struct Installed {
    pub settings: PathBuf,
    pub wrapper: PathBuf,
    pub bin: PathBuf,
    pub notes: Vec<String>,
}

/// Installs `profile` for `home`; `schedule`: set up `kit reap` (launchd on Darwin, else cron).
pub fn install(home: &Path, profile: &str, schedule: bool, system: &str) -> Result<Installed, String> {
    if !PROFILES.contains(&profile) {
        return Err(format!("unknown profile {} (generic or ops)", pyrepr(profile)));
    }
    let ops = profile == "ops";
    let mut g = Record::blank();
    let mut o = Record::blank();
    let mut notes: Vec<String> = Vec::new();
    let mut retired_old_rewrite = false;
    let kit = crate::core::kit::kit_dir_for_install(home)?;
    let devkit = s(&kit);
    let bin = place_binary(home, &kit, &mut g)?;
    let run = sh_word(&bin);

    let settings = home.join(".claude").join("settings.json");
    io(std::fs::create_dir_all(settings.parent().unwrap()), &settings)?;
    let text = if settings.is_file() { io(std::fs::read_to_string(&settings), &settings)? } else { String::new() };
    let mut st = if text.trim().is_empty() {
        Py::Obj(Vec::new())
    } else {
        pyjson::loads(&text).map_err(|e| format!("{}: {e}", settings.display()))?
    };
    if !matches!(st, Py::Obj(_)) {
        return Err(format!("{}: not a JSON object", settings.display()));
    }
    if settings.is_file() {
        let bak = settings.with_file_name("settings.json.bak-devkit");
        io(std::fs::copy(&settings, &bak), &bak)?;
        if let Ok(m) = std::fs::metadata(&settings).and_then(|m| m.modified()) {
            let _ = std::fs::File::options().write(true).open(&bak).and_then(|f| f.set_modified(m));
        }
    }
    g.set("settings_file", s(&settings));
    if !matches!(st.get("hooks"), Some(Py::Obj(_))) {
        st.set("hooks", Py::Obj(Vec::new()));
    }
    {
        let Some(Py::Obj(hooks)) = st.get_mut("hooks") else { unreachable!() };
        // kit's hooks from any checkout or install: a moved kit left duplicates before
        let mut kept = Vec::new();
        for (event, entries) in hooks.drain(..) {
            let stripped = context::strip_kit_hooks(&entries, Some(&devkit));
            if stripped.truthy() {
                kept.push((event, stripped));
            }
        }
        *hooks = kept;
    }
    let hooks = st.get_mut("hooks").unwrap();
    for (event, name, extra, matcher) in HOOKS {
        let cmd = format!("{run} hook {name}");
        let mut h = pyobj! { "type" => "command", "command" => cmd.as_str() };
        for (k, v) in extra {
            h.set(k, Py::from(*v));
        }
        let mut entry = pyobj! { "hooks" => Py::List(vec![h]) };
        if let Some(m) = matcher {
            entry = pyobj! { "matcher" => m, "hooks" => entry.get("hooks").cloned().unwrap() };
        }
        let mut l = list(hooks.get(event));
        l.push(entry);
        hooks.set(event, Py::List(l));
        g.push("hooks", pyobj! { "event" => event, "command" => cmd.as_str() });
    }
    let sl_cmd = st.get("statusLine").and_then(|sl| sl.get("command")).and_then(Py::as_str).unwrap_or("").to_string();
    let sl_set = st.get("statusLine").is_some_and(Py::truthy);
    if !sl_set || context::kit_statusline_command(&sl_cmd, Some(&devkit)) {
        let cmd = format!("{run} statusline");
        st.set("statusLine", pyobj! { "type" => "command", "command" => cmd.as_str() });
        g.set("statusline", cmd);
    }
    if ops {
        // Baseline: no tool attribution; gates can't be skipped. Deny lists are unioned, never replaced.
        o.set("settings_file", s(&settings));
        for (key, value) in [("attribution", pyobj! { "commit" => "", "pr" => "" }), ("includeCoAuthoredBy", Py::Bool(false))] {
            let had = st.get(key).is_some();
            let previous = st.get(key).cloned().unwrap_or(Py::Null);
            o.push("settings", pyobj! { "key" => key, "value" => value.clone(), "had" => had, "previous" => previous });
            st.set(key, value);
        }
        if !matches!(st.get("permissions"), Some(Py::Obj(_))) {
            st.set("permissions", Py::Obj(Vec::new()));
        }
        let perms = st.get_mut("permissions").unwrap();
        if !matches!(perms.get("deny"), Some(Py::List(_))) {
            perms.set("deny", Py::List(Vec::new()));
        }
        let Some(Py::List(deny)) = perms.get_mut("deny") else { unreachable!() };
        let new: Vec<Py> = DENY.iter().map(|d| Py::from(*d)).filter(|d| !deny.contains(d)).collect();
        deny.extend(new.iter().cloned());
        o.set("deny", Py::List(new));
    }
    io(std::fs::write(&settings, pyjson::dumps_with(&st, Some(2), false) + "\n"), &settings)?;
    if ops {
        let md = home.join(".claude").join("CLAUDE.md");
        let src = kit.join("claude").join("CLAUDE.md");
        let body = io(std::fs::read_to_string(&src), &src)?;
        io(context::managed_block(&md, &body), &md)?;
        o.push("blocks", pyobj! { "path" => s(&md), "begin" => context::BEGIN, "end" => context::END });
    }

    let bindir = home.join(".local").join("bin");
    io(std::fs::create_dir_all(&bindir), &bindir)?;
    let wrapper = bindir.join("kit");
    if wrapper.is_symlink() || wrapper.exists() {
        io(std::fs::remove_file(&wrapper), &wrapper)?;
    }
    io(std::fs::write(&wrapper, format!("#!/bin/sh\n{WRAPPER_MARK}\nexec {run} \"$@\"\n")), &wrapper)?;
    {
        use std::os::unix::fs::PermissionsExt;
        io(std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)), &wrapper)?;
    }
    g.push("files", pyobj! { "path" => s(&wrapper), "sha256" => io(sha256_file(&wrapper), &wrapper)? });
    io(context::link_skills(home, &kit, &mut g), home)?;
    if ops {
        io(context::link_workflows(home, &kit, &mut o), home)?;
    }
    // global git merge drivers kit-union-sorted and kit-regen
    let keys: Vec<String> = DRIVER_INFO.iter().flat_map(|(n, _, _)| ["name", "driver"].map(|k| format!("merge.{n}.{k}"))).collect();
    let before: Vec<Option<String>> = keys.iter().map(|k| git_global(home, &["--get", k])).collect();
    for (name, kind, desc) in DRIVER_INFO {
        git_global_set(Path::new("/"), &format!("merge.{name}.name"), desc)?;
        git_global_set(Path::new("/"), &format!("merge.{name}.driver"), &format!("{run} merge-driver {kind} %O %A %B %P"))?;
    }
    for (k, prev) in keys.iter().zip(before) {
        g.push("git_config", pyobj! { "key" => k.as_str(), "value" => git_global(home, &["--get", k]), "previous" => prev });
    }
    let argv = vec![s(&bin)];
    if let Some(jj_conf) = io(context::jj_config(home, &argv, &mut g), home)? {
        g.push("files", pyobj! { "path" => s(&jj_conf), "sha256" => io(sha256_file(&jj_conf), &jj_conf)? });
    }
    let ignore = global_gitignore(home); // worktrees live in <repo>/.worktrees: never shown as untracked
    let text = if ignore.is_file() { Some(io(std::fs::read_to_string(&ignore), &ignore)?) } else { None };
    if !text.as_deref().unwrap_or("").lines().any(|l| l == ".worktrees/") {
        io(std::fs::create_dir_all(ignore.parent().unwrap_or(Path::new("."))), &ignore)?;
        let t = text.clone().unwrap_or_default();
        let sep = if !t.is_empty() && !t.ends_with('\n') { "\n" } else { "" };
        io(std::fs::write(&ignore, format!("{t}{sep}.worktrees/\n")), &ignore)?;
        g.push("lines", pyobj! { "path" => s(&ignore), "line" => ".worktrees/", "created" => text.is_none() });
    }

    if ops {
        for tool in TOOLS {
            // earlier links are replaced; a real file is kept aside
            let dest = bindir.join(tool);
            io(link(&mut o, &dest, &kit.join("bin").join(tool), true), &dest)?;
        }
        // Spaces (repos.hutson.cloud) over SSH, never HTTPS; cargo uses the system git so the
        // rewrite covers git dependencies too.
        set_git_global(home, &mut o, SPACES_INSTEADOF.0, SPACES_INSTEADOF.1)?;
        retired_old_rewrite = retire_old_spaces_rewrite(home, &mut notes);
        set_git_global(home, &mut o, "fetch.prune", "true")?; // deleted remote branches drop out of every fetch
        cargo_config(home, &kit, &mut o, &mut notes);
    }

    if schedule {
        notes.push(format!("reap scheduled: {}", reap::schedule(&argv, system, home, false)));
        if system == "Darwin" {
            let plist = home.join("Library").join("LaunchAgents").join(format!("{}.plist", reap::LABEL));
            g.set("schedule", pyobj! { "kind" => "launchd", "label" => reap::LABEL, "plist" => s(&plist) });
        } else if crate::core::jj::which("crontab").is_some() {
            g.set("schedule", pyobj! { "kind" => "cron", "tag" => reap::CRON_TAG });
        }
    }

    let mut data = read_installed(home);
    data.set("kit", devkit.as_str());
    data.remove("python"); // the Python kit's interpreter: kit is one binary now
    let mut items = data.get("items").cloned().unwrap_or(Py::Obj(Vec::new()));
    let mut recs = vec![("generic", g)];
    if ops {
        recs.push(("ops", o));
    }
    for (p, rec) in recs {
        let mut merged = merge_record(items.get(p), &rec.0);
        if p == "ops" && retired_old_rewrite {
            if let Some(Py::List(l)) = merged.get_mut("git_config") {
                l.retain(|c| c.get("key").and_then(Py::as_str) != Some(OLD_SPACES_INSTEADOF.0));
            }
        }
        items.set(p, merged);
    }
    data.set("items", items);
    let f = installed_file(home);
    io(write_installed(home, &mut data), &f)?;
    Ok(Installed { settings, wrapper, bin, notes })
}

/// Takes back the rewrite an earlier ops install recorded for Spaces' old name, as uninstall
/// would (restoring what it replaced, else unsetting it), when its value is still the one kit
/// set; true when the record's entry should go. A rewrite kit didn't record, or one changed
/// since, is left alone.
fn retire_old_spaces_rewrite(home: &Path, notes: &mut Vec<String>) -> bool {
    let (key, value) = OLD_SPACES_INSTEADOF;
    let data = read_installed(home);
    let Some(entry) = list(data.get("items").and_then(|i| i.get("ops")).and_then(|o| o.get("git_config")))
        .into_iter()
        .find(|c| c.get("key").and_then(Py::as_str) == Some(key))
    else {
        return false;
    };
    let cur = git_global(home, &["--get", key]);
    let set = entry.get("value").and_then(Py::as_str).unwrap_or(value);
    if cur.is_some() && cur.as_deref() != Some(set) {
        notes.push(format!("git config {key}: changed since install, kept"));
        return false;
    }
    if cur.is_some() {
        match entry.get("previous").and_then(Py::as_str) {
            None => git_global(home, &["--unset", key]),
            Some(p) => git_global(home, &[key, p]),
        };
        notes.push(format!("git config {key}: Spaces' old name, taken back"));
    }
    true
}

/// bin/rust-tools.sh --cargo-config ([net] git-fetch-with-cli on), recording what it appended.
fn cargo_config(home: &Path, kit: &Path, rec: &mut Record, notes: &mut Vec<String>) {
    let cargo = std::env::var_os("CARGO_HOME").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| home.join(".cargo"));
    let cfg = cargo.join("config.toml");
    let before = std::fs::read_to_string(&cfg).ok().filter(|_| cfg.is_file());
    let r = Cmd::new("bash")
        .arg(kit.join("bin").join("rust-tools.sh"))
        .arg("--cargo-config")
        .env("CARGO_HOME", &cargo)
        .timeout(Duration::from_secs(60))
        .output();
    if r.code == 127 || r.code == 124 {
        notes.push(format!("cargo config not written: {}", r.stderr.trim()));
        return;
    }
    notes.extend(r.stdout.lines().filter(|l| !l.trim().is_empty()).map(String::from));
    let after = std::fs::read_to_string(&cfg).ok().filter(|_| cfg.is_file());
    let b = before.clone().unwrap_or_default();
    if let Some(after) = after.filter(|a| !a.is_empty() && Some(a) != before.as_ref() && a.starts_with(&b)) {
        rec.push("appends", pyobj! { "path" => s(&cfg), "text" => &after[b.len()..], "created" => before.is_none() });
    }
}

/// The Rust dev-tool set (bin/rust-tools.sh) is only checked at install, never installed.
fn rust_tools_note(kit: &Path) -> Option<String> {
    let cargo = std::env::var_os("CARGO_HOME").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| home().join(".cargo"));
    let rustup = cargo.join("bin").join("rustup");
    let has_rustup = crate::core::jj::which("rustup").is_some() || {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(&rustup).is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    };
    if !has_rustup {
        return None;
    }
    let tool = kit.join("bin").join("rust-tools.sh");
    let r = Cmd::new("bash").arg(&tool).arg("--check").timeout(Duration::from_secs(120)).output();
    (r.code != 0).then(|| format!("Rust dev tools are missing; run {} (--check lists them)", tool.display()))
}

/// kit install/uninstall's `--profile`: the profile, or the exit code after printing why not.
pub fn profile_arg(cmd: &str, rest: &[String], default: &str, allowed: &[&str]) -> Result<String, i32> {
    let mut profile = default.to_string();
    for (i, a) in rest.iter().enumerate() {
        if a == "--profile" && i + 1 < rest.len() {
            profile = rest[i + 1].clone();
        } else if let Some(v) = a.strip_prefix("--profile=") {
            profile = v.to_string();
        } else if a.starts_with('-') {
            eprintln!("kit {cmd}: unknown or incomplete option {}", pyrepr(a));
            return Err(2);
        }
    }
    if !allowed.contains(&profile.as_str()) {
        eprintln!("kit {cmd}: --profile is one of {}", allowed.join(", "));
        return Err(2);
    }
    Ok(profile)
}

/// KIT_NO_SCHEDULE unset (or empty): install and uninstall may touch launchd/cron.
pub fn schedule_allowed() -> bool {
    std::env::var_os("KIT_NO_SCHEDULE").is_none_or(|v| v.is_empty())
}

/// Whether version `a` is newer than `b` (dotted numbers, part by part). One that can't be read is
/// older than any that can.
fn newer(a: &str, b: &str) -> bool {
    let parts = |s: &str| s.split('.').map(|p| p.parse::<u64>().ok()).collect::<Option<Vec<u64>>>();
    parts(a).is_some_and(|a| parts(b).is_none_or(|b| a > b))
}

/// `kit install --refresh`, which Conch runs from the kit it ships each time it starts: the profile to
/// install again and the version there now, when kit is installed and older than this one. None:
/// nothing to do. Never a first install, and never an older kit over a newer one.
fn stale(home: &Path) -> Option<(&'static str, String)> {
    let data = read_installed(home);
    let items = data.get("items")?;
    // PROFILES is in order: ops implies generic.
    let profile = PROFILES.into_iter().rev().find(|p| items.get(p).is_some())?;
    let o = crate::core::run::Cmd::new(installed_bin(home)).args(["--version"]).timeout(std::time::Duration::from_secs(10)).output();
    let have = o.stdout.trim().strip_prefix("kit ").unwrap_or("").to_string();
    newer(env!("CARGO_PKG_VERSION"), &have).then_some((profile, if have.is_empty() { "an unknown version".into() } else { have }))
}

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    let h = home();
    if rest == ["--refresh"] {
        let Some((profile, was)) = stale(&h) else { return Outcome::Exit(0) };
        return match install(&h, profile, schedule_allowed(), crate::core::notify::system()) {
            Ok(_) => {
                println!("kit: updated {was} to {} (profile {profile})", env!("CARGO_PKG_VERSION"));
                Outcome::Exit(0)
            }
            Err(e) => {
                eprintln!("kit install: {e}");
                Outcome::Exit(1)
            }
        };
    }
    let profile = match profile_arg("install", rest, "ops", &PROFILES) {
        Ok(p) => p,
        Err(code) => return Outcome::Exit(code),
    };
    let done = match install(&h, &profile, schedule_allowed(), crate::core::notify::system()) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("kit install: {e}");
            return Outcome::Exit(1);
        }
    };
    println!(
        "kit: profile {profile}: hooks in {} (backup: settings.json.bak-devkit), {} -> {}; recorded in {}",
        done.settings.display(),
        done.wrapper.display(),
        done.bin.display(),
        installed_file(&h).display()
    );
    let mut notes: Vec<Option<String>> = done.notes.into_iter().map(Some).collect();
    if profile == "ops" {
        notes.push(kit_root().ok().and_then(|k| rust_tools_note(&k)));
    }
    let bin = h.join(".local").join("bin");
    let on_path = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).filter(|d| !d.as_os_str().is_empty()).any(|d| d.components().eq(bin.components())))
        .unwrap_or(false);
    if !on_path {
        notes.push(Some("add ~/.local/bin to PATH to run kit by name".into()));
    }
    for n in notes.into_iter().flatten().filter(|n| !n.is_empty()) {
        if n.starts_with("reap") {
            println!("kit: {n}");
        } else {
            println!("note: {}", n.strip_prefix("note: ").unwrap_or(&n));
        }
    }
    Outcome::Exit(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(json: &str) -> Py {
        pyjson::loads(json).unwrap()
    }

    #[test]
    fn versions_compare_by_number() {
        assert!(newer("261224.637.308", "261224.54.3") && newer("261224.1.1", "") && newer("1.2", "garbled"));
        assert!(!newer("261224.637.308", "261224.637.308") && !newer("1.2.3", "1.10.0"));
    }

    #[test]
    fn blank_record_has_pythons_keys() {
        assert_eq!(
            pyjson::dumps(&Record::blank().0),
            r#"{"settings_file": null, "hooks": [], "statusline": null, "settings": [], "deny": [], "blocks": [], "files": [], "links": [], "git_config": [], "jj_config": [], "lines": [], "appends": [], "schedule": null}"#
        );
    }

    #[test]
    fn reinstall_keeps_what_was_there_before_kit() {
        let old = rec(r#"{"git_config": [{"key": "fetch.prune", "value": "true", "previous": "false"}],
                         "deny": ["a"], "statusline": "old", "schedule": {"kind": "cron"},
                         "links": [{"path": "/x", "target": "/k", "aside": "/x.pre-devkit"}]}"#);
        let new = rec(r#"{"git_config": [{"key": "fetch.prune", "value": "true", "previous": "true"},
                                         {"key": "b", "value": "1", "previous": null}],
                         "deny": ["b", "a"], "statusline": null, "schedule": null,
                         "links": [{"path": "/x", "target": "/k2", "aside": null}]}"#);
        let m = merge_record(Some(&old), &new);
        assert_eq!(
            pyjson::dumps(m.get("git_config").unwrap()),
            r#"[{"key": "fetch.prune", "value": "true", "previous": "false"}, {"key": "b", "value": "1", "previous": null}]"#
        );
        assert_eq!(pyjson::dumps(m.get("deny").unwrap()), r#"["a", "b"]"#);
        assert_eq!(m.get("statusline"), Some(&Py::from("old")));
        assert_eq!(pyjson::dumps(m.get("schedule").unwrap()), r#"{"kind": "cron"}"#);
        assert_eq!(pyjson::dumps(m.get("links").unwrap()), r#"[{"path": "/x", "target": "/k2", "aside": "/x.pre-devkit"}]"#);
        assert_eq!(merge_record(None, &new), new);
    }

    #[test]
    fn profile_parsing_matches_python() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(profile_arg("install", &a(&[]), "ops", &PROFILES), Ok("ops".into()));
        assert_eq!(profile_arg("install", &a(&["--profile", "generic"]), "ops", &PROFILES), Ok("generic".into()));
        assert_eq!(profile_arg("install", &a(&["--profile=generic"]), "ops", &PROFILES), Ok("generic".into()));
        assert_eq!(profile_arg("install", &a(&["--profile"]), "ops", &PROFILES), Err(2));
        assert_eq!(profile_arg("install", &a(&["--profile", "bogus"]), "ops", &PROFILES), Err(2));
        assert_eq!(profile_arg("uninstall", &a(&["--profile", "all"]), "all", &["generic", "ops", "all"]), Ok("all".into()));
        assert_eq!(profile_arg("install", &a(&["-x"]), "ops", &PROFILES), Err(2));
    }

    #[test]
    fn installed_json_is_written_sorted_and_dropped_when_empty() {
        let home = std::env::temp_dir().join(format!("kit-installed-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let mut data = read_installed(&home);
        assert_eq!(pyjson::dumps(&data), r#"{"version": 1, "profiles": [], "items": {}}"#);
        data.set("kit", "/k");
        let mut items = Py::Obj(Vec::new());
        items.set("ops", Record::blank().0);
        items.set("generic", Record::blank().0);
        data.set("items", items);
        write_installed(&home, &mut data).unwrap();
        let text = std::fs::read_to_string(installed_file(&home)).unwrap();
        assert!(text.starts_with("{\n \"items\": {\n  \"generic\": {\n   \"appends\": []"), "{text}");
        let back = read_installed(&home);
        assert_eq!(back.get("profiles"), Some(&Py::from(vec!["generic", "ops"])));
        data.set("items", Py::Obj(Vec::new()));
        write_installed(&home, &mut data).unwrap();
        assert!(!installed_file(&home).exists());
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn expands_the_users_excludes_file() {
        assert_eq!(expanduser("~/.gitignore", Path::new("/h")), "/h/.gitignore");
        assert_eq!(expanduser("~", Path::new("/h")), "/h");
        assert_eq!(expanduser("/etc/x", Path::new("/h")), "/etc/x");
    }
}
