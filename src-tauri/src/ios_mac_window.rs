//! The iPad app's window on a Mac ("Designed for iPad" on Apple silicon),
//! made the Mac app's: macOS gives it a title bar above the page and draws
//! the whole app at 77%.
//!
//! - **Size.** The page is zoomed back, so a CSS px is a Mac point. UIKit's
//!   points stay the smaller ones: what is handed to the page in its own px is
//!   divided by `page_zoom`.
//! - **Title bar.** The app's NSWindow is in this process, as in a Mac
//!   Catalyst app. The page runs up under a clear title bar, and the window
//!   buttons are centred on the page's top row, where lib.rs macos_glass and
//!   window_buttons.rs put them in the Mac app. The clear bar still lies over
//!   the page, so it lets the mouse through except on its buttons and where
//!   the page says its row is empty (`ios_window_drag_area`): there macOS
//!   drags and zooms the window as ever. Below the bar, in the sidebar's empty
//!   space, a press is caught before the page has it and drags the window.
//!
//! AppKit isn't in the iOS SDK, so its classes are looked up by name at run
//! time; one that is missing leaves the window as macOS made it.

use std::sync::atomic::{AtomicBool, Ordering};

use objc2::encode::{Encode, Encoding};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, NSObject, Sel};
use objc2::{class, msg_send, sel, ClassType};

use crate::ios_window::{CGPoint, WindowControls};

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct CGSize {
    width: f64,
    height: f64,
}
unsafe impl Encode for CGSize {
    const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct CGRect {
    origin: CGPoint,
    size: CGSize,
}
unsafe impl Encode for CGRect {
    const ENCODING: Encoding = Encoding::Struct("CGRect", &[CGPoint::ENCODING, CGSize::ENCODING]);
}

/// How much smaller than its points macOS draws an iPad app.
const DRAWN_AT: f64 = 0.77;
/// The page's top row centre (index.html --sb-row, topbar.js LIGHTS_ROW).
const ROW: f64 = 26.0;
/// The close button's frame, 1pt outside its circle at --wc-pad (20px).
const BUTTON_X: f64 = 19.0;

// NSWindowStyleMask
const FULL_SIZE_CONTENT: usize = 1 << 15;
const FULL_SCREEN: usize = 1 << 14;

/// Whether this is the iPad app on a real Mac (a simulator has an iPad's
/// window, though This Mac works there).
pub fn on_mac() -> bool {
    !cfg!(target_abi = "sim") && crate::remote::this_mac::available()
}

/// The page's zoom: UIKit points per CSS px. The page takes it as its
/// viewport's scale (`__HUT_PAGE_ZOOM__`, index.html), which lays it out at
/// the window's real width; WKWebView's own `pageZoom` lays it out at UIKit's
/// wider one, its right side past the window's edge.
pub fn page_zoom() -> f64 {
    if on_mac() {
        1.0 / DRAWN_AT
    } else {
        1.0
    }
}

/// Keep WebKit from taking the app to the background. A Mac app on another
/// Space is only out of sight, but UIKit calls that the background, and WebKit
/// then drops the page's picture and shows nothing until it has drawn a new
/// one. Added to the content view's subclass (ios_keyboard.rs): WebKit tells
/// that view, which here ignores it.
pub fn never_background(builder: &mut ClassBuilder) {
    extern "C" fn no(_this: &AnyObject, _cmd: Sel) -> Bool {
        Bool::NO
    }
    extern "C" fn ignore(_this: &AnyObject, _cmd: Sel) {}
    // SAFETY: the signatures WKApplicationStateTrackingView declares.
    unsafe {
        builder.add_method(sel!(isBackground), no as extern "C" fn(_, _) -> _);
        for name in [
            sel!(_applicationDidEnterBackground),
            sel!(_applicationDidFinishSnapshottingAfterEnteringBackground),
            sel!(_applicationWillEnterForeground),
        ] {
            builder.add_method(name, ignore as extern "C" fn(_, _));
        }
    }
}

/// Turn off the blur UIKit lays over a scroll view's edges, under the status
/// bar an iPad would have: after a trip to another Space it covers the page's
/// whole top row.
pub fn clear_edges(window: &tauri::WebviewWindow) {
    if !on_mac() {
        return;
    }
    let _ = window.with_webview(|wv| {
        let view = wv.inner() as *mut AnyObject;
        // SAFETY: `inner()` is the live WKWebView, on the main thread; the
        // effects are iOS 26's, asked for first.
        unsafe {
            let Some(view) = view.as_ref() else { return };
            let scroll: *mut AnyObject = msg_send![view, scrollView];
            let Some(scroll) = scroll.as_ref() else { return };
            let has: bool = msg_send![scroll, respondsToSelector: sel!(topEdgeEffect)];
            if !has {
                return;
            }
            let effects: [*mut AnyObject; 4] = [
                msg_send![scroll, topEdgeEffect],
                msg_send![scroll, bottomEdgeEffect],
                msg_send![scroll, leftEdgeEffect],
                msg_send![scroll, rightEdgeEffect],
            ];
            for effect in effects.iter().filter_map(|e| e.as_ref()) {
                let _: () = msg_send![effect, setHidden: true];
            }
        }
    });
}

/// Give the window the Mac app's chrome, and say where its buttons are (CSS
/// px); None in full screen, where macOS shows them with the menu bar. Done
/// each time the page asks: at launch there may be no window yet. Main thread
/// only.
pub unsafe fn controls() -> Option<WindowControls> {
    let ns = ns_window()?;
    dress(ns);
    let mask: usize = msg_send![ns, styleMask];
    if mask & FULL_SCREEN != 0 {
        return None;
    }
    let (buttons, _) = parts(ns)?;
    let last: CGRect = msg_send![buttons[2], frame];
    Some(WindowControls { cy: ROW, right: last.origin.x + last.size.width - 1.0 })
}

/// The Mac app's chrome, put back wherever macOS has dropped it. Not in full
/// screen, where the title bar is macOS's own.
unsafe fn dress(ns: &AnyObject) {
    let mask: usize = msg_send![ns, styleMask];
    if mask & FULL_SCREEN != 0 {
        return;
    }
    let clear: bool = msg_send![ns, titlebarAppearsTransparent];
    if mask & FULL_SIZE_CONTENT == 0 || !clear {
        // NSWindowTitleHidden
        let _: () = msg_send![ns, setTitleVisibility: 1isize];
        let _: () = msg_send![ns, setTitlebarAppearsTransparent: true];
        // The content keeps its size and the window loses the bar's height,
        // which macOS would save: a shorter window each launch.
        let frame: CGRect = msg_send![ns, frame];
        let _: () = msg_send![ns, setStyleMask: mask | FULL_SIZE_CONTENT];
        let _: () = msg_send![ns, setFrame: frame, display: Bool::YES];
    }
    let Some((buttons, container)) = parts(ns) else { return };
    observe(ns, buttons[0], container);
    let_through(container);
    drag_from_page();
    place(ns);
}

/// The app's one window: the one with a close button.
unsafe fn ns_window() -> Option<&'static AnyObject> {
    let app: *mut AnyObject = msg_send![AnyClass::get(c"NSApplication")?, sharedApplication];
    let windows: *mut AnyObject = msg_send![app.as_ref()?, windows];
    let windows = windows.as_ref()?;
    let count: usize = msg_send![windows, count];
    (0..count).find_map(|i| {
        let w: *mut AnyObject = msg_send![windows, objectAtIndex: i];
        let w = w.as_ref()?;
        parts(w).map(|_| w)
    })
}

/// The close, minimize and zoom buttons, and the title bar container that
/// holds them.
unsafe fn parts(ns: &AnyObject) -> Option<([&AnyObject; 3], &AnyObject)> {
    let button = |kind: usize| -> Option<&AnyObject> {
        let b: *mut AnyObject = msg_send![ns, standardWindowButton: kind];
        b.as_ref()
    };
    let buttons = [button(0)?, button(1)?, button(2)?];
    let bar: *mut AnyObject = msg_send![buttons[0], superview];
    let container: *mut AnyObject = msg_send![bar.as_ref()?, superview];
    Some((buttons, container.as_ref()?))
}

/// window_buttons.rs `place`: the buttons keep their height above the
/// container's bottom, so its height sets the row they are on. Only what
/// differs is set, so the frame changes this posts settle at once.
unsafe fn place(ns: &AnyObject) {
    let mask: usize = msg_send![ns, styleMask];
    if mask & FULL_SCREEN != 0 {
        return;
    }
    let Some((buttons, container)) = parts(ns) else { return };
    let close: CGRect = msg_send![buttons[0], frame];
    let second: CGRect = msg_send![buttons[1], frame];
    let window: CGRect = msg_send![ns, frame];
    let height = ROW + close.origin.y + close.size.height / 2.0;
    let top = window.size.height - height;
    let mut rect: CGRect = msg_send![container, frame];
    if (rect.size.height - height).abs() > 0.01 || (rect.origin.y - top).abs() > 0.01 {
        rect.size.height = height;
        rect.origin.y = top;
        let _: () = msg_send![container, setFrame: rect];
    }
    let step = second.origin.x - close.origin.x;
    for (i, button) in buttons.iter().enumerate() {
        let frame: CGRect = msg_send![*button, frame];
        let x = BUTTON_X + i as f64 * step;
        if (frame.origin.x - x).abs() > 0.01 {
            let _: () = msg_send![*button, setFrameOrigin: CGPoint { x, y: frame.origin.y }];
        }
    }
}

const KEEPER: &std::ffi::CStr = c"TermHutWindowButtonsKeeper";

/// When macOS may have changed the window's chrome: back from another Space,
/// full screen over.
const WINDOW_CHANGES: [&std::ffi::CStr; 3] = [
    c"NSWindowDidBecomeKeyNotification",
    c"NSWindowDidChangeOcclusionStateNotification",
    c"NSWindowDidExitFullScreenNotification",
];

/// Put the chrome back each time the window changes it, and the buttons each
/// time AppKit moves them or their container. Once per window: the close
/// button's frame-change flag says it is done.
unsafe fn observe(ns: &AnyObject, close: &AnyObject, container: &AnyObject) {
    let done: bool = msg_send![close, postsFrameChangedNotifications];
    if done {
        return;
    }
    let Some(cls) = keeper_class() else { return };
    // Kept for the app's life, as its window is.
    let keeper: Retained<AnyObject> = msg_send![cls, new];
    let keeper = Retained::into_raw(keeper);
    let center: Retained<AnyObject> = msg_send![class!(NSNotificationCenter), defaultCenter];
    let watch = |what: &AnyObject, name: &std::ffi::CStr, then: Sel| {
        let name: Retained<AnyObject> = msg_send![class!(NSString), stringWithUTF8String: name.as_ptr()];
        let _: () = msg_send![&*center, addObserver: keeper, selector: then, name: &*name, object: what];
    };
    for view in [close, container] {
        let _: () = msg_send![view, setPostsFrameChangedNotifications: true];
        watch(view, c"NSViewFrameDidChangeNotification", sel!(hutMoved:));
    }
    for name in WINDOW_CHANGES {
        watch(ns, name, sel!(hutChanged:));
    }
}

unsafe fn keeper_class() -> Option<&'static AnyClass> {
    if let Some(done) = AnyClass::get(KEEPER) {
        return Some(done);
    }
    let mut builder = ClassBuilder::new(KEEPER, NSObject::class())?;
    builder.add_method(sel!(hutMoved:), on_moved as extern "C" fn(_, _, _));
    builder.add_method(sel!(hutChanged:), on_changed as extern "C" fn(_, _, _));
    Some(builder.register())
}

extern "C" fn on_changed(_this: &AnyObject, _cmd: Sel, _note: *mut AnyObject) {
    // SAFETY: AppKit posts a window's changes on the main thread.
    unsafe {
        if let Some(ns) = ns_window() {
            dress(ns);
        }
    }
}

extern "C" fn on_moved(_this: &AnyObject, _cmd: Sel, _note: *mut AnyObject) {
    // SAFETY: AppKit posts a view's frame changes on the main thread.
    unsafe {
        if let Some(ns) = ns_window() {
            place(ns);
        }
    }
}

/// Whether the pointer is over an empty part of the page's top row or its
/// sidebar.
static DRAG_AREA: AtomicBool = AtomicBool::new(false);

/// The page's word on what is under the pointer (ui/src/ipadShell.js).
#[tauri::command]
pub fn ios_window_drag_area(on: bool) {
    DRAG_AREA.store(on, Ordering::Relaxed);
}

/// Drag the window from the page's empty space below the title bar, which
/// macOS only does for the bar. Once, for the app's life.
unsafe fn drag_from_page() {
    static DONE: AtomicBool = AtomicBool::new(false);
    let Some(event) = AnyClass::get(c"NSEvent") else { return };
    if DONE.swap(true, Ordering::Relaxed) {
        return;
    }
    let on_press = block2::RcBlock::new(|event: *mut AnyObject| -> *mut AnyObject {
        // SAFETY: AppKit runs the monitor on the main thread, with a live
        // event; null means the event goes no further.
        unsafe {
            if starts_drag(event) {
                std::ptr::null_mut()
            } else {
                event
            }
        }
    });
    // NSEventMaskLeftMouseDown
    let monitor: *mut AnyObject =
        msg_send![event, addLocalMonitorForEventsMatchingMask: 1u64 << 1, handler: &*on_press];
    // Kept as long as the app: never removed.
    let _ = Retained::retain(monitor).map(Retained::into_raw);
}

/// Start a window drag if `event` is a press on the page's empty space.
unsafe fn starts_drag(event: *mut AnyObject) -> bool {
    if !DRAG_AREA.load(Ordering::Relaxed) {
        return false;
    }
    let (Some(event), Some(ns)) = (event.as_ref(), ns_window()) else { return false };
    let on: *mut AnyObject = msg_send![event, window];
    let mask: usize = msg_send![ns, styleMask];
    if !std::ptr::eq(on, ns) || mask & FULL_SCREEN != 0 {
        return false;
    }
    let Some((_, container)) = parts(ns) else { return false };
    let bar: CGRect = msg_send![container, frame];
    let at: CGPoint = msg_send![event, locationInWindow];
    if at.y >= bar.origin.y {
        return false; // the title bar's own
    }
    let _: () = msg_send![ns, performWindowDragWithEvent: event];
    true
}

const CLEAR: &std::ffi::CStr = c"TermHutClearTitlebar";

/// Swap the title bar container's class for one that lets the mouse through
/// to the page (as ios_keyboard.rs does WebKit's content view).
unsafe fn let_through(container: &AnyObject) {
    if AnyClass::get(CLEAR).is_some() {
        return;
    }
    let Some(mut builder) = ClassBuilder::new(CLEAR, container.class()) else { return };
    builder.add_method(sel!(hitTest:), hit_test as extern "C" fn(_, _, _) -> _);
    AnyObject::set_class(container, builder.register());
}

extern "C" fn hit_test(this: &AnyObject, _cmd: Sel, at: CGPoint) -> *mut AnyObject {
    // SAFETY: AppKit hit-tests on the main thread; the parent is the class
    // this one was made from.
    unsafe {
        let Some(parent) = AnyClass::get(CLEAR).and_then(|c| c.superclass()) else { return std::ptr::null_mut() };
        let hit: *mut AnyObject = msg_send![super(this, parent), hitTest: at];
        let Some(view) = hit.as_ref() else { return hit };
        // The window buttons are NSControls; the rest is bare bar.
        let button = AnyClass::get(c"NSControl").is_some_and(|c| msg_send![view, isKindOfClass: c]);
        if button || DRAG_AREA.load(Ordering::Relaxed) {
            hit
        } else {
            std::ptr::null_mut()
        }
    }
}
