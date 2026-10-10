#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// The desktop entry point. Everything lives in lib.rs, which the iOS build
// links as a static library through its own entry point.
fn main() {
    term_hut_lib::run()
}
