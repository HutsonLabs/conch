// Quitting (⌘Q, the Dock's Quit, logout/restart/shutdown) and the
// updater's relaunch flush the windows first.
//
// Each way out starts one round here: `app://before-quit` goes to every
// window whose page joined (`quit_join`, sent by ui/src/quitFlush.js as it
// starts), and the round ends when every one of them answered:
//  - `quit_ready`: its editors' pending autosaves are written and its
//    terminals' snapshots are on disk;
//  - `quit_hold`: it is asking the user about unsaved local edits (Save /
//    Discard / Cancel), so the timeout stops applying — the window is alive,
//    the user is deciding;
//  - `quit_cancel`: the user chose Cancel; nothing quits.
// A window that says nothing within `TIMEOUT` (a hung page) doesn't hold
// the quit hostage: the round finishes without it.
//
// How each way out is caught:
//  - ⌘Q is the app menu's own Quit item (lib.rs install_menu), not the
//    predefined one, which goes straight to `-[NSApp terminate:]`.
//  - The Dock's Quit and logout send the quit Apple event, which calls
//    `terminate:` → `applicationShouldTerminate:`. tao's app delegate has no
//    such method, so `install_terminate_hook` adds one: it answers
//    NSTerminateLater, runs the round, and replies when it ends (YES to
//    quit, NO on Cancel) — logout carries on once term.hut has flushed.
//  - `app.exit(n)` from anywhere re-enters `RunEvent::ExitRequested` with
//    `Some(n)`; lib.rs holds it (`on_exit_requested`) while a round runs and
//    lets it through once the round approved the exit.
//  - The updater's relaunch (`relaunch`) runs a round before restarting.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};

/// How long a window that never answers may hold up the quit.
pub const TIMEOUT: Duration = Duration::from_secs(3);

/// What happens when a round ends with "go".
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum After {
    /// `app.exit(code)`.
    Exit(i32),
    /// The updater's relaunch onto the freshly installed build.
    Relaunch,
    /// Answer a pending `applicationShouldTerminate:` (macOS).
    Reply,
}

/// One quit in progress.
#[derive(Debug)]
struct Round {
    id: u64,
    after: After,
    /// Windows still to answer.
    waiting: HashSet<String>,
    /// A window is asking the user; no timeout.
    held: bool,
}

/// What a step of the round decided.
#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// Keep waiting.
    Pending,
    /// Everyone answered (or the clock ran out): do `After`.
    Go(After),
    /// The user cancelled: undo `After` (for `Reply`, answer NO).
    Cancelled(After),
}

/// The bookkeeping, apart from the app so the rules are testable.
#[derive(Default)]
pub struct QuitState {
    round: Mutex<Option<Round>>,
    seq: AtomicU64,
    /// Windows whose page runs quitFlush.js.
    joined: Mutex<HashSet<String>>,
    /// Set once a round said go: the exit it triggers must pass.
    approved: AtomicBool,
}

impl QuitState {
    pub fn approved(&self) -> bool {
        self.approved.load(Ordering::SeqCst)
    }

    pub fn running(&self) -> bool {
        self.round.lock().unwrap_or_else(|e| e.into_inner()).is_some()
    }

    fn join(&self, label: &str) {
        self.joined.lock().unwrap_or_else(|e| e.into_inner()).insert(label.to_string());
    }

    /// Start a round over the joined windows among `live`. None when one is
    /// already running (it carries on; this request is absorbed); otherwise
    /// the round's id and whether it is already decided (no window to ask).
    fn start(&self, after: After, live: &[String]) -> Option<(u64, Outcome)> {
        let mut round = self.round.lock().unwrap_or_else(|e| e.into_inner());
        if round.is_some() {
            return None;
        }
        let joined = self.joined.lock().unwrap_or_else(|e| e.into_inner());
        let waiting: HashSet<String> = live.iter().filter(|l| joined.contains(*l)).cloned().collect();
        let id = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        if waiting.is_empty() {
            self.approved.store(true, Ordering::SeqCst);
            return Some((id, Outcome::Go(after)));
        }
        *round = Some(Round { id, after, waiting, held: false });
        Some((id, Outcome::Pending))
    }

    fn step(&self, id: u64, f: impl FnOnce(&mut Round) -> Outcome) -> Outcome {
        let mut guard = self.round.lock().unwrap_or_else(|e| e.into_inner());
        let Some(round) = guard.as_mut().filter(|r| r.id == id) else { return Outcome::Pending };
        let out = f(round);
        match out {
            Outcome::Pending => {}
            Outcome::Go(_) => {
                self.approved.store(true, Ordering::SeqCst);
                *guard = None;
            }
            Outcome::Cancelled(_) => *guard = None,
        }
        out
    }

    /// `label` flushed.
    fn ready(&self, id: u64, label: &str) -> Outcome {
        self.step(id, |r| {
            r.waiting.remove(label);
            if r.waiting.is_empty() {
                Outcome::Go(r.after)
            } else {
                Outcome::Pending
            }
        })
    }

    fn hold(&self, id: u64) {
        self.step(id, |r| {
            r.held = true;
            Outcome::Pending
        });
    }

    fn cancel(&self, id: u64) -> Outcome {
        self.step(id, |r| Outcome::Cancelled(r.after))
    }

    /// A window went away mid-round: stop waiting for it.
    fn gone(&self, label: &str) -> Outcome {
        self.joined.lock().unwrap_or_else(|e| e.into_inner()).remove(label);
        let id = match self.round.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            Some(r) => r.id,
            None => return Outcome::Pending,
        };
        self.ready(id, label)
    }

    /// The clock ran out on round `id`: go, unless a window is asking.
    fn timed_out(&self, id: u64) -> Outcome {
        self.step(id, |r| if r.held { Outcome::Pending } else { Outcome::Go(r.after) })
    }
}

fn live_windows(app: &AppHandle) -> Vec<String> {
    app.webview_windows().into_keys().collect()
}

/// Start a quit round ending in `after`. Returns false when a round was
/// already running (this request rides on it).
pub fn request(app: &AppHandle, after: After) -> bool {
    let state = app.state::<QuitState>();
    let Some((id, out)) = state.start(after, &live_windows(app)) else { return false };
    if out != Outcome::Pending {
        settle(app, out);
        return true;
    }
    arm(app, id);
    true
}

/// Ask the joined windows to flush for round `id`, and start its clock.
fn arm(app: &AppHandle, id: u64) {
    let _ = app.emit("app://before-quit", serde_json::json!({ "id": id }));
    let timer = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(TIMEOUT);
        let out = timer.state::<QuitState>().timed_out(id);
        if out != Outcome::Pending {
            eprintln!("quit: a window didn't answer within {TIMEOUT:?}; quitting without it");
        }
        settle(&timer, out);
    });
}

/// Carry out what a round decided.
fn settle(app: &AppHandle, out: Outcome) {
    match out {
        Outcome::Pending => {}
        Outcome::Go(After::Exit(code)) => app.exit(code),
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        Outcome::Go(After::Relaunch) => crate::relaunch_updated(app),
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        Outcome::Go(After::Relaunch) => app.restart(),
        Outcome::Go(After::Reply) => reply_terminate(true),
        Outcome::Cancelled(After::Reply) => reply_terminate(false),
        Outcome::Cancelled(_) => {}
    }
}

/// The updater's relaunch, after the windows flushed.
pub fn relaunch(app: &AppHandle) {
    request(app, After::Relaunch);
}

/// `RunEvent::ExitRequested` with an explicit code (an `app.exit(n)`):
/// hold it for a round unless one already approved it. True when the exit
/// must be prevented.
pub fn on_exit_requested(app: &AppHandle, code: i32) -> bool {
    let state = app.state::<QuitState>();
    // `restart()` from a worker thread exits with RESTART_EXIT_CODE, which
    // can't be prevented; the relaunch that wanted a flush ran its round
    // before calling it.
    if state.approved() || code == tauri::RESTART_EXIT_CODE {
        return false;
    }
    if state.running() {
        return true; // the round in progress ends in its own exit
    }
    let Some((id, out)) = state.start(After::Exit(code), &live_windows(app)) else { return true };
    if out != Outcome::Pending {
        return false; // nobody to ask: let this very exit through
    }
    arm(app, id);
    true
}

/// A window was destroyed: a round waiting on it carries on without it.
pub fn window_gone(app: &AppHandle, label: &str) {
    if let Some(state) = app.try_state::<QuitState>() {
        let out = state.gone(label);
        settle(app, out);
    }
}

// --- commands ---------------------------------------------------------------

/// The calling window's page takes part in quit rounds.
#[tauri::command]
pub fn quit_join(window: tauri::Window, state: tauri::State<'_, QuitState>) {
    state.join(window.label());
}

/// The calling window flushed for round `id`.
#[tauri::command]
pub fn quit_ready(app: AppHandle, window: tauri::Window, id: u64) {
    let out = app.state::<QuitState>().ready(id, window.label());
    settle(&app, out);
}

/// The calling window is asking the user; don't time the round out.
#[tauri::command]
pub fn quit_hold(state: tauri::State<'_, QuitState>, id: u64) {
    state.hold(id);
}

/// The user cancelled the quit.
#[tauri::command]
pub fn quit_cancel(app: AppHandle, id: u64) {
    let out = app.state::<QuitState>().cancel(id);
    settle(&app, out);
}

/// The app menu's Quit item (⌘Q).
pub fn menu_quit(app: &AppHandle) {
    request(app, After::Exit(0));
}

// --- macOS: applicationShouldTerminate: ----------------------------------

#[cfg(target_os = "macos")]
mod mac {
    use std::sync::OnceLock;

    use objc2::runtime::{AnyClass, AnyObject, Bool, Sel};
    use objc2::{class, msg_send, sel};
    use tauri::{AppHandle, Manager};

    static APP: OnceLock<AppHandle> = OnceLock::new();

    const TERMINATE_CANCEL: usize = 0;
    const TERMINATE_NOW: usize = 1;
    const TERMINATE_LATER: usize = 2;

    extern "C-unwind" fn should_terminate(_this: &AnyObject, _cmd: Sel, _sender: *mut AnyObject) -> usize {
        let Some(app) = APP.get() else { return TERMINATE_NOW };
        let state = app.state::<super::QuitState>();
        if state.approved() {
            return TERMINATE_NOW;
        }
        let Some((id, out)) = state.start(super::After::Reply, &super::live_windows(app)) else {
            // A round (⌘Q's, or the updater's) is already running and ends
            // in its own exit; this second request has nothing to add.
            return TERMINATE_CANCEL;
        };
        if out != super::Outcome::Pending {
            return TERMINATE_NOW;
        }
        super::arm(app, id);
        TERMINATE_LATER
    }

    pub fn install(app: &AppHandle) {
        let _ = APP.set(app.clone());
        unsafe {
            let nsapp: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            if nsapp.is_null() {
                return;
            }
            let delegate: *mut AnyObject = msg_send![nsapp, delegate];
            if delegate.is_null() {
                eprintln!("quit: no app delegate; Dock Quit and logout won't flush");
                return;
            }
            let cls: *const AnyClass = (*delegate).class();
            let imp: objc2::runtime::Imp = std::mem::transmute(
                should_terminate as extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> usize,
            );
            let added = objc2::ffi::class_addMethod(
                cls as *mut AnyClass,
                sel!(applicationShouldTerminate:),
                imp,
                c"Q@:@".as_ptr(),
            );
            if !added.as_bool() {
                eprintln!("quit: applicationShouldTerminate: already defined; Dock Quit and logout won't flush");
            }
        }
    }

    /// `replyToApplicationShouldTerminate:` on the main thread, through
    /// the main operation queue: it runs in every run loop mode, including
    /// the modal one AppKit waits in after NSTerminateLater.
    pub fn reply(quit: bool) {
        let block = block2::RcBlock::new(move || unsafe {
            let nsapp: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            let _: () = msg_send![nsapp, replyToApplicationShouldTerminate: Bool::new(quit)];
        });
        unsafe {
            let queue: *mut AnyObject = msg_send![class!(NSOperationQueue), mainQueue];
            let _: () = msg_send![queue, addOperationWithBlock: &*block];
        }
    }
}

/// Catch the Dock's Quit and logout (see the module comment). Main thread,
/// once, after launch.
pub fn install_terminate_hook(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    mac::install(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

fn reply_terminate(quit: bool) {
    #[cfg(target_os = "macos")]
    mac::reply(quit);
    #[cfg(not(target_os = "macos"))]
    let _ = quit;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn live(labels: &[&str]) -> Vec<String> {
        labels.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn with_no_joined_window_the_quit_goes_at_once() {
        let q = QuitState::default();
        let (_, out) = q.start(After::Exit(0), &live(&["main", "quick"])).unwrap();
        assert_eq!(out, Outcome::Go(After::Exit(0)));
        assert!(q.approved(), "the exit this triggers must pass");
    }

    #[test]
    fn the_round_waits_for_every_joined_live_window() {
        let q = QuitState::default();
        q.join("main");
        q.join("win-2");
        q.join("win-closed");
        let (id, out) = q.start(After::Exit(0), &live(&["main", "win-2", "quick"])).unwrap();
        assert_eq!(out, Outcome::Pending);
        assert!(!q.approved());
        assert_eq!(q.ready(id, "main"), Outcome::Pending);
        assert_eq!(q.ready(id + 7, "win-2"), Outcome::Pending, "another round's answer is ignored");
        assert_eq!(q.ready(id, "win-2"), Outcome::Go(After::Exit(0)));
        assert!(q.approved());
        assert!(!q.running());
    }

    #[test]
    fn a_second_request_rides_on_the_running_round() {
        let q = QuitState::default();
        q.join("main");
        let (id, _) = q.start(After::Exit(0), &live(&["main"])).unwrap();
        assert!(q.start(After::Relaunch, &live(&["main"])).is_none());
        assert_eq!(q.ready(id, "main"), Outcome::Go(After::Exit(0)));
    }

    #[test]
    fn cancel_ends_the_round_without_approving() {
        let q = QuitState::default();
        q.join("main");
        let (id, _) = q.start(After::Reply, &live(&["main"])).unwrap();
        assert_eq!(q.cancel(id), Outcome::Cancelled(After::Reply));
        assert!(!q.approved());
        assert!(!q.running());
        // A later quit starts afresh.
        let (id2, _) = q.start(After::Exit(0), &live(&["main"])).unwrap();
        assert_ne!(id, id2);
    }

    #[test]
    fn the_timeout_goes_unless_a_window_is_asking_the_user() {
        let q = QuitState::default();
        q.join("main");
        let (id, _) = q.start(After::Exit(0), &live(&["main"])).unwrap();
        assert_eq!(q.timed_out(id), Outcome::Go(After::Exit(0)), "a hung page can't block quit");

        let q = QuitState::default();
        q.join("main");
        let (id, _) = q.start(After::Exit(0), &live(&["main"])).unwrap();
        q.hold(id);
        assert_eq!(q.timed_out(id), Outcome::Pending, "the user is deciding");
        assert_eq!(q.ready(id, "main"), Outcome::Go(After::Exit(0)));
    }

    #[test]
    fn a_window_closing_mid_round_is_not_waited_for() {
        let q = QuitState::default();
        q.join("main");
        q.join("win-2");
        let (id, _) = q.start(After::Relaunch, &live(&["main", "win-2"])).unwrap();
        assert_eq!(q.ready(id, "main"), Outcome::Pending);
        assert_eq!(q.gone("win-2"), Outcome::Go(After::Relaunch));
    }
}
