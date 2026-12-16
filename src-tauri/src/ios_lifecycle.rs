//! A few seconds of background time when the app leaves the foreground.
//!
//! iOS suspends an app soon after it resigns active. The page flushes its
//! unsaved editors and shell snapshots on `visibilitychange` / `pagehide`
//! (ui/src/quitFlush.js), and those writes go through the backend: a remote
//! file's save over SSH, a local state file. Suspended halfway, a write
//! either lands at the next foreground or not at all. Asking UIKit for a
//! background task on resign-active (`WindowEvent::Suspended`) keeps the
//! process running long enough for them to finish; the task ends after
//! `HOLD`, when UIKit says time is up, or when the app comes back, whichever
//! is first.

use std::sync::atomic::{AtomicPtr, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use objc2::runtime::AnyObject;
use objc2::{class, msg_send};

/// `UIBackgroundTaskInvalid`.
const INVALID: usize = 0;

/// How long a flush gets. Saves are small; UIKit allows ~30 s at most.
const HOLD: Duration = Duration::from_secs(8);

/// The task held now (`INVALID` for none), and a count of tasks begun, so a
/// timer for an earlier one never ends a later one.
static TASK: Mutex<(u64, usize)> = Mutex::new((0, INVALID));

/// `UIApplication.sharedApplication`, read on the main thread (it is
/// main-thread API) and kept for ending a task from the timer's thread. The
/// singleton lives as long as the process.
static APP: AtomicPtr<AnyObject> = AtomicPtr::new(std::ptr::null_mut());

/// The app resigned active: hold a background task for `HOLD`. Main thread
/// (the run event handler).
pub fn on_suspended() {
    end_current();
    let handler = block2::RcBlock::new(end_current);
    // SAFETY: UIApplication's shared instance, read on the main thread; the
    // block is copied by UIKit.
    let id: usize = unsafe {
        let app: *mut AnyObject = msg_send![class!(UIApplication), sharedApplication];
        if app.is_null() {
            return;
        }
        APP.store(app, Ordering::Release);
        msg_send![app, beginBackgroundTaskWithExpirationHandler: &*handler]
    };
    if id == INVALID {
        return;
    }
    let generation = {
        let Ok(mut task) = TASK.lock() else { return };
        task.0 += 1;
        task.1 = id;
        task.0
    };
    let _ = std::thread::Builder::new().name("hut-bg-task".into()).spawn(move || {
        std::thread::sleep(HOLD);
        end_if(generation);
    });
}

/// The app is in front again: no background time needed.
pub fn on_resumed() {
    end_current();
}

fn end_if(generation: u64) {
    let id = {
        let Ok(mut task) = TASK.lock() else { return };
        if task.0 != generation {
            return;
        }
        std::mem::replace(&mut task.1, INVALID)
    };
    end(id);
}

fn end_current() {
    let id = match TASK.lock() {
        Ok(mut task) => std::mem::replace(&mut task.1, INVALID),
        Err(_) => return,
    };
    end(id);
}

fn end(id: usize) {
    if id == INVALID {
        return;
    }
    let app = APP.load(Ordering::Acquire);
    if app.is_null() {
        return;
    }
    // SAFETY: the app singleton stored above; endBackgroundTask: may be
    // called from any thread, with an id beginBackgroundTask… returned, and
    // each id is ended once (taken out of TASK under its lock).
    unsafe {
        let _: () = msg_send![app, endBackgroundTask: id];
    }
}
