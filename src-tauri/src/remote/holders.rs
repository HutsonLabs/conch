// A host's panes held by shell holders: the pane seam's (panes.rs) backend
// on an SSH host (#43), on the desktop and on a phone. holders.rs is the
// same backend on this machine.
//
// Making, listing and stopping panes runs over the workspace's pooled SSH
// connection, never the conch-server session, so a pane opens and keeps
// working with the daemon down or not yet started (Route::SshTerminal). Showing one is remote::term's (#48): over the
// session when it advertises `term`, else over the attach below:
//
// - The binary is the installed, SHA-checked `conch-server` (install.rs), at
//   the path its install resolved. A host that hasn't got it is installed
//   first, as the daemon's first connect does; the path is kept per host
//   for the run (and forgotten when it stops executing). A host it can't be
//   installed on gets plain shells (`holders_probe_remote`).
// - Spawn: `conch-server hold --pane <id> …` started over an exec channel
//   (backgrounded with its stdio closed, so the channel ends; the holder is
//   in a session of its own), which waits until the holder is listed. A
//   holder that lost the race to another (EXIT_PANE_HELD) is as good. With
//   the `shellIntegration` setting on (shells::integration_on) it is told
//   `--shell-integration`, so the host's login shell gets the OSC 133 / 7
//   marks a local one does (conch_server::hold::integrate).
// - Attach: the pane's PTY channel execs `conch-server attach <id> --escape
//   none --seq-marks`. Every spawn is a fresh attach: the tab's xterm is
//   reset on every spawn (terminals.js), so the screen comes back from the
//   holder's snapshot, then live. The seq marks are taken out before the
//   bytes reach the tab (panes::SeqMarks), which keeps the seq they say.
// - The pane id (`hut_…`) is the holder's id, so the page's reconcile and
//   conch://pane links see one pane.
// - Which project a pane is in is kept beside it on the host, one file per
//   pane (`~/.conch/panes/<id>.project`), as holders.rs keeps local ones.
// - A pane made before the upgrade to holders is legacy (legacy_tmux.rs): a
//   listing carries the host's holders and its legacy panes, and a pane with
//   a legacy window but no holder is attached, listed and stopped there.
// - Stopping a pane: SIGHUP to its shell's process group (what the holder's
//   own `Signal` does), and SIGKILL after a grace if the same holder is
//   still there.
//
// - Reading a pane's screen (the Shell sessions list's agent cards): its holder's
//   snapshot as text (hut_core::screen), from the session's `term.snapshot`
//   when the term cap carries the host, else `conch-server holders --screen`
//   over SSH; a legacy pane's from its window.
//
// This Mac has no SSH: every one of these goes to `this_mac`, over its
// session.
//
// Watching another term.hut's pane (crate::Watch) reaches only a legacy
// pane (legacy_tmux.rs): attach has no read-only or ignore-size mode yet.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use hut_proto::RemoteError;
use hut_proto::holders::{HolderRecord, EXIT_PANE_HELD};
use serde::Serialize;

use super::install::{self, InstallOptions};
use super::this_mac;
use crate::panes::{HeldPane, RemoteAttach, RemotePane};
use crate::shells::{check_project, check_session, REMOTE_PANE_DEADLINE};
use crate::ssh::{quote_arg as q, SshConn, SshManager};

/// Where a host keeps which project each holder pane is in, under its app
/// dir (`$HUT_APP_DIR`, hut_core::app_dir::SHELL_RESOLVE).
const PANES_DIR: &str = "panes";

/// The listing script's section markers (see `list_script`).
const PROJECTS_MARK: &str = "#hut-projects";
const LEGACY_MARK: &str = "#hut-legacy";

/// How long a new holder has to show up in `conch-server holders`: 100 polls
/// of 50 ms.
const SPAWN_POLLS: u32 = 100;

/// Between the SIGHUP that stops a pane and the SIGKILL for a shell that
/// ignored it (holders.rs KILL_GRACE).
const KILL_GRACE_SECS: u32 = 3;

/// sh's "can't execute" and "not found": the binary is gone from the host.
const EXEC_FAILED: [i32; 2] = [126, 127];

// --- The binary ----------------------------------------------------------------

/// The verified binary per host (`SshConn::key`), for this run.
fn bins() -> &'static Mutex<HashMap<String, String>> {
    static BINS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    BINS.get_or_init(Mutex::default)
}

fn forget_bin(conn: &SshConn, bin: &str) {
    let mut bins = bins().lock().unwrap_or_else(|p| p.into_inner());
    if bins.get(&conn.key()).is_some_and(|b| b == bin) {
        bins.remove(&conn.key());
    }
}

/// The host's installed conch-server: the one this run verified, or a fresh
/// install with the window's `remote.*` settings, one at a time per host
/// alongside the workspace session's own (transport::serialized_install).
pub(crate) fn server_bin(ssh: &SshManager, conn: &SshConn) -> Result<String, RemoteError> {
    if let Some(bin) = bins().lock().unwrap_or_else(|p| p.into_inner()).get(&conn.key()) {
        return Ok(bin.clone());
    }
    let installed = match ssh.app_handle() {
        Some(app) => {
            use tauri::Manager;
            let opts = app
                .try_state::<super::session::Sessions>()
                .map(|s| s.install_settings().options(conn))
                .unwrap_or_default();
            let conn = conn.clone();
            crate::ssh::block_on(super::transport::serialized_install(&conn.key(), move || {
                let ssh = app.state::<SshManager>();
                install::install(&ssh, &conn, &opts, &mut |_| {})
            }))
            .map_err(|e| {
                RemoteError::new(hut_proto::Stage::Install, hut_proto::Kind::Bug, hut_proto::Remedy::CopyDiagnostics)
                    .with_detail(format!("the install task failed: {e}"))
            })??
        }
        None => install::install(ssh, conn, &InstallOptions::default(), &mut |_| {})?,
    };
    bins().lock().unwrap_or_else(|p| p.into_inner()).insert(conn.key(), installed.binary.clone());
    Ok(installed.binary)
}

fn install_failed(e: &RemoteError) -> String {
    if e.detail.is_empty() {
        format!("conch-server could not be installed ({:?})", e.stage)
    } else {
        format!("conch-server could not be installed ({:?}): {}", e.stage, e.detail)
    }
}

/// Run `script` on the host under POSIX sh (install::sh): an `ssh exec`
/// goes through the login shell, and zsh's (macOS's default) aborts the
/// whole listing on `list_script`'s glob when no pane has a project yet.
/// A binary that no longer executes is forgotten, so the next call installs
/// it again.
fn exec(ssh: &SshManager, conn: &SshConn, bin: &str, script: &str) -> Result<(String, String, i32), String> {
    let (out, err, code) = ssh.exec_within(conn, &install::sh(script), REMOTE_PANE_DEADLINE)?;
    if EXEC_FAILED.contains(&code) {
        forget_bin(conn, bin);
    }
    Ok((out, err, code))
}

fn failed(what: &str, err: &str, code: i32) -> String {
    match err.lines().map(str::trim).find(|l| !l.is_empty()) {
        Some(line) => format!("{what} failed (exit {code}): {line}"),
        None => format!("{what} failed (exit {code})"),
    }
}

// --- Scripts ---------------------------------------------------------------------

/// `"pane":"<id>"` as `conch-server holders --json` writes it (serde_json,
/// compact): a fixed string `grep -F` finds a pane's record by. A pane id
/// is check_session's [A-Za-z0-9_-], so it needs no JSON escaping.
fn record_needle(pane: &str) -> String {
    format!("\"pane\":\"{pane}\"")
}

/// Lists the host's panes: `conch-server holders --json`, then each holder
/// pane's project (`PROJECTS_MARK`, `<id>\t<project>` lines), then the
/// legacy panes (`LEGACY_MARK`, the same lines; legacy_tmux.rs, nothing on
/// a host with none). Fails only with the holders listing.
fn list_script(bin: &str) -> String {
    format!(
        "{resolve}{bin} holders --json || exit $?; \
         echo '{PROJECTS_MARK}'; \
         for f in \"$HUT_APP_DIR\"/{PANES_DIR}/hut_*.project; do \
           [ -f \"$f\" ] || continue; n=${{f##*/}}; printf '%s\\t%s\\n' \"${{n%.project}}\" \"$(cat \"$f\")\"; \
         done; \
         echo '{LEGACY_MARK}'; \
         ( {legacy} ) 2>/dev/null; true",
        resolve = hut_core::app_dir::SHELL_RESOLVE,
        bin = q(bin),
        legacy = crate::legacy_tmux::remote_list_script(),
    )
}

/// Starts `pane`'s holder: its login shell in `cwd` (HOME when that's
/// missing or gone) at `cols`×`rows`, its project recorded beside it, with
/// `integration` the OSC 133 / OSC 7 shell integration a local shell gets
/// (`hold --shell-integration`: the holder installs the scripts under the
/// host's HOME and integrates a zsh, bash or fish). Exits
/// 0 once the holder is listed (or another holder already had the pane),
/// with hold's status if it exits first, and 124 if it is not up in time.
pub(super) fn spawn_script(
    bin: &str,
    pane: &str,
    project: &str,
    cwd: Option<&str>,
    cols: u16,
    rows: u16,
    integration: bool,
) -> String {
    let dir = cwd.filter(|c| !c.is_empty()).unwrap_or("");
    let integrate = if integration { " --shell-integration" } else { "" };
    format!(
        "{resolve}H={bin}; \
         mkdir -p \"$HUT_APP_DIR/{PANES_DIR}\" && printf '%s' {project} > \"$HUT_APP_DIR/{PANES_DIR}/\"{pane}.project; \
         D={dir}; if [ -z \"$D\" ] || ! cd \"$D\" 2>/dev/null; then D=\"$HOME\"; cd; fi; \
         nohup \"$H\" hold --pane {pane} --cwd \"$D\" --cols {cols} --rows {rows}{integrate} -- \"${{SHELL:-/bin/sh}}\" -l \
           </dev/null >/dev/null 2>&1 & \
         K=$!; i=0; \
         while [ $i -lt {SPAWN_POLLS} ]; do \
           if \"$H\" holders --json 2>/dev/null | grep -F -q {needle}; then exit 0; fi; \
           if ! kill -0 $K 2>/dev/null; then \
             wait $K; r=$?; \
             if [ $r = {held} ]; then exit 0; fi; \
             echo \"conch-server hold exited $r\" >&2; exit $r; \
           fi; \
           sleep 0.05 2>/dev/null || sleep 1; i=$((i+1)); \
         done; \
         echo 'the holder was not up in time' >&2; exit 124",
        resolve = hut_core::app_dir::SHELL_RESOLVE,
        bin = q(bin),
        pane = q(pane),
        project = q(project),
        dir = q(dir),
        cols = cols.max(1),
        rows = rows.max(1),
        needle = q(&record_needle(pane)),
        held = EXIT_PANE_HELD,
    )
}

/// What the pane's PTY channel execs: a fresh attach to its holder. Detach
/// key off, since every key is the pane's; seq marks on (module comment).
/// remote::term adds `--from-seq` to resume one mid-session.
pub(super) fn attach_cmd(bin: &str, pane: &str) -> String {
    format!("exec {} attach {} --escape none --seq-marks", q(bin), q(pane))
}

/// Prints `pane`'s screen and `history` lines above it as text; exits
/// with attach's not-found status (80) when it has no holder.
fn screen_script(bin: &str, pane: &str, history: u32) -> String {
    format!("exec {} holders --screen {} --history {history}", q(bin), q(pane))
}

/// Stops `holders`: SIGHUP to each shell's process group now (the shell
/// itself if it has none), and, after KILL_GRACE_SECS, SIGKILL to those whose
/// holder is still the same one. The sleeper's stdio is closed, so the
/// channel ends without waiting for it. Their projects go too.
fn kill_script(bin: &str, holders: &[&HolderRecord]) -> String {
    let mut s = format!("{}H={}; ", hut_core::app_dir::SHELL_RESOLVE, q(bin));
    for h in holders {
        let (pane, shell) = (q(&h.pane), h.shell_pid);
        s.push_str(&format!(
            "rm -f \"$HUT_APP_DIR/{PANES_DIR}/\"{pane}.project; \
             kill -HUP -{shell} 2>/dev/null || kill -HUP {shell} 2>/dev/null; "
        ));
    }
    let late: Vec<String> = holders
        .iter()
        .map(|h| {
            // The record as written: same pane, same holder pid.
            let same = q(&format!("{},\"pid\":{},", record_needle(&h.pane), h.pid));
            let shell = h.shell_pid;
            format!(
                "if \"$H\" holders --json 2>/dev/null | grep -F -q {same}; then \
                   kill -KILL -{shell} 2>/dev/null || kill -KILL {shell} 2>/dev/null; \
                 fi; "
            )
        })
        .collect();
    s.push_str(&format!(
        "( sleep {KILL_GRACE_SECS}; {} ) </dev/null >/dev/null 2>&1 & true",
        late.concat()
    ));
    s
}

// --- Reading a listing -----------------------------------------------------------

/// A host's panes, from `list_script`.
#[derive(Debug, Default)]
struct HostPanes {
    /// Live holders of our namespace (`hut_`).
    holders: Vec<HolderRecord>,
    projects: HashMap<String, String>,
    /// The legacy panes, raw (listing lines).
    legacy: String,
}

impl HostPanes {
    fn parse(out: &str) -> Result<HostPanes, String> {
        let (json, rest) = out.split_once(&format!("\n{PROJECTS_MARK}\n")).ok_or("conch-server holders said nothing")?;
        let (projects, legacy) = rest.split_once(&format!("{LEGACY_MARK}\n")).unwrap_or((rest, ""));
        let all: Vec<HolderRecord> =
            serde_json::from_str(json.trim()).map_err(|e| format!("reading `conch-server holders --json`: {e}"))?;
        Ok(HostPanes {
            holders: all.into_iter().filter(|r| check_session(&r.pane).is_ok()).collect(),
            projects: projects
                .lines()
                .filter_map(|l| l.split_once('\t'))
                .map(|(p, proj)| (p.to_string(), proj.to_string()))
                .collect(),
            legacy: legacy.to_string(),
        })
    }

    fn holder(&self, pane: &str) -> Option<&HolderRecord> {
        self.holders.iter().find(|r| r.pane == pane)
    }

    /// Whether a legacy pane is `pane` (a listing line's second field is
    /// the pane's identity).
    fn in_legacy(&self, pane: &str) -> bool {
        self.legacy.lines().any(|l| l.split('\t').nth(1) == Some(pane))
    }

    /// Every pane as listing lines, for the page's parser: holders as
    /// holders.rs lists local ones, then the legacy panes.
    fn raw(&self) -> String {
        let mut out: String = self
            .holders
            .iter()
            .map(|r| crate::panes::list_line(r, self.projects.get(&r.pane).map(String::as_str)) + "\n")
            .collect();
        out.push_str(&self.legacy);
        out
    }
}

/// What showing a pane takes.
#[derive(Debug, PartialEq, Eq)]
enum Plan {
    /// Its holder is up: attach.
    Attach,
    /// It is a legacy pane, from before holders: shown where it is.
    Legacy,
    /// Neither: start its holder, then attach.
    Spawn,
}

fn plan(host: &HostPanes, pane: &str) -> Plan {
    if host.holder(pane).is_some() {
        Plan::Attach
    } else if host.in_legacy(pane) {
        Plan::Legacy
    } else {
        Plan::Spawn
    }
}

fn list(ssh: &SshManager, conn: &SshConn, bin: &str) -> Result<HostPanes, String> {
    let (out, err, code) = exec(ssh, conn, bin, &list_script(bin))?;
    if code != 0 {
        return Err(failed("conch-server holders", &err, code));
    }
    HostPanes::parse(&out)
}

// --- The backend's remote half -------------------------------------------------------

/// [`PaneBackend::remote_attach`] for holders.
pub(crate) fn remote_attach(ssh: &SshManager, conn: &SshConn, pane: &RemotePane<'_>) -> Result<RemoteAttach, String> {
    if this_mac::is(conn) {
        return this_mac::attach(ssh, conn, pane);
    }
    if pane.watch != crate::Watch::Own {
        return crate::legacy_tmux::remote_attach(pane);
    }
    // The boundary where a page's string becomes part of a script.
    check_session(pane.session)?;
    check_project(pane.project)?;
    let bin = server_bin(ssh, conn).map_err(|e| install_failed(&e))?;
    match plan(&list(ssh, conn, &bin)?, pane.session) {
        Plan::Attach => {}
        Plan::Legacy => return crate::legacy_tmux::remote_attach(pane),
        Plan::Spawn => {
            let script =
                spawn_script(
                &bin,
                pane.session,
                pane.project,
                pane.cwd,
                pane.size.cols,
                pane.size.rows,
                crate::shells::integration_on(),
            );
            let (_, err, code) = exec(ssh, conn, &bin, &script)?;
            if code != 0 {
                return Err(failed(&format!("starting the holder of {}", pane.session), &err, code));
            }
        }
    }
    let holder = HeldPane { bin: bin.clone(), pane: pane.session.to_string() };
    Ok(RemoteAttach { cmd: attach_cmd(&bin, pane.session), holder: Some(holder) })
}

/// [`PaneBackend::list_remote`] for holders: the host's holders and legacy
/// panes.
pub(crate) fn list_remote(ssh: &SshManager, conn: &SshConn) -> Result<String, String> {
    if this_mac::is(conn) {
        return this_mac::list(ssh, conn);
    }
    let bin = server_bin(ssh, conn).map_err(|e| install_failed(&e))?;
    Ok(list(ssh, conn, &bin)?.raw())
}

/// [`PaneBackend::kill_remote`] for holders: each pane where it is held.
/// Names outside our namespace, and panes in neither, are skipped.
pub(crate) fn kill_remote(ssh: &SshManager, conn: &SshConn, sessions: &[String]) -> Result<(), String> {
    if this_mac::is(conn) {
        return this_mac::kill(ssh, conn, sessions);
    }
    let names: Vec<&String> = sessions.iter().filter(|n| check_session(n).is_ok()).collect();
    if names.is_empty() {
        return Ok(());
    }
    let bin = server_bin(ssh, conn).map_err(|e| install_failed(&e))?;
    let host = list(ssh, conn, &bin)?;
    let held: Vec<&HolderRecord> = names.iter().filter_map(|n| host.holder(n)).collect();
    if !held.is_empty() {
        // Said, not dropped: the shells would run on under a tab that closed.
        let (_, err, code) = exec(ssh, conn, &bin, &kill_script(&bin, &held))?;
        if code != 0 {
            return Err(failed("stopping the shell", &err, code));
        }
    }
    let legacy: Vec<String> = names.iter().filter(|n| host.in_legacy(n)).map(|n| n.to_string()).collect();
    if !legacy.is_empty() {
        crate::legacy_tmux::kill_remote(ssh, conn, &legacy);
    }
    Ok(())
}

/// A host's pane's screen as text, with up to `history` lines above it
/// (shells::pane_capture_remote): the holder's snapshot over the session's
/// term cap when it carries the host, else read by the host's conch-server
/// over SSH; a legacy pane's from its window. Read only.
pub(crate) fn capture_remote(ssh: &SshManager, conn: &SshConn, pane: &str, history: u32) -> Result<String, String> {
    check_session(pane)?;
    let history = history.min(hut_core::screen::MAX_HISTORY);
    // A pane the session can't snapshot (gone, or not a holder's) may still
    // be a legacy pane: SSH says.
    let over_session = super::term::snapshot(conn, pane, history);
    if let Some(Ok(s)) = over_session {
        return Ok(hut_core::screen::screen_text(s.cols, s.rows, &s.screen_vt, &s.tail, history));
    }
    if this_mac::is(conn) {
        return Err(over_session.and_then(Result::err).unwrap_or_else(|| "This Mac isn't connected".into()));
    }
    let bin = server_bin(ssh, conn).map_err(|e| install_failed(&e))?;
    let (out, err, code) = exec(ssh, conn, &bin, &screen_script(&bin, pane, history))?;
    if code == 0 {
        return Ok(out.strip_suffix('\n').unwrap_or(&out).to_string());
    }
    if code == hut_proto::attach::AttachExit::NotFound.code() {
        return crate::legacy_tmux::capture_remote(ssh, conn, pane, history)
            .ok_or_else(|| format!("{pane} has no holder on {}", conn.host));
    }
    Err(failed("conch-server holders --screen", &err, code))
}

/// What `holders_probe_remote` answers.
#[derive(Debug, Serialize)]
pub struct HoldersInfo {
    pub available: bool,
    /// The installed binary, when available.
    pub path: Option<String>,
    /// Why not, when not.
    pub reason: Option<String>,
}

/// Can `conn`'s host hold panes: is conch-server installed there, installing
/// it if not.
///
/// A host that answered "no" is an ordinary host whose panes are
/// plain shells: an install that failed for good (an unsupported host, no
/// writable exec dir) is `available: false`. One that could not be done for
/// now (the host unreachable, a download that may yet work) is an Err the
/// page asks again on.
#[tauri::command(async)]
pub fn holders_probe_remote(ssh_mgr: tauri::State<'_, SshManager>, conn: SshConn) -> Result<HoldersInfo, String> {
    if this_mac::is(&conn) {
        this_mac::probe(&ssh_mgr, &conn)?;
        return Ok(HoldersInfo { available: true, path: None, reason: None });
    }
    match server_bin(&ssh_mgr, &conn) {
        Ok(bin) => {
            tracing::info!(host = %conn.host, result = "available", path = %bin, "holders probe");
            Ok(HoldersInfo { available: true, path: Some(bin), reason: None })
        }
        Err(e) if e.retryable => {
            tracing::warn!(host = %conn.host, result = "unreachable", reason = %install_failed(&e), "holders probe");
            Err(install_failed(&e))
        }
        Err(e) => {
            let why = install_failed(&e);
            tracing::info!(host = %conn.host, result = "unavailable", reason = %why, "holders probe");
            Ok(HoldersInfo { available: false, path: None, reason: Some(why) })
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use hut_core::sync::LockExt;
    use super::*;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    fn record(pane: &str, pid: u32, shell_pid: u32) -> HolderRecord {
        HolderRecord {
            pane: pane.into(),
            pid,
            shell_pid,
            version: "1".into(),
            cwd: "/w".into(),
            cmd: vec![],
            started: 0,
            attached: 0,
            activity: 0,
            status: vec![],
            foreground: None,
            socket: PathBuf::new(),
        }
    }

    // --- Reading a listing ---

    #[test]
    fn a_listing_carries_holders_projects_and_legacy_panes() {
        let recs = [record("hut_a", 10, 11), record("other", 12, 13)];
        let out = format!(
            "{}\n{PROJECTS_MARK}\nhut_a\tproj\n{LEGACY_MARK}\n@3\thut_b\tproj\t0\tzsh\t/w\n",
            serde_json::to_string(&recs).unwrap()
        );
        let host = HostPanes::parse(&out).unwrap();
        // Only our namespace.
        assert_eq!(host.holders.iter().map(|r| r.pane.as_str()).collect::<Vec<_>>(), ["hut_a"]);
        assert_eq!(plan(&host, "hut_a"), Plan::Attach);
        assert_eq!(plan(&host, "hut_b"), Plan::Legacy, "a legacy pane stays where it is");
        assert_eq!(plan(&host, "hut_c"), Plan::Spawn);
        assert_eq!(host.raw(), "@h10\thut_a\tproj\t0\t\t/w\n@3\thut_b\tproj\t0\tzsh\t/w\n");
        // A host with no legacy panes lists holders alone.
        let bare = HostPanes::parse(&format!("[]\n{PROJECTS_MARK}\n{LEGACY_MARK}\n")).unwrap();
        assert_eq!((bare.raw().as_str(), plan(&bare, "hut_a")), ("", Plan::Spawn));
        assert!(HostPanes::parse("sh: conch-server: not found").is_err());
    }

    #[test]
    fn a_hosts_holder_says_its_foreground_program_so_the_panel_can_call_it_idle() {
        // As `conch-server holders --json` lists it: the program in the
        // terminal's foreground, which the page reads from the command
        // field as it does a tmux window's (shellSessions.js isIdle).
        let at_prompt = HolderRecord { foreground: Some("zsh".into()), ..record("hut_a", 10, 11) };
        let busy = HolderRecord { foreground: Some("vim".into()), ..record("hut_b", 12, 13) };
        let json = serde_json::to_string(&[at_prompt, busy]).unwrap();
        let host = HostPanes::parse(&format!("{json}\n{PROJECTS_MARK}\nhut_a\tp\n{LEGACY_MARK}\n")).unwrap();
        assert_eq!(host.raw(), "@h10\thut_a\tp\t0\tzsh\t/w\n@h12\thut_b\t\t0\tvim\t/w\n");
    }

    #[test]
    fn the_needle_is_the_record_as_conch_server_writes_it() {
        let json = serde_json::to_string(&record("hut_a", 10, 11)).unwrap();
        assert!(json.contains(&record_needle("hut_a")));
        assert!(json.contains(&format!("{},\"pid\":10,", record_needle("hut_a"))));
        assert!(!json.contains(&record_needle("hut_")), "a prefix is not the pane");
    }

    #[test]
    fn scripts_quote_what_they_are_given() {
        let s = spawn_script("/h/.hutsonlabs/term.hut/server/hut-server-stable-1", "hut_a", "proj", Some("/srv/it's"), 100, 30, false);
        assert!(s.contains("D='/srv/it'\\''s'"), "{s}");
        assert!(s.contains("--pane 'hut_a' --cwd \"$D\" --cols 100 --rows 30 -- \"${SHELL:-/bin/sh}\" -l"), "{s}");
        assert!(s.contains("grep -F -q '\"pane\":\"hut_a\"'"), "{s}");
        let on = spawn_script("/h/b", "hut_a", "proj", None, 100, 30, true);
        assert!(on.contains("--rows 30 --shell-integration -- \"${SHELL:-/bin/sh}\" -l"), "{on}");
        assert_eq!(
            attach_cmd("/h/b", "hut_a"),
            "exec '/h/b' attach 'hut_a' --escape none --seq-marks"
        );
    }

    // conch_server and its holders are desktop-only (Cargo.toml), so is this.
    #[cfg(desktop)]
    pub(in crate::remote) use stand_in_host::{host, run, sh, Reap};
    #[cfg(desktop)]
    mod stand_in_host {
        use super::*;

        // --- The scripts, run: `sh` on this machine stands in for the host ---
        //
        // A stand-in `conch-server` (a shell script) re-runs this test binary as
        // one (`server_entry`), so `hold`, `attach` and `holders` are the real
        // conch_server code. Its HOME is a temp dir, so its holders dir is too.

        /// Not a test of its own: the stand-in's body. Its args come in
        /// HUT_TEST_ARG_<n>, and its real stdout as fd 3 (libtest's own lines
        /// go to the null device the wrapper gave it as stdout).
        #[test]
        fn server_entry() {
            let Some(argc) = std::env::var("HUT_TEST_ARGC").ok() else { return };
            let args: Vec<String> = (0..argc.parse::<usize>().unwrap())
                .map(|i| std::env::var(format!("HUT_TEST_ARG_{i}")).unwrap())
                .collect();
            unsafe { libc::dup2(3, 1) };
            let code = match args.first().map(String::as_str) {
                Some("hold") => crate::holders::hold_main(args[1..].iter().map(Into::into).collect()),
                Some("holders") => {
                    let flag = |name: &str| args.iter().position(|a| a == name).map(|i| args[i + 1].clone());
                    match flag("--screen") {
                        Some(pane) => exit_code(conch_server::attach::print_screen(
                            None,
                            &pane,
                            flag("--history").map_or(0, |h| h.parse().unwrap()),
                        )),
                        None => exit_code(conch_server::attach::list(None, args.iter().any(|a| a == "--json"))),
                    }
                }
                Some("attach") => {
                    let flag = |name: &str| args.iter().position(|a| a == name).map(|i| args[i + 1].clone());
                    exit_code(conch_server::attach::run(conch_server::attach::AttachArgs {
                        pane: args[1].clone(),
                        from_seq: flag("--from-seq").map(|s| s.parse().unwrap()),
                        escape: None,
                        seq_marks: args.iter().any(|a| a == "--seq-marks"),
                        dir: None,
                    }))
                }
                other => panic!("the stand-in conch-server got {other:?}"),
            };
            std::process::exit(code);
        }

        fn exit_code(code: std::process::ExitCode) -> i32 {
            [0, 1, 80, 81, 82].into_iter().find(|&n| code == std::process::ExitCode::from(n as u8)).unwrap_or(1)
        }

        /// A temp HOME with the stand-in at `<home>/bin/conch-server`.
        pub(in crate::remote) fn host() -> (tempfile::TempDir, String) {
            // Short, under /tmp: the holders' socket paths must fit sun_path.
            let home = tempfile::Builder::new().prefix("hh").tempdir_in("/tmp").unwrap();
            let bin = home.path().join("bin/conch-server");
            std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
            let exe = std::env::current_exe().unwrap();
            std::fs::write(
                &bin,
                format!(
                    "#!/bin/sh\n\
                     i=0; for a; do eval \"HUT_TEST_ARG_$i=\\$a; export HUT_TEST_ARG_$i\"; i=$((i+1)); done\n\
                     export HUT_TEST_ARGC=$i\n\
                     exec 3>&1\n\
                     exec {} remote::holders::tests::stand_in_host::server_entry --exact --nocapture --test-threads=1 -q >/dev/null\n",
                    q(&exe.to_string_lossy())
                ),
            )
            .unwrap();
            std::fs::set_permissions(&bin, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
            let bin = bin.to_string_lossy().into_owned();
            (home, bin)
        }

        /// `sh -c script` as the host would run it: HOME the temp home, no tmux
        /// server of the user's in reach, SHELL a plain sh.
        pub(in crate::remote) fn sh(home: &Path, script: &str) -> Command {
            let mut c = Command::new("/bin/sh");
            c.arg("-c").arg(script).env_clear().env("HOME", home).env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
                .env("TMUX_TMPDIR", home).env("SHELL", "/bin/sh").env("PS1", "$ ");
            c
        }

        pub(in crate::remote) fn run(home: &Path, script: &str) -> (String, String, i32) {
            let out = sh(home, script).stdin(Stdio::null()).output().unwrap();
            (
                String::from_utf8_lossy(&out.stdout).into_owned(),
                String::from_utf8_lossy(&out.stderr).into_owned(),
                out.status.code().unwrap_or(-1),
            )
        }

        /// Kills every holder in the temp home, and its shell, however the test
        /// ends; then the home goes.
        pub(in crate::remote) struct Reap(pub(in crate::remote) tempfile::TempDir);
        impl Drop for Reap {
            fn drop(&mut self) {
                let env = conch_server::paths::PathEnv {
                    home: self.0.path().into(),
                    xdg_data_home: None,
                    xdg_runtime_dir: None,
                    uid: unsafe { libc::getuid() },
                };
                let dir = conch_server::holders::HoldersDir::resolve_with(&env, false);
                for r in dir.list().unwrap_or_default() {
                    unsafe {
                        libc::killpg(r.shell_pid as libc::pid_t, libc::SIGKILL);
                        libc::kill(r.pid as libc::pid_t, libc::SIGKILL);
                    }
                }
            }
        }

        fn until(what: &str, mut f: impl FnMut() -> bool) {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !f() {
                assert!(Instant::now() < deadline, "timed out waiting for {what}");
                std::thread::sleep(Duration::from_millis(50));
            }
        }

        /// One `attach_cmd` run: the pane's bytes as the tab would get them.
        struct Attached {
            child: std::process::Child,
            painted: std::sync::Arc<Mutex<Vec<u8>>>,
            marks: std::sync::Arc<Mutex<SeqMarksSeen>>,
        }

        #[derive(Default)]
        struct SeqMarksSeen {
            raw_had_marks: bool,
            seq: Option<u64>,
        }

        fn attach(home: &Path, bin: &str, pane: &str) -> Attached {
            let mut child = sh(home, &attach_cmd(bin, pane))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let mut out = child.stdout.take().unwrap();
            let painted = std::sync::Arc::new(Mutex::new(Vec::new()));
            let marks = std::sync::Arc::new(Mutex::new(SeqMarksSeen::default()));
            let (p, m) = (painted.clone(), marks.clone());
            std::thread::spawn(move || {
                let mut strip = crate::panes::SeqMarks::default();
                let mut buf = [0u8; 4096];
                while let Ok(n) = std::io::Read::read(&mut out, &mut buf) {
                    if n == 0 {
                        break;
                    }
                    let bytes = strip.feed(&buf[..n]);
                    let mut seen = m.lock_unpoisoned();
                    seen.raw_had_marks |= buf[..n].windows(5).any(|w| w == b"\x1b]770");
                    seen.seq = strip.seq();
                    p.lock_unpoisoned().extend(bytes);
                }
            });
            Attached { child, painted, marks }
        }

        impl Attached {
            fn screen(&self) -> String {
                let mut vt = vt100::Parser::new(24.try_into().unwrap(), 80.try_into().unwrap(), 0);
                vt.process(&self.painted.lock_unpoisoned());
                vt.screen().contents()
            }

            fn write(&mut self, s: &str) {
                use std::io::Write;
                let stdin = self.child.stdin.as_mut().unwrap();
                stdin.write_all(s.as_bytes()).unwrap();
                stdin.flush().unwrap();
            }

            /// The channel goes (stdin closes, as when the SSH link drops): attach
            /// ends, the holder stays.
            fn drop_link(mut self) -> i32 {
                drop(self.child.stdin.take());
                self.child.wait().unwrap().code().unwrap_or(-1)
            }
        }

        /// A Mac's login shell is zsh, which fails a glob that matches nothing:
        /// a host with no holder panes yet failed its listing, read as "can't
        /// hold panes", and every tab there got a plain shell (no agent icon, no
        /// Sessions card). Run as `ssh exec` runs it, through the login shell.
        #[test]
        fn a_listing_survives_a_zsh_login_shell_on_a_host_with_no_panes() {
            if !Path::new("/bin/zsh").exists() {
                return;
            }
            let home = tempfile::tempdir().unwrap();
            let bin = home.path().join("conch-server");
            std::fs::write(&bin, "#!/bin/sh\necho '[]'\n").unwrap();
            std::fs::set_permissions(&bin, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
            let out = Command::new("/bin/zsh")
                .arg("-c")
                .arg(install::sh(&list_script(&bin.to_string_lossy())))
                .env_clear()
                .env("HOME", home.path())
                .env("PATH", "/usr/bin:/bin")
                .env("TMUX_TMPDIR", home.path())
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&out.stdout);
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            assert_eq!(HostPanes::parse(&stdout).unwrap().raw(), "");
        }

        fn listed(home: &Path, bin: &str) -> HostPanes {
            let (out, err, code) = run(home, &list_script(bin));
            assert_eq!(code, 0, "list: {err}");
            HostPanes::parse(&out).unwrap_or_else(|e| panic!("{e}: {out:?} {err:?}"))
        }

        #[test]
        fn a_remote_holder_pane_is_spawned_survives_its_channel_and_stops() {
            let (home, bin) = host();
            let reap = Reap(home);
            let home = reap.0.path();
            let pane = "hut_rmt_sh_a";

            // Nothing there yet: spawn.
            assert_eq!(plan(&listed(home, &bin), pane), Plan::Spawn);
            let (_, err, code) = run(home, &spawn_script(&bin, pane, "proj", Some("/nonexistent/dir"), 80, 24, false));
            assert_eq!(code, 0, "spawn: {err}");
            let host = listed(home, &bin);
            let rec = host.holder(pane).expect("the holder is listed").clone();
            assert_eq!(plan(&host, pane), Plan::Attach);
            // Its project beside it, its login shell at its prompt in the
            // foreground, its cwd the home a missing dir fell back to.
            let fg = rec.foreground.clone().expect("the listing says the foreground program");
            assert!(host.raw().starts_with(&format!("@h{}\t{pane}\tproj\t0\t{fg}\t", rec.pid)), "{}", host.raw());
            assert_eq!(std::fs::canonicalize(&rec.cwd).unwrap(), std::fs::canonicalize(home).unwrap());
            // A second spawn (another window, a race) is as good as the first.
            let (_, err, code) = run(home, &spawn_script(&bin, pane, "proj", None, 80, 24, false));
            assert_eq!(code, 0, "a second spawn: {err}");
            assert_eq!(listed(home, &bin).holder(pane).map(|r| r.pid), Some(rec.pid));

            // The pane's channel: attach, type, see it, without the marks.
            let mut a = attach(home, &bin, pane);
            a.write("echo remote-$((40+2))\n");
            until("the echo", || a.screen().contains("remote-42"));
            {
                let seen = a.marks.lock_unpoisoned();
                assert!(seen.raw_had_marks, "attach marks its stream");
                assert!(seen.seq.is_some_and(|s| s > 0), "and the marks say where it is");
            }
            assert!(!a.painted.lock_unpoisoned().windows(5).any(|w| w == b"\x1b]770"), "no mark reaches the tab");

            // The link drops: attach ends as detached, the shell stays.
            assert_eq!(a.drop_link(), hut_proto::attach::AttachExit::Detached.code());
            assert_eq!(listed(home, &bin).holder(pane).map(|r| r.pid), Some(rec.pid));

            // Re-attach (a reconnect, a relaunch): the screen comes back, live.
            let mut b = attach(home, &bin, pane);
            until("the old screen", || b.screen().contains("remote-42"));
            b.write("echo again-$((1+1))\n");
            until("live output", || b.screen().contains("again-2"));

            // Its screen read as text over SSH (the agent cards' read): the
            // lines, no escapes, nothing attached or written by the read; a
            // pane with no holder exits not-found.
            let read = |p: &str| run(home, &screen_script(&bin, p, 0));
            let (text, err, code) = read(pane);
            assert_eq!(code, 0, "screen: {err}");
            assert!(text.lines().any(|l| l == "again-2") && !text.contains('\x1b'), "{text:?}");
            let (more, _, _) = run(home, &screen_script(&bin, pane, 50));
            assert!(more.lines().count() >= text.lines().count(), "{more:?}");
            assert_eq!(read("hut_rmt_sh_none").2, hut_proto::attach::AttachExit::NotFound.code());

            // Stopping the pane ends the shell, the holder and the attach. The
            // channel stays up meanwhile, as the app's does (the kill is an exec
            // of its own): `Child::wait` closes the child's stdin first, and that
            // EOF would race the holder's `Exited` into a Detached exit.
            let (_, err, code) = run(home, &kill_script(&bin, &[&rec]));
            assert_eq!(code, 0, "kill: {err}");
            let _channel = b.child.stdin.take();
            assert_eq!(b.child.wait().unwrap().code(), Some(hut_proto::attach::AttachExit::Exited.code()));
            until("the holder to leave", || listed(home, &bin).holder(pane).is_none());
            assert!(listed(home, &bin).projects.is_empty(), "its project file went with it");
            until("the holder to exit", || unsafe { libc::kill(rec.pid as libc::pid_t, 0) } != 0);
        }

        #[test]
        fn a_shell_that_ignores_sighup_is_killed_after_the_grace() {
            let (home, bin) = host();
            let reap = Reap(home);
            let home = reap.0.path();
            let pane = "hut_rmt_sh_stubborn";
            let (_, err, code) = run(home, &spawn_script(&bin, pane, "proj", None, 80, 24, false));
            assert_eq!(code, 0, "spawn: {err}");
            let rec = listed(home, &bin).holder(pane).unwrap().clone();
            let mut a = attach(home, &bin, pane);
            a.write("trap '' HUP; echo trapped-$((2+3))\n");
            until("the trap", || a.screen().contains("trapped-5"));
            let _ = a.drop_link();

            let (_, err, code) = run(home, &kill_script(&bin, &[&rec]));
            assert_eq!(code, 0, "kill: {err}");
            std::thread::sleep(Duration::from_millis(500));
            assert!(listed(home, &bin).holder(pane).is_some(), "SIGHUP is ignored for now");
            until("the SIGKILL", || listed(home, &bin).holder(pane).is_none());
        }
    }
}
