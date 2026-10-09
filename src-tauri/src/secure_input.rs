//! Secure keyboard entry while a terminal is at a password prompt
//! (ui/src/secureInput.js decides when). macOS's secure event input keeps
//! every other process — keyloggers, accessibility tools, an event tap — from
//! reading the keys typed while it is on; Terminal.app and iTerm2 offer it as
//! a menu item, Ghostty turns it on by itself at a password prompt, as this
//! does.
//!
//! The Carbon calls are reference-counted by the system: every Enable needs
//! its Disable, or secure input outlives the prompt (and the app) and other
//! apps' shortcuts stop working. So the state lives here, behind one flag,
//! and a request that wouldn't change it is a no-op: the UI may say "on"
//! twice, or "off" when it was never on, and the count still pairs.
//!
//! Elsewhere there is nothing to turn on; the command answers false.

use std::sync::atomic::{AtomicBool, Ordering};

static ON: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "macos")]
mod carbon {
    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        pub fn EnableSecureEventInput() -> i32;
        pub fn DisableSecureEventInput() -> i32;
    }
}

/// Turn secure keyboard entry on or off. Returns whether it is on now.
#[tauri::command]
pub fn secure_input(on: bool) -> bool {
    set(on)
}

/// The flag-guarded switch behind the command (and the app's exit hook).
pub fn set(on: bool) -> bool {
    if ON.swap(on, Ordering::SeqCst) == on {
        return on && cfg!(target_os = "macos");
    }
    #[cfg(target_os = "macos")]
    // SAFETY: plain Carbon calls with no arguments; the flag above pairs them.
    unsafe {
        if on {
            carbon::EnableSecureEventInput();
        } else {
            carbon::DisableSecureEventInput();
        }
    }
    on && cfg!(target_os = "macos")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One test owns the global flag, so the sequence can't interleave.
    #[test]
    fn requests_pair_however_often_they_repeat() {
        assert!(!ON.load(Ordering::SeqCst));
        let on = cfg!(target_os = "macos");
        assert_eq!(set(true), on);
        assert_eq!(set(true), on); // already on: no second Enable
        assert!(ON.load(Ordering::SeqCst));
        assert!(!set(false));
        assert!(!set(false)); // already off: no unpaired Disable
        assert!(!ON.load(Ordering::SeqCst));
    }
}
