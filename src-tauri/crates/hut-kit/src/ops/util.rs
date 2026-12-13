//! What the ops commands share and kit/bin/kit gives them in Python: git and
//! the repo's flow (integration branch, epic), .devkit.toml and ~/.config/devkit
//! files, desktop notifications, kit itself as a subprocess, secrets, Python's
//! timestamp parsing and its `print` (which ignores a closed pipe here).
//!
//! Private to ops/ for now; the repo, config and git helpers are the ones
//! hut-kit's core/ is getting (see kit/PORT.md), and move there when it lands.

use std::ffi::OsStr;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::pyjson::Json;

// ---------- output ----------

/// Python's `print(text)`: stdout, a newline, flushed, a closed pipe ignored.
pub fn out(text: &str) {
    let mut o = std::io::stdout().lock();
    let _ = o
        .write_all(text.as_bytes())
        .and_then(|()| o.write_all(b"\n"));
    let _ = o.flush();
}

/// `print(text, file=sys.stderr)`.
pub fn err(text: &str) {
    let mut o = std::io::stderr().lock();
    let _ = o
        .write_all(text.as_bytes())
        .and_then(|()| o.write_all(b"\n"));
    let _ = o.flush();
}

/// A Python module's docstring (the text between its first pair of `"""`), as
/// `print(__doc__)` prints it. The docstrings ported here hold no escapes.
pub fn doc(src: &'static str) -> &'static str {
    let start = src.find("\"\"\"").map_or(0, |i| i + 3);
    let len = src[start..].find("\"\"\"").unwrap_or(0);
    &src[start..start + len]
}

/// `s[:n]` (code points, as Python slices).
pub fn take(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// `str.splitlines()`: every line boundary Python knows, no terminators kept.
pub fn splitlines(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut it = s.char_indices().peekable();
    while let Some((i, c)) = it.next() {
        let end = match c {
            '\r' => {
                if let Some((_, '\n')) = it.peek() {
                    it.next();
                    i + 2
                } else {
                    i + 1
                }
            }
            '\n' | '\x0b' | '\x0c' | '\x1c' | '\x1d' | '\x1e' | '\u{85}' | '\u{2028}'
            | '\u{2029}' => i + c.len_utf8(),
            _ => continue,
        };
        out.push(&s[start..i]);
        start = end;
    }
    if start < s.len() {
        out.push(&s[start..]);
    }
    out
}

/// `int(s)` for an argparse `type=int` argument: optional sign, ASCII digits,
/// surrounding whitespace and `_` between digits. None where Python would
/// raise (and then argparse prints the error: the caller falls through).
pub fn py_int(s: &str) -> Option<i64> {
    let t = s.trim();
    let (neg, digits) = match t.as_bytes().first()? {
        b'-' => (true, &t[1..]),
        b'+' => (false, &t[1..]),
        _ => (false, t),
    };
    if digits.is_empty()
        || digits.starts_with('_')
        || digits.ends_with('_')
        || digits.contains("__")
        || !digits.chars().all(|c| c.is_ascii_digit() || c == '_')
    {
        return None;
    }
    let v: i64 = digits.replace('_', "").parse().ok()?;
    Some(if neg { -v } else { v })
}

// ---------- processes ----------

/// Runs a command with stdin closed (or fed `input`), capturing its output,
/// killed after `timeout`. Ok(None): it timed out.
pub fn run_capture(
    mut cmd: Command,
    input: Option<&[u8]>,
    timeout: Option<Duration>,
) -> std::io::Result<Option<Output>> {
    cmd.stdin(if input.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    if let Some(data) = input {
        let mut stdin = child.stdin.take().unwrap();
        let data = data.to_vec();
        std::thread::spawn(move || {
            let _ = stdin.write_all(&data);
        });
    }
    let mut so = child.stdout.take().unwrap();
    let mut se = child.stderr.take().unwrap();
    let t1 = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = so.read_to_end(&mut b);
        b
    });
    let t2 = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = se.read_to_end(&mut b);
        b
    });
    let status = match timeout {
        None => child.wait()?,
        Some(t) => {
            let end = Instant::now() + t;
            loop {
                if let Some(s) = child.try_wait()? {
                    break s;
                }
                if Instant::now() >= end {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Ok(None);
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    };
    Ok(Some(Output {
        status,
        stdout: t1.join().unwrap_or_default(),
        stderr: t2.join().unwrap_or_default(),
    }))
}

pub fn text(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

/// A shell command (`subprocess.run(cmd, shell=True)`), output streamed to
/// ours; its exit code (a signal: -N, as Python reports it).
pub fn sh(cmd: &str, cwd: &Path, env: &[(&str, &str)]) -> i32 {
    let mut c = Command::new("/bin/sh");
    c.arg("-c").arg(cmd).current_dir(cwd);
    for (k, v) in env {
        c.env(k, v);
    }
    match c.status() {
        Ok(s) => code_of(s),
        Err(_) => 127,
    }
}

pub fn code_of(s: std::process::ExitStatus) -> i32 {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = s.signal() {
            return -sig;
        }
    }
    s.code().unwrap_or(1)
}

/// kit as a subprocess: `$KIT_BIN` (tests put a fake there), else this binary.
pub fn kit_command(args: &[&str]) -> Command {
    let exe = std::env::var_os("KIT_BIN")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::current_exe().ok())
        .unwrap_or_else(|| PathBuf::from("kit"));
    let mut c = Command::new(exe);
    c.args(args);
    c
}

/// Runs `kit <args>` detached (its own session, stdin closed), output appended
/// to `log`, so the caller returns at once (kit/bin/kit's spawn).
pub fn spawn_self(args: &[&OsStr], log: Option<&Path>) {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let mut c = Command::new(exe);
    c.args(args).stdin(Stdio::null());
    match log.and_then(|l| {
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(l)
            .ok()
    }) {
        Some(f) => {
            let f2 = f.try_clone().ok();
            c.stdout(f);
            c.stderr(f2.map_or(Stdio::null(), Stdio::from));
        }
        None => {
            c.stdout(Stdio::null()).stderr(Stdio::null());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            c.pre_exec(|| {
                libc_setsid();
                Ok(())
            });
        }
    }
    let _ = c.spawn();
}

#[cfg(unix)]
fn libc_setsid() {
    extern "C" {
        fn setsid() -> i32;
    }
    unsafe {
        setsid();
    }
}

pub fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|d| d.join(name))
        .find(|p| is_executable(p))
}

fn is_executable(p: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        p.metadata()
            .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        p.is_file()
    }
}

// ---------- git and the repo ----------

/// `kit.git(cwd, *args, check=False)`: stdout stripped, None on failure.
pub fn git<S: AsRef<OsStr>>(cwd: &Path, args: &[S]) -> Option<String> {
    let o = git_out(cwd, args, &[], None)?;
    o.status
        .success()
        .then(|| text(&o.stdout).trim().to_string())
}

/// `kit.git(cwd, *args)` (check=True): Err is "git ARGS: STDERR".
pub fn git_check<S: AsRef<OsStr>>(cwd: &Path, args: &[S]) -> Result<String, String> {
    match git_out(cwd, args, &[], None) {
        Some(o) if o.status.success() => Ok(text(&o.stdout).trim().to_string()),
        o => {
            let a: Vec<String> = args
                .iter()
                .map(|a| a.as_ref().to_string_lossy().into_owned())
                .collect();
            let e = o
                .map(|o| text(&o.stderr).trim().to_string())
                .unwrap_or_default();
            Err(format!("git {}: {}", a.join(" "), e))
        }
    }
}

/// `kit.run_git`: the whole Output (None: git couldn't run, or timed out).
pub fn git_out<S: AsRef<OsStr>>(
    cwd: &Path,
    args: &[S],
    env: &[(&str, String)],
    timeout: Option<Duration>,
) -> Option<Output> {
    let mut c = Command::new("git");
    c.arg("-C").arg(cwd).args(args);
    for (k, v) in env {
        c.env(k, v);
    }
    run_capture(c, None, timeout).ok().flatten()
}

pub fn toplevel(path: &Path) -> Option<PathBuf> {
    let mut p = path.to_path_buf();
    if !p.is_dir() {
        p = p.parent().map(Path::to_path_buf).unwrap_or(p);
    }
    while !p.exists() {
        match p.parent() {
            Some(q) => p = q.to_path_buf(),
            None => break,
        }
    }
    git(&p, &["rev-parse", "--show-toplevel"])
        .filter(|t| !t.is_empty())
        .map(PathBuf::from)
}

/// The main checkout: the one holding the common git dir.
pub fn root_of(top: &Path) -> Result<PathBuf, String> {
    let d = git_check(
        top,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )?;
    Ok(Path::new(&d)
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default())
}

pub fn state_dir(top: &Path, common: bool) -> Result<PathBuf, String> {
    let which = if common {
        "--git-common-dir"
    } else {
        "--git-dir"
    };
    let d = git_check(top, &["rev-parse", "--path-format=absolute", which])?;
    let p = Path::new(&d).join("devkit");
    let _ = std::fs::create_dir(&p);
    Ok(p)
}

pub fn rev(root: &Path, r: &str) -> Option<String> {
    git(
        root,
        &["rev-parse", "-q", "--verify", &format!("{r}^{{commit}}")],
    )
}

pub fn ahead_count(root: &Path, branch: &str, target: &str) -> i64 {
    git(
        root,
        &["rev-list", "--count", &format!("{target}..{branch}")],
    )
    .and_then(|s| s.parse().ok())
    .unwrap_or(0)
}

/// A TOML file as JSON values (tables in key order); Ok(None) when missing.
pub fn load_toml(path: &Path) -> Result<Option<Json>, String> {
    let Ok(s) = std::fs::read_to_string(path) else {
        return Ok(None);
    };
    let t: toml::Table = toml::from_str(&s)
        .map_err(|e: toml::de::Error| format!("{}: {}", path.display(), e.message()))?;
    Ok(Some(toml_json(toml::Value::Table(t))))
}

pub fn toml_json(v: toml::Value) -> Json {
    match v {
        toml::Value::String(s) => Json::Str(s),
        toml::Value::Integer(i) => Json::Int(i),
        toml::Value::Float(f) => Json::Float(f),
        toml::Value::Boolean(b) => Json::Bool(b),
        toml::Value::Datetime(d) => Json::Str(d.to_string()),
        toml::Value::Array(a) => Json::Arr(a.into_iter().map(toml_json).collect()),
        toml::Value::Table(t) => Json::Obj(t.into_iter().map(|(k, v)| (k, toml_json(v))).collect()),
    }
}

/// The repo's .devkit.toml (kit.load), None if it has none.
pub fn load_manifest(top: &Path) -> Result<Option<Json>, String> {
    let m = top.join(".devkit.toml");
    if !m.is_file() {
        return Ok(None);
    }
    load_toml(&m)
}

pub fn config_base() -> PathBuf {
    std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".config"))
}

pub fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default()
}

/// ~/.config/devkit/<name>, parsed; {} if missing or broken (kit.user_config).
pub fn user_config(name: &str) -> Json {
    load_toml(&config_base().join("devkit").join(name))
        .ok()
        .flatten()
        .unwrap_or_else(Json::obj)
}

pub fn origin_owner(root: &Path) -> String {
    let url = git(root, &["remote", "get-url", "origin"]).unwrap_or_default();
    let re = regex::Regex::new(r"[:/]([^/:]+)/[^/]+?(?:\.git)?/?$").unwrap();
    re.captures(url.trim())
        .map(|c| c[1].to_lowercase())
        .unwrap_or_default()
}

/// "main" or "epic" (kit.flow).
pub fn flow(top: &Path) -> Result<&'static str, String> {
    let root = root_of(top)?;
    let cfg = load_manifest(&root)?.unwrap_or_else(Json::obj);
    match cfg.at("flow").str() {
        Some("main") => return Ok("main"),
        Some("epic") => return Ok("epic"),
        _ => {}
    }
    let owners: Vec<String> = user_config("epics.toml")
        .at("owners")
        .arr()
        .iter()
        .map(|o| o.py_str().to_lowercase())
        .collect();
    Ok(
        if !owners.is_empty() && owners.contains(&origin_owner(&root)) {
            "epic"
        } else {
            "main"
        },
    )
}

pub fn epic_key(s: &str) -> bool {
    regex::Regex::new(r"^[A-Z][A-Z0-9_]+-\d+$")
        .unwrap()
        .is_match(s)
}

pub fn home_branch(top: &Path) -> Result<String, String> {
    let root = root_of(top)?;
    if flow(&root)? != "epic" {
        return integration(&root);
    }
    let cfg = load_manifest(&root)?.unwrap_or_else(Json::obj);
    if cfg.at("main").truthy() {
        return Ok(cfg.at("main").py_str());
    }
    if let Some(h) = git(
        &root,
        &["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"],
    ) {
        if let Some(b) = h.strip_prefix("origin/") {
            return Ok(b.to_string());
        }
    }
    Ok(
        if rev(&root, "refs/heads/master").is_some() && rev(&root, "refs/heads/main").is_none() {
            "master".into()
        } else {
            "main".into()
        },
    )
}

pub fn active_epic(top: &Path) -> Result<Option<String>, String> {
    let root = root_of(top)?;
    if flow(&root)? != "epic" {
        return Ok(None);
    }
    let pinned = git(&root, &["config", "devkit.mainPinned"]).filter(|p| !p.is_empty());
    Ok(pinned.filter(|p| epic_key(p) && rev(&root, &format!("refs/heads/{p}")).is_some()))
}

pub fn integration(top: &Path) -> Result<String, String> {
    Ok(integration_source(top)?.0)
}

pub fn integration_source(top: &Path) -> Result<(String, String), String> {
    let root = root_of(top)?;
    if flow(&root)? == "epic" {
        if let Some(e) = active_epic(&root)? {
            return Ok((e, "the active epic (kit epic start)".into()));
        }
        return Ok((
            home_branch(&root)?,
            "epic flow, no active epic: `kit epic start KEY` (or --new)".into(),
        ));
    }
    if let Some(p) = git(&root, &["config", "devkit.mainPinned"]).filter(|p| !p.is_empty()) {
        return Ok((p, "pinned for this clone (kit main)".into()));
    }
    let cfg = load_manifest(&root)?.unwrap_or_else(Json::obj);
    if cfg.at("main").truthy() {
        return Ok((cfg.at("main").py_str(), ".devkit.toml".into()));
    }
    Ok(detected_integration(&root))
}

fn detected_integration(root: &Path) -> (String, String) {
    if let Some(c) = git(root, &["config", "devkit.main"]).filter(|c| !c.is_empty()) {
        if rev(root, &format!("refs/heads/{c}")).is_some() {
            return (c, "devkit.main (cached)".into());
        }
    }
    let mut found = git(
        root,
        &["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"],
    )
    .and_then(|h| h.strip_prefix("origin/").map(str::to_string));
    for name in ["main", "master"] {
        if found.is_none() && rev(root, &format!("refs/heads/{name}")).is_some() {
            found = Some(name.into());
        }
    }
    match found {
        Some(f) => {
            let _ = git_out(root, &["config", "devkit.main", &f], &[], None);
            (f, "detected".into())
        }
        None => ("main".into(), "default".into()),
    }
}

/// `git worktree list --porcelain`: (path, branch) per worktree.
pub fn git_worktrees(root: &Path) -> Vec<(PathBuf, Option<String>)> {
    let mut out: Vec<(PathBuf, Option<String>)> = Vec::new();
    for line in git(root, &["worktree", "list", "--porcelain"])
        .unwrap_or_default()
        .lines()
    {
        let (key, val) = line.split_once(' ').unwrap_or((line, ""));
        if key == "worktree" {
            out.push((PathBuf::from(val), None));
        } else if key == "branch" {
            if let Some(w) = out.last_mut() {
                w.1 = Some(val.strip_prefix("refs/heads/").unwrap_or(val).to_string());
            }
        }
    }
    out
}

// ---------- notifications ----------

/// kit.notify: a desktop notification, unless KIT_NO_NOTIFY.
pub fn notify(title: &str, msg: &str) {
    if std::env::var_os("KIT_NO_NOTIFY").is_some_and(|v| !v.is_empty()) {
        return;
    }
    let msg = take(msg, 200);
    let cmd = if cfg!(target_os = "macos") {
        let q = |t: &str| t.replace('\\', "/").replace('"', "'");
        let mut c = Command::new("osascript");
        c.arg("-e").arg(format!(
            "display notification \"{}\" with title \"{}\"",
            q(&msg),
            q(title)
        ));
        c
    } else if which("notify-send").is_some() {
        let mut c = Command::new("notify-send");
        c.arg(title).arg(&msg);
        c
    } else {
        return;
    };
    let _ = run_capture(cmd, None, None);
}

// ---------- secrets ----------

/// `secret.get(name)` through `kit secret get NAME` (this binary): the value,
/// or Err with secret.Missing's message ("no secret 'spaces'"). The value is
/// never printed or logged.
pub fn secret_get(name: &str) -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("no secret {name:?} ({e})"))?;
    let mut c = Command::new(exe);
    c.args(["secret", "get", name]);
    let o = run_capture(c, None, None)
        .ok()
        .flatten()
        .ok_or_else(|| format!("no secret '{name}' (kit secret didn't run)"))?;
    if o.status.success() {
        return Ok(text(&o.stdout).trim_end().to_string());
    }
    let e = text(&o.stderr);
    let e = e.trim();
    let e = e.strip_prefix("kit secret: ").unwrap_or(e);
    let e = e.split(". Store it with: ").next().unwrap_or(e);
    Err(if e.is_empty() {
        format!("no secret '{name}'")
    } else {
        e.to_string()
    })
}

// ---------- time ----------

pub fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// (y, m, d, hh, mm, ss) of a UNIX time, UTC.
pub fn civil(t: i64) -> (i64, i64, i64, i64, i64, i64) {
    let days = t.div_euclid(86400);
    let secs = t.rem_euclid(86400);
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    (y, m, d, secs / 3600, secs / 60 % 60, secs % 60)
}

/// `datetime.fromisoformat(s.replace("Z", "+00:00"))` as a UNIX time, and
/// whether it carried an offset. None where Python raises ValueError. A naive
/// time is read as UTC.
pub fn iso(s: &str) -> Option<(f64, bool)> {
    let s = s.replace('Z', "+00:00");
    let b = s.as_bytes();
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let t = s.get(r)?;
        t.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| t.parse().ok())?
    };
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let (y, mo, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    if !(1..=12).contains(&mo) || d < 1 || d > month_days(y, mo) {
        return None;
    }
    // whole microseconds, then one division: what timedelta / timedelta(seconds=1) gives
    let mut t: i64 = days_from_civil(y, mo, d) * 86_400_000_000;
    let rest = &s[10..];
    if rest.is_empty() {
        return Some((t as f64 / 1e6, false));
    }
    let sep = rest.chars().next()?;
    if sep.is_ascii_digit() || sep.len_utf8() != 1 {
        return None;
    }
    let rest = &rest[1..];
    // time: HH[:MM[:SS[.f+]]] then an optional ±HH:MM[:SS[.f]]
    let (time, tz) = match rest.find(['+', '-']) {
        Some(i) => (&rest[..i], Some(&rest[i..])),
        None => (rest, None),
    };
    let (hms, frac) = match time.split_once(['.', ',']) {
        Some((a, f)) => (a, Some(f)),
        None => (time, None),
    };
    let parts: Vec<&str> = hms.split(':').collect();
    if parts.is_empty()
        || parts.len() > 3
        || parts
            .iter()
            .any(|p| p.len() != 2 || !p.bytes().all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    let p: Vec<i64> = parts.iter().map(|x| x.parse().unwrap()).collect();
    let (h, mi, se) = (p[0], *p.get(1).unwrap_or(&0), *p.get(2).unwrap_or(&0));
    if h > 23 || mi > 59 || se > 59 || (frac.is_some() && parts.len() < 3) {
        return None;
    }
    t += (h * 3600 + mi * 60 + se) * 1_000_000;
    if let Some(f) = frac {
        if f.is_empty() || !f.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let f6 = &f[..f.len().min(6)];
        let us: i64 = format!("{f6:0<6}").parse().ok()?;
        t += us;
    }
    let Some(tz) = tz else {
        return Some((t as f64 / 1e6, false));
    };
    let sign = if tz.starts_with('-') { -1 } else { 1 };
    let tz = &tz[1..];
    let (hh, mm) = match tz.len() {
        4 => (tz.get(0..2)?, tz.get(2..4)?),
        _ => {
            let (a, b) = tz.split_once(':')?;
            (a, b.get(0..2)?)
        }
    };
    let off = (hh.parse::<i64>().ok()? * 3600 + mm.parse::<i64>().ok()? * 60) * 1_000_000;
    Some(((t - sign * off) as f64 / 1e6, true))
}

fn month_days(y: i64, m: i64) -> i64 {
    match m {
        2 if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

// ---------- encodings ----------

pub fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// `urllib.parse.quote(s, safe)`.
pub fn quote(s: &str, safe: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"_.-~".contains(&b) || safe.as_bytes().contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `urllib.parse.urlencode(pairs)` (quote_plus on keys and values).
pub fn urlencode(pairs: &[(&str, &str)]) -> String {
    let qp = |s: &str| quote(s, " ").replace(' ', "+");
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", qp(k), qp(v)))
        .collect::<Vec<_>>()
        .join("&")
}

/// A fresh private directory under $TMPDIR (tempfile.TemporaryDirectory);
/// removed when dropped.
pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new(prefix: &str) -> std::io::Result<TempDir> {
        let base = std::env::temp_dir();
        let seed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for i in 0..100u32 {
            let name = format!(
                "{prefix}{:x}{:x}{i}",
                seed & 0xffff_ffff,
                std::process::id()
            );
            let p = base.join(name);
            let mut b = std::fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                b.mode(0o700);
            }
            match b.create(&p) {
                Ok(()) => return Ok(TempDir(p)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
        Err(std::io::Error::other("no temporary directory"))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_times() {
        assert_eq!(iso("1970-01-01T00:00:00Z"), Some((0.0, true)));
        assert_eq!(
            iso("2026-11-24T00:01:30Z").unwrap().0 - iso("2026-11-24T00:00:00Z").unwrap().0,
            90.0
        );
        assert_eq!(
            iso("2026-11-24T02:00:00+02:00").unwrap().0,
            iso("2026-11-24T00:00:00Z").unwrap().0
        );
        assert_eq!(iso("2026-11-24T00:00:00.5Z").unwrap().0 % 1.0, 0.5);
        assert_eq!(
            iso("2026-11-20"),
            Some((iso("2026-11-20T00:00:00Z").unwrap().0, false))
        );
        assert_eq!(iso("2026-13-01"), None);
        assert_eq!(iso("nope"), None);
        assert_eq!(
            civil(iso("2026-11-20T10:30:05Z").unwrap().0 as i64),
            (2026, 11, 20, 10, 30, 5)
        );
    }

    #[test]
    fn encodings() {
        assert_eq!(base64(b"me:fake-token-123"), "bWU6ZmFrZS10b2tlbi0xMjM=");
        assert_eq!(base64(b"ab"), "YWI=");
        assert_eq!(quote("app-1.2.3/x y", "/"), "app-1.2.3/x%20y");
        assert_eq!(
            urlencode(&[("fields", "summary,issuetype")]),
            "fields=summary%2Cissuetype"
        );
        assert_eq!(py_int(" 12 "), Some(12));
        assert_eq!(py_int("1_0"), Some(10));
        assert_eq!(py_int("x"), None);
    }
}
