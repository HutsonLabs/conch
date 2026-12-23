// What the Claude Code mods in a pane (claude-mods/) report to Conch's own
// chrome, on this host (`hut_proto::mods` has the messages and the rule for
// when a mod leaves the terminal).
//
// - [`link`] is `conch mod link <mod>`, a child each mod holds for as long
//   as its Claude session runs. It finds the pane it really runs in (the one
//   whose shell is its ancestor, as `conch panes`' `here`), and listens on a
//   socket of its own in [`HoldersDir::mods_dir`]. On stdin it takes the
//   mod's reports, a JSON object `{"report": {…}}` a line; on stdout it says
//   `{"shown": true|false}` when a card starts or stops standing in for the
//   mod, and `{"act": {"action", "target"}}` for a card's button. The socket
//   goes with the process: a session that ends, however it ends, takes its
//   reports with it, and nothing is left on disk to be stale.
//   `--job <id>` is a background session's (`claude agents`), which runs in
//   no pane: its links go by the job (`hut_proto::mods::job_pane`), and one
//   of them is told `{"beacon": true}`, whose mod then writes the job's id in
//   the session's status line, so the pane that has it open can say which it
//   is.
// - [`Watcher`] is a viewer: the daemon's, for its clients (`mods.*`), and
//   the app's, for its own machine's panes. While a pane is watched it is
//   connected to that pane's links, and tells the pane's whole set whenever
//   it changes. A connection that ends (the app quit, the daemon died) takes
//   its say with it, so the mods draw in the terminal again.
//
// The socket's wire is JSON lines, a line at most `MAX_LINE`: from the link
// `{"hello": {…}}` first and then `{"report": {…}}`; from the viewer
// `{"shows": true|false|null}` and `{"act": {…}}`. Lines with other keys are
// a later version's and are skipped. As with `ctl.sock` the dir is 0700, the
// socket 0600, and both ends check the other's uid.
//
// Two Claude sessions in one pane (one suspended, one started from a shell
// in the other): the newest's mods are the pane's, and the older's are told
// no card stands in for them.

use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use hut_proto::mods::{self, act_ok, clean_report, is_name, Act, Changed, Watch, MAX_MODS, MAX_REPORT};
use hut_proto::{Kind, Remedy, RemoteError, Stage};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::ctl::client_uid;
use crate::holders::{self, HoldersDir};

/// The longest line either way: a report and its wrapping. A longer one ends
/// the connection.
const MAX_LINE: u64 = (4 * MAX_REPORT) as u64;

/// How often a watched pane's links are looked for, and expired watches let
/// go.
const LOOK: Duration = Duration::from_millis(500);

/// The least time between two reports a link passes on: a mod that floods
/// waits on its own pipe.
const REPORT_GAP: Duration = Duration::from_millis(50);

/// How often a job's links look which of them has the beacon, and how long
/// the first look waits for the session's other mods.
const BEACON_LOOK: Duration = Duration::from_secs(2);
const BEACON_FIRST: Duration = Duration::from_millis(500);

/// How long an end may take to accept a line before it is hung up on.
const SEND_TIMEOUT: Duration = Duration::from_secs(2);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// The next line, without its end; None at the end of the stream or at a
/// line over [`MAX_LINE`].
fn next_line(r: &mut impl BufRead) -> Option<Vec<u8>> {
    let mut line = Vec::new();
    let n = r.by_ref().take(MAX_LINE).read_until(b'\n', &mut line).ok()?;
    if n == 0 || line.last() != Some(&b'\n') {
        return None;
    }
    line.pop();
    Some(line)
}

fn send_line(mut s: &UnixStream, v: &Value) -> bool {
    s.write_all(format!("{v}\n").as_bytes()).is_ok()
}

fn same_uid(s: &UnixStream) -> bool {
    client_uid(s).is_ok_and(|uid| uid == unsafe { libc::geteuid() })
}

/// FNV-1a: what a pane's sockets start with, short whatever its id is. The
/// link's hello names the pane in full.
fn pane_tag(pane: &str) -> String {
    let h = pane.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100_0000_01b3));
    format!("{h:016x}")
}

/// `<pane tag>-<pid>.sock`'s pid.
fn sock_pid(name: &str) -> Option<u32> {
    name.strip_suffix(".sock")?.rsplit_once('-')?.1.parse().ok()
}

// --- The link -------------------------------------------------------------------------

/// What a link says of itself first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Hello {
    #[serde(rename = "mod")]
    module: String,
    pane: String,
    /// The process that holds the link: the mods of one Claude session share
    /// it.
    session: u32,
    /// When the link started (Unix ms).
    started: u64,
}

struct Seen {
    stream: UnixStream,
    shows: Option<bool>,
}

#[derive(Default)]
struct LinkState {
    report: Option<Value>,
    viewers: HashMap<u64, Seen>,
    next: u64,
    said: Option<bool>,
}

/// One link's shared state and its way back to the mod.
struct Link {
    hello: Hello,
    state: Mutex<LinkState>,
    out: Mutex<Box<dyn Write + Send>>,
}

impl Link {
    fn say(&self, v: &Value) {
        let mut out = lock(&self.out);
        let _ = writeln!(out, "{v}");
        let _ = out.flush();
    }

    /// Tell the mod whether a card stands in for it, when that changed.
    fn settle(&self, st: &mut LinkState) {
        let shown = mods::shown(st.viewers.values().map(|v| v.shows));
        if st.said != Some(shown) {
            st.said = Some(shown);
            self.say(&json!({ "shown": shown }));
        }
    }

    fn report(&self, report: Value) {
        let line = json!({ "report": report });
        let mut st = lock(&self.state);
        let before = st.viewers.len();
        st.viewers.retain(|_, v| {
            let sent = send_line(&v.stream, &line);
            if !sent {
                // Its reader ends with it, and it connects afresh.
                let _ = v.stream.shutdown(std::net::Shutdown::Both);
            }
            sent
        });
        st.report = Some(report);
        if st.viewers.len() != before {
            self.settle(&mut st);
        }
    }

    /// Serve one viewer until it goes.
    fn serve(&self, stream: UnixStream) {
        if !same_uid(&stream) {
            return;
        }
        let _ = stream.set_write_timeout(Some(SEND_TIMEOUT));
        let Ok(reader) = stream.try_clone() else { return };
        let id = {
            let mut st = lock(&self.state);
            if !send_line(&stream, &json!({ "hello": self.hello })) {
                return;
            }
            if let Some(r) = &st.report {
                if !send_line(&stream, &json!({ "report": r })) {
                    return;
                }
            }
            st.next += 1;
            let id = st.next;
            st.viewers.insert(id, Seen { stream, shows: None });
            id
        };
        let mut reader = BufReader::new(reader);
        while let Some(line) = next_line(&mut reader) {
            let Ok(v) = serde_json::from_slice::<Value>(&line) else { continue };
            if let Some(shows) = v.get("shows") {
                let mut st = lock(&self.state);
                if let Some(seen) = st.viewers.get_mut(&id) {
                    seen.shows = shows.as_bool();
                }
                self.settle(&mut st);
            }
            if let Some(act) = v.get("act").and_then(|a| serde_json::from_value::<Act>(a.clone()).ok()) {
                if act_ok(&act) && act.module == self.hello.module {
                    self.say(&json!({ "act": { "action": act.action, "target": act.target } }));
                }
            }
        }
        let mut st = lock(&self.state);
        st.viewers.remove(&id);
        self.settle(&mut st);
    }
}

/// The live pane this process runs in: the one whose shell is its ancestor.
fn own_pane(dir: &HoldersDir) -> Option<String> {
    let up = holders::ancestry(std::process::id());
    dir.list().ok()?.into_iter().find(|r| up.contains(&r.shell_pid)).map(|r| r.pane)
}

/// Remove the sockets of links whose process is gone.
fn reap_stale(dir: &Path) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let Some(pid) = sock_pid(&e.file_name().to_string_lossy()) else { continue };
        let dead = unsafe { libc::kill(pid as libc::pid_t, 0) } != 0
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
        if dead {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Whether link `pid` is the one of pane or job `tag`'s that has the beacon:
/// the lowest pid of those that run.
fn has_beacon(dir: &Path, tag: &str, pid: u32) -> bool {
    let alive = |p: u32| {
        (unsafe { libc::kill(p as libc::pid_t, 0) }) == 0
            || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    };
    !std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.strip_prefix(tag)?.starts_with('-').then(|| sock_pid(&name))?
        })
        .any(|p| p < pid && alive(p))
}

/// `conch mod link <name> [--job <id>]`: serve mod `name`'s reports, read
/// from `input`, until `input` ends. Err says why it couldn't start.
pub fn link(holders: &HoldersDir, name: &str, job: Option<&str>, input: impl Read, output: impl Write + Send + 'static) -> Result<(), String> {
    if !is_name(name) {
        return Err(format!("{name:?} is no mod's name"));
    }
    let pane = match job {
        Some(id) => mods::job_pane(id).ok_or_else(|| format!("{id:?} is no background session's id"))?,
        None => own_pane(holders).ok_or("this process runs in no Conch pane")?,
    };
    let tag = pane_tag(&pane);
    let dir = holders.prepare_mods().map_err(|e| format!("the mods dir: {e}"))?;
    reap_stale(&dir);
    let pid = std::process::id();
    let path = dir.join(format!("{tag}-{pid}.sock"));
    let staging = dir.join(format!(".{pid}"));
    let _ = std::fs::remove_file(&staging);
    let listener = UnixListener::bind(&staging).map_err(|e| format!("{}: {e}", staging.display()))?;
    std::fs::set_permissions(&staging, std::fs::Permissions::from_mode(0o600))
        .and_then(|()| std::fs::rename(&staging, &path))
        .map_err(|e| format!("{}: {e}", path.display()))?;

    let link = Arc::new(Link {
        hello: Hello {
            module: name.into(),
            pane,
            session: holders::parent_of(pid).unwrap_or(0),
            started: now_ms(),
        },
        state: Mutex::default(),
        out: Mutex::new(Box::new(output)),
    });
    // Up, and nobody looking yet.
    link.settle(&mut lock(&link.state));
    {
        let link = link.clone();
        std::thread::spawn(move || {
            for conn in listener.incoming().flatten() {
                let link = link.clone();
                std::thread::spawn(move || link.serve(conn));
            }
        });
    }
    if job.is_some() {
        let link = Arc::downgrade(&link);
        std::thread::spawn(move || {
            let mut said = false;
            std::thread::sleep(BEACON_FIRST);
            while let Some(link) = link.upgrade() {
                let has = has_beacon(&dir, &tag, pid);
                if has != said {
                    said = has;
                    link.say(&json!({ "beacon": has }));
                }
                drop(link);
                std::thread::sleep(BEACON_LOOK);
            }
        });
    }
    let mut input = BufReader::new(input);
    while let Some(line) = next_line(&mut input) {
        let report = serde_json::from_slice::<Value>(&line)
            .ok()
            .and_then(|v| v.get("report").and_then(|r| clean_report(name, r)));
        if let Some(report) = report {
            link.report(report);
            std::thread::sleep(REPORT_GAP);
        }
    }
    let _ = std::fs::remove_file(&path);
    Ok(())
}

// --- The viewer -----------------------------------------------------------------------

/// One client's watch of a pane.
struct Client {
    until: Option<Instant>,
    shows: Option<Vec<String>>,
}

/// A connection to one link.
struct Conn {
    stream: UnixStream,
    hello: Option<Hello>,
    report: Option<Value>,
    /// The last `shows` sent.
    told: Option<Option<bool>>,
}

#[derive(Default)]
struct Pane {
    clients: HashMap<String, Client>,
    conns: HashMap<PathBuf, Conn>,
    /// The set last told.
    told: Vec<Value>,
}

impl Pane {
    /// The links that speak for the pane, by mod: the newest session's, and
    /// in it each mod's newest.
    fn front(&self) -> BTreeMap<&str, (&PathBuf, &Conn)> {
        let hellos = || self.conns.iter().filter_map(|(p, conn)| Some((p, conn, conn.hello.as_ref()?)));
        // A session is as old as its oldest link: one mod of an older
        // session linking again doesn't bring that session to the front.
        let mut began: BTreeMap<u32, u64> = BTreeMap::new();
        for (_, _, h) in hellos() {
            let at = began.entry(h.session).or_insert(h.started);
            *at = (*at).min(h.started);
        }
        let Some(session) = began.iter().max_by_key(|(id, at)| (**at, **id)).map(|(id, _)| *id) else {
            return BTreeMap::new();
        };
        let mut out: BTreeMap<&str, (&PathBuf, &Conn)> = BTreeMap::new();
        for (path, conn, h) in hellos().filter(|(_, _, h)| h.session == session) {
            let newer = out
                .get(h.module.as_str())
                .is_none_or(|(_, was)| was.hello.as_ref().is_none_or(|w| w.started <= h.started));
            if newer {
                out.insert(&h.module, (path, conn));
            }
        }
        out
    }

    fn set(&self) -> Vec<Value> {
        self.front().values().filter_map(|(_, p)| p.report.clone()).take(MAX_MODS).collect()
    }

    /// Tell each link what its viewers here say of it, where that changed.
    fn settle(&mut self) {
        let says: Vec<(PathBuf, Option<bool>)> = {
            let front = self.front();
            let one = |path: &PathBuf, h: &Hello| {
                if front.get(h.module.as_str()).is_none_or(|(p, _)| *p != path) {
                    return Some(false);
                }
                mods::verdict(self.clients.values().map(|c| c.shows.as_deref()), &h.module)
            };
            self.conns.iter().filter_map(|(p, conn)| Some((p.clone(), one(p, conn.hello.as_ref()?)))).collect()
        };
        for (path, shows) in says {
            let Some(conn) = self.conns.get_mut(&path) else { continue };
            if conn.told != Some(shows) {
                conn.told = Some(shows);
                if !send_line(&conn.stream, &json!({ "shows": shows })) {
                    let _ = conn.stream.shutdown(std::net::Shutdown::Both);
                }
            }
        }
    }
}

type Tell = dyn Fn(Changed) + Send + Sync;

/// The panes watched here, and who is told of them.
pub struct Watcher {
    holders: HoldersDir,
    tell: Box<Tell>,
    panes: Mutex<HashMap<String, Pane>>,
    /// Held while a pane's set is taken and told, so sets arrive in order.
    telling: Mutex<()>,
    /// The looking thread runs.
    looking: Mutex<bool>,
}

impl Watcher {
    pub fn new(holders: HoldersDir, tell: impl Fn(Changed) + Send + Sync + 'static) -> Arc<Watcher> {
        Arc::new(Watcher {
            holders,
            tell: Box::new(tell),
            panes: Mutex::default(),
            telling: Mutex::default(),
            looking: Mutex::new(false),
        })
    }

    /// Run `mods.*` request `cmd` with its args: the daemon's.
    pub fn run(self: &Arc<Self>, cmd: &str, args: &Value) -> Result<Value, RemoteError> {
        fn parse<T: serde::de::DeserializeOwned>(cmd: &str, args: &Value) -> Result<T, RemoteError> {
            serde_json::from_value(args.clone()).map_err(|e| {
                RemoteError::new(Stage::Command, Kind::Bug, Remedy::CopyDiagnostics)
                    .with_detail(format!("{cmd}: bad args: {e}"))
            })
        }
        match cmd {
            mods::WATCH => {
                self.watch(parse(cmd, args)?, Some(mods::LEASE));
                Ok(json!({}))
            }
            mods::ACT => self.act(&parse(cmd, args)?).map(|()| json!({})).map_err(|e| {
                RemoteError::new(Stage::Command, Kind::Fixable, Remedy::Retry).with_detail(e)
            }),
            _ => Err(RemoteError::new(Stage::Command, Kind::Bug, Remedy::CopyDiagnostics)
                .with_detail(format!("unknown command: {cmd}"))),
        }
    }

    /// A client watches a pane, for `lease` (None: until it says `gone`).
    pub fn watch(self: &Arc<Self>, w: Watch, lease: Option<Duration>) {
        // One new to the pane (or let go of since) is told the set too.
        let is_new;
        {
            let mut panes = lock(&self.panes);
            if w.gone {
                if let Some(p) = panes.get_mut(&w.pane) {
                    p.clients.remove(&w.client);
                    p.settle();
                    if p.clients.is_empty() {
                        drop_pane(&mut panes, &w.pane);
                    }
                }
                return;
            }
            let p = panes.entry(w.pane.clone()).or_default();
            let was = p.clients.insert(w.client, Client { until: lease.map(|l| Instant::now() + l), shows: w.shows });
            is_new = was.is_none();
            p.settle();
        }
        self.look(&w.pane);
        if w.fresh || is_new {
            self.publish(&w.pane, true);
        }
        let mut looking = lock(&self.looking);
        if !*looking {
            *looking = true;
            let me = Arc::downgrade(self);
            std::thread::spawn(move || keep_looking(&me));
        }
    }

    /// A card's button, to the mod in front in its pane.
    pub fn act(&self, act: &Act) -> Result<(), String> {
        if !act_ok(act) {
            return Err("not an action a mod takes".into());
        }
        let panes = lock(&self.panes);
        let sent = panes
            .get(&act.pane)
            .and_then(|p| p.front().get(act.module.as_str()).map(|(_, conn)| send_line(&conn.stream, &json!({ "act": act }))));
        match sent {
            Some(true) => Ok(()),
            _ => Err(format!("{} isn't running in that pane any more", act.module)),
        }
    }

    /// Connect to `pane`'s links not connected to yet.
    fn look(self: &Arc<Self>, pane: &str) {
        let tag = format!("{}-", pane_tag(pane));
        let found: Vec<PathBuf> = std::fs::read_dir(self.holders.mods_dir())
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(&tag))
            .map(|e| e.path())
            .collect();
        for path in found {
            let mut panes = lock(&self.panes);
            let Some(p) = panes.get_mut(pane) else { return };
            // Room for a second session's beside the first's.
            if p.conns.contains_key(&path) || p.conns.len() >= 2 * MAX_MODS {
                continue;
            }
            let Ok(stream) = UnixStream::connect(&path) else { continue };
            let _ = stream.set_write_timeout(Some(SEND_TIMEOUT));
            let Ok(reader) = stream.try_clone() else { continue };
            if !same_uid(&stream) {
                continue;
            }
            p.conns.insert(path.clone(), Conn { stream, hello: None, report: None, told: None });
            let (me, pane) = (Arc::downgrade(self), pane.to_string());
            std::thread::spawn(move || read_conn(&me, &pane, &path, reader));
        }
    }

    /// Change connection `path` of `pane`, then tell what follows from it.
    fn on_conn(&self, pane: &str, path: &Path, change: impl FnOnce(&mut Pane)) -> bool {
        {
            let mut panes = lock(&self.panes);
            let Some(p) = panes.get_mut(pane).filter(|p| p.conns.contains_key(path)) else { return false };
            change(p);
            p.settle();
        }
        self.publish(pane, false);
        true
    }

    /// Tell `pane`'s set if it changed, or `always`.
    fn publish(&self, pane: &str, always: bool) {
        let _turn = lock(&self.telling);
        let mods = {
            let mut panes = lock(&self.panes);
            let Some(p) = panes.get_mut(pane) else { return };
            let set = p.set();
            if set == p.told && !always {
                return;
            }
            p.told.clone_from(&set);
            set
        };
        (self.tell)(Changed { pane: pane.into(), now: now_ms(), mods });
    }
}

/// Let go of `pane`: its connections end, and their readers with them.
fn drop_pane(panes: &mut HashMap<String, Pane>, pane: &str) {
    if let Some(p) = panes.remove(pane) {
        for conn in p.conns.values() {
            let _ = conn.stream.shutdown(std::net::Shutdown::Both);
        }
    }
}

/// While any pane is watched: let expired watches go, and look for new links.
fn keep_looking(watcher: &Weak<Watcher>) {
    loop {
        std::thread::sleep(LOOK);
        let Some(w) = watcher.upgrade() else { return };
        let live: Vec<String> = {
            // Both locks, `looking` first as in `watch`'s last step: a watch
            // that comes now either is seen here or starts the next thread.
            let mut looking = lock(&w.looking);
            let mut panes = lock(&w.panes);
            let now = Instant::now();
            let names: Vec<String> = panes.keys().cloned().collect();
            for name in names {
                let Some(p) = panes.get_mut(&name) else { continue };
                let before = p.clients.len();
                p.clients.retain(|_, c| c.until.is_none_or(|t| t > now));
                if p.clients.is_empty() {
                    drop_pane(&mut panes, &name);
                } else if p.clients.len() != before {
                    p.settle();
                }
            }
            if panes.is_empty() {
                *looking = false;
                return;
            }
            panes.keys().cloned().collect()
        };
        for pane in live {
            w.look(&pane);
        }
    }
}

/// Read one link until it ends.
fn read_conn(watcher: &Weak<Watcher>, pane: &str, path: &Path, stream: UnixStream) {
    let mut reader = BufReader::new(stream);
    while let Some(line) = next_line(&mut reader) {
        let Some(w) = watcher.upgrade() else { return };
        let Ok(v) = serde_json::from_slice::<Value>(&line) else { continue };
        if let Some(h) = v.get("hello").and_then(|h| serde_json::from_value::<Hello>(h.clone()).ok()) {
            // Another pane's (a tag shared by chance) or no mod's: not here.
            if h.pane != pane || !is_name(&h.module) {
                break;
            }
            w.on_conn(pane, path, |p| p.conns.get_mut(path).into_iter().for_each(|x| x.hello = Some(h.clone())));
        }
        if let Some(r) = v.get("report") {
            w.on_conn(pane, path, |p| {
                if let Some(conn) = p.conns.get_mut(path) {
                    // Checked again: the socket's other end is the pane's.
                    if let Some(clean) = conn.hello.as_ref().and_then(|h| clean_report(&h.module, r)) {
                        conn.report = Some(clean);
                    }
                }
            });
        }
    }
    if let Some(w) = watcher.upgrade() {
        w.on_conn(pane, path, |p| {
            if let Some(conn) = p.conns.remove(path) {
                let _ = conn.stream.shutdown(std::net::Shutdown::Both);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_links_socket_name_fits_and_says_its_pid() {
        let name = format!("{}-{}.sock", pane_tag(&"p".repeat(300)), u32::MAX);
        assert!(name.len() <= 40, "{name}");
        assert_eq!(sock_pid(&name), Some(u32::MAX));
        assert_eq!(sock_pid(".123"), None);
        assert_ne!(pane_tag("hut_sh_a"), pane_tag("hut_sh_b"));
    }

    #[test]
    fn a_line_too_long_or_cut_off_ends_the_stream() {
        let mut ok = BufReader::new(&b"{}\nrest"[..]);
        assert_eq!(next_line(&mut ok).as_deref(), Some(&b"{}"[..]));
        assert_eq!(next_line(&mut ok), None);
        let long = vec![b'x'; MAX_LINE as usize + 10];
        assert_eq!(next_line(&mut BufReader::new(&long[..])), None);
    }

    fn conn(module: &str, session: u32, started: u64) -> Conn {
        let (stream, _other) = UnixStream::pair().unwrap();
        let hello = Hello { module: module.into(), pane: "p".into(), session, started };
        Conn { stream, hello: Some(hello), report: Some(json!({ "id": module, "from": session })), told: None }
    }

    #[test]
    fn the_newest_sessions_mods_are_the_panes() {
        let mut p = Pane::default();
        p.conns.insert("/1".into(), conn("conch-a", 10, 1));
        p.conns.insert("/2".into(), conn("conch-b", 10, 2));
        assert_eq!(p.set().len(), 2);
        // A second session with only conch-a: conch-b is the older one's.
        p.conns.insert("/3".into(), conn("conch-a", 20, 3));
        assert_eq!(p.set(), [json!({ "id": "conch-a", "from": 20 })]);
        p.conns.remove(Path::new("/3"));
        assert_eq!(p.set().len(), 2);
        // One of the older session's mods linking again stays behind.
        p.conns.insert("/3".into(), conn("conch-a", 20, 3));
        p.conns.insert("/5".into(), conn("conch-b", 10, 5));
        assert_eq!(p.set(), [json!({ "id": "conch-a", "from": 20 })]);
        p.conns.remove(Path::new("/3"));
        p.conns.remove(Path::new("/5"));
        // A mod reloaded within its session: its newer link.
        p.conns.insert("/4".into(), conn("conch-a", 10, 4));
        assert_eq!(p.front()["conch-a"].0, Path::new("/4"));
        assert_eq!(p.set().len(), 2);
    }
}
