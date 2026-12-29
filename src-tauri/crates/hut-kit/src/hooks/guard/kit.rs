//! What the guard asks kit about a repo (kit/bin/kit's toplevel, root_of, integration, home_branch,
//! flow, active_epic, rev, integrated, git) and hygiene.toml (hygiene.py's config).
//!
//! `toplevel` and `root_of` run on every call, so they read the filesystem the way git's discovery
//! does (the first `.git` up from the directory's physical path; a worktree's gitdir file and its
//! commondir) instead of spawning `git rev-parse`; with GIT_DIR and friends set they ask git. The
//! rest spawn git as kit does: they run only on the way to a deny (or a branch delete, a switch in
//! the main checkout).

use std::process::{Command, Stdio};

use super::py;

pub type R<T> = Result<T, String>;

// ---------- git ----------

/// kit's `git(cwd, *args, check=False)`: stdout stripped when git exits 0, else None.
pub fn git(cwd: &str, args: &[&str]) -> Option<String> {
    let (code, out, _) = run_git(cwd, args, None);
    (code == 0).then(|| out.trim_matches(py::is_space).to_string())
}

/// kit's `git(cwd, *args)` (check=True).
pub fn git_check(cwd: &str, args: &[&str]) -> R<String> {
    let (code, out, err) = run_git(cwd, args, None);
    if code != 0 {
        return Err(format!("RuntimeError('git {}: {}')", args.join(" "), err.trim()));
    }
    Ok(out.trim_matches(py::is_space).to_string())
}

/// (exit code, stdout, stderr) of `git -C cwd args`, stdin fed `input`.
pub fn run_git(cwd: &str, args: &[&str], input: Option<&str>) -> (i32, String, String) {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(cwd).args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
    cmd.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() });
    let Ok(mut child) = cmd.spawn() else { return (-1, String::new(), String::new()) };
    if let (Some(text), Some(mut stdin)) = (input, child.stdin.take()) {
        let text = text.to_string();
        // Fed from a thread so a large input can't deadlock against a full stdout pipe.
        std::thread::spawn(move || {
            use std::io::Write;
            let _ = stdin.write_all(text.as_bytes());
        });
    }
    match child.wait_with_output() {
        Ok(o) => (
            o.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&o.stdout).into_owned(),
            String::from_utf8_lossy(&o.stderr).into_owned(),
        ),
        Err(_) => (-1, String::new(), String::new()),
    }
}

/// Environment that changes git's repository discovery: then ask git itself.
fn git_env_overrides() -> bool {
    ["GIT_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES", "GIT_COMMON_DIR", "GIT_DISCOVERY_ACROSS_FILESYSTEM"]
        .iter()
        .any(|k| std::env::var_os(k).is_some())
}

/// A directory git accepts as a repository: a HEAD, and objects/ in it or in its commondir (a linked
/// worktree's git dir has only the former).
fn is_git_dir(d: &str) -> bool {
    if !py::isfile(&format!("{d}/HEAD")) {
        return false;
    }
    let common = match std::fs::read_to_string(format!("{d}/commondir")) {
        Ok(c) => py::join(d, c.trim_end_matches(['\n', '\r'])),
        Err(_) => d.to_string(),
    };
    py::isdir(&format!("{common}/objects"))
}

/// The git dir a `.git` file names (relative to the file's directory), when it is one.
fn gitfile_target(dir: &str) -> Option<Result<String, ()>> {
    let f = format!("{dir}/.git");
    let meta = std::fs::metadata(&f).ok()?;
    if meta.is_dir() {
        return is_git_dir(&f).then_some(Ok(f));
    }
    let text = std::fs::read_to_string(&f).map_err(|_| ()).ok()?;
    let Some(rest) = text.strip_prefix("gitdir: ") else { return Some(Err(())) };
    let target = rest.trim_end_matches(['\n', '\r']);
    let target = py::realpath(&py::join(dir, target));
    Some(if is_git_dir(&target) { Ok(target) } else { Err(()) })
}

/// (worktree top, its git dir) for a directory, by git's discovery rules; None outside a work tree.
fn discover(dir: &str) -> Option<(String, String)> {
    let mut p = py::realpath(dir);
    loop {
        match gitfile_target(&p) {
            Some(Ok(gd)) => return Some((p, gd)),
            Some(Err(())) => return None, // git: "not a git repository"
            None => {}
        }
        if is_git_dir(&p) {
            return None; // inside a git dir (or a bare repo): no work tree
        }
        if p == "/" {
            return None;
        }
        p = py::parent(&p);
    }
}

/// kit's `toplevel(path)`: the work tree holding path (a file: its directory), or None.
pub fn toplevel(path: &str) -> Option<String> {
    let mut p = path.to_string();
    if !py::isdir(&p) {
        p = py::dirname(&p);
    }
    while !py::exists(&p) {
        let up = py::dirname(&p);
        if up == p || up.is_empty() {
            break;
        }
        p = up;
    }
    if p.is_empty() {
        p = ".".into();
    }
    if git_env_overrides() {
        return git(&p, &["rev-parse", "--show-toplevel"]).filter(|s| !s.is_empty());
    }
    discover(&p).map(|(top, _)| top)
}

/// kit's `root_of(top)`: the main checkout, the parent of the common git dir.
pub fn root_of(top: &str) -> R<String> {
    if !git_env_overrides() {
        if let Some((_, gd)) = discover(top) {
            let common = match std::fs::read_to_string(format!("{gd}/commondir")) {
                Ok(c) => py::realpath(&py::join(&gd, c.trim_end_matches(['\n', '\r']))),
                Err(_) => gd,
            };
            return Ok(py::parent(&common));
        }
    }
    let common = git_check(top, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
    Ok(py::parent(&py::normpath(&common)))
}

/// kit's `rev(root, ref)`.
pub fn rev(root: &str, r: &str) -> Option<String> {
    git(root, &["rev-parse", "-q", "--verify", &format!("{r}^{{commit}}")]).filter(|s| !s.is_empty())
}

// ---------- config files ----------

pub type Table = toml::Table;

fn parse_toml(text: &str) -> Result<Table, String> {
    text.parse::<Table>().map_err(|e| e.to_string().trim().replace('\n', " "))
}

/// kit's `load(top)`: the main checkout's .devkit.toml (a broken one is an error, as in kit).
pub fn load(root: &str) -> R<Table> {
    let f = format!("{root}/.devkit.toml");
    if !py::isfile(&f) {
        return Ok(Table::new());
    }
    let text = std::fs::read_to_string(&f).map_err(|e| e.to_string())?;
    parse_toml(&text).map_err(|e| format!("TOMLDecodeError('{e}')"))
}

/// kit's `user_config(name)`: ~/.config/devkit/<name> ($XDG_CONFIG_HOME); empty if missing or broken.
pub fn user_config(name: &str) -> Table {
    let base = match std::env::var("XDG_CONFIG_HOME") {
        Ok(x) if !x.is_empty() => x,
        _ => format!("{}/.config", py::home().unwrap_or_default()),
    };
    std::fs::read_to_string(format!("{base}/devkit/{name}"))
        .ok()
        .and_then(|t| parse_toml(&t).ok())
        .unwrap_or_default()
}

/// `str(v)` for a TOML value, as Python prints what tomllib gives.
pub fn py_str(v: &toml::Value) -> String {
    match v {
        toml::Value::String(s) => s.clone(),
        toml::Value::Integer(i) => i.to_string(),
        toml::Value::Float(f) => super::json::float_repr(*f),
        toml::Value::Boolean(b) => if *b { "True" } else { "False" }.into(),
        toml::Value::Datetime(d) => d.to_string(),
        toml::Value::Array(a) => format!("[{}]", a.iter().map(py_repr).collect::<Vec<_>>().join(", ")),
        toml::Value::Table(t) => format!(
            "{{{}}}",
            t.iter().map(|(k, v)| format!("'{k}': {}", py_repr(v))).collect::<Vec<_>>().join(", ")
        ),
    }
}

/// `repr(v)` for a TOML value (inside a list or dict's str).
fn py_repr(v: &toml::Value) -> String {
    match v {
        toml::Value::String(s) => format!("'{s}'"),
        other => py_str(other),
    }
}

fn truthy(v: Option<&toml::Value>) -> bool {
    match v {
        None => false,
        Some(toml::Value::String(s)) => !s.is_empty(),
        Some(toml::Value::Integer(i)) => *i != 0,
        Some(toml::Value::Float(f)) => *f != 0.0,
        Some(toml::Value::Boolean(b)) => *b,
        Some(toml::Value::Array(a)) => !a.is_empty(),
        Some(toml::Value::Table(t)) => !t.is_empty(),
        Some(toml::Value::Datetime(_)) => true,
    }
}

/// `cfg.get(key)` when truthy, as a string.
fn cfg_str(cfg: &Table, key: &str) -> Option<String> {
    let v = cfg.get(key);
    truthy(v).then(|| py_str(v.unwrap()))
}

// ---------- integration branch ----------

static EPIC_KEY: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"^[A-Z][A-Z0-9_]+-\d+").unwrap());

/// kit's `EPIC_KEY.match(s)`: the key at the start of s.
pub fn epic_key_match(s: &str) -> Option<&str> {
    EPIC_KEY.find(s).map(|m| m.as_str())
}

fn origin_owner(root: &str) -> String {
    static OWNER: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"[:/]([^/:]+)/[^/]+?(?:\.git)?/?$").unwrap());
    let url = git(root, &["remote", "get-url", "origin"]).unwrap_or_default();
    OWNER
        .captures(url.trim_matches(py::is_space))
        .map(|c| c[1].to_lowercase())
        .unwrap_or_default()
}

/// kit's `flow(top)`: "main" or "epic".
pub fn flow(top: &str) -> R<String> {
    let root = root_of(top)?;
    let cfg = load(&root)?;
    if let Some(toml::Value::String(f)) = cfg.get("flow") {
        if f == "main" || f == "epic" {
            return Ok(f.clone());
        }
    }
    let epics = user_config("epics.toml");
    let owners: Vec<String> = match epics.get("owners") {
        Some(toml::Value::Array(a)) => a.iter().map(|o| py_str(o).to_lowercase()).collect(),
        Some(toml::Value::String(s)) => s.chars().map(|c| c.to_lowercase().to_string()).collect(),
        Some(toml::Value::Table(t)) => t.keys().map(|k| k.to_lowercase()).collect(),
        _ => Vec::new(),
    };
    Ok(if !owners.is_empty() && owners.contains(&origin_owner(&root)) { "epic" } else { "main" }.into())
}

/// Whether epics are Jira's here (ops/epic.rs's `tracker`), so commits name a child issue.
pub fn has_tracker() -> bool {
    user_config("epics.toml").contains_key("jira") || std::env::var("KIT_JIRA_SITE").is_ok_and(|v| !v.is_empty())
}

/// kit's `home_branch(top)`.
pub fn home_branch(top: &str) -> R<String> {
    let root = root_of(top)?;
    if flow(&root)? != "epic" {
        return integration(&root);
    }
    if let Some(m) = cfg_str(&load(&root)?, "main") {
        return Ok(m);
    }
    if let Some(head) = git(&root, &["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]) {
        if let Some(b) = head.strip_prefix("origin/") {
            return Ok(b.to_string());
        }
    }
    Ok(if rev(&root, "refs/heads/master").is_some() && rev(&root, "refs/heads/main").is_none() {
        "master"
    } else {
        "main"
    }
    .into())
}

/// kit's `active_epic(top)`.
pub fn active_epic(top: &str) -> R<Option<String>> {
    let root = root_of(top)?;
    if flow(&root)? != "epic" {
        return Ok(None);
    }
    let pinned = git(&root, &["config", "devkit.mainPinned"]).unwrap_or_default();
    let full = epic_key_match(&pinned).is_some_and(|k| k.len() == pinned.len())
        || (!pinned.is_empty()
            && git(&root, &["config", &format!("branch.{pinned}.devkitEpicSummary")]).is_some_and(|s| !s.is_empty()));
    Ok((full && rev(&root, &format!("refs/heads/{pinned}")).is_some()).then_some(pinned))
}

/// kit's `integration(top)`.
pub fn integration(top: &str) -> R<String> {
    let root = root_of(top)?;
    if flow(&root)? == "epic" {
        if let Some(e) = active_epic(&root)? {
            return Ok(e);
        }
        return home_branch(&root);
    }
    if let Some(p) = git(&root, &["config", "devkit.mainPinned"]).filter(|s| !s.is_empty()) {
        return Ok(p);
    }
    if let Some(m) = cfg_str(&load(&root)?, "main") {
        return Ok(m);
    }
    // detected_integration
    if let Some(cached) = git(&root, &["config", "devkit.main"]).filter(|s| !s.is_empty()) {
        if rev(&root, &format!("refs/heads/{cached}")).is_some() {
            return Ok(cached);
        }
    }
    let mut found = git(&root, &["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"])
        .and_then(|h| h.strip_prefix("origin/").map(str::to_string));
    for name in ["main", "master"] {
        if found.is_none() && rev(&root, &format!("refs/heads/{name}")).is_some() {
            found = Some(name.to_string());
        }
    }
    if let Some(f) = &found {
        run_git(&root, &["config", "devkit.main", f], None);
    }
    Ok(found.unwrap_or_else(|| "main".into()))
}

/// kit's `integrated(root, branch, target)`: whether branch's content is already in target.
pub fn integrated(root: &str, branch: &str, target: &str) -> bool {
    let (Some(b), Some(t)) = (rev(root, branch), rev(root, target)) else { return false };
    if b == t || run_git(root, &["merge-base", "--is-ancestor", &b, &t], None).0 == 0 {
        return true;
    }
    let Some(base) = git(root, &["merge-base", &t, &b]).filter(|s| !s.is_empty()) else { return false };
    if run_git(root, &["diff", "--quiet", "--no-ext-diff", &base, &b], None).0 == 0 {
        return true;
    }
    let Some(t_tree) = git(root, &["rev-parse", &format!("{t}^{{tree}}")]) else { return false };
    if git(root, &["rev-parse", &format!("{b}^{{tree}}")]).as_deref() == Some(t_tree.as_str()) {
        return true;
    }
    let (code, out, _) = run_git(root, &["merge-tree", "--write-tree", &t, &b], None);
    if code == 0 && out.split('\n').next() == Some(t_tree.as_str()) {
        return true;
    }
    let patch_ids = |text: &str| -> std::collections::HashSet<String> {
        let out = run_git(root, &["patch-id", "--stable"], Some(text)).1;
        out.lines()
            .filter(|l| !l.trim().is_empty())
            .filter_map(|l| l.split_whitespace().next().map(str::to_string))
            .collect()
    };
    let diff = run_git(root, &["diff", "--no-color", "--no-ext-diff", "--full-index", &base, &b], None).1;
    let mine = patch_ids(&diff);
    if mine.is_empty() {
        return false;
    }
    let log = run_git(
        root,
        &["log", "-p", "--no-color", "--no-ext-diff", "--full-index", "--no-merges", "--max-count=500", &format!("{base}..{t}")],
        None,
    )
    .1;
    !mine.is_disjoint(&patch_ids(&log))
}

// ---------- hygiene.toml ----------

/// hygiene.py's `config()`, the keys the guard reads.
pub struct Config {
    pub table: Table,
}

impl Config {
    /// ~/.config/devkit/hygiene.toml over the defaults; a broken file says so on stderr.
    pub fn load() -> R<Config> {
        let f = format!("{}/.config/devkit/hygiene.toml", py::home().unwrap_or_default());
        let mut table = Table::new();
        if py::isfile(&f) {
            match std::fs::read(&f) {
                Ok(bytes) => {
                    let text = String::from_utf8(bytes).map_err(|e| format!("UnicodeDecodeError({e})"))?;
                    match parse_toml(&text) {
                        Ok(t) => table = t,
                        Err(e) => eprintln!("kit: {f}: {e}; using defaults"),
                    }
                }
                Err(e) => eprintln!("kit: {f}: {e}; using defaults"),
            }
        }
        Ok(Config { table })
    }

    /// `float(cfg["build_min_free_gb"])`.
    pub fn build_min_free_gb(&self) -> R<f64> {
        match self.table.get("build_min_free_gb") {
            None => Ok(40.0),
            Some(v) => py_float(v),
        }
    }

    /// `int(cfg["max_heavy_builds"])`.
    pub fn max_heavy_builds(&self) -> R<i64> {
        match self.table.get("max_heavy_builds") {
            None => {
                // SAFETY: sysconf has no preconditions.
                let n = unsafe { libc::sysconf(libc::_SC_NPROCESSORS_ONLN) };
                let n = if n > 0 { n as i64 } else { 4 };
                Ok((n / 3).max(2))
            }
            Some(v) => py_int(v),
        }
    }

    /// `cfg["site_from_main"]` (truthy).
    pub fn site_from_main(&self) -> bool {
        truthy(self.table.get("site_from_main"))
    }

    /// `cfg.get("outside_ok") or []`, each as `str(p)`.
    pub fn outside_ok(&self) -> R<Vec<String>> {
        let v = self.table.get("outside_ok");
        if !truthy(v) {
            return Ok(Vec::new());
        }
        match v.unwrap() {
            toml::Value::Array(a) => Ok(a.iter().map(py_str).collect()),
            toml::Value::String(s) => Ok(s.chars().map(String::from).collect()),
            toml::Value::Table(t) => Ok(t.keys().cloned().collect()),
            other => Err(format!("TypeError: '{}' object is not iterable", other.type_str())),
        }
    }
}

fn py_float(v: &toml::Value) -> R<f64> {
    match v {
        toml::Value::Integer(i) => Ok(*i as f64),
        toml::Value::Float(f) => Ok(*f),
        toml::Value::Boolean(b) => Ok(f64::from(u8::from(*b))),
        toml::Value::String(s) => {
            let t = s.trim_matches(py::is_space).replace('_', "");
            match t.to_ascii_lowercase().as_str() {
                "inf" | "+inf" | "infinity" | "+infinity" => Ok(f64::INFINITY),
                "-inf" | "-infinity" => Ok(f64::NEG_INFINITY),
                "nan" | "+nan" | "-nan" => Ok(f64::NAN),
                _ => t.parse().map_err(|_| format!("ValueError: could not convert string to float: '{s}'")),
            }
        }
        other => Err(format!("TypeError: float() argument must be a string or a real number, not '{}'", other.type_str())),
    }
}

fn py_int(v: &toml::Value) -> R<i64> {
    match v {
        toml::Value::Integer(i) => Ok(*i),
        toml::Value::Float(f) if f.is_finite() => Ok(f.trunc() as i64),
        toml::Value::Boolean(b) => Ok(i64::from(*b)),
        toml::Value::String(s) => s
            .trim_matches(py::is_space)
            .replace('_', "")
            .parse()
            .map_err(|_| format!("ValueError: invalid literal for int() with base 10: '{s}'")),
        other => Err(format!("TypeError: int() argument must be a string or a number, not '{}'", other.type_str())),
    }
}
