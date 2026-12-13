//! `kit reap [--disk] [--now] [--dry-run]`: free disk, every 10 minutes (launchd / cron, set up by
//! `kit install`), and the schedule itself.
//!
//! Python: kit/bin/hygiene.py:reap_main, Reaper, register's registry, touched_within, du_bytes,
//! du, expand_glob, free_gb, config (the reap keys), schedule, unschedule, launchd_*.
//!
//! The disk pass (every run): runner job dirs, temp trees test runners leak, capped caches, and at
//! most hourly Docker's build cache. The repo pass (at most hourly, or `--now`, or below
//! `low_disk_gb`): `kit prune` per repo and gitignored build dirs untouched for `keep_days`
//! (6 hours below `low_disk_gb`). Below `crit_disk_gb`, regenerable build output goes even if
//! recent. `--dry-run` logs (and prints) what it would remove. Log: ~/.local/state/devkit/reap.log.

use std::collections::BTreeSet;
use std::io::Write as _;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;

use crate::core::pyjson::{self, Py};
use crate::core::run::{git, Cmd};
use crate::core::state::{home, local_time, now, user_state};
use crate::core::worktree::worktrees;
use crate::Outcome;

pub const LABEL: &str = "com.hutsonlabs.devkit.reap";
pub const CRON_TAG: &str = "# devkit: kit reap";
const BACKGROUND: &str = "<key>LimitLoadToSessionType</key><string>Background</string>";

/// Gitignored dirs that are disposable build output (hygiene.ARTIFACTS).
static ARTIFACTS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(^|/)(target|build|dist|releases|release|debug|out|coverage|DerivedData|\.build|\.next|\.nuxt|\.turbo|\.parcel-cache|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.gradle|test-results|playwright-report|htmlcov)$",
    )
    .unwrap()
});
static TEMP_TREE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(cargo-install|rustc|XcodeDistPipeline\.|playwright|tmp\.|spaced-)").unwrap());
static VITEST_CACHE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{21}$").unwrap());

/// hygiene.toml's reap keys over hygiene.py's DEFAULTS.
#[derive(Debug, Clone)]
pub struct Config {
    pub roots: Vec<String>,
    pub keep_days: f64,
    pub keep_days_shown: String,
    pub low_disk_gb: f64,
    pub crit_disk_gb: f64,
    pub cache_caps: Vec<(String, f64, String)>,
    pub docker_build_cache_gb: String,
    pub runner_workdirs: Vec<String>,
    pub tmp_dirs: Vec<String>,
    pub docker: bool,
}

fn num(v: &toml::Value) -> Option<f64> {
    v.as_float().or_else(|| v.as_integer().map(|i| i as f64))
}

/// `str(value)` of a TOML number, as Python prints it.
fn py_num(v: &toml::Value) -> String {
    match v {
        toml::Value::Integer(i) => i.to_string(),
        toml::Value::Float(f) => pyjson::repr(&Py::Float(*f)),
        other => format!("{other:?}"),
    }
}

fn strings(v: &toml::Value) -> Option<Vec<String>> {
    v.as_array().map(|a| a.iter().map(|x| x.as_str().map(String::from).unwrap_or_else(|| py_num(x))).collect())
}

impl Config {
    pub fn defaults() -> Config {
        Config {
            roots: vec!["~/code".into()],
            keep_days: 3.0,
            keep_days_shown: "3".into(),
            low_disk_gb: 60.0,
            crit_disk_gb: 20.0,
            cache_caps: Vec::new(),
            docker_build_cache_gb: "20".into(),
            runner_workdirs: vec!["~/.local/state/spacer/work".into(), "~/spacer-runner*/work".into(), "~/actions-runner*/_work".into()],
            tmp_dirs: vec!["$TMPDIR".into(), "/tmp".into()],
            docker: true,
        }
    }

    /// The defaults with `text` (hygiene.toml) over them.
    pub fn parse(text: &str) -> Result<Config, String> {
        let t: toml::Table = toml::from_str(text).map_err(|e| e.message().to_string())?;
        let mut c = Config::defaults();
        if let Some(v) = t.get("roots").and_then(strings) {
            c.roots = v;
        }
        if let Some(v) = t.get("keep_days").and_then(num) {
            c.keep_days = v;
        }
        if let Some(v) = t.get("low_disk_gb").and_then(num) {
            c.low_disk_gb = v;
        }
        if let Some(v) = t.get("crit_disk_gb").and_then(num) {
            c.crit_disk_gb = v;
        }
        if let Some(caps) = t.get("cache_caps").and_then(|v| v.as_table()) {
            c.cache_caps = caps.iter().filter_map(|(k, v)| Some((k.clone(), num(v)?, py_num(v)))).collect();
        }
        if let Some(v) = t.get("docker_build_cache_gb") {
            c.docker_build_cache_gb = py_num(v);
        }
        if let Some(v) = t.get("runner_workdirs").and_then(strings) {
            c.runner_workdirs = v;
        }
        if let Some(v) = t.get("tmp_dirs").and_then(strings) {
            c.tmp_dirs = v;
        }
        if let Some(v) = t.get("docker") {
            c.docker = match v {
                toml::Value::Boolean(b) => *b,
                toml::Value::Integer(i) => *i != 0,
                toml::Value::String(s) => !s.is_empty(),
                toml::Value::Array(a) => !a.is_empty(),
                _ => true,
            };
        }
        c.keep_days_shown = fmt_g(c.keep_days);
        Ok(c)
    }

    /// ~/.config/devkit/hygiene.toml; a broken file says so on stderr and the defaults apply.
    pub fn load() -> Config {
        let f = home().join(".config").join("devkit").join("hygiene.toml");
        if !f.is_file() {
            return Config::defaults();
        }
        match std::fs::read_to_string(&f).map_err(|e| e.to_string()).and_then(|t| Config::parse(&t)) {
            Ok(c) => c,
            Err(e) => {
                eprintln!("kit: {}: {e}; using defaults", f.display());
                Config::defaults()
            }
        }
    }
}

/// Python's `format(x, "g")` for the day counts reap logs (`3`, `0.25`, `1.5`).
pub fn fmt_g(x: f64) -> String {
    if x == 0.0 {
        return "0".into();
    }
    let exp = x.abs().log10().floor() as i32;
    if !(-4..6).contains(&exp) {
        let s = format!("{:.5e}", x);
        let (m, e) = s.split_once('e').unwrap_or((&s, "0"));
        let m = m.trim_end_matches('0').trim_end_matches('.');
        let e: i32 = e.parse().unwrap_or(0);
        return format!("{m}e{}{:02}", if e < 0 { '-' } else { '+' }, e.abs());
    }
    let decimals = (5 - exp).max(0) as usize;
    let s = format!("{:.*}", decimals, x);
    if s.contains('.') {
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    } else {
        s
    }
}

/// hygiene.expand: `~` and `~/...` against $HOME.
pub fn expand(p: &str) -> PathBuf {
    if p == "~" {
        return home();
    }
    match p.strip_prefix("~/") {
        Some(rest) => home().join(rest),
        None => PathBuf::from(p),
    }
}

/// `os.path.expandvars`: `$NAME` and `${NAME}` replaced where set, left as written otherwise.
pub fn expandvars(s: &str) -> String {
    static VAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\$(\w+|\{[^}]*\})").unwrap());
    VAR.replace_all(s, |c: &regex::Captures| {
        let name = c[1].trim_start_matches('{').trim_end_matches('}');
        std::env::var(name).unwrap_or_else(|_| c[0].to_string())
    })
    .into_owned()
}

/// hygiene.expand_glob: the pattern's matches, sorted (itself when it has no wildcard).
pub fn expand_glob(pattern: &str) -> Vec<PathBuf> {
    let p = expand(pattern);
    let s = p.to_string_lossy();
    if !s.contains(['*', '?', '[']) {
        return vec![p];
    }
    let mut v: Vec<PathBuf> = glob::glob(&s).map(|g| g.flatten().collect()).unwrap_or_default();
    v.sort();
    v
}

/// Free GB on the filesystem holding `path` (its nearest existing ancestor).
pub fn free_gb(path: &Path) -> f64 {
    let mut p = path.to_path_buf();
    while !p.exists() {
        match p.parent() {
            Some(up) if up != p => p = up.to_path_buf(),
            _ => break,
        }
    }
    let Ok(c) = std::ffi::CString::new(p.to_string_lossy().as_bytes()) else { return f64::INFINITY };
    // SAFETY: statvfs writes into the zeroed struct we own.
    unsafe {
        let mut st: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(c.as_ptr(), &mut st) != 0 {
            return f64::INFINITY;
        }
        (st.f_bavail as f64) * (st.f_frsize as f64) / (1u64 << 30) as f64
    }
}

/// Anything under path modified in the last `minutes` (find stops at the first hit); can't tell: yes.
pub fn touched_within(path: &Path, minutes: i64) -> bool {
    let o = Cmd::new("find")
        .arg(path)
        .args(["-mmin", &format!("-{minutes}"), "-print", "-quit"])
        .timeout(Duration::from_secs(300))
        .output();
    if o.code == 127 || o.code == 124 {
        return true;
    }
    !o.stdout.trim().is_empty()
}

pub fn du_bytes(path: &Path) -> u64 {
    let o = Cmd::new("du").arg("-sk").arg(path).output();
    o.stdout.split_whitespace().next().and_then(|k| k.parse::<u64>().ok()).map_or(0, |k| k * 1024)
}

pub fn du(path: &Path) -> String {
    format!("{:.1}G", du_bytes(path) as f64 / (1u64 << 30) as f64)
}

fn is_real_dir(p: &Path) -> bool {
    !p.is_symlink() && p.is_dir()
}

fn children(d: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(d).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default()
}

/// One reap run's settings and log.
pub struct Reaper {
    pub dry: bool,
    pub cfg: Config,
    pub logf: PathBuf,
    cwds: Option<Vec<String>>,
    /// Lines logged (tests read them).
    pub logged: Vec<String>,
}

impl Reaper {
    pub fn new(dry: bool) -> Reaper {
        Reaper { dry, cfg: Config::load(), logf: user_state().join("reap.log"), cwds: None, logged: Vec::new() }
    }

    pub fn log(&mut self, msg: &str) {
        let line = format!("{} {}{msg}", local_time("%F %T"), if self.dry { "DRY " } else { "" });
        if self.dry {
            println!("{line}");
        }
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&self.logf) {
            let _ = writeln!(f, "{line}");
        }
        self.logged.push(msg.to_string());
    }

    fn in_use(&mut self, path: &Path) -> bool {
        let cwds = self.cwds.get_or_insert_with(|| {
            crate::core::procs::process_table()
                .into_values()
                .filter_map(|p| p.cwd)
                .filter(|c| !c.is_empty())
                .map(|c| crate::core::repo::resolve(Path::new(&c)).to_string_lossy().into_owned())
                .collect()
        });
        let p = crate::core::repo::resolve(path).to_string_lossy().into_owned();
        let sep = format!("{p}/");
        cwds.iter().any(|c| *c == p || c.starts_with(&sep))
    }

    fn remove(&mut self, path: &Path, why: &str) {
        self.log(&format!("{why}: removing {} {}", du(path), path.display()));
        if !self.dry {
            let _ = std::fs::remove_dir_all(path);
        }
    }

    /// Repos under the roots (depth 3) and those sessions registered.
    pub fn repos(&self) -> Vec<PathBuf> {
        let mut found = BTreeSet::new();
        for r in &self.cfg.roots {
            let base = expand(r);
            if base.is_dir() {
                walk(&base, 0, &mut found);
            }
        }
        let reg = user_state().join("repos");
        for f in children(&reg) {
            let p = PathBuf::from(std::fs::read_to_string(&f).unwrap_or_default().trim());
            if p.join(".git").is_dir() {
                found.insert(p);
            } else {
                let _ = std::fs::remove_file(&f);
            }
        }
        found.into_iter().collect()
    }

    fn prune_artifacts(&mut self, checkout: &Path, keep_days: f64, shown: &str) {
        let out = git(checkout, &["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]).unwrap_or_default();
        let mins = ((keep_days * 1440.0) as i64).max(1);
        for rel in out.split('\0').filter(|p| p.ends_with('/')).map(|p| p.trim_end_matches('/')) {
            if rel.split('/').any(|c| c == "node_modules") || !ARTIFACTS.is_match(rel) {
                continue;
            }
            let d = checkout.join(rel);
            if d.is_symlink() || !d.is_dir() || self.in_use(&d) || touched_within(&d, mins) {
                continue;
            }
            self.remove(&d, &format!("build dir idle {shown}d"));
        }
    }

    pub fn repo_pass(&mut self, root: &Path, keep_days: f64, shown: &str) {
        let dry = self.dry;
        let pruned = std::panic::catch_unwind(|| crate::ws::prune::prune(root, 86400.0, dry, Path::new("/")));
        match pruned {
            Ok(list) => {
                for (branch, path, reason) in list {
                    self.log(&format!("{} worktree {path} ({branch}, {reason})", if dry { "would remove" } else { "removed" }));
                }
            }
            Err(e) => {
                let msg = e.downcast_ref::<String>().cloned().or_else(|| e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default();
                self.log(&prune_failure(root, &msg));
            }
        }
        for w in worktrees(root) {
            if w.path.is_dir() {
                self.prune_artifacts(&w.path, keep_days, shown);
            }
        }
    }

    pub fn disk_pass(&mut self) {
        for pattern in self.cfg.runner_workdirs.clone() {
            // runner job dirs: gone 30 min after the job stops writing
            for w in expand_glob(&pattern) {
                for d in children(&w) {
                    let name = crate::core::repo::name_of(&d);
                    if !d.is_dir() || name == "_tool" || name == "_actions" || self.in_use(&d) || touched_within(&d, 30) {
                        continue;
                    }
                    self.remove(&d, "runner job dir");
                }
            }
        }
        // SAFETY: getuid has no preconditions.
        let uid = unsafe { libc::getuid() };
        let tmps: BTreeSet<String> = self.cfg.tmp_dirs.iter().map(|t| expandvars(t)).filter(|t| t != "$TMPDIR" && !t.is_empty()).collect();
        for t in tmps {
            for d in children(&expand(&t)) {
                let Ok(st) = std::fs::symlink_metadata(&d) else { continue };
                if st.uid() != uid || st.file_type().is_symlink() {
                    continue;
                }
                let age = now() - st.mtime() as f64;
                let name = crate::core::repo::name_of(&d);
                if TEMP_TREE.is_match(&name) && age > 2.0 * 86400.0 && !self.in_use(&d) {
                    if d.is_dir() {
                        self.remove(&d, "temp tree");
                    }
                } else if d.is_dir() && VITEST_CACHE.is_match(&name) && age > 6.0 * 3600.0 && {
                    let names: Vec<String> = children(&d).iter().map(|c| crate::core::repo::name_of(c)).collect();
                    names == ["client"]
                } {
                    self.remove(&d, "vitest module cache");
                }
            }
        }
        for (dirname, cap, shown) in self.cfg.cache_caps.clone() {
            let d = expand(&dirname);
            if !d.is_dir() || self.in_use(&d) || touched_within(&d, 30) {
                continue;
            }
            let size = du_bytes(&d) as f64;
            if size > cap * (1u64 << 30) as f64 {
                self.log(&format!("cache {} is {:.1}G (cap {shown}G): emptying", d.display(), size / (1u64 << 30) as f64));
                for c in children(&d) {
                    if !self.dry {
                        let _ = if is_real_dir(&c) { std::fs::remove_dir_all(&c) } else { std::fs::remove_file(&c) };
                    }
                }
            }
        }
        self.docker();
    }

    fn docker(&mut self) {
        if !self.cfg.docker || crate::core::jj::which("docker").is_none() {
            return;
        }
        let stamp = user_state().join("last-docker");
        let free = free_gb(&home());
        if age_of(&stamp).is_some_and(|a| a < 3300.0) && free >= self.cfg.low_disk_gb {
            return;
        }
        let info = Cmd::new("docker").arg("info").timeout(Duration::from_secs(10)).output();
        if info.code != 0 {
            return;
        }
        touch(&stamp);
        let crit = free < self.cfg.crit_disk_gb;
        let mut targets: Vec<Vec<String>> = vec![Vec::new()];
        let ps = Cmd::new("docker").args(["ps", "--format", "{{.Names}} {{.Image}}"]).output();
        for n in ps.stdout.lines().filter(|n| n.contains("/spacer:")) {
            if let Some(name) = n.split_whitespace().next() {
                targets.push(vec!["docker".into(), "exec".into(), name.into()]);
            }
        }
        for prefix in targets {
            let c = if prefix.is_empty() { self.cfg.docker_build_cache_gb.clone() } else { "5".into() };
            let help = command(&prefix, &["docker", "builder", "prune", "--help"]).output().stdout;
            let flag = if help.contains("--max-used-space") { "--max-used-space" } else { "--keep-storage" };
            // Docker 28+: --keep-storage means space to always keep; --max-used-space is the cap.
            let cap = format!("{c}gb");
            let runs: [Vec<&str>; 3] = [
                vec!["builder", "prune", "-f", "--filter", "until=168h"],
                if crit { vec!["builder", "prune", "-af"] } else { vec!["builder", "prune", "-f", flag, &cap] },
                if prefix.is_empty() { vec!["image", "prune", "-f"] } else { vec!["image", "prune", "-af", "--filter", "until=168h"] },
            ];
            for r in runs {
                let who = prefix.get(2).map(String::as_str).unwrap_or("");
                self.log(&format!("docker {who} {}", r.join(" ")).replace("  ", " "));
                if !self.dry {
                    let mut argv = vec!["docker"];
                    argv.extend(r.iter().copied());
                    command(&prefix, &argv).timeout(Duration::from_secs(600)).output();
                }
            }
        }
    }

    /// Critical space: coverage and cross-compile targets, plus idle worktrees' build dirs,
    /// unless just written.
    fn emergency(&mut self, repos: &[PathBuf]) {
        static TRIPLE: LazyLock<glob::Pattern> = LazyLock::new(|| glob::Pattern::new("*-*-*").unwrap());
        for root in repos {
            for w in worktrees(root) {
                let t = w.path.join("target");
                if is_real_dir(&t) {
                    let mut ds = vec![t.join("llvm-cov-target")];
                    let mut triples: Vec<PathBuf> = children(&t)
                        .into_iter()
                        .filter(|c| {
                            let n = crate::core::repo::name_of(c);
                            !n.starts_with('.') && TRIPLE.matches(&n)
                        })
                        .collect();
                    triples.sort();
                    ds.extend(triples);
                    for d in ds {
                        if d.is_dir() && !touched_within(&d, 10) {
                            self.remove(&d, "critical disk");
                        }
                    }
                }
                if w.path == *root || self.in_use(&w.path) {
                    continue;
                }
                for rel in ["target", "node_modules/.cache", "build", "dist", ".next"] {
                    let d = w.path.join(rel);
                    if is_real_dir(&d) && !touched_within(&d, 10) {
                        self.remove(&d, "critical disk, idle worktree");
                    }
                }
            }
        }
    }

    /// One run: "busy" when another holds the lock, else "done".
    pub fn run(&mut self, disk_only: bool, force: bool) -> &'static str {
        let lockf = user_state().join("reap.lock");
        let Ok(lock) = std::fs::File::create(&lockf) else { return "busy" };
        use std::os::fd::AsRawFd;
        // SAFETY: flock on a descriptor we own; held until `lock` drops at return.
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return "busy";
        }
        let free = free_gb(&home());
        let stamp = user_state().join("last-reap");
        let due = force || age_of(&stamp).is_none_or(|a| a >= 3300.0) || free < self.cfg.low_disk_gb;
        let repos = self.repos();
        if due && !disk_only {
            let (keep, shown) = if free < self.cfg.low_disk_gb { (0.25, "0.25".to_string()) } else { (self.cfg.keep_days, self.cfg.keep_days_shown.clone()) };
            self.log(&format!("reap: {} repos, {free:.0}G free, build dirs idle {shown}d go", repos.len()));
            for r in &repos {
                self.repo_pass(r, keep, &shown);
            }
            if !self.dry {
                touch(&stamp);
            }
        }
        self.disk_pass();
        let free = free_gb(&home());
        if free < self.cfg.crit_disk_gb {
            self.log(&format!("critical disk ({free:.0}G free): deleting regenerable build output"));
            self.emergency(&repos);
        }
        drop(lock);
        "done"
    }
}

/// The log line for a repo whose prune failed: short, whatever the error.
pub fn prune_failure(root: &Path, err: &str) -> String {
    let what: String = format!("Error({})", crate::core::pyrepr(err)).chars().take(300).collect();
    format!("{}: prune: {what}", root.display())
}

/// os.walk from `dir` to depth 2 below the root: a dir holding a `.git` directory is a repo; hidden
/// dirs, node_modules, Library and target aren't searched.
fn walk(dir: &Path, depth: usize, found: &mut BTreeSet<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut subdirs = Vec::new();
    for e in rd.flatten() {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        let name = e.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            found.insert(dir.to_path_buf());
        }
        if depth < 2 && !name.starts_with('.') && !matches!(name.as_str(), "node_modules" | "Library" | "target") && !p.is_symlink() {
            subdirs.push(p);
        }
    }
    for s in subdirs {
        walk(&s, depth + 1, found);
    }
}

fn command(prefix: &[String], argv: &[&str]) -> Cmd {
    let mut all: Vec<String> = prefix.to_vec();
    all.extend(argv.iter().map(|s| s.to_string()));
    Cmd::new(&all[0]).args(&all[1..])
}

/// Seconds since `p` was modified, None when it doesn't exist.
fn age_of(p: &Path) -> Option<f64> {
    let m = std::fs::metadata(p).ok()?;
    Some(now() - m.mtime() as f64 - m.mtime_nsec() as f64 / 1e9)
}

fn touch(p: &Path) {
    if let Ok(f) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
        let _ = f.set_modified(std::time::SystemTime::now());
    }
}

// ---------- schedule: `kit reap` every 10 minutes ----------

fn launchctl(args: &[&str]) -> crate::core::run::Out {
    Cmd::new("launchctl").args(args).output()
}

fn uid() -> u32 {
    // SAFETY: getuid has no preconditions.
    unsafe { libc::getuid() }
}

/// gui/<uid> when there's an Aqua session to load into, else user/<uid>.
pub fn launchd_domain() -> String {
    let u = uid();
    if launchctl(&["print", &format!("gui/{u}")]).code == 0 {
        format!("gui/{u}")
    } else {
        format!("user/{u}")
    }
}

pub fn launchd_unload(label: &str) {
    let u = uid();
    for domain in [format!("gui/{u}"), format!("user/{u}")] {
        launchctl(&["bootout", &format!("{domain}/{label}")]);
    }
}

/// user/<uid> only takes agents limited to the Background session; Background-only also keeps a
/// later GUI login from loading a second copy.
fn background_session(plist: &Path, on: bool) {
    let text = std::fs::read_to_string(plist).unwrap_or_default();
    let mut text = text.replace(&format!("  {BACKGROUND}\n"), "").replace(BACKGROUND, "");
    if on {
        text = text.replacen("<dict>\n", &format!("<dict>\n  {BACKGROUND}\n"), 1);
    }
    let _ = std::fs::write(plist, text);
}

/// (Re)load a LaunchAgent: out of both domains, into launchd_domain(), falling back to
/// user/<uid> when gui/<uid> refuses. (domain, error).
pub fn launchd_load(label: &str, plist: &Path) -> (String, Option<String>) {
    launchd_unload(label);
    let mut domain = launchd_domain();
    background_session(plist, domain.starts_with("user/"));
    let p = plist.to_string_lossy().into_owned();
    let mut r = launchctl(&["bootstrap", &domain, &p]);
    if r.code != 0 && domain.starts_with("gui/") {
        domain = format!("user/{}", uid());
        background_session(plist, true);
        r = launchctl(&["bootstrap", &domain, &p]);
    }
    if r.code != 0 {
        let words = r.words();
        let err = if words.is_empty() { format!("bootstrap {domain} exited {}", r.code) } else { words };
        return (domain, Some(err));
    }
    (domain, None)
}

/// The LaunchAgent running `run reap` every 10 minutes, logging to `log`.
pub fn plist_text(run: &[String], log: &Path) -> String {
    let esc = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let args: String = run.iter().map(String::as_str).chain(["reap"]).map(|a| format!("<string>{}</string>", esc(a))).collect();
    let log = esc(&log.to_string_lossy());
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>{LABEL}</string>
  <key>ProgramArguments</key><array>{args}</array>
  <key>StartInterval</key><integer>600</integer>
  <key>RunAtLoad</key><true/>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>15</integer>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict></plist>
"#
    )
}

/// The crontab line running `run reap` every 10 minutes.
pub fn cron_line(run: &[String], log: &Path) -> String {
    let words: Vec<String> = run.iter().map(|a| crate::hooks::guard::py::quote(a)).collect();
    format!("*/10 * * * * nice -n 15 {} reap >>{} 2>&1 {CRON_TAG}", words.join(" "), crate::hooks::guard::py::quote(&log.to_string_lossy()))
}

/// launchd on macOS, cron elsewhere. What it set up, or why not.
pub fn schedule(run: &[String], system: &str, home_dir: &Path, dry: bool) -> String {
    let log = home_dir.join(".local").join("state").join("devkit").join("reap.log");
    let _ = std::fs::create_dir_all(log.parent().unwrap());
    if system == "Darwin" {
        let plist = home_dir.join("Library").join("LaunchAgents").join(format!("{LABEL}.plist"));
        let _ = std::fs::create_dir_all(plist.parent().unwrap());
        let _ = std::fs::write(&plist, plist_text(run, &log));
        if dry {
            return format!("launchd {LABEL} (every 10 min)");
        }
        let (domain, err) = launchd_load(LABEL, &plist);
        return match err {
            Some(e) => format!("launchd: {e}"),
            None => format!("launchd {domain}/{LABEL} (every 10 min)"),
        };
    }
    match crate::core::jj::which("crontab") {
        None => "no crontab: kit reap isn't scheduled (install cron, rerun install.sh)".into(),
        Some(crontab) => cron_schedule(&crontab, run, &log, dry),
    }
}

/// The crontab with kit's line replaced (or added).
fn cron_schedule(crontab: &Path, run: &[String], log: &Path, dry: bool) -> String {
    let cur = Cmd::new(crontab).arg("-l").output().stdout;
    let mut keep: Vec<String> = cur.lines().filter(|l| !l.contains(CRON_TAG)).map(String::from).collect();
    keep.push(cron_line(run, log));
    if !dry {
        Cmd::new(crontab).arg("-").input(keep.join("\n") + "\n").output();
    }
    "cron (every 10 min)".into()
}

/// The crontab without lines carrying `tag`.
fn cron_unschedule(crontab: &Path, tag: &str) {
    let cur = Cmd::new(crontab).arg("-l").output().stdout;
    let all: Vec<&str> = cur.lines().collect();
    let keep: Vec<&str> = all.iter().copied().filter(|l| !l.contains(tag)).collect();
    if keep.len() != all.len() {
        Cmd::new(crontab).arg("-").input(keep.iter().map(|l| format!("{l}\n")).collect::<String>()).output();
    }
}

/// Undoes schedule() as `kit uninstall` finds it in installed.json.
pub fn unschedule(artifact: &Py) {
    let s = |k: &str| artifact.get(k).and_then(Py::as_str).unwrap_or("").to_string();
    match s("kind").as_str() {
        "launchd" => {
            launchd_unload(&s("label"));
            let _ = std::fs::remove_file(s("plist"));
        }
        "cron" => {
            if let Some(crontab) = crate::core::jj::which("crontab") {
                cron_unschedule(&crontab, &s("tag"));
            }
        }
        _ => {}
    }
}

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    let has = |f: &str| rest.iter().any(|a| a == f);
    let dry = has("--dry-run");
    let mut r = Reaper::new(dry);
    if r.run(has("--disk"), has("--now") || dry) == "busy" {
        println!("kit reap: another reap is running");
    }
    Outcome::Exit(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn day_counts_print_as_python_does() {
        assert_eq!(fmt_g(3.0), "3");
        assert_eq!(fmt_g(0.25), "0.25");
        assert_eq!(fmt_g(1.5), "1.5");
        assert_eq!(fmt_g(7.0), "7");
        assert_eq!(fmt_g(1234567.0), "1.23457e+06");
        assert_eq!(fmt_g(0.1), "0.1");
    }

    #[test]
    fn config_over_the_defaults() {
        let c = Config::parse("tmp_dirs = []\ndocker = false\nkeep_days = 1.5\n[cache_caps]\n\"~/caches/big\" = 0\n").unwrap();
        assert!(c.tmp_dirs.is_empty());
        assert!(!c.docker);
        assert_eq!(c.keep_days_shown, "1.5");
        assert_eq!(c.cache_caps, vec![("~/caches/big".to_string(), 0.0, "0".to_string())]);
        assert_eq!(c.roots, vec!["~/code".to_string()]);
        assert!(Config::parse("roots = [").is_err());
    }

    #[test]
    fn a_failed_prune_logs_a_short_line() {
        let line = prune_failure(Path::new("/r"), &"x".repeat(100000));
        assert!(line.starts_with("/r: prune: Error('xxx"), "{line}");
        assert!(line.len() < 500);
    }

    #[test]
    fn walks_roots_to_depth_three() {
        let base = std::env::temp_dir().join(format!("kit-walk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        for d in ["a/.git", "b/c/.git", "b/c/d/.git", "e/f/g/h/.git", ".hidden/x/.git", "node_modules/y/.git", "direct/.git"] {
            std::fs::create_dir_all(base.join(d)).unwrap();
        }
        let mut found = BTreeSet::new();
        walk(&base, 0, &mut found);
        let names: Vec<String> = found.iter().map(|p| p.strip_prefix(&base).unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(names, vec!["a", "b/c", "direct"]);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn home_as_a_root_finds_repos_straight_in_it_and_skips_library_and_hidden_dirs() {
        // roots = ["~"], as on dev: repos sit directly in $HOME
        assert_eq!(expand("~"), home());
        let base = std::env::temp_dir().join(format!("kit-home-root-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        for d in ["direct/.git", "code/app/.git", "Library/Caches/x/.git", ".cache/y/.git", "target/z/.git"] {
            std::fs::create_dir_all(base.join(d)).unwrap();
        }
        let mut found = BTreeSet::new();
        walk(&base, 0, &mut found);
        let names: Vec<String> = found.iter().map(|p| p.strip_prefix(&base).unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(names, vec!["code/app", "direct"]);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn artifacts_and_temp_trees() {
        for (rel, want) in [("target", true), ("web/dist", true), ("node_modules/x/build", true), ("src", false), ("targets", false)] {
            assert_eq!(ARTIFACTS.is_match(rel), want, "{rel}");
        }
        assert!(TEMP_TREE.is_match("rustcXYZ"));
        assert!(TEMP_TREE.is_match("tmp.abc"));
        assert!(!TEMP_TREE.is_match("mytmp.abc"));
        assert!(VITEST_CACHE.is_match("abcdefghij_klmnopq-rs"));
        assert!(!VITEST_CACHE.is_match("abcdefghij_klmnopq-rst"));
    }

    #[test]
    fn expands_vars_as_python() {
        std::env::set_var("KIT_REAP_TEST_VAR", "/v");
        assert_eq!(expandvars("$KIT_REAP_TEST_VAR/x"), "/v/x");
        assert_eq!(expandvars("${KIT_REAP_TEST_VAR}"), "/v");
        assert_eq!(expandvars("$KIT_REAP_UNSET_VAR"), "$KIT_REAP_UNSET_VAR");
    }

    #[test]
    fn plist_and_cron_line() {
        let run = vec!["/h/.local/libexec/kit/kit".to_string()];
        let p = plist_text(&run, Path::new("/h/.local/state/devkit/reap.log"));
        assert!(p.contains("<key>ProgramArguments</key><array><string>/h/.local/libexec/kit/kit</string><string>reap</string></array>"));
        assert!(p.contains("<integer>600</integer>"));
        assert!(p.contains(&format!("<string>{LABEL}</string>")));
        assert_eq!(
            cron_line(&run, Path::new("/h/log dir/reap.log")),
            "*/10 * * * * nice -n 15 /h/.local/libexec/kit/kit reap >>'/h/log dir/reap.log' 2>&1 # devkit: kit reap"
        );
    }

    #[test]
    fn cron_line_is_replaced_not_added_and_removed() {
        let d = std::env::temp_dir().join(format!("kit-cron-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let tab = d.join("crontab.txt");
        std::fs::write(&tab, "0 1 * * * other\n").unwrap();
        let fake = d.join("crontab");
        std::fs::write(&fake, format!("#!/bin/sh\nf={}\nif [ \"$1\" = -l ]; then cat \"$f\" 2>/dev/null; else cat > \"$f\"; fi\n", tab.display())).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        for _ in 0..2 {
            assert_eq!(cron_schedule(&fake, &["/py".into(), "/kit".into()], &d.join("reap.log"), false), "cron (every 10 min)");
        }
        let text = std::fs::read_to_string(&tab).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines[0], "0 1 * * * other");
        assert_eq!(lines.iter().filter(|l| l.contains(CRON_TAG)).count(), 1);
        assert!(lines[1].contains("/kit reap"));
        cron_unschedule(&fake, CRON_TAG);
        assert_eq!(std::fs::read_to_string(&tab).unwrap(), "0 1 * * * other\n");
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn launchd_plist_dry_run() {
        let d = std::env::temp_dir().join(format!("kit-launchd-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let out = schedule(&["/py".into(), "/kit".into()], "Darwin", &d, true);
        assert_eq!(out, format!("launchd {LABEL} (every 10 min)"));
        let plist = std::fs::read_to_string(d.join("Library/LaunchAgents").join(format!("{LABEL}.plist"))).unwrap();
        assert!(plist.contains("<string>reap</string>"));
        assert!(plist.contains("600"));
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn background_session_toggles_once() {
        let d = std::env::temp_dir().join(format!("kit-plist-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join("x.plist");
        std::fs::write(&f, plist_text(&["k".into()], Path::new("/l"))).unwrap();
        background_session(&f, true);
        background_session(&f, true);
        assert_eq!(std::fs::read_to_string(&f).unwrap().matches(BACKGROUND).count(), 1);
        background_session(&f, false);
        assert!(!std::fs::read_to_string(&f).unwrap().contains("LimitLoadToSessionType"));
        std::fs::remove_dir_all(&d).unwrap();
    }
}
