//! The macOS traffic lights, shown or hidden with the app's own top bar.
//!
//! An unpinned top bar (Settings ▸ Appearance ▸ Layout, ui/src/topbar.js)
//! hides until the pointer reaches the window's top edge, and the window's
//! controls go with it: AppKit draws them over the page, so the page asks
//! here. Off macOS the controls are the page's own (#win-controls) and hide
//! with the bar in CSS.

/// Show or hide the close, minimize and zoom buttons of the calling window.
#[tauri::command]
pub fn window_buttons(window: tauri::WebviewWindow, visible: bool) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || set(&w, visible));
}

fn set(window: &tauri::WebviewWindow, visible: bool) {
    use objc2_app_kit::{NSWindow, NSWindowButton};
    use objc2_foundation::MainThreadMarker;
    if MainThreadMarker::new().is_none() {
        return;
    }
    let Ok(ptr) = window.ns_window() else { return };
    // SAFETY: tao's NSWindow, alive as long as `window`; on the main thread.
    let Some(ns) = (unsafe { (ptr as *const NSWindow).as_ref() }) else { return };
    for kind in [NSWindowButton::CloseButton, NSWindowButton::MiniaturizeButton, NSWindowButton::ZoomButton] {
        if let Some(button) = ns.standardWindowButton(kind) {
            button.setHidden(!visible);
        }
    }
}
