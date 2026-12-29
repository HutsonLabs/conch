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
// - `pane.status{pane, state, kind?, title?, msg?}`: set the pane's program
//   status exactly as a program in it would, with OSC 7501
//   (hut_proto::program_status): the report is written to the pane's
//   terminal (its shell's controlling tty), so it reaches the holder as the
//   pane's own output, and the holder keeps it in its record and every
//   client (the app's tab, a daemon's clients) hears of it the
//   way they hear of any program's. Nothing in holder protocol v1 changes,
//   so a holder from any release takes it. The reply waits (briefly) for
//   the holder's record to show the change: `recorded`. `state` `clear`
//   clears the pane's records. Claude Code mods' hooks call it (`conch
//   status`).
// - `pane.list{}`: the panes the caller can address with these verbs (every
//   live holder in this holders dir, the same set `send` and `read` reach):
//   `{id, title, cwd, command, pid, tty}` each, `title` the newest program
//   status title, else the foreground program, `pid` the pane's shell and
//   `tty` its terminal (null where the OS won't say). `conch panes --json`
//   adds `here: true` to the pane whose shell is an ancestor of the `conch`
//   process: the pane the caller really runs in. A pane id in the
//   environment is only inherited (a daemon or background job a pane
//   started keeps it), so a caller that must not act for another pane
//   (the Claude mods) asks which pane is `here`, and `conch status --here`
//   refuses (exit 2) unless the pane it sets is the caller's.
// - `conch agent run …` (a CLI verb, no ctl.sock request, hidden from the
//   help): spawns a detached agent exactly as the app's `conch agent run`
//   does (hut_core::agents::spawn and deliver_prompt; `claude` from PATH;
//   `~/.conch/agents/<id>/`; the same report lines), so the Claude mods'
//   `/detach` and a host's new-agent launch work where only conch-server's
//   `conch` is on PATH (every Conch pane: hold puts ~/.conch/bin first). The
//   app's own `conch` keeps its own `agent` (cli.rs) and forwards the rest.
// - `conch review …` (likewise no ctl.sock request): the marks and notes on a
//   commit of the repo in the current directory (review_cli.rs).
// - `conch mod link <mod>` (likewise no ctl.sock request, and hidden): a
//   Claude Code mod's line to Conch's own chrome, held open while its
//   session runs (mods.rs). `conch panes --json`'s `mods: 1`, beside `here`,
//   says this `conch` has it, and `jobs: 1` on every row that it takes
//   `--job <id>`, for a background session (`claude agents`), in no pane.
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
// The CLI (`main_from`) is `conch-server conch …` (or `conch-server th …`), and
// `conch …` itself when the binary is run under that name, or `th …`, its
// name before 27.1: the newest version's daemon keeps `~/.conch/bin/conch` and
// `~/.conch/bin/th` pointing at itself (`link_th`; the app dir, under its old
// name `~/.term-hut` on a host set up before 27.1), and holders put that
// dir first on their shells' PATH (hold.rs), so an agent in a pane on the
// host just runs `conch` (or `th`). Its help lists these verbs (`status`
// and `panes` being `pane.status` and `pane.list`) and `conch api`, and
// nothing else. The app's own `conch` forwards them here, so on the Mac they work the same
// against its holders. Exit statuses: 0 done (wait: matched), 1 wait timed out, 2 usage
// (no pane, a bad regex), 3 failed (refused, the layout said no, a holder
// that wouldn't start), 80 the pane has no holder, 81 its holder went away
// (wait: the shell exited before the text showed), 82 protocol mismatch.

use std::cmp::Ordering;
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
pub const STATUS: &str = "pane.status";
pub const PANES: &str = "pane.list";

/// How long `pane.status` waits for the holder's record to show the report.
const STATUS_SETTLE: Duration = Duration::from_secs(2);

/// The links, under the app dir (hut_core::app_dir), the newest version's
/// daemon points at its own binary, so the pane CLI is at a fixed place on the host under both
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
pub(crate) struct StatusArgs {
    pane: String,
    state: String,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    msg: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct PanesArgs {}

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
            SPLIT => {
                let mut a: SplitArgs = parse(cmd, args)?;
                a.pane = self.holder_pane(&a.pane);
                self.split(a)
            }
            SEND => {
                let a: SendArgs = parse(cmd, args)?;
                send(&self.holders, &self.holder_pane(&a.pane), a.text.as_bytes())?;
                Ok(json!({}))
            }
            READ => {
                let a: ReadArgs = parse(cmd, args)?;
                let text = attach::screen(&self.holders, &self.holder_pane(&a.pane), a.scrollback).map_err(ended)?;
                Ok(json!({ "text": text }))
            }
            WAIT => {
                let mut a: WaitArgs = parse(cmd, args)?;
                a.pane = self.holder_pane(&a.pane);
                wait(&self.holders, &a).map(|line| json!({ "line": line }))
            }
            STATUS => {
                let mut a: StatusArgs = parse(cmd, args)?;
                a.pane = self.holder_pane(&a.pane);
                self.status(&a)
            }
            PANES => {
                let _: PanesArgs = parse(cmd, &if args.is_null() { json!({}) } else { args.clone() })?;
                self.panes()
            }
            crate::api::LIST => Ok(crate::api::list()),
            _ => Err(CtlError::new(EXIT_USAGE, format!("unknown command: {cmd}"))),
        }
    }

    /// The holder id `pane` names: itself, or, for a pane key (`sh_…`, the
    /// app's `$CONCH_PANE_ID`) with no holder of that name, the live holder
    /// whose id ends in it (`hut_<key>` or `hut_<install>_<key>`).
    fn holder_pane(&self, pane: &str) -> String {
        if !pane.starts_with("sh_") || matches!(self.holders.lookup(pane), Ok(Some(_))) {
            return pane.to_string();
        }
        let tail = format!("_{pane}");
        self.holders
            .list()
            .ok()
            .and_then(|recs| recs.into_iter().find(|r| r.pane.starts_with("hut_") && r.pane.ends_with(&tail)))
            .map_or_else(|| pane.to_string(), |r| r.pane)
    }

    /// `pane.status`: the report written to the pane's terminal.
    fn status(&self, a: &StatusArgs) -> Result<Value, CtlError> {
        use hut_proto::program_status::{parse_report, report_body, sequence, Kind, Report, State, StatusRecord};
        let usage = |m: String| CtlError::new(EXIT_USAGE, m);
        let body = if a.state == "clear" {
            "state=clear".to_string()
        } else {
            let state = match a.state.as_str() {
                "idle" => State::Idle,
                "working" => State::Working,
                "done" => State::Done,
                "blocked" => State::Blocked,
                "error" => State::Error,
                s => return Err(usage(format!("no state {s:?}: idle, working, done, blocked, error or clear"))),
            };
            let kind = match a.kind.as_deref() {
                None => None,
                Some(_) if state != State::Blocked => return Err(usage("--kind is for a blocked status".into())),
                Some("permission") => Some(Kind::Permission),
                Some("question") => Some(Kind::Question),
                Some("auth") => Some(Kind::Auth),
                Some(k) => return Err(usage(format!("no kind {k:?}: permission, question or auth"))),
            };
            // One line, no control characters: the title and message are
            // base64 on the wire (nothing in them can end the sequence or
            // start another), and parse_report refuses a control character
            // in either, so they are dropped here rather than refused.
            let one_line = |t: &Option<String>| {
                t.as_ref().map(|t| t.split_whitespace().collect::<Vec<_>>().join(" ").chars().filter(|c| !c.is_control()).collect::<String>())
            };
            let rec = StatusRecord { id: None, state, kind, progress: None, app: None, title: one_line(&a.title), msg: one_line(&a.msg) };
            let body = report_body(&rec);
            if !matches!(parse_report(&body), Some(Report::Set(_))) {
                return Err(usage("the status is over OSC 7501's limits (a title up to 192 bytes, a message up to 2048)".into()));
            }
            body
        };
        let rec = self
            .holders
            .lookup(&a.pane)
            .map_err(|e| failed(format!("pane {}'s holder: {e}", a.pane)))?
            .ok_or_else(|| CtlError::new(EXIT_NOT_FOUND, format!("no holder for pane {}", a.pane)))?;
        let tty = holders::tty_of(rec.shell_pid, rec.pid)
            .ok_or_else(|| CtlError::new(EXIT_HOLDER_GONE, format!("pane {}'s terminal: its shell has none", a.pane)))?;
        let before = rec.status;
        write_tty(&tty, &sequence(&body)).map_err(|e| failed(format!("pane {}'s terminal {}: {e}", a.pane, tty.display())))?;
        let deadline = Instant::now() + STATUS_SETTLE;
        let recorded = loop {
            match self.holders.lookup(&a.pane) {
                Ok(Some(now)) if now.status != before => break true,
                Ok(Some(_)) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
                _ => break false,
            }
        };
        // A report equal to the record already kept changes nothing: that is
        // recorded too.
        let same = parse_report(&body).is_some_and(|r| {
            let mut recs = hut_proto::program_status::Records::default();
            for r in &before {
                recs.apply(Report::Set(r.clone()));
            }
            !recs.apply(r)
        });
        Ok(json!({ "pane": a.pane, "recorded": recorded || same }))
    }

    /// `pane.list`: every live holder, as an agent addresses it.
    fn panes(&self) -> Result<Value, CtlError> {
        let recs = self.holders.list().map_err(|e| failed(format!("the holders: {e}")))?;
        let out: Vec<Value> = recs
            .into_iter()
            .map(|r| {
                let cwd = crate::hold::shell_cwd(r.shell_pid).unwrap_or_else(|| r.cwd.clone());
                let shell = r.cmd.first().map(|c| c.rsplit('/').next().unwrap_or(c).trim_start_matches('-').to_string());
                let command = r.foreground.clone().or(shell).unwrap_or_default();
                let title = r
                    .status
                    .iter()
                    .rev()
                    .find_map(|s| s.title.clone())
                    .unwrap_or_else(|| command.clone());
                let tty = holders::tty_of(r.shell_pid, r.pid).map(|t| t.to_string_lossy().into_owned());
                json!({ "id": r.pane, "title": title, "cwd": cwd, "command": command, "pid": r.shell_pid, "tty": tty })
            })
            .collect();
        Ok(Value::Array(out))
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

/// Write `bytes` to the terminal at `tty` in one write, never blocking for
/// long (a terminal whose output is stopped, ^S, would hold a blocking one).
fn write_tty(tty: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK)
        .open(tty)?;
    let deadline = Instant::now() + IO_TIMEOUT;
    let mut off = 0;
    while off < bytes.len() {
        match f.write(&bytes[off..]) {
            Ok(0) => return Err(std::io::ErrorKind::WriteZero.into()),
            Ok(n) => off += n,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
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
    // A PermissionRequest hook an earlier release left in this host's Claude settings.
    if let Some(home) = std::env::home_dir() {
        if let Err(e) = hut_core::legacy_hook::retire(&home) {
            log(Level::Warn, format_args!("legacy hook: {e}"));
        }
    }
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

/// How often a running daemon looks whether the links are still right.
const LINK_LOOK: Duration = Duration::from_secs(3);

/// Point [`CONCH_LINK`] and [`TH_LINK`] at this daemon's own binary
/// (hut_core::app_dir::swap_link: an atomic replace, nothing done when it
/// already points here), unless one works and is a newer version's:
/// clients of different versions share a host, each with its own daemon, and
/// the newest version owns the links whichever started last.
fn link_th() {
    let (Some(home), Ok(exe)) = (std::env::home_dir(), std::env::current_exe()) else { return };
    let dir = hut_core::app_dir::under(&home);
    let links = [CONCH_LINK, TH_LINK].map(|l| dir.join(l));
    for link in &links {
        if !(link.exists() && link_cmp(link) == Some(Ordering::Greater)) {
            point_link(link, &exe);
        }
    }
    // Releases through 261222.847 take the links at every start, whatever
    // they point at, so an older client connecting would leave the host's
    // panes with its old CLI: taken back while this daemon runs.
    std::thread::spawn(move || loop {
        std::thread::sleep(LINK_LOOK);
        for link in &links {
            if let Some(why) = link_stale(link) {
                if point_link(link, &exe) {
                    log(Level::Info, format_args!("{}: taken back ({why})", link.display()));
                }
            }
        }
    });
}

fn point_link(link: &Path, exe: &Path) -> bool {
    match hut_core::app_dir::swap_link(link, exe) {
        Ok(()) => true,
        Err(e) => {
            log(Level::Warn, format_args!("{}: {e}", link.display()));
            false
        }
    }
}

/// How the version `link`'s target is named for compares with this build's.
fn link_cmp(link: &Path) -> Option<Ordering> {
    hut_proto::install::binary_version_cmp(&std::fs::read_link(link).ok()?, env!("CARGO_PKG_VERSION"))
}

/// Why the CLI link `link` should be pointed at this build: it is missing,
/// leads nowhere, or leads to an older version's server. None for any other
/// that works (the same or a newer version's, or one whose name carries no
/// version), and for a file that isn't a link.
pub fn link_stale(link: &Path) -> Option<String> {
    let Ok(meta) = std::fs::symlink_metadata(link) else { return Some("none there".into()) };
    if !meta.file_type().is_symlink() {
        return None;
    }
    let old = std::fs::read_link(link).ok()?;
    if !link.exists() {
        return Some(format!("it led nowhere: {}", old.display()));
    }
    (link_cmp(link) == Some(Ordering::Less)).then(|| format!("it led to an older version: {}", old.display()))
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
enum StatusState {
    Idle,
    Working,
    Done,
    /// Waiting on the user (`--kind` says for what).
    Blocked,
    Error,
    /// Clear the pane's status.
    Clear,
}

#[derive(Clone, Copy, ValueEnum)]
enum StatusKind {
    Permission,
    Question,
    Auth,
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
    /// Set this pane's program status, as a program printing OSC 7501 would:
    /// the tab and every attached Conch show it. A new shell
    /// prompt drops working and blocked.
    Status {
        #[arg(value_enum)]
        state: StatusState,
        /// What a blocked status waits for.
        #[arg(long, value_enum)]
        kind: Option<StatusKind>,
        /// A short title (up to 192 bytes).
        #[arg(long)]
        title: Option<String>,
        /// A one-line message (up to 2048 bytes).
        #[arg(long)]
        msg: Option<String>,
        /// The pane; this one (`$HUT_PANE`, else `$CONCH_PANE_ID`) if none.
        #[arg(long)]
        pane: Option<String>,
        /// Only if this process runs in that pane (its shell is an
        /// ancestor): an id inherited by a daemon or a background job is
        /// refused, exit 2.
        #[arg(long)]
        here: bool,
    },
    /// List the panes these verbs can address: id, title, cwd, command.
    Panes {
        /// As JSON: `[{id, title, cwd, command, pid, tty, here?}]`, `here`
        /// on the pane this process runs in.
        #[arg(long)]
        json: bool,
    },
    /// The review of a commit in this directory's jj repo: read the notes left
    /// on its lines and resolve them, leave notes, mark mechanical edits.
    Review {
        #[command(subcommand)]
        verb: crate::review_cli::ReviewVerb,
    },
    /// A Claude Code mod's line to Conch's own chrome (mods.rs). Hidden: only
    /// the mods run it, once `conch panes --json` says `mods` of their pane.
    #[command(hide = true)]
    Mod {
        #[command(subcommand)]
        verb: ModVerb,
    },
    /// Detached agents (`conch agent run`), as the app's CLI spawns them,
    /// for hosts and panes without it. Hidden: the help lists pane verbs.
    #[command(hide = true)]
    Agent {
        #[command(subcommand)]
        verb: AgentVerb,
    },
    /// List or describe the methods of the running daemon (this th's own
    /// when none runs): each request's class, events, and JSON examples.
    Api {
        #[command(subcommand)]
        verb: ApiVerb,
    },
}

#[derive(Subcommand)]
enum ModVerb {
    /// Hold mod NAME's line open: reports in on stdin, whether a card stands
    /// in for it and the card's buttons out on stdout, a JSON object a line.
    Link {
        name: String,
        /// The mod's session is background job JOB's (`claude agents`), which
        /// runs in no pane.
        #[arg(long)]
        job: Option<String>,
    },
}

#[derive(Subcommand)]
enum AgentVerb {
    /// Spawn a detached agent with an opening prompt; it outlives this
    /// process. Prints `<id> · spawned · pid <pid> · ~/.conch/agents/<id>/`.
    Run(AgentRunArgs),
}

/// The app's `conch agent run` options (src-tauri/src/cli.rs AgentRunOpts).
#[derive(clap::Args, Debug, Default)]
#[command(group = clap::ArgGroup::new("prompt_src").required(true).multiple(false))]
pub struct AgentRunArgs {
    /// Working directory for the agent (defaults to the current directory).
    #[arg(long)]
    pub cwd: Option<String>,
    /// The opening prompt, inline.
    #[arg(long, group = "prompt_src")]
    pub prompt: Option<String>,
    /// Read the opening prompt from a file.
    #[arg(long, group = "prompt_src")]
    pub prompt_file: Option<String>,
    /// Label recorded in the agent's meta.
    #[arg(long)]
    pub label: Option<String>,
    /// acceptEdits | default | plan | bypassPermissions
    #[arg(long)]
    pub permission_mode: Option<String>,
    #[arg(long)]
    pub model: Option<String>,
    #[arg(long)]
    pub effort: Option<String>,
    /// Resume this Claude Code session: the agent picks up its
    /// conversation, the prompt its next turn.
    #[arg(long, value_name = "SESSION_ID")]
    pub resume: Option<String>,
}

/// `conch agent run` on `host`: hut_core::agents' spawn (the app dir's
/// `agents/<id>/`, `claude` from the host's PATH), then the opening prompt
/// into its FIFO. Answers the agent's id and pid.
pub fn agent_run(host: &hut_core::agents::Host, a: &AgentRunArgs, started_by: &str) -> Result<(String, u32), String> {
    let prompt = match (&a.prompt, &a.prompt_file) {
        (Some(p), None) => p.clone(),
        (None, Some(f)) => std::fs::read_to_string(f).map_err(|e| format!("cannot read --prompt-file {f}: {e}"))?,
        _ => return Err("exactly one of --prompt/--prompt-file is required".into()),
    };
    if prompt.trim().is_empty() {
        return Err("the prompt is empty — the agent would sit idle forever".into());
    }
    // A missing cwd fails now, where the caller sees it, not as an agent
    // quietly working in $HOME.
    let cwd = match &a.cwd {
        Some(c) => std::fs::canonicalize(c).map_err(|e| format!("--cwd {c}: {e}"))?,
        None => std::env::current_dir().map_err(|e| e.to_string())?,
    };
    let id = hut_core::agents::mint_agent_id();
    let params = hut_core::agents::SpawnParams {
        agent_id: id.clone(),
        cwd: cwd.to_string_lossy().into_owned(),
        permission_mode: a.permission_mode.clone(),
        model: a.model.clone(),
        effort: a.effort.clone(),
        resume: a.resume.clone(),
        label: a.label.clone(),
        started_by: started_by.into(),
        ..Default::default()
    };
    let pid = hut_core::agents::spawn(host, &params).map_err(|e| e.to_string())?;
    hut_core::agents::deliver_prompt(&host.home, &id, &prompt)?;
    Ok((id, pid))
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

/// The pane this process is in, from its environment: the holder's
/// `HUT_PANE`, else the app's pane key (`CONCH_PANE_ID`, through 26.12.15
/// `TERMHUT_PANE_ID`, and `TERM_HUT_PANE_ID`, which some scripts spelled).
fn env_pane() -> Option<String> {
    std::env::var("HUT_PANE")
        .ok()
        .filter(|p| !p.is_empty())
        .or_else(|| hut_core::env::var(hut_core::env::PANE_ID).filter(|p| !p.is_empty()))
        .or_else(|| std::env::var("TERM_HUT_PANE_ID").ok().filter(|p| !p.is_empty()))
}

/// Whether `pane.list` row `row` is pane `pane`: its holder id, or the app's
/// pane key (`sh_…`) the holder id ends in (as `Ctl::holder_pane` maps it).
fn pane_is(row: &Value, pane: &str) -> bool {
    row["id"].as_str().is_some_and(|id| id == pane || (pane.starts_with("sh_") && id.ends_with(&format!("_{pane}"))))
}

/// Whether the pane shell `pid` is an ancestor of this process.
fn is_mine(pid: u32) -> bool {
    holders::ancestry(std::process::id()).contains(&pid)
}

/// `here: true` on the row whose shell is in `ancestry` (this process's), and
/// `mods`: this `conch` has `mod link` (a CLI from before it may take an
/// unknown verb for a file to open, so the mods look here first). `jobs`, on
/// every row since a background session is in none: `mod link` takes `--job`.
fn mark_here(list: &mut Value, ancestry: &[u32]) {
    for row in list.as_array_mut().into_iter().flatten() {
        row["jobs"] = json!(1);
        if row["pid"].as_u64().is_some_and(|pid| ancestry.contains(&(pid as u32))) {
            row["here"] = json!(true);
            row["mods"] = json!(1);
        }
    }
}

/// `conch panes`' table: a header, then a row per pane, columns padded.
fn panes_table(v: &Value) -> String {
    let rows: Vec<[String; 4]> = std::iter::once(["ID", "TITLE", "CWD", "COMMAND"].map(String::from))
        .chain(v.as_array().into_iter().flatten().map(|p| {
            ["id", "title", "cwd", "command"].map(|k| p[k].as_str().unwrap_or("").to_string())
        }))
        .collect();
    let width = |i: usize| rows.iter().map(|r| r[i].chars().count()).max().unwrap_or(0);
    let w = [width(0), width(1), width(2)];
    rows.iter()
        .map(|r| format!("{:w0$}  {:w1$}  {:w2$}  {}", r[0], r[1], r[2], r[3], w0 = w[0], w1 = w[1], w2 = w[2]).trim_end().to_string())
        .collect::<Vec<_>>()
        .join("\n")
}

/// `th <verb> …` with `args` (argv, the program name first): ask the live
/// daemon through ctl.sock, or, with none, do it here.
pub fn main_from(args: impl IntoIterator<Item = OsString>) -> ExitCode {
    ExitCode::from(th_status(args) as u8)
}

/// Whether `name` is one of `th`'s verbs (split, send, read, wait, status,
/// panes, review, api): what the app's `conch` hands to [`th_status`] rather than
/// its own CLI, read off the parser so a new verb can't be left out.
pub fn is_verb(name: &str) -> bool {
    use clap::CommandFactory;
    // `agent` is the app CLI's own there; the other hidden verb is not.
    !name.starts_with('-') && ThCli::command().get_subcommands().any(|c| c.get_name() == name && name != "agent")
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
        p.filter(|p| !p.is_empty()).or_else(env_pane).ok_or_else(|| {
            CtlError::new(
                EXIT_USAGE,
                "not in a Conch pane: none of HUT_PANE, CONCH_PANE_ID (or TERMHUT_PANE_ID) is set; run this in a Conch pane or pass --pane",
            )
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
            Verb::Status { state, kind, title, msg, pane, here } => {
                let pane = caller(pane)?;
                if here {
                    let list = call(PANES, json!({}))?;
                    let row = list.as_array().into_iter().flatten().find(|r| pane_is(r, &pane));
                    let mine = row.and_then(|r| r["pid"].as_u64()).is_some_and(|pid| is_mine(pid as u32));
                    if !mine {
                        return Err(CtlError::new(
                            EXIT_USAGE,
                            format!("this process does not run in pane {pane} (an inherited pane id?): status not set"),
                        ));
                    }
                }
                let pane = Some(pane);
                let state = match state {
                    StatusState::Idle => "idle",
                    StatusState::Working => "working",
                    StatusState::Done => "done",
                    StatusState::Blocked => "blocked",
                    StatusState::Error => "error",
                    StatusState::Clear => "clear",
                };
                let mut args = json!({ "pane": caller(pane)?, "state": state });
                if let Some(k) = kind {
                    args["kind"] = json!(match k {
                        StatusKind::Permission => "permission",
                        StatusKind::Question => "question",
                        StatusKind::Auth => "auth",
                    });
                }
                if let Some(t) = title {
                    args["title"] = json!(t);
                }
                if let Some(m) = msg {
                    args["msg"] = json!(m);
                }
                call(STATUS, args)?;
                Ok(None)
            }
            Verb::Panes { json } => {
                let mut v = call(PANES, json!({}))?;
                mark_here(&mut v, &holders::ancestry(std::process::id()));
                Ok(Some(if json { v.to_string() } else { panes_table(&v) }))
            }
            Verb::Review { verb } => {
                let cwd = std::env::current_dir().map_err(|e| failed(e.to_string()))?;
                crate::review_cli::run(&cwd, verb).map_err(|e| failed(e.to_string()))
            }
            Verb::Mod { verb: ModVerb::Link { name, job } } => {
                crate::mods::link(&holders, &name, job.as_deref(), std::io::stdin(), std::io::stdout())
                    .map_err(|e| CtlError::new(EXIT_USAGE, format!("mod link: {e}")))?;
                Ok(None)
            }
            Verb::Agent { verb: AgentVerb::Run(a) } => {
                let host = hut_core::agents::Host::current().map_err(|e| failed(e.to_string()))?;
                let any_tty = unsafe { libc::isatty(0) == 1 || libc::isatty(1) == 1 || libc::isatty(2) == 1 };
                let term_set = std::env::var("TERM").is_ok_and(|t| !t.is_empty());
                let by = hut_core::agents::detect_started_by(any_tty, term_set, std::env::var_os("CRON").is_some());
                // The app CLI's own error line, `hut: …`, exit 1.
                let (id, pid) = agent_run(&host, &a, by).map_err(|e| CtlError::new(1, e))?;
                let app = hut_core::app_dir::under(&host.home);
                let app = app.file_name().map_or_else(|| hut_core::app_dir::NAME.to_string(), |n| n.to_string_lossy().into_owned());
                Ok(Some(hut_core::agents::spawn_report(&id, pid, &app).join("\n")))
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
    fn here_marks_the_pane_whose_shell_is_an_ancestor() {
        let mut list = json!([{ "id": "hut_a_sh_one", "pid": 10 }, { "id": "hut_a_sh_two", "pid": 20 }, { "id": "x" }]);
        mark_here(&mut list, &[99, 20, 7]);
        assert_eq!(list[1]["here"], true);
        assert!(list.as_array().unwrap().iter().all(|r| r["jobs"] == 1), "which pane or none, it takes --job");
        assert!(list[0].get("here").is_none() && list[2].get("here").is_none());
        assert!(pane_is(&list[0], "hut_a_sh_one") && pane_is(&list[0], "sh_one") && !pane_is(&list[0], "sh_two"));
        assert!(!pane_is(&list[0], "one"), "a bare tail is no pane key");
        let me = holders::ancestry(std::process::id());
        assert_eq!(me[0], std::process::id());
        assert!(me.len() >= 2, "a test runs under cargo: {me:?}");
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
