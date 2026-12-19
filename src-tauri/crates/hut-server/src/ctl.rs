// Agents on the host drive term.hut panes (docs/hut-server-next.html §7,
// phase 6 "agents"): `th split`, `send`, `read` and `wait`, from a shell in
// a pane, through the daemon's `ctl.sock`.
//
// Pane control only: a new pane, text typed into one, its screen as text,
// and waiting for text to show. Nothing here answers a permission prompt or
// stops or forgets an agent (src-tauri/tests/no_agent_control.rs); `send`
// writes to a pane's holder exactly as a key typed in a tab does.
//
// The verbs (`Ctl::run`):
// - `pane.split{pane, dir, project?, cwd?, cmd?}`: start a holder for a new
//   pane (id minted in the caller's install namespace, `hut_<install>_sh_…`,
//   so the app that owns the caller adopts it) from the same binary as the
//   caller's holder, in the caller's cwd, running `$SHELL -l` or, with a
//   command, `$SHELL -l -c '<cmd>; exec "$SHELL" -l'` (the pane keeps a
//   shell once the command ends). Then `layout.open` puts it in a new panel
//   beside the caller's panel (right of it for `dir` "row", below for
//   "col") in the project whose layout (#57) holds the caller, so every app
//   attached to the host shows it (#58). With `project` it opens as a tab of
//   that project's first panel instead when the caller is in no layout;
//   without one, a caller in no layout is refused before anything starts (a
//   local Mac pane has no host layout to follow, so a new pane there would
//   show nowhere). The verb keeps the name `split` from when panes split a
//   tab; agents call it by that name. The caller's
//   `~/.conch/panes/<id>.project` (a remote host's) or `.json` (the
//   Mac's) is copied for the new pane, so listings group it with the
//   caller. A layout change that fails ends the new pane.
// - `pane.send{pane, text}`: `Write` the bytes to the pane's holder, then
//   `Info`, so the reply comes once the holder has taken them.
// - `term.read{pane, scrollback}`: the holder's screen as plain text
//   (`attach::screen`, hut_core::screen), `scrollback` lines above it.
// - `term.wait{pane, pattern, timeout_ms, scrollback}`: read every
//   `WAIT_POLL` until the regex (multi-line: `^`/`$` match at lines)
//   matches; the reply is the matching line.
// - `api.list`: this daemon's methods for `th api list/describe` (api.rs):
//   these verbs and the cap table's, each with its class, whether this
//   daemon serves it and a JSON example. It only describes; it runs
//   nothing.
//
// `ctl.sock`: each daemon listens on `<ctl dir>/<version>-<pid>.sock`, the
// ctl dir beside the holders dir (`ctl` next to `holders`, `.ctl` next to a
// fallback's `.holders`), so it belongs to no daemon version and `th` finds
// every daemon of the account in one place. The dir is 0700, the socket
// 0600 (bound under a staging name and renamed into place once private),
// and every peer's uid (getpeereid / SO_PEERCRED) must be the daemon's own;
// another's is answered with a refusal and nothing else. With several
// daemons (one per app version, #54) `th` uses the newest version's that
// accepts, then the most recently bound. A daemon removes its socket on the
// way out and, starting, those of daemons whose pid is gone.
//
// With no daemon listening, `th` runs the same verbs itself, against the
// holders and the layout files directly; a new pane then reaches clients
// when they next fetch the layout rather than as a push.
//
// Wire: one JSON line each way, `{"cmd", "args"}` and then `{"ok": value}`
// or `{"error", "exit"}`, `exit` being the status `th` exits with.
//
// The CLI (`main_from`) is `hut-server conch …` (or `hut-server th …`), and
// `conch …` itself when the binary is run under that name, or `th …`, its
// name before 27.1: every daemon keeps `~/.conch/bin/conch` and
// `~/.conch/bin/th` pointing at itself (`link_th`; the app dir, under its old
// name `~/.term-hut` on a host set up before 27.1), and holders put that
// dir first on their shells' PATH (hold.rs), so an agent in a pane on the
// host just runs `conch` (or `th`). Its help lists these verbs and
// `conch api`, and nothing else. The app's own `conch` forwards them here, so on the Mac they work the same
// against its holders. Exit statuses: 0 done (wait: matched), 1 wait timed out, 2 usage
// (no pane, a bad regex), 3 failed (refused, the layout said no, a holder
// that wouldn't start), 80 the pane has no holder, 81 its holder went away
// (wait: the shell exited before the text showed), 82 protocol mismatch.

use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{Duration, Instant};

use clap::{Parser, Subcommand, ValueEnum};
use hut_core::layout::{Dir, Store};
use hut_proto::hold::{agree, read_frame, write_frame, HoldError, Reply, Request, HOLD_PROTO};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::attach::{self, Ended};
use crate::holders::{self, HoldersDir, SpawnOpts};
use crate::log::{log, Level};

pub const SPLIT: &str = "pane.split";
pub const SEND: &str = "pane.send";
pub const READ: &str = "term.read";
pub const WAIT: &str = "term.wait";

/// The links, under the app dir (hut_core::app_dir), every daemon points at
/// its own binary, so the pane CLI is at a fixed place on the host under both
/// its names — `conch`, and `th` from before 27.1 (scripts and agents' habits
/// say `th`, forever); hold puts their dir on each shell's PATH.
pub const CONCH_LINK: &str = "bin/conch";
pub const TH_LINK: &str = "bin/th";
/// The names the pane CLI answers to as argv[0].
pub const CLI_NAMES: [&str; 2] = ["conch", "th"];

pub const EXIT_TIMED_OUT: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_FAILED: i32 = 3;
pub const EXIT_NOT_FOUND: i32 = 80;
pub const EXIT_HOLDER_GONE: i32 = 81;
pub const EXIT_MISMATCH: i32 = 82;

/// How often `term.wait` reads the screen.
const WAIT_POLL: Duration = Duration::from_millis(100);

/// How long a holder may take to answer, and a peer to send its request.
const IO_TIMEOUT: Duration = Duration::from_secs(5);

/// The longest request line read.
const MAX_REQUEST: u64 = 4 * 1024 * 1024;

/// A verb that failed: what to say, and the status to exit with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CtlError {
    #[serde(rename = "error")]
    pub msg: String,
    pub exit: i32,
}

impl CtlError {
    fn new(exit: i32, msg: impl Into<String>) -> CtlError {
        CtlError { msg: msg.into(), exit }
    }
}

fn failed(msg: impl Into<String>) -> CtlError {
    CtlError::new(EXIT_FAILED, msg)
}

fn ended(e: Ended) -> CtlError {
    match e {
        Ended::NotFound(m) => CtlError::new(EXIT_NOT_FOUND, m),
        Ended::HolderGone(m) => CtlError::new(EXIT_HOLDER_GONE, m),
        Ended::Mismatch(m) => CtlError::new(EXIT_MISMATCH, m),
        other => failed(format!("{other:?}")),
    }
}

/// How a new pane's layout op is applied: `layout.open`'s args to its reply.
/// The daemon's goes through its services, so the change is pushed to every
/// client; `th` alone writes the files.
type LayoutFn = dyn Fn(&Value) -> Result<Value, String> + Send + Sync;

/// The verbs, against one holders dir and `$HOME`.
pub struct Ctl {
    holders: HoldersDir,
    home: PathBuf,
    layout: Box<LayoutFn>,
}

#[derive(Deserialize)]
pub(crate) struct SplitArgs {
    pane: String,
    #[serde(default)]
    dir: Dir,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    cmd: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct SendArgs {
    pane: String,
    text: String,
}

#[derive(Deserialize)]
pub(crate) struct ReadArgs {
    pane: String,
    #[serde(default)]
    scrollback: u32,
}

#[derive(Deserialize)]
pub(crate) struct WaitArgs {
    pane: String,
    pattern: String,
    timeout_ms: u64,
    #[serde(default)]
    scrollback: u32,
}

impl Ctl {
    /// The verbs with no daemon: a split's layout change goes straight to
    /// the layout files (hut_core::layout::Store), pushed to nobody.
    pub fn direct(holders: HoldersDir, home: PathBuf) -> Ctl {
        let layouts = crate::layout::Layouts::new(holders.clone(), Arc::new(|_: &str, _: Value| {}));
        Ctl::with_layout(holders, home, move |args| {
            layouts.run(hut_proto::layout::OPEN, args).map_err(|e| e.detail)
        })
    }

    pub fn with_layout(
        holders: HoldersDir,
        home: PathBuf,
        layout: impl Fn(&Value) -> Result<Value, String> + Send + Sync + 'static,
    ) -> Ctl {
        Ctl { holders, home, layout: Box::new(layout) }
    }

    /// Run verb `cmd` with its args.
    pub fn run(&self, cmd: &str, args: &Value) -> Result<Value, CtlError> {
        fn parse<T: serde::de::DeserializeOwned>(cmd: &str, args: &Value) -> Result<T, CtlError> {
            serde_json::from_value(args.clone()).map_err(|e| CtlError::new(EXIT_USAGE, format!("{cmd}: bad args: {e}")))
        }
        match cmd {
            SPLIT => self.split(parse(cmd, args)?),
            SEND => {
                let a: SendArgs = parse(cmd, args)?;
                send(&self.holders, &a.pane, a.text.as_bytes())?;
                Ok(json!({}))
            }
            READ => {
                let a: ReadArgs = parse(cmd, args)?;
                let text = attach::screen(&self.holders, &a.pane, a.scrollback).map_err(ended)?;
                Ok(json!({ "text": text }))
            }
            WAIT => {
                let a: WaitArgs = parse(cmd, args)?;
                wait(&self.holders, &a).map(|line| json!({ "line": line }))
            }
            crate::api::LIST => Ok(crate::api::list()),
            _ => Err(CtlError::new(EXIT_USAGE, format!("unknown command: {cmd}"))),
        }
    }

    fn split(&self, a: SplitArgs) -> Result<Value, CtlError> {
        let caller = self.holders.lookup(&a.pane).map_err(|e| failed(format!("pane {}'s holder: {e}", a.pane)))?;
        let caller = caller.ok_or_else(|| CtlError::new(EXIT_NOT_FOUND, format!("no holder for pane {}", a.pane)))?;
        let (project, beside) = match (self.project_of(&a.pane), a.project) {
            (Some((p, panel)), _) => (p, Some(panel)),
            (None, Some(p)) => (p, None),
            (None, None) => {
                return Err(failed(format!(
                    "pane {} is in no project's layout on this host (a workspace that follows the host's \
                     layout has one); pass --project <root> to open the new pane in that project",
                    a.pane
                )))
            }
        };

        let pane = mint_pane(&a.pane);
        let cwd = a.cwd.or(Some(caller.cwd)).map(PathBuf::from).filter(|c| c.is_dir()).unwrap_or(self.home.clone());
        let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/sh".into());
        let mut argv = vec![shell, "-l".into()];
        if let Some(cmd) = a.cmd.filter(|c| !c.trim().is_empty()) {
            argv.extend(["-c".into(), format!("{cmd}; exec \"${{SHELL:-/bin/sh}}\" -l")]);
        }
        let opts = SpawnOpts { pane: pane.clone(), cwd, env: Vec::new(), argv, cols: 80, rows: 24, buffer: None, linger: None, shell_integration: false };
        let rec = holders::spawn(&self.holders, &opts, exe_of(caller.pid))
            .map_err(|e| failed(format!("starting pane {pane}'s holder: {e}")))?;
        self.copy_pane_project(&a.pane, &pane);

        let mut op = json!({ "project": project, "leaf": { "pane": pane }, "dir": a.dir });
        if let Some(panel) = beside {
            op["beside"] = json!(panel);
        }
        if let Err(e) = (self.layout)(&op) {
            // Shown nowhere, the pane would only be a stray shell.
            unsafe {
                libc::kill(-(rec.shell_pid as i32), libc::SIGHUP);
            }
            self.remove_pane_project(&pane);
            return Err(failed(format!("the layout of {project}: {e}")));
        }
        Ok(json!({ "pane": pane, "project": project }))
    }

    /// The project whose layout holds `pane`, and the panel holding it,
    /// reading every layout file in the dir (the first by file name, should
    /// two). Each is loaded through the store, so a schema 1 file is read as
    /// schema 2 and a newer one is skipped.
    fn project_of(&self, pane: &str) -> Option<(String, String)> {
        #[derive(Deserialize)]
        struct Saved {
            doc: Head,
        }
        #[derive(Deserialize)]
        struct Head {
            project: String,
        }
        let store = Store::new(self.holders.layouts_dir());
        let mut files: Vec<PathBuf> = std::fs::read_dir(self.holders.layouts_dir())
            .ok()?
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "json"))
            .collect();
        files.sort();
        files.into_iter().find_map(|f| {
            let saved: Saved = serde_json::from_slice(&std::fs::read(f).ok()?).ok()?;
            let doc = store.load(&saved.doc.project).ok()?;
            let panel = doc.panel_of(pane)?.to_string();
            Some((doc.project, panel))
        })
    }

    fn panes_dir(&self) -> PathBuf {
        hut_core::app_dir::under(&self.home).join("panes")
    }

    /// Record `new`'s project as `caller`'s is recorded, in whichever form.
    fn copy_pane_project(&self, caller: &str, new: &str) {
        let dir = self.panes_dir();
        for ext in ["project", "json"] {
            if let Ok(bytes) = std::fs::read(dir.join(format!("{caller}.{ext}"))) {
                let _ = std::fs::write(dir.join(format!("{new}.{ext}")), bytes);
            }
        }
    }

    fn remove_pane_project(&self, pane: &str) {
        for ext in ["project", "json"] {
            let _ = std::fs::remove_file(self.panes_dir().join(format!("{pane}.{ext}")));
        }
    }
}

/// A new pane id in `caller`'s namespace: `hut_<install>_sh_<key>` for a
/// caller `hut_<install>_sh_…`, else `hut_sh_<key>` (shellKeys.js).
fn mint_pane(caller: &str) -> String {
    let prefix = match (caller.strip_prefix("hut_"), caller.rfind("_sh_")) {
        (Some(_), Some(i)) if i >= 3 => &caller[..i + 1],
        _ => "hut_",
    };
    let mut bytes = [0u8; 12];
    if std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut bytes)).is_err() {
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
        let seed = t ^ (u128::from(std::process::id()) << 64);
        for (i, b) in bytes.iter_mut().enumerate() {
            *b = (seed >> ((i * 8) % 128)) as u8;
        }
    }
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let key: String = bytes.iter().map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char).collect();
    format!("{prefix}sh_{key}")
}

/// The executable process `pid` runs, if the OS says and it is still there.
fn exe_of(pid: u32) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    let path = {
        let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        let n = unsafe { libc::proc_pidpath(pid as libc::c_int, buf.as_mut_ptr().cast(), buf.len() as u32) };
        if n <= 0 {
            return None;
        }
        buf.truncate(n as usize);
        PathBuf::from(String::from_utf8(buf).ok()?)
    };
    #[cfg(not(target_os = "macos"))]
    let path = std::fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    path.is_file().then_some(path)
}

/// Connect to `pane`'s holder and agree on a protocol.
fn hello(dir: &HoldersDir, pane: &str) -> Result<UnixStream, CtlError> {
    let mut s = attach::connect(dir, pane).map_err(ended)?;
    let gone = |e: std::io::Error| CtlError::new(EXIT_HOLDER_GONE, format!("pane {pane}'s holder: {e}"));
    s.set_read_timeout(Some(IO_TIMEOUT)).map_err(gone)?;
    s.set_write_timeout(Some(IO_TIMEOUT)).map_err(gone)?;
    write_frame(&mut s, &Request::Hello { proto: HOLD_PROTO }).map_err(gone)?;
    match read_frame::<Reply>(&mut s).map_err(gone)? {
        Some(Reply::Hello { proto }) if agree(HOLD_PROTO, proto) == Some(proto) => Ok(s),
        Some(Reply::Hello { proto }) => {
            Err(CtlError::new(EXIT_MISMATCH, format!("pane {pane}'s holder speaks protocol {proto}")))
        }
        _ => Err(CtlError::new(EXIT_HOLDER_GONE, format!("pane {pane}'s holder didn't say hello"))),
    }
}

/// Write `bytes` to `pane`'s shell, returning once the holder has them.
fn send(dir: &HoldersDir, pane: &str, bytes: &[u8]) -> Result<(), CtlError> {
    let mut s = hello(dir, pane)?;
    let gone = |e: std::io::Error| CtlError::new(EXIT_HOLDER_GONE, format!("pane {pane}'s holder: {e}"));
    write_frame(&mut s, &Request::Write { bytes: bytes.to_vec() }).map_err(gone)?;
    write_frame(&mut s, &Request::Info).map_err(gone)?;
    loop {
        match read_frame::<Reply>(&mut s) {
            Ok(Some(Reply::Info(_))) => return Ok(()),
            Ok(Some(Reply::Exited { .. })) | Ok(None) => {
                return Err(CtlError::new(EXIT_HOLDER_GONE, format!("pane {pane}'s shell exited")))
            }
            Ok(Some(_)) => {}
            Err(e) if e.get_ref().and_then(|e| e.downcast_ref()) == Some(&HoldError::Unknown) => {}
            Err(e) => return Err(gone(e)),
        }
    }
}

/// Read `a.pane`'s screen until `a.pattern` matches; the matching line.
fn wait(dir: &HoldersDir, a: &WaitArgs) -> Result<String, CtlError> {
    let re = regex::RegexBuilder::new(&a.pattern)
        .multi_line(true)
        .build()
        .map_err(|e| CtlError::new(EXIT_USAGE, format!("bad pattern: {e}")))?;
    let deadline = Instant::now() + Duration::from_millis(a.timeout_ms);
    let mut seen = false;
    loop {
        match attach::screen(dir, &a.pane, a.scrollback) {
            Ok(text) => {
                seen = true;
                if let Some(m) = re.find(&text) {
                    let start = text[..m.start()].rfind('\n').map_or(0, |i| i + 1);
                    let end = text[m.end()..].find('\n').map_or(text.len(), |i| m.end() + i);
                    return Ok(text[start..end].trim_end().to_string());
                }
            }
            // The pane was there and is gone: its shell exited first.
            Err(Ended::NotFound(_) | Ended::HolderGone(_)) if seen => {
                return Err(CtlError::new(
                    EXIT_HOLDER_GONE,
                    format!("pane {}'s shell exited before /{}/ showed", a.pane, a.pattern),
                ))
            }
            Err(e) => return Err(ended(e)),
        }
        if Instant::now() >= deadline {
            return Err(CtlError::new(
                EXIT_TIMED_OUT,
                format!("/{}/ did not show in pane {} within {} ms", a.pattern, a.pane, a.timeout_ms),
            ));
        }
        std::thread::sleep(WAIT_POLL);
    }
}

// --- ctl.sock -------------------------------------------------------------------------

/// Where the daemons' ctl sockets are: beside `holders` (module comment).
pub fn ctl_dir(holders: &HoldersDir) -> PathBuf {
    let hidden = holders.dir.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.'));
    holders.dir.with_file_name(if hidden { ".ctl" } else { "ctl" })
}

/// The uid of the process at the other end of `s`.
pub fn client_uid(s: &UnixStream) -> std::io::Result<u32> {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let r = unsafe {
            libc::getsockopt(s.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, (&raw mut cred).cast(), &mut len)
        };
        if r != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(cred.uid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        let (mut uid, mut gid) = (0, 0);
        if unsafe { libc::getpeereid(s.as_raw_fd(), &mut uid, &mut gid) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(uid)
    }
}

/// Listen on `path` (0600) and serve `ctl` there, each connection on its
/// own thread, to peers whose uid (by `uid_of`: `client_uid` but in tests) is
/// ours.
pub fn listen_at(
    path: &Path,
    ctl: Arc<Ctl>,
    uid_of: fn(&UnixStream) -> std::io::Result<u32>,
) -> std::io::Result<std::thread::JoinHandle<()>> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let staging = path.with_file_name(format!(".{name}.{}", std::process::id()));
    let _ = std::fs::remove_file(&staging);
    let listener = UnixListener::bind(&staging)?;
    std::fs::set_permissions(&staging, std::fs::Permissions::from_mode(0o600))?;
    std::fs::rename(&staging, path)?;
    Ok(std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(conn) = conn else { continue };
            let ctl = ctl.clone();
            std::thread::spawn(move || serve(conn, &ctl, uid_of));
        }
    }))
}

fn serve(mut conn: UnixStream, ctl: &Ctl, uid_of: fn(&UnixStream) -> std::io::Result<u32>) {
    let me = unsafe { libc::geteuid() };
    let reply = match uid_of(&conn) {
        Ok(uid) if uid == me => {
            let _ = conn.set_read_timeout(Some(IO_TIMEOUT));
            let mut line = String::new();
            let read = BufReader::new((&conn).take(MAX_REQUEST)).read_line(&mut line);
            let _ = conn.set_read_timeout(None);
            #[derive(Deserialize)]
            struct Req {
                cmd: String,
                #[serde(default)]
                args: Value,
            }
            match read.map_err(|e| e.to_string()).and_then(|_| serde_json::from_str::<Req>(&line).map_err(|e| e.to_string())) {
                Ok(req) => match ctl.run(&req.cmd, &req.args) {
                    Ok(v) => json!({ "ok": v }),
                    Err(e) => json!(e),
                },
                Err(e) => json!(CtlError::new(EXIT_USAGE, format!("bad request: {e}"))),
            }
        }
        Ok(uid) => {
            log(Level::Warn, format_args!("ctl.sock: refused a client of uid {uid}"));
            json!(failed(format!("ctl.sock refuses uid {uid}: it serves only uid {me}")))
        }
        Err(e) => json!(failed(format!("ctl.sock: the client's uid: {e}"))),
    };
    let _ = writeln!(conn, "{reply}");
}

/// One request to the ctl socket at `path`; its reply.
pub fn request(path: &Path, cmd: &str, args: &Value) -> Result<Value, CtlError> {
    let s = UnixStream::connect(path).map_err(|e| failed(format!("{}: {e}", path.display())))?;
    request_on(s, cmd, args)
}

fn request_on(mut s: UnixStream, cmd: &str, args: &Value) -> Result<Value, CtlError> {
    let lost = |e: std::io::Error| failed(format!("ctl.sock: {e}"));
    writeln!(s, "{}", json!({ "cmd": cmd, "args": args })).map_err(lost)?;
    let mut line = String::new();
    BufReader::new(&s).read_line(&mut line).map_err(lost)?;
    let reply: Value = serde_json::from_str(&line).map_err(|e| failed(format!("ctl.sock: bad reply {line:?}: {e}")))?;
    match reply.get("ok") {
        Some(v) => Ok(v.clone()),
        None => Err(serde_json::from_value(reply.clone()).unwrap_or_else(|_| failed(format!("ctl.sock: {reply}")))),
    }
}

/// `<version>-<pid>.sock`'s parts.
fn parse_sock_name(name: &str) -> Option<(Vec<u64>, u32)> {
    let (version, pid) = name.strip_suffix(".sock")?.rsplit_once('-')?;
    let v = version.split('.').map(|p| p.parse::<u64>().unwrap_or(0)).collect();
    Some((v, pid.parse().ok()?))
}

/// The live daemon to ask: the newest version's that accepts, then the
/// most recently bound.
fn connect_live(dir: &Path) -> Option<UnixStream> {
    let mut socks: Vec<(Vec<u64>, std::time::SystemTime, PathBuf)> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let (v, _) = parse_sock_name(&e.file_name().to_string_lossy())?;
            let mtime = e.metadata().and_then(|m| m.modified()).ok()?;
            Some((v, mtime, e.path()))
        })
        .collect();
    socks.sort_by(|a, b| (&b.0, b.1).cmp(&(&a.0, a.1)));
    socks.into_iter().find_map(|(_, _, p)| UnixStream::connect(p).ok())
}

/// The daemon's end: listen on this daemon's ctl socket, a split's layout
/// change going through `layout` (the daemon's services, which push it). The
/// socket's path, to remove on the way out; `None` (logged) if it couldn't
/// be bound, which costs only `th`'s pushes.
pub fn serve_daemon(layout: impl Fn(&Value) -> Result<Value, String> + Send + Sync + 'static) -> Option<PathBuf> {
    link_th();
    let holders = holders::holders_dir();
    let dir = ctl_dir(&holders);
    let prepared = match &holders.fallback_root {
        Some(root) => crate::paths::private_dir(root),
        None => dir.parent().map_or(Ok(()), std::fs::create_dir_all),
    }
    .and_then(|()| crate::paths::private_dir(&dir));
    if let Err(e) = prepared {
        log(Level::Warn, format_args!("ctl.sock: {}: {e}", dir.display()));
        return None;
    }
    reap_stale(&dir);
    let path = dir.join(format!("{}-{}.sock", env!("CARGO_PKG_VERSION"), std::process::id()));
    let home = std::env::home_dir().unwrap_or_else(|| PathBuf::from("/"));
    let ctl = Arc::new(Ctl::with_layout(holders, home, layout));
    match listen_at(&path, ctl, client_uid) {
        Ok(_) => {
            log(Level::Info, format_args!("ctl.sock: listening on {}", path.display()));
            Some(path)
        }
        Err(e) => {
            log(Level::Warn, format_args!("ctl.sock: {}: {e}", path.display()));
            None
        }
    }
}

/// Point [`CONCH_LINK`] and [`TH_LINK`] at this daemon's own binary, as the notch points
/// `hut-hook` (hut_core::notch::swap_link: an atomic replace, nothing done
/// when it already points here). Every daemon start does it, so the newest
/// daemon to start owns the link, and one left at a binary a later install
/// pruned (#41 keeps only the current, previous and live holders' versions)
/// is re-pointed by the next start.
fn link_th() {
    let (Some(home), Ok(exe)) = (std::env::home_dir(), std::env::current_exe()) else { return };
    let dir = hut_core::app_dir::under(&home);
    for link in [CONCH_LINK, TH_LINK] {
        if let Err(e) = hut_core::notch::swap_link(&dir.join(link), &exe) {
            log(Level::Warn, format_args!("{link}: {e}"));
        }
    }
}

/// Remove the ctl sockets of daemons whose pid is gone.
fn reap_stale(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let Some((_, pid)) = parse_sock_name(&e.file_name().to_string_lossy()) else { continue };
        let dead = unsafe { libc::kill(pid as libc::pid_t, 0) } != 0
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
        if dead {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

// --- th -------------------------------------------------------------------------------

#[derive(Parser)]
#[command(name = "conch", bin_name = "conch", about = "Drive Conch panes from a shell in one")]
struct ThCli {
    #[command(subcommand)]
    verb: Verb,
    /// The holders dir, instead of the host's (tests).
    #[arg(long, hide = true, global = true)]
    holders_dir: Option<PathBuf>,
}

#[derive(Clone, Copy, ValueEnum)]
enum SplitDir {
    /// The new panel to the right of this pane's panel.
    Row,
    /// The new panel below this pane's panel.
    Col,
}

#[derive(Subcommand)]
enum Verb {
    /// Open a new pane in a new panel beside this pane's panel (in the
    /// host's layout, so every attached term.hut shows it), running a
    /// shell, or CMD and then a shell. Prints the new pane's id.
    Split {
        /// The pane to open beside; `$HUT_PANE` (this pane) if none.
        #[arg(long)]
        pane: Option<String>,
        #[arg(long, value_enum, default_value = "row")]
        dir: SplitDir,
        /// The project (its root path on this host) to open the pane in, as
        /// a tab of its first panel, when the pane is in no project's layout.
        #[arg(long)]
        project: Option<String>,
        /// The new shell's working directory; the pane's if none.
        #[arg(long)]
        cwd: Option<String>,
        /// A command to run in the new pane, joined with spaces.
        #[arg(last = true)]
        cmd: Vec<String>,
    },
    /// Type TEXT into a pane.
    Send {
        #[arg(long)]
        pane: Option<String>,
        /// Press Enter after the text.
        #[arg(long, short = 'e')]
        enter: bool,
        /// The text, joined with spaces.
        #[arg(required = true)]
        text: Vec<String>,
    },
    /// Print a pane's screen as plain text.
    Read {
        #[arg(long)]
        pane: Option<String>,
        /// Up to this many lines from above the screen too.
        #[arg(long, default_value_t = 0)]
        scrollback: u32,
    },
    /// Wait until a pane's screen matches a regex, and print the matching
    /// line. Exits 0 on a match, 1 on timeout, 81 if the shell exits first.
    Wait {
        #[arg(long)]
        pane: Option<String>,
        /// The regex (`^` and `$` match at each line).
        #[arg(long = "for", value_name = "REGEX")]
        pattern: String,
        /// Seconds to wait.
        #[arg(long, default_value_t = 30.0)]
        timeout: f64,
        #[arg(long, default_value_t = 0)]
        scrollback: u32,
    },
    /// List or describe the methods of the running daemon (this th's own
    /// when none runs): each request's class, events, and JSON examples.
    Api {
        #[command(subcommand)]
        verb: ApiVerb,
    },
}

#[derive(Subcommand)]
enum ApiVerb {
    /// Every method, one per line: name, class (or event), capability.
    List {
        /// The list as JSON: `{version, source, methods}`.
        #[arg(long)]
        json: bool,
    },
    /// One method: what it is, where it runs, and an example.
    Describe {
        method: String,
        /// The method as JSON.
        #[arg(long)]
        json: bool,
    },
}

/// The methods to show: the live daemon's, over ctl.sock, or this build's
/// when none runs or the one running predates `api.list`. Its version,
/// where the list came from (`daemon` or `static`), and the list.
fn api_methods(holders: &HoldersDir) -> (String, &'static str, Vec<hut_proto::api::Method>) {
    let own = || (env!("CARGO_PKG_VERSION").to_string(), "static", crate::api::methods());
    let Some(s) = connect_live(&ctl_dir(holders)) else { return own() };
    let Ok(v) = request_on(s, crate::api::LIST, &json!({})) else { return own() };
    let version = v["version"].as_str().unwrap_or("?").to_string();
    match serde_json::from_value(v["methods"].clone()) {
        Ok(methods) => (version, "daemon", methods),
        Err(_) => own(),
    }
}

/// `th api …`'s output.
fn api(holders: &HoldersDir, verb: ApiVerb) -> Result<Option<String>, CtlError> {
    let (version, source, methods) = api_methods(holders);
    match verb {
        ApiVerb::List { json: true } => {
            Ok(Some(json!({ "version": version, "source": source, "methods": methods }).to_string()))
        }
        ApiVerb::List { json: false } => {
            let header = match source {
                "daemon" => format!("# conch-server {version}: the running daemon's methods"),
                _ => format!("# th {version}: no daemon answered, so this build's own methods"),
            };
            Ok(Some(hut_proto::api::render_list(&header, &methods).trim_end().to_string()))
        }
        ApiVerb::Describe { method, json } => {
            let m = methods.iter().find(|m| m.name == method).ok_or_else(|| {
                CtlError::new(EXIT_USAGE, format!("no method {method:?} (`conch api list` lists them)"))
            })?;
            Ok(Some(if json {
                serde_json::to_string_pretty(m).unwrap_or_default()
            } else {
                hut_proto::api::render_describe(m).trim_end().to_string()
            }))
        }
    }
}

/// `th <verb> …` with `args` (argv, the program name first): ask the live
/// daemon through ctl.sock, or, with none, do it here.
pub fn main_from(args: impl IntoIterator<Item = OsString>) -> ExitCode {
    ExitCode::from(th_status(args) as u8)
}

/// [`main_from`]'s exit status (0..=255), for a caller that exits itself
/// (the app's `th`).
pub fn th_status(args: impl IntoIterator<Item = OsString>) -> i32 {
    let cli = match ThCli::try_parse_from(args) {
        Ok(c) => c,
        Err(e) => {
            let _ = e.print();
            return if e.use_stderr() { EXIT_USAGE } else { 0 };
        }
    };
    let holders = cli.holders_dir.map(HoldersDir::at).unwrap_or_else(holders::holders_dir);
    let caller = |p: Option<String>| {
        p.or_else(|| std::env::var("HUT_PANE").ok()).filter(|p| !p.is_empty()).ok_or_else(|| {
            CtlError::new(EXIT_USAGE, "no pane: run this in a Conch pane (it sets HUT_PANE) or pass --pane")
        })
    };
    let call = |cmd: &str, args: Value| -> Result<Value, CtlError> {
        match connect_live(&ctl_dir(&holders)) {
            Some(s) => request_on(s, cmd, &args),
            None => {
                let home = std::env::home_dir().unwrap_or_else(|| PathBuf::from("/"));
                Ctl::direct(holders.clone(), home).run(cmd, &args)
            }
        }
    };
    let result = (|| -> Result<Option<String>, CtlError> {
        match cli.verb {
            Verb::Split { pane, dir, project, cwd, cmd } => {
                let dir = match dir {
                    SplitDir::Row => "row",
                    SplitDir::Col => "col",
                };
                let mut args = json!({ "pane": caller(pane)?, "dir": dir });
                if let Some(p) = project {
                    args["project"] = json!(p);
                }
                if let Some(c) = cwd {
                    args["cwd"] = json!(c);
                }
                if !cmd.is_empty() {
                    args["cmd"] = json!(cmd.join(" "));
                }
                let v = call(SPLIT, args)?;
                Ok(v["pane"].as_str().map(str::to_string))
            }
            Verb::Send { pane, enter, text } => {
                let mut text = text.join(" ");
                if enter {
                    text.push('\r');
                }
                call(SEND, json!({ "pane": caller(pane)?, "text": text }))?;
                Ok(None)
            }
            Verb::Read { pane, scrollback } => {
                let v = call(READ, json!({ "pane": caller(pane)?, "scrollback": scrollback }))?;
                Ok(Some(v["text"].as_str().unwrap_or_default().to_string()))
            }
            Verb::Wait { pane, pattern, timeout, scrollback } => {
                let timeout_ms = (timeout.max(0.0) * 1000.0) as u64;
                let args = json!({ "pane": caller(pane)?, "pattern": pattern, "timeout_ms": timeout_ms, "scrollback": scrollback });
                let v = call(WAIT, args)?;
                Ok(v["line"].as_str().map(str::to_string))
            }
            Verb::Api { verb } => api(&holders, verb),
        }
    })();
    match result {
        Ok(out) => {
            if let Some(out) = out {
                println!("{out}");
            }
            0
        }
        Err(e) => {
            eprintln!("conch: {}", e.msg);
            e.exit.clamp(1, 255)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_pane_is_in_the_callers_namespace() {
        let p = mint_pane("hut_abcd_sh_caller1");
        assert!(p.starts_with("hut_abcd_sh_") && p.len() == "hut_abcd_sh_".len() + 12, "{p}");
        assert!(mint_pane("hut_sh_x12345").starts_with("hut_sh_"));
        assert!(mint_pane("p1").starts_with("hut_sh_"));
        assert_ne!(mint_pane("p1"), mint_pane("p1"));
    }

    #[test]
    fn ctl_sits_beside_the_holders() {
        assert_eq!(ctl_dir(&HoldersDir::at("/d/term-hut/holders")), PathBuf::from("/d/term-hut/ctl"));
        assert_eq!(ctl_dir(&HoldersDir::at("/tmp/hut-501/.holders")), PathBuf::from("/tmp/hut-501/.ctl"));
    }

    #[test]
    fn sock_names_order_by_version() {
        assert_eq!(parse_sock_name("26.11.5-123.sock"), Some((vec![26, 11, 5], 123)));
        assert!(parse_sock_name("26.11.10-1.sock").unwrap().0 > parse_sock_name("26.11.9-2.sock").unwrap().0);
        assert_eq!(parse_sock_name(".26.11.5-1.sock.9"), None);
    }
}
