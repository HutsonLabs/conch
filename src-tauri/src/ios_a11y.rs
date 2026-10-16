//! iOS's Reduce transparency, for the page's "System" setting (ui/src/settings.js
//! applyGlass) — the iOS counterpart of src/reduce_transparency.rs.
//!
//! The phone's controls float on glass over the app's own scrolling content
//! (docs/mockups/ios), so "System" follows Settings › Accessibility › Display
//! & Text Size › Reduce Transparency. A WKWebView may not know the
//! `prefers-reduced-transparency` media feature, so the answer comes straight
//! from UIKit. The page asks at boot and again on `app://resumed`: the switch
//! lives in the Settings app, so coming back to the foreground is when it can
//! have changed.

#[link(name = "UIKit", kind = "framework")]
extern "C" {
    fn UIAccessibilityIsReduceTransparencyEnabled() -> bool;
}

/// Whether Reduce Transparency is on.
#[tauri::command]
pub fn os_reduce_transparency() -> bool {
    // SAFETY: a plain UIKit C function with no arguments; it reads an
    // accessibility preference and is safe from any thread.
    unsafe { UIAccessibilityIsReduceTransparencyEnabled() }
}
