// toolpath: the one answer to "where do this host's tools live", shared by
// a language server's install, its probe and its launch — on the laptop
// (the app) and on an SSH host (conch-server) alike.
//
// Why one answer: the three used to disagree. Installs ran in a login shell,
// which knows the user's profile; probes and launches searched this
// process's PATH plus a fixed list (brew's two prefixes, ~/.bun/bin). A GUI
// app, a systemd unit and an ssh-started daemon all have a bare PATH, so
// anything the profile adds was invisible to the probe — and so was any
// install whose location depends on the environment. The real failure that
// forced this: Homebrew's bun with XDG_CACHE_HOME set puts `bun install -g`
// binaries in $XDG_CACHE_HOME/.bun/bin, the install "finished", and the
// probe then said vscode-html-language-server still wasn't on PATH. The
// same shape bites `go install` (~/go/bin), rustup (~/.cargo/bin), a
// BUN_INSTALL or npm prefix set in a dotfile, and a Linux host's
// ~/.local/bin.
//
// So the host environment is read once, from the user's own login shell
// (`-ilc`, falling back to `-lc`: PATH is as often set in .zshrc/.bashrc as
// in a profile), and everything below derives from it:
//
// - `dirs`: the login shell's PATH, then this process's, then the places
//   the usual installers write to, derived from the variables that steer
//   them (TOOL_VARS) — and bun's own answer for its global bin dir, and
//   go's for GOBIN/GOPATH, since those are the tools' last word on it.
// - `probe(bin)` is "would `launch` find it": the same dirs, the same
//   executable check. A miss re-reads the environment when the reading is
//   more than STALE old, so a tool installed from a terminal (which edits a
//   dotfile we read before) is found without a restart.
// - `launch(cmd, cwd)` resolves the program the same way and hands the
//   server the same PATH and TOOL_VARS (gopls wants GOPATH, jdtls
//   JAVA_HOME). An npm-packaged server is a `#!/usr/bin/env node` script;
//   on a host with bun and no node it runs under bun instead of failing.
// - `install(script)` runs an install recipe under `/bin/sh -c` — never the
//   login shell itself, whose syntax may be fish's — with that environment
//   and the user-writable dirs first on PATH, so a step that installs bun
//   is followed by one that finds it.
//
// Pseudo-names the probe also answers, so the frontend can plan per host
// without another command: `xcrun:<tool>` (the Xcode toolchain on macOS,
// the plain `<tool>` anywhere else — clangd on Linux is on PATH) and
// `os:<name>` (true when this host's OS is `<name>`, as Rust spells it:
// "macos", "linux").
//
// The app configures one thing (`configure`): under Flatpak the host is on
// the far side of the sandbox, so every command crosses through
// flatpak-spawn (its `wrap`), the login shell is the host's, and the host's
// system dirs are read under /run/host. conch-server never configures it.

use std::collections::HashMap;
use std::io::Read;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub use crate::pty::{direct, Wrap};
use crate::sync::{unpoisoned, LockExt};

/// The variables that decide where installers put things, or that a
/// launched server needs to find its own toolchain. Read from the login
/// shell, passed on to installs and launches.
pub const TOOL_VARS: &[&str] = &[
    "PATH",
    "HOME",
    // Read, not used, by hut_core::claude_mods (agent_view).
    "CLAUDE_CODE_DISABLE_AGENT_VIEW",
    "BUN_INSTALL",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "GOPATH",
    "GOBIN",
    "GOROOT",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "NPM_CONFIG_PREFIX",
    "npm_config_prefix",
    "PNPM_HOME",
    "JAVA_HOME",
    "HOMEBREW_PREFIX",
    // Where Claude Code keeps its config (claude_skin writes its theme there).
    "CLAUDE_CONFIG_DIR",
];

/// How long a reading of the environment is trusted before a probe miss
/// reads it again.
const STALE: Duration = Duration::from_secs(30);

/// The login shell gets this long to print its environment; an rc file
/// that waits on something (or `exec`s another shell) is abandoned.
const SHELL_TIMEOUT: Duration = Duration::from_secs(6);

/// A tool asked for its own dirs (`bun pm bin -g`, `go env`) gets this long.
const TOOL_TIMEOUT: Duration = Duration::from_secs(4);

const MARK_BEGIN: &str = "__HUT_ENV_BEGIN__";
const MARK_END: &str = "__HUT_ENV_END__";

/// Where commands run and how they get there. The default is this process
/// on this machine.
pub struct Host {
    /// Rewrites a built command to run on the host (flatpak-spawn --host).
    pub wrap: Wrap,
    /// The host user's login shell, when this process's `$SHELL` is not it.
    pub shell: Option<String>,
    /// Where the host's system dirs (/usr, /bin, …) are visible from here,
    /// when they aren't at their own paths.
    pub sysroot: Option<PathBuf>,
    /// Whether this process's own environment is the host's: false in a
    /// sandbox, whose PATH names the runtime and whose XDG dirs are the
    /// app's (~/.var/app/…) — not where the host's tools install. Then only
    /// HOME is taken from here, everything else from the host's shell.
    pub own_path: bool,
}

impl Default for Host {
    fn default() -> Host {
        Host { wrap: direct, shell: None, sysroot: None, own_path: true }
    }
}

static HOST: OnceLock<Host> = OnceLock::new();

/// Set the host once, before the first probe; later calls are ignored.
pub fn configure(host: Host) {
    let _ = HOST.set(host);
}

fn host() -> &'static Host {
    HOST.get_or_init(Host::default)
}

/// One reading of the host's environment.
#[derive(Debug, Clone, Default)]
pub struct HostEnv {
    /// TOOL_VARS as the host sees them (login shell over this process),
    /// with PATH replaced by `dirs`.
    pub vars: Vec<(String, String)>,
    /// Where binaries are looked for, in order, deduplicated.
    pub dirs: Vec<PathBuf>,
}

impl HostEnv {
    /// `dirs` as a PATH value.
    pub fn path(&self) -> String {
        std::env::join_paths(&self.dirs).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
    }
}

/// The reading, and who is making the next one. One reader at a time: a
/// burst of first probes waits for one login shell, not one each; and a
/// reading that began before an `invalidate` is handed to its callers but
/// not kept, since what it read may predate the install that invalidated it.
struct Cache {
    env: Option<(Instant, Arc<HostEnv>)>,
    /// Bumped by every invalidate.
    generation: u64,
    reading: bool,
}

static CACHE: Mutex<Cache> = Mutex::new(Cache { env: None, generation: 0, reading: false });
static READ_DONE: Condvar = Condvar::new();

/// The host environment, read on first use and kept.
pub fn env() -> Arc<HostEnv> {
    let mut g = CACHE.lock_unpoisoned();
    loop {
        if let Some((_, e)) = &g.env {
            return e.clone();
        }
        if !g.reading {
            break;
        }
        g = unpoisoned(READ_DONE.wait(g));
    }
    g.reading = true;
    let generation = g.generation;
    drop(g);
    // A read that panics must still clear `reading`, or every later caller
    // would wait for it forever (#13): the next one reads again instead.
    struct Reading;
    impl Drop for Reading {
        fn drop(&mut self) {
            if std::thread::panicking() {
                CACHE.lock_unpoisoned().reading = false;
                READ_DONE.notify_all();
            }
        }
    }
    let reading = Reading;
    let env = Arc::new(read_env());
    drop(reading);
    let mut g = CACHE.lock_unpoisoned();
    g.reading = false;
    if g.generation == generation {
        g.env = Some((Instant::now(), env.clone()));
    }
    READ_DONE.notify_all();
    env
}

/// Read the host environment again (an install just changed it).
pub fn refresh() -> Arc<HostEnv> {
    invalidate();
    env()
}

/// Forget the reading; the next use reads again.
pub fn invalidate() {
    let mut g = CACHE.lock_unpoisoned();
    g.env = None;
    g.generation += 1;
}

/// `cmd`, made to run on the host: as it is, or through flatpak-spawn in
/// the Flatpak (`configure`). The caller sets the environment and stdio.
pub fn wrap(cmd: Command) -> Command {
    (host().wrap)(cmd)
}

/// The login shell's PATH for a program this process runs itself — git,
/// whose credential helpers and hooks (`!gh auth git-credential`, a
/// pre-commit running bun) are found on it. None in a sandbox, where this
/// process's programs are the runtime's and the host's PATH would hide them.
pub fn own_path() -> Option<String> {
    host().own_path.then(|| env().path())
}

/// Read the environment now, in the background, so the first probe or
/// launch doesn't wait on the login shell.
pub fn warm() {
    std::thread::spawn(|| {
        env();
    });
}

fn read_env() -> HostEnv {
    let h = host();
    let login = login_vars().unwrap_or_default();
    let mut vars: HashMap<String, String> = HashMap::new();
    for k in TOOL_VARS {
        let ours = h.own_path || *k == "HOME";
        let v = login.get(*k).cloned().or_else(|| if ours { std::env::var(k).ok() } else { None });
        if let Some(v) = v.filter(|v| !v.is_empty()) {
            vars.insert((*k).to_string(), v);
        }
    }
    let own_path = if h.own_path { std::env::var("PATH").ok() } else { None };
    let mut dirs = search_dirs(&vars, login.get("PATH").map(String::as_str), own_path.as_deref());
    // The tools' own word on where their installs land, which no variable
    // captures (bunfig.toml's globalBinDir, a `go env -w GOBIN`). Asked
    // with the dirs so far on PATH, so a bun only the profile knows counts.
    let path_so_far = std::env::join_paths(&dirs).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let mut extra = Vec::new();
    if let Some(bun) = find_in(&dirs, "bun") {
        if let Some(d) = tool_line(&bun, &["pm", "bin", "-g"], &path_so_far) {
            extra.push(PathBuf::from(d));
        }
    }
    if let Some(go) = find_in(&dirs, "go") {
        if let Some(d) = tool_line(&go, &["env", "GOBIN"], &path_so_far) {
            extra.push(PathBuf::from(d));
        }
        if let Some(gp) = tool_line(&go, &["env", "GOPATH"], &path_so_far) {
            if let Some(first) = std::env::split_paths(&gp).next() {
                extra.push(first.join("bin"));
            }
        }
    }
    for d in extra {
        if d.is_absolute() && !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    let path = std::env::join_paths(&dirs).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    vars.insert("PATH".into(), path);
    let mut vars: Vec<(String, String)> = vars.into_iter().collect();
    vars.sort();
    HostEnv { vars, dirs }
}

/// The user's login shell: the configured one, else `$SHELL`, else sh.
fn login_shell() -> String {
    host()
        .shell
        .clone()
        .or_else(|| std::env::var("SHELL").ok())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/bin/sh".into())
}

/// TOOL_VARS as the login shell sets them. Interactive first — PATH lives
/// in an rc file as often as in a profile — then plain login, then sh's
/// login (a shell that can't run `env` at all, nushell, still has a
/// /bin/sh). None when none of them answers.
fn login_vars() -> Option<HashMap<String, String>> {
    let script = format!("echo {MARK_BEGIN}; env; echo {MARK_END}");
    let shell = login_shell();
    let tries: [(&str, &str); 3] = [(&shell, "-ilc"), (&shell, "-lc"), ("/bin/sh", "-lc")];
    for (sh, flag) in tries {
        let mut cmd = Command::new(sh);
        cmd.arg(flag).arg(&script);
        let Some(out) = run_within((host().wrap)(cmd), SHELL_TIMEOUT) else { continue };
        if let Some(vars) = parse_env(&String::from_utf8_lossy(&out.stdout)) {
            return Some(vars);
        }
    }
    None
}

/// The TOOL_VARS between the markers of `env`'s output, ignoring whatever a
/// profile printed around it. None when the markers aren't there.
pub fn parse_env(out: &str) -> Option<HashMap<String, String>> {
    let start = out.find(MARK_BEGIN)? + MARK_BEGIN.len();
    let end = start + out[start..].find(MARK_END)?;
    let mut vars = HashMap::new();
    for line in out[start..end].lines() {
        if let Some((k, v)) = line.split_once('=') {
            if TOOL_VARS.contains(&k) {
                vars.insert(k.to_string(), v.to_string());
            }
        }
    }
    Some(vars)
}

/// The search dirs for `vars`: the login PATH, this process's PATH, then
/// where the usual no-sudo installers write — each derived from the
/// variable that moves it, with its default beside it — then the package
/// managers' prefixes. Order is precedence; duplicates keep their first
/// place.
pub fn search_dirs(vars: &HashMap<String, String>, login_path: Option<&str>, own_path: Option<&str>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut add = |d: PathBuf| {
        if d.is_absolute() && !dirs.contains(&d) {
            dirs.push(d);
        }
    };
    for p in [login_path, own_path].into_iter().flatten() {
        for d in std::env::split_paths(p) {
            add(d);
        }
    }
    let var = |k: &str| vars.get(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    if let Some(home) = var("HOME") {
        add(home.join(".local/bin"));
        if let Some(b) = var("BUN_INSTALL") {
            add(b.join("bin"));
        }
        if let Some(c) = var("XDG_CACHE_HOME") {
            add(c.join(".bun/bin"));
        }
        add(home.join(".cache/.bun/bin"));
        add(home.join(".bun/bin"));
        if let Some(b) = var("GOBIN") {
            add(b);
        }
        if let Some(gp) = vars.get("GOPATH").and_then(|v| std::env::split_paths(v).next()) {
            add(gp.join("bin"));
        }
        add(home.join("go/bin"));
        if let Some(c) = var("CARGO_HOME") {
            add(c.join("bin"));
        }
        add(home.join(".cargo/bin"));
        for k in ["NPM_CONFIG_PREFIX", "npm_config_prefix"] {
            if let Some(p) = var(k) {
                add(p.join("bin"));
            }
        }
        if let Some(p) = var("PNPM_HOME") {
            add(p);
        }
        add(home.join(".linuxbrew/bin"));
    }
    if let Some(p) = var("HOMEBREW_PREFIX") {
        add(p.join("bin"));
    }
    add("/opt/homebrew/bin".into());
    add("/usr/local/bin".into());
    add("/home/linuxbrew/.linuxbrew/bin".into());
    dirs
}

/// Where a host path can be read from this process: itself, or — for a
/// host system dir seen from inside a sandbox — under the sysroot.
fn visible(p: &Path) -> PathBuf {
    if let Some(root) = &host().sysroot {
        const SYSTEM: [&str; 7] = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc"];
        if SYSTEM.iter().any(|s| p.starts_with(s)) {
            return root.join(p.strip_prefix("/").unwrap_or(p));
        }
    }
    p.to_path_buf()
}

fn is_executable(p: &Path) -> bool {
    std::fs::metadata(visible(p)).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

fn find_in(dirs: &[PathBuf], name: &str) -> Option<PathBuf> {
    if name.is_empty() || name.contains('/') {
        let p = PathBuf::from(name);
        return (p.is_absolute() && is_executable(&p)).then_some(p);
    }
    dirs.iter().map(|d| d.join(name)).find(|p| is_executable(p))
}

/// The first line a tool prints for `args`, trimmed; None when it fails,
/// prints nothing, or doesn't answer in time.
fn tool_line(bin: &Path, args: &[&str], path: &str) -> Option<String> {
    let mut cmd = Command::new(bin);
    cmd.args(args).env("PATH", path);
    let out = run_within((host().wrap)(cmd), TOOL_TIMEOUT)?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).lines().next().unwrap_or("").trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// Run `cmd` to completion, or kill it after `limit`. stdin is closed;
/// stderr is dropped.
///
/// In a session of its own (setsid), not just a process group: an
/// interactive shell (`zsh -i`) with a controlling terminal it isn't the
/// foreground of stops itself on SIGTTIN, which is every run from a
/// terminal — `th web`, a dev build, cargo test, conch-server under a pty.
/// Without a terminal it has nothing to wait for. The session is still
/// one process group, so it is killed whole.
///
/// stdout is read here, non-blocking, rather than on a reader thread: a
/// child the rc file detached (its own session, beyond the kill) can hold
/// the pipe open forever, and a thread blocked on it would never end. Once
/// the shell has exited, what's left gets DRAIN to arrive.
pub fn run_within(mut cmd: Command, limit: Duration) -> Option<Output> {
    const DRAIN: Duration = Duration::from_millis(300);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    // SAFETY: setsid is async-signal-safe, and nothing else runs between
    // fork and exec.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let fd = std::os::unix::io::AsRawFd::as_raw_fd(&stdout);
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
    }
    let kill = |pid: u32| unsafe {
        libc::kill(-(pid as i32), libc::SIGKILL);
    };
    let deadline = Instant::now() + limit;
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut status = None;
    let mut exited_at = None;
    loop {
        let mut eof = false;
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) => {
                    eof = true;
                    break;
                }
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break, // WouldBlock: nothing more yet
            }
        }
        if status.is_none() {
            if let Ok(Some(s)) = child.try_wait() {
                status = Some(s);
                exited_at = Some(Instant::now());
                // Its leftovers, if any are still in the session.
                kill(child.id());
            }
        }
        if let Some(s) = status {
            if eof || exited_at.is_some_and(|t| t.elapsed() >= DRAIN) {
                return Some(Output { status: s, stdout: buf, stderr: Vec::new() });
            }
        } else if Instant::now() >= deadline {
            kill(child.id());
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

// --- resolution ------------------------------------------------------------------

/// `name`'s path on the host, searched the way a launch searches.
pub fn resolve(name: &str) -> Option<PathBuf> {
    find_in(&env().dirs, name)
}

/// [`resolve`], re-reading a stale environment once on a miss.
fn resolve_fresh(name: &str) -> Option<PathBuf> {
    if let Some(p) = resolve(name) {
        return Some(p);
    }
    // A reading younger than STALE is trusted on a miss: a batch of
    // not-installed names, or an install poll every few seconds, re-runs
    // the user's rc files at most once per STALE.
    let stale = CACHE.lock_unpoisoned().env.as_ref().is_none_or(|(at, _)| at.elapsed() >= STALE);
    if stale {
        refresh();
        return resolve(name);
    }
    None
}

/// Whether `bin` would launch here. Plain names are resolved on the search
/// dirs; `xcrun:` and `os:` are the pseudo-names described up top. A
/// rustup proxy counts only when its component is installed: rustup puts a
/// `rust-analyzer` in ~/.cargo/bin whether or not there is one behind it.
pub fn probe(bin: &str) -> bool {
    if let Some(os) = bin.strip_prefix("os:") {
        return os == std::env::consts::OS;
    }
    if let Some(tool) = bin.strip_prefix("xcrun:") {
        return xcrun_find(tool) || probe(tool);
    }
    match resolve_fresh(bin) {
        Some(p) if is_rustup_proxy(&p) => proxy_works(&p),
        Some(_) => true,
        None => false,
    }
}

/// `xcrun --find tool` answered: the Xcode toolchain has it (macOS only).
fn xcrun_find(tool: &str) -> bool {
    if !cfg!(target_os = "macos") {
        return false;
    }
    let mut cmd = Command::new("/usr/bin/xcrun");
    cmd.args(["--find", tool]);
    run_within(cmd, TOOL_TIMEOUT).is_some_and(|o| o.status.success())
}

/// Is `p` one of rustup's proxies: a link to (or hard-linked copy of)
/// `rustup`, which forwards to the active toolchain's binary of that name.
fn is_rustup_proxy(p: &Path) -> bool {
    let v = visible(p);
    if p.file_name().is_some_and(|n| n == "rustup") {
        return false;
    }
    if std::fs::canonicalize(&v).ok().and_then(|c| c.file_name().map(|n| n == "rustup")).unwrap_or(false) {
        return true;
    }
    let sibling = v.with_file_name("rustup");
    match (std::fs::metadata(&v), std::fs::metadata(&sibling)) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => false,
    }
}

fn proxy_works(p: &Path) -> bool {
    let e = env();
    let mut cmd = Command::new(p);
    cmd.arg("--version").envs(e.vars.iter().map(|(k, v)| (k, v)));
    run_within((host().wrap)(cmd), Duration::from_secs(15)).is_some_and(|o| o.status.success())
}

/// Does the script at `p` want node (`#!/usr/bin/env node`, `#!…/node`)?
fn wants_node(p: &Path) -> bool {
    let Ok(mut f) = std::fs::File::open(visible(p)) else { return false };
    let mut head = [0u8; 128];
    let n = f.read(&mut head).unwrap_or(0);
    let line = String::from_utf8_lossy(&head[..n]);
    let first = line.lines().next().unwrap_or("");
    first.starts_with("#!") && first.split(|c: char| c == '/' || c.is_whitespace()).any(|w| w == "node")
}

/// The launch program and leading args for `cmd[0]`, before `cmd[1..]`.
/// Errors are the status detail ("<bin> not found").
pub fn resolve_launch(name: &str) -> Result<(PathBuf, Vec<String>), String> {
    if let Some(tool) = name.strip_prefix("xcrun:") {
        if xcrun_find(tool) {
            return Ok(("/usr/bin/xcrun".into(), vec![tool.to_string()]));
        }
        return resolve_launch(tool);
    }
    let p = resolve_fresh(name).ok_or_else(|| format!("{name} not found"))?;
    // An npm-packaged server on a host that has bun but no node: bun runs
    // node scripts, and the shebang's `env node` would only fail.
    if wants_node(&p) && resolve("node").is_none() {
        if let Some(bun) = resolve("bun") {
            return Ok((bun, vec![p.to_string_lossy().into_owned()]));
        }
    }
    Ok((p, vec![]))
}

/// The command that launches the server `cmd` in `cwd`: resolved, given
/// the host's tool environment, and wrapped to run on the host. The caller
/// sets up stdio.
pub fn launch(cmd: &[String], cwd: &str) -> Result<Command, String> {
    let name = cmd.first().ok_or("no server command")?;
    let (program, extra) = resolve_launch(name)?;
    let e = env();
    let mut c = Command::new(program);
    c.args(extra).args(&cmd[1..]).current_dir(cwd).envs(e.vars.iter().map(|(k, v)| (k, v)));
    Ok((host().wrap)(c))
}

/// Where the no-sudo recipes install, first on an install's PATH so a step
/// that installs a tool is followed by one that can run it. Mirrors the
/// dirs `search_dirs` derives, so what the install finds the probe finds.
const INSTALL_PRELUDE: &str = concat!(
    r#"PATH="$HOME/.local/bin:${BUN_INSTALL:-$HOME/.bun}/bin:${GOBIN:-${GOPATH:-$HOME/go}/bin}:"#,
    r#"${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"; export PATH; "#,
);

/// The command that runs install `script` on the host: `/bin/sh -c`, with
/// the host's tool environment, the install dirs first on PATH, and
/// Homebrew told not to wait for a keypress. The caller sets stdio and
/// the process group.
pub fn install(script: &str) -> Command {
    let e = env();
    let mut c = Command::new("/bin/sh");
    c.arg("-c")
        .arg(format!("{INSTALL_PRELUDE}{script}"))
        .envs(e.vars.iter().map(|(k, v)| (k, v)))
        .env("NONINTERACTIVE", "1")
        .env("HOMEBREW_NO_ENV_HINTS", "1");
    (host().wrap)(c)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn parse_env_reads_between_the_markers_and_keeps_only_tool_vars() {
        let out = format!(
            "motd junk\nPATH=/nope\n{MARK_BEGIN}\nPATH=/a:/b\nXDG_CACHE_HOME=/h/.cache\nSECRET=x\nweird line\n{MARK_END}\nPATH=/after\n"
        );
        let got = parse_env(&out).unwrap();
        assert_eq!(got.get("PATH").map(String::as_str), Some("/a:/b"));
        assert_eq!(got.get("XDG_CACHE_HOME").map(String::as_str), Some("/h/.cache"));
        assert!(!got.contains_key("SECRET"));
        assert!(parse_env("no markers here").is_none());
    }

    #[test]
    fn search_dirs_put_the_login_path_first_and_derive_the_installers_dirs() {
        let v = vars(&[
            ("HOME", "/h"),
            ("XDG_CACHE_HOME", "/h/.cache"),
            ("BUN_INSTALL", "/opt/bun"),
            ("GOPATH", "/g:/g2"),
            ("CARGO_HOME", "/c"),
        ]);
        let d = search_dirs(&v, Some("/login:/usr/bin"), Some("/usr/bin:/own"));
        let s: Vec<String> = d.iter().map(|p| p.to_string_lossy().into_owned()).collect();
        assert_eq!(&s[..3], ["/login", "/usr/bin", "/own"]);
        for want in ["/h/.local/bin", "/opt/bun/bin", "/h/.cache/.bun/bin", "/h/.bun/bin", "/g/bin", "/h/go/bin", "/c/bin", "/h/.cargo/bin", "/opt/homebrew/bin", "/home/linuxbrew/.linuxbrew/bin"] {
            assert!(s.contains(&want.to_string()), "{want} missing from {s:?}");
        }
        // The XDG cache dir (Homebrew bun's global bin) outranks bun's default.
        let pos = |x: &str| s.iter().position(|p| p == x).unwrap();
        assert!(pos("/h/.cache/.bun/bin") < pos("/h/.bun/bin"));
        assert_eq!(s.iter().filter(|p| *p == "/usr/bin").count(), 1, "deduplicated");
    }

    #[test]
    fn os_and_xcrun_pseudo_names() {
        assert!(probe(&format!("os:{}", std::env::consts::OS)));
        assert!(!probe("os:plan9"));
        // No such tool in the toolchain or on PATH.
        assert!(!probe("xcrun:hut-no-such-tool"));
    }

    #[test]
    fn run_within_kills_what_overruns() {
        let mut c = Command::new("/bin/sh");
        c.arg("-c").arg("echo hi");
        let out = run_within(c, Duration::from_secs(5)).unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "hi");
        let mut slow = Command::new("/bin/sh");
        slow.arg("-c").arg("sleep 5");
        let t = Instant::now();
        assert!(run_within(slow, Duration::from_millis(200)).is_none());
        assert!(t.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn run_within_does_not_wait_on_a_detached_child_holding_stdout() {
        // What an rc file can leave behind: a child in a session of its
        // own (beyond the group kill) that keeps the output pipe open.
        let mut c = Command::new("/bin/sh");
        c.arg("-c").arg("echo hi; perl -e \"use POSIX; POSIX::setsid(); sleep 5\" & exit 0");
        let t = Instant::now();
        let out = run_within(c, Duration::from_secs(4)).expect("the shell exited");
        assert!(out.status.success());
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "hi");
        assert!(t.elapsed() < Duration::from_secs(2), "{:?}", t.elapsed());
    }

    #[test]
    fn a_node_script_is_recognized_by_its_shebang() {
        let dir = std::env::temp_dir().join(format!("hut-toolpath-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let node = dir.join("server");
        std::fs::write(&node, "#!/usr/bin/env node\nconsole.log(1)\n").unwrap();
        let sh = dir.join("other");
        std::fs::write(&sh, "#!/bin/sh\necho node\n").unwrap();
        assert!(wants_node(&node));
        assert!(!wants_node(&sh));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_rustup_link_is_a_proxy_and_rustup_itself_is_not() {
        let dir = std::env::temp_dir().join(format!("hut-rustup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let rustup = dir.join("rustup");
        std::fs::write(&rustup, "#!/bin/sh\n").unwrap();
        std::os::unix::fs::symlink("rustup", dir.join("rust-analyzer")).unwrap();
        std::fs::hard_link(&rustup, dir.join("cargo-proxy")).unwrap();
        std::fs::write(dir.join("real"), "#!/bin/sh\n").unwrap();
        assert!(is_rustup_proxy(&dir.join("rust-analyzer")));
        assert!(is_rustup_proxy(&dir.join("cargo-proxy")));
        assert!(!is_rustup_proxy(&rustup));
        assert!(!is_rustup_proxy(&dir.join("real")));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
