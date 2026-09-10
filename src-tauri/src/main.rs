#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod adapters;
mod agent_context;
mod agents;
mod anchors;
mod assets;
mod announce;
mod answers;
mod claude;
mod cli;
mod complete;
mod disclaim;
mod fleet;
mod fonts;
mod hostspawn;
mod housekeep;
mod ide;
mod lsp;
mod lsp_install;
mod nav;
mod new_agent;
mod peer;
mod scratch;
mod shells;
mod ssh;
mod usage;
mod web;
mod workspace;
mod worktrees;

use ssh::SshConn;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};

use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use tauri::{Emitter, Manager, State};

// A live terminal is either a local PTY or a remote SSH channel. The frontend
// runs one per terminal tab and names each with a `term_id`; sessions are keyed
// by that id, so a respawn on the same tab replaces its shell regardless of
// kind (a remote session replaces a local one and vice versa).
enum PtyKind {
    // A spawn in flight: the tab is claimed (its old shell already hung up)
    // but the new backend is still being built — for a remote anchor that can
    // be a multi-second SSH connect, performed with the sessions lock
    // released (see spawn_session).
    Pending,
    // Local login shell (unchanged behavior). The writer has its own lock so
    // a write blocked on tty backpressure only stalls its own tab, never the
    // app-global sessions mutex.
    Local {
        master: Box<dyn MasterPty + Send>,
        writer: Arc<Mutex<Box<dyn Write + Send>>>,
        shell_pid: Option<u32>,
        // Seam to the child's supervisor thread, which owns the Child handle:
        // hangup() posts the escalation request here (see supervise_child).
        hangup: Arc<HangupControl>,
    },
    // Remote shell over SSH; the writable half of the russh PTY channel.
    Remote(Arc<ssh::RemotePty>),
}

struct PtySession {
    kind: PtyKind,
    // Generation of the spawn that claimed this slot, so a spawn that finishes
    // late can tell whether a concurrent kill/respawn took the tab from it.
    spawn_gen: u64,
}

/// Grace the foreground group gets to honor SIGHUP before SIGTERM, and then
/// to honor SIGTERM before SIGKILL (see PtySession::hangup). The supervisor
/// takes these as parameters so tests can run the whole ladder in under a
/// second; production always uses these defaults.
const HANGUP_HUP_GRACE: std::time::Duration = std::time::Duration::from_secs(3);
const HANGUP_TERM_GRACE: std::time::Duration = std::time::Duration::from_secs(2);

/// The seam between a local session and its child's supervisor thread.
/// `hangup()` records the request (with the foreground pgid captured while
/// the master fd was still live) and returns immediately; the supervisor —
/// the sole owner of the Child handle — sees the escalation through off the
/// caller's thread, so no wait ever runs under the sessions lock.
#[derive(Default)]
struct HangupControl {
    state: Mutex<HangupState>,
    cv: Condvar,
    // Observability for tests: which rungs of the ladder were actually sent.
    sent_term: std::sync::atomic::AtomicBool,
    sent_kill: std::sync::atomic::AtomicBool,
}

#[derive(Default)]
struct HangupState {
    // Set once by hangup(): Some(foreground pgid at hangup time, if any).
    requested: Option<Option<libc::pid_t>>,
    // Set by the supervisor once the child is reaped. From that moment its
    // pid may be reused, so hangup() must never signal the shell group again.
    reaped: bool,
}

/// Own `child` for its whole life: reap it (no zombies), and when a hangup is
/// requested, verify the group actually dies and escalate SIGTERM → SIGKILL
/// if it doesn't. The thread is bound to THIS child handle only — a respawn
/// on the same term_id gets its own supervisor, so an escalation can never
/// outlive its child and signal a slot's replacement.
///
/// Signal-safety: the shell's own group is only ever signalled while the
/// child is unreaped (`try_wait` returned None), so its pid — reserved until
/// we reap — can't have been reused. The foreground group (a TUI in its own
/// group) is signalled only while `killpg(pg, 0)` says the group still has
/// live members, within the few-second ladder window.
fn supervise_child(
    mut child: Box<dyn portable_pty::Child + Send + Sync>,
    shell_pid: Option<u32>,
    control: Arc<HangupControl>,
    hup_grace: std::time::Duration,
    term_grace: std::time::Duration,
) {
    use std::time::{Duration, Instant};
    std::thread::spawn(move || {
        let shell_pg = shell_pid.map(|p| p as libc::pid_t);
        let mut hangup_at: Option<(Instant, Option<libc::pid_t>)> = None;
        loop {
            // try_wait is the identity-safe liveness check: it can only ever
            // answer for OUR child (std caches the status after the reap).
            let exited = !matches!(child.try_wait(), Ok(None));
            {
                let mut st = control.state.lock().unwrap();
                if exited {
                    st.reaped = true;
                }
                if hangup_at.is_none() {
                    if let Some(fg) = st.requested {
                        hangup_at = Some((Instant::now(), fg));
                    }
                }
            }
            let Some((t0, fg)) = hangup_at else {
                if exited {
                    return; // natural exit, nothing to escalate
                }
                let st = control.state.lock().unwrap();
                let _ = control.cv.wait_timeout(st, Duration::from_millis(100));
                continue;
            };
            // "Gone" means the shell is reaped AND the foreground group has no
            // live members left. When the fg group IS the shell's group, tie
            // its liveness to the child handle instead of killpg(pg, 0) — the
            // instant after the reap that pgid is reusable, and a raw probe
            // there could resurrect the escalation against a stranger.
            let fg_alive = match fg {
                Some(pg) if Some(pg) == shell_pg => !exited,
                Some(pg) => unsafe { libc::killpg(pg, 0) == 0 },
                None => false,
            };
            if exited && !fg_alive {
                return;
            }
            let elapsed = t0.elapsed();
            if elapsed >= hup_grace
                && !control.sent_term.swap(true, Ordering::SeqCst)
            {
                if !exited {
                    if let Some(pg) = shell_pg {
                        unsafe { libc::killpg(pg, libc::SIGTERM) };
                    }
                }
                if fg_alive {
                    if let Some(pg) = fg.filter(|pg| Some(*pg) != shell_pg) {
                        unsafe { libc::killpg(pg, libc::SIGTERM) };
                    }
                }
            }
            if elapsed >= hup_grace + term_grace
                && !control.sent_kill.swap(true, Ordering::SeqCst)
            {
                // Not ChildKiller::kill(): portable-pty's unix impl sends
                // SIGHUP, the very signal being ignored.
                if !exited {
                    if let Some(pg) = shell_pg {
                        unsafe { libc::killpg(pg, libc::SIGKILL) };
                    }
                }
                if fg_alive {
                    if let Some(pg) = fg.filter(|pg| Some(*pg) != shell_pg) {
                        unsafe { libc::killpg(pg, libc::SIGKILL) };
                    }
                }
            }
            // SIGKILL can't be refused; if the group still reads alive well
            // past it (unkillable D-state process), stop rather than spin.
            if control.sent_kill.load(Ordering::SeqCst)
                && elapsed >= hup_grace + term_grace + Duration::from_secs(2)
            {
                return;
            }
            let st = control.state.lock().unwrap();
            let _ = control.cv.wait_timeout(st, Duration::from_millis(50));
        }
    });
}

impl PtySession {
    /// Deliver the hangup that dropping the session's fds alone can't. The
    /// reader thread holds a dup of the master (`try_clone_reader`), so the
    /// kernel never sees the last master reference close while the old shell
    /// is still running — the shell lives on as an orphan and its reader keeps
    /// emitting onto the replacement's output event. Signal SIGHUP to the
    /// foreground process group (what a real hangup targets — the TUI, if one
    /// is running), then the shell's own group in case they differ.
    ///
    /// SIGHUP alone was the sev-3: anything that ignores HUP (a foreground
    /// `nohup`'d command, a stuck TUI, SIG_IGN) survived tab close forever,
    /// keeping the slave open so the reader thread — and its master-fd dup —
    /// leaked for the app's lifetime. So this also hands the captured
    /// foreground pgid to the child's supervisor thread, which verifies the
    /// group actually dies and escalates SIGTERM after ~3s, SIGKILL after ~2s
    /// more (see supervise_child). This function itself never waits — it runs
    /// under the sessions lock. Remote sessions need none of this: dropping
    /// the channel makes the remote sshd hang up the far shell itself.
    fn hangup(&self) {
        let PtyKind::Local { master, shell_pid, hangup, .. } = &self.kind else { return };
        // Under Flatpak the session runs in a parallel PID namespace, so the
        // pty's foreground pgid names a *host* group — signalling it here
        // would land on whatever unrelated process holds that number in our
        // namespace. The shell_pid ladder below still reaches the session:
        // flatpak-spawn forwards the signal, and --watch-bus catches the kill
        // it can't forward.
        let fg = if hostspawn::sessions_run_on_host() {
            None
        } else {
            master.process_group_leader()
        };
        if let Some(pg) = fg {
            unsafe { libc::killpg(pg, libc::SIGHUP) };
        }
        let mut st = hangup.state.lock().unwrap();
        if let Some(pid) = *shell_pid {
            let pid = pid as libc::pid_t;
            // Never signal the group of a child that's already been reaped:
            // its pid may belong to someone else by now.
            if !st.reaped && fg != Some(pid) {
                unsafe { libc::killpg(pid, libc::SIGHUP) };
            }
        }
        if st.requested.is_none() {
            st.requested = Some(fg);
            hangup.cv.notify_all();
        }
    }
}

#[derive(Default)]
struct AppState {
    // term_id -> live shell. The frontend owns the ids (one per terminal tab)
    // and removes what it no longer wants via pty_kill.
    sessions: Mutex<HashMap<String, PtySession>>,
    // Bumped on each spawn so the frontend can ignore the exit event from a
    // terminal we intentionally replaced (an anchor switch respawns a tab's
    // shell in the new cwd).
    gen: AtomicU64,
}

/// Spawn the shell for terminal tab `term_id`, in `cwd`. Any shell already
/// running under that id is replaced and hung up (see PtySession::hangup).
/// Returns the spawn generation so the frontend can filter the replaced
/// terminal's events.
///
/// Output and exit are emitted per tab — `pty://output/<term_id>` and
/// `pty://exit/<term_id>` — so a background tab's bytes can't land in the
/// visible xterm. Both carry the spawn generation: a replaced shell's reader
/// may still be draining, and its bytes must not paint into the replacement's
/// screen.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)] // a Tauri command's args are its wire format
fn pty_spawn(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    ssh_mgr: State<'_, ssh::SshManager>,
    term_id: String,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    conn: Option<SshConn>,
    session: Option<String>,
    project: Option<String>,
) -> Result<u64, String> {
    let my_gen = state.gen.fetch_add(1, Ordering::SeqCst) + 1;
    let installed = spawn_session(&state, &term_id, my_gen, || {
        // Remote anchor: open an SSH PTY channel; the reader task inside
        // spawn_pty emits the same per-tab output / exit events as the local
        // path.
        if let Some(conn) = conn {
            // The remote ladder is the local one rebuilt on `ssh exec`: a
            // session name here means a tmux window in the project's session
            // on the far host rather than a bare login shell, and None means
            // that host hasn't got tmux (or the caller is a browser client,
            // which never gets one). See shells::remote_attach_cmd.
            if let Some(name) = session.as_deref() {
                shells::check_session(name)?;
            }
            let remote = ssh_mgr.spawn_pty(
                app,
                &conn,
                cwd,
                cols,
                rows,
                my_gen,
                &term_id,
                session.as_deref(),
                project.as_deref(),
            )?;
            return Ok(PtyKind::Remote(Arc::new(remote)));
        }

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
            .map_err(|e| e.to_string())?;

        // Under Flatpak the shell has to come from the host's passwd
        // database: `$SHELL` here is the runtime's /bin/sh, so reading it
        // hands a bare `sh` to somebody whose shell is zsh. Falls through to
        // the ordinary answer everywhere else.
        let shell = hostspawn::login_shell()
            .or_else(|| std::env::var("SHELL").ok().filter(|s| !s.is_empty()))
            .unwrap_or_else(|| "/bin/zsh".into());
        // What a shell inside tmux needs from us, and would otherwise not get:
        // the server outlives this launch, so the IDE port has to be pushed
        // into it rather than inherited (see shells::prepare_local).
        let mut inherit: Vec<(String, String)> = Vec::new();
        if let Some(ide) = app.try_state::<ide::IdeServer>() {
            inherit.push(("ENABLE_IDE_INTEGRATION".into(), "true".into()));
            inherit.push(("CLAUDE_CODE_SSE_PORT".into(), ide.port.to_string()));
        }
        // A daemon has no locale; a shell without one has no UTF-8 (see
        // shells::utf8_locale). Goes to the tmux window AND to the process
        // we spawn here, whichever it is.
        let lang = shells::utf8_locale();
        if let Some(l) = &lang {
            inherit.push(("LANG".into(), l.clone()));
        }

        // Persistent shell (Tier 3a): hand the PTY to a tmux client pinned to
        // this pane's window in the project's session, rather than to a login
        // shell directly. tmux spawns the login shell itself inside its own
        // server, so from here the two cases are the same shape — a process
        // on a PTY whose bytes we forward — and every generation, gate, and
        // replay mechanism downstream keeps working unmodified. A re-attach
        // is still just a pty_spawn.
        //
        // `session` is None whenever tmux is unavailable or the caller opted
        // out, which is what puts the pane back on the plain-login-shell
        // path with Tier 1 catching the fall.
        let mut cmd = match session.as_deref() {
            Some(name) => {
                // Checked again here even though the frontend checks: this is
                // the boundary where a string becomes an argv.
                shells::check_session(name)?;
                let project = project.as_deref().ok_or("a persistent shell needs a project")?;
                shells::check_project(project)?;
                let bin = shells::tmux_path().ok_or("tmux is not installed")?;
                // Project session and window first, so the client below has
                // something to pin itself to.
                shells::prepare_local(project, name, cwd.as_deref(), Some(&shell), &inherit)?;
                let mut cmd = disclaim::session_command(bin.as_os_str());
                cmd.args(shells::attach_args(project, name)?);
                // See shells::tmux_cmd — an inherited $TMUX makes every client
                // refuse to nest.
                cmd.env_remove("TMUX");
                cmd.env_remove("TMUX_PANE");
                cmd.env("SHELL", &shell);
                cmd
            }
            None => {
                let mut cmd = disclaim::session_command(std::ffi::OsStr::new(&shell));
                cmd.args(["-l"]);
                cmd
            }
        };
        cmd.env("TERM", "xterm-256color");
        cmd.env("TERM_PROGRAM", "term.hut");
        if let Some(l) = &lang {
            cmd.env("LANG", l);
        }
        // Let `claude` launched inside this terminal auto-connect to our IDE
        // server (same env contract the VS Code extension uses).
        if let Some(ide) = app.try_state::<ide::IdeServer>() {
            cmd.env("ENABLE_IDE_INTEGRATION", "true");
            cmd.env("CLAUDE_CODE_SSE_PORT", ide.port.to_string());
        }
        // Working directory: the anchor path, else HOME.
        if let Some(dir) = cwd.as_deref().filter(|s| !s.is_empty()) {
            cmd.cwd(dir);
        } else if let Some(home) = std::env::var_os("HOME") {
            cmd.cwd(home);
        }

        // Flatpak: the shell has to be the user's, on the host, not the
        // runtime's /bin/bash — see hostspawn. Applied here, after cwd and env
        // are set, because those have to be translated into flags. Identity
        // everywhere else.
        let cmd = hostspawn::wrap_session(cmd);

        let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
        let shell_pid = child.process_id();
        drop(pair.slave);

        let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
        let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

        // Reader loop: forward raw PTY bytes to the webview. Sending bytes (not a
        // lossy String) keeps multi-byte UTF-8 sequences intact across chunk splits.
        let app_reader = app.clone();
        let out_event = format!("pty://output/{term_id}");
        let exit_event = format!("pty://exit/{term_id}");
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        web::emit_all(
                            &app_reader,
                            &out_event,
                            serde_json::json!({ "gen": my_gen, "bytes": buf[..n].to_vec() }),
                        );
                    }
                }
            }
            web::emit_all(&app_reader, &exit_event, serde_json::json!({ "gen": my_gen }));
        });

        // The supervisor owns the child: reaps it (no zombies) and, on
        // hangup, escalates SIGHUP → SIGTERM → SIGKILL until the group is
        // actually gone (see supervise_child).
        let hangup = Arc::new(HangupControl::default());
        supervise_child(child, shell_pid, hangup.clone(), HANGUP_HUP_GRACE, HANGUP_TERM_GRACE);

        Ok(PtyKind::Local {
            master: pair.master,
            writer: Arc::new(Mutex::new(writer)),
            shell_pid,
            hangup,
        })
    })?;
    // A lost claim must not resolve as success: handing the stale generation
    // back would let the frontend regress tab.gen onto the replaced shell.
    if !installed {
        return Err("terminal was replaced while starting".into());
    }
    Ok(my_gen)
}

/// Replace terminal tab `term_id`'s session with one produced by `build`
/// (the injectable "spawn backend" — local PTY or SSH channel). Any shell
/// already running under that id is replaced and hung up (see
/// PtySession::hangup).
///
/// `build` runs with the sessions lock RELEASED: for a remote anchor it is a
/// full SSH dial, and the mutex is app-global — holding it across a slow
/// connect wedges every terminal on every surface. The tab is instead claimed
/// with a Pending marker tagged with our generation, and on completion the
/// session is installed only if that claim still stands; a concurrent
/// pty_kill or a newer respawn wins the slot and the late shell is torn down
/// (its events carry a stale generation the frontend already filters).
///
/// Ok(true) means this spawn's session was installed; Ok(false) means it lost
/// the tab — the claim was refused or taken while building — and the caller
/// must not report the generation as a live shell's.
fn spawn_session(
    state: &AppState,
    term_id: &str,
    my_gen: u64,
    build: impl FnOnce() -> Result<PtyKind, String>,
) -> Result<bool, String> {
    {
        let mut guard = state.sessions.lock().unwrap();
        // Generations are allocated outside this lock, so an older spawn can
        // arrive here after a newer one already claimed the tab. The newer
        // claim wins regardless of arrival order: never evict it.
        if matches!(guard.get(term_id), Some(s) if s.spawn_gen > my_gen) {
            return Ok(false);
        }
        // Replace this tab's existing terminal, if any. Dropping the fds alone
        // can't hang a local shell up (see PtySession::hangup), so signal it too.
        if let Some(old) = guard.remove(term_id) {
            old.hangup();
        }
        guard.insert(
            term_id.to_string(),
            PtySession { kind: PtyKind::Pending, spawn_gen: my_gen },
        );
    }

    let built = build();

    let mut guard = state.sessions.lock().unwrap();
    let ours = matches!(
        guard.get(term_id),
        Some(s) if s.spawn_gen == my_gen && matches!(s.kind, PtyKind::Pending)
    );
    match built {
        Ok(kind) => {
            if ours {
                guard.insert(term_id.to_string(), PtySession { kind, spawn_gen: my_gen });
                Ok(true)
            } else {
                drop(guard);
                // The tab was killed or respawned while we were connecting:
                // this shell lost, hang it up instead of installing it.
                PtySession { kind, spawn_gen: my_gen }.hangup();
                Ok(false)
            }
        }
        Err(e) => {
            // Clear our own Pending marker so the tab doesn't read as
            // forever "starting" — but never someone else's claim.
            if ours {
                guard.remove(term_id);
            }
            Err(e)
        }
    }
}

/// Close terminal tab `term_id`'s shell: drop the session and hang it up
/// (see PtySession::hangup). Unknown ids are a no-op — the frontend may close
/// a tab whose shell already exited.
#[tauri::command(async)]
fn pty_kill(state: State<'_, AppState>, term_id: String) {
    kill_session(&state, &term_id);
}

/// Remove and hang up one session. A tab whose spawn is still in flight is
/// killed too: the Pending marker goes, and the spawn tears its shell down
/// when it finds the slot no longer its own (see spawn_session).
fn kill_session(state: &AppState, term_id: &str) {
    if let Some(old) = state.sessions.lock().unwrap().remove(term_id) {
        old.hangup();
    }
}

/// Drop everything the *previous* webview owned. Called once, at the top of the
/// frontend's bootstrap.
///
/// Terminal sessions are keyed by ids the frontend mints from a counter that
/// restarts at `t1` on every page load, and a reload leaves the backend holding
/// the whole previous run: shells that no xterm will ever show again, remote
/// channels still on the wire, threads still emitting `pty://output/tN` to a
/// listener that no longer exists. Nothing reaps them, because the map's only
/// remover is a `pty_kill` from the page that is now gone.
///
/// A booting page owns no terminals by definition, so every live one is by
/// definition an orphan. They are killed outright — a PTY isn't resumable, and
/// the frontend is about to spawn its own. Agent processes are untouched:
/// they're separate processes that outlive us on purpose, and every surface
/// that shows them reads their directories fresh.
#[tauri::command]
fn reap_orphans(state: State<'_, AppState>) {
    reap_orphans_impl(&state);
}

/// The reap decision seam, testable without Tauri State wrappers: what a
/// booting GUI webview may take down (its own previous run) vs what belongs
/// to web clients and must survive (their terminals).
fn reap_orphans_impl(state: &AppState) {
    // Sessions owned by a live (or in-grace) web client are not orphans — the
    // GUI webview rebooting must not take a browser's shells with it. The web
    // bridge reaps those itself when their client is truly gone.
    state.sessions.lock().unwrap().retain(|id, sess| {
        if web::is_web_owned(id) {
            true
        } else {
            sess.hangup();
            false
        }
    });
}

/// True if any session — live, or a spawn still in flight (Pending) —
/// occupies this tab slot. The web bridge's failed-spawn unwind checks this:
/// a lost race leaves the winner's session here, and the winner's ownership
/// claim and replay ring must survive the loser's error path.
pub(crate) fn session_occupied(state: &AppState, term_id: &str) -> bool {
    state.sessions.lock().unwrap().contains_key(term_id)
}

/// Hang up and drop one session by id — the web bridge's grace-reap for a
/// departed browser client.
pub(crate) fn hangup_session(app: &tauri::AppHandle, term_id: &str) {
    if let Some(state) = app.try_state::<AppState>() {
        kill_session(&state, term_id);
    }
    web::release_term(term_id);
}

/// Mirror the number of sessions blocked on user input onto the dock icon
/// (macOS badge). 0 clears it.
#[tauri::command]
fn set_dock_badge(window: tauri::Window, count: i64) {
    let _ = window.set_badge_count(if count > 0 { Some(count) } else { None });
}

/// Current shell cwd (via lsof on the shell pid) and git branch of the active
/// terminal tab, for the titlebar status. Returns (cwd, branch); branch is None
/// outside a repo.
#[tauri::command(async)]
fn session_info(
    state: State<'_, AppState>,
    term_id: Option<String>,
) -> Result<(Option<String>, Option<String>), String> {
    let pid = {
        let guard = state.sessions.lock().unwrap();
        // Only the local shell exposes a pid via lsof; remote sessions rely on
        // the anchor path for the titlebar readout, so report nothing here.
        term_id.and_then(|id| guard.get(&id)).and_then(|s| match &s.kind {
            PtyKind::Local { shell_pid, .. } => *shell_pid,
            PtyKind::Remote(_) | PtyKind::Pending => None,
        })
    };
    let Some(pid) = pid else { return Ok((None, None)) };

    let out = std::process::Command::new("/usr/sbin/lsof")
        .args(["-a", "-p", &pid.to_string(), "-d", "cwd", "-Fn"])
        .output()
        .map_err(|e| e.to_string())?;
    let cwd = String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|l| l.strip_prefix('n').map(str::to_string));

    let branch = cwd.as_deref().and_then(|dir| {
        let out = std::process::Command::new("git")
            .args(["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"])
            .output()
            .ok()?;
        if out.status.success() {
            let b = String::from_utf8_lossy(&out.stdout).trim().to_string();
            (!b.is_empty()).then_some(b)
        } else {
            None
        }
    });

    Ok((cwd, branch))
}

// Each session knows whether it's local or remote, so the caller only names the
// tab. `(async)` because a write can block on tty/SSH backpressure — a plain
// `#[tauri::command]` runs on the main thread, and blocking it freezes the
// window (see ssh.rs).
#[tauri::command(async)]
fn pty_write(state: State<'_, AppState>, term_id: String, data: String) -> Result<(), String> {
    write_session(&state, &term_id, data.as_bytes())
}

fn write_session(state: &AppState, term_id: &str, data: &[u8]) -> Result<(), String> {
    // Snapshot the write handle under the map lock, then write with the lock
    // released: a write parked on tty/channel backpressure (foreground process
    // not reading stdin, SSH window exhausted) must only stall its own tab,
    // never the app-global sessions mutex.
    enum Target {
        Local(Arc<Mutex<Box<dyn Write + Send>>>),
        Remote(Arc<ssh::RemotePty>),
    }
    let target = {
        let guard = state.sessions.lock().unwrap();
        match guard.get(term_id) {
            Some(s) => match &s.kind {
                PtyKind::Local { writer, .. } => Target::Local(writer.clone()),
                PtyKind::Remote(remote) => Target::Remote(remote.clone()),
                PtyKind::Pending => return Err("terminal is still starting".into()),
            },
            None => return Err("no pty session".into()),
        }
    };
    match target {
        Target::Local(writer) => {
            writer.lock().unwrap().write_all(data).map_err(|e| e.to_string())
        }
        Target::Remote(remote) => remote.write(data),
    }
}

#[tauri::command(async)]
fn pty_resize(
    state: State<'_, AppState>,
    term_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    resize_session(&state, &term_id, cols, rows)
}

fn resize_session(state: &AppState, term_id: &str, cols: u16, rows: u16) -> Result<(), String> {
    let remote = {
        let guard = state.sessions.lock().unwrap();
        match guard.get(term_id) {
            Some(s) => match &s.kind {
                // A local resize is one non-blocking ioctl — fine under the lock.
                PtyKind::Local { master, .. } => {
                    return master
                        .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
                        .map_err(|e| e.to_string());
                }
                // Remote goes over the wire; send it with the lock released.
                PtyKind::Remote(remote) => remote.clone(),
                // The spawn in flight got its size at open; the next resize
                // after it lands will apply.
                PtyKind::Pending => return Ok(()),
            },
            None => return Err("no pty session".into()),
        }
    };
    remote.resize(cols, rows)
}

/// Names the file layer never shows and never traverses — the one shared
/// exclusion set for fs_list (dropped before the cap so a huge node_modules
/// can't crowd real entries out of the 500-entry window) and the tree watcher
/// (events under these never reach a payload). The frontend keeps no copy.
pub(crate) const FS_EXCLUDED: [&str; 3] = [".git", "node_modules", ".DS_Store"];

/// Extra names only the *walking* surfaces skip (fs_search, content_search,
/// nav::find_definition): big generated trees still worth *showing* in the
/// sidebar but never worth scanning. `fs_walk_excluded` checks FS_EXCLUDED
/// too, so the walk set is a strict superset by construction.
pub(crate) const FS_WALK_EXCLUDED_EXTRA: [&str; 3] = ["target", "dist", ".claude"];

pub(crate) fn fs_excluded(name: &str) -> bool {
    FS_EXCLUDED.contains(&name)
}

pub(crate) fn fs_walk_excluded(name: &str) -> bool {
    fs_excluded(name) || FS_WALK_EXCLUDED_EXTRA.contains(&name)
}

/// How many entries one listing may carry to the frontend.
const FS_LIST_CAP: usize = 500;

/// One row of an fs_list reply. `size` is null for directories and for
/// symlinks that don't resolve; `mtime` is unix seconds; `symlink` marks the
/// entry itself being a link (isDir/size/mtime then describe the *target*
/// when it resolves, matching how the tree opens a dir-link as a dir).
pub(crate) struct FsEntry {
    pub name: String,
    pub is_dir: bool,
    pub size: Option<u64>,
    pub mtime: Option<u64>,
    pub symlink: bool,
}

/// Newest fs_list token seen per (client, listed path). fs_list echoes its
/// token back and uses this to detect being overtaken: a call whose token is
/// older than the newest one started for the same key returns the cheap
/// `{ stale: true, token }` marker instead of a listing. Checked on entry
/// (a newer call already started) and again after the walk (a newer call
/// started while this one was on the filesystem). Tokens are advisory —
/// callers that omit them never touch this map.
static FS_LIST_TOKENS: std::sync::LazyLock<Mutex<HashMap<(String, String), u64>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// Record `token` as the newest starter for (client, path). True = a newer
/// listing already started, so this one is stale before it begins.
fn fs_list_token_start(client: &str, path: &str, token: u64) -> bool {
    let mut g = FS_LIST_TOKENS.lock().unwrap();
    // The map holds one u64 per listed path; a burst of anchors could still
    // grow it without bound, so reset wholesale past a generous ceiling
    // (worst case: one spurious full listing per key, never a wrong one).
    if g.len() > 4096 {
        g.clear();
    }
    let latest = g.entry((client.to_string(), path.to_string())).or_insert(0);
    if token < *latest {
        return true;
    }
    *latest = token;
    false
}

/// True when a newer fs_list for the same (client, path) started after the
/// one holding `token`.
fn fs_list_token_stale(client: &str, path: &str, token: u64) -> bool {
    FS_LIST_TOKENS
        .lock()
        .unwrap()
        .get(&(client.to_string(), path.to_string()))
        .is_some_and(|latest| *latest > token)
}

/// Extension sort key: lowercase extension, empty for extensionless names and
/// dotfiles (a leading dot is a hidden-file marker, not an extension —
/// matching keep_both_name's reading).
fn ext_key(name: &str) -> String {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => ext.to_ascii_lowercase(),
        _ => String::new(),
    }
}

/// Order a listing. Dirs always come first; within each group `sort` picks:
/// "name" (default, case-insensitive), "mtime" (newest first, entries without
/// a timestamp last), or "type" (extension, then name; dirs stay
/// name-ordered since they have no extension worth grouping by). Runs before
/// the cap so the cap keeps the right entries.
fn sort_entries(entries: &mut [FsEntry], sort: Option<&str>) {
    match sort {
        Some("mtime") => entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then(b.mtime.cmp(&a.mtime))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        }),
        Some("type") => entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| ext_key(&a.name).cmp(&ext_key(&b.name)))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        }),
        _ => entries.sort_by(|a, b| {
            b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        }),
    }
}

/// The local read_dir → FsEntry walk. DirEntry::metadata is an lstat (never
/// follows links), which is exactly the symlink probe we want; for a link the
/// target is stat'd once so size/mtime/isDir describe what it opens as, and a
/// broken link keeps symlink=true with nulls.
fn local_list(path: &str) -> Result<Vec<FsEntry>, String> {
    let rd = std::fs::read_dir(path).map_err(|e| e.to_string())?;
    Ok(rd
        .filter_map(|e| e.ok())
        .map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let lmeta = e.metadata().ok();
            let symlink = lmeta.as_ref().is_some_and(|m| m.file_type().is_symlink());
            let meta = if symlink { std::fs::metadata(e.path()).ok() } else { lmeta };
            let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
            let size = meta.as_ref().filter(|m| !m.is_dir()).map(|m| m.len());
            let mtime = meta
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs());
            FsEntry { name, is_dir, size, mtime, symlink }
        })
        .collect())
}

/// The subset of `entries` that git ignores in `dir`, either arm. Remote:
/// the batched check-ignore exec, chunked so a hide-ignored listing of a huge
/// directory can't overrun the arg-length limit (each chunk is one exec
/// round-trip — the documented SSH degradation). Local: the cached matchers.
fn ignored_of(
    ssh_mgr: &ssh::SshManager,
    conn: Option<&SshConn>,
    dir: &str,
    entries: &[FsEntry],
) -> std::collections::HashSet<String> {
    match conn {
        Some(c) => {
            let names: Vec<String> = entries.iter().map(|e| e.name.clone()).collect();
            let mut out = std::collections::HashSet::new();
            for chunk in names.chunks(500) {
                out.extend(ssh_mgr.remote_git_ignored(c, dir, chunk));
            }
            out
        }
        None => git_ignored(dir, entries.iter().map(|e| (e.is_dir, e.name.as_str()))),
    }
}

/// List a directory for the file tree. Dirs first, then files, capped.
///
/// Request: `{ path, includeIgnored?: bool (default true), sort?: "name" |
/// "mtime" | "type" (default "name"), token?: u64, conn? }`.
/// Response: `{ entries: [{ name, isDir, ignored, size: u64|null,
/// mtime: u64|null (unix secs), symlink: bool }], capped: bool, total,
/// token: u64|null }` — `total` is the post-filter count before the cap so
/// the UI can say "500 of 4,312", and `token` echoes the request's. A call
/// overtaken by a newer fs_list for the same path+client instead returns just
/// `{ stale: true, token }` (no entries key), so stale checks stay cheap on
/// both sides. With `includeIgnored: false`, gitignored entries are dropped
/// server-side BEFORE the cap (both arms), so a huge ignored build/ can't
/// crowd out real source files.
#[tauri::command(async)]
fn fs_list(
    ssh_mgr: State<'_, ssh::SshManager>,
    path: String,
    include_ignored: Option<bool>,
    sort: Option<String>,
    token: Option<u64>,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    fs_list_impl(&ssh_mgr, &path, include_ignored, sort, token, conn.as_ref(), GUI_CLIENT)
}

/// Command + WS-dispatch shared body: browsers come through web dispatch with
/// their own client id so their listing generations never collide with the
/// GUI's (or each other's).
pub(crate) fn fs_list_impl(
    ssh_mgr: &ssh::SshManager,
    path: &str,
    include_ignored: Option<bool>,
    sort: Option<String>,
    token: Option<u64>,
    conn: Option<&SshConn>,
    client: &str,
) -> Result<serde_json::Value, String> {
    let stale = |t: u64| serde_json::json!({ "stale": true, "token": t });
    if let Some(t) = token {
        if fs_list_token_start(client, path, t) {
            return Ok(stale(t));
        }
    }
    // Remote: SFTP readdir; local: the std::fs walk. Both feed the same
    // filter/sort/truncate/ignored/JSON pipeline so the shape is identical.
    let mut entries: Vec<FsEntry> = match conn {
        Some(c) => ssh_mgr.sftp_list(c, path)?,
        None => local_list(path)?,
    };
    entries.retain(|e| !fs_excluded(&e.name));
    sort_entries(&mut entries, sort.as_deref());
    let include_ignored = include_ignored.unwrap_or(true);
    if !include_ignored {
        // Hide-ignored drops before the cap; the flags on what remains are
        // then all false by definition, so the per-entry check below is
        // skipped via the empty set.
        let ig = ignored_of(ssh_mgr, conn, path, &entries);
        entries.retain(|e| !ig.contains(&e.name));
    }
    let total = entries.len();
    let capped = total > FS_LIST_CAP;
    entries.truncate(FS_LIST_CAP);
    // Default arm only needs flags for the entries actually shipped, so it
    // checks after the cap (500 names max per matcher pass / remote exec).
    let ignored = if include_ignored {
        ignored_of(ssh_mgr, conn, path, &entries)
    } else {
        std::collections::HashSet::new()
    };
    if let Some(t) = token {
        if fs_list_token_stale(client, path, t) {
            return Ok(stale(t));
        }
    }
    let list: Vec<serde_json::Value> = entries
        .into_iter()
        .map(|e| {
            serde_json::json!({
                "name": e.name,
                "isDir": e.is_dir,
                "ignored": ignored.contains(&e.name),
                "size": e.size,
                "mtime": e.mtime,
                "symlink": e.symlink,
            })
        })
        .collect();
    Ok(serde_json::json!({ "entries": list, "capped": capped, "total": total, "token": token }))
}

// --- Cached gitignore matching (local anchors) ------------------------------
//
// git_ignored used to spawn `git check-ignore --stdin -z` per directory
// listing — 20 expanded folders meant 20 process spawns, re-paid on every
// watcher-driven reload. Local anchors now match against compiled matchers
// from the `ignore` crate (ripgrep's gitignore engine), cached per gitignore
// *file* (each file belongs to exactly one repo root, so this is the per-root
// cache at file grain). Invalidation is an mtime/existence stat on each
// consulted file at access time: a handful of stats per listing instead of a
// process spawn, no watcher plumbing, and an edit to any .gitignore or
// .git/info/exclude under the root takes effect on the very next listing.
//
// Precedence mirrors git: the deepest .gitignore between the listed dir and
// the repo root wins, then shallower ones, then .git/info/exclude, then the
// global core.excludesFile matcher (loaded once per process; edits to it need
// a restart). Ancestor-ignored propagation comes from
// matched_path_or_any_parents. Known degradations vs check-ignore, both
// deliberate: tracked-ness is not consulted (neither does check-ignore), and
// a linked worktree's info/exclude in the common gitdir is not read (its
// .git is a file, so the join simply doesn't exist).

struct CachedGitignore {
    /// Modified time when compiled; None = the file didn't exist then.
    mtime: Option<std::time::SystemTime>,
    /// None when the file didn't exist (nothing to match against).
    matcher: Option<ignore::gitignore::Gitignore>,
}

static IGNORE_FILES: std::sync::LazyLock<Mutex<HashMap<std::path::PathBuf, CachedGitignore>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

static GLOBAL_IGNORE: std::sync::LazyLock<ignore::gitignore::Gitignore> =
    std::sync::LazyLock::new(|| ignore::gitignore::Gitignore::global().0);

/// The compiled matcher for one gitignore-format file, rebuilt when its mtime
/// (or existence) changed since compilation. None = file absent. `root` is the
/// directory the patterns anchor to — the file's own directory for a
/// .gitignore, but the *repo root* for .git/info/exclude: its patterns are
/// root-relative, and a matcher rooted at .git/info would trip
/// matched_path_or_any_parents' under-the-root assert on every listed path.
fn cached_matcher(
    file: &std::path::Path,
    root: &std::path::Path,
) -> Option<ignore::gitignore::Gitignore> {
    let mtime = std::fs::symlink_metadata(file).ok().and_then(|m| m.modified().ok());
    let mut g = IGNORE_FILES.lock().unwrap();
    if let Some(c) = g.get(file) {
        if c.mtime == mtime {
            return c.matcher.clone();
        }
    }
    let matcher = mtime.is_some().then(|| {
        let mut b = ignore::gitignore::GitignoreBuilder::new(root);
        b.add(file);
        b.build().ok()
    }).flatten();
    // Same wholesale-reset bound as FS_LIST_TOKENS: compiled matchers are
    // small, but roots come and go with anchors.
    if g.len() > 512 {
        g.clear();
    }
    g.insert(file.to_path_buf(), CachedGitignore { mtime, matcher: matcher.clone() });
    matcher
}

/// Nearest ancestor of `dir` (inclusive) containing `.git` — dir or worktree
/// file alike. None = not in a repo, so nothing is ignored, matching what
/// check-ignore's exit-128 read as.
fn repo_root_of(dir: &std::path::Path) -> Option<std::path::PathBuf> {
    dir.ancestors().find(|a| a.join(".git").exists()).map(|p| p.to_path_buf())
}

/// The subset of `entries` (direct children of `dir`) that git ignores,
/// from the cached matchers. Empty outside a repo.
fn git_ignored<'a>(
    dir: &str,
    entries: impl IntoIterator<Item = (bool, &'a str)>,
) -> std::collections::HashSet<String> {
    let dir_path = std::path::Path::new(dir);
    let Some(root) = repo_root_of(dir_path) else {
        return std::collections::HashSet::new();
    };
    // Matchers governing `dir`, deepest first — the order the verdict walk
    // below relies on for git's "closest file wins" rule.
    let mut matchers: Vec<ignore::gitignore::Gitignore> = Vec::new();
    for anc in dir_path.ancestors() {
        if let Some(m) = cached_matcher(&anc.join(".gitignore"), anc) {
            matchers.push(m);
        }
        if anc == root {
            break;
        }
    }
    if let Some(m) = cached_matcher(&root.join(".git").join("info").join("exclude"), &root) {
        matchers.push(m);
    }
    let mut out = std::collections::HashSet::new();
    for (is_dir, name) in entries {
        let p = dir_path.join(name);
        let mut verdict: Option<bool> = None;
        for m in &matchers {
            match m.matched_path_or_any_parents(&p, is_dir) {
                ignore::Match::None => continue,
                ignore::Match::Ignore(_) => {
                    verdict = Some(true);
                    break;
                }
                ignore::Match::Whitelist(_) => {
                    verdict = Some(false);
                    break;
                }
            }
        }
        // The global matcher was built rootless, so it gets the repo-relative
        // path (an absolute one would trip its under-the-root assertion).
        let ignored = verdict.unwrap_or_else(|| {
            p.strip_prefix(&root)
                .is_ok_and(|rel| GLOBAL_IGNORE.matched(rel, is_dir).is_ignore())
        });
        if ignored {
            out.insert(name.to_string());
        }
    }
    out
}

#[cfg(test)]
mod fs_list_tests {
    use super::*;

    fn file(name: &str, mtime: Option<u64>) -> FsEntry {
        FsEntry { name: name.into(), is_dir: false, size: Some(1), mtime, symlink: false }
    }

    fn dir(name: &str) -> FsEntry {
        FsEntry { name: name.into(), is_dir: true, size: None, mtime: Some(0), symlink: false }
    }

    fn names(entries: &[FsEntry]) -> Vec<&str> {
        entries.iter().map(|e| e.name.as_str()).collect()
    }

    fn temp_root(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("hut-fslist-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn walk_exclusions_are_a_superset_of_tree_exclusions() {
        for name in FS_EXCLUDED {
            assert!(fs_excluded(name));
            assert!(fs_walk_excluded(name), "{name} must be skipped by walks too");
        }
        for name in FS_WALK_EXCLUDED_EXTRA {
            assert!(fs_walk_excluded(name));
            assert!(!fs_excluded(name), "{name} is walk-only, the tree still shows it");
        }
    }

    #[test]
    fn default_sort_is_dirs_first_then_name() {
        let mut e = vec![file("b.txt", None), dir("zeta"), file("A.txt", None), dir("alpha")];
        sort_entries(&mut e, None);
        assert_eq!(names(&e), ["alpha", "zeta", "A.txt", "b.txt"]);
    }

    #[test]
    fn mtime_sort_before_the_cap_keeps_the_newest_entries() {
        let mut e = vec![
            file("old.txt", Some(100)),
            file("new.txt", Some(300)),
            file("mid.txt", Some(200)),
            file("unstamped.txt", None),
        ];
        sort_entries(&mut e, Some("mtime"));
        assert_eq!(names(&e), ["new.txt", "mid.txt", "old.txt", "unstamped.txt"]);
        // The cap runs after the sort, so it keeps the right (newest) rows.
        e.truncate(2);
        assert_eq!(names(&e), ["new.txt", "mid.txt"]);
    }

    #[test]
    fn type_sort_groups_by_extension_dirs_still_first() {
        let mut e = vec![
            file("main.rs", None),
            file("readme.md", None),
            file("lib.RS", None),
            file("Makefile", None),
            dir("src"),
        ];
        sort_entries(&mut e, Some("type"));
        assert_eq!(names(&e), ["src", "Makefile", "readme.md", "lib.RS", "main.rs"]);
    }

    #[test]
    fn tokens_echo_and_go_stale() {
        let (c, p) = ("test-client-tokens", "/tmp/fake-root");
        assert!(!fs_list_token_start(c, p, 1), "first listing is fresh");
        assert!(!fs_list_token_stale(c, p, 1), "nothing newer started yet");
        assert!(!fs_list_token_start(c, p, 2), "newer listing is fresh");
        assert!(fs_list_token_stale(c, p, 1), "overtaken mid-flight");
        assert!(fs_list_token_start(c, p, 1), "late arrival is stale on entry");
        assert!(!fs_list_token_stale(c, p, 2));
        // Another client's generations are independent.
        assert!(!fs_list_token_start("test-client-other", p, 1));
    }

    #[test]
    fn cached_matcher_honors_gitignore_chain_and_negation() {
        let root = temp_root("ignore");
        std::fs::create_dir(root.join(".git")).unwrap();
        std::fs::write(root.join(".gitignore"), "build/\n*.log\n!keep.log\n").unwrap();
        std::fs::create_dir(root.join("sub")).unwrap();
        std::fs::write(root.join("sub").join(".gitignore"), "secret.txt\n").unwrap();

        let dir = root.to_string_lossy().into_owned();
        let ig = git_ignored(
            &dir,
            [(true, "build"), (false, "app.log"), (false, "keep.log"), (true, "src")],
        );
        assert!(ig.contains("build"));
        assert!(ig.contains("app.log"));
        assert!(!ig.contains("keep.log"), "negation wins");
        assert!(!ig.contains("src"));

        // The subdir consults its own .gitignore first, plus the root's.
        let sub = root.join("sub").to_string_lossy().into_owned();
        let ig = git_ignored(&sub, [(false, "secret.txt"), (false, "sub.log"), (false, "ok.rs")]);
        assert!(ig.contains("secret.txt"));
        assert!(ig.contains("sub.log"), "root patterns apply below");
        assert!(!ig.contains("ok.rs"));

        // Outside a repo nothing is ignored, like check-ignore's exit 128.
        let bare = temp_root("ignore-norepo");
        let ig = git_ignored(&bare.to_string_lossy(), [(false, "app.log")]);
        assert!(ig.is_empty());
    }

    #[test]
    fn info_exclude_matches_without_panicking() {
        // Regression: `git init` creates .git/info/exclude, and a matcher
        // rooted at .git/info (Gitignore::new's default) tripped the ignore
        // crate's under-the-root assert on the first listed entry — the
        // fs_list command never resolved and the tree skeleton spun forever.
        let root = temp_root("ignore-exclude");
        std::fs::create_dir_all(root.join(".git").join("info")).unwrap();
        std::fs::write(root.join(".git").join("info").join("exclude"), "scratch/\n").unwrap();
        std::fs::write(root.join(".gitignore"), "*.log\n").unwrap();

        let dir = root.to_string_lossy().into_owned();
        let ig = git_ignored(&dir, [(true, "scratch"), (false, "app.log"), (true, "src")]);
        assert!(ig.contains("scratch"), "info/exclude patterns apply");
        assert!(ig.contains("app.log"));
        assert!(!ig.contains("src"));
    }

    #[test]
    fn cached_matcher_reloads_when_the_gitignore_changes() {
        let root = temp_root("ignore-reload");
        std::fs::create_dir(root.join(".git")).unwrap();
        let gi = root.join(".gitignore");
        std::fs::write(&gi, "*.tmp\n").unwrap();
        let dir = root.to_string_lossy().into_owned();
        assert!(git_ignored(&dir, [(false, "a.tmp")]).contains("a.tmp"));

        // Rewrite with a mtime guaranteed to differ from the cached one, so
        // the test can't race filesystem timestamp granularity.
        std::fs::write(&gi, "*.bak\n").unwrap();
        let f = std::fs::OpenOptions::new().write(true).open(&gi).unwrap();
        f.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5)).unwrap();
        let ig = git_ignored(&dir, [(false, "a.tmp"), (false, "b.bak")]);
        assert!(!ig.contains("a.tmp"), "old rule gone after reload");
        assert!(ig.contains("b.bak"), "new rule live without restart");
    }

    #[test]
    fn local_list_reports_symlinks_and_metadata() {
        use std::os::unix::fs::symlink;
        let root = temp_root("locallist");
        std::fs::write(root.join("a.txt"), "hi").unwrap();
        std::fs::create_dir(root.join("sub")).unwrap();
        symlink(root.join("a.txt"), root.join("link")).unwrap();
        symlink(root.join("missing"), root.join("dead")).unwrap();

        let mut entries = local_list(&root.to_string_lossy()).unwrap();
        sort_entries(&mut entries, None);
        let get = |n: &str| entries.iter().find(|e| e.name == n).unwrap();

        let a = get("a.txt");
        assert!(!a.is_dir && !a.symlink);
        assert_eq!(a.size, Some(2));
        assert!(a.mtime.is_some());

        let sub = get("sub");
        assert!(sub.is_dir && sub.size.is_none() && sub.mtime.is_some());

        let link = get("link");
        assert!(link.symlink && !link.is_dir);
        assert_eq!(link.size, Some(2), "resolvable link carries the target's size");

        let dead = get("dead");
        assert!(dead.symlink && !dead.is_dir);
        assert!(dead.size.is_none() && dead.mtime.is_none(), "broken link keeps nulls");
    }
}

/// The GUI webview's client id in the tree-watch registry. Browsers get their
/// per-page clientId from the WS bridge; the webview's IPC has no client
/// notion, so it rides under this fixed key.
pub(crate) const GUI_CLIENT: &str = "__gui";

#[derive(Default)]
pub(crate) struct TreeWatch {
    // client id -> (watched root, its recursive watcher). Each client watches
    // at most one tree root at a time (the frontend re-roots by re-watching),
    // and dropping a watcher stops it. Keyed per client so one client's
    // watch/unwatch never touches another's — the GUI and every browser have
    // independent active anchors under serve-web.
    watchers: Mutex<HashMap<String, (String, notify::RecommendedWatcher)>>,
    // client id -> watcher over that client's open editor files (the
    // fs://file-changed feed). Separate from `watchers`: open buffers can
    // live outside the tree root, and re-rooting the tree must not drop them.
    file_watchers: Mutex<HashMap<String, notify::RecommendedWatcher>>,
}

/// Registry seam: register `client`'s recursive watch on `path`. Changed
/// paths are reported to `emit` as the fs://changed payload
/// `{ root, dirs }` — the parent dirs of changed paths, sorted and deduped,
/// with anything under an FS_EXCLUDED subtree dropped before it can cross
/// into a payload. Replaces only THIS client's previous watcher (one tree
/// root per client at a time).
pub(crate) fn tree_watch_for(
    state: &TreeWatch,
    client: &str,
    path: &str,
    emit: impl Fn(serde_json::Value) + Send + 'static,
) -> Result<(), String> {
    use notify::Watcher;
    let root = path.to_string();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        // notify's FSEvents backend has no exclusion API at registration, so
        // excluded subtrees are filtered here at arrival, against the shared
        // set the listings use. BTreeSet = sorted + fully deduped (the old
        // Vec::dedup only caught adjacent repeats on an unsorted batch).
        let dirs: std::collections::BTreeSet<String> = ev
            .paths
            .iter()
            .filter(|p| {
                !p.components().any(|c| c.as_os_str().to_str().is_some_and(fs_excluded))
            })
            .filter_map(|p| p.parent())
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        if !dirs.is_empty() {
            let dirs: Vec<String> = dirs.into_iter().collect();
            emit(serde_json::json!({ "root": root, "dirs": dirs }));
        }
    })
    .map_err(|e| e.to_string())?;
    watcher
        .watch(std::path::Path::new(path), notify::RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    // Insert under the lock, drop any replaced watcher after releasing it —
    // stopping a notify backend can wait on its event thread, and that thread
    // must never need this lock to finish.
    let replaced = {
        let mut g = state.watchers.lock().unwrap();
        g.insert(client.to_string(), (path.to_string(), watcher))
    };
    drop(replaced);
    Ok(())
}

/// Registry seam: watch `paths` (a client's open editor files) and report the
/// changed ones to `emit` as the fs://file-changed payload `{ paths }`. The
/// parent directories are watched (non-recursively) rather than the files
/// themselves so atomic replaces — write-temp + rename, what git and most
/// editors do — are still seen; events for untracked siblings are filtered
/// out here. Replaces only THIS client's previous file watcher; an empty
/// list just drops it.
pub(crate) fn file_watch_for(
    state: &TreeWatch,
    client: &str,
    paths: Vec<String>,
    emit: impl Fn(serde_json::Value) + Send + 'static,
) -> Result<(), String> {
    use notify::Watcher;
    if paths.is_empty() {
        let removed = { state.file_watchers.lock().unwrap().remove(client) };
        drop(removed);
        return Ok(());
    }
    // Watchers report canonicalized paths (FSEvents resolves /var → /private/
    // var and friends), so match on the canonical form but report the path
    // exactly as it was registered — that's the string the frontend's tabs
    // hold. The raw form stays in the map too, for backends that don't
    // resolve and for files canonicalize can't reach.
    let mut files: HashMap<std::path::PathBuf, String> = HashMap::new();
    for p in &paths {
        files.insert(std::path::PathBuf::from(p), p.clone());
        if let Ok(canon) = std::fs::canonicalize(p) {
            files.insert(canon, p.clone());
        }
    }
    let dirs: std::collections::HashSet<std::path::PathBuf> = files
        .keys()
        .filter_map(|p| p.parent().map(|d| d.to_path_buf()))
        .collect();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        let mut hit: Vec<String> = ev
            .paths
            .iter()
            .filter_map(|p| files.get(p).cloned())
            .collect();
        hit.dedup();
        if !hit.is_empty() {
            emit(serde_json::json!({ "paths": hit }));
        }
    })
    .map_err(|e| e.to_string())?;
    for d in &dirs {
        // Best-effort per dir: one vanished parent (file open, directory
        // deleted) must not kill the registrations for every other file.
        let _ = watcher.watch(d, notify::RecursiveMode::NonRecursive);
    }
    // Same locking discipline as tree_watch_for: insert under the lock, drop
    // any replaced watcher after releasing it.
    let replaced = {
        let mut g = state.file_watchers.lock().unwrap();
        g.insert(client.to_string(), watcher)
    };
    drop(replaced);
    Ok(())
}

/// Registry seam: `client` no longer wants its tree watched (sidebar closed
/// or anchor cleared on that client). Other clients' watchers are untouched.
pub(crate) fn tree_unwatch_for(state: &TreeWatch, client: &str) {
    let removed = { state.watchers.lock().unwrap().remove(client) };
    drop(removed);
}

/// A web client is truly gone (WS disconnect grace expired): release its
/// watchers (tree root and open files). Called from web::client_disconnected's
/// expiry path.
pub(crate) fn tree_release_client(state: &TreeWatch, client: &str) {
    tree_unwatch_for(state, client);
    let removed = { state.file_watchers.lock().unwrap().remove(client) };
    drop(removed);
    // Its git status watches go too (repos still watched by other clients
    // keep polling; only this client's stake is released).
    worktrees::git_watch_release_client(client);
}

/// The web surface is being torn down: every browser client's watcher goes;
/// the GUI webview's (if any) must survive.
pub(crate) fn tree_release_web_clients(state: &TreeWatch) {
    let dropped: Vec<_> = {
        let mut g = state.watchers.lock().unwrap();
        let keep = g.remove(GUI_CLIENT);
        let out: Vec<_> = g.drain().map(|(_, v)| v).collect();
        if let Some(k) = keep {
            g.insert(GUI_CLIENT.to_string(), k);
        }
        out
    };
    drop(dropped);
    let dropped_files: Vec<_> = {
        let mut g = state.file_watchers.lock().unwrap();
        let keep = g.remove(GUI_CLIENT);
        let out: Vec<_> = g.drain().map(|(_, v)| v).collect();
        if let Some(k) = keep {
            g.insert(GUI_CLIENT.to_string(), k);
        }
        out
    };
    drop(dropped_files);
    worktrees::git_watch_release_web_clients();
}

/// Command + WS-dispatch shared path: watch for `client`, emitting to all
/// frontends via web::emit_all (each client's tree filters by its own root).
pub(crate) fn fs_watch_for_client(
    app: tauri::AppHandle,
    state: &TreeWatch,
    client: &str,
    path: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    // Degrade on remote: no inotify/notify over SSH here, so watching is a no-op
    // and the tree refreshes manually (initial load + git-pull/refresh actions).
    // Phase 3/4 could add an SFTP-poll or remote inotify bridge if needed.
    if conn.is_some() {
        return Ok(());
    }
    tree_watch_for(state, client, &path, move |payload| {
        web::emit_all(&app, "fs://changed", payload);
    })
}

/// Watch the tree root recursively and emit the parent directories of changed
/// paths on fs://changed, so the sidebar can re-list just those. GUI webview
/// entry point; browsers reach fs_watch_for_client through web dispatch with
/// their own client id.
#[tauri::command]
fn fs_watch(
    app: tauri::AppHandle,
    state: State<'_, TreeWatch>,
    path: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    fs_watch_for_client(app, &state, GUI_CLIENT, path, conn)
}

/// Command + WS-dispatch shared path: drop `client`'s recursive tree watcher,
/// leaving every other client's alone. Mirror of fs_watch_for_client.
pub(crate) fn fs_unwatch_for_client(state: &TreeWatch, client: &str) {
    tree_unwatch_for(state, client);
}

/// Stop watching the tree root (sidebar closed or anchor cleared). GUI webview
/// entry point; browsers reach fs_unwatch_for_client through web dispatch with
/// their own client id.
#[tauri::command]
fn fs_unwatch(state: State<'_, TreeWatch>) -> Result<(), String> {
    fs_unwatch_for_client(&state, GUI_CLIENT);
    Ok(())
}

/// Command + WS-dispatch shared path: watch `client`'s open editor files,
/// emitting fs://file-changed to all frontends (each editor filters by its
/// own open tabs, like the tree filters fs://changed by its own root).
pub(crate) fn fs_watch_files_for_client(
    app: tauri::AppHandle,
    state: &TreeWatch,
    client: &str,
    paths: Vec<String>,
) -> Result<(), String> {
    file_watch_for(state, client, paths, move |payload| {
        web::emit_all(&app, "fs://file-changed", payload);
    })
}

/// Watch the editor's open local files so open buffers learn about external
/// changes (git checkout, another app) instead of autosaving over them. The
/// frontend re-sends the full set whenever a tab opens or closes; an empty
/// set drops the watcher. Remote buffers are never registered — no notify
/// over SSH, the same degrade as fs_watch. GUI webview entry point; browsers
/// reach fs_watch_files_for_client through web dispatch with their client id.
#[tauri::command]
fn fs_watch_files(
    app: tauri::AppHandle,
    state: State<'_, TreeWatch>,
    paths: Vec<String>,
) -> Result<(), String> {
    fs_watch_files_for_client(app, &state, GUI_CLIENT, paths)
}

/// Read a text file for the editor pane. Caps size and rejects non-UTF-8
/// (binary) files so the webview never tries to load a huge/garbage buffer.
#[tauri::command(async)]
fn fs_read_text(
    ssh_mgr: State<'_, ssh::SshManager>,
    path: String,
    conn: Option<SshConn>,
) -> Result<String, String> {
    if let Some(c) = &conn {
        return ssh_mgr.sftp_read_text(c, &path);
    }
    const MAX: u64 = 12 * 1024 * 1024; // 12 MB
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err("path is a directory".into());
    }
    if meta.len() > MAX {
        return Err(format!("file too large ({} bytes)", meta.len()));
    }
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    String::from_utf8(bytes).map_err(|_| "not a UTF-8 text file".into())
}

/// Write the editor buffer back to disk (autosave). Refuses to create a new
/// file or clobber a directory — the path must already be a regular file.
#[tauri::command(async)]
fn fs_write_text(
    ssh_mgr: State<'_, ssh::SshManager>,
    path: String,
    contents: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    if let Some(c) = &conn {
        return ssh_mgr.sftp_write_text(c, &path, &contents);
    }
    match std::fs::metadata(&path) {
        Ok(m) if m.is_dir() => return Err("path is a directory".into()),
        Ok(_) => {}
        Err(e) => return Err(e.to_string()),
    }
    std::fs::write(&path, contents).map_err(|e| e.to_string())
}

/// The machine-detectable "target taken" error: the frontend matches the
/// `exists:` prefix to offer replace / keep-both instead of a dead-end toast.
pub(crate) fn err_exists(name: &str) -> String {
    format!("exists: \"{name}\" already exists")
}

/// The keep-both sibling of `name` for attempt `n`: "report.txt" → "report
/// 2.txt", while directories and extensionless names get a plain "report 2".
/// A leading dot is a hidden-file marker, not an extension (".env" → ".env 2").
pub(crate) fn keep_both_name(name: &str, is_dir: bool, n: u32) -> String {
    if !is_dir {
        if let Some(dot) = name.rfind('.').filter(|&i| i > 0) {
            return format!("{} {n}{}", &name[..dot], &name[dot..]);
        }
    }
    format!("{name} {n}")
}

/// Reject paths the sidebar should never act on: a missing/odd final component,
/// or a parent that doesn't exist. Callers pass a full path whose basename is
/// the user-typed name, so this is where typos like `foo/bar` get caught.
fn check_new_path(path: &str) -> Result<std::path::PathBuf, String> {
    resolve_dest(path, false, false, false)
}

/// check_new_path plus conflict resolution for rename/copy: on an existing
/// target, `keep_both` picks the first free "name 2"-style sibling
/// (`src_is_dir` decides the suffix style), `overwrite` trashes the target,
/// and otherwise the `exists:` error asks the frontend to choose.
fn resolve_dest(
    path: &str,
    src_is_dir: bool,
    overwrite: bool,
    keep_both: bool,
) -> Result<std::path::PathBuf, String> {
    let p = std::path::PathBuf::from(path);
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("invalid name")?;
    if name.is_empty() || name == "." || name == ".." || name.contains('/') {
        return Err("invalid name".into());
    }
    let parent = p.parent().ok_or("invalid path")?;
    if !parent.is_dir() {
        return Err("parent directory does not exist".into());
    }
    if !p.exists() {
        return Ok(p);
    }
    if keep_both {
        for n in 2..1000 {
            let cand = parent.join(keep_both_name(name, src_is_dir, n));
            if !cand.exists() {
                return Ok(cand);
            }
        }
        return Err("no available name".into());
    }
    if overwrite {
        trash_guarded(&p)?;
        return Ok(p);
    }
    Err(err_exists(name))
}

/// Validate just the basename of a remote path (no local-fs parent/exists
/// checks apply to a POSIX remote path). The remote methods do the
/// existence/clobber checks over SFTP.
fn check_remote_name(path: &str) -> Result<(), String> {
    let name = path.rsplit('/').next().unwrap_or(path);
    if name.is_empty() || name == "." || name == ".." {
        return Err("invalid name".into());
    }
    Ok(())
}

/// Create an empty file or a directory for the sidebar's new-file/new-folder
/// actions. Never clobbers: an existing path is an error, not an overwrite.
#[tauri::command(async)]
fn fs_create(
    ssh_mgr: State<'_, ssh::SshManager>,
    path: String,
    is_dir: bool,
    conn: Option<SshConn>,
) -> Result<(), String> {
    if let Some(c) = &conn {
        check_remote_name(&path)?;
        return ssh_mgr.sftp_create(c, &path, is_dir);
    }
    let p = check_new_path(&path)?;
    if is_dir {
        std::fs::create_dir(&p).map_err(|e| e.to_string())
    } else {
        std::fs::File::create(&p).map(|_| ()).map_err(|e| e.to_string())
    }
}

/// EXDEV, the "invalid cross-device link" errno std::fs::rename reports when
/// source and destination live on different filesystems. 18 on macOS and Linux.
fn is_cross_device(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::CrossesDevices || e.raw_os_error() == Some(18)
}

/// Rename/move a tree entry. An existing `to` errs with `exists:` unless the
/// caller opted into `overwrite` (target is trashed first) or `keep_both`
/// (a free "name 2"-style sibling is picked). Returns `{ path }` — the
/// destination actually used, which keep_both may have changed. A move across
/// filesystems falls back to copy + delete, since rename can't cross devices.
#[tauri::command(async)]
fn fs_rename(
    ssh_mgr: State<'_, ssh::SshManager>,
    from: String,
    to: String,
    overwrite: Option<bool>,
    keep_both: Option<bool>,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    let (overwrite, keep_both) = (overwrite.unwrap_or(false), keep_both.unwrap_or(false));
    if let Some(c) = &conn {
        check_remote_name(&to)?;
        let dest = ssh_mgr.sftp_rename(c, &from, &to, overwrite, keep_both)?;
        return Ok(serde_json::json!({ "path": dest }));
    }
    let src = std::path::Path::new(&from);
    if !src.exists() {
        return Err("source no longer exists".into());
    }
    let dest = resolve_dest(&to, src.is_dir(), overwrite, keep_both)?;
    match std::fs::rename(&from, &dest) {
        Ok(()) => {}
        Err(e) if is_cross_device(&e) => {
            if let Err(ce) = copy_recursive(src, &dest) {
                // A partial copy is worse than a failed move; clear it.
                let _ = if dest.is_dir() {
                    std::fs::remove_dir_all(&dest)
                } else {
                    std::fs::remove_file(&dest)
                };
                return Err(ce.to_string());
            }
            if src.is_dir() {
                std::fs::remove_dir_all(src).map_err(|e| e.to_string())?;
            } else {
                std::fs::remove_file(src).map_err(|e| e.to_string())?;
            }
        }
        Err(e) => return Err(e.to_string()),
    }
    Ok(serde_json::json!({ "path": dest.to_string_lossy() }))
}

/// Delete via Finder so the entry lands in the Trash and stays recoverable.
/// A hard `remove_dir_all` from a sidebar click is far too easy to misfire.
#[tauri::command(async)]
fn fs_trash(
    ssh_mgr: State<'_, ssh::SshManager>,
    path: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    // Remote degrade: no macOS Trash on the host, so this is a permanent
    // `rm -rf` over exec rather than a recoverable Finder trash (see ssh.rs).
    if let Some(c) = &conn {
        return ssh_mgr.remote_trash(c, &path);
    }
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Err("path no longer exists".into());
    }
    trash_guarded(p)
}

/// Guard + trash: canonicalize (so `..` segments and symlinks can't disguise
/// a protected path), refuse the untouchables, then Finder-trash the path as
/// given (a symlink is trashed as the link, not its target).
fn trash_guarded(p: &std::path::Path) -> Result<(), String> {
    let canon = std::fs::canonicalize(p).map_err(|e| e.to_string())?;
    let home = std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .and_then(|h| std::fs::canonicalize(h).ok());
    if let Some(reason) = trash_refusal(&canon, home.as_deref()) {
        return Err(reason);
    }
    trash_local(&p.to_string_lossy())
}

/// Why trashing `canon` (already canonicalized) must be refused, or None when
/// it's safe. Purely structural: never the filesystem root, never $HOME or
/// anything above it, and nothing shallower than three components under / —
/// those are containers of everything, not tree entries.
fn trash_refusal(canon: &std::path::Path, home: Option<&std::path::Path>) -> Option<String> {
    if canon.parent().is_none() {
        return Some("refusing to delete the filesystem root".into());
    }
    if let Some(h) = home {
        // starts_with: canon is $HOME itself or an ancestor of it.
        if h.starts_with(canon) {
            return Some("refusing to delete the home directory or an ancestor of it".into());
        }
    }
    if canon.components().count() < 4 {
        return Some("refusing to delete a top-level path".into());
    }
    None
}

/// Finder-trash `path` (already guarded). Finder's `delete` is the
/// Trash-preserving deletion; POSIX file coercion needs an absolute path,
/// which the tree always supplies.
fn trash_local(path: &str) -> Result<(), String> {
    let script = format!(
        "tell application \"Finder\" to delete POSIX file \"{}\"",
        path.replace('\\', "\\\\").replace('"', "\\\"")
    );
    let out = std::process::Command::new("osascript")
        .args(["-e", &script])
        .output()
        .map_err(|e| format!("osascript failed: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Hand a file to the OS to open in whatever app owns its type. Unlike
/// `fs_reveal` this reports failure: it's an explicit user action with no
/// visible result of its own, so a silent no-op would read as a broken menu.
#[tauri::command(async)]
fn fs_open_default(path: String, conn: Option<SshConn>) -> Result<(), String> {
    // A remote path means nothing to the host's LaunchServices — there's no
    // local file to hand over. The menu hides this entry on a remote anchor;
    // this guard is for anyone calling the command directly.
    if conn.is_some() {
        return Err("not available for remote files".into());
    }
    if !std::path::Path::new(&path).exists() {
        return Err("path no longer exists".into());
    }
    // macOS routes through LaunchServices (a PDF lands in Preview unless the
    // user has said otherwise); everywhere else it's the freedesktop opener,
    // which reads the same mimeapps.list the file manager does.
    #[cfg(target_os = "macos")]
    let launcher = "open";
    #[cfg(not(target_os = "macos"))]
    let launcher = "xdg-open";
    let out = std::process::Command::new(launcher)
        .arg(&path)
        .output()
        .map_err(|e| format!("{launcher} failed: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if err.is_empty() { "no app can open this file".into() } else { err })
    }
}

/// Read the first `max` bytes of a file that's too big for fs_read_text, for
/// the editor's read-only "showing the first N MB" view. Text only: a NUL in
/// the head means binary, and the caller shows the hex view instead. The tail
/// of a truncated read can cut a multi-byte character in half, so the decode
/// is lossy — one replacement glyph at the very end beats refusing the file.
///
/// Local only. Over SFTP there's no ranged read here (sftp_read_text pulls
/// whole files), so a remote file past the cap keeps its plain error.
#[tauri::command(async)]
fn fs_read_head(
    path: String,
    max: Option<u64>,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    use std::io::Read as _;
    if conn.is_some() {
        return Err("not available for remote files".into());
    }
    const DEFAULT_MAX: u64 = 2 * 1024 * 1024; // 2 MB of a huge log is plenty to look at
    let max = max.unwrap_or(DEFAULT_MAX).min(12 * 1024 * 1024);
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err("path is a directory".into());
    }
    let mut buf = Vec::with_capacity(max as usize);
    std::io::Read::take(std::fs::File::open(&path).map_err(|e| e.to_string())?, max)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    if crate::worktrees::looks_binary(&buf) {
        return Err("not a UTF-8 text file".into());
    }
    Ok(serde_json::json!({
        "text": String::from_utf8_lossy(&buf),
        "truncated": meta.len() > buf.len() as u64,
        "size": meta.len(),
    }))
}

/// Copy a dropped file or directory into `dest_dir` (drag-in from Finder).
/// Local anchors copy on disk; remote anchors upload over SFTP. An existing
/// name in the destination errs with `exists:` unless the caller opted into
/// `overwrite` or `keep_both`, same semantics as fs_rename. Returns `{ path }`
/// — the destination actually used.
#[tauri::command(async)]
fn fs_copy_in(
    ssh_mgr: State<'_, ssh::SshManager>,
    src: String,
    dest_dir: String,
    overwrite: Option<bool>,
    keep_both: Option<bool>,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    let (overwrite, keep_both) = (overwrite.unwrap_or(false), keep_both.unwrap_or(false));
    let name = std::path::Path::new(&src)
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("invalid source name")?;
    if let Some(c) = &conn {
        let target = format!("{}/{name}", dest_dir.trim_end_matches('/'));
        check_remote_name(&target)?;
        let dest = ssh_mgr.sftp_upload(c, &src, &target, overwrite, keep_both)?;
        return Ok(serde_json::json!({ "path": dest }));
    }
    let src_path = std::path::Path::new(&src);
    if !src_path.exists() {
        return Err("source no longer exists".into());
    }
    let target =
        resolve_dest(&format!("{dest_dir}/{name}"), src_path.is_dir(), overwrite, keep_both)?;
    copy_recursive(src_path, &target).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "path": target.to_string_lossy() }))
}

/// Recursive copy for fs_copy_in. Follows symlinks — a linked directory
/// arrives as a real one — matching what a Finder drag-copy does by default.
fn copy_recursive(src: &std::path::Path, dest: &std::path::Path) -> std::io::Result<()> {
    if src.is_dir() {
        std::fs::create_dir(dest)?;
        for entry in std::fs::read_dir(src)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &dest.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        std::fs::copy(src, dest).map(|_| ())
    }
}

/// Raw bytes of a local file, for a Finder drop onto the window. Tauri's
/// drag-drop hands the webview a path, not a File object, so the read has to
/// come back through here. Returned as a raw-bytes IPC response (like
/// pty output), not a JSON number array.
/// Also the source for the editor's image/media/hex previews, which is why it
/// takes a conn: those open under whichever anchor owns the file.
#[tauri::command(async)]
fn fs_read_bytes(
    ssh_mgr: State<'_, ssh::SshManager>,
    path: String,
    conn: Option<SshConn>,
) -> Result<tauri::ipc::Response, String> {
    if let Some(c) = &conn {
        return ssh_mgr.sftp_read_bytes(c, &path).map(tauri::ipc::Response::new);
    }
    fs_read_bytes_impl(&path).map(tauri::ipc::Response::new)
}

/// Shared by the Tauri command above and the web bridge (which returns the
/// bytes base64-framed — a browser client has no raw-bytes IPC channel).
pub(crate) fn fs_read_bytes_impl(path: &str) -> Result<Vec<u8>, String> {
    const MAX: u64 = 20 * 1024 * 1024; // 20 MB — past this the message payload is absurd anyway
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        return Err("path is a directory".into());
    }
    if meta.len() > MAX {
        return Err(format!("file too large ({} bytes)", meta.len()));
    }
    std::fs::read(path).map_err(|e| e.to_string())
}

/// Reveal an entry in Finder, selected in its enclosing folder.
#[tauri::command(async)]
fn fs_reveal(path: String, conn: Option<SshConn>) -> Result<(), String> {
    // Reveal-in-Finder is only meaningful locally; on a remote anchor there's no
    // host Finder to drive, so this is a silent no-op (the frontend already
    // swallows any error on this action).
    if conn.is_some() {
        return Ok(());
    }
    if !std::path::Path::new(&path).exists() {
        return Err("path no longer exists".into());
    }
    let out = std::process::Command::new("open")
        .args(["-R", &path])
        .output()
        .map_err(|e| format!("open failed: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Fuzzy file search under `root` for the @-mention typeahead. Bounded walk
/// (skips heavy/hidden dirs, caps the number visited) so it stays snappy on
/// large trees. Returns repo-relative paths whose basename subsequence-matches
/// `query`, best matches first.
#[tauri::command(async)]
fn fs_search(
    ssh_mgr: State<'_, ssh::SshManager>,
    root: String,
    query: String,
    conn: Option<SshConn>,
) -> Result<Vec<String>, String> {
    // Remote: run ripgrep/grep/find on the host over one exec (walking SFTP
    // per-entry would be far too many round-trips). Same Vec<String> of
    // root-relative paths shape as the local walk below.
    if let Some(c) = &conn {
        return ssh_mgr.remote_search(c, &root, &query);
    }
    let root_path = std::path::PathBuf::from(&root);
    let q = query.to_lowercase();
    let mut out: Vec<(i64, String)> = Vec::new();
    let mut stack = vec![root_path.clone()];
    let mut visited = 0usize;
    while let Some(dir) = stack.pop() {
        if visited > 20000 || out.len() > 400 {
            break;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for entry in rd.flatten() {
            visited += 1;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || fs_walk_excluded(&name) {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if let Some(score) = subseq_score(&name.to_lowercase(), &q) {
                if let Ok(rel) = path.strip_prefix(&root_path) {
                    out.push((score, rel.to_string_lossy().into_owned()));
                }
            }
        }
    }
    out.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.len().cmp(&b.1.len())));
    out.truncate(30);
    Ok(out.into_iter().map(|(_, p)| p).collect())
}

// --- Project-wide content search (⌘⇧F) -------------------------------------
//
// fs_search above matches *names*; this matches *contents*. Same bounded-walk
// spirit, but gitignore-aware (batched `git check-ignore` per directory, the
// same call the tree's dimming uses) and binary-safe (NUL sniff). One compiled
// regex covers all four mode combinations — a literal query is just an escaped
// pattern — so local and remote arms can't disagree about what "a match" is.

/// Hard cap on returned matches. The reply carries `capped: true` when hit, so
/// the frontend can say "first 2000" instead of silently lying.
const CONTENT_CAP: usize = 2000;
/// Longest line (bytes) we'll ship back; minified bundles routinely have
/// megabyte lines and the panel truncates visually anyway.
const CONTENT_MAX_LINE: usize = 500;
/// Per-file size ceiling; anything bigger is skipped, not sampled.
const CONTENT_MAX_FILE: u64 = 2 * 1024 * 1024;

/// Compile the query into the one matcher both arms share. Literal queries are
/// escaped; whole-word wraps in \b; case folds via the builder.
fn content_regex(
    query: &str,
    is_regex: bool,
    case_sensitive: bool,
    whole_word: bool,
) -> Result<regex::Regex, String> {
    let mut pat = if is_regex { query.to_string() } else { regex::escape(query) };
    if whole_word {
        pat = format!(r"\b(?:{pat})\b");
    }
    regex::RegexBuilder::new(&pat)
        .case_insensitive(!case_sensitive)
        .size_limit(1 << 20)
        .build()
        .map_err(|e| format!("bad pattern: {e}"))
}

/// Match ranges as UTF-16 code-unit offsets — what the JS side's slice() and
/// highlight spans index by — never raw UTF-8 byte offsets.
fn content_ranges(re: &regex::Regex, line: &str) -> Vec<(usize, usize)> {
    re.find_iter(line)
        .take(50)
        .map(|m| {
            (line[..m.start()].encode_utf16().count(), line[..m.end()].encode_utf16().count())
        })
        .collect()
}

/// One result entry. Long lines are cut at a char boundary and the ranges
/// clipped with them, so the frontend can trust every range to be in-bounds.
fn content_entry(rel: &str, line_number: usize, line: &str, re: &regex::Regex) -> serde_json::Value {
    let mut text = line;
    if text.len() > CONTENT_MAX_LINE {
        let mut cut = CONTENT_MAX_LINE;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text = &text[..cut];
    }
    let limit = text.encode_utf16().count();
    let ranges: Vec<_> = content_ranges(re, line)
        .into_iter()
        .filter(|(s, _)| *s < limit)
        .map(|(s, e)| vec![s, e.min(limit)])
        .collect();
    serde_json::json!({
        "path": rel,
        "lineNumber": line_number,
        "lineText": text,
        "ranges": ranges,
    })
}

/// Search file *contents* under `root` for the ⌘⇧F panel. Local: a gitignore-
/// respecting walk (plus the usual heavy-dir skips) over UTF-8 text files.
/// Remote: rg/grep over one exec (ssh.rs), ranges recomputed here. Returns
/// `{ matches: [{path, lineNumber, lineText, ranges}], capped }`.
#[tauri::command(async)]
fn content_search(
    ssh_mgr: State<'_, ssh::SshManager>,
    root: String,
    query: String,
    is_regex: bool,
    case_sensitive: bool,
    whole_word: bool,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    if query.is_empty() {
        return Ok(serde_json::json!({ "matches": [], "capped": false }));
    }
    let re = content_regex(&query, is_regex, case_sensitive, whole_word)?;
    let mut matches: Vec<serde_json::Value> = Vec::new();
    let mut capped = false;

    if let Some(c) = &conn {
        // Remote hosts run their own grep/rg (a per-file SFTP read would be
        // thousands of round-trips); the shared regex re-derives the ranges.
        let hits =
            ssh_mgr.remote_content_search(c, &root, &query, is_regex, case_sensitive, whole_word)?;
        for (rel, ln, text) in hits {
            if matches.len() >= CONTENT_CAP {
                capped = true;
                break;
            }
            matches.push(content_entry(&rel, ln, &text, &re));
        }
        return Ok(serde_json::json!({ "matches": matches, "capped": capped }));
    }

    let root_path = std::path::PathBuf::from(&root);
    let mut stack = vec![root_path.clone()];
    let mut visited = 0usize;
    'walk: while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        // Collect the dir first so gitignore checks batch into one matcher
        // pass (the same shape fs_list uses for tree dimming).
        let entries: Vec<(bool, String)> = rd
            .flatten()
            .map(|e| (e.path().is_dir(), e.file_name().to_string_lossy().into_owned()))
            .filter(|(_, n)| !n.starts_with('.') && !fs_walk_excluded(n))
            .collect();
        let ignored =
            git_ignored(&dir.to_string_lossy(), entries.iter().map(|(d, n)| (*d, n.as_str())));
        for (is_dir, name) in entries {
            if ignored.contains(&name) {
                continue;
            }
            visited += 1;
            if visited > 50_000 || matches.len() >= CONTENT_CAP {
                capped = true;
                break 'walk;
            }
            let path = dir.join(&name);
            if is_dir {
                stack.push(path);
                continue;
            }
            // Binaries and non-UTF-8 files are skipped, not lossy-decoded —
            // a range into replacement characters would misalign highlights.
            let Ok(meta) = path.metadata() else { continue };
            if meta.len() > CONTENT_MAX_FILE {
                continue;
            }
            let Ok(bytes) = std::fs::read(&path) else { continue };
            if bytes[..bytes.len().min(8192)].contains(&0) {
                continue;
            }
            let Ok(text) = String::from_utf8(bytes) else { continue };
            let Ok(rel) = path.strip_prefix(&root_path) else { continue };
            let rel = rel.to_string_lossy();
            for (i, line) in text.lines().enumerate() {
                if !re.is_match(line) {
                    continue;
                }
                if matches.len() >= CONTENT_CAP {
                    capped = true;
                    break 'walk;
                }
                matches.push(content_entry(&rel, i + 1, line, &re));
            }
        }
    }
    Ok(serde_json::json!({ "matches": matches, "capped": capped }))
}

/// Subsequence match with a small bonus for a contiguous/prefix hit. None if no
/// match; an empty query matches everything with score 0.
fn subseq_score(hay: &str, needle: &str) -> Option<i64> {
    if needle.is_empty() {
        return Some(0);
    }
    if let Some(pos) = hay.find(needle) {
        return Some(1000 - pos as i64); // contiguous hit ranks highest
    }
    let mut ni = needle.chars();
    let mut want = ni.next();
    let mut hits = 0i64;
    for c in hay.chars() {
        if Some(c) == want {
            hits += 1;
            want = ni.next();
            if want.is_none() {
                return Some(hits);
            }
        }
    }
    None
}

// --- Claude Code session history (~/.claude/projects) ----------------------
//
// These read the CLI's own on-disk transcripts, which live in the HOME of
// whichever host ran the session. An SSH anchor's sessions are therefore on
// the *remote* host, so both commands take a `conn` and grow a remote arm —
// without it, resuming a remote session showed an indicator and no history.
//
// Note this is only needed for sessions term.hut didn't start. Agents it did
// start replay from their own out.ndjson (see agents.rs), which is richer.

/// Title + cwd for one session, from the head of its transcript plus the title
/// records picked out of the whole of it.
///
/// The head carries the cwd and the opening prompt. The names the CLI actually
/// knows the session by are out-of-band records appended at the moment they're
/// set — `/rename` writes `{"type":"custom-title","customTitle":…}` and the
/// CLI's own auto-namer writes `ai-title` — so they sit wherever in the file
/// the rename happened, never in the head. Renaming appends again rather than
/// rewriting, so the last record of each type wins, the order the CLI folds
/// them in, and a name the user chose beats one the CLI generated.
fn parse_session_head(
    id: &str,
    mtime: u64,
    head: &str,
    titles: &str,
) -> Option<serde_json::Value> {
    let (mut prompt, mut cwd) = (None::<String>, None::<String>);
    for line in head.lines().take(40) {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        if cwd.is_none() {
            cwd = v.get("cwd").and_then(|c| c.as_str()).map(String::from);
        }
        if prompt.is_none() && v.get("type").and_then(|t| t.as_str()) == Some("user") {
            if let Some(text) = v.pointer("/message/content").and_then(|c| c.as_str()) {
                prompt = Some(text.chars().take(90).collect());
            }
        }
        if prompt.is_some() && cwd.is_some() {
            break;
        }
    }
    let (mut custom, mut ai) = (None::<String>, None::<String>);
    for line in titles.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let field = match v.get("type").and_then(|t| t.as_str()) {
            Some("custom-title") => "customTitle",
            Some("ai-title") => "aiTitle",
            _ => continue,
        };
        // An empty name is the CLI clearing one; leave the earlier value alone
        // rather than letting it null out the record before it.
        let Some(name) = v.get(field).and_then(|t| t.as_str()).filter(|t| !t.is_empty()) else {
            continue;
        };
        let slot = if field == "customTitle" { &mut custom } else { &mut ai };
        *slot = Some(name.chars().take(90).collect::<String>());
    }
    Some(serde_json::json!({
        "id": id,
        "title": custom.or(ai).or(prompt)?,
        "cwd": cwd,
        "mtime": mtime,
    }))
}

/// True for the out-of-band title lines, by the same cheap text match the CLI
/// itself uses before it bothers parsing.
fn is_title_record(line: &str) -> bool {
    line.contains(r#""type":"custom-title""#) || line.contains(r#""type":"ai-title""#)
}

/// A session id only ever reaches a remote shell inside a path; keep it to the
/// shape the CLI actually mints.
fn check_session_id(id: &str) -> Result<(), String> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if ok { Ok(()) } else { Err("bad session id".into()) }
}

/// Recent Claude Code sessions from ~/.claude/projects/*/*.jsonl, on the
/// anchor's host.
#[tauri::command(async)]
fn sessions_list(
    ssh_mgr: State<'_, ssh::SshManager>,
    conn: Option<SshConn>,
) -> Result<Vec<serde_json::Value>, String> {
    use std::io::BufRead;
    if let Some(c) = conn {
        // The 40 most recent transcripts, each cut down to the head we parse
        // plus its title records, in one round trip. Records are framed so one
        // file's head can't be mistaken for the next's. The title grep runs
        // remotely, so scanning whole transcripts costs nothing on the wire.
        let script = r#"root="$HOME/.claude/projects"
[ -d "$root" ] || exit 0
ls -t "$root"/*/*.jsonl 2>/dev/null | head -n 40 | while IFS= read -r f; do
  [ -f "$f" ] || continue
  id=$(basename "$f" .jsonl)
  mt=$(stat -f %m "$f" 2>/dev/null || stat -c %Y "$f" 2>/dev/null || echo 0)
  printf 'HUT_SESS %s %s\n' "$id" "$mt"
  head -c 262144 "$f" | head -n 40
  printf '\nHUT_TAIL\n'
  grep -a -E '"type":"(custom-title|ai-title)"' "$f" 2>/dev/null | tail -n 8
  printf '\nHUT_END\n'
done
"#;
        let (out, _, _) = ssh_mgr.exec(&c, script)?;
        let mut sessions = vec![];
        let mut cur: Option<(String, u64, String, String)> = None;
        let mut in_tail = false;
        for line in out.lines() {
            if let Some(rest) = line.strip_prefix("HUT_SESS ") {
                let mut it = rest.splitn(2, ' ');
                let id = it.next().unwrap_or("").to_string();
                let mt = it.next().unwrap_or("0").trim().parse().unwrap_or(0);
                cur = Some((id, mt, String::new(), String::new()));
                in_tail = false;
            } else if line == "HUT_TAIL" {
                in_tail = true;
            } else if line == "HUT_END" {
                in_tail = false;
                if let Some((id, mt, head, tail)) = cur.take() {
                    if let Some(v) = parse_session_head(&id, mt, &head, &tail) {
                        sessions.push(v);
                    }
                }
            } else if let Some((_, _, head, tail)) = cur.as_mut() {
                let buf = if in_tail { tail } else { head };
                buf.push_str(line);
                buf.push('\n');
            }
        }
        sessions.sort_by_key(|s| std::cmp::Reverse(s["mtime"].as_u64().unwrap_or(0)));
        sessions.truncate(40);
        return Ok(sessions);
    }

    let home = std::env::var("HOME").map_err(|e| e.to_string())?;
    let root = std::path::PathBuf::from(home).join(".claude/projects");
    let mut sessions = vec![];
    for proj in std::fs::read_dir(&root).map_err(|e| e.to_string())?.flatten() {
        let Ok(files) = std::fs::read_dir(proj.path()) else { continue };
        for f in files.flatten() {
            let p = f.path();
            if p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(meta) = f.metadata() else { continue };
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let Ok(file) = std::fs::File::open(&p) else { continue };
            // One pass: the first 40 lines are the head, and the title records
            // are plucked out of the whole file, since a rename lands wherever
            // it happened. Matching lines are a handful at most.
            let (mut head, mut titles) = (String::new(), String::new());
            for (i, line) in std::io::BufReader::new(file).lines().map_while(Result::ok).enumerate()
            {
                if i < 40 {
                    head.push_str(&line);
                    head.push('\n');
                }
                if is_title_record(&line) {
                    titles.push_str(&line);
                    titles.push('\n');
                }
            }
            let id = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            if let Some(v) = parse_session_head(&id, mtime, &head, &titles) {
                sessions.push(v);
            }
        }
    }
    sessions.sort_by_key(|s| std::cmp::Reverse(s["mtime"].as_u64().unwrap_or(0)));
    sessions.truncate(40);
    Ok(sessions)
}

/// Delete every Claude Code transcript under ~/.claude/projects on the anchor's
/// host, and report how many files went. This is the CLI's own history, not just
/// ours — irreversible, and it takes `claude --resume` with it — so the UI puts a
/// two-step confirm in front of it.
#[tauri::command(async)]
fn sessions_clear(
    ssh_mgr: State<'_, ssh::SshManager>,
    conn: Option<SshConn>,
) -> Result<usize, String> {
    if let Some(c) = conn {
        let script = r#"root="$HOME/.claude/projects"
[ -d "$root" ] || { echo 0; exit 0; }
n=0
for f in "$root"/*/*.jsonl; do
  [ -f "$f" ] || continue
  rm -f "$f" && n=$((n+1))
done
echo "$n"
"#;
        let (out, _, _) = ssh_mgr.exec(&c, script)?;
        return Ok(out.trim().parse().unwrap_or(0));
    }

    let home = std::env::var("HOME").map_err(|e| e.to_string())?;
    let root = std::path::PathBuf::from(home).join(".claude/projects");
    if !root.is_dir() {
        return Ok(0);
    }
    let mut n = 0;
    for proj in std::fs::read_dir(&root).map_err(|e| e.to_string())?.flatten() {
        let Ok(files) = std::fs::read_dir(proj.path()) else { continue };
        for f in files.flatten() {
            let p = f.path();
            if p.extension().and_then(|e| e.to_str()) == Some("jsonl")
                && std::fs::remove_file(&p).is_ok()
            {
                n += 1;
            }
        }
    }
    Ok(n)
}

/// Delete one Claude Code transcript (<id>.jsonl under ~/.claude/projects) on
/// the anchor's host. Same reach as sessions_clear — this is the CLI's own
/// history, so `claude --resume` loses the session too — scoped to a single
/// file; the UI puts an inline confirm in front of it. Returns whether a file
/// was actually removed.
#[tauri::command(async)]
fn session_delete(
    ssh_mgr: State<'_, ssh::SshManager>,
    id: String,
    conn: Option<SshConn>,
) -> Result<bool, String> {
    check_session_id(&id)?;
    if let Some(c) = conn {
        // The id is path-safe by check_session_id (alphanumeric plus - and _),
        // so interpolating it into the script cannot escape the glob.
        let script = format!(
            r#"n=0
for p in "$HOME/.claude/projects"/*/{id}.jsonl; do
  [ -f "$p" ] || continue
  rm -f "$p" && n=$((n+1))
done
echo "$n"
"#
        );
        let (out, _, _) = ssh_mgr.exec(&c, &script)?;
        return Ok(out.trim().parse::<usize>().unwrap_or(0) > 0);
    }

    let home = std::env::var("HOME").map_err(|e| e.to_string())?;
    let root = std::path::PathBuf::from(home).join(".claude/projects");
    if !root.is_dir() {
        return Ok(false);
    }
    let mut removed = false;
    for proj in std::fs::read_dir(&root).map_err(|e| e.to_string())?.flatten() {
        let cand = proj.path().join(format!("{id}.jsonl"));
        if cand.is_file() && std::fs::remove_file(&cand).is_ok() {
            removed = true;
        }
    }
    Ok(removed)
}

/// Ordered user/assistant turns of a transcript, as { role, content } (content
/// is the raw message content — string or block array). Non-conversation
/// records (queue-operation, attachment, file-history-*, ai-title, system, …)
/// and sidechain/subagent turns are dropped; the payload is capped to the most
/// recent turns.
/// Cap on how much of a transcript file is read back for resume. Huge sessions
/// (multi-hundred-MB jsonl with embedded tool payloads) otherwise cross IPC as
/// one blob and stall the webview; the tail is what resume needs. A cut that
/// lands mid-line is harmless — parse_transcript skips unparseable lines.
const TRANSCRIPT_BYTE_CAP: u64 = 4 * 1024 * 1024;

fn parse_transcript(text: &str) -> Vec<serde_json::Value> {
    let mut turns: Vec<serde_json::Value> = Vec::new();
    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let t = v.get("type").and_then(|t| t.as_str());
        if t != Some("user") && t != Some("assistant") {
            continue;
        }
        // Keep the main thread only — drop subagent/sidechain turns.
        if v.get("isSidechain").and_then(|b| b.as_bool()) == Some(true) {
            continue;
        }
        let role = v
            .pointer("/message/role")
            .and_then(|r| r.as_str())
            .unwrap_or(t.unwrap());
        let Some(content) = v.pointer("/message/content") else { continue };
        // The record's uuid rides along: it is the rewind target for that turn
        // (rewind_files wants the user message's uuid — protocol notes §5),
        // and fork-and-rewind truncates the replayed transcript at it.
        turns.push(serde_json::json!({
            "role": role,
            "content": content,
            "uuid": v.get("uuid").cloned().unwrap_or(serde_json::Value::Null),
        }));
    }
    const MAX: usize = 400;
    if turns.len() > MAX {
        turns.drain(0..turns.len() - MAX);
    }
    turns
}

/// Prior transcript for a session id, so resume can show where we left off.
/// (`claude --resume` restores context server-side but never re-emits the
/// history to stdout, so we read it from disk — on the anchor's host.)
#[tauri::command(async)]
fn session_transcript(
    ssh_mgr: State<'_, ssh::SshManager>,
    id: String,
    conn: Option<SshConn>,
) -> Result<Vec<serde_json::Value>, String> {
    check_session_id(&id)?;
    if let Some(c) = conn {
        let script = format!(
            r#"for p in "$HOME/.claude/projects"/*/{id}.jsonl; do
  [ -f "$p" ] && exec tail -c {TRANSCRIPT_BYTE_CAP} "$p"
done
echo "session transcript not found" >&2
exit 1
"#
        );
        let (out, err, code) = ssh_mgr.exec(&c, &script)?;
        if code != 0 {
            return Err(if err.trim().is_empty() {
                "session transcript not found".into()
            } else {
                err.trim().to_string()
            });
        }
        return Ok(parse_transcript(&out));
    }

    let home = std::env::var("HOME").map_err(|e| e.to_string())?;
    let root = std::path::PathBuf::from(home).join(".claude/projects");
    // The file is <id>.jsonl under one of the project dirs.
    let mut path = None;
    for proj in std::fs::read_dir(&root).map_err(|e| e.to_string())?.flatten() {
        let cand = proj.path().join(format!("{id}.jsonl"));
        if cand.is_file() {
            path = Some(cand);
            break;
        }
    }
    let Some(path) = path else { return Err("session transcript not found".into()) };
    let text = {
        use std::io::{Read, Seek, SeekFrom};
        let mut f = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        let len = f.metadata().map_err(|e| e.to_string())?.len();
        if len > TRANSCRIPT_BYTE_CAP {
            f.seek(SeekFrom::End(-(TRANSCRIPT_BYTE_CAP as i64)))
                .map_err(|e| e.to_string())?;
        }
        let mut buf = Vec::with_capacity(len.min(TRANSCRIPT_BYTE_CAP) as usize);
        f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        String::from_utf8_lossy(&buf).into_owned()
    };
    Ok(parse_transcript(&text))
}

/// Other running `claude` processes (background/external sessions).
#[tauri::command(async)]
fn claude_processes() -> Result<Vec<serde_json::Value>, String> {
    let out = std::process::Command::new("ps")
        .args(["-axo", "pid=,command="])
        .output()
        .map_err(|e| e.to_string())?;
    let mine = std::process::id();
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let l = l.trim();
            let (pid, cmd) = l.split_once(' ')?;
            let exe = cmd.split_whitespace().next()?;
            let is_claude = exe == "claude" || exe.ends_with("/claude");
            let pid: u32 = pid.trim().parse().ok()?;
            (is_claude && pid != mine).then(|| {
                serde_json::json!({"pid": pid, "command": cmd.chars().take(120).collect::<String>()})
            })
        })
        .collect())
}

/// The macOS menu bar. Replacing the default menu is what gets "Settings… ⌘,"
/// into the term.hut application menu, where macOS users look for it — the item
/// emits `menu://settings` and the frontend opens the modal (ui/src/main.js).
///
/// Everything else here is the standard set. It has to be spelled out because
/// setting a custom menu replaces the default wholesale, and the webview's
/// copy/paste/select-all depend on the Edit menu's items existing to carry
/// their accelerators.
#[cfg(target_os = "macos")]
fn install_menu(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{AboutMetadata, MenuBuilder, MenuItemBuilder, SubmenuBuilder};

    let settings = MenuItemBuilder::new("Settings…")
        .id("settings")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;
    let check_updates = MenuItemBuilder::new("Check for Updates…")
        .id("check-updates")
        .build(app)?;
    let app_menu = SubmenuBuilder::new(app, "term.hut")
        .about(Some(AboutMetadata::default()))
        .item(&check_updates)
        .separator()
        .item(&settings)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .fullscreen()
        .separator()
        .close_window()
        .build()?;
    let menu = MenuBuilder::new(app)
        .items(&[&app_menu, &edit_menu, &window_menu])
        .build()?;
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| {
        if event.id() == "settings" {
            web::emit_all(app, "menu://settings", ());
        } else if event.id() == "check-updates" {
            spawn_manual_update_check(app);
        }
    });
    Ok(())
}

/// Let the HTML preview read the assets sitting next to a page it just opened.
/// The frontend calls this with the file's own directory and nothing else; see
/// assets.rs for why the scheme refuses everything it wasn't pointed at.
#[tauri::command]
fn asset_grant_dir(dir: String) {
    assets::grant(&dir);
}

// --- userfont: scheme helpers ---

fn empty_response(status: u16) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder().status(status).body(Vec::new()).expect("static response")
}

/// Font file names carry spaces and the odd non-ASCII character, so the UI
/// percent-encodes the path it puts in the url. Decode it back before matching
/// against the index.
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok();
            if let Some(byte) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// --- Opening files from outside the app ------------------------------------
// Info.plist declares term.hut as a handler for text, source and (as a
// non-default viewer) every other file type, so files arrive from Finder's
// Open With / double-click, from `open -a term.hut`, and from `th <path>`.
//
// All three land here rather than in the frontend directly, because the
// frontend may not exist yet: a cold Finder launch delivers the file before
// the webview has loaded, let alone registered a listener. So an arriving path
// is *queued*, and the notification is only a nudge — the frontend drains the
// queue with `take_pending_opens`, both at startup and on every `file://open`.
// A nudge that lands before the listener exists is therefore harmless (startup
// drains it), and one that lands twice is harmless too (the queue is empty the
// second time).

/// Paths handed to us from outside, waiting for a frontend to claim them.
#[derive(Default)]
struct PendingOpen(Mutex<Vec<serde_json::Value>>);

/// Where the sidebar should be anchored to show `path` in context: the nearest
/// enclosing git repo, falling back to the containing directory (or the
/// directory itself). A file on the Desktop anchors the Desktop; a file 6
/// levels into a repo anchors the repo, which is what makes the tree, chat and
/// LSP line up with the file the user just opened.
fn anchor_for(path: &std::path::Path) -> std::path::PathBuf {
    let dir = if path.is_dir() { path } else { path.parent().unwrap_or(path) };
    repo_root_of(dir).unwrap_or_else(|| dir.to_path_buf())
}

/// Queue paths for the frontend, put a window on screen, and nudge it.
/// Silently drops anything that doesn't exist — a stray argv token (macOS
/// hands GUI launches a `-psn_0_…`) is not a file, and neither is a typo.
fn queue_opens(app: &tauri::AppHandle, paths: Vec<String>) {
    let items: Vec<serde_json::Value> = paths
        .iter()
        .map(std::path::Path::new)
        .filter(|p| p.exists())
        // `th ./src/main.rs` must reach the frontend spelled the way the tree
        // would have spelled it, or it opens a second tab for a file that's
        // already in front and anchors a second copy of the same workspace.
        .map(anchors::lexical_abs)
        .map(|p| {
            serde_json::json!({
                "path": p.to_string_lossy(),
                "isDir": p.is_dir(),
                "anchor": anchor_for(&p).to_string_lossy(),
            })
        })
        .collect();
    if items.is_empty() {
        return;
    }
    if let Some(state) = app.try_state::<PendingOpen>() {
        state.0.lock().unwrap().extend(items);
    }
    create_main_window(app);
    let _ = app.emit("file://open", ());
}

/// Drain the queue. Deliberately GUI-only (not `web::emit_all` / not exposed to
/// browser clients): these are paths on *this* machine, delivered by this
/// machine's Finder, and a browser tab across the LAN claiming them would both
/// steal them from the webview and ask for a file its own user never opened.
#[tauri::command]
fn take_pending_opens(state: State<PendingOpen>) -> Vec<serde_json::Value> {
    std::mem::take(&mut *state.0.lock().unwrap())
}

/// Create (or focus) the main window. Built on demand from the `create: false`
/// entry in tauri.conf.json so `th web` can run headless with the same
/// binary, and so a GUI launch while a headless server runs just adds a
/// window to it.
/// The GUI's door into peer routing.
///
/// `invoke` in a Tauri webview calls a registered command directly, which is
/// the *only* path in the app that does not pass through `web::dispatch` — and
/// dispatch is where a `conn: {kind:"peer"}` frame is intercepted and forwarded
/// (see its KEYSTONE note). So without this, every command that takes a `conn`
/// would try to deserialize a peer conn as an `SshConn` and fail, and paired
/// devices would work from a browser client but not from the app itself.
///
/// The frontend routes exactly the peer-shaped calls here (ui/src/tauri.js), so
/// the local and SSH paths keep going straight to their commands with no extra
/// hop. `client` is a constant because it only labels *local* work, and a frame
/// that reaches this function is by definition not going to be run locally.
#[tauri::command(async)]
async fn peer_invoke(
    app: tauri::AppHandle,
    cmd: String,
    args: serde_json::Value,
) -> Result<serde_json::Value, String> {
    web::dispatch::dispatch(&app, "gui", &cmd, args).await
}

fn create_main_window(app: &tauri::AppHandle) {
    use tauri_plugin_window_state::{StateFlags, WindowExt};
    // Every path that puts a GUI on screen funnels through here — including a
    // `th web`-first process that gains its window later via the
    // single-instance callback — so the update watcher starts here, not in
    // setup. Once per process: the swap keeps close-and-reopen from stacking
    // polling loops.
    #[cfg(target_os = "macos")]
    {
        use std::sync::atomic::AtomicBool;
        static UPDATE_WATCH_STARTED: AtomicBool = AtomicBool::new(false);
        if !UPDATE_WATCH_STARTED.swap(true, Ordering::SeqCst) {
            spawn_update_watch(app);
        }
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    #[cfg_attr(target_os = "macos", allow(unused_mut))]
    let mut config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .expect("main window missing from tauri.conf.json")
        .clone();
    // The window entry in tauri.conf.json describes the macOS chrome: an
    // overlay titlebar with the traffic lights floated into the app's own bar
    // (`titleBarStyle: Overlay`, `hiddenTitle`, `trafficLightPosition`). All
    // three keys are macOS-only, so everywhere else Tauri fell back to a fully
    // decorated window and the desktop drew its own titlebar ABOVE ours —
    // two stacked bars, and the app's bar still holding the empty 5.375rem
    // strip it reserves for traffic lights that do not exist there.
    //
    // Undecorated is the honest translation of that design: the app's titlebar
    // IS the titlebar, exactly as on macOS, and ui/ draws its own
    // minimize/maximize/close on the right (html.csd, #win-controls). tao
    // keeps an undecorated GTK window resizable by hit-testing a 5px border
    // itself, so nothing is lost by dropping the frame.
    #[cfg(not(target_os = "macos"))]
    {
        config.decorations = false;
        // The configured title is empty because macOS hides it (`hiddenTitle`)
        // and our own bar says where you are. Off macOS the title is what the
        // window shows in the taskbar, the window switcher and the desktop's
        // window list, and an entry with no name there is just a blank row.
        config.title = "term.hut".into();
    }
    // Become a regular app (menu bar, dock icon, ⌘-tab) BEFORE the window
    // exists. This process may be a launchd-spawned `th web` daemon checked
    // in as a UIElement, gaining its GUI through the single-instance handoff;
    // transforming only after the build left the window owned by an accessory
    // process — created, but never on screen as far as the user could tell.
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    match tauri::WebviewWindowBuilder::from_config(app, &config).and_then(|b| b.build()) {
        Ok(w) => {
            // Everything except DECORATIONS. Whether this window has a frame
            // is a per-platform decision made just above, not a preference to
            // remember: the plugin saved `decorated: true` from every Linux
            // session before this change, and restoring it here would put the
            // desktop's titlebar straight back above ours on the first launch
            // after upgrading. macOS is decorated either way, so it loses
            // nothing.
            let _ = w.restore_state(StateFlags::all() - StateFlags::DECORATIONS);
            // In the handoff case macOS activated the process the user
            // double-clicked — which forwarded here and exited. Nothing else
            // will ever raise this window, so do it explicitly.
            let _ = w.show();
            let _ = w.set_focus();
            // If this process is also serving `th web`, record that a GUI now
            // lives here so `th web stop` never SIGTERMs it.
            web::refresh_state_file(app);
        }
        Err(e) => eprintln!("window create failed: {e}"),
    }
}

// In-place updates: poll the endpoint in tauri.conf.json (a Cloudflare
// redirect onto the public GitHub mirror) at launch and then twice a day, so
// sessions that stay open for weeks still hear about new builds. Background
// finds are passive — recorded in UpdateAvailable and emitted as
// update://available for the titlebar pill (ui/src/update.js) — and their
// failure paths are silent eprintlns, because an off-network machine must not
// see error dialogs. Only the explicit "Check for Updates…" menu item
// answers every outcome with a dialog.

/// Newest version a check has seen, kept so a webview that loads (or reloads)
/// after the check already fired can still seed its pill via `update_status`.
#[derive(Default)]
struct UpdateAvailable(Mutex<Option<String>>);

#[cfg(target_os = "macos")]
async fn fetch_update(
    app: &tauri::AppHandle,
) -> Result<Option<tauri_plugin_updater::Update>, String> {
    use tauri_plugin_updater::UpdaterExt;
    let updater = app.updater().map_err(|e| e.to_string())?;
    updater.check().await.map_err(|e| e.to_string())
}

/// Note a discovered version and tell the webview. Idempotent — the periodic
/// loop re-reports the same version every cycle and the pill just re-renders.
#[cfg(target_os = "macos")]
fn record_available(app: &tauri::AppHandle, version: &str) {
    let state: State<UpdateAvailable> = app.state();
    *state.0.lock().unwrap() = Some(version.to_string());
    web::emit_all(app, "update://available", serde_json::json!({ "version": version }));
}

#[cfg(target_os = "macos")]
fn spawn_update_watch(app: &tauri::AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            match fetch_update(&app).await {
                Ok(Some(update)) => record_available(&app, &update.version),
                Ok(None) => {}
                Err(e) => eprintln!("update check: {e}"),
            }
            tokio::time::sleep(std::time::Duration::from_secs(12 * 60 * 60)).await;
        }
    });
}

/// The explicit path ("Check for Updates…" in the app menu, or the
/// `update_check` command). Unlike the background watcher, silence here would
/// read as a broken menu item, so up-to-date and failure get dialogs too.
#[cfg(target_os = "macos")]
fn spawn_manual_update_check(app: &tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let update = match fetch_update(&app).await {
            Ok(Some(update)) => update,
            Ok(None) => {
                app.dialog()
                    .message(format!(
                        "term.hut {} is the latest version.",
                        app.package_info().version
                    ))
                    .title("You're up to date")
                    .show(|_| {});
                return;
            }
            Err(e) => {
                app.dialog()
                    .message(format!("Couldn't check for updates: {e}"))
                    .title("Update check failed")
                    .show(|_| {});
                return;
            }
        };
        // Keep the pill in sync even if the user picks Later here.
        record_available(&app, &update.version);
        // The dialog callback fires on the main thread; bridge it back into
        // this task instead of blocking a runtime worker on blocking_show().
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.dialog()
            .message(format!(
                "term.hut {} is available (you have {}).",
                update.version, update.current_version
            ))
            .title("Update available")
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Install & Relaunch".into(),
                "Later".into(),
            ))
            .show(move |install| {
                let _ = tx.send(install);
            });
        if !rx.await.unwrap_or(false) {
            return;
        }
        if let Err(e) = update.download_and_install(|_, _| {}, || {}).await {
            eprintln!("update install: {e}");
            return;
        }
        app.restart();
    });
}

/// Manual check for any frontend surface. Fire-and-forget: every outcome
/// arrives as a native dialog, so there's nothing to return.
#[tauri::command]
fn update_check(app: tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    spawn_manual_update_check(&app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

/// Seed for the titlebar pill after a webview (re)load.
#[tauri::command]
fn update_status(state: State<UpdateAvailable>) -> Option<String> {
    state.0.lock().unwrap().clone()
}

/// The pill's click: re-fetch (the Update handle isn't kept across events),
/// swap the .app, relaunch. An error returns to the pill, which resets.
#[tauri::command]
async fn update_install(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let update = fetch_update(&app)
            .await?
            .ok_or_else(|| "no update available".to_string())?;
        update
            .download_and_install(|_, _| {}, || {})
            .await
            .map_err(|e| e.to_string())?;
        app.restart()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("in-app updates are macOS-only".into())
    }
}

fn main() {
    // Trampoline re-invocation for pane spawns (see disclaim.rs). Must be
    // first: everything below is dead weight on a path that runs per pane,
    // and cli::parse would read `__disclaim` as a file to open.
    disclaim::maybe_exec_trampoline();

    // rustls 0.23 picks a crypto backend automatically only when exactly one is
    // compiled in. Ours has two — `aws-lc-rs` from russh, `ring` pulled in via
    // rustls-webpki by reqwest's chain under tauri-plugin-updater — so it
    // refuses to choose and every bare `ServerConfig::builder()` panics. That
    // made `th web --tls-cert/--tls-key` a hard crash. Pin the backend russh
    // already uses. `peer::tls` builds its configs with an explicit provider and
    // never depended on this; axum-server's `RustlsConfig::from_pem_file` does.
    // Ignoring the error is correct: it only fails if something already
    // installed a default, which is the state we wanted anyway.
    let _ = tokio_rustls::rustls::crypto::aws_lc_rs::default_provider().install_default();

    let launch = cli::parse();
    let serve_opts = match &launch {
        cli::Launch::Serve(opts) => Some(opts.clone()),
        cli::Launch::Gui => None,
    };

    let builder = tauri::Builder::default();

    // Must be first: a second `th web`/GUI launch lands its argv here and the
    // running instance absorbs it (open a window / start the server) instead of
    // booting a second app. That handoff is what makes the `th` CLI work at
    // all — it ships one binary that is both the GUI and the server, and the
    // second invocation is a message to the first.
    //
    // Release builds only. The lock is keyed on the bundle identifier, so in a
    // debug build it would mean `cargo tauri dev` gets swallowed by whatever
    // term.hut is already installed and running — you'd wait out a compile and
    // then be handed the old app's window. A dev build is meant to run beside
    // the real one, so it opts out.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
        if argv.iter().any(|a| a == "web") {
            if !web::is_serving(app) {
                // Re-parse the forwarded argv into WebOpts-equivalent
                // defaults; forwarded flags beyond defaults are best-effort.
                let opts = cli::WebOpts::default_for_forwarded(&argv);
                if let Err(e) = web::start(app.clone(), opts.clone()) {
                    eprintln!("th web: {e}");
                } else {
                    workspace::init(app.clone(), &opts);
                    // Paired devices find each other over mDNS, and `init`
                    // only starts it when sync is on. Serving without it means
                    // a peer listener nobody can locate. Gated with the rest of
                    // pairing: `th web` serves HTTP either way.
                    if crate::peer::gate::enabled() {
                        workspace::start_device_presence(&app.clone(), &opts);
                    }
                }
            }
        } else {
            create_main_window(app);
            // `th somefile.rs` while the app is already running: the second
            // process forwards its argv here and exits, so this is the only
            // place that launch's paths are ever seen.
            // Relative paths belong to *that* process's cwd, not ours.
            queue_opens(app, cli::launch_paths_from(&argv[1..], std::path::Path::new(&cwd)));
        }
    }));

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        // Hands http(s) links to the default browser. The webview itself
        // ignores target=_blank / window.open, so without this plugin a link
        // click is a silent no-op; the capability file scopes it to http(s).
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Persist + restore the window's size and position across restarts.
        .plugin(tauri_plugin_window_state::Builder::default().build())
        // Serves the user's own installed font files to the webview, which can't
        // see ~/Library/Fonts as system fonts (see fonts.rs). Only paths the
        // font index actually found are served, so this reads nothing else.
        // Serves a previewed HTML page's own assets to its sandboxed iframe.
        // Only directories the editor granted are readable (assets.rs), so
        // this is a page reading its siblings, not the webview reading a disk.
        .register_uri_scheme_protocol("hutasset", |_ctx, request| {
            let path = percent_decode(request.uri().path());
            let body = if assets::is_granted(&path) { std::fs::read(&path).ok() } else { None };
            match body {
                Some(bytes) => tauri::http::Response::builder()
                    .header("Content-Type", assets::mime_for(&path))
                    // A page being edited changes under the preview; never
                    // hand back a stale asset.
                    .header("Cache-Control", "no-store")
                    .header("Access-Control-Allow-Origin", "*")
                    .body(bytes)
                    .unwrap_or_else(|_| empty_response(500)),
                None => empty_response(404),
            }
        })
        .register_uri_scheme_protocol("userfont", |_ctx, request| {
            // userfont://localhost/Users/me/Library/Fonts/X.ttf — the url path is
            // already the absolute path, so it needs decoding, not joining.
            let path = percent_decode(request.uri().path());
            let body = if fonts::is_indexed(&path) {
                std::fs::read(&path).ok()
            } else {
                None
            };
            match body {
                Some(bytes) => tauri::http::Response::builder()
                    .header("Content-Type", "font/ttf")
                    // Same file for the life of the install; never re-read it.
                    .header("Cache-Control", "public, max-age=31536000, immutable")
                    .header("Access-Control-Allow-Origin", "*")
                    .body(bytes)
                    .unwrap_or_else(|_| empty_response(500)),
                None => empty_response(404),
            }
        })
        .setup(move |app| {
            cli::ensure_cli_symlink();
            app.manage(AppState::default());
            app.manage(UpdateAvailable::default());
            app.manage(workspace::WorkspaceState::default());
            app.manage(ssh::SshManager::default());
            // So the manager can announce connect/disconnect on `ssh://state`.
            app.state::<ssh::SshManager>().set_app(app.handle().clone());
            app.manage(TreeWatch::default());
            announce::start(app.handle().clone());
            app.manage(worktrees::WatchState::default());
            app.manage(ide::IdePending::default());
            app.manage(lsp::LspState::default());
            app.manage(lsp_install::Installs::default());
            app.manage(PendingOpen::default());
            app.manage(complete::CompleteState::default());
            match ide::start(app.handle().clone()) {
                Ok(server) => {
                    // Teach the ssh manager our IDE port so remote claude's
                    // reverse-forwarded channels bridge back to it (Phase 3).
                    app.state::<ssh::SshManager>().set_ide_port(server.port);
                    app.manage(server);
                }
                Err(e) => eprintln!("ide server failed to start: {e}"),
            }
            // A menu that fails to install costs the ⌘, accelerator, not the
            // app — the titlebar gear still opens the same modal.
            #[cfg(target_os = "macos")]
            if let Err(e) = install_menu(app) {
                eprintln!("menu install failed: {e}");
            }
            match &serve_opts {
                // `th web`: no window, no dock icon — a server that happens
                // to be the same binary. A later plain launch (single-instance
                // callback above) adds the window and flips the policy back.
                Some(opts) => {
                    #[cfg(target_os = "macos")]
                    app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                    web::start(app.handle().clone(), opts.clone())
                        .map_err(std::io::Error::other)?;
                    workspace::init(app.handle().clone(), opts);
                    // See the single-instance arm above: without this a plain
                    // `th web` (how the launchd agent runs) advertises
                    // nothing, and every paired device reads as offline.
                    if crate::peer::gate::enabled() {
                        workspace::start_device_presence(&app.handle().clone(), opts);
                    }
                }
                None => {
                    // A plain launch is still a device on the network. Pairing
                    // has no relationship to serving HTTP — it is its own port,
                    // its own auth, its own lifetime — but until now the whole
                    // peer surface came up inside `web::start`, so a machine
                    // that had never run `th web` advertised nothing, browsed
                    // for nobody, and left the peer port unbound. Two such
                    // machines could not find each other, and the Pairing pane
                    // showed an empty list with no way to explain itself.
                    // Pairing is an experiment and ships off: with the flag
                    // clear, a plain launch advertises nothing and binds no
                    // peer port. See peer::gate — the switch has to make the
                    // subsystem stand still, not merely hide its pane.
                    if crate::peer::gate::enabled() {
                        let opts = cli::WebOpts::default_for_forwarded(&[]);
                        workspace::start_device_presence(&app.handle().clone(), &opts);
                        web::ensure_peer_listener(&app.handle().clone());
                    }
                    create_main_window(&app.handle().clone());
                    // `th README.md`. Queued after the window exists so the
                    // frontend's startup drain is guaranteed to find it; a
                    // Finder double-click arrives later instead, as an
                    // `Opened` run event (see the run loop below).
                    queue_opens(&app.handle().clone(), cli::launch_paths());
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cli::cli_status,
            cli::cli_install,
            pty_spawn,
            pty_write,
            pty_resize,
            pty_kill,
            reap_orphans,
            shells::tmux_probe,
            shells::tmux_style,
            shells::tmux_list,
            shells::tmux_kill,
            shells::tmux_probe_remote,
            shells::tmux_style_remote,
            shells::tmux_list_remote,
            shells::tmux_kill_remote,
            shells::install_id,
            shells::shell_snapshot_save,
            shells::shell_snapshot_load,
            shells::shell_snapshot_prune,
            session_info,
            set_dock_badge,
            fs_list,
            fs_watch,
            fs_unwatch,
            fs_watch_files,
            fs_read_text,
            fs_write_text,
            fs_create,
            fs_rename,
            fs_trash,
            fs_copy_in,
            fs_read_bytes,
            fs_read_head,
            fs_reveal,
            fs_open_default,
            take_pending_opens,
            fs_search,
            content_search,
            nav::nav_probe,
            nav::find_definition,
            lsp::lsp_definition,
            lsp::lsp_hover,
            lsp::lsp_completion,
            lsp::lsp_references,
            lsp::lsp_signature_help,
            lsp::lsp_prepare_rename,
            lsp::lsp_rename,
            lsp::lsp_formatting,
            lsp::lsp_code_action,
            lsp::lsp_code_action_resolve,
            lsp::lsp_execute_command,
            lsp::lsp_document_symbols,
            lsp::lsp_probe,
            lsp::lsp_status,
            lsp::lsp_start,
            lsp::lsp_restart,
            lsp_install::lsp_workspace_langs,
            lsp_install::lsp_install_probe,
            lsp_install::lsp_install_start,
            lsp_install::lsp_install_cancel,
            usage::usage_fetch,
            sessions_list,
            sessions_clear,
            session_delete,
            session_transcript,
            claude_processes,
            agent_context::agent_context,
            housekeep::housekeep_session_tree,
            housekeep::housekeep_footprint,
            housekeep::housekeep_scan,
            housekeep::housekeep_remove,
            housekeep::housekeep_autoclean,
            anchors::anchors_load,
            anchors::anchors_apply,
            anchors::resolve_local_dir,
            worktrees::list_worktrees,
            worktrees::create_worktree,
            worktrees::remove_worktree,
            worktrees::git_status,
            worktrees::git_changed_files,
            worktrees::git_diff_stat,
            worktrees::git_status_watch,
            worktrees::git_status_unwatch,
            worktrees::git_status_poke,
            worktrees::git_branches,
            worktrees::git_checkout,
            worktrees::git_file_diff,
            worktrees::git_gutter_diff,
            worktrees::git_stage,
            worktrees::git_unstage,
            worktrees::git_discard,
            worktrees::git_commit,
            worktrees::git_push,
            worktrees::git_pull,
            worktrees::git_commit_message,
            worktrees::git_commit_message_cancel,
            worktrees::git_log,
            worktrees::git_show,
            worktrees::git_blame_line,
            worktrees::git_stage_hunk,
            worktrees::git_unstage_hunk,
            worktrees::git_stash_list,
            worktrees::git_stash_push,
            worktrees::git_stash_apply,
            worktrees::git_stash_drop,
            worktrees::git_branch_create,
            worktrees::git_branch_delete,
            worktrees::git_branch_rename,
            worktrees::git_fetch,
            worktrees::git_revert,
            worktrees::git_reset,
            worktrees::git_submodule_status,
            worktrees::git_check_lfs,
            worktrees::watch_worktrees,
            worktrees::unwatch_worktrees,
            claude::claude_version,
            claude::claude_trust_status,
            claude::claude_trust_grant,
            claude::claude_agents_registry,
            complete::claude_complete,
            complete::claude_complete_cancel,
            agents::agent_stop,
            agents::agent_forget,
            agents::agents_stop_all,
            agents::agents_clear_all,
            agents::agents_list,
            fleet::fleet_list,
            new_agent::new_agent_launch,
            answers::agent_answer_permission,
            answers::agent_answer_text,
            ssh::ssh_probe,
            ssh::ssh_disconnect,
            ssh::ssh_realpath,
            ssh::ssh_agent_add,
            ssh::ssh_keygen,
            ssh::ssh_pubkey,
            ssh::ssh_install_key,
            ssh::ssh_forget_host_key,
            ssh::ssh_config_hosts,
            peer_invoke,
            peer::commands::pairing_enabled,
            peer::commands::pairing_set_enabled,
            peer::commands::peer_list,
            peer::commands::peer_discovered,
            peer::commands::peer_rescan,
            peer::commands::peer_dismiss,
            peer::commands::peer_undismiss_all,
            peer::commands::peer_dismissed_count,
            peer::commands::peer_arm,
            peer::commands::peer_disarm,
            peer::commands::peer_armed,
            peer::commands::peer_pair_start,
            peer::commands::peer_pair_answer,
            peer::commands::peer_sessions,
            peer::commands::peer_unpair,
            ide::ide_tool_result,
            asset_grant_dir,
            scratch::scratch_write,
            fonts::font_faces,
            fonts::font_families,
            web::serve_status,
            update_check,
            update_status,
            update_install,
            workspace::workspace_load,
            workspace::workspace_update,
            workspace::workspace_peers,
            workspace::workspace_subscribe
        ])
        .build(tauri::generate_context!())
        .expect("error while building term.hut")
        .run(|app, event| {
            // Finder (double-click, Open With, drop-on-icon) and `open -a`
            // deliver files as an Apple event, which reaches us here — never
            // as argv. Fires for a cold launch too, after setup, which is why
            // queue_opens tolerates having no listener on the other end yet.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = &event {
                let paths: Vec<String> = urls
                    .iter()
                    .filter(|u| u.scheme() == "file")
                    .filter_map(|u| u.to_file_path().ok())
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                queue_opens(app, paths);
            }
            // Re-launching the app while this process already runs — Dock
            // icon click, Finder double-click, `open -a term.hut` — doesn't
            // start a second process for the single-instance handoff to
            // catch: LaunchServices recognizes this process AS the app (the
            // login LaunchAgent execs the bundle binary), just activates it,
            // and sends a reopen Apple event. This is the only signal a
            // headless `th web` process gets that the user wants a window.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = &event {
                create_main_window(app);
            }
            // Closing the last window must not stop a serving instance — the
            // browser clients are as real as the webview was.
            if let tauri::RunEvent::ExitRequested { api, code, .. } = &event {
                if code.is_none() && web::is_serving(app) {
                    api.prevent_exit();
                    #[cfg(target_os = "macos")]
                    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                }
            }
            // Keep state.json's gui flag honest: when a window goes away the
            // flag must clear (a windowless serving process is safe to signal
            // again). Deferred a beat so the window registry has settled.
            if let tauri::RunEvent::WindowEvent {
                event: tauri::WindowEvent::Destroyed, ..
            } = &event
            {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    web::refresh_state_file(&app);
                });
            }
            if let tauri::RunEvent::Exit = event {
                if let Some(ide) = app.try_state::<ide::IdeServer>() {
                    let _ = std::fs::remove_file(&ide.lock_path);
                }
                // A serving instance owns the state file; a stale one would
                // make `th web status` report a dead server.
                if web::is_serving(app) {
                    if let Ok(p) = cli::state_path() {
                        let _ = std::fs::remove_file(p);
                    }
                }
                // Tab shells: deliver the hangup synchronously, best-effort.
                // The escalation supervisors die with this process, so quit
                // is HUP-only by construction — which is also the right
                // semantics: quitting the app must behave like a real
                // terminal's quit (nohup'd jobs survive), not SIGKILL them.
                if let Some(state) = app.try_state::<AppState>() {
                    for (_, sess) in state.sessions.lock().unwrap().drain() {
                        sess.hangup();
                    }
                }
                // Language servers are our children — don't leave orphans.
                if let Some(state) = app.try_state::<lsp::LspState>() {
                    lsp::shutdown(&state);
                }
            }
        });
}

#[cfg(test)]
mod fs_ops_tests {
    use super::*;

    #[test]
    fn keep_both_suffixes_files_before_the_extension() {
        assert_eq!(keep_both_name("report.txt", false, 2), "report 2.txt");
        assert_eq!(keep_both_name("archive.tar.gz", false, 3), "archive.tar 3.gz");
        assert_eq!(keep_both_name("Makefile", false, 2), "Makefile 2");
        // A leading dot is a hidden-file marker, not an extension.
        assert_eq!(keep_both_name(".env", false, 2), ".env 2");
    }

    #[test]
    fn keep_both_suffixes_directories_after_the_whole_name() {
        assert_eq!(keep_both_name("v1.2", true, 2), "v1.2 2");
        assert_eq!(keep_both_name("src", true, 4), "src 4");
    }

    #[test]
    fn trash_refuses_root_home_and_ancestors() {
        use std::path::Path;
        let home = Path::new("/Users/hutson");
        let refuse = |p: &str| trash_refusal(Path::new(p), Some(home)).is_some();
        assert!(refuse("/"), "filesystem root");
        assert!(refuse("/Users/hutson"), "$HOME itself");
        assert!(refuse("/Users"), "ancestor of $HOME");
        assert!(refuse("/opt/homebrew"), "shallower than 3 components under /");
        assert!(!refuse("/Users/hutson/repos"), "3 components deep is deletable");
        assert!(!refuse("/Users/hutson/repos/x/file.txt"));
    }

    #[test]
    fn trash_depth_guard_holds_without_a_home() {
        use std::path::Path;
        assert!(trash_refusal(Path::new("/tmp"), None).is_some());
        assert!(trash_refusal(Path::new("/private/tmp/scratch"), None).is_none());
    }

    #[test]
    fn resolve_dest_reports_exists_machine_detectably() {
        let dir = std::env::temp_dir().join(format!("hut-exists-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("taken.txt")).unwrap();
        let target = dir.join("taken.txt");
        let err = resolve_dest(&target.to_string_lossy(), false, false, false).unwrap_err();
        assert!(err.starts_with("exists:"), "got: {err}");
        assert!(err.contains("\"taken.txt\""));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn resolve_dest_keep_both_picks_the_first_free_suffix() {
        let dir = std::env::temp_dir().join(format!("hut-keepboth-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.txt"), b"x").unwrap();
        std::fs::write(dir.join("a 2.txt"), b"x").unwrap();
        let got =
            resolve_dest(&dir.join("a.txt").to_string_lossy(), false, false, true).unwrap();
        assert_eq!(got, dir.join("a 3.txt"), "2 is taken, so 3");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn resolve_dest_passes_a_free_target_through_untouched() {
        let dir = std::env::temp_dir().join(format!("hut-free-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("fresh.txt");
        // Even with the options on, a free name is used as-is.
        let got = resolve_dest(&target.to_string_lossy(), false, true, true).unwrap();
        assert_eq!(got, target);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

#[cfg(test)]
mod content_search_tests {
    use super::*;

    #[test]
    fn literal_queries_are_escaped_and_case_folds_by_flag() {
        let re = content_regex("a.b", false, false, false).unwrap();
        assert!(re.is_match("xA.By"));
        assert!(!re.is_match("axb")); // the dot is literal, not a wildcard
        let cs = content_regex("a.b", false, true, false).unwrap();
        assert!(!cs.is_match("A.B"));
    }

    #[test]
    fn whole_word_wraps_in_boundaries_for_both_modes() {
        let re = content_regex("cat", false, true, true).unwrap();
        assert!(re.is_match("a cat sat"));
        assert!(!re.is_match("concatenate"));
        let rx = content_regex("ca+t", true, true, true).unwrap();
        assert!(rx.is_match("a caat sat"));
        assert!(!rx.is_match("scaats"));
    }

    #[test]
    fn a_bad_pattern_is_an_error_not_a_panic() {
        assert!(content_regex("(unclosed", true, true, false).is_err());
    }

    #[test]
    fn ranges_are_utf16_offsets_not_bytes() {
        // "é" is 2 bytes in UTF-8 but 1 UTF-16 unit; "😀" is 4 bytes / 2 units.
        let re = content_regex("x", false, true, false).unwrap();
        assert_eq!(content_ranges(&re, "éx"), vec![(1, 2)]);
        assert_eq!(content_ranges(&re, "😀x"), vec![(2, 3)]);
    }

    #[test]
    fn long_lines_are_cut_and_their_ranges_clipped() {
        let line = format!("hit {}hit", "a".repeat(CONTENT_MAX_LINE));
        let re = content_regex("hit", false, true, false).unwrap();
        let v = content_entry("f.txt", 3, &line, &re);
        let text = v["lineText"].as_str().unwrap();
        assert!(text.len() <= CONTENT_MAX_LINE);
        // Only the in-window hit survives; the one past the cut is dropped.
        assert_eq!(v["ranges"], serde_json::json!([[0, 3]]));
        assert_eq!(v["lineNumber"], 3);
        assert_eq!(v["path"], "f.txt");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The head every transcript opens with, and the record `/rename` appends —
    // both copied from a real CLI transcript rather than guessed at.
    const HEAD: &str = r#"{"type":"user","cwd":"/tmp/x","message":{"role":"user","content":"what does this repo do"}}
{"type":"assistant","message":{"role":"assistant","content":"..."}}"#;

    // --- Which workspace a file opened from Finder lands in ---

    fn anchor_temp(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("hut-anchor-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The point of the feature: a file buried in a repo anchors the *repo*,
    /// so the tree, chat and LSP see the project the file belongs to rather
    /// than the one directory it happens to sit in.
    #[test]
    fn a_file_inside_a_repo_anchors_the_repo_root() {
        let root = anchor_temp("repo");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        let deep = root.join("src").join("web");
        std::fs::create_dir_all(&deep).unwrap();
        let file = deep.join("mod.rs");
        std::fs::write(&file, "x").unwrap();
        assert_eq!(anchor_for(&file), root);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// No repo above it — a note on the Desktop anchors the Desktop, not `/`.
    #[test]
    fn a_file_outside_any_repo_anchors_its_own_directory() {
        let dir = anchor_temp("loose");
        let file = dir.join("notes.md");
        std::fs::write(&file, "x").unwrap();
        assert_eq!(anchor_for(&file), dir);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `th ./notes.md` and `th notes.md` must be the same file, or the
    /// second one opens a duplicate tab and a duplicate anchor.
    #[test]
    fn dot_components_are_normalized_away_before_anchoring() {
        let dir = anchor_temp("dotty");
        let file = dir.join("notes.md");
        std::fs::write(&file, "x").unwrap();
        let dotted = dir.join(".").join("sub").join("..").join("notes.md");
        assert_eq!(anchors::lexical_abs(&dotted), file);
        assert_eq!(anchor_for(&anchors::lexical_abs(&dotted)), dir);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A directory is its own starting point, not its parent's child — `th .`
    /// inside a repo must anchor the repo, and a plain folder anchors itself.
    #[test]
    fn a_directory_anchors_itself_or_its_repo() {
        let plain = anchor_temp("dir-plain");
        assert_eq!(anchor_for(&plain), plain);

        let root = anchor_temp("dir-repo");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        let sub = root.join("docs");
        std::fs::create_dir_all(&sub).unwrap();
        assert_eq!(anchor_for(&sub), root);

        let _ = std::fs::remove_dir_all(&plain);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn falls_back_to_the_opening_prompt() {
        let v = parse_session_head("s1", 7, HEAD, "").unwrap();
        assert_eq!(v["title"], "what does this repo do");
        assert_eq!(v["cwd"], "/tmp/x");
        assert_eq!(v["mtime"], 7);
    }

    #[test]
    fn a_renamed_session_wears_its_name() {
        let titles = r#"{"type":"ai-title","aiTitle":"repo overview","sessionId":"s1"}
{"type":"custom-title","customTitle":"my-test-name","sessionId":"s1"}"#;
        let v = parse_session_head("s1", 7, HEAD, titles).unwrap();
        assert_eq!(v["title"], "my-test-name");
        // The cwd still comes from the head — a title record carries none.
        assert_eq!(v["cwd"], "/tmp/x");
    }

    #[test]
    fn generated_name_beats_the_prompt_but_loses_to_a_chosen_one() {
        let ai = r#"{"type":"ai-title","aiTitle":"repo overview","sessionId":"s1"}"#;
        assert_eq!(parse_session_head("s1", 7, HEAD, ai).unwrap()["title"], "repo overview");
    }

    #[test]
    fn the_last_rename_wins() {
        let titles = r#"{"type":"custom-title","customTitle":"first","sessionId":"s1"}
{"type":"custom-title","customTitle":"second","sessionId":"s1"}
{"type":"custom-title","customTitle":"","sessionId":"s1"}"#;
        // Renames append rather than rewrite, and an empty name doesn't erase
        // the one before it.
        assert_eq!(parse_session_head("s1", 7, HEAD, titles).unwrap()["title"], "second");
    }

    #[test]
    fn a_session_renamed_before_it_spoke_still_has_a_title() {
        let titles = r#"{"type":"custom-title","customTitle":"named-early","sessionId":"s1"}"#;
        assert_eq!(parse_session_head("s1", 7, "", titles).unwrap()["title"], "named-early");
        // With neither a name nor a prompt there's nothing to list.
        assert!(parse_session_head("s1", 7, "", "").is_none());
    }

    #[test]
    fn title_records_are_recognised_by_text() {
        assert!(is_title_record(r#"{"type":"custom-title","customTitle":"x"}"#));
        assert!(is_title_record(r#"{"type":"ai-title","aiTitle":"x"}"#));
        assert!(!is_title_record(r#"{"type":"user","message":{"content":"custom-title"}}"#));
    }
}

// The sessions mutex is app-global: every terminal on every surface (GUI
// webview, serve-web browsers, ssh anchors) queues on it. These tests pin the
// property that no session's slow backend — an SSH connect in flight, a write
// parked on tty backpressure — can hold that mutex and wedge the rest.
#[cfg(test)]
mod pty_lock_tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    #[test]
    fn a_slow_spawn_does_not_block_other_tabs() {
        let state = Arc::new(AppState::default());
        // A remote spawn whose "connect" takes 3s (an unreachable host takes
        // ~75s in real life; the duration only needs to dwarf the assertion).
        let s = state.clone();
        let spawner = std::thread::spawn(move || {
            let _ = spawn_session(&s, "t-remote", 1, || {
                std::thread::sleep(Duration::from_secs(3));
                Err("host unreachable".into())
            });
        });
        std::thread::sleep(Duration::from_millis(150));

        // A pty_write for a different tab must not queue behind that connect.
        let (tx, rx) = mpsc::channel();
        let s = state.clone();
        std::thread::spawn(move || {
            let _ = tx.send(write_session(&s, "t-other", b"x"));
        });
        let got = rx.recv_timeout(Duration::from_secs(1));
        assert!(got.is_ok(), "pty_write parked on the sessions mutex behind an in-flight spawn");
        // No such session — the point is that the answer arrived at all.
        assert!(got.unwrap().is_err());
        spawner.join().unwrap();
    }

    #[test]
    fn a_kill_during_a_spawn_is_not_blocked_and_wins_the_tab() {
        let state = Arc::new(AppState::default());
        let s = state.clone();
        let spawner = std::thread::spawn(move || {
            spawn_session(&s, "t1", 1, || {
                std::thread::sleep(Duration::from_secs(1));
                // Stand-in backend; the install logic doesn't care which kind.
                Ok(PtyKind::Pending)
            })
        });
        std::thread::sleep(Duration::from_millis(150));

        let start = Instant::now();
        kill_session(&state, "t1");
        assert!(
            start.elapsed() < Duration::from_millis(500),
            "pty_kill parked on the sessions mutex behind an in-flight spawn"
        );
        assert!(
            !spawner.join().unwrap().unwrap(),
            "a spawn that lost its tab to a kill must report the loss"
        );
        assert!(
            state.sessions.lock().unwrap().get("t1").is_none(),
            "a killed tab must stay dead even when its spawn finishes later"
        );
    }

    #[test]
    fn the_newer_of_two_racing_spawns_keeps_the_tab() {
        let state = Arc::new(AppState::default());
        let s = state.clone();
        let slow = std::thread::spawn(move || {
            spawn_session(&s, "t1", 1, || {
                std::thread::sleep(Duration::from_millis(600));
                Ok(PtyKind::Pending)
            })
        });
        std::thread::sleep(Duration::from_millis(150));
        let s = state.clone();
        let fast = std::thread::spawn(move || spawn_session(&s, "t1", 2, || Ok(PtyKind::Pending)));
        assert!(fast.join().unwrap().unwrap(), "the newer spawn owns the tab");
        assert!(
            !slow.join().unwrap().unwrap(),
            "the spawn that finished late must report the loss"
        );
        assert_eq!(
            state.sessions.lock().unwrap().get("t1").map(|s| s.spawn_gen),
            Some(2),
            "the spawn that finished late must not clobber its replacement"
        );
    }

    #[test]
    fn an_older_spawn_that_claims_late_loses_the_tab() {
        // Generations are allocated outside the sessions lock, so an older
        // spawn can reach the claim AFTER a newer one already installed (or
        // parked its Pending marker). It must lose there and then — never
        // evict the newer session and hand the tab a shell whose events the
        // frontend (already on the newer gen) filters into a blank screen.
        let state = Arc::new(AppState::default());
        let newer = spawn_session(&state, "t1", 2, || Ok(PtyKind::Pending));
        let older = spawn_session(&state, "t1", 1, || Ok(PtyKind::Pending));
        assert_eq!(
            state.sessions.lock().unwrap().get("t1").map(|s| s.spawn_gen),
            Some(2),
            "an older spawn must never evict a newer session"
        );
        assert!(newer.unwrap(), "the newer spawn owns the tab");
        assert!(!older.unwrap(), "the older spawn must report that it lost");
    }

    // Stands in for a PTY master whose foreground process stopped reading
    // stdin (the kernel input buffer is full): write_all parks until the
    // reader drains. Deterministic where a real tty is not — macOS discards
    // canonical-mode input past the queue limit instead of blocking.
    struct StuckWriter;
    impl Write for StuckWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            std::thread::sleep(Duration::from_secs(3));
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn a_backpressured_write_does_not_wedge_other_terminals() {
        let state = Arc::new(AppState::default());
        // A real master (resize etc. need one) whose write half is stuck.
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
            .unwrap();
        state.sessions.lock().unwrap().insert(
            "t1".into(),
            PtySession {
                kind: PtyKind::Local {
                    master: pair.master,
                    writer: Arc::new(Mutex::new(Box::new(StuckWriter))),
                    shell_pid: None,
                    hangup: Arc::default(),
                },
                spawn_gen: 1,
            },
        );

        // Park a write on the stuck tty…
        let s = state.clone();
        std::thread::spawn(move || {
            let _ = write_session(&s, "t1", b"paste");
        });
        std::thread::sleep(Duration::from_millis(150));

        // …and every other tab's write must still get an answer.
        let (tx, rx) = mpsc::channel();
        let s = state.clone();
        std::thread::spawn(move || {
            let _ = tx.send(write_session(&s, "t2", b"y"));
        });
        assert!(
            rx.recv_timeout(Duration::from_secs(1)).is_ok(),
            "a write blocked on tty backpressure wedged the sessions mutex for every terminal"
        );
    }
}

#[cfg(test)]
mod reap_ownership_tests {
    use super::*;

    fn insert_session(state: &AppState, id: &str) {
        state
            .sessions
            .lock()
            .unwrap()
            .insert(id.to_string(), PtySession { kind: PtyKind::Pending, spawn_gen: 1 });
    }

    /// The sev-4 seam: a GUI webview reload reaps ONLY what the previous
    /// webview run owned. A browser client's terminal is claimed (claim_term)
    /// and must survive a reload it had no part in.
    #[test]
    fn gui_reload_reaps_only_gui_owned_resources() {
        let state = AppState::default();

        // The previous GUI run's leftover: an unowned terminal.
        insert_session(&state, "t-reap-gui");

        // A browser client's live terminal.
        web::claim_term("client-reap-web", "t-reap-web");
        insert_session(&state, "t-reap-web");

        reap_orphans_impl(&state);

        let sessions: Vec<String> = {
            let g = state.sessions.lock().unwrap();
            let mut v: Vec<String> = g.keys().cloned().collect();
            v.sort();
            v
        };
        assert_eq!(
            sessions,
            vec!["t-reap-web".to_string()],
            "GUI reload kills its own terminals and no browser-owned ones"
        );

        web::release_term("t-reap-web");
    }

    /// The inverse direction, confirmed not assumed: a browser client's grace
    /// expiry hangs up only ITS terminals, never the GUI's unclaimed shells.
    #[test]
    fn browser_disconnect_expiry_never_touches_gui_resources() {
        web::claim_term("client-exp-web", "t-exp-web");

        let terms = web::expire_client_for_test("client-exp-web");
        assert_eq!(
            terms,
            vec!["t-exp-web".to_string()],
            "expiry returns only the departed client's terminals — the GUI's \
             unclaimed shells can never be reaped by a browser leaving"
        );
    }

    /// A client that reconnected inside the grace window expires as a no-op:
    /// it keeps its terminals.
    #[test]
    fn a_reconnected_client_survives_its_own_grace_expiry() {
        web::claim_term("client-back", "t-back");
        web::mark_connected_for_test("client-back");

        assert!(web::expire_client_for_test("client-back").is_empty());
        assert!(web::is_web_owned("t-back"), "reconnected client keeps its terminals");

        web::mark_disconnected_for_test("client-back");
        web::release_term("t-back");
    }
}

// Real-children tests for the hangup escalation ladder (sev-3): closing a tab
// whose foreground process ignores SIGHUP must still end it — SIGHUP, then
// after a grace SIGTERM, then SIGKILL — while a HUP-responsive shell dies at
// step one and never sees the harsher signals, and a respawn on the same
// term_id is never touched by the replaced child's escalation.
#[cfg(test)]
mod hangup_escalation_tests {
    use super::*;
    use std::time::{Duration, Instant};

    // Short ladder so the suite stays fast; the assertions only need the
    // ordering, not the production 3s/2s graces.
    const T_HUP: Duration = Duration::from_millis(250);
    const T_TERM: Duration = Duration::from_millis(250);

    /// Spawn `script` under /bin/sh on a real PTY, exactly as pty_spawn's
    /// local arm builds a session (minus the event plumbing) — including the
    /// production supervisor, just with the short test ladder.
    fn spawn_sh(script: &str) -> (PtySession, u32) {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
            .unwrap();
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.args(["-c", script]);
        cmd.cwd(std::env::temp_dir());
        let child = pair.slave.spawn_command(cmd).unwrap();
        let shell_pid = child.process_id();
        drop(pair.slave);
        // Drain the master like the production reader thread does, so the
        // child never blocks on tty output.
        let mut reader = pair.master.try_clone_reader().unwrap();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while matches!(reader.read(&mut buf), Ok(n) if n > 0) {}
        });
        let hangup = Arc::new(HangupControl::default());
        supervise_child(child, shell_pid, hangup.clone(), T_HUP, T_TERM);
        let writer = pair.master.take_writer().unwrap();
        let pid = shell_pid.expect("child pid");
        (
            PtySession {
                kind: PtyKind::Local {
                    master: pair.master,
                    writer: Arc::new(Mutex::new(writer)),
                    shell_pid,
                    hangup,
                },
                spawn_gen: 1,
            },
            pid,
        )
    }

    fn control_of(sess: &PtySession) -> Arc<HangupControl> {
        match &sess.kind {
            PtyKind::Local { hangup, .. } => hangup.clone(),
            _ => unreachable!("escalation tests only build local sessions"),
        }
    }

    fn alive(pid: u32) -> bool {
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }

    /// True once `pid` is gone (reaped — kill(pid,0) fails), polling up to `d`.
    fn gone_within(pid: u32, d: Duration) -> bool {
        let deadline = Instant::now() + d;
        while Instant::now() < deadline {
            if !alive(pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        !alive(pid)
    }

    fn marker(tag: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("hut-esc-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_file(&p);
        p
    }

    #[test]
    fn a_hup_and_term_ignoring_child_is_gone_within_the_escalation_budget() {
        // The confirmed sev-3 repro: a foreground process that SIG_IGNs HUP
        // (nohup'd children, stuck TUIs). It also ignores TERM here so the
        // full ladder down to SIGKILL is exercised.
        let (sess, pid) = spawn_sh("trap '' HUP TERM; while :; do sleep 1; done");
        std::thread::sleep(Duration::from_millis(400)); // let sh install its traps
        sess.hangup();
        drop(sess);
        assert!(
            gone_within(pid, Duration::from_secs(5)),
            "a HUP/TERM-ignoring child survived tab close: hangup() never \
             escalated past SIGHUP"
        );
    }

    #[test]
    fn a_term_responsive_child_dies_at_the_term_step_not_kill() {
        // Ignores HUP but handles TERM by writing a marker and exiting: the
        // ladder must reach SIGTERM (marker present) and never need SIGKILL.
        let m = marker("term");
        let script = format!(
            "trap '' HUP; trap ': > {}; exit 0' TERM; while :; do sleep 1; done",
            m.display()
        );
        let (sess, pid) = spawn_sh(&script);
        std::thread::sleep(Duration::from_millis(400));
        let ctl = control_of(&sess);
        sess.hangup();
        drop(sess);
        let gone = gone_within(pid, Duration::from_secs(5));
        let termed = m.exists();
        let _ = std::fs::remove_file(&m);
        assert!(gone, "a HUP-ignoring, TERM-responsive child survived tab close");
        assert!(termed, "the child must have been offered SIGTERM before any SIGKILL");
        assert!(
            !ctl.sent_kill.load(Ordering::SeqCst),
            "a child that honored SIGTERM must never be sent SIGKILL"
        );
    }

    #[test]
    fn a_hup_responsive_child_dies_at_step_one_without_term_or_kill() {
        // A plain shell (default HUP disposition) with a TERM trap that would
        // leave a marker: step one must end it, and the ladder must stop —
        // no SIGTERM (marker absent), no SIGKILL.
        let m = marker("hup");
        let script =
            format!("trap ': > {}; exit 0' TERM; while :; do sleep 1; done", m.display());
        let (sess, pid) = spawn_sh(&script);
        std::thread::sleep(Duration::from_millis(400));
        let ctl = control_of(&sess);
        sess.hangup();
        drop(sess);
        assert!(
            gone_within(pid, Duration::from_millis(1500)),
            "a HUP-responsive child must die at step one"
        );
        // Wait out the full ladder: nothing further may be sent.
        std::thread::sleep(T_HUP + T_TERM + Duration::from_millis(300));
        let termed = m.exists();
        let _ = std::fs::remove_file(&m);
        assert!(!termed, "a child that died from SIGHUP must never be sent SIGTERM");
        assert!(
            !ctl.sent_term.load(Ordering::SeqCst) && !ctl.sent_kill.load(Ordering::SeqCst),
            "the ladder must stop once the group is verified gone at step one"
        );
    }

    #[test]
    fn escalation_of_a_replaced_child_never_touches_the_respawn() {
        // Tab slot reuse: the old child's escalation must target the OLD
        // child only, even while a new session already owns the term_id.
        let state = AppState::default();
        let (old, old_pid) = spawn_sh("trap '' HUP TERM; while :; do sleep 1; done");
        std::thread::sleep(Duration::from_millis(400));
        state.sessions.lock().unwrap().insert("t-esc".into(), old);

        // The respawn: a plain child that any stray signal would kill.
        let (new_sess, new_pid) = spawn_sh("while :; do sleep 1; done");
        let installed =
            spawn_session(&state, "t-esc", 2, move || Ok(new_sess.kind)).unwrap();
        assert!(installed, "the respawn owns the tab");

        assert!(
            gone_within(old_pid, Duration::from_secs(5)),
            "the replaced HUP-ignoring child survived: no escalation ran"
        );
        assert!(
            alive(new_pid),
            "the replaced child's escalation signalled the respawned session"
        );
        kill_session(&state, "t-esc");
        assert!(gone_within(new_pid, Duration::from_secs(5)));
    }
}

// Real-filesystem tests at the tree-watch registry seam: notify's FSEvents
// backend (latency 0, NoDefer) delivers events near-instantly and proved
// reliable, so these use real tempdirs + notify events with generous timeouts
// rather than extracting the decision logic.
#[cfg(test)]
mod tree_watch_registry_tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    fn temp_root(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("hut-tree-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Register `client`'s watch on `path`, capturing fs://changed payloads.
    fn watch_into_channel(
        tw: &TreeWatch,
        client: &str,
        path: &std::path::Path,
    ) -> mpsc::Receiver<serde_json::Value> {
        let (tx, rx) = mpsc::channel();
        tree_watch_for(tw, client, &path.to_string_lossy(), move |p| {
            let _ = tx.send(p);
        })
        .unwrap();
        rx
    }

    /// Drain payloads until one reports `root`, or the timeout passes.
    fn saw_root(rx: &mpsc::Receiver<serde_json::Value>, root: &str, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(p) => {
                    if p["root"] == root {
                        return true;
                    }
                }
                Err(_) => break,
            }
        }
        false
    }

    /// Drain fs://file-changed payloads until one names `path`, or timeout.
    fn saw_file(rx: &mpsc::Receiver<serde_json::Value>, path: &str, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while let Some(left) = deadline.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(p) => {
                    if p["paths"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|v| v == path))
                    {
                        return true;
                    }
                }
                Err(_) => break,
            }
        }
        false
    }

    /// The editor's open-file watch (fs_watch_files): a registered file's
    /// change is reported with its path; an untracked sibling in the same
    /// directory is filtered out; and it rides alongside the same client's
    /// tree-root watcher without replacing it.
    #[test]
    fn file_watch_reports_registered_files_and_filters_siblings() {
        let a = temp_root("files-a");
        let tracked = a.join("open.txt");
        let sibling = a.join("other.txt");
        std::fs::write(&tracked, "v1").unwrap();
        std::fs::write(&sibling, "v1").unwrap();
        let tw = TreeWatch::default();

        let rx_tree = watch_into_channel(&tw, GUI_CLIENT, &a);
        let (tx, rx) = mpsc::channel();
        file_watch_for(
            &tw,
            GUI_CLIENT,
            vec![tracked.to_string_lossy().into_owned()],
            move |p| {
                let _ = tx.send(p);
            },
        )
        .unwrap();

        std::thread::sleep(Duration::from_millis(250));
        std::fs::write(&sibling, "v2").unwrap();
        std::fs::write(&tracked, "v2").unwrap();

        let saw_tracked = saw_file(&rx, &tracked.to_string_lossy(), Duration::from_secs(5));
        // Everything delivered so far: the sibling must never have appeared.
        let mut saw_sibling = false;
        while let Ok(p) = rx.try_recv() {
            if p["paths"]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| *v == *sibling.to_string_lossy()))
            {
                saw_sibling = true;
            }
        }
        // The file watcher shares TreeWatch but not the tree slot: the same
        // client's root watcher must still be live.
        let tree_alive = saw_root(&rx_tree, &a.to_string_lossy(), Duration::from_secs(5));
        let _ = std::fs::remove_dir_all(&a);
        assert!(saw_tracked, "a change to a registered open file must be reported");
        assert!(!saw_sibling, "untracked siblings must be filtered out");
        assert!(tree_alive, "file watches must not replace the tree-root watcher");
    }

    /// The confirmed sev-3: two clients each watch their own tree root; one
    /// client's watch must not replace the other's, and its unwatch must
    /// release only its own interest — the surviving client keeps receiving.
    #[test]
    fn one_clients_unwatch_leaves_another_clients_watch_receiving() {
        let a = temp_root("unwatch-a");
        let b = temp_root("unwatch-b");
        let tw = TreeWatch::default();

        let rx = watch_into_channel(&tw, "web-1", &a);
        let _rx_b = watch_into_channel(&tw, "web-2", &b);
        tree_unwatch_for(&tw, "web-2");

        std::thread::sleep(Duration::from_millis(250));
        std::fs::write(a.join("one.txt"), "x").unwrap();

        let seen = saw_root(&rx, &a.to_string_lossy(), Duration::from_secs(5));
        let _ = std::fs::remove_dir_all(&a);
        let _ = std::fs::remove_dir_all(&b);
        assert!(
            seen,
            "client web-1's tree events must survive web-2's watch + unwatch \
             (single global slot would have dropped them)"
        );
    }

    /// A departed web client's grace expiry releases ITS watcher only; the
    /// other client's tree keeps updating.
    #[test]
    fn client_expiry_releases_only_that_clients_watcher() {
        let a = temp_root("expire-a");
        let b = temp_root("expire-b");
        let tw = TreeWatch::default();

        let rx = watch_into_channel(&tw, "web-stay", &a);
        let _rx_b = watch_into_channel(&tw, "web-gone", &b);
        tree_release_client(&tw, "web-gone");

        std::thread::sleep(Duration::from_millis(250));
        std::fs::write(a.join("two.txt"), "x").unwrap();

        let seen = saw_root(&rx, &a.to_string_lossy(), Duration::from_secs(5));
        let _ = std::fs::remove_dir_all(&a);
        let _ = std::fs::remove_dir_all(&b);
        assert!(
            seen,
            "expiring web-gone must not release web-stay's watcher"
        );
    }

    /// Tearing down the web surface releases every browser watcher but leaves
    /// the GUI webview's watch running (keep GUI behavior identical).
    #[test]
    fn web_surface_teardown_keeps_the_gui_watcher() {
        let a = temp_root("stop-a");
        let b = temp_root("stop-b");
        let tw = TreeWatch::default();

        let rx = watch_into_channel(&tw, GUI_CLIENT, &a);
        let _rx_b = watch_into_channel(&tw, "web-1", &b);
        tree_release_web_clients(&tw);

        std::thread::sleep(Duration::from_millis(250));
        std::fs::write(a.join("three.txt"), "x").unwrap();

        let seen = saw_root(&rx, &a.to_string_lossy(), Duration::from_secs(5));
        let _ = std::fs::remove_dir_all(&a);
        let _ = std::fs::remove_dir_all(&b);
        assert!(
            seen,
            "th web stop must not kill the GUI's tree watcher"
        );
    }

    /// Ids arriving over the WS bridge are attacker-chosen (the hello frame is
    /// client data): after server-side namespacing none of them — "__gui"
    /// included — may ever address the GUI's registry slot.
    #[test]
    fn ws_client_ids_can_never_address_the_gui_slot() {
        assert_ne!(
            web::ws_client_id(GUI_CLIENT),
            GUI_CLIENT,
            "a WS hello naming itself {GUI_CLIENT:?} must be namespaced away from the GUI key"
        );

        let a = temp_root("spoof-a");
        let tw = TreeWatch::default();
        let rx = watch_into_channel(&tw, GUI_CLIENT, &a);

        // A browser claiming to be the GUI unwatches, then its "expiry" fires,
        // then a web teardown: the GUI's watcher must survive all three.
        let spoof = web::ws_client_id(GUI_CLIENT);
        tree_unwatch_for(&tw, &spoof);
        tree_release_client(&tw, &spoof);
        tree_release_web_clients(&tw);

        std::thread::sleep(Duration::from_millis(250));
        std::fs::write(a.join("four.txt"), "x").unwrap();

        let seen = saw_root(&rx, &a.to_string_lossy(), Duration::from_secs(5));
        let _ = std::fs::remove_dir_all(&a);
        assert!(seen, "a WS client named __gui must not be able to kill the GUI's watcher");
    }
}
