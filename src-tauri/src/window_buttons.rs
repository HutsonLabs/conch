//! The macOS traffic lights: shown or hidden with the chrome under them, and
//! kept centred on the app's top row as the UI scale grows or shrinks it.
//!
//! An unpinned top bar (Settings ▸ Appearance ▸ Layout, ui/src/topbar.js)
//! hides until the pointer reaches the window's top edge. The window's
//! controls stay on its row anyway (windowControlsKeep, the default) or,
//! switched off, go with it unless the sidebar's header row is there to hold
//! them: AppKit draws them over the page, so the page asks here. Off macOS
//! the controls are the page's own (#win-controls) and CSS does the same.
//!
//! Native fullscreen is macOS's: the buttons come down with the menu bar in
//! its own place, so nothing here touches them while the window is
//! fullscreen (the page doesn't ask then either). Leaving it, tao re-insets
//! them and the frame changes that posts, plus the page's re-ask as
//! html.fullscreen goes, put them back on the page's row.
//!
//! The row: the page's --sb-row (26px at 100%, rem) is the lights' centre.
//! The window opens with tao's inset for 100% (lib.rs macos_glass, which tao
//! re-applies on every draw and after fullscreen); a centre the page sends
//! here is kept per window and put back each time AppKit or tao moves the
//! buttons or their titlebar container, so the two settle on the page's row
//! within the same pass, before anything is shown.

use hut_core::sync::LockExt;
use std::collections::HashMap;
use std::ptr::NonNull;
use std::sync::Mutex;

use block2::RcBlock;
use objc2::rc::Weak;
use objc2_app_kit::{NSView, NSViewFrameDidChangeNotification, NSWindow, NSWindowButton, NSWindowStyleMask};
use objc2_foundation::{MainThreadMarker, NSNotification, NSNotificationCenter};

/// Each window's row centre (points from its top), by NSWindow address.
static CENTRES: Mutex<Option<HashMap<usize, f64>>> = Mutex::new(None);

/// Show or hide the close, minimize and zoom buttons of the calling window,
/// and (`center`, CSS px = points) centre them on that row.
#[tauri::command]
pub fn window_buttons(window: tauri::WebviewWindow, visible: bool, center: Option<f64>) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || set(&w, visible, center));
}

fn set(window: &tauri::WebviewWindow, visible: bool, center: Option<f64>) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    let Ok(ptr) = window.ns_window() else { return };
    // SAFETY: tao's NSWindow, alive as long as `window`; on the main thread.
    let Some(ns) = (unsafe { (ptr as *const NSWindow).as_ref() }) else { return };
    if fullscreen(ns) {
        return;
    }
    for kind in [NSWindowButton::CloseButton, NSWindowButton::MiniaturizeButton, NSWindowButton::ZoomButton] {
        if let Some(button) = ns.standardWindowButton(kind) {
            button.setHidden(!visible);
        }
    }
    let Some(center) = center.filter(|c| c.is_finite() && *c > 0.0) else { return };
    CENTRES.lock_unpoisoned().get_or_insert_with(HashMap::new).insert(key(ns), center);
    observe(ns);
    place(ns);
}

/// In native fullscreen, where AppKit shows and places the buttons itself.
fn fullscreen(ns: &NSWindow) -> bool {
    ns.styleMask().contains(NSWindowStyleMask::FullScreen)
}

fn key(ns: &NSWindow) -> usize {
    ns as *const NSWindow as usize
}

/// The three buttons and the titlebar container that holds them.
fn parts(ns: &NSWindow) -> Option<([objc2::rc::Retained<objc2_app_kit::NSButton>; 3], objc2::rc::Retained<NSView>)> {
    let close = ns.standardWindowButton(NSWindowButton::CloseButton)?;
    let mini = ns.standardWindowButton(NSWindowButton::MiniaturizeButton)?;
    let zoom = ns.standardWindowButton(NSWindowButton::ZoomButton)?;
    // SAFETY: plain view-hierarchy getters, on the main thread.
    let container = unsafe { close.superview()?.superview()? };
    Some(([close, mini, zoom], container))
}

/// Put the buttons back each time their frames, or their container's,
/// change. Once per window: the close button's frame-change flag says it's
/// done (a new window at a dead one's address starts without it).
fn observe(ns: &NSWindow) {
    let Some(([close, ..], container)) = parts(ns) else { return };
    if close.postsFrameChangedNotifications() {
        return;
    }
    let center = NSNotificationCenter::defaultCenter();
    for view in [&**close as &NSView, &*container] {
        view.setPostsFrameChangedNotifications(true);
        let weak = Weak::from(ns);
        let block = RcBlock::new(move |_: NonNull<NSNotification>| {
            if let Some(ns) = weak.load() {
                place(&ns);
            }
        });
        // SAFETY: AppKit's own notification name, filtered to this view;
        // frames change on the main thread, where the block then runs (no
        // queue). The block holds the window weakly.
        let token = unsafe {
            center.addObserverForName_object_queue_usingBlock(Some(NSViewFrameDidChangeNotification), Some(view), None, &block)
        };
        // Observed for the window's life: a dead window's views post nothing.
        std::mem::forget(token);
    }
}

/// Centre the buttons on the window's stored row, the close button's frame
/// WINDOW_PAD − 1 in (its 12pt circle at WINDOW_PAD; see lib.rs macos_glass).
/// As tao's inset_traffic_lights: the buttons keep their origin.y above the
/// container's bottom (the view isn't flipped), so the container's height
/// sets how far down they sit — centre = height − origin.y − button/2. Only
/// what differs is set, so the frame change this posts settles at once.
/// Never in fullscreen: the frame changes AppKit posts there are its own.
fn place(ns: &NSWindow) {
    if fullscreen(ns) {
        return;
    }
    let Some(center) = CENTRES.lock_unpoisoned().as_ref().and_then(|m| m.get(&key(ns)).copied()) else { return };
    let Some((buttons, container)) = parts(ns) else { return };
    let close = buttons[0].frame();
    let height = center + close.origin.y + close.size.height / 2.0;
    let mut rect = container.frame();
    let top = ns.frame().size.height - height;
    if (rect.size.height - height).abs() > 0.01 || (rect.origin.y - top).abs() > 0.01 {
        rect.size.height = height;
        rect.origin.y = top;
        container.setFrame(rect);
    }
    let step = buttons[1].frame().origin.x - close.origin.x;
    for (i, button) in buttons.iter().enumerate() {
        let mut origin = button.frame().origin;
        let x = crate::WINDOW_PAD - 1.0 + i as f64 * step;
        if (origin.x - x).abs() > 0.01 {
            origin.x = x;
            button.setFrameOrigin(origin);
        }
    }
}
