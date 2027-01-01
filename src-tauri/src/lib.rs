// The app, shared by the desktop binary (main.rs) and the iOS/Android shell
// (the `mobile_entry_point` below, linked as a static library by the Xcode
// project in gen/apple). See docs/mobile.md.
//
// `desktop` and `mobile` are tauri-build's cfgs. The mobile build is the
// desktop app minus "this machine": no local shells (portable-pty), no `th`
// CLI or `th web`, no updater, quick terminal, window-state or single
// instance. Commands that only make sense locally are left out of its
// handler, so the UI gets Tauri's "command not found" for them, not a panic.
//
// The modules themselves still build on mobile (cfg-ing out every helper only
// the CLI, `th web` or a local shell reaches would touch most files), so the
// mobile build doesn't warn about the code it leaves unreached; the linker
// drops it. Desktop keeps every lint.
#![cfg_attr(mobile, allow(dead_code, unused_imports))]

mod agent_context;
mod agents;
mod anchors;
mod applog;
// Settings › Appearance › App icon: the chosen Conch icon on the Dock, or
// the iPhone's and iPad's home screen.
#[cfg(any(target_os = "macos", target_os = "ios", test))]
#[cfg_attr(target_os = "ios", allow(dead_code))] // the Dock's half
mod app_icon;
mod assets;
mod claude;
// Settings › Claude mods, and the launch sync that registers them.
pub mod claude_mods;
mod cli;
mod complete;
mod crash;
mod device_key;
mod hang;
#[cfg(target_os = "linux")]
mod desktop_chrome;
#[cfg(target_os = "linux")]
mod linux_picker;
#[cfg(any(target_os = "linux", test))]
mod omarchy;
mod disclaim;
mod fonts;
#[cfg(desktop)]
mod holders;
mod hostspawn;
mod ide;
pub mod jj_install;
pub mod kit;
mod legacy_tmux;
#[cfg(target_os = "ios")]
mod ios_a11y;
#[cfg(target_os = "ios")]
mod ios_keyboard;
#[cfg(target_os = "ios")]
mod ios_lifecycle;
#[cfg(target_os = "ios")]
mod ios_mac_window;
#[cfg(target_os = "ios")]
mod ios_window;
mod lsp;
mod lsp_install;
mod nav;
mod new_agent;
mod ports;
#[cfg(desktop)]
mod quick;
mod quit;
#[cfg(target_os = "macos")]
mod reduce_transparency;
#[cfg(target_os = "macos")]
mod window_buttons;
// The quick terminal is a desktop global-hotkey window; on mobile only its
// label survives, for the window-registry filters that skip it.
#[cfg(mobile)]
mod quick {
    pub const QUICK_WINDOW: &str = "quick";
}
mod remote;
mod scratch;
mod secure_input;
#[cfg(desktop)]
mod clipboard;
// ~/.config/conch/config.toml: parse, write-back and the watcher.
mod config;
mod panes;
mod shells;
// Open in Conch from Spaces: the conch:// link, the ticket redeem and
// the clone, on this computer or on a server (docs/plans/spaces-open.md).
// On every platform: the iPad clones onto its servers.
mod spaces_link;
mod ssh;
#[cfg(target_os = "linux")]
mod update_linux;
mod web;
mod workspace;
mod worktrees;

use hut_core::sync::LockExt;
use ssh::SshConn;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

#[cfg(desktop)]
use portable_pty::{native_pty_system, MasterPty, PtySize};
use tauri::{Emitter, Manager, State};

/// What a mobile build answers a request for a terminal on "this machine":
/// iOS can't spawn a shell (docs/mobile.md, non-goals).
#[cfg(mobile)]
const NO_LOCAL_SHELL: &str = "This device can't run a local shell. Open a terminal on a server instead.";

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
    // Local login shell. Input is queued to a writer thread of its own
    // (hut_core::pane_io::OrderedWriter), so a write blocked on tty
    // backpressure stalls neither its caller (a tokio worker) nor the
    // app-global sessions mutex, and is refused with an error once stuck.
    #[cfg(desktop)]
    Local {
        master: Box<dyn MasterPty + Send>,
        input: hut_core::pane_io::OrderedWriter<Vec<u8>>,
        shell_pid: Option<u32>,
        // Seam to the child's supervisor thread, which owns the Child handle:
        // hangup() posts the escalation request here (hut_core::pty::supervise).
        hangup: Arc<hut_core::pty::Supervision>,
    },
    // A local pane in a shell holder (holders.rs), attached over its socket
    // rather than a PTY of ours.
    #[cfg(desktop)]
    Holder(Arc<holders::Attachment>),
    // Remote shell over SSH; the writable half of the russh PTY channel.
    Remote(Arc<ssh::RemotePty>),
}

impl PtyKind {
    /// The pane backend its writes and resizes go through.
    fn backend(&self) -> &'static dyn panes::PaneBackend {
        panes::backend()
    }
}

struct PtySession {
    kind: PtyKind,
    // Generation of the spawn that claimed this slot, so a spawn that finishes
    // late can tell whether a concurrent kill/respawn took the tab from it.
    spawn_gen: u64,
}

// The supervisor that reaps a local shell and escalates its hangup
// (SIGHUP, then SIGTERM, then SIGKILL) is hut_core::pty::supervise, shared
// with hut-core's own terminals so the two can't drift.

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
    /// more (see hut_core::pty::supervise). This function itself never waits — it runs
    /// under the sessions lock. Remote sessions need none of this: dropping
    /// the channel makes the remote sshd hang up the far shell itself.
    #[cfg(mobile)]
    fn hangup(&self) {}

    #[cfg(desktop)]
    fn hangup(&self) {
        // A holder's pane is let go of, not hung up: the shell stays for
        // the next attach (closing a pane stops it separately, through the
        // backend's kill).
        if let PtyKind::Holder(att) = &self.kind {
            att.detach();
            return;
        }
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
        hangup.hangup(fg, *shell_pid);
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
    // term_id -> label of the GUI window that spawned it. Every window mints
    // its own ids and reaps its previous run's at boot, so the reap has to
    // know whose a shell is: a second window booting must never take the
    // first's. Browser shells are tracked by web::claim_term instead.
    // Written only while `sessions` is held (lock order: `sessions`, then
    // this), so a record and the session it describes change together.
    gui_owners: Mutex<HashMap<String, String>>,
    // Extra windows that have closed (release_gui_window), until open_window
    // hands the label out again. A spawn still in flight from one is refused
    // at its claim rather than leaving a shell no window will ever reap.
    // Same lock discipline as `gui_owners`.
    gui_closed: Mutex<std::collections::HashSet<String>>,
}

/// The login shell when neither the passwd database (Flatpak) nor `$SHELL`
/// names one, as a daemon or a container started without one sees: zsh, the
/// macOS default, where it is installed, else `/bin/sh`. A holder execs what
/// it is given, so a missing `/bin/zsh` (Debian) failed the pane.
#[cfg(desktop)]
fn fallback_shell(exists: impl Fn(&str) -> bool) -> &'static str {
    if exists("/bin/zsh") { "/bin/zsh" } else { "/bin/sh" }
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
///
/// The GUI entry point: records which window owns the shell (see
/// AppState::gui_owners) before spawning, so the claim is in place by the
/// time anything could reap. Browsers come through web dispatch, which claims
/// through web::claim_term and calls pty_spawn_impl.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)] // a Tauri command's args are its wire format
fn pty_spawn(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    state: State<'_, AppState>,
    ssh_mgr: State<'_, ssh::SshManager>,
    term_id: String,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    conn: Option<SshConn>,
    session: Option<String>,
    project: Option<String>,
    px_width: Option<u16>,
    px_height: Option<u16>,
    watch: Option<String>,
) -> Result<u64, String> {
    let owner = Some(webview.label().to_string());
    let size = PtyGrid::new(cols, rows, px_width, px_height);
    let watch = Watch::parse(watch.as_deref())?;
    pty_spawn_impl(app, state, ssh_mgr, term_id, cwd, size, conn, session, project, owner, watch)
}

/// Whether a spawn watches another term.hut's shell rather than running its
/// own (a conch://pane link followed on another device): `"ro"` read-only,
/// `"rw"` with typing allowed. A host's legacy panes only (legacy_tmux.rs
/// remote_watch_cmd).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Watch {
    Own,
    ReadOnly,
    Writable,
}

impl Watch {
    pub(crate) fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw {
            None => Ok(Watch::Own),
            Some("ro") => Ok(Watch::ReadOnly),
            Some("rw") => Ok(Watch::Writable),
            Some(other) => Err(format!("unknown watch mode {other:?}")),
        }
    }
}

/// A terminal's size as the PTY's winsize carries it: cells, and the text
/// area in CSS px (0 when the caller didn't say). The pixels have to be
/// there when the PTY OPENS: a client that attaches with a winsize may take
/// its cell size from it and not re-read it on a later SIGWINCH that leaves
/// the cells alone, so a pixel size that only arrives by resize can leave
/// every sixel scaled for a guess (see pty_resize and ui/src/termImages.js).
#[derive(Clone, Copy)]
pub(crate) struct PtyGrid {
    pub cols: u16,
    pub rows: u16,
    pub px_width: u16,
    pub px_height: u16,
}

impl PtyGrid {
    /// From a command's args, where the pixel size is optional.
    pub(crate) fn new(cols: u16, rows: u16, px_width: Option<u16>, px_height: Option<u16>) -> Self {
        PtyGrid { cols, rows, px_width: px_width.unwrap_or(0), px_height: px_height.unwrap_or(0) }
    }

    #[cfg(desktop)]
    pub(crate) fn pty_size(self) -> PtySize {
        PtySize {
            rows: self.rows,
            cols: self.cols,
            pixel_width: self.px_width,
            pixel_height: self.px_height,
        }
    }
}

/// Record that GUI window `label` owns terminal `term_id` (test seam; spawns
/// claim inside spawn_session).
#[cfg(test)]
fn claim_gui_term(state: &AppState, label: &str, term_id: &str) {
    let _sessions = state.sessions.lock_unpoisoned();
    state.gui_owners.lock_unpoisoned().insert(term_id.to_string(), label.to_string());
}

/// Every surface's spawn body (pty_spawn above, and web dispatch for browser
/// clients). `owner` is the spawning GUI window's label; None for a browser.
#[allow(clippy::too_many_arguments)]
pub(crate) fn pty_spawn_impl(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    ssh_mgr: State<'_, ssh::SshManager>,
    term_id: String,
    cwd: Option<String>,
    size: PtyGrid,
    conn: Option<SshConn>,
    session: Option<String>,
    project: Option<String>,
    owner: Option<String>,
    watch: Watch,
) -> Result<u64, String> {
    let my_gen = state.gen.fetch_add(1, Ordering::SeqCst) + 1;
    if watch != Watch::Own && (conn.is_none() || session.is_none()) {
        return Err("only a shell on a server can be watched".into());
    }
    let installed = spawn_session_owned(&state, &term_id, my_gen, owner.as_deref(), || {
        // Remote anchor: open an SSH PTY channel; the reader task inside
        // spawn_pty emits the same per-tab output / exit events as the local
        // path.
        if let Some(conn) = conn {
            // The remote ladder is the local one rebuilt on `ssh exec`: a
            // session name here means a pane in a holder on the far host
            // rather than a bare login shell, and None means that host can't
            // hold one (or the caller is a browser client, which never gets
            // one). See remote::holders.
            if let Some(name) = session.as_deref() {
                shells::check_session(name)?;
            }
            let remote = ssh_mgr.spawn_pty(
                app,
                &conn,
                cwd,
                size,
                my_gen,
                &term_id,
                session.as_deref(),
                project.as_deref(),
                watch,
            )?;
            return Ok(PtyKind::Remote(Arc::new(remote)));
        }

        // A phone has no local shell: only the SSH branch above exists there.
        #[cfg(mobile)]
        {
            let _ = (&cwd, &project, &term_id);
            Err(NO_LOCAL_SHELL.to_string())
        }
        #[cfg(desktop)]
        {
            // Under Flatpak the shell has to come from the host's passwd
            // database: `$SHELL` here is the runtime's /bin/sh, so reading it
            // hands a bare `sh` to somebody whose shell is zsh. Falls through to
            // the ordinary answer everywhere else.
            let shell = hostspawn::login_shell()
                .or_else(|| std::env::var("SHELL").ok().filter(|s| !s.is_empty()))
                .unwrap_or_else(|| fallback_shell(|p| std::path::Path::new(p).is_file()).into());
            // What a held shell needs from us, and would otherwise not get: its
            // holder outlives this launch, so the IDE port has to be pushed
            // into it rather than inherited.
            let mut inherit: Vec<(String, String)> = Vec::new();
            if let Some(ide) = app.try_state::<ide::IdeServer>() {
                inherit.push(("ENABLE_IDE_INTEGRATION".into(), "true".into()));
                inherit.push(("CLAUDE_CODE_SSE_PORT".into(), ide.port.to_string()));
            }
            // A daemon has no locale; a shell without one has no UTF-8 (see
            // shells::utf8_locale). Goes to a pane's holder AND to the process
            // we spawn here, whichever it is.
            let lang = shells::utf8_locale();
            if let Some(l) = &lang {
                inherit.push(("LANG".into(), l.clone()));
            }
            // Which pane this shell is in, for conch://pane/<id>?line=<n>
            // links (#25). To a pane's holder too.
            // CONCH_PANE_ID, and TERMHUT_PANE_ID as through 26.12.15 for the
            // scripts that read it (hut_core::env).
            let pane_env: Vec<(String, String)> = spaces_link::pane_env(&term_id)
                .map(|(_, v)| hut_core::env::names(hut_core::env::PANE_ID).into_iter().map(|k| (k.to_string(), v.clone())).collect())
                .unwrap_or_default();
            for (k, v) in &pane_env {
                inherit.push((k.clone(), v.clone()));
            }

            // Persistent shell (Tier 3a): the pane backend (panes.rs) holds the
            // login shell itself, in a holder, and hands back what shows it,
            // so from here the cases are the same shape — bytes we forward —
            // and every generation, gate, and replay mechanism downstream
            // keeps working unmodified. A re-attach is still just a pty_spawn.
            //
            // `session` is None whenever the caller opted out, which is what
            // puts the pane back on the plain-login-shell path with Tier 1
            // catching the fall.
            let mut integration_env: Vec<(String, String)> = Vec::new();
            let mut cmd = match session.as_deref() {
                // The pane backend (panes.rs) makes sure the pane exists and
                // says what attaches to it.
                Some(name) => {
                    let project = project.as_deref().ok_or("a persistent shell needs a project")?;
                    let attach = panes::backend().local_attach(&panes::LocalPane {
                        session: name,
                        project,
                        cwd: cwd.as_deref(),
                        shell: &shell,
                        inherit: &inherit,
                        size,
                    })?;
                    match attach {
                        panes::LocalAttach::Pty(cmd) => cmd,
                        // A holder's socket, read here rather than a PTY:
                        // the same per-tab events, the same generation.
                        panes::LocalAttach::Holder(att) => {
                            let out_app = app.clone();
                            let exit_app = app.clone();
                            let size_app = app.clone();
                            let out_event = format!("pty://output/{term_id}");
                            let exit_event = format!("pty://exit/{term_id}");
                            let size_event = format!("pty://size/{term_id}");
                            // The pane's program status (OSC 7501), for the
                            // UI (ui/src/programStatus.js).
                            let status_app = app.clone();
                            let status_event = format!("pty://status/{term_id}");
                            att.on_status(move |records| {
                                web::emit_all(
                                    &status_app,
                                    &status_event,
                                    serde_json::json!({ "gen": my_gen, "records": records }),
                                )
                            });
                            // What its Claude Code mods report, for the
                            // Claude button and its cards
                            // (ui/src/claudeModsModel.js).
                            let mods_app = app.clone();
                            let mods_event = format!("pty://mods/{term_id}");
                            att.on_mods(move |now, job, mods| {
                                web::emit_all(
                                    &mods_app,
                                    &mods_event,
                                    serde_json::json!({ "gen": my_gen, "now": now, "job": job, "mods": mods }),
                                )
                            });
                            att.start(
                                move |bytes| {
                                    web::emit_all(
                                        &out_app,
                                        &out_event,
                                        hut_core::pane_io::output_payload(my_gen, bytes),
                                    )
                                },
                                // The holder's size, for a page another client
                                // took it from (ui/src/resizePolicy.js).
                                move |cols, rows| {
                                    web::emit_all(
                                        &size_app,
                                        &size_event,
                                        serde_json::json!({ "gen": my_gen, "cols": cols, "rows": rows }),
                                    )
                                },
                                move || web::emit_all(&exit_app, &exit_event, serde_json::json!({ "gen": my_gen })),
                            );
                            return Ok(PtyKind::Holder(att));
                        }
                    }
                }
                None => {
                    // A login shell, with OSC 133/7 shell integration unless
                    // the setting is off (shells::plain_launch).
                    let launch = shells::plain_launch(&shell);
                    let mut cmd = disclaim::session_command(std::ffi::OsStr::new(&shell));
                    cmd.args(&launch.args);
                    integration_env = launch.env;
                    cmd
                }
            };
            for (k, v) in &integration_env {
                cmd.env(k, v);
            }
            cmd.env("TERM", "xterm-256color");
            cmd.env("TERM_PROGRAM", "Conch");
            if let Some(l) = &lang {
                cmd.env("LANG", l);
            }
            for (k, v) in &pane_env {
                cmd.env(k, v);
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

            let pair = native_pty_system()
                .openpty(size.pty_size())
                .map_err(|e| e.to_string())?;
            let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
            let shell_pid = child.process_id();
            drop(pair.slave);

            let reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
            let writer = Arc::new(Mutex::new(pair.master.take_writer().map_err(|e| e.to_string())?));
            let input = hut_core::pty::local_input(writer.clone());

            // Forward raw PTY bytes to the webview, batched and base64
            // (hut_core::pane_io::pump_output). Sending bytes (not a lossy
            // String) keeps multi-byte UTF-8 sequences intact across chunk
            // splits; the exit goes after the last of them.
            //
            // The pump also holds the writer until the read side ends, i.e.
            // until no process has the slave open. The writer's last drop
            // types `\n` and VEOF into the pty (portable-pty's Drop), and a
            // client (a legacy pane's) that has not yet acted on its SIGHUP
            // would hand those to the shell it shows as C-j C-d. Held there,
            // the last drop comes after the client is gone (hut_core::pty
            // does the same).
            let app_reader = app.clone();
            let app_exit = app.clone();
            let out_event = format!("pty://output/{term_id}");
            let exit_event = format!("pty://exit/{term_id}");
            hut_core::pane_io::pump_output(
                reader,
                writer,
                move |bytes| web::emit_all(&app_reader, &out_event, hut_core::pane_io::output_payload(my_gen, bytes)),
                move || web::emit_all(&app_exit, &exit_event, serde_json::json!({ "gen": my_gen })),
            );

            // The supervisor owns the child: reaps it (no zombies) and, on
            // hangup, escalates SIGHUP → SIGTERM → SIGKILL until the group is
            // actually gone (see hut_core::pty::supervise).
            let hangup = Arc::new(hut_core::pty::Supervision::default());
            hut_core::pty::supervise(
                child,
                shell_pid,
                hangup.clone(),
                hut_core::pty::HUP_GRACE,
                hut_core::pty::TERM_GRACE,
            );

            Ok(PtyKind::Local {
                master: pair.master,
                input,
                shell_pid,
                hangup,
            })
        }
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
#[cfg(test)]
fn spawn_session(
    state: &AppState,
    term_id: &str,
    my_gen: u64,
    build: impl FnOnce() -> Result<PtyKind, String>,
) -> Result<bool, String> {
    spawn_session_owned(state, term_id, my_gen, None, build)
}

/// spawn_session, recording GUI window `owner` as the shell's owner in the
/// same critical section as the claim (AppState::gui_owners), and refusing it
/// outright if that window has already closed.
fn spawn_session_owned(
    state: &AppState,
    term_id: &str,
    my_gen: u64,
    owner: Option<&str>,
    build: impl FnOnce() -> Result<PtyKind, String>,
) -> Result<bool, String> {
    {
        let mut guard = state.sessions.lock_unpoisoned();
        // A closed window's page may still have a spawn on the wire; its
        // owned shells were already hung up (release_gui_window), and one
        // installed now would belong to nobody.
        if owner.is_some_and(|o| state.gui_closed.lock_unpoisoned().contains(o)) {
            return Err("the window closed".into());
        }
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
        if let Some(o) = owner {
            state.gui_owners.lock_unpoisoned().insert(term_id.to_string(), o.to_string());
        }
    }

    let built = build();

    let mut guard = state.sessions.lock_unpoisoned();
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
                state.gui_owners.lock_unpoisoned().remove(term_id);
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
    let mut sessions = state.sessions.lock_unpoisoned();
    if let Some(old) = sessions.remove(term_id) {
        // Under the sessions lock, so a respawn's claim can't land between
        // the two and be wiped (that shell would read as nobody's).
        state.gui_owners.lock_unpoisoned().remove(term_id);
        old.hangup();
    }
}

/// Drop everything the *previous* run of the calling window owned. Called
/// once, at the top of the frontend's bootstrap.
///
/// Terminal sessions are keyed by the pane keys the frontend mints, and a
/// reload leaves the backend holding the whole previous run: shells that no
/// xterm will ever show again, remote channels still on the wire, threads
/// still emitting `pty://output/<key>` to a listener that no longer exists. Nothing reaps them, because the map's only
/// remover is a `pty_kill` from the page that is now gone.
///
/// A booting page owns no terminals by definition, so every live one its
/// window spawned is by definition an orphan. They are killed outright — a PTY isn't resumable, and
/// the frontend is about to spawn its own. Agent processes are untouched:
/// they're separate processes that outlive us on purpose, and every surface
/// that shows them reads their directories fresh.
///
/// Scoped to the calling window: with File ▸ New Window every window boots on
/// its own schedule, and a second window's boot reaping "everything not a
/// browser's" is exactly what hung up the first window's shells.
#[tauri::command]
fn reap_orphans(webview: tauri::Webview, state: State<'_, AppState>) {
    reap_orphans_impl(&state, webview.label());
}

/// The reap decision seam, testable without Tauri State wrappers: what a
/// booting GUI window may take down (its own previous run) vs what belongs
/// to web clients or to another GUI window and must survive.
fn reap_orphans_impl(state: &AppState, label: &str) {
    let mut sessions = state.sessions.lock_unpoisoned();
    let mut owners = state.gui_owners.lock_unpoisoned();
    sessions.retain(|id, sess| {
        // Sessions owned by a live (or in-grace) web client are not orphans —
        // the web bridge reaps those itself when their client is truly gone.
        // Another window's are its own to reap (on its reload) or to hang up
        // (when it closes, release_gui_window). What's left is ours, or a
        // shell nobody claims, which nothing else would ever collect.
        let keep = web::is_web_owned(id) || owners.get(id).is_some_and(|o| o != label);
        if !keep {
            sess.hangup();
            owners.remove(id);
        }
        keep
    });
}

/// Terminal ids with a session right now, live or still spawning. The boot
/// sweeps in ui/src/shellPersist.js treat these as wanted on top of every open
/// window's persisted panes: a pane another window has just minted is in here
/// (spawn_session claims the slot before its holder is started) before
/// that window has written it to its layout.
#[tauri::command]
fn pty_live_ids(state: State<'_, AppState>) -> Vec<String> {
    state.sessions.lock_unpoisoned().keys().cloned().collect()
}

/// A GUI window other than main is gone for good: hang up the shells it
/// spawned and let go of everything it held under its client id — tree and
/// file watchers, git status stakes, listing tokens, and what SSH hosts keep
/// for it. Its panes and snapshots are the frontend's to retire (it
/// owns the pane keys; see `gui://window-closed` in shellPersist.js).
///
/// Main is deliberately left alone: closing it has always kept the process
/// (and the held shells) for the next main to reap or
/// re-attach, and a `th web` daemon relies on that.
fn release_gui_window(app: &tauri::AppHandle, label: &str) {
    if label == MAIN_WINDOW {
        return;
    }
    if let Some(state) = app.try_state::<AppState>() {
        release_gui_terms(&state, label);
    }
    let client = gui_client_id(label);
    if let Some(tw) = app.try_state::<TreeWatch>() {
        tree_release_client(&tw, &client);
    }
    fs_list_tokens_release(&client);
    if let Some(sessions) = app.try_state::<remote::session::Sessions>() {
        sessions.release_client(&client);
    }
}

/// The GUI windows that count as windows: every webview but the quick
/// terminal's (quick.rs), which is built hidden at boot and is no more a
/// window the user has open than the hotkey is. state.json's `gui` flag,
/// `th web stop`, the shell sweeps and quitting with the last window all go
/// by these.
pub(crate) fn gui_window_labels(app: &tauri::AppHandle) -> Vec<String> {
    app.webview_windows().into_keys().filter(|l| l != quick::QUICK_WINDOW).collect()
}

/// Is any GUI window open (gui_window_labels)?
pub(crate) fn has_gui_window(app: &tauri::AppHandle) -> bool {
    app.webview_windows().keys().any(|l| l != quick::QUICK_WINDOW)
}

/// `label` names a live window again (open_window, quick.rs build): a spawn
/// from its new page must not be refused as one from the closed window that
/// last had the label.
pub(crate) fn reopen_gui_label(app: &tauri::AppHandle, label: &str) {
    if let Some(state) = app.try_state::<AppState>() {
        let _sessions = state.sessions.lock_unpoisoned();
        state.gui_closed.lock_unpoisoned().remove(label);
    }
}

/// Mark `label` closed and hang up every shell it owns, in one critical
/// section with spawn_session's claim: a spawn either claimed first (and is
/// hung up here) or claims after (and is refused).
fn release_gui_terms(state: &AppState, label: &str) {
    let dropped: Vec<PtySession> = {
        let mut sessions = state.sessions.lock_unpoisoned();
        state.gui_closed.lock_unpoisoned().insert(label.to_string());
        let mut owners = state.gui_owners.lock_unpoisoned();
        let ids: Vec<String> = owners.iter().filter(|(_, o)| *o == label).map(|(id, _)| id.clone()).collect();
        ids.iter()
            .filter_map(|id| {
                owners.remove(id);
                sessions.remove(id)
            })
            .collect()
    };
    for sess in dropped {
        sess.hangup();
    }
}

/// The terminals GUI window `label` spawned.
#[cfg(test)]
fn gui_owned_terms(state: &AppState, label: &str) -> Vec<String> {
    state
        .gui_owners
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, o)| *o == label)
        .map(|(id, _)| id.clone())
        .collect()
}

/// The labels of the GUI windows open right now. shellPersist.js unions the
/// persisted panes of exactly these (their uistate blobs) before it sweeps.
#[tauri::command]
fn gui_windows(app: tauri::AppHandle) -> Vec<String> {
    gui_window_labels(&app)
}

/// True if any session — live, or a spawn still in flight (Pending) —
/// occupies this tab slot. The web bridge's failed-spawn unwind checks this:
/// a lost race leaves the winner's session here, and the winner's ownership
/// claim and replay ring must survive the loser's error path.
pub(crate) fn session_occupied(state: &AppState, term_id: &str) -> bool {
    state.sessions.lock_unpoisoned().contains_key(term_id)
}

/// Hang up and drop one session by id — the web bridge's grace-reap for a
/// departed browser client.
pub(crate) fn hangup_session(app: &tauri::AppHandle, term_id: &str) {
    if let Some(state) = app.try_state::<AppState>() {
        kill_session(&state, term_id);
    }
    web::release_term(term_id);
}

/// Current shell cwd (see [`shell_cwd`]) and git branch of the active
/// terminal tab, for the titlebar status. Returns (cwd, branch); branch is None
/// outside a repo. In a jj workspace git's HEAD is detached ("HEAD"), so the
/// branch is yours, else the workspace, else main
/// (`hut_core::vcs::detached_label`).
#[tauri::command(async)]
fn session_info(
    state: State<'_, AppState>,
    term_id: Option<String>,
) -> Result<(Option<String>, Option<String>), String> {
    let pid: Option<u32> = {
        let guard = state.sessions.lock_unpoisoned();
        // Only the local shell has a pid to ask; remote sessions rely on
        // the anchor path for the titlebar readout, so report nothing here.
        term_id.and_then(|id| guard.get(&id)).and_then(|s| match &s.kind {
            #[cfg(desktop)]
            PtyKind::Local { shell_pid, .. } => *shell_pid,
            #[cfg(desktop)]
            PtyKind::Holder(att) => att.shell_pid,
            PtyKind::Remote(_) | PtyKind::Pending => None,
        })
    };
    let Some(pid) = pid else { return Ok((None, None)) };

    let cwd = shell_cwd(pid)?;

    let branch = cwd.as_deref().and_then(|dir| {
        let out = std::process::Command::new("git")
            .args(["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"])
            .output()
            .ok()?;
        if out.status.success() {
            let b = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if b == "HEAD" {
                if let Some(label) = hut_core::vcs::detached_label(std::path::Path::new(dir)) {
                    return Some(label);
                }
            }
            (!b.is_empty()).then_some(b)
        } else {
            None
        }
    });

    Ok((cwd, branch))
}

/// The working directory of local process `pid`. macOS has no /proc, so it
/// asks lsof; Linux reads the /proc link — lsof is often not installed there,
/// and never at /usr/sbin. Under Flatpak the pid is flatpak-spawn's, in the
/// sandbox, not the host shell's, so there's nothing honest to report.
#[cfg(target_os = "macos")]
fn shell_cwd(pid: u32) -> Result<Option<String>, String> {
    let out = std::process::Command::new("/usr/sbin/lsof")
        .args(["-a", "-p", &pid.to_string(), "-d", "cwd", "-Fn"])
        .output()
        .map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|l| l.strip_prefix('n').map(str::to_string)))
}

#[cfg(not(target_os = "macos"))]
fn shell_cwd(pid: u32) -> Result<Option<String>, String> {
    if hostspawn::sessions_run_on_host() {
        return Ok(None);
    }
    Ok(std::fs::read_link(format!("/proc/{pid}/cwd"))
        .ok()
        .map(|p| p.to_string_lossy().into_owned()))
}

// Each session knows whether it's local or remote, so the caller only names the
// tab. A local or holder pane's write only queues (its pane's writer thread
// does the blocking write, hut_core::pane_io::OrderedWriter) and is refused
// with an error the page shows once that pane stops taking input. `(async)`
// because a remote write can still wait on SSH flow control (bounded by
// ssh.rs REMOTE_WRITE_TIMEOUT, on a block_in_place worker) — a plain
// `#[tauri::command]` runs on the main thread, and blocking it freezes the
// window (see ssh.rs).
#[tauri::command(async)]
fn pty_write(state: State<'_, AppState>, term_id: String, data: String) -> Result<(), String> {
    write_session(&state, &term_id, data.as_bytes())
}

fn write_session(state: &AppState, term_id: &str, data: &[u8]) -> Result<(), String> {
    // A local pane's input is queued under the map lock (a push never
    // waits); a holder's and a remote's handle is snapshotted and written
    // with the lock released: a remote write parked on channel backpressure
    // must only stall its own tab, never the app-global sessions mutex.
    enum Target {
        #[cfg(desktop)]
        Holder(Arc<holders::Attachment>),
        Remote(Arc<ssh::RemotePty>),
    }
    // Through the pane backend (panes.rs) the terminal was attached by.
    let (backend, target) = {
        let guard = state.sessions.lock_unpoisoned();
        match guard.get(term_id) {
            Some(s) => (
                s.kind.backend(),
                match &s.kind {
                    #[cfg(desktop)]
                    PtyKind::Local { input, .. } => {
                        return s.kind.backend().write(panes::PaneIo::LocalInput(input), data);
                    }
                    #[cfg(desktop)]
                    PtyKind::Holder(att) => Target::Holder(att.clone()),
                    PtyKind::Remote(remote) => Target::Remote(remote.clone()),
                    PtyKind::Pending => return Err("terminal is still starting".into()),
                },
            ),
            None => return Err("no pty session".into()),
        }
    };
    match target {
        #[cfg(desktop)]
        Target::Holder(att) => backend.write(panes::PaneIo::Holder(&att), data),
        Target::Remote(remote) => backend.write(panes::PaneIo::Remote(&remote), data),
    }
}

/// `px_width`/`px_height` are the text area in CSS px — the winsize's
/// ws_xpixel/ws_ypixel — and optional, so an older caller still resizes.
/// Inline images need them (see PtyGrid, which wants them from the spawn
/// on); chafa, timg and friends size their output from them too.
#[tauri::command(async)]
fn pty_resize(
    state: State<'_, AppState>,
    term_id: String,
    cols: u16,
    rows: u16,
    px_width: Option<u16>,
    px_height: Option<u16>,
) -> Result<(), String> {
    resize_session(&state, &term_id, PtyGrid::new(cols, rows, px_width, px_height))
}

fn resize_session(state: &AppState, term_id: &str, size: PtyGrid) -> Result<(), String> {
    // Through the pane backend (panes.rs) the terminal was attached by.
    let (backend, remote) = {
        let guard = state.sessions.lock_unpoisoned();
        match guard.get(term_id) {
            Some(s) => match &s.kind {
                // A local resize is one non-blocking ioctl — fine under the lock.
                #[cfg(desktop)]
                PtyKind::Local { master, .. } => {
                    return s.kind.backend().resize(panes::PaneIo::LocalMaster(master.as_ref()), size);
                }
                // A holder's is one small frame on a local socket, which its
                // holder reads promptly; with the lock released all the same.
                #[cfg(desktop)]
                PtyKind::Holder(att) => {
                    let (backend, att) = (s.kind.backend(), att.clone());
                    drop(guard);
                    return backend.resize(panes::PaneIo::Holder(&att), size);
                }
                // Remote goes over the wire; send it with the lock released.
                PtyKind::Remote(remote) => (s.kind.backend(), remote.clone()),
                // The spawn in flight got its size at open; the next resize
                // after it lands will apply.
                PtyKind::Pending => return Ok(()),
            },
            None => return Err("no pty session".into()),
        }
    };
    backend.resize(panes::PaneIo::Remote(&remote), size)
}

/// Where a terminal's Claude Code mods are heard: a holder pane's, here or on
/// a host. Any other terminal has none.
enum ModsOf {
    #[cfg(desktop)]
    Here(Arc<holders::Attachment>),
    There(Arc<remote::mods::ModsWatch>),
}

fn mods_of(state: &AppState, term_id: &str) -> Option<ModsOf> {
    match &state.sessions.lock_unpoisoned().get(term_id)?.kind {
        #[cfg(desktop)]
        PtyKind::Holder(att) => Some(ModsOf::Here(att.clone())),
        PtyKind::Remote(remote) => remote.mods().map(ModsOf::There),
        #[allow(unreachable_patterns)]
        _ => None,
    }
}

/// The page draws cards for `mods` of terminal `term_id`'s Claude Code mods,
/// so those may leave the terminal; with none (a phone) they stay, and null
/// is a page that doesn't know yet, or is gone.
#[tauri::command(async)]
fn claude_mods_shown(state: State<'_, AppState>, term_id: String, mods: Option<Vec<String>>) {
    set_mods_shown(&state, &term_id, mods);
}

pub(crate) fn set_mods_shown(state: &AppState, term_id: &str, mods: Option<Vec<String>>) {
    match mods_of(state, term_id) {
        #[cfg(desktop)]
        Some(ModsOf::Here(att)) => att.mods_shown(mods),
        Some(ModsOf::There(watch)) => watch.shows(mods),
        None => {}
    }
}

/// Terminal `term_id` shows background session `job` now (`claude agents`;
/// the page reads the id off its screen, ui/src/claudeJob.js), so its cards
/// are that session's; None: no such session, the pane's own mods again.
/// False when the terminal has no pane to hear mods in (yet).
#[tauri::command(async)]
fn claude_mods_viewing(state: State<'_, AppState>, term_id: String, job: Option<String>) -> Result<bool, String> {
    if job.as_deref().is_some_and(|j| hut_proto::mods::job_pane(j).is_none()) {
        return Err("not a background session's id".into());
    }
    match mods_of(&state, &term_id) {
        #[cfg(desktop)]
        Some(ModsOf::Here(att)) => att.mods_viewing(job),
        Some(ModsOf::There(watch)) => watch.viewing(job),
        None => return Ok(false),
    }
    Ok(true)
}

/// A card's button, back to its mod in terminal `term_id`'s pane.
#[tauri::command(async)]
fn claude_mod_action(
    state: State<'_, AppState>,
    term_id: String,
    r#mod: String,
    action: String,
    target: Option<String>,
) -> Result<bool, String> {
    match mods_of(&state, &term_id).ok_or("no Claude session is heard in that tab")? {
        #[cfg(desktop)]
        ModsOf::Here(att) => att.mods_act(r#mod, action, target)?,
        ModsOf::There(watch) => watch.act(r#mod, action, target)?,
    }
    Ok(true)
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
pub(crate) fn fs_list_token_start(client: &str, path: &str, token: u64) -> bool {
    let mut g = FS_LIST_TOKENS.lock_unpoisoned();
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
pub(crate) fn fs_list_token_stale(client: &str, path: &str, token: u64) -> bool {
    FS_LIST_TOKENS
        .lock()
        .unwrap()
        .get(&(client.to_string(), path.to_string()))
        .is_some_and(|latest| *latest > token)
}

/// Forget a departed client's listing generations (a closed window's).
pub(crate) fn fs_list_tokens_release(client: &str) {
    FS_LIST_TOKENS.lock_unpoisoned().retain(|(c, _), _| c != client);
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
/// server-side BEFORE the cap, so a huge ignored build/ can't crowd out
/// real source files. An SSH workspace's listing is its conch-server's.
#[tauri::command(async)]
fn fs_list(
    path: String,
    include_ignored: Option<bool>,
    sort: Option<String>,
    token: Option<u64>,
    conn: Option<SshConn>,
    webview: tauri::Webview,
) -> Result<serde_json::Value, String> {
    let client = gui_client_id(webview.label());
    fs_list_impl(&path, include_ignored, sort, token, conn.as_ref(), &client)
}

/// Command + WS-dispatch shared body: browsers come through web dispatch with
/// their own client id so their listing generations never collide with the
/// GUI's (or each other's).
pub(crate) fn fs_list_impl(
    path: &str,
    include_ignored: Option<bool>,
    sort: Option<String>,
    token: Option<u64>,
    conn: Option<&SshConn>,
    client: &str,
) -> Result<serde_json::Value, String> {
    remote::local_only(conn)?;
    let stale = |t: u64| serde_json::json!({ "stale": true, "token": t });
    if let Some(t) = token {
        if fs_list_token_start(client, path, t) {
            return Ok(stale(t));
        }
    }
    let include_ignored = include_ignored.unwrap_or(true);
    let sort = hut_core::fs::Sort::parse(sort.as_deref());
    let listing =
        hut_core::fs::list(std::path::Path::new(path), include_ignored, sort).map_err(|e| e.to_string())?;
    if let Some(t) = token {
        if fs_list_token_stale(client, path, t) {
            return Ok(stale(t));
        }
    }
    let mut reply = serde_json::to_value(listing).map_err(|e| e.to_string())?;
    reply["token"] = serde_json::json!(token);
    Ok(reply)
}

#[cfg(test)]
mod fs_list_tests {
    use super::*;

    // The listing itself (exclusions, sort, gitignore, symlinks) is tested
    // in hut-core (crates/hut-core/tests/fs.rs); the per-client tokens stay
    // here with the command.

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
}

/// The main GUI window's client id in the per-client registries (tree and
/// file watches, git status, fs_list tokens, a remote session's intents).
/// Browsers get their per-page clientId from the WS bridge; the webview's IPC
/// has no client notion, so each window rides under a key derived from its
/// label (see gui_client_id).
pub(crate) const GUI_CLIENT: &str = "__gui";

/// The label of the window tauri.conf.json describes: the one every launch,
/// Dock click and `th <path>` opens. Windows from File ▸ New Window are
/// `win-<n>` (open_window).
pub(crate) const MAIN_WINDOW: &str = "main";

/// A GUI window's client id. `main` keeps the bare [`GUI_CLIENT`] its state
/// always lived under; every other window gets its own, or a second window's
/// fs_watch would replace the first's watcher (one tree root per client) and
/// its git status unwatch would drop the first's stake. WS ids are namespaced
/// `web:` (web::ws_client_id), so no browser can present one of these.
pub(crate) fn gui_client_id(label: &str) -> String {
    if label == MAIN_WINDOW {
        GUI_CLIENT.to_string()
    } else {
        format!("{GUI_CLIENT}:{label}")
    }
}

/// Whether a registry key belongs to a GUI window rather than a browser: what
/// the web surface's teardown must leave standing.
pub(crate) fn is_gui_client(client: &str) -> bool {
    client == GUI_CLIENT || client.starts_with("__gui:")
}

#[derive(Default)]
pub(crate) struct TreeWatch {
    // client id -> (watched root, its watcher). Each client watches at most
    // one tree root at a time (the frontend re-roots by re-watching), and
    // dropping a watcher stops it. Keyed per client so one client's
    // watch/unwatch never touches another's — the GUI and every browser have
    // independent active anchors under serve-web.
    watchers: Mutex<HashMap<String, (String, hut_core::watch::Watches)>>,
    // client id -> watcher over that client's open editor files (the
    // fs://file-changed feed). Separate from `watchers`: open buffers can
    // live outside the tree root, and re-rooting the tree must not drop them.
    file_watchers: Mutex<HashMap<String, hut_core::watch::Watches>>,
}

/// One registration's watcher: hut_core's (the one conch-server runs), with
/// its payloads handed to `emit`.
fn watches_into(emit: impl Fn(serde_json::Value) + Send + Sync + 'static) -> hut_core::watch::Watches {
    hut_core::watch::Watches::new(Arc::new(move |_event: &str, payload: serde_json::Value| emit(payload)))
}

/// Registry seam: register `client`'s recursive watch on `path`. Changed
/// paths are reported to `emit` as the fs://changed payload `{ root, dirs }`
/// (hut_core::watch: parent dirs of changed paths, sorted, deduped and
/// coalesced, with anything under a hut_core::fs::EXCLUDED subtree dropped).
/// Replaces only THIS client's previous watcher (one tree root per client at
/// a time).
pub(crate) fn tree_watch_for(
    state: &TreeWatch,
    client: &str,
    path: &str,
    emit: impl Fn(serde_json::Value) + Send + Sync + 'static,
) -> Result<(), String> {
    // The tree watch also records the local history of the files it sees
    // change (hut_core::history). Never in this crate's tests: their temp
    // trees must not land in the user's ~/.term-hut/history.
    let history = if cfg!(test) { None } else { hut_core::history::History::from_env() };
    let watcher = watches_into(emit).with_history(history);
    watcher.watch_tree(client, path).map_err(|e| e.to_string())?;
    // Insert under the lock, drop any replaced watcher after releasing it —
    // stopping a notify backend can wait on its event thread, and that thread
    // must never need this lock to finish.
    let replaced = {
        let mut g = state.watchers.lock_unpoisoned();
        g.insert(client.to_string(), (path.to_string(), watcher))
    };
    drop(replaced);
    Ok(())
}

/// Registry seam: watch `paths` (a client's open editor files) and report the
/// changed ones to `emit` as the fs://file-changed payload `{ paths }`, each
/// by the path it was registered under (hut_core::watch watches the parent
/// directories, so atomic replaces are seen, and filters untracked siblings
/// out). Replaces only THIS client's previous file watcher; an empty list
/// just drops it.
pub(crate) fn file_watch_for(
    state: &TreeWatch,
    client: &str,
    paths: Vec<String>,
    emit: impl Fn(serde_json::Value) + Send + Sync + 'static,
) -> Result<(), String> {
    if paths.is_empty() {
        let removed = { state.file_watchers.lock_unpoisoned().remove(client) };
        drop(removed);
        return Ok(());
    }
    let watcher = watches_into(emit);
    watcher.watch_files(client, paths).map_err(|e| e.to_string())?;
    // Same locking discipline as tree_watch_for: insert under the lock, drop
    // any replaced watcher after releasing it.
    let replaced = {
        let mut g = state.file_watchers.lock_unpoisoned();
        g.insert(client.to_string(), watcher)
    };
    drop(replaced);
    Ok(())
}

/// Registry seam: `client` no longer wants its tree watched (sidebar closed
/// or anchor cleared on that client). Other clients' watchers are untouched.
pub(crate) fn tree_unwatch_for(state: &TreeWatch, client: &str) {
    let removed = { state.watchers.lock_unpoisoned().remove(client) };
    drop(removed);
}

/// A web client is truly gone (WS disconnect grace expired): release its
/// watchers (tree root and open files). Called from web::client_disconnected's
/// expiry path.
pub(crate) fn tree_release_client(state: &TreeWatch, client: &str) {
    tree_unwatch_for(state, client);
    let removed = { state.file_watchers.lock_unpoisoned().remove(client) };
    drop(removed);
    // Its git status watches go too (repos still watched by other clients
    // keep polling; only this client's stake is released).
    worktrees::git_watch_release_client(client);
}

/// The web surface is being torn down: every browser client's watcher goes;
/// every GUI window's must survive.
pub(crate) fn tree_release_web_clients(state: &TreeWatch) {
    // Take the browsers' out under the lock, drop them after (see
    // tree_watch_for on why a watcher never drops under this lock).
    fn take_web<V>(m: &Mutex<HashMap<String, V>>) -> Vec<V> {
        let mut g = m.lock_unpoisoned();
        let web: Vec<String> = g.keys().filter(|c| !is_gui_client(c)).cloned().collect();
        web.iter().filter_map(|c| g.remove(c)).collect()
    }
    drop(take_web(&state.watchers));
    drop(take_web(&state.file_watchers));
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
    // An SSH workspace's tree is watched by its conch-server.
    remote::local_only(conn.as_ref())?;
    tree_watch_for(state, client, &path, move |payload| {
        web::emit_all(&app, "fs://changed", payload);
    })
}

/// Watch the tree root recursively and emit the parent directories of changed
/// paths on fs://changed, so the sidebar can re-list just those. GUI webview
/// entry point; browsers reach fs_watch_for_client through web dispatch with
/// their own client id.
///
/// Queued (WatchQueue), not run here: this is a main-thread command, and the
/// re-root it does on every workspace switch starts one FSEvents stream and
/// stops another — work the main thread has no business waiting on.
#[tauri::command]
fn fs_watch(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    queue: State<'_, WatchQueue>,
    path: String,
    conn: Option<SshConn>,
) -> Result<(), String> {
    let client = gui_client_id(webview.label());
    queue.run(move || {
        let state = app.state::<TreeWatch>();
        if let Err(e) = fs_watch_for_client(app.clone(), &state, &client, path, conn) {
            eprintln!("fs_watch: {e}");
        }
    });
    Ok(())
}

/// Command + WS-dispatch shared path: drop `client`'s recursive tree watcher,
/// leaving every other client's alone. Mirror of fs_watch_for_client.
pub(crate) fn fs_unwatch_for_client(state: &TreeWatch, client: &str) {
    tree_unwatch_for(state, client);
}

/// Stop watching the tree root (sidebar closed or anchor cleared). GUI webview
/// entry point; browsers reach fs_unwatch_for_client through web dispatch with
/// their own client id.
/// Queued behind any fs_watch before it, as fs_watch says.
#[tauri::command]
fn fs_unwatch(app: tauri::AppHandle, webview: tauri::Webview, queue: State<'_, WatchQueue>) -> Result<(), String> {
    let client = gui_client_id(webview.label());
    queue.run(move || fs_unwatch_for_client(&app.state::<TreeWatch>(), &client));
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
/// set drops the watcher. Remote buffers are never registered here: an SSH
/// workspace's files are its conch-server's to watch. GUI webview entry point; browsers
/// reach fs_watch_files_for_client through web dispatch with their client id.
/// Queued, as fs_watch says: each set replaces the last, so they must land in
/// the order they were sent.
#[tauri::command]
fn fs_watch_files(
    app: tauri::AppHandle,
    webview: tauri::Webview,
    queue: State<'_, WatchQueue>,
    paths: Vec<String>,
) -> Result<(), String> {
    let client = gui_client_id(webview.label());
    queue.run(move || {
        let state = app.state::<TreeWatch>();
        if let Err(e) = fs_watch_files_for_client(app.clone(), &state, &client, paths) {
            eprintln!("fs_watch_files: {e}");
        }
    });
    Ok(())
}

/// The GUI's watcher registrations, run off the main thread on one worker, in
/// the order they were sent. fs_watch / fs_unwatch / fs_watch_files are
/// fire-and-forget from the page and must land in order (an unwatch overtaking
/// the watch after it would leave the tree blind), which is what kept them on
/// the main thread; this keeps the order and frees the thread.
pub(crate) struct WatchQueue(Mutex<std::sync::mpsc::Sender<Box<dyn FnOnce() + Send>>>);

impl WatchQueue {
    fn new() -> WatchQueue {
        let (tx, rx) = std::sync::mpsc::channel::<Box<dyn FnOnce() + Send>>();
        let spawned = std::thread::Builder::new().name("watch-queue".into()).spawn(move || {
            for job in rx {
                crash::guard("a watcher registration", job);
            }
        });
        if let Err(e) = spawned {
            eprintln!("watch queue failed to start: {e}");
        }
        WatchQueue(Mutex::new(tx))
    }

    fn run(&self, job: impl FnOnce() + Send + 'static) {
        let _ = self.0.lock_unpoisoned().send(Box::new(job));
    }
}

/// Read a text file for the editor pane. Caps size and rejects non-UTF-8
/// (binary) files so the webview never tries to load a huge/garbage buffer.
/// With `with_hash` the reply is `{text, hash}`, the hash being the base
/// hash a conflict-checked save sends back (the same contract as an SSH
/// workspace served by conch-server).
#[tauri::command(async)]
fn fs_read_text(path: String, with_hash: Option<bool>, conn: Option<SshConn>) -> Result<serde_json::Value, String> {
    remote::local_only(conn.as_ref())?;
    let text = hut_core::fs::read_text(std::path::Path::new(&path)).map_err(|e| e.to_string())?;
    if with_hash == Some(true) {
        let hash = hut_core::fs::content_hash(text.as_bytes());
        return Ok(serde_json::json!({ "text": text, "hash": hash }));
    }
    Ok(serde_json::Value::String(text))
}

/// Write the editor buffer back to disk (autosave). Refuses to create a new
/// file or clobber a directory — the path must already be a regular file.
/// With `base_hash` (hex SHA-256 of what the editor loaded) a file that
/// changed underneath is refused with a `conflict:` error instead of being
/// overwritten; without it the save is unconditional. An SSH workspace's
/// saves are its conch-server's, with the same check. Either way the save is
/// recorded in the file's host's local history (hut_core::history), which
/// never fails or delays it beyond its own bookkeeping.
#[tauri::command(async)]
fn fs_write_text(path: String, contents: String, base_hash: Option<String>, conn: Option<SshConn>) -> Result<(), String> {
    remote::local_only(conn.as_ref())?;
    let p = std::path::Path::new(&path);
    let write = || hut_core::fs::write_text(p, &contents, base_hash.as_deref());
    let saved = if cfg!(test) { write() } else { hut_core::history::around_save(p, &contents, write) };
    saved.map(|_| ()).map_err(|e| e.to_string())
}

/// The local history's versions of `path` (improvement #6), newest first,
/// with the store's size and limits: `{entries, bytes, cap, days, dir}`.
/// An SSH workspace's history is its host's, through its conch-server.
#[tauri::command(async)]
fn history_list(path: String, conn: Option<SshConn>) -> Result<serde_json::Value, String> {
    remote::local_only(conn.as_ref())?;
    Ok(hut_core::history::list_cmd(&path))
}

/// One local-history version's text, by its content hash.
#[tauri::command(async)]
fn history_read(hash: String, conn: Option<SshConn>) -> Result<String, String> {
    remote::local_only(conn.as_ref())?;
    hut_core::history::read_cmd(&hash).map_err(|e| e.to_string())
}

/// Announce a restore the timeline is about to save (`from`: the restored
/// version's timestamp) and return its text's hash. Nothing is recorded
/// here: the editor's save of exactly that text, if it lands, is what the
/// host records as the restore — so a save that never happens leaves no entry.
#[tauri::command(async)]
fn history_record(path: String, contents: String, from: Option<u64>, conn: Option<SshConn>) -> Result<serde_json::Value, String> {
    remote::local_only(conn.as_ref())?;
    hut_core::history::restore_cmd(&path, &contents, from).map_err(|e| e.to_string())
}

/// The rename/copy-in conflict flags as hut-core's option. keep-both wins
/// over overwrite when both are set, as it always has.
fn on_conflict(overwrite: bool, keep_both: bool) -> hut_core::fs::OnConflict {
    use hut_core::fs::OnConflict;
    match (overwrite, keep_both) {
        (_, true) => OnConflict::KeepBoth,
        (true, false) => OnConflict::Overwrite,
        (false, false) => OnConflict::Refuse,
    }
}

/// How the local app discards a destination being overwritten: into the
/// Finder's Trash behind the guard, never a permanent delete (short of a
/// dangling symlink, which [`trash_guarded`] unlinks).
fn trash_discard(p: &std::path::Path) -> Result<(), hut_core::CoreError> {
    trash_guarded(p).map_err(hut_core::CoreError::Io)
}

/// Create an empty file or a directory for the sidebar's new-file/new-folder
/// actions. Never clobbers: an existing path is an error, not an overwrite.
#[tauri::command(async)]
fn fs_create(path: String, is_dir: bool, conn: Option<SshConn>) -> Result<(), String> {
    remote::local_only(conn.as_ref())?;
    hut_core::fs::create(std::path::Path::new(&path), is_dir).map_err(|e| e.to_string())
}

/// Rename/move a tree entry. An existing `to` errs with `exists:` unless the
/// caller opted into `overwrite` (target is trashed first) or `keep_both`
/// (a free "name 2"-style sibling is picked). Returns `{ path }` — the
/// destination actually used, which keep_both may have changed. A move across
/// filesystems falls back to copy + delete, since rename can't cross devices.
#[tauri::command(async)]
fn fs_rename(
    from: String,
    to: String,
    overwrite: Option<bool>,
    keep_both: Option<bool>,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    remote::local_only(conn.as_ref())?;
    let (overwrite, keep_both) = (overwrite.unwrap_or(false), keep_both.unwrap_or(false));
    let dest = hut_core::fs::rename(
        std::path::Path::new(&from),
        std::path::Path::new(&to),
        on_conflict(overwrite, keep_both),
        &trash_discard,
    )
    .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "path": dest.to_string_lossy() }))
}

/// Delete via Finder so the entry lands in the Trash and stays recoverable.
/// A hard `remove_dir_all` from a sidebar click is far too easy to misfire.
/// An SSH workspace's deletes are its conch-server's: a remote host has no
/// Trash, so there they are hut-core's guarded permanent delete.
#[tauri::command(async)]
fn fs_trash(path: String, conn: Option<SshConn>) -> Result<(), String> {
    remote::local_only(conn.as_ref())?;
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Err("path no longer exists".into());
    }
    trash_guarded(p)
}

/// Guard + trash: canonicalize (so `..` segments and symlinks can't disguise
/// a protected path), refuse the untouchables, then Finder-trash the path as
/// given (a symlink is trashed as the link, not its target).
///
/// A dangling symlink has no target to canonicalize, so it's guarded by
/// where the link itself really is (its parent canonicalized) and then
/// unlinked: all it holds is the path it points at, and hut-core treats such
/// a link as a taken destination, so an overwrite's Replace must be able to
/// clear it.
fn trash_guarded(p: &std::path::Path) -> Result<(), String> {
    let dangling = std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink())
        && std::fs::metadata(p).is_err();
    let canon = if dangling {
        let (Some(parent), Some(name)) = (p.parent(), p.file_name()) else {
            return Err("refusing to delete a root path".into());
        };
        std::fs::canonicalize(parent).map(|d| d.join(name))
    } else {
        std::fs::canonicalize(p)
    }
    .map_err(|e| e.to_string())?;
    let home = std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .and_then(|h| std::fs::canonicalize(h).ok());
    if let Some(reason) = trash_refusal(&canon, home.as_deref()) {
        return Err(reason);
    }
    if dangling {
        return std::fs::remove_file(&canon).map_err(|e| e.to_string());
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
/// Trash-preserving deletion (Put Back works); POSIX file coercion needs an
/// absolute path, which the tree always supplies.
#[cfg(target_os = "macos")]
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

/// Trash `path` (already guarded) the way the desktop's file manager does:
/// GLib's `g_file_trash` follows the freedesktop Trash spec (restorable from
/// Files/Dolphin), and inside a Flatpak it goes through the Trash portal —
/// the sandbox's own data dir would hide it from the host's Trash.
#[cfg(target_os = "linux")]
fn trash_local(path: &str) -> Result<(), String> {
    use gio::prelude::FileExt;
    gio::File::for_path(path)
        .trash(gio::Cancellable::NONE)
        .map_err(|e| e.message().to_string())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn trash_local(_path: &str) -> Result<(), String> {
    Err("moving to the Trash isn't supported on this platform".into())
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
/// An SSH workspace's head read is its conch-server's.
#[tauri::command(async)]
fn fs_read_head(
    path: String,
    max: Option<u64>,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    use std::io::Read as _;
    remote::local_only(conn.as_ref())?;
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
/// An SSH workspace's drop is sent to its conch-server with the dropped
/// item's contents (`remote::session`). An existing name in the destination
/// errs with `exists:` unless the caller opted into `overwrite` or
/// `keep_both`, same semantics as fs_rename. Returns `{ path }` — the
/// destination actually used.
#[tauri::command(async)]
fn fs_copy_in(
    src: String,
    dest_dir: String,
    overwrite: Option<bool>,
    keep_both: Option<bool>,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    remote::local_only(conn.as_ref())?;
    let (overwrite, keep_both) = (overwrite.unwrap_or(false), keep_both.unwrap_or(false));
    let target = hut_core::fs::copy_in(
        std::path::Path::new(&src),
        std::path::Path::new(&dest_dir),
        on_conflict(overwrite, keep_both),
        &trash_discard,
    )
    .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "path": target.to_string_lossy() }))
}

/// Raw bytes of a local file, for a Finder drop onto the window. Tauri's
/// drag-drop hands the webview a path, not a File object, so the read has to
/// come back through here. Returned as a raw-bytes IPC response (like
/// pty output), not a JSON number array.
/// Also the source for the editor's image/media/hex previews, which is why it
/// takes a conn: those open under whichever anchor owns the file.
#[tauri::command(async)]
fn fs_read_bytes(path: String, conn: Option<SshConn>) -> Result<tauri::ipc::Response, String> {
    remote::local_only(conn.as_ref())?;
    hut_core::fs::read_bytes(std::path::Path::new(&path))
        .map(tauri::ipc::Response::new)
        .map_err(|e| e.to_string())
}

/// Reveal an entry in the platform's file manager, selected in its enclosing
/// folder: Finder on macOS; on Linux whichever manager owns
/// org.freedesktop.FileManager1 (Files, Dolphin, Nemo…), or the enclosing
/// folder opened plainly when none does.
#[tauri::command(async)]
fn fs_reveal(path: String, conn: Option<SshConn>) -> Result<(), String> {
    // Only meaningful locally; on a remote anchor there's no host file manager
    // to drive, so this is a silent no-op (the menu hides the entry there).
    if conn.is_some() {
        return Ok(());
    }
    if !std::path::Path::new(&path).exists() {
        return Err("path no longer exists".into());
    }
    reveal_local(&path)
}

#[cfg(target_os = "macos")]
fn reveal_local(path: &str) -> Result<(), String> {
    let out = std::process::Command::new("open")
        .args(["-R", path])
        .output()
        .map_err(|e| format!("open failed: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

#[cfg(target_os = "linux")]
fn reveal_local(path: &str) -> Result<(), String> {
    tauri_plugin_opener::reveal_item_in_dir(path).map_err(|e| e.to_string())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn reveal_local(_path: &str) -> Result<(), String> {
    Err("not supported on this platform".into())
}

/// Fuzzy file search under `root` for the @-mention typeahead. Bounded walk
/// (skips heavy/hidden dirs, caps the number visited) so it stays snappy on
/// large trees. Returns repo-relative paths whose basename subsequence-matches
/// `query`, best matches first.
#[tauri::command(async)]
fn fs_search(root: String, query: String, conn: Option<SshConn>) -> Result<Vec<String>, String> {
    remote::local_only(conn.as_ref())?;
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
            if name.starts_with('.') || hut_core::fs::walk_excluded(&name) {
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
// fs_search above matches *names*; this matches *contents*, with
// hut_core::search (a gitignore-aware, binary-safe walk), the same search an
// SSH workspace's conch-server runs.

/// Search file *contents* under `root` for the ⌘⇧F panel: hut-core's walk,
/// following symlinks as the local arm always has (a linked directory's hits
/// come back under the link too). Returns `{ matches: [{path, lineNumber,
/// lineText, ranges}], capped }`.
#[tauri::command(async)]
fn content_search(
    root: String,
    query: String,
    is_regex: bool,
    case_sensitive: bool,
    whole_word: bool,
    conn: Option<SshConn>,
) -> Result<serde_json::Value, String> {
    use hut_core::search;
    remote::local_only(conn.as_ref())?;
    let q = search::Query { text: query, is_regex, case_sensitive, whole_word };
    let results =
        search::content_search(std::path::Path::new(&root), &q, search::Options { follow_symlinks: true })
            .map_err(|e| e.to_string())?;
    serde_json::to_value(results).map_err(|e| e.to_string())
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
    // Not the predefined Quit: that one is `-[NSApp terminate:]` straight
    // away, and quitting has to let the windows flush first (quit.rs).
    let quit_item = MenuItemBuilder::new("Quit Conch")
        .id("quit")
        .accelerator("CmdOrCtrl+Q")
        .build(app)?;
    let app_menu = SubmenuBuilder::new(app, "Conch")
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
        .item(&quit_item)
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
    // File: each item's id is its entry in ui/src/keys.js's KEYMAP (`menu`),
    // which runs it; the accelerators are that table's chords.
    let item = |id: &str, label: &str, keys: &str| {
        MenuItemBuilder::new(label).id(id).accelerator(keys).build(app)
    };
    let file_menu = SubmenuBuilder::new(app, "File")
        .item(&item("new-file", "New File", "CmdOrCtrl+N")?)
        .item(&item("new-folder", "New Folder", "Alt+CmdOrCtrl+N")?)
        .item(&item("new-tab", "New Tab", "CmdOrCtrl+T")?)
        .item(&item("new-panel", "New Panel", "Shift+CmdOrCtrl+T")?)
        .item(&item("new-agent", "New Agent…", "Shift+CmdOrCtrl+N")?)
        .item(&item("new-window", "New Window", "Alt+Shift+CmdOrCtrl+N")?)
        .separator()
        .item(&item("open-project", "Open Project…", "Alt+CmdOrCtrl+O")?)
        .item(&item("connect-server", "Connect to Server…", "Ctrl+Super+O")?)
        .item(&item("switch-project", "Switch Project…", "CmdOrCtrl+P")?)
        .item(&item("quick-open", "Go to File…", "CmdOrCtrl+O")?)
        .separator()
        .item(&item("save", "Save", "CmdOrCtrl+S")?)
        .separator()
        .item(&item("close-tab", "Close Tab", "Shift+CmdOrCtrl+W")?)
        .close_window()
        .build()?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .fullscreen()
        .build()?;
    // Help: the two ways to find a shortcut — the ⌘⇧/ sheet and the ⌘⇧P
    // palette (keys.js KEYMAP rows "cheat-sheet" / "command-palette").
    let help_menu = SubmenuBuilder::new(app, "Help")
        .item(&item("cheat-sheet", "Keyboard Shortcuts", "Shift+CmdOrCtrl+Slash")?)
        .item(&item("command-palette", "Command Palette…", "Shift+CmdOrCtrl+P")?)
        .build()?;
    let menu = MenuBuilder::new(app)
        .items(&[&app_menu, &file_menu, &edit_menu, &window_menu, &help_menu])
        .build()?;
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| {
        crash::guard("menu event", || match event.id().as_ref() {
            "settings" => emit_to_focused(app, "menu://settings", "settings"),
            "check-updates" => spawn_manual_update_check(app),
            "quit" => quit::menu_quit(app),
            // Handled here rather than by the window in front: there may be no
            // window at all (a `th web` daemon showing only its menu bar).
            "new-window" => open_window(app),
            id => emit_to_focused(app, "menu://action", id),
        });
    });
    Ok(())
}

/// A menu pick belongs to the window in front, not to every window (and never
/// to served browser pages, which have no menu bar). Every webview hears a
/// global event, so the payload names its window and ui/src/tauri.js's
/// `forThisWindow` drops the others' — `{ id, window }`.
///
/// Not while the quick terminal has focus: it is one shell, with no tabs or
/// files for a File-menu pick to act on, and the window behind it isn't the
/// one being looked at (⇧⌘W would close a tab there). Only ⌘, gets through,
/// and brings that window forward to open Settings in.
#[cfg(target_os = "macos")]
fn emit_to_focused(app: &tauri::AppHandle, event: &str, id: &str) {
    if quick::is_focused(app) {
        if event != "menu://settings" {
            return;
        }
        // Settings opens in a real window, which is behind this one: put
        // the quick terminal away and bring that window forward first, or
        // the modal opens where nobody can see it.
        quick::dismiss(app);
        match front_window(app).and_then(|l| app.get_webview_window(&l)) {
            Some(w) => {
                let _ = w.show();
                let _ = w.set_focus();
            }
            // No window to open it in (a `th web` daemon): open main. Its
            // page isn't up to hear the event yet; ⌘, again will be.
            None => {
                create_main_window(app);
                return;
            }
        }
    }
    if let Some(label) = front_window(app) {
        let _ = app.emit(event, serde_json::json!({ "id": id, "window": label }));
    }
}

/// The GUI window a request with no window of its own belongs to: the focused
/// one, else main, else any. None with no GUI window at all (a headless
/// `th web`). Menu picks and Claude's IDE tool calls (ide.rs) both use it.
///
/// Never the quick terminal (quick.rs): it is one shell, not a window that
/// opens Settings or a diff, so ⌘, or an IDE call made from it lands on the
/// window behind.
pub(crate) fn front_window(app: &tauri::AppHandle) -> Option<String> {
    let windows = app.webview_windows();
    pick_front(
        windows
            .iter()
            .filter(|(l, _)| l.as_str() != quick::QUICK_WINDOW)
            .map(|(l, w)| (l.as_str(), w.is_focused().unwrap_or(false))),
    )
}

/// front_window's choice, over (label, focused) pairs.
fn pick_front<'a>(windows: impl Iterator<Item = (&'a str, bool)>) -> Option<String> {
    let all: Vec<(&str, bool)> = windows.collect();
    all.iter()
        .find(|(_, f)| *f)
        .or_else(|| all.iter().find(|(l, _)| *l == MAIN_WINDOW))
        .or_else(|| all.iter().min_by_key(|(l, _)| *l))
        .map(|(l, _)| l.to_string())
}

/// Let the HTML preview read the assets sitting next to a page it just opened.
/// The frontend calls this with the file's own directory and nothing else; see
/// assets.rs for why the scheme refuses everything it wasn't pointed at.
///
/// Answers the URL host the page's <base> goes under (assetBase in
/// preview.js), or null for a directory that can't be granted.
#[tauri::command]
fn asset_grant_dir(dir: String, conn: Option<SshConn>) -> Option<String> {
    assets::grant(conn.as_ref(), &dir)
}

/// A granted asset's bytes: read here for this machine, or through the
/// server's conch-server session (whose `fs_read_bytes` answers `{$bin}`).
pub(crate) async fn asset_bytes(app: &tauri::AppHandle, origin: assets::Origin, path: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    let Some(conn) = assets::remote(origin) else {
        let path = path.to_string();
        return tauri::async_runtime::spawn_blocking(move || std::fs::read(path).ok()).await.ok().flatten();
    };
    let sessions = app.try_state::<remote::session::Sessions>()?;
    let reply = sessions.call(&conn, "fs_read_bytes", serde_json::json!({ "path": path })).await.ok()?;
    base64::engine::general_purpose::STANDARD.decode(reply.get("$bin")?.as_str()?).ok()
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
    hut_core::fs::repo_root(dir).unwrap_or(dir).to_path_buf()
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
        state.0.lock_unpoisoned().extend(items);
    }
    create_main_window(app);
    let _ = app.emit("file://open", ());
}

/// Drain the queue. Deliberately GUI-only (not `web::emit_all` / not exposed to
/// browser clients): these are paths on *this* machine, delivered by this
/// machine's Finder, and a browser tab across the LAN claiming them would both
/// steal them from the webview and ask for a file its own user never opened.
///
/// Main's alone, too: queue_opens puts main on screen for them, and a second
/// window draining at its own boot would steal a Finder open meant for it.
#[tauri::command]
fn take_pending_opens(webview: tauri::Webview, state: State<PendingOpen>) -> Vec<serde_json::Value> {
    if webview.label() != MAIN_WINDOW {
        return Vec::new();
    }
    std::mem::take(&mut *state.0.lock_unpoisoned())
}

/// Create (or focus) the main window. Built on demand from the `create: false`
/// entry in tauri.conf.json so `th web` can run headless with the same
/// binary, and so a GUI launch while a headless server runs just adds a
/// window to it.
/// The main window's entry in tauri.conf.json, with the per-platform chrome
/// applied.
fn main_window_config(app: &tauri::AppHandle) -> tauri::utils::config::WindowConfig {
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
    // (`titleBarStyle: Overlay`, `hiddenTitle`, and `trafficLightPosition`,
    // set by macos_glass below). All three keys are macOS-only, so everywhere else Tauri fell back to a fully
    // decorated window and the desktop drew its own titlebar ABOVE ours —
    // two stacked bars, and the app's bar still holding the empty 5.375rem
    // strip it reserves for traffic lights that do not exist there.
    //
    // Undecorated is the honest translation of that design: the app's titlebar
    // IS the titlebar, exactly as on macOS, and ui/ draws its own
    // minimize/maximize/close on the right (html.csd, #win-controls). tao
    // keeps an undecorated GTK window resizable by hit-testing a 5px border
    // itself, so nothing is lost by dropping the frame.
    //
    // On Wayland this needs tao 0.37+ (tauri 2.12+). Older tao only called
    // gtk_window_set_decorated(false) after mapping the window, and the
    // compositor then drew server-side decorations of its own — the desktop's
    // titlebar above ours despite `decorations = false`.
    #[cfg(not(target_os = "macos"))]
    {
        config.decorations = false;
        // The configured title is empty because macOS hides it (`hiddenTitle`)
        // and our own bar says where you are. Off macOS the title is what the
        // window shows in the taskbar, the window switcher and the desktop's
        // window list, and an entry with no name there is just a blank row.
        config.title = "Conch".into();
    }
    // Linux rounds the window's corners itself (desktop_chrome), so the
    // window must be able to show through them: an RGBA visual, chosen here
    // because GTK only takes one before the window exists.
    #[cfg(target_os = "linux")]
    {
        config.transparent = true;
    }
    #[cfg(target_os = "macos")]
    macos_glass(&mut config);
    config
}

/// The window's corner padding in points (macOS traffic lights). One source:
/// .devkit.toml pins ui/index.html's --wc-pad to it.
const WINDOW_PAD: f64 = 20.0;

/// The macOS window behind the glass sidebar (docs/mockups/sidebar): a
/// transparent window and webview with the system's sidebar material under
/// them, so whatever the page leaves unpainted is real vibrancy. The page is
/// told by the head script in ui/index.html, which marks `html.mac.vibrant`;
/// until the page clears its html/body background under html.vibrant it
/// paints over the material and the window looks as it always has.
///
/// Transparency needs tauri's `macos-private-api` (Cargo.toml) and
/// `macOSPrivateApi` (tauri.conf.json). The material follows the window's
/// active state, as Finder's sidebar does: vibrant while key, flat grey
/// behind another window.
#[cfg(target_os = "macos")]
fn macos_glass(config: &mut tauri::utils::config::WindowConfig) {
    use tauri::utils::config::{LogicalPosition, WindowEffectsConfig};
    use tauri::window::{Effect, EffectState};
    config.transparent = true;
    config.window_effects = Some(WindowEffectsConfig {
        effects: vec![Effect::Sidebar],
        state: Some(EffectState::FollowsWindowActiveState),
        ..Default::default()
    });
    // The traffic lights sit in the sidebar's 44px top row with their centre
    // on y = 26 (the 52px titlebar row's middle, and the sidebar toggle
    // group's) and the close button's left edge at x = 12: the sidebar's own
    // 0.75rem inset, which the segmented control below and the toggle group's
    // right edge keep too.
    //
    // What tao does with the position (inset_traffic_lights, tao 0.37
    // platform_impl/macos/view.rs): x is the close button's frame origin, in
    // points from the window's left edge (the other two follow at AppKit's own
    // spacing). y is NOT the buttons' top: tao only resizes the titlebar
    // container, pinned to the window's top, to `button height + y` tall, and
    // leaves each button's frame origin.y alone. That origin is measured from
    // the container's BOTTOM (the view isn't flipped) and the buttons don't
    // autoresize, so they stay a fixed distance above the container's bottom
    // edge. Measured on macOS 27 (an NSWindow with a transparent, full-size
    // titlebar, as Overlay builds): buttons are 14×14 at origin.y = 9. So
    //
    //   top    = (14 + y) − 9 − 14 = y − 9
    //   centre = top + 7          = y − 2
    //
    // and a centre of 26 wants y = 28 (buttons span 19..33). The old
    // { x: 16, y: 20 } put them on 18, the middle of the 34px titlebar.
    //
    // One window padding (docs/mockups/ipad-parity): the circles' top inset
    // — (52 − 12) / 2 = 20, centring them on the sidebar's action buttons —
    // is also their left inset and the bell's right inset (index.html
    // --wc-pad, pinned to WINDOW_PAD by .devkit.toml). The 14pt frame sits
    // 1pt outside the 12pt circle, hence x = WINDOW_PAD − 1, and the circle's
    // top is the frame's + 1 = y − 8, hence y = WINDOW_PAD + 8 (= 28).
    //
    // That's the row at 100% UI scale. The row grows with the scale (--sb-row
    // is rem), and the page moves the lights' centre with it at runtime
    // (window_buttons.rs, which keeps x here too).
    config.traffic_light_position = Some(LogicalPosition { x: WINDOW_PAD - 1.0, y: WINDOW_PAD + 8.0 });
}

/// File ▸ New Window (⌥⇧⌘N): another native window onto this same backend.
/// See open_window.
///
/// Run on the main thread, like the menu item's call: every open_window then
/// runs one after another there, so two can't pick the same `win-<n>` (the
/// second build would fail on the duplicate label). Not a lock — the menu
/// handler already holds the main thread, and waiting on it would deadlock.
#[tauri::command(async)]
fn open_new_window(app: tauri::AppHandle) -> Result<(), String> {
    let handle = app.clone();
    app.run_on_main_thread(move || open_window(&handle)).map_err(|e| e.to_string())
}

/// Open a window that is an independent client of the one backend: its own
/// label (`win-<n>`), which is its own client id for watchers (gui_client_id)
/// and its own owner for shells (AppState::gui_owners); and its own `n`, which
/// the page reads as `window.__HUT_WIN__` to keep its own layout (uistate.js).
/// Its shells end when it closes (release_gui_window).
///
/// With no main window, main is what opens: it is the window whose layout
/// every launch restores, so it is the one to bring back first.
///
/// Main thread only (see open_new_window).
fn open_window(app: &tauri::AppHandle) {
    let windows = app.webview_windows();
    if !windows.contains_key(MAIN_WINDOW) {
        create_main_window(app);
        return;
    }
    let n = next_window_number(windows.keys().map(String::as_str));
    let mut config = main_window_config(app);
    config.label = format!("win-{n}");
    // The label is live again: its spawns are this new page's.
    reopen_gui_label(app, &config.label);
    // `born` tells this window's page apart from an earlier window that had
    // the same number: a blob left behind by one (the app quit with it open)
    // is a stale layout whose shells are gone, not this window's to restore.
    let born = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let script = format!("window.__HUT_WIN__ = {n}; window.__HUT_WIN_BORN__ = \"{born}\";");
    // Cascade off the window in front, the way a document app's new window
    // lands, rather than exactly on top of it.
    let front = windows
        .values()
        .find(|w| w.is_focused().unwrap_or(false))
        .or_else(|| windows.get(MAIN_WINDOW));
    let at = front.and_then(|w| {
        let scale = w.scale_factor().ok()?;
        let p = w.outer_position().ok()?.to_logical::<f64>(scale);
        Some((p.x + 28.0, p.y + 28.0))
    });
    let built = tauri::WebviewWindowBuilder::from_config(app, &config).and_then(|b| {
        let b = b.initialization_script(&script);
        match at {
            Some((x, y)) => b.position(x, y),
            None => b,
        }
        .build()
    });
    match built {
        Ok(w) => {
            #[cfg(target_os = "linux")]
            desktop_chrome::adopt(&w);
            let _ = w.show();
            let _ = w.set_focus();
            web::refresh_state_file(app);
        }
        Err(e) => eprintln!("window create failed: {e}"),
    }
}

/// The lowest window number (2 up; main is the implicit 1) no open window
/// uses. Reusing a closed window's number is safe: closing ended its shells,
/// and its page discards a blob it wasn't born with (uistate.js).
fn next_window_number<'a>(labels: impl Iterator<Item = &'a str>) -> u32 {
    let taken: std::collections::HashSet<u32> =
        labels.filter_map(|l| l.strip_prefix("win-")?.parse().ok()).collect();
    (2..).find(|n| !taken.contains(n)).unwrap_or(2)
}

/// The page's first script on a phone: `html.mobile` (and `window.__HUT_MOBILE__`
/// = "ios" | "android") before any module runs, so ui/ can pick its layout
/// without sniffing the user agent (docs/mobile.md, "Shared"). An iPad keeps
/// the desktop's sidebar shell (docs/mockups/ios "iPad"), so it is marked
/// `html.ipad` instead. UIKit says which it is (`__HUT_IPAD__`, set ahead of
/// this script by `mobile_init_script`), since the user agent can't: the iPad
/// app on a Mac says Macintosh and has no touch screen.
#[cfg(mobile)]
const MOBILE_INIT_SCRIPT: &str = r#"(function () {
  var ua = navigator.userAgent || "";
  var os = /android/i.test(ua) ? "android" : "ios";
  var ipad = window.__HUT_IPAD__ === true;
  window.__HUT_MOBILE__ = os;
  function mark() {
    var h = document.documentElement;
    if (!h) return false;
    h.classList.add(ipad ? "ipad" : "mobile", "mobile-" + os);
    return true;
  }
  if (!mark()) document.addEventListener("readystatechange", mark, { once: true });
})();"#;

/// `MOBILE_INIT_SCRIPT` after the device's kind, and whether This Mac stands
/// in for a local machine (platform.js onMac). Main thread only (UIKit).
#[cfg(mobile)]
fn mobile_init_script() -> String {
    #[cfg(target_os = "ios")]
    let ipad = ios_window::is_ipad();
    #[cfg(not(target_os = "ios"))]
    let ipad = false;
    let on_mac = remote::this_mac::available();
    #[cfg(target_os = "ios")]
    let zoom = ios_mac_window::page_zoom();
    #[cfg(not(target_os = "ios"))]
    let zoom = 1.0_f64;
    format!("window.__HUT_IPAD__ = {ipad};window.__HUT_ON_MAC__ = {on_mac};window.__HUT_PAGE_ZOOM__ = {zoom};{MOBILE_INIT_SCRIPT}")
}

#[cfg(mobile)]
fn create_main_window(app: &tauri::AppHandle) {
    if app.get_webview_window(MAIN_WINDOW).is_some() {
        return;
    }
    let config = main_window_config(app);
    match tauri::WebviewWindowBuilder::from_config(app, &config)
        .and_then(|b| b.initialization_script(mobile_init_script()).build())
    {
        // The key row is what sits on the keyboard, not WebKit's own bar;
        // a trackpad or mouse scroll reaches the terminal (ios_window.rs).
        #[cfg(target_os = "ios")]
        Ok(w) => {
            ios_mac_window::clear_edges(&w);
            ios_keyboard::hide_form_accessory(&w);
            ios_window::forward_trackpad_scroll(&w);
        }
        #[cfg(not(target_os = "ios"))]
        Ok(_) => {}
        Err(e) => eprintln!("window create failed: {e}"),
    }
}

#[cfg(desktop)]
fn create_main_window(app: &tauri::AppHandle) {
    use tauri_plugin_window_state::{StateFlags, WindowExt};
    // Every path that puts a GUI on screen funnels through here — including a
    // `th web`-first process that gains its window later via the
    // single-instance callback — so the update watcher starts here, not in
    // setup. Once per process: the swap keeps close-and-reopen from stacking
    // polling loops.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::sync::atomic::AtomicBool;
        static UPDATE_WATCH_STARTED: AtomicBool = AtomicBool::new(false);
        if !UPDATE_WATCH_STARTED.swap(true, Ordering::SeqCst) {
            spawn_update_watch(app);
        }
    }
    if let Some(w) = app.get_webview_window(MAIN_WINDOW) {
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let config = main_window_config(app);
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
            #[cfg(target_os = "linux")]
            desktop_chrome::adopt(&w);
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

// In-place updates: poll the endpoint in tauri.conf.json (the hutsonlabs.com
// Worker serving the GitHub release repo HutsonLabs/conch) at launch and
// then twice a day, so sessions that stay open for weeks still hear about
// new builds. Background finds are passive — recorded in UpdateAvailable and emitted as
// update://available for the titlebar pill (ui/src/update.js) — and their
// failure paths are silent eprintlns, because an off-network machine must not
// see error dialogs. Only the explicit "Check for Updates…" menu item
// answers every outcome with a dialog.

/// Newest version a check has seen, kept so a webview that loads (or reloads)
/// after the check already fired can still seed its pill via `update_status`.
#[derive(Default)]
struct UpdateAvailable(Mutex<Option<String>>);

#[cfg(any(target_os = "macos", target_os = "linux"))]
async fn fetch_update(
    app: &tauri::AppHandle,
) -> Result<Option<tauri_plugin_updater::Update>, String> {
    use tauri_plugin_updater::{Error, UpdaterExt};
    #[allow(unused_mut)]
    let mut builder = app.updater_builder();
    #[cfg(target_os = "linux")]
    if let Some(target) = update_linux::lookup_target(update_linux::delivery()) {
        builder = builder.target(target);
    }
    let updater = builder.build().map_err(|e| e.to_string())?;
    match updater.check().await {
        Ok(update) => Ok(update),
        // latest.json doesn't name this platform (yet): the linux entries
        // land when the deb CI finishes, a while after the dmg's. That's
        // nothing to install, not a failed check.
        Err(Error::TargetsNotFound(_) | Error::TargetNotFound(_)) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Can this install replace itself? A deb, rpm or Arch install can (see
/// update_linux.rs); every macOS install can, so there's no macOS twin.
#[cfg(target_os = "linux")]
fn installs_in_place() -> bool {
    update_linux::delivery().installs_in_place()
}

/// Download and install an update over this copy.
#[cfg(any(target_os = "macos", target_os = "linux"))]
async fn install_update(update: &tauri_plugin_updater::Update) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    return update_linux::install(update).await;
    #[cfg(not(target_os = "linux"))]
    update.download_and_install(|_, _| {}, || {}).await.map_err(|e| e.to_string())
}

/// Restart on the new build once it's installed. Called by quit.rs once
/// the windows flushed (`quit::relaunch`), never directly.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn relaunch_updated(app: &tauri::AppHandle) {
    #[cfg(target_os = "linux")]
    update_linux::relaunch(app);
    #[cfg(not(target_os = "linux"))]
    app.restart();
}

/// For an install that can't replace itself: say what's new and how to get
/// it, with a way to the release page.
#[cfg(target_os = "linux")]
fn show_manual_update(app: &tauri::AppHandle, version: &str, current: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    use tauri_plugin_opener::OpenerExt;
    let steps = update_linux::manual_steps(update_linux::delivery());
    let url = update_linux::release_url(version);
    let opener = app.clone();
    app.dialog()
        .message(format!("Conch {version} is available (you have {current}).\n\n{steps}"))
        .title("Update available")
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Open Release Page".into(),
            "Later".into(),
        ))
        .show(move |open| {
            if open {
                if let Err(e) = opener.opener().open_url(&url, None::<&str>) {
                    eprintln!("open release page: {e}");
                }
            }
        });
}

/// Note a discovered version and tell the webview. Idempotent — the periodic
/// loop re-reports the same version every cycle and the pill just re-renders.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn record_available(app: &tauri::AppHandle, version: &str) {
    let state: State<UpdateAvailable> = app.state();
    *state.0.lock_unpoisoned() = Some(version.to_string());
    web::emit_all(app, "update://available", serde_json::json!({ "version": version }));
}

/// How often the background watcher checks, by the wall clock.
#[cfg(any(target_os = "macos", target_os = "linux"))]
const UPDATE_CHECK_EVERY: std::time::Duration = std::time::Duration::from_secs(12 * 60 * 60);

/// Whether a check is due: `last` was at least `every` ago by the wall
/// clock. A clock that went backwards counts as due, so a bad clock can't
/// silence the watcher.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn update_check_due(last: std::time::SystemTime, now: std::time::SystemTime, every: std::time::Duration) -> bool {
    now.duration_since(last).map(|d| d >= every).unwrap_or(true)
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod update_check_due_tests {
    use std::time::{Duration, SystemTime};

    #[test]
    fn due_by_the_wall_clock_including_time_asleep() {
        let every = Duration::from_secs(12 * 3600);
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        assert!(!super::update_check_due(t0, t0 + Duration::from_secs(3600), every));
        // Asleep overnight: monotonic time barely moved, the wall clock did.
        assert!(super::update_check_due(t0, t0 + Duration::from_secs(13 * 3600), every));
        assert!(super::update_check_due(t0, t0 - Duration::from_secs(60), every), "a clock set back counts as due");
    }
}

/// Check now, then every UPDATE_CHECK_EVERY of wall-clock time. Tokio's
/// timers run on the monotonic clock, which stands still while the machine
/// sleeps, so one 12 h sleep stretches by every night the lid was shut;
/// instead the loop wakes every few minutes and compares the wall clock, so
/// a laptop that slept past the deadline checks within minutes of waking.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn spawn_update_watch(app: &tauri::AppHandle) {
    const TICK: std::time::Duration = std::time::Duration::from_secs(5 * 60);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let last = std::time::SystemTime::now();
            match fetch_update(&app).await {
                Ok(Some(update)) => record_available(&app, &update.version),
                Ok(None) => {}
                Err(e) => eprintln!("update check: {e}"),
            }
            loop {
                tokio::time::sleep(TICK).await;
                if update_check_due(last, std::time::SystemTime::now(), UPDATE_CHECK_EVERY) {
                    break;
                }
            }
        }
    });
}

/// The explicit path ("Check for Updates…" in the app menu, or the
/// `update_check` command). Unlike the background watcher, silence here would
/// read as a broken menu item, so up-to-date and failure get dialogs too.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn spawn_manual_update_check(app: &tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let update = match fetch_update(&app).await {
            Ok(Some(update)) => update,
            Ok(None) => {
                app.dialog()
                    .message(format!(
                        "Conch {} is the latest version.",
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
        #[cfg(target_os = "linux")]
        if !installs_in_place() {
            show_manual_update(&app, &update.version, &update.current_version);
            return;
        }
        // The dialog callback fires on the main thread; bridge it back into
        // this task instead of blocking a runtime worker on blocking_show().
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.dialog()
            .message(format!(
                "Conch {} is available (you have {}).",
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
        if let Err(e) = install_update(&update).await {
            eprintln!("update install: {e}");
            app.dialog()
                .message(format!("Couldn't install Conch {}: {e}", update.version))
                .title("Update failed")
                .show(|_| {});
            return;
        }
        quit::relaunch(&app);
    });
}

/// What the Claude Code processes on this machine are doing, from the CLI's
/// own files (hut_core::claude_state), for the Sessions sidebar. `pane_pids` are the panes' shell pids to resolve to the
/// claude under each. An SSH host's is its conch-server's.
#[tauri::command(async)]
fn claude_state(
    pane_pids: Vec<u32>,
    conn: Option<ssh::SshConn>,
) -> Result<hut_core::claude_state::ClaudeState, String> {
    remote::local_only(conn.as_ref())?;
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_default();
    Ok(hut_core::claude_state::claude_state(&home, &pane_pids))
}

/// Manual check for any frontend surface. Fire-and-forget: every outcome
/// arrives as a native dialog, so there's nothing to return.
#[tauri::command]
fn update_check(app: tauri::AppHandle) {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    spawn_manual_update_check(&app);
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let _ = app;
}

/// Seed for the titlebar pill after a webview (re)load.
#[tauri::command]
fn update_status(state: State<UpdateAvailable>) -> Option<String> {
    state.0.lock_unpoisoned().clone()
}

/// The pill's click: re-fetch (the Update handle isn't kept across events),
/// install, relaunch. An error returns to the pill, which resets — as does an
/// install that can't replace itself, after saying how to update it.
#[tauri::command]
async fn update_install(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let update = fetch_update(&app)
            .await?
            .ok_or_else(|| "no update available".to_string())?;
        #[cfg(target_os = "linux")]
        if !installs_in_place() {
            show_manual_update(&app, &update.version, &update.current_version);
            return Err("this install updates by hand".into());
        }
        install_update(&update).await?;
        // The windows flush (editors, terminal snapshots) before the restart.
        quit::relaunch(&app);
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = app;
        Err("in-app updates are macOS and Linux only".into())
    }
}

/// iOS hands an app `HOME` = its sandbox container, whose top level the app
/// may not write on a device (only Documents/, Library/ and tmp/ are its).
/// Every "this machine" path the shared code keeps under `~` (the install id
/// that keys this phone's conch-server instances, the server cache, shell
/// snapshots) therefore moves to a private, writable home
/// in Library/, before anything reads HOME or starts a thread. Tauri's own
/// app data dir (and with it ssh::HostStore) follows it.
#[cfg(target_os = "ios")]
fn adopt_ios_home() {
    let Some(container) = std::env::var_os("HOME") else { return };
    let home = std::path::PathBuf::from(container).join("Library/Application Support/home");
    if std::fs::create_dir_all(&home).is_ok() {
        std::env::set_var("HOME", &home);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "ios")]
    adopt_ios_home();
    // Trampoline re-invocation for pane spawns (see disclaim.rs). Must be
    // first: everything below is dead weight on a path that runs per pane,
    // and cli::parse would read `__disclaim` as a file to open.
    disclaim::maybe_exec_trampoline();
    // macOS launches GUI apps at 256 open files; every pane, language server
    // and watch spends some, so a few open projects ran the app out ("too
    // many open files"). Before anything else opens a descriptor.
    hut_core::rlimit::raise_fd_limit();
    // A local pane's shell holder (holders.rs), run from the copy of this
    // binary in ~/.term-hut/bin: it lives as long as its shell, so no more of
    // the app than conch_server::hold.
    #[cfg(desktop)]
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new(holders::SUBCOMMAND)) {
        std::process::exit(holders::hold_main(std::env::args_os().skip(2).collect()));
    }
    // Every panic from here on, on any thread, lands in <logs>/panic.log.
    crash::install_hook();
    // And what the remote sessions, the SSH pool and hut-client do, in
    // <logs>/app.log (applog.rs).
    applog::init();

    // rustls 0.23 picks a crypto backend automatically only when exactly one is
    // compiled in. Ours has two — `aws-lc-rs` from russh, `ring` pulled in via
    // rustls-webpki by reqwest's chain under tauri-plugin-updater — so it
    // refuses to choose and every bare `ServerConfig::builder()` panics. That
    // made `th web --tls-cert/--tls-key` a hard crash. Pin the backend russh
    // already uses; axum-server's `RustlsConfig::from_pem_file` depends on it.
    // Ignoring the error is correct: it only fails if something already
    // installed a default, which is the state we wanted anyway.
    let _ = tokio_rustls::rustls::crypto::aws_lc_rs::default_provider().install_default();

    // A phone app has no argv to speak of: no `th web`, no paths to open.
    #[cfg(desktop)]
    let launch = cli::parse();
    #[cfg(desktop)]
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
    #[cfg(all(desktop, not(debug_assertions)))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
        crash::guard("second launch", || {
            if argv.iter().any(|a| a == "web") {
                if !web::is_serving(app) {
                    // Re-parse the forwarded argv into WebOpts-equivalent
                    // defaults; forwarded flags beyond defaults are best-effort.
                    let opts = cli::WebOpts::default_for_forwarded(&argv);
                    if let Err(e) = web::start(app.clone(), opts.clone()) {
                        eprintln!("conch web: {e}");
                    } else {
                        workspace::init(app.clone(), &opts);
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
        });
    }));

    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        // Hands http(s) links to the default browser. The webview itself
        // ignores target=_blank / window.open, so without this plugin a link
        // click is a silent no-op; the capability file scopes it to http(s).
        .plugin(tauri_plugin_opener::init());

    // The desktop's own plugins; a phone has no updater (the App Store is),
    // no global hotkey and no window frame to remember.
    // conch:// links, and termhut:// (the name before the rename), on
    // every platform (spaces_link.rs): a link to a shell on a server
    // follows you to the iPad. On the desktop after
    // single-instance, whose `deep-link` feature hands a second launch's
    // link to this plugin.
    let builder = builder.plugin(tauri_plugin_deep_link::init());
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        // The quick terminal's global hotkey (quick.rs). Nothing is registered
        // until a window pushes the user's settings down.
        .plugin(quick::plugin())
        // Persist + restore the window's size and position across restarts.
        // Only main's frame is remembered. A New Window cascades off the
        // one in front (open_window); restoring a closed `win-3`'s old frame
        // onto whichever window next gets that number would be arbitrary.
        //
        // Never DECORATIONS. The plugin restores on its own the moment the
        // window is ready, before create_main_window's restore_state runs, and
        // with the default flags it put back the `decorated: true` saved by
        // every Linux session before the window went undecorated — the
        // desktop's titlebar above ours again, then saved again on exit.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_filter(|l| l == MAIN_WINDOW)
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        - tauri_plugin_window_state::StateFlags::DECORATIONS,
                )
                .build(),
        );

    builder
        // Serves the user's own installed font files to the webview, which can't
        // see ~/Library/Fonts as system fonts (see fonts.rs). Only paths the
        // font index actually found are served, so this reads nothing else.
        // Serves a previewed HTML page's own assets to its sandboxed iframe.
        // Only directories the editor granted are readable (assets.rs), so
        // this is a page reading its siblings, not the webview reading a disk.
        // A page on an SSH server reads its siblings through that server's
        // session, which is why this one answers asynchronously.
        .register_asynchronous_uri_scheme_protocol("hutasset", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let path = percent_decode(request.uri().path());
                let origin = request.uri().host().and_then(assets::origin_of);
                let body = match origin {
                    Some(origin) if assets::is_granted(origin, &path) => asset_bytes(&app, origin, &path).await,
                    _ => None,
                };
                responder.respond(match body {
                    Some(bytes) => tauri::http::Response::builder()
                        .header("Content-Type", assets::mime_for(&path))
                        // A page being edited changes under the preview; never
                        // hand back a stale asset.
                        .header("Cache-Control", "no-store")
                        .header("Access-Control-Allow-Origin", "*")
                        .body(bytes)
                        .unwrap_or_else(|_| empty_response(500)),
                    None => empty_response(404),
                });
            });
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
            // ~/.term-hut becomes ~/.conch, once, while no holder runs from
            // its bin/ (hut_core::app_dir); first, before anything opens it.
            #[cfg(desktop)]
            holders::move_app_dir();
            // The PermissionRequest hook an earlier release put in Claude's
            // settings, and its link: taken out (hut_core::legacy_hook).
            #[cfg(desktop)]
            if let Some(home) = std::env::home_dir() {
                if let Err(e) = hut_core::legacy_hook::retire(&home) {
                    tracing::warn!("could not retire the old permission hook: {e}");
                }
            }
            #[cfg(desktop)]
            cli::ensure_cli_symlink();
            // Conch's Claude Code mods: copied to ~/.conch/claude-mods and
            // registered with Claude Code, in the background (claude_mods.rs).
            #[cfg(desktop)]
            claude_mods::spawn_sync();
            // An update leaves the previous version's idle, detached
            // holders behind; stop them once the windows have reattached.
            #[cfg(desktop)]
            holders::sweep_stale_after_update();
            // Older installs' web and wsl dirs, moved under ~/.hutsonlabs/conch.
            #[cfg(desktop)]
            if let Some(home) = std::env::var_os("HOME") {
                cli::tidy_legacy_home(std::path::Path::new(&home));
            }
            // A phone's known_hosts and device key live in the app's own
            // storage, not a ~/.ssh shared with OpenSSH (ssh::HostStore).
            #[cfg(mobile)]
            ssh::HostStore::use_app_dir(&app.path().app_data_dir()?);
            app.manage(AppState::default());
            app.manage(UpdateAvailable::default());
            app.manage(quit::QuitState::default());
            app.manage(workspace::WorkspaceState::default());
            // The config file, watched from launch (the phone has none).
            app.manage(config::ConfigState::default());
            #[cfg(desktop)]
            config::move_legacy_dir();
            #[cfg(desktop)]
            config::watch(app.handle());
            #[cfg(target_os = "linux")]
            omarchy::watch(app.handle());
            app.manage(ssh::SshManager::default());
            app.manage(ports::PortForwards::default());
            // SSH workspaces' conch-server sessions, made by their first command.
            app.manage(remote::session::for_app(app.handle().clone()));
            // Which retry at once when the Mac wakes or its network changes.
            remote::wake::observe(app.handle());
            // The page's glass goes solid when AppKit's Reduce transparency is on.
            #[cfg(target_os = "macos")]
            reduce_transparency::observe(app.handle());
            // The chosen app icon on the Dock, before any page has loaded.
            #[cfg(target_os = "macos")]
            app_icon::setup(app.handle());
            // So the manager can announce connect/disconnect on `ssh://state`.
            app.state::<ssh::SshManager>().set_app(app.handle().clone());
            app.manage(TreeWatch::default());
            app.manage(WatchQueue::new());
            app.manage(hang::Pulse::default());
            app.manage(worktrees::WatchState::default());
            app.manage(ide::IdePending::default());
            app.manage(lsp::LspState::default());
            app.manage(lsp_install::Installs::default());
            app.manage(PendingOpen::default());
            // conch:// links (Open in Conch from Spaces), queued like
            // the opens above: one that launched the app (get_current) and
            // every one after (on_open_url). A link seen twice is dropped.
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                app.manage(spaces_link::PendingLinks::default());
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |e| {
                    crash::guard("deep link", || spaces_link::queue_links(&handle, e.urls()));
                });
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    spaces_link::queue_links(app.handle(), urls);
                }
            }
            #[cfg(desktop)]
            app.manage(quick::QuickState::default());
            app.manage(complete::CompleteState::default());
            // Freezes get written down while they happen (hang.rs).
            #[cfg(desktop)]
            hang::start(app.handle().clone());
            // The IDE websocket is for a local `claude` (and a remote one's
            // reverse forward back to it); a phone runs neither.
            #[cfg(desktop)]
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
            // The Dock's Quit and logout flush the windows too.
            #[cfg(desktop)]
            quit::install_terminate_hook(app.handle());
            #[cfg(mobile)]
            create_main_window(app.handle());
            #[cfg(desktop)]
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
                }
                None => {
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
        // The webview's invokes reach the commands below directly, skipping
        // `web::dispatch`; an SSH workspace's routed command takes the one
        // hop into it that its conch-server session lives behind.
        .invoke_handler({
            let commands: Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync> = Box::new(tauri::generate_handler![
            #[cfg(desktop)]
            cli::cli_status,
            #[cfg(desktop)]
            cli::cli_install,
            device_key::device_key_public,
            #[cfg(desktop)]
            kit::kit_info,
            #[cfg(desktop)]
            kit::kit_set_enabled,
            #[cfg(desktop)]
            kit::kit_status,
            #[cfg(desktop)]
            kit::kit_jj_adopt,
            #[cfg(desktop)]
            jj_install::jj_install,
            #[cfg(desktop)]
            claude_mods::claude_mods_list,
            #[cfg(desktop)]
            claude_mods::claude_mods_set,
            claude_mods::claude_agent_view_set,
            pty_spawn,
            pty_write,
            claude_mods_shown,
            claude_mods_viewing,
            claude_mod_action,
            pty_resize,
            pty_kill,
            reap_orphans,
            pty_live_ids,
            gui_windows,
            #[cfg(desktop)]
            open_new_window,
            #[cfg(target_os = "linux")]
            desktop_chrome::desktop_chrome,
            #[cfg(target_os = "linux")]
            omarchy::omarchy_theme,
            #[cfg(target_os = "linux")]
            linux_picker::pick_path,
            #[cfg(target_os = "macos")]
            reduce_transparency::os_reduce_transparency,
            #[cfg(target_os = "macos")]
            reduce_transparency::os_voiceover,
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            app_icon::app_icon_set,
            #[cfg(target_os = "macos")]
            window_buttons::window_buttons,
            #[cfg(target_os = "ios")]
            ios_a11y::os_reduce_transparency,
            #[cfg(target_os = "ios")]
            ios_a11y::os_voiceover,
            #[cfg(target_os = "ios")]
            ios_a11y::os_increase_contrast,
            #[cfg(target_os = "ios")]
            ios_mac_window::ios_window_drag_area,
            #[cfg(target_os = "ios")]
            ios_window::ios_window_controls,
            #[cfg(desktop)]
            quick::quick_terminal_configure,
            #[cfg(desktop)]
            quick::quick_terminal_hide,
            #[cfg(desktop)]
            secure_input::secure_input,
            #[cfg(desktop)]
            clipboard::clipboard_write,
            #[cfg(desktop)]
            shells::shell_integration,
            #[cfg(desktop)]
            shells::pane_list,
            #[cfg(desktop)]
            shells::pane_kill,
            #[cfg(desktop)]
            shells::pane_sessions,
            #[cfg(desktop)]
            shells::pane_capture,
            remote::holders::holders_probe_remote,
            shells::pane_list_remote,
            shells::pane_kill_remote,
            shells::pane_capture_remote,
            shells::install_id,
            shells::shell_snapshot_save,
            shells::shell_snapshot_load,
            shells::shell_snapshot_prune,
            session_info,
            fs_list,
            fs_watch,
            fs_unwatch,
            fs_watch_files,
            hang::ui_heartbeat,
            fs_read_text,
            fs_write_text,
            history_list,
            history_read,
            history_record,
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
            lsp::lsp_close,
            lsp::lsp_probe,
            lsp::lsp_status,
            lsp::lsp_start,
            lsp::lsp_restart,
            #[cfg(desktop)]
            lsp_install::lsp_workspace_langs,
            #[cfg(desktop)]
            lsp_install::lsp_install_probe,
            #[cfg(desktop)]
            lsp_install::lsp_install_start,
            #[cfg(desktop)]
            lsp_install::lsp_install_cancel,
            agent_context::agent_context,
            anchors::anchors_load,
            anchors::anchors_apply,
            anchors::resolve_local_dir,
            worktrees::list_worktrees,
            worktrees::create_worktree,
            worktrees::remove_worktree,
            worktrees::git_status,
            worktrees::git_diff_stat,
            worktrees::git_status_watch,
            worktrees::git_status_unwatch,
            worktrees::git_status_poke,
            worktrees::git_branches,
            worktrees::git_checkout,
            worktrees::git_file_diff,
            worktrees::git_review_base,
            worktrees::git_gutter_diff,
            worktrees::git_stage,
            worktrees::git_unstage,
            worktrees::git_discard,
            worktrees::git_commit,
            worktrees::git_push,
            worktrees::git_pull,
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
            worktrees::git_undo,
            worktrees::jj_changes,
            worktrees::jj_change_diff,
            worktrees::jj_change,
            worktrees::jj_review,
            worktrees::jj_review_edit,
            worktrees::jj_versions,
            worktrees::jj_compare,
            worktrees::jj_conflicts,
            worktrees::jj_twins,
            worktrees::jj_go_back_plan,
            worktrees::jj_land_info,
            worktrees::jj_land_target_set,
            worktrees::jj_land,
            worktrees::git_submodule_status,
            worktrees::git_check_lfs,
            worktrees::watch_worktrees,
            worktrees::unwatch_worktrees,
            claude::claude_version,
            claude::claude_path,
            claude::claude_trust_status,
            claude::claude_trust_grant,
            claude::claude_skin_apply,
            claude::claude_skin_enable,
            claude::claude_skin_preview,
            complete::claude_complete,
            complete::claude_complete_cancel,
            complete::host_facts,
            agents::agents_list,
            new_agent::new_agent_launch,
            ssh::ssh_probe,
            ssh::ssh_disconnect,
            ssh::ssh_realpath,
            ssh::ssh_agent_add,
            ssh::ssh_keygen,
            ssh::ssh_pubkey,
            ssh::ssh_install_key,
            ssh::ssh_forget_host_key,
            ssh::ssh_config_hosts,
            spaces_link::take_pending_spaces_links,
            #[cfg(desktop)]
            spaces_link::spaces_key,
            #[cfg(desktop)]
            spaces_link::spaces_redeem,
            #[cfg(desktop)]
            spaces_link::spaces_start_folder,
            #[cfg(desktop)]
            spaces_link::spaces_clone,
            spaces_link::spaces_server_redeem,
            spaces_link::spaces_server_clone,
            ports::ports_scan,
            ports::ports_forward,
            ports::ports_unforward,
            ports::ports_list,
            ports::ports_address,
            ide::ide_tool_result,
            asset_grant_dir,
            scratch::scratch_write,
            fonts::font_faces,
            fonts::font_families,
            claude_state,
            web::serve_status,
            update_check,
            update_status,
            update_install,
            quit::quit_join,
            quit::quit_ready,
            quit::quit_hold,
            quit::quit_cancel,
            workspace::workspace_load,
            workspace::workspace_update,
            config::config_read,
            config::config_write,
            config::config_ensure,
            remote::session::remote_state,
            remote::session::remote_settings,
            remote::tailnet::remote_tailnet,
            remote::this_mac::this_mac,
            remote::session::remote_remedy,
            remote::sudo::remote_sudo_install
            ]);
            move |invoke| match web::dispatch::take_remote_invoke(invoke) {
                Some(invoke) => commands(invoke),
                None => true,
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Conch")
        .run(|app, event| {
            crash::guard("run event", || on_run_event(app, event));
        });
}

/// The run loop's event handler (`App::run`). AppKit calls it, so it runs
/// under crash::guard: a panic here would otherwise abort the app.
fn on_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    // Back from the background: a phone's wake (remote::wake). The
    // foreground is the window's `Resumed` (applicationWillEnterForeground
    // / onResume); `RunEvent::Resumed` is only the event loop's poll.
    #[cfg(mobile)]
    if let tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::Resumed, .. } = &event {
        #[cfg(target_os = "ios")]
        ios_lifecycle::on_resumed();
        remote::wake::on_foreground(app);
    }
    // Leaving the foreground (resign-active): a few seconds for the page's
    // flush to finish its writes before iOS suspends us (ios_lifecycle.rs).
    #[cfg(target_os = "ios")]
    if let tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::Suspended, .. } = &event {
        ios_lifecycle::on_suspended();
        // On a Mac the page is never hidden (ios_mac_window.rs
        // never_background), so it hears here that it is time to flush.
        if ios_mac_window::on_mac() {
            use tauri::Emitter;
            let _ = app.emit("app://suspended", ());
        }
    }
    // A window gained or lost focus: remote sessions notice a dead link
    // sooner while the app is in front (#14).
    if let tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::Focused(focused), .. } = &event {
        remote::wake::on_focus_changed(app, *focused);
        // Local git status polls slower while no window of ours is in front.
        let front = *focused || app.webview_windows().values().any(|w| w.is_focused().unwrap_or(false));
        worktrees::set_app_front(front);
    }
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
    //
    // Only when nothing is on screen: a Dock click while a New Window
    // window is up just activates the app, as it does for any
    // document app, rather than summoning main beside it.
    #[cfg(target_os = "macos")]
    if let tauri::RunEvent::Reopen { has_visible_windows, .. } = &event {
        if !has_visible_windows {
            create_main_window(app);
        }
    }
    // Closing the last window must not stop a serving instance — the
    // browser clients are as real as the webview was.
    if let tauri::RunEvent::ExitRequested { api, code, .. } = &event {
        if code.is_none() && web::is_serving(app) {
            api.prevent_exit();
            #[cfg(target_os = "macos")]
            let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        }
        // An explicit `app.exit(n)`: the windows flush first (quit.rs). The
        // exit a finished round makes comes back through here with the
        // round's approval and passes.
        if let Some(code) = code {
            if quit::on_exit_requested(app, *code) {
                api.prevent_exit();
            }
        }
    }
    // Keep state.json's gui flag honest: when a window goes away the
    // flag must clear (a windowless serving process is safe to signal
    // again). Deferred a beat so the window registry has settled.
    if let tauri::RunEvent::WindowEvent {
        label,
        event: tauri::WindowEvent::Destroyed, ..
    } = &event
    {
        // A closed extra window ends its shells and lets go of its
        // watchers; the windows still left retire its panes,
        // snapshots and layout blob (ui/src/shellPersist.js).
        quit::window_gone(app, label);
        if label != MAIN_WINDOW {
            release_gui_window(app, label);
            if label != quick::QUICK_WINDOW {
                let _ = app.emit("gui://window-closed", serde_json::json!({ "label": label }));
            }
        }
        // The last real window closing quits, as it did before the
        // quick terminal: Tauri exits when the registry empties, and
        // the hidden quick window would keep it from ever emptying.
        // Destroying that too lets the exit (or a serving instance's
        // prevent_exit above) happen as usual. Not the registry as
        // it stands — this window may still be in it.
        if label != quick::QUICK_WINDOW
            && !gui_window_labels(app).iter().any(|l| l != label)
        {
            if let Some(w) = app.get_webview_window(quick::QUICK_WINDOW) {
                let _ = w.destroy();
            }
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            web::refresh_state_file(&app);
        });
    }
    if let tauri::RunEvent::Exit = event {
        // Never leave secure keyboard entry on behind us: it is the
        // system's, and other apps' shortcuts stop working under it.
        secure_input::set(false);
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
            for (_, sess) in state.sessions.lock_unpoisoned().drain() {
                sess.hangup();
            }
        }
        // Language servers are our children — don't leave orphans.
        if let Some(state) = app.try_state::<lsp::LspState>() {
            lsp::shutdown(&state);
        }
    }
}

#[cfg(test)]
mod fs_ops_tests {
    use super::*;

    // keep-both naming and destination resolution moved to hut-core with
    // rename and copy-in (crates/hut-core/tests/fs.rs). The Finder trash
    // guard stays with the app.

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

    /// Linux trashes through GLib, not Finder, so unlike macOS's this one can
    /// run: the file leaves its folder and lands in the freedesktop Trash
    /// (files/ plus an info/ record naming where it came from). Under $HOME,
    /// since /tmp is often its own filesystem, where GLib wants a
    /// $topdir/.Trash-$uid it may not be allowed to make.
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_trash_lands_in_the_freedesktop_trash() {
        let home = std::path::PathBuf::from(std::env::var("HOME").unwrap());
        let dir = home.join(format!("hut-trash-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let name = format!("doomed-{}.txt", std::process::id());
        let f = dir.join(&name);
        std::fs::write(&f, "x").unwrap();
        trash_guarded(&f).unwrap();
        assert!(!f.exists(), "trashed file left in place");
        let data = std::env::var("XDG_DATA_HOME")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| home.join(".local/share"));
        let trashed = data.join("Trash/files").join(&name);
        assert!(trashed.exists(), "{} not in the Trash", trashed.display());
        let _ = std::fs::remove_file(trashed);
        let _ = std::fs::remove_file(data.join("Trash/info").join(format!("{name}.trashinfo")));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A fresh temp dir, canonicalized (macOS's temp dir is behind the
    /// /var → /private/var link).
    fn discard_root(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("hut-discard-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::canonicalize(dir).unwrap()
    }

    // A dangling symlink at the destination is a conflict (hut-core lstats
    // it), so Replace must be able to discard it. There's no target to
    // canonicalize; the link is guarded by its own path and unlinked, never
    // handed to the Finder, so these tests stay clear of osascript.

    #[test]
    fn overwrite_rename_replaces_a_dangling_symlink() {
        let root = discard_root("rename");
        std::fs::write(root.join("a.txt"), "new").unwrap();
        std::os::unix::fs::symlink("nowhere", root.join("b.txt")).unwrap();
        let dest = hut_core::fs::rename(
            &root.join("a.txt"),
            &root.join("b.txt"),
            hut_core::fs::OnConflict::Overwrite,
            &trash_discard,
        )
        .unwrap();
        assert_eq!(dest, root.join("b.txt"));
        assert_eq!(std::fs::read_to_string(root.join("b.txt")).unwrap(), "new");
        assert!(!root.join("a.txt").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn overwrite_copy_in_replaces_a_dangling_symlink() {
        let root = discard_root("copy-in");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("dst")).unwrap();
        std::fs::write(root.join("src/a.txt"), "new").unwrap();
        std::os::unix::fs::symlink("nowhere", root.join("dst/a.txt")).unwrap();
        let dest = hut_core::fs::copy_in(
            &root.join("src/a.txt"),
            &root.join("dst"),
            hut_core::fs::OnConflict::Overwrite,
            &trash_discard,
        )
        .unwrap();
        assert_eq!(dest, root.join("dst/a.txt"));
        assert_eq!(std::fs::read_to_string(root.join("dst/a.txt")).unwrap(), "new");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn trash_depth_guard_holds_without_a_home() {
        use std::path::Path;
        assert!(trash_refusal(Path::new("/tmp"), None).is_some());
        assert!(trash_refusal(Path::new("/private/tmp/scratch"), None).is_none());
    }
}

#[cfg(test)]
mod tests {
    /// With no `$SHELL`, a host without zsh still gets a shell that exists.
    #[cfg(desktop)]
    #[test]
    fn the_fallback_shell_is_one_the_host_has() {
        assert_eq!(crate::fallback_shell(|p| p == "/bin/zsh"), "/bin/zsh");
        assert_eq!(crate::fallback_shell(|_| false), "/bin/sh");
    }

    #[test]
    fn watch_modes_parse_and_refuse_anything_else() {
        assert_eq!(crate::Watch::parse(None), Ok(crate::Watch::Own));
        assert_eq!(crate::Watch::parse(Some("ro")), Ok(crate::Watch::ReadOnly));
        assert_eq!(crate::Watch::parse(Some("rw")), Ok(crate::Watch::Writable));
        assert!(crate::Watch::parse(Some("own")).is_err());
    }

    use super::*;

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
            state.sessions.lock_unpoisoned().get("t1").is_none(),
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
            state.sessions.lock_unpoisoned().get("t1").map(|s| s.spawn_gen),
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
            state.sessions.lock_unpoisoned().get("t1").map(|s| s.spawn_gen),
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
    #[cfg(desktop)]
    struct StuckWriter;
    #[cfg(desktop)]
    impl std::io::Write for StuckWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            std::thread::sleep(Duration::from_secs(3));
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// Answers within `d`, run off this thread so a wedge fails the test
    /// instead of hanging it.
    #[cfg(desktop)]
    fn answers_within<T: Send + 'static>(d: Duration, f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(f());
        });
        rx.recv_timeout(d).ok()
    }

    #[cfg(desktop)]
    #[test]
    fn a_backpressured_write_does_not_wedge_its_caller_or_other_terminals() {
        let state = Arc::new(AppState::default());
        // A real master (resize etc. need one) whose write half is stuck.
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
            .unwrap();
        let writer: Box<dyn std::io::Write + Send> = Box::new(StuckWriter);
        state.sessions.lock_unpoisoned().insert(
            "t1".into(),
            PtySession {
                kind: PtyKind::Local {
                    master: pair.master,
                    input: hut_core::pty::local_input(Arc::new(Mutex::new(writer))),
                    shell_pid: None,
                    hangup: Arc::default(),
                },
                spawn_gen: 1,
            },
        );

        // A write to the stuck tty only queues: its caller (a tokio worker
        // in pty_write) answers at once…
        let s = state.clone();
        let first = answers_within(Duration::from_millis(500), move || write_session(&s, "t1", b"paste"));
        assert_eq!(first, Some(Ok(())), "a write parked its caller on the stuck tty");
        std::thread::sleep(Duration::from_millis(50));

        // …so does input past the queue's cap, refused with a reason the
        // page shows rather than waited on…
        let s = state.clone();
        let big = vec![b'x'; 2 * 1024 * 1024];
        let refused = answers_within(Duration::from_millis(500), move || write_session(&s, "t1", &big));
        let err = refused.expect("input past the cap waited on the stuck tty").unwrap_err();
        assert!(err.contains("still waiting for the program"), "{err}");

        // …a resize of the same pane, and every other tab's write.
        let s = state.clone();
        let resized =
            answers_within(Duration::from_millis(500), move || resize_session(&s, "t1", PtyGrid::new(100, 30, None, None)));
        assert_eq!(resized, Some(Ok(())));
        let s = state.clone();
        assert!(
            answers_within(Duration::from_secs(1), move || write_session(&s, "t2", b"y")).is_some(),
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

        reap_orphans_impl(&state, MAIN_WINDOW);

        let sessions: Vec<String> = {
            let g = state.sessions.lock_unpoisoned();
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

    /// File ▸ New Window: every window reaps its own previous run at boot,
    /// so a second window booting (or main reloading while it lives) must
    /// take only its own shells — never another window's, never a browser's.
    #[test]
    fn a_window_reaps_only_its_own_shells() {
        let state = AppState::default();
        for (id, owner) in [("t-own-main", MAIN_WINDOW), ("t-own-w2", "win-2")] {
            insert_session(&state, id);
            claim_gui_term(&state, owner, id);
        }
        insert_session(&state, "t-own-nobody");
        web::claim_term("client-own-web", "t-own-web");
        insert_session(&state, "t-own-web");
        let live = |state: &AppState| {
            let mut v: Vec<String> = state.sessions.lock_unpoisoned().keys().cloned().collect();
            v.sort();
            v
        };

        reap_orphans_impl(&state, "win-2");
        assert_eq!(
            live(&state),
            vec!["t-own-main", "t-own-web"],
            "win-2 booting takes its own and the unclaimed, never main's or a browser's"
        );

        reap_orphans_impl(&state, MAIN_WINDOW);
        assert_eq!(live(&state), vec!["t-own-web"]);
        assert!(state.gui_owners.lock_unpoisoned().is_empty(), "reaped shells drop their owner record");
        web::release_term("t-own-web");
    }

    /// Closing a window hangs up exactly the shells it spawned.
    #[test]
    fn closing_a_window_releases_exactly_its_shells() {
        let state = AppState::default();
        for (id, owner) in [("t-o-1", MAIN_WINDOW), ("t-o-2", "win-2"), ("t-o-3", "win-2")] {
            insert_session(&state, id);
            claim_gui_term(&state, owner, id);
        }
        let mut owned = gui_owned_terms(&state, "win-2");
        owned.sort();
        assert_eq!(owned, vec!["t-o-2", "t-o-3"]);
        release_gui_terms(&state, "win-2");
        assert!(gui_owned_terms(&state, "win-2").is_empty());
        let live: Vec<String> = state.sessions.lock_unpoisoned().keys().cloned().collect();
        assert_eq!(live, vec!["t-o-1"], "main's shell is untouched");
        assert_eq!(gui_owned_terms(&state, MAIN_WINDOW), vec!["t-o-1"]);
    }

    /// A spawn from a window that closes while it is in flight is hung up
    /// (it claimed first) and any later one is refused, so no shell outlives
    /// its window unowned. Reopening the label lifts the refusal.
    #[test]
    fn a_closed_windows_spawns_never_outlive_it() {
        let state = AppState::default();
        let lost = spawn_session_owned(&state, "t-c-1", 1, Some("win-3"), || {
            release_gui_terms(&state, "win-3"); // the window closes mid-build
            Ok(PtyKind::Pending)
        });
        assert_eq!(lost, Ok(false), "the in-flight spawn lost its slot");
        assert!(state.sessions.lock_unpoisoned().is_empty());
        assert!(state.gui_owners.lock_unpoisoned().is_empty());

        let refused = spawn_session_owned(&state, "t-c-2", 2, Some("win-3"), || Ok(PtyKind::Pending));
        assert!(refused.is_err(), "a closed window can't claim a shell");
        assert!(state.sessions.lock_unpoisoned().is_empty());

        state.gui_closed.lock_unpoisoned().remove("win-3"); // open_window reuses the label
        assert_eq!(spawn_session_owned(&state, "t-c-3", 3, Some("win-3"), || Ok(PtyKind::Pending)), Ok(true));
        assert_eq!(gui_owned_terms(&state, "win-3"), vec!["t-c-3"]);
    }

    /// The owner record lives and dies with its session: a kill never wipes
    /// the claim of the respawn that follows it, and a kill landing while a
    /// spawn builds leaves neither a session nor a stray record.
    #[test]
    fn owner_records_follow_their_session() {
        let state = AppState::default();
        assert_eq!(spawn_session_owned(&state, "t-r", 1, Some("win-2"), || Ok(PtyKind::Pending)), Ok(true));
        kill_session(&state, "t-r");
        assert!(gui_owned_terms(&state, "win-2").is_empty());
        assert_eq!(spawn_session_owned(&state, "t-r", 2, Some("win-2"), || Ok(PtyKind::Pending)), Ok(true));
        kill_session(&state, "t-unrelated");
        assert_eq!(gui_owned_terms(&state, "win-2"), vec!["t-r"], "the respawn keeps its claim");

        let raced = spawn_session_owned(&state, "t-k", 3, Some("win-2"), || {
            kill_session(&state, "t-k");
            Ok(PtyKind::Pending)
        });
        assert_eq!(raced, Ok(false));
        assert!(!state.sessions.lock_unpoisoned().contains_key("t-k"));
        assert!(!state.gui_owners.lock_unpoisoned().contains_key("t-k"));

        // A failed fresh spawn unwinds its record with its Pending marker.
        assert!(spawn_session_owned(&state, "t-f", 4, Some("win-2"), || Err("no".into())).is_err());
        assert!(!state.gui_owners.lock_unpoisoned().contains_key("t-f"));
    }

    /// Who a menu pick or an IDE tool call goes to: the focused window, else
    /// main, else the lowest label; nobody with no GUI window.
    #[test]
    fn requests_go_to_the_window_in_front() {
        assert_eq!(pick_front([("main", false), ("win-2", true)].into_iter()).as_deref(), Some("win-2"));
        assert_eq!(pick_front([("win-2", false), ("main", false)].into_iter()).as_deref(), Some("main"));
        assert_eq!(pick_front([("win-3", false), ("win-2", false)].into_iter()).as_deref(), Some("win-2"));
        assert_eq!(pick_front(std::iter::empty()), None);
    }

    #[test]
    fn gui_client_ids_per_window() {
        assert_eq!(gui_client_id(MAIN_WINDOW), GUI_CLIENT, "main keeps the key its state always had");
        assert_eq!(gui_client_id("win-2"), "__gui:win-2");
        assert_ne!(gui_client_id("win-2"), gui_client_id("win-3"));
        assert!(is_gui_client(GUI_CLIENT) && is_gui_client(&gui_client_id("win-7")));
        assert!(!is_gui_client(&web::ws_client_id("__gui:win-2")), "a browser can't pass for a window");
        assert!(!is_gui_client("__guix"));
    }

    #[test]
    fn window_numbers_fill_the_lowest_gap() {
        assert_eq!(next_window_number(["main"].into_iter()), 2);
        assert_eq!(next_window_number(["main", "win-2", "win-4"].into_iter()), 3);
        assert_eq!(next_window_number(["main", "win-2", "win-3"].into_iter()), 4);
        assert_eq!(next_window_number(["main", "win-x"].into_iter()), 2);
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
#[cfg(all(test, desktop))] // a real PTY: portable-pty is desktop-only
mod hangup_escalation_tests {
    use super::*;
    use portable_pty::CommandBuilder;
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
            while matches!(std::io::Read::read(&mut reader, &mut buf), Ok(n) if n > 0) {}
        });
        let hangup = Arc::new(hut_core::pty::Supervision::default());
        hut_core::pty::supervise(child, shell_pid, hangup.clone(), T_HUP, T_TERM);
        let writer = pair.master.take_writer().unwrap();
        let pid = shell_pid.expect("child pid");
        (
            PtySession {
                kind: PtyKind::Local {
                    master: pair.master,
                    input: hut_core::pty::local_input(Arc::new(Mutex::new(writer))),
                    shell_pid,
                    hangup,
                },
                spawn_gen: 1,
            },
            pid,
        )
    }

    fn control_of(sess: &PtySession) -> Arc<hut_core::pty::Supervision> {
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
            !ctl.sent_kill(),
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
            !ctl.sent_term() && !ctl.sent_kill(),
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
        state.sessions.lock_unpoisoned().insert("t-esc".into(), old);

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

    /// With File ▸ New Window there are several GUI clients: a web teardown
    /// keeps every one of their watchers (tree and open files), and closing
    /// one window releases only that window's.
    #[test]
    fn web_teardown_keeps_every_gui_window_and_a_close_releases_only_its_own() {
        let a = temp_root("gui-many-a");
        let tw = TreeWatch::default();
        let win2 = gui_client_id("win-2");
        let file = a.join("open.txt");
        std::fs::write(&file, "x").unwrap();
        for c in [GUI_CLIENT, win2.as_str(), "web:tab"] {
            let _rx = watch_into_channel(&tw, c, &a);
            file_watch_for(&tw, c, vec![file.to_string_lossy().into_owned()], |_| {}).unwrap();
        }
        fn keys<V>(m: &Mutex<HashMap<String, V>>) -> Vec<String> {
            let mut v: Vec<String> = m.lock_unpoisoned().keys().cloned().collect();
            v.sort();
            v
        }

        tree_release_web_clients(&tw);
        let both = vec![GUI_CLIENT.to_string(), win2.clone()];
        assert_eq!(keys(&tw.watchers), both, "every GUI window's tree watcher survives");
        assert_eq!(keys(&tw.file_watchers), both, "and every one's open-file watcher");

        tree_release_client(&tw, &win2);
        assert_eq!(keys(&tw.watchers), vec![GUI_CLIENT.to_string()], "a closed window takes only its own");
        assert_eq!(keys(&tw.file_watchers), vec![GUI_CLIENT.to_string()]);
        let _ = std::fs::remove_dir_all(&a);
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
