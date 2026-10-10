//! The webview's form accessory bar off (docs/mobile.md, "Webview chores").
//!
//! WKWebView puts its own strip (previous / next field, Done) on top of the
//! keyboard for any focused field, xterm's hidden textarea included. On the
//! phone the key row is what sits on the keyboard's top edge, so that strip is
//! a second bar between the two. WebKit has no setting for it: the strip is
//! the `inputAccessoryView` of the WKContentView inside the web view, so that
//! one object's class is swapped for a subclass answering nil there (the
//! long-standing way apps hide it). Same instance size, nothing else changes.

use objc2::runtime::{AnyClass, AnyObject, ClassBuilder, Sel};
use objc2::{msg_send, sel};

/// Hide the accessory bar of `window`'s web view. A no-op when the view
/// hierarchy isn't the expected one (a WebKit that moved things around keeps
/// its bar rather than crashing).
pub fn hide_form_accessory(window: &tauri::WebviewWindow) {
    let _ = window.with_webview(|wv| {
        let web_view = wv.inner() as *mut AnyObject;
        if web_view.is_null() {
            return;
        }
        // SAFETY: `inner()` is the live WKWebView, and with_webview runs this
        // on the main thread, where UIKit may be touched.
        unsafe { hide_in(&*web_view) };
    });
}

unsafe fn hide_in(web_view: &AnyObject) {
    let scroll: *mut AnyObject = msg_send![web_view, scrollView];
    let Some(scroll) = scroll.as_ref() else { return };
    let subviews: *mut AnyObject = msg_send![scroll, subviews];
    let Some(subviews) = subviews.as_ref() else { return };
    let count: usize = msg_send![subviews, count];
    for i in 0..count {
        let view: *mut AnyObject = msg_send![subviews, objectAtIndex: i];
        let Some(view) = view.as_ref() else { continue };
        let class = view.class();
        if !class.name().to_bytes().starts_with(b"WKContentView") {
            continue;
        }
        if let Some(bare) = bare_class(class) {
            AnyObject::set_class(view, bare);
        }
    }
}

const BARE: &std::ffi::CStr = c"TermHutBareContentView";

/// `class` with `inputAccessoryView` answering nil, made once.
unsafe fn bare_class(class: &AnyClass) -> Option<&'static AnyClass> {
    if let Some(done) = AnyClass::get(BARE) {
        return Some(done);
    }
    let mut builder = ClassBuilder::new(BARE, class)?;
    extern "C" fn no_accessory(_this: &AnyObject, _cmd: Sel) -> *mut AnyObject {
        std::ptr::null_mut()
    }
    builder.add_method(sel!(inputAccessoryView), no_accessory as extern "C" fn(_, _) -> _);
    Some(builder.register())
}
