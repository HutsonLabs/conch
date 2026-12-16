// The OS's Reduce transparency, which forces the page's glass solid (settings.js
// applyGlass). The page asks `prefers-reduced-transparency` first, but a
// WKWebView on an older macOS may not know that media feature, or may parse
// it without following the accessibility switch — so on macOS the answer also
// comes straight from AppKit, and a change to it is pushed to every window as
// `os://reduce-transparency` (a bool), live, the way the media query's own
// change event would be. Linux and the browser use the media query alone.

use std::ptr::NonNull;

use block2::RcBlock;
use objc2_app_kit::{NSWorkspace, NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification};
use objc2_foundation::NSNotification;
use tauri::Emitter;

fn reduces() -> bool {
    NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceTransparency()
}

/// Whether System Settings › Accessibility › Display › Reduce transparency
/// is on.
#[tauri::command]
pub fn os_reduce_transparency() -> bool {
    reduces()
}

/// Whether VoiceOver is running, for the terminal's screen-reader mode
/// (ui/src/termA11y.js: Settings › Terminal › Screen reader support, "auto").
/// Asked, not observed: VoiceOver is switched from outside the app (⌘F5),
/// and the page asks again each time the window comes to the front.
#[tauri::command]
pub fn os_voiceover() -> bool {
    NSWorkspace::sharedWorkspace().isVoiceOverEnabled()
}

/// Emit `os://reduce-transparency` to every window each time the display
/// accessibility options change. Called once, from setup, on the main thread.
pub fn observe(app: &tauri::AppHandle) {
    let app = app.clone();
    let block = RcBlock::new(move |_: NonNull<NSNotification>| {
        let _ = app.emit("os://reduce-transparency", reduces());
    });
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    // SAFETY: the name is AppKit's constant; no object filter and no queue,
    // so the block runs on the posting thread (AppKit posts this on the
    // main thread); it captures only an AppHandle, which is Send + Sync.
    let observer = unsafe {
        center.addObserverForName_object_queue_usingBlock(
            Some(NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification),
            None,
            None,
            &block,
        )
    };
    // Observed for the life of the app: the token is never removed.
    std::mem::forget(observer);
}
