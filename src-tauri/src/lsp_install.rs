// Automatic language-server installs: what a workspace's files need, and
// running the install for it on the workspace's own host.
//
// Three commands, all conn-aware (None = local, Some = the SSH host):
//
//   lsp_workspace_langs { root, conn }  → { exts: { "py": 12, … }, truncated }
//     The extension tally the frontend turns into "this workspace needs
//     pyright and rust-analyzer" (ui/src/lspAutoInstall.js). `git ls-files`
//     first — it's fast, it's already .gitignore-aware, and a repo is the
//     common case; outside a repo the `ignore` crate walks locally and `find`
//     walks remotely, both capped at WALK_CAP and both pruning the dirs
//     nobody wants counted (node_modules, target, .git, vendor).
//   lsp_install_probe { names, conn }   → [bool]
//     nav_probe for the local host; one login-shell `command -v` loop for a
//     remote one, so "is pyright installed" is answered where the server
//     would run.
//   lsp_install_start { id, server, command, conn } / lsp_install_cancel { id }
//     Runs one install command — the frontend queues them one at a time —
//     and streams its output as `lsp://install` events:
//       { id, server, state: "running", line }           throttled, ≤10/s
//       { id, server, state: "done" | "failed", code, detail }
//     Locally through `/bin/zsh -lc`, because a GUI app's environment has no
//     Homebrew or bun on PATH and a login shell is what puts them there;
//     remotely through `"$SHELL" -lc` over an exec_stream channel for the
//     same reason. NONINTERACTIVE=1 is set so Homebrew's own installer
//     doesn't wait on a keypress nobody can give it.
//
// Why the throttle keeps the *last* line rather than the first: a brew run
// prints a few hundred lines and the frontend shows one — the one that is
// true right now. A line that arrives inside the gap replaces the pending
// one, and whatever is pending goes out when the gap lapses or the command
// ends, so "Error: …" as the final line is never lost to the throttle.
//
// Installs are tracked per id in `Installs` (managed by tauri); a duplicate
// id is refused, and so is a second install on the same host — brew holds a
// lock and two of them would just fight over it. Cancel kills the local
// process group (brew's children go with it) or closes the remote channel;
// the watcher thread then reports `failed` with detail "cancelled".

use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader};
use std::os::unix::process::CommandExt;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::ssh::{SshConn, SshManager};

/// Directory names never worth counting: dependency trees, build output,
/// git's own store, vendored copies.
pub const SKIP_DIRS: &[&str] = &["node_modules", "target", ".git", "vendor"];

/// The non-git walk's ceiling, local or remote.
pub const WALK_CAP: usize = 20_000;

/// At most ten output lines a second reach the webview.
const THROTTLE_GAP: Duration = Duration::from_millis(100);

/// The one event name.
const EVENT: &str = "lsp://install";

fn sq(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

// --- The tally ----------------------------------------------------------------

/// Extension → file count over `paths` (root-relative, '/'-separated),
/// skipping anything under a SKIP_DIRS component and names with no
/// extension (`Makefile`, `.gitignore` — a leading dot is not one).
pub fn tally_exts<'a>(paths: impl IntoIterator<Item = &'a str>) -> BTreeMap<String, usize> {
    let mut out = BTreeMap::new();
    for p in paths {
        if p.is_empty() {
            continue;
        }
        let parts: Vec<&str> = p.split('/').collect();
        let Some((name, dirs)) = parts.split_last() else { continue };
        if dirs.iter().any(|d| SKIP_DIRS.contains(d)) {
            continue;
        }
        let ext = match name.rfind('.') {
            Some(i) if i > 0 && i + 1 < name.len() => name[i + 1..].to_ascii_lowercase(),
            _ => continue,
        };
        *out.entry(ext).or_insert(0) += 1;
    }
    out
}

/// The tally as the frontend reads it.
fn langs_json(exts: BTreeMap<String, usize>, truncated: bool) -> Value {
    json!({ "exts": exts, "truncated": truncated })
}

/// Local, outside a git repo: the `ignore` walk (gitignore-aware even
/// without a .git, hidden files skipped), pruned, capped.
fn walk_local(root: &str) -> Value {
    let root_path = std::path::Path::new(root);
    let mut paths: Vec<String> = Vec::new();
    let mut truncated = false;
    let walker = ignore::WalkBuilder::new(root_path)
        .require_git(false)
        .filter_entry(|e| {
            let is_dir = e.file_type().is_some_and(|t| t.is_dir());
            !(is_dir && SKIP_DIRS.contains(&e.file_name().to_str().unwrap_or("")))
        })
        .build();
    for entry in walker.flatten() {
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        if paths.len() >= WALK_CAP {
            truncated = true;
            break;
        }
        let rel = entry.path().strip_prefix(root_path).unwrap_or(entry.path());
        paths.push(rel.to_string_lossy().into_owned());
    }
    langs_json(tally_exts(paths.iter().map(String::as_str)), truncated)
}

/// `find` for a remote non-git workspace, pruned and capped.
pub fn find_command(root: &str, cap: usize) -> String {
    let prune: Vec<String> = SKIP_DIRS.iter().map(|d| format!("-name {}", sq(d))).collect();
    format!(
        "find {} \\( {} \\) -prune -o -type f -print 2>/dev/null | head -n {cap}",
        sq(root),
        prune.join(" -o ")
    )
}

/// The tally for `root` on whichever host `conn` names.
pub fn workspace_langs(mgr: &SshManager, conn: &Option<SshConn>, root: &str) -> Result<Value, String> {
    // --others --exclude-standard: untracked-but-not-ignored files count too,
    // so a fresh project whose first files aren't committed yet still reads
    // as what it is. A non-repo (exit 128) falls through to the walk.
    if let Ok(out) = crate::worktrees::git_out(
        mgr,
        conn,
        root,
        &["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    ) {
        return Ok(langs_json(tally_exts(out.split('\0')), false));
    }
    match conn {
        None => Ok(walk_local(root)),
        Some(c) => {
            let (out, _, _) = mgr.exec(c, &find_command(root, WALK_CAP))?;
            let lines: Vec<&str> = out.lines().collect();
            let truncated = lines.len() >= WALK_CAP;
            let prefix = root.trim_end_matches('/');
            let rel = lines
                .iter()
                .map(|l| l.strip_prefix(prefix).unwrap_or(l).trim_start_matches('/'));
            Ok(langs_json(tally_exts(rel), truncated))
        }
    }
}

// --- Probing a remote host ----------------------------------------------------------

/// Shell line answering "is each of `names` runnable" on a remote host, one
/// 1/0 line per name, in a login shell so the host's brew/bun dirs count.
/// "xcrun:<tool>" asks the toolchain, as nav_probe does locally.
pub fn probe_script(names: &[String]) -> String {
    let list: Vec<String> = names.iter().map(|n| sq(n)).collect();
    let script = format!(
        "for n in {}; do case \"$n\" in xcrun:*) t=${{n#xcrun:}}; \
         if xcrun --find \"$t\" >/dev/null 2>&1; then echo 1; else echo 0; fi;; \
         *) if command -v \"$n\" >/dev/null 2>&1; then echo 1; else echo 0; fi;; esac; done",
        list.join(" ")
    );
    remote_command(&script)
}

/// The 1/0 lines back into bools, padded with false when the script died early.
pub fn parse_probe_output(out: &str, n: usize) -> Vec<bool> {
    let mut v: Vec<bool> = out.lines().map(|l| l.trim() == "1").collect();
    v.resize(n, false);
    v.truncate(n);
    v
}

// --- How the install is run ----------------------------------------------------------

/// The local install's argv: a login shell, so brew and bun are on PATH.
pub fn local_argv(command: &str) -> Vec<String> {
    vec!["/bin/zsh".into(), "-lc".into(), command.to_string()]
}

/// The same for a remote host, as one ssh exec line. `"$SHELL"` rather than
/// zsh: the host's login shell is whatever the user made it, and -lc is
/// understood by every shell anyone sets (zsh, bash, fish).
pub fn remote_command(command: &str) -> String {
    format!("\"$SHELL\" -lc {}", sq(command))
}

/// The pool key ssh.rs derives for a connection (`user@host:port`, defaults
/// spelled out) — what "one install per host" is keyed on.
fn host_of(conn: &SshConn) -> String {
    format!("{}@{}:{}", conn.user.clone().unwrap_or_default(), conn.host, conn.port.unwrap_or(0))
}

pub enum InstallState<'a> {
    Running { line: &'a str },
    Done { code: i32 },
    Failed { code: Option<i32>, detail: Option<&'a str> },
}

/// The `lsp://install` payload.
pub fn install_event(id: &str, server: &str, state: InstallState) -> Value {
    match state {
        InstallState::Running { line } => {
            json!({ "id": id, "server": server, "state": "running", "line": line })
        }
        InstallState::Done { code } => {
            json!({ "id": id, "server": server, "state": "done", "code": code, "detail": null })
        }
        InstallState::Failed { code, detail } => {
            json!({ "id": id, "server": server, "state": "failed", "code": code, "detail": detail })
        }
    }
}

/// At most one line per `gap`; a line arriving inside the gap waits as the
/// pending one (replacing any earlier pending), so the last line always gets out.
pub struct LineThrottle {
    gap: Duration,
    last: Option<Instant>,
    pending: Option<String>,
}

impl LineThrottle {
    pub fn new(gap: Duration) -> Self {
        Self { gap, last: None, pending: None }
    }

    fn open(&self, now: Instant) -> bool {
        self.last.is_none_or(|l| now.duration_since(l) >= self.gap)
    }

    pub fn push(&mut self, line: String, now: Instant) -> Option<String> {
        if self.open(now) {
            self.last = Some(now);
            self.pending = None;
            Some(line)
        } else {
            self.pending = Some(line);
            None
        }
    }

    /// The pending line if the gap has passed.
    pub fn due(&mut self, now: Instant) -> Option<String> {
        if self.pending.is_some() && self.open(now) {
            self.last = Some(now);
            self.pending.take()
        } else {
            None
        }
    }

    /// Whatever is pending, unconditionally (the command is over).
    pub fn flush(&mut self) -> Option<String> {
        self.pending.take()
    }
}

/// One install in flight: which host it's on, how to stop it.
pub struct Running {
    pub host: String,
    pub cancelled: bool,
    /// Local: the child's process group, killed whole on cancel.
    pub pgid: Option<i32>,
    /// Remote: wakes the channel task to close the channel.
    pub notify: Option<Arc<tokio::sync::Notify>>,
}

/// The installs in flight, by id. Managed by tauri; cloned into the threads
/// that watch each child.
#[derive(Clone, Default)]
pub struct Installs(Arc<Mutex<HashMap<String, Running>>>);

impl Installs {
    /// Reserve `id` on `host`: refused when the id is already running or
    /// another install is running on that host.
    pub fn claim(&self, id: &str, host: &str) -> Result<(), String> {
        let mut g = self.0.lock().unwrap();
        if g.contains_key(id) {
            return Err(format!("install {id} is already running"));
        }
        if g.values().any(|r| r.host == host) {
            return Err(format!("an install is already running on {host}"));
        }
        g.insert(id.to_string(), Running { host: host.to_string(), cancelled: false, pgid: None, notify: None });
        Ok(())
    }

    pub fn release(&self, id: &str) {
        self.0.lock().unwrap().remove(id);
    }

    #[cfg(test)]
    pub fn is_running(&self, id: &str) -> bool {
        self.0.lock().unwrap().contains_key(id)
    }

    fn was_cancelled(&self, id: &str) -> bool {
        self.0.lock().unwrap().get(id).is_some_and(|r| r.cancelled)
    }

    /// Record the install's process group; a cancel that came while the
    /// spawn was under way found no group to kill, so it is killed now.
    fn set_pgid(&self, id: &str, pgid: i32) {
        if let Some(r) = self.0.lock().unwrap().get_mut(id) {
            r.pgid = Some(pgid);
            if r.cancelled {
                unsafe {
                    libc::kill(-pgid, libc::SIGTERM);
                }
            }
        }
    }

    /// Record the remote install's cancel signal; a cancel that came while
    /// the channel was opening is signalled now (the permit waits for the
    /// relay loop).
    fn set_notify(&self, id: &str, notify: Arc<tokio::sync::Notify>) {
        if let Some(r) = self.0.lock().unwrap().get_mut(id) {
            if r.cancelled {
                notify.notify_one();
            }
            r.notify = Some(notify);
        }
    }

    /// Kill the install; false when there is none by that id.
    pub fn cancel(&self, id: &str) -> bool {
        let mut g = self.0.lock().unwrap();
        let Some(r) = g.get_mut(id) else { return false };
        r.cancelled = true;
        if let Some(pgid) = r.pgid {
            // The whole group: zsh, brew, and whatever brew is running.
            unsafe {
                libc::kill(-pgid, libc::SIGTERM);
            }
        }
        if let Some(n) = &r.notify {
            n.notify_one();
        }
        true
    }
}

pub type Sink = Arc<dyn Fn(Value) + Send + Sync>;

/// The final event for an exit: cancelled outranks the code, a zero is done,
/// anything else failed with the last line as the reason.
fn final_event(id: &str, server: &str, code: Option<i32>, cancelled: bool, last: Option<&str>) -> Value {
    if cancelled {
        install_event(id, server, InstallState::Failed { code, detail: Some("cancelled") })
    } else if code == Some(0) {
        install_event(id, server, InstallState::Done { code: 0 })
    } else {
        install_event(id, server, InstallState::Failed { code, detail: last })
    }
}

/// Spawn `argv` locally and stream its output through `sink` as
/// lsp://install events until it exits. The returned handle joins when the
/// final done/failed event has been sent.
pub fn run_local(
    installs: &Installs,
    id: &str,
    server: &str,
    argv: Vec<String>,
    sink: Sink,
) -> Result<std::thread::JoinHandle<()>, String> {
    installs.claim(id, "local")?;
    let Some((bin, args)) = argv.split_first() else {
        installs.release(id);
        return Err("empty command".into());
    };
    let mut cmd = std::process::Command::new(bin);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        // Homebrew's installer script prompts for Return unless told not to;
        // brew itself stays quiet about env hints nobody will read here.
        .env("NONINTERACTIVE", "1")
        .env("HOMEBREW_NO_ENV_HINTS", "1")
        .process_group(0);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            installs.release(id);
            return Err(format!("{bin}: {e}"));
        }
    };
    installs.set_pgid(id, child.id() as i32);

    let (tx, rx) = mpsc::channel::<String>();
    let mut readers = Vec::new();
    if let Some(out) = child.stdout.take() {
        let tx = tx.clone();
        readers.push(std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                let _ = tx.send(line);
            }
        }));
    }
    if let Some(err) = child.stderr.take() {
        let tx = tx.clone();
        readers.push(std::thread::spawn(move || {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                let _ = tx.send(line);
            }
        }));
    }
    drop(tx);

    let installs = installs.clone();
    let id = id.to_string();
    let server = server.to_string();
    Ok(std::thread::spawn(move || {
        let last = pump_lines(&rx, &id, &server, &sink);
        for r in readers {
            let _ = r.join();
        }
        let code = child.wait().ok().and_then(|s| s.code());
        let cancelled = installs.was_cancelled(&id);
        sink(final_event(&id, &server, code, cancelled, last.as_deref()));
        installs.release(&id);
    }))
}

/// Drain `rx` through the throttle into `sink` until the readers hang up;
/// returns the last line seen (throttled or not) for the failure detail.
fn pump_lines(rx: &mpsc::Receiver<String>, id: &str, server: &str, sink: &Sink) -> Option<String> {
    let mut throttle = LineThrottle::new(THROTTLE_GAP);
    let mut last: Option<String> = None;
    let emit = |line: &str| sink(install_event(id, server, InstallState::Running { line }));
    loop {
        match rx.recv_timeout(THROTTLE_GAP) {
            Ok(line) => {
                if line.trim().is_empty() {
                    continue;
                }
                last = Some(line.clone());
                if let Some(l) = throttle.push(line, Instant::now()) {
                    emit(&l);
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Some(l) = throttle.due(Instant::now()) {
                    emit(&l);
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    if let Some(l) = throttle.flush() {
        emit(&l);
    }
    last
}

/// The remote twin of run_local: the command over an exec_stream channel,
/// driven on the ssh runtime from a thread of its own. Cancel closes the
/// channel; sshd ends the session, and the remote shell goes with it.
pub fn run_remote(
    installs: &Installs,
    mgr: &SshManager,
    conn: &SshConn,
    id: &str,
    server: &str,
    command: &str,
    sink: Sink,
) -> Result<(), String> {
    let host = host_of(conn);
    installs.claim(id, &host)?;
    let mut channel = match mgr.exec_stream(conn, &remote_command(command)) {
        Ok(c) => c,
        Err(e) => {
            installs.release(id);
            return Err(e);
        }
    };
    let notify = Arc::new(tokio::sync::Notify::new());
    installs.set_notify(id, notify.clone());

    let installs = installs.clone();
    let id = id.to_string();
    let server = server.to_string();
    std::thread::spawn(move || {
        crate::ssh::block_on(async move {
            use russh::ChannelMsg;
            let mut throttle = LineThrottle::new(THROTTLE_GAP);
            let mut buf: Vec<u8> = Vec::new();
            let mut last: Option<String> = None;
            let mut code: Option<i32> = None;
            let mut cancelled = false;
            let emit = |line: &str| sink(install_event(&id, &server, InstallState::Running { line }));
            loop {
                let msg = tokio::select! {
                    msg = channel.wait() => msg,
                    _ = notify.notified() => {
                        cancelled = true;
                        let _ = channel.close().await;
                        break;
                    }
                    _ = tokio::time::sleep(THROTTLE_GAP) => {
                        if let Some(l) = throttle.due(Instant::now()) {
                            emit(&l);
                        }
                        continue;
                    }
                };
                match msg {
                    Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                        buf.extend_from_slice(&data);
                        while let Some(nl) = buf.iter().position(|b| *b == b'\n') {
                            let line = String::from_utf8_lossy(&buf[..nl]).trim_end_matches('\r').to_string();
                            buf.drain(..=nl);
                            if line.trim().is_empty() {
                                continue;
                            }
                            last = Some(line.clone());
                            if let Some(l) = throttle.push(line, Instant::now()) {
                                emit(&l);
                            }
                        }
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => code = Some(exit_status as i32),
                    Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => break,
                    Some(_) => {}
                }
            }
            if !buf.is_empty() {
                let line = String::from_utf8_lossy(&buf).trim().to_string();
                if !line.is_empty() {
                    last = Some(line.clone());
                    throttle.push(line, Instant::now()).map(|l| emit(&l));
                }
            }
            if let Some(l) = throttle.flush() {
                emit(&l);
            }
            sink(final_event(&id, &server, code, cancelled, last.as_deref()));
            installs.release(&id);
        });
    });
    Ok(())
}

// --- Commands ---------------------------------------------------------------------------

#[tauri::command(async)]
pub fn lsp_workspace_langs(
    ssh_mgr: State<'_, SshManager>,
    root: String,
    conn: Option<SshConn>,
) -> Result<Value, String> {
    workspace_langs(&ssh_mgr, &conn, &root)
}

#[tauri::command(async)]
pub fn lsp_install_probe(
    ssh_mgr: State<'_, SshManager>,
    names: Vec<String>,
    conn: Option<SshConn>,
) -> Result<Vec<bool>, String> {
    match conn {
        None => Ok(crate::nav::nav_probe(names)),
        Some(c) => {
            let (out, _, _) = ssh_mgr.exec(&c, &probe_script(&names))?;
            Ok(parse_probe_output(&out, names.len()))
        }
    }
}

#[tauri::command(async)]
pub fn lsp_install_start(
    app: AppHandle,
    installs: State<'_, Installs>,
    ssh_mgr: State<'_, SshManager>,
    id: String,
    server: String,
    command: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    let sink: Sink = Arc::new(move |v| crate::web::emit_all(&app, EVENT, v));
    match conn {
        None => run_local(&installs, &id, &server, local_argv(&command), sink).map(|_| ()),
        Some(c) => run_remote(&installs, &ssh_mgr, &c, &id, &server, &command, sink),
    }
}

#[tauri::command]
pub fn lsp_install_cancel(installs: State<'_, Installs>, id: String) -> bool {
    installs.cancel(&id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tally(paths: &[&str]) -> BTreeMap<String, usize> {
        tally_exts(paths.iter().copied())
    }

    #[test]
    fn tally_counts_extensions_and_skips_the_noise_dirs() {
        let got = tally(&[
            "a/b.py",
            "c.RS",
            "src/lib.rs",
            "node_modules/x/index.js",
            "target/debug/y.rs",
            "vendor/z.go",
            ".git/hooks/pre-commit.sh",
            "deep/vendor/w.py",
            "Makefile",
            ".gitignore",
            "d/.hidden.py",
            "",
        ]);
        let mut want = BTreeMap::new();
        want.insert("py".to_string(), 2);
        want.insert("rs".to_string(), 2);
        assert_eq!(got, want);
    }

    #[test]
    fn tally_does_not_confuse_a_skip_name_in_a_file_with_a_directory() {
        // vendor.rs is a file; only a *directory* component prunes.
        let got = tally(&["vendor.rs", "x/target.py"]);
        assert_eq!(got.get("rs"), Some(&1));
        assert_eq!(got.get("py"), Some(&1));
    }

    #[test]
    fn local_argv_is_a_login_zsh() {
        assert_eq!(
            local_argv("brew install pyright"),
            vec!["/bin/zsh", "-lc", "brew install pyright"]
        );
    }

    #[test]
    fn remote_command_runs_the_login_shell_and_quotes() {
        let cmd = remote_command("brew install pyright && echo it's");
        assert_eq!(cmd, r#""$SHELL" -lc 'brew install pyright && echo it'\''s'"#);
    }

    #[test]
    fn find_command_prunes_and_caps() {
        let cmd = find_command("/srv/it's", 20_000);
        assert!(cmd.starts_with("find '/srv/it'\\''s' "), "{cmd}");
        for d in SKIP_DIRS {
            assert!(cmd.contains(&format!("-name '{d}'")), "{cmd} lacks {d}");
        }
        assert!(cmd.contains("-prune"));
        assert!(cmd.contains("-type f"));
        assert!(cmd.ends_with("| head -n 20000"), "{cmd}");
    }

    #[test]
    fn probe_script_and_its_parse() {
        let s = probe_script(&["bun".into(), "xcrun:clangd".into()]);
        assert!(s.contains("'bun'"), "{s}");
        assert!(s.contains("'xcrun:clangd'"), "{s}");
        assert!(s.contains("xcrun --find"), "{s}");
        assert_eq!(parse_probe_output("1\n0\n", 2), vec![true, false]);
        assert_eq!(parse_probe_output("1\n", 3), vec![true, false, false]);
        assert_eq!(parse_probe_output("", 1), vec![false]);
    }

    #[test]
    fn event_payload_shapes() {
        let running = install_event("i1", "python", InstallState::Running { line: "Pouring…" });
        assert_eq!(
            running,
            serde_json::json!({ "id": "i1", "server": "python", "state": "running", "line": "Pouring…" })
        );
        let done = install_event("i1", "python", InstallState::Done { code: 0 });
        assert_eq!(
            done,
            serde_json::json!({ "id": "i1", "server": "python", "state": "done", "code": 0, "detail": null })
        );
        let failed = install_event(
            "i1",
            "python",
            InstallState::Failed { code: Some(1), detail: Some("no bottle") },
        );
        assert_eq!(
            failed,
            serde_json::json!({ "id": "i1", "server": "python", "state": "failed", "code": 1, "detail": "no bottle" })
        );
        let killed = install_event("i1", "python", InstallState::Failed { code: None, detail: None });
        assert_eq!(killed["code"], Value::Null);
    }

    #[test]
    fn throttle_lets_ten_a_second_through_and_keeps_the_last() {
        let mut t = LineThrottle::new(Duration::from_millis(100));
        let t0 = Instant::now();
        let mut out = Vec::new();
        for i in 0..25 {
            if let Some(l) = t.push(format!("l{i}"), t0) {
                out.push(l);
            }
        }
        assert_eq!(out, vec!["l0"]);
        assert_eq!(t.flush(), Some("l24".to_string()));
        assert_eq!(t.flush(), None);
    }

    #[test]
    fn throttle_spaces_lines_by_the_gap_and_releases_a_pending_one_when_due() {
        let mut t = LineThrottle::new(Duration::from_millis(100));
        let t0 = Instant::now();
        assert_eq!(t.push("a".into(), t0), Some("a".into()));
        assert_eq!(t.push("b".into(), t0 + Duration::from_millis(50)), None);
        assert_eq!(t.due(t0 + Duration::from_millis(60)), None);
        // At 100ms the newest line goes out; b is superseded, never shown.
        assert_eq!(t.push("c".into(), t0 + Duration::from_millis(100)), Some("c".into()));
        assert_eq!(t.push("d".into(), t0 + Duration::from_millis(120)), None);
        assert_eq!(t.due(t0 + Duration::from_millis(200)), Some("d".into()));
        assert_eq!(t.flush(), None);
    }

    #[test]
    fn claim_refuses_a_duplicate_id_and_a_second_install_per_host() {
        let inst = Installs::default();
        inst.claim("a", "local").unwrap();
        assert!(inst.claim("a", "local").is_err());
        assert!(inst.claim("b", "local").is_err(), "one install per host");
        inst.claim("c", "u@h:22").unwrap();
        assert!(inst.is_running("a"));
        inst.release("a");
        assert!(!inst.is_running("a"));
        inst.claim("b", "local").unwrap();
        assert!(!inst.cancel("nope"));
    }

    fn collect(argv: &[&str], id: &str) -> Vec<Value> {
        let inst = Installs::default();
        let got: Arc<Mutex<Vec<Value>>> = Arc::default();
        let sink_got = got.clone();
        let sink: Sink = Arc::new(move |v| sink_got.lock().unwrap().push(v));
        let h = run_local(&inst, id, "sh", argv.iter().map(|s| s.to_string()).collect(), sink)
            .expect("spawn");
        h.join().unwrap();
        assert!(!inst.is_running(id), "released after exit");
        let v = got.lock().unwrap().clone();
        v
    }

    #[test]
    fn a_failing_command_reports_failed_with_its_exit_code_and_last_line() {
        let events = collect(&["/bin/sh", "-c", "echo hi; echo last; exit 3"], "t-fail");
        let last = events.last().expect("a final event");
        assert_eq!(last["state"], "failed");
        assert_eq!(last["code"], 3);
        assert_eq!(last["detail"], "last");
        assert_eq!(last["id"], "t-fail");
        assert_eq!(last["server"], "sh");
        // Every line got out (the throttle flushes the pending one at exit).
        let lines: Vec<&str> = events
            .iter()
            .filter(|e| e["state"] == "running")
            .map(|e| e["line"].as_str().unwrap())
            .collect();
        assert!(lines.contains(&"last"), "{lines:?}");
    }

    #[test]
    fn a_clean_exit_reports_done_with_code_zero() {
        let events = collect(&["/bin/sh", "-c", "echo ok"], "t-ok");
        let last = events.last().unwrap();
        assert_eq!(last["state"], "done");
        assert_eq!(last["code"], 0);
    }

    #[test]
    fn a_duplicate_id_is_refused_while_the_first_runs() {
        let inst = Installs::default();
        let sink: Sink = Arc::new(|_| {});
        let argv = |s: &str| vec!["/bin/sh".to_string(), "-c".to_string(), s.to_string()];
        let h = run_local(&inst, "dup", "sh", argv("sleep 0.3"), sink.clone()).unwrap();
        assert!(run_local(&inst, "dup", "sh", argv("true"), sink.clone()).is_err());
        assert!(inst.cancel("dup"));
        h.join().unwrap();
        assert!(!inst.is_running("dup"));
    }
}
