//! The iPad's window, for the page (ui/src/ipadShell.js, ui/src/termScroll.js).
//!
//! - **Window controls.** Windowed, iPadOS 26 draws close / minimise / tile in
//!   the window's top-left corner, over the web view. The page lays its top
//!   row out around them (docs/mockups/ipad-parity #10), so it asks where they
//!   are: UIKit's corner-adapted safe areas (UIViewLayoutRegion) are the plain
//!   safe area pushed right of the controls (horizontal) or below them
//!   (vertical), so the differences are the controls' box.
//! - **Trackpad and mouse scrolling.** iOS hands an indirect scroll (two
//!   fingers on a trackpad, a mouse wheel) to the web view's own scroll view,
//!   and WebKit sends the page no wheel events for it; our page never scrolls,
//!   so a terminal didn't either. A pan recogniser taking indirect scrolls
//!   only (no touches), recognising alongside WebKit's own, forwards each
//!   step to `window.__hutTrackpad`, which scrolls the terminal under the
//!   pointer. Everything else — the sidebar's lists, an editor — keeps
//!   scrolling natively.
//! - **No edge blur.** iOS 26 blurs a scroll view's content under the status
//!   bar. The page lays its own top row out there, so that is turned off.

use std::sync::OnceLock;

use objc2::encode::{Encode, Encoding};
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, NSObject, Sel};
use objc2::{class, msg_send, sel, ClassType};

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct CGPoint {
    x: f64,
    y: f64,
}
unsafe impl Encode for CGPoint {
    const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct UIEdgeInsets {
    top: f64,
    left: f64,
    bottom: f64,
    right: f64,
}
unsafe impl Encode for UIEdgeInsets {
    const ENCODING: Encoding =
        Encoding::Struct("UIEdgeInsets", &[f64::ENCODING, f64::ENCODING, f64::ENCODING, f64::ENCODING]);
}

/// Whether UIKit runs the app as an iPad's. Main thread only.
pub fn is_ipad() -> bool {
    // UIUserInterfaceIdiomPad
    const PAD: isize = 1;
    // SAFETY: plain UIKit getters, on the main thread (create_main_window).
    unsafe {
        let device: *mut AnyObject = msg_send![class!(UIDevice), currentDevice];
        let idiom: isize = msg_send![device, userInterfaceIdiom];
        idiom == PAD
    }
}

/// Turn off the blur UIKit lays over the web view's scroll view at its edges,
/// which would cover the page's top row. The iPad's only: the phone keeps its
/// own look.
pub fn clear_edges(window: &tauri::WebviewWindow) {
    let _ = window.with_webview(|wv| {
        if !is_ipad() {
            return;
        }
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

/// Where the window controls are, in the web view's points (CSS px).
#[derive(serde::Serialize, Clone, Copy)]
pub struct WindowControls {
    /// The controls' vertical centre.
    cy: f64,
    /// Their right edge: content left of it sits under them.
    right: f64,
}

/// The least room the controls take, points: three buttons. Full screen has
/// none, but UIKit still steps around the screen's rounded corner (7.5pt on an
/// 11-inch iPad), which must not pass for them: the page would lay its top row
/// out as a window's, under the status bar.
const CONTROLS_MIN: f64 = 24.0;

/// The window controls' place, or None when the window shows none (full
/// screen, an iPhone, an iPadOS before 26).
#[tauri::command]
pub async fn ios_window_controls(window: tauri::WebviewWindow) -> Option<WindowControls> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let _ = window.with_webview(move |wv| {
        let view = wv.inner() as *mut AnyObject;
        // SAFETY: `inner()` is the live WKWebView, and with_webview runs this
        // on the main thread, where UIKit may be touched.
        let _ = tx.send(unsafe { view.as_ref().and_then(|v| controls_of(v)) });
    });
    rx.await.ok().flatten()
}

unsafe fn insets(view: &AnyObject, region_cls: &AnyClass, axis: usize) -> Option<UIEdgeInsets> {
    let region: Option<Retained<AnyObject>> = msg_send![region_cls, safeAreaLayoutRegionWithCornerAdaptation: axis];
    let region = region?;
    Some(msg_send![view, edgeInsetsForLayoutRegion: &*region])
}

unsafe fn controls_of(view: &AnyObject) -> Option<WindowControls> {
    let region_cls = AnyClass::get(c"UIViewLayoutRegion")?;
    let responds: bool = msg_send![view, respondsToSelector: sel!(edgeInsetsForLayoutRegion:)];
    if !responds {
        return None;
    }
    // UIViewLayoutRegionAdaptivityAxis: None, Horizontal, Vertical.
    let plain = insets(view, region_cls, 0)?;
    let beside = insets(view, region_cls, 1)?;
    let below = insets(view, region_cls, 2)?;
    if beside.left - plain.left < CONTROLS_MIN {
        return None; // nothing in the corner to step around, or only its curve
    }
    // The controls span plain.top..below.top. Should a system count them in
    // the plain safe area already (no vertical difference), they fill its
    // top inset instead.
    let (top, bottom) = if below.top - plain.top >= 1.0 { (plain.top, below.top) } else { (0.0, plain.top) };
    if bottom - top < 1.0 {
        return None;
    }
    Some(WindowControls { cy: (top + bottom) / 2.0, right: beside.left })
}

// --- trackpad and mouse scrolling -----------------------------------------------

static WINDOW: OnceLock<tauri::WebviewWindow> = OnceLock::new();

const TARGET: &std::ffi::CStr = c"TermHutScrollTarget";

/// Watch `window`'s web view for indirect scrolls (see the module doc).
pub fn forward_trackpad_scroll(window: &tauri::WebviewWindow) {
    let _ = WINDOW.set(window.clone());
    let _ = window.with_webview(|wv| {
        let web_view = wv.inner() as *mut AnyObject;
        // SAFETY: as in ios_window_controls; main thread, live WKWebView.
        if let Some(web_view) = unsafe { web_view.as_ref() } {
            unsafe { install(web_view) };
        }
    });
}

unsafe fn install(web_view: &AnyObject) {
    let Some(cls) = target_class() else { return };
    // The recogniser keeps neither its target nor its delegate alive: this one
    // object is both, for the app's life.
    let target: Retained<AnyObject> = msg_send![cls, new];
    let target = Retained::into_raw(target);
    let rec: Allocated<AnyObject> = msg_send![class!(UIPanGestureRecognizer), alloc];
    let rec: Retained<AnyObject> = msg_send![rec, initWithTarget: target, action: sel!(hutScroll:)];
    // No touches (a finger stays the page's, termScroll.js), every scroll
    // type: UIScrollTypeMaskAll, a trackpad's continuous and a wheel's
    // discrete.
    let none: Retained<AnyObject> = msg_send![class!(NSArray), array];
    let _: () = msg_send![&*rec, setAllowedTouchTypes: &*none];
    let _: () = msg_send![&*rec, setAllowedScrollTypesMask: 3isize];
    let _: () = msg_send![&*rec, setCancelsTouchesInView: false];
    let _: () = msg_send![&*rec, setDelaysTouchesBegan: false];
    let _: () = msg_send![&*rec, setDelaysTouchesEnded: false];
    let _: () = msg_send![&*rec, setDelegate: target];
    let _: () = msg_send![web_view, addGestureRecognizer: &*rec];
}

unsafe fn target_class() -> Option<&'static AnyClass> {
    if let Some(done) = AnyClass::get(TARGET) {
        return Some(done);
    }
    let mut builder = ClassBuilder::new(TARGET, NSObject::class())?;
    builder.add_method(sel!(hutScroll:), on_scroll as extern "C" fn(_, _, _));
    builder.add_method(
        sel!(gestureRecognizer:shouldRecognizeSimultaneouslyWithGestureRecognizer:),
        alongside as extern "C" fn(_, _, _, _) -> _,
    );
    Some(builder.register())
}

/// WebKit's own recognisers keep working: the sidebar and the editor still
/// scroll natively, and the page decides what a scroll over a terminal does.
extern "C" fn alongside(_this: &AnyObject, _cmd: Sel, _a: *mut AnyObject, _b: *mut AnyObject) -> Bool {
    Bool::YES
}

extern "C" fn on_scroll(_this: &AnyObject, _cmd: Sel, rec: *mut AnyObject) {
    // SAFETY: UIKit calls the action on the main thread with the recogniser.
    let Some(rec) = (unsafe { rec.as_ref() }) else { return };
    let Some(window) = WINDOW.get() else { return };
    unsafe {
        let view: *mut AnyObject = msg_send![rec, view];
        let Some(view) = view.as_ref() else { return };
        // UIGestureRecognizerState: Began 1, Changed 2, Ended 3, Cancelled 4.
        let state: isize = msg_send![rec, state];
        let phase = match state {
            1 => "began",
            2 => "changed",
            3 => "ended",
            4 | 5 => "cancelled",
            _ => return,
        };
        let at: CGPoint = msg_send![rec, locationInView: view];
        let step: CGPoint = msg_send![rec, translationInView: view];
        let _: () = msg_send![rec, setTranslation: CGPoint::default(), inView: view];
        let speed: CGPoint = if state == 3 { msg_send![rec, velocityInView: view] } else { CGPoint::default() };
        let js = format!(
            "window.__hutTrackpad&&window.__hutTrackpad({phase:?},{:.1},{:.1},{:.2},{:.1})",
            at.x, at.y, step.y, speed.y
        );
        let _ = window.eval(js);
    }
}
