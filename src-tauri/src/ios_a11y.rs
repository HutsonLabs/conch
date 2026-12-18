//! iOS's accessibility switches, asked straight from UIKit — the iOS
//! counterpart of src/reduce_transparency.rs.
//!
//! Reduce Transparency is for the page's "System" setting (ui/src/settings.js
//! applyGlass): the phone's controls float on glass over the app's own
//! scrolling content (docs/mockups/ios), so "System" follows Settings ›
//! Accessibility › Display & Text Size › Reduce Transparency. A WKWebView may
//! not know the `prefers-reduced-transparency` media feature, so the answer
//! comes straight from UIKit.
//!
//! VoiceOver and Increase Contrast are for the iPhone redesign's accessibility
//! screen (design/plans/iphone-redesign.md, slice NAT1): VoiceOver turns on
//! the terminal's screen-reader mode, Increase Contrast picks the colour
//! roles' high-contrast variant.
//!
//! All three are asked, not observed. The page asks at boot and again on
//! `app://resumed`: the switches live in the Settings app (or the
//! Accessibility Shortcut), so coming back to the foreground is when they can
//! have changed.

#[link(name = "UIKit", kind = "framework")]
extern "C" {
    fn UIAccessibilityIsReduceTransparencyEnabled() -> bool;
    fn UIAccessibilityIsVoiceOverRunning() -> bool;
    fn UIAccessibilityDarkerSystemColorsEnabled() -> bool;
}

/// Whether Reduce Transparency is on.
#[tauri::command]
pub fn os_reduce_transparency() -> bool {
    // SAFETY: a plain UIKit C function with no arguments; it reads an
    // accessibility preference and is safe from any thread.
    unsafe { UIAccessibilityIsReduceTransparencyEnabled() }
}

/// Whether VoiceOver is running — the same command, and the same answer
/// shape, as the Mac's (reduce_transparency.rs os_voiceover), so
/// ui/src/termA11y.js asks one question on both.
#[tauri::command]
pub fn os_voiceover() -> bool {
    // SAFETY: a plain UIKit C function with no arguments; it reads an
    // accessibility state and is safe from any thread.
    unsafe { UIAccessibilityIsVoiceOverRunning() }
}

/// Whether Settings › Accessibility › Display & Text Size › Increase Contrast
/// is on (UIKit's name for it is "darker system colors").
#[tauri::command]
pub fn os_increase_contrast() -> bool {
    // SAFETY: a plain UIKit C function with no arguments; it reads an
    // accessibility preference and is safe from any thread.
    unsafe { UIAccessibilityDarkerSystemColorsEnabled() }
}
