// The notch: what the coding agents are doing, at the top of the screen,
// with Claude Code's permission prompts answered from there. Vibe Notch's
// idea (github.com/farouqaldori/vibe-notch, Apache-2.0, by Farouq Aldori),
// built on what term.hut already knows: the Sessions cards
// (ui/src/agentSessions.js) for every host, local and SSH.
//
// Two halves live here.
//
// - The local broker (hut_core::notch::Broker) and the commands that reach
//   a host's: `notch_listen` binds it and, asked to, puts the
//   PermissionRequest hook in ~/.claude/settings.json; `notch_decide`
//   answers a waiting request; `notch_hook_remove` takes the hook out. Each
//   takes a `conn`, and an SSH workspace's run on its hut-server, where the
//   daemon's own broker holds that host's hooks (hut_proto::caps). The
//   hook itself is this binary's `hook` argument (lib.rs run), reached
//   through ~/.term-hut/bin/hut-hook.
// - The overlay (desktop): a borderless, transparent window labelled
//   `notch` onto ui/notch.html, built when Settings ▸ Agents ▸ Notch is
//   switched on and destroyed when it is switched off. The page sizes it
//   (`notch_window_frame`); this places it centred on the notch of the
//   screen that has one (else on the menu bar's screen), above the menu
//   bar, on every Space, shown without taking focus. The main window
//   feeds it (ui/src/notchSync.js): the page only draws.

use hut_core::sync::LockExt;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tauri::{Emitter, Manager};

use crate::ssh::SshConn;

#[cfg(desktop)]
pub(crate) const NOTCH_WINDOW: &str = "notch";

#[derive(Default)]
pub struct NotchState {
    /// This machine's broker, made by the first `notch_listen`.
    broker: Mutex<Option<hut_core::notch::Broker>>,
    /// Serializes building the window (every GUI window pushes the setting).
    #[cfg(desktop)]
    building: Mutex<()>,
}

fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from).ok_or_else(|| "$HOME is not set".into())
}

/// `th hook` / `hut-hook hook`: Claude Code's PermissionRequest hook. Runs
/// before anything else in the binary (lib.rs run) and exits.
#[cfg(desktop)]
pub fn hook_main() -> i32 {
    let mut input = String::new();
    let _ = std::io::Read::read_to_string(&mut std::io::stdin(), &mut input);
    let home = std::env::home_dir().unwrap_or_default();
    if let Some(out) = hut_core::notch::run_hook(&home, &input) {
        println!("{out}");
    }
    0
}

/// Bind this machine's broker (once), and with `install` point the hook at
/// this binary. `{ asks, installed }`: the requests waiting, and whether the
/// settings carry the hook.
#[tauri::command(async)]
pub fn notch_listen(app: tauri::AppHandle, install: Option<bool>, conn: Option<SshConn>) -> Result<Value, String> {
    crate::remote::local_only(conn.as_ref())?;
    let home = home()?;
    let state = app.state::<NotchState>();
    let mut broker = state.broker.lock_unpoisoned();
    let broker = broker.get_or_insert_with(|| {
        let app = app.clone();
        let sink = move |name: &str, payload: Value| {
            let _ = app.emit(name, payload);
        };
        // The app is always there to ask: the window decides whether to show.
        hut_core::notch::Broker::new(Arc::new(sink), || true)
    });
    broker.listen(&home).map_err(|e| e.to_string())?;
    if install == Some(true) {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        hut_core::notch::install_hook(&home, &exe).map_err(|e| e.to_string())?;
    }
    Ok(json!({ "asks": broker.asks(), "installed": hut_core::notch::hook_installed(&home) }))
}

/// Answer request `id`: true when it was still waiting.
#[tauri::command(async)]
pub fn notch_decide(app: tauri::AppHandle, id: String, allow: bool, conn: Option<SshConn>) -> Result<bool, String> {
    crate::remote::local_only(conn.as_ref())?;
    let state = app.state::<NotchState>();
    let broker = state.broker.lock_unpoisoned();
    Ok(broker.as_ref().is_some_and(|b| b.decide(&id, allow)))
}

/// Take the hook out of this machine's ~/.claude/settings.json.
#[tauri::command(async)]
pub fn notch_hook_remove(conn: Option<SshConn>) -> Result<(), String> {
    crate::remote::local_only(conn.as_ref())?;
    hut_core::notch::remove_hook(&home()?).map_err(|e| e.to_string())
}

// --- the overlay ------------------------------------------------------------------------

/// Build the window (hidden; the page shows it once it has something to
/// show) or destroy it.
#[cfg(desktop)]
#[tauri::command(async)]
pub fn notch_window_configure(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let state = app.state::<NotchState>();
    let _building = state.building.lock_unpoisoned();
    match app.get_webview_window(NOTCH_WINDOW) {
        None if enabled => build(&app),
        Some(w) if !enabled => w.destroy().map_err(|e| e.to_string()),
        _ => Ok(()),
    }
}

#[cfg(desktop)]
fn build(app: &tauri::AppHandle) -> Result<(), String> {
    let builder = tauri::WebviewWindowBuilder::new(app, NOTCH_WINDOW, tauri::WebviewUrl::App("notch.html".into()))
        .title("term.hut notch")
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .focused(false)
        .focusable(false)
        .inner_size(200.0, 32.0)
        .visible(false);
    // A click on Allow lands even while another app is in front.
    #[cfg(target_os = "macos")]
    let builder = builder.accept_first_mouse(true);
    let window = builder.build().map_err(|e| format!("notch: window create failed: {e}"))?;
    #[cfg(target_os = "macos")]
    {
        let w = window.clone();
        let _ = window.run_on_main_thread(move || mac::lift(&w));
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window;
    Ok(())
}

/// Where the notch is, for the page to draw around it.
#[cfg(desktop)]
#[derive(serde::Serialize, Clone, Copy, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Geometry {
    /// The screen has a notch (else the overlay hangs from the menu bar).
    pub has_notch: bool,
    pub notch_width: f64,
    /// The notch's height, or the menu bar's.
    pub notch_height: f64,
}

/// The screen the overlay goes on, in the window system's logical units
/// with y down from the top of the primary screen.
#[cfg(desktop)]
#[derive(Clone, Copy, Debug)]
struct Place {
    /// The notch's (or the screen's) horizontal centre.
    center_x: f64,
    top: f64,
    geometry: Geometry,
}

/// Size the window to `width` × `height`, hang it from the notch, and show
/// or hide it. Sync, so on the main thread: AppKit's screen reads and the
/// show without focus want it.
#[cfg(desktop)]
#[tauri::command]
pub fn notch_window_frame(app: tauri::AppHandle, width: f64, height: f64, visible: bool) -> Result<Geometry, String> {
    let window = app.get_webview_window(NOTCH_WINDOW).ok_or("the notch is off")?;
    let place = place(&app).ok_or("no screen")?;
    let (width, height) = (width.clamp(1.0, 1200.0), height.clamp(1.0, 800.0));
    let _ = window.set_size(tauri::Size::Logical(tauri::LogicalSize::new(width, height)));
    let _ = window.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(
        (place.center_x - width / 2.0).round(),
        place.top,
    )));
    #[cfg(target_os = "macos")]
    mac::show(&window, visible);
    #[cfg(not(target_os = "macos"))]
    let _ = if visible { window.show() } else { window.hide() };
    Ok(place.geometry)
}

#[cfg(all(desktop, not(target_os = "macos")))]
fn place(app: &tauri::AppHandle) -> Option<Place> {
    let m = app.primary_monitor().ok().flatten()?;
    let scale = m.scale_factor();
    let (pos, size) = (m.position(), m.size());
    Some(Place {
        center_x: (pos.x as f64 + size.width as f64 / 2.0) / scale,
        top: pos.y as f64 / scale,
        geometry: Geometry { has_notch: false, notch_width: 0.0, notch_height: 0.0 },
    })
}

#[cfg(target_os = "macos")]
fn place(_app: &tauri::AppHandle) -> Option<Place> {
    mac::place()
}

#[cfg(target_os = "macos")]
mod mac {
    use objc2_app_kit::{NSMainMenuWindowLevel, NSScreen, NSWindow, NSWindowCollectionBehavior};
    use objc2_foundation::MainThreadMarker;

    use super::{Geometry, Place};

    /// Over the menu bar, on every Space and over full-screen apps, out of
    /// ⌘` and Mission Control.
    pub(super) fn lift(window: &tauri::WebviewWindow) {
        let Some(ns) = ns_window(window) else { return };
        ns.setLevel(NSMainMenuWindowLevel + 3);
        ns.setCollectionBehavior(
            NSWindowCollectionBehavior::CanJoinAllSpaces
                | NSWindowCollectionBehavior::Stationary
                | NSWindowCollectionBehavior::FullScreenAuxiliary
                | NSWindowCollectionBehavior::IgnoresCycle,
        );
        ns.setHasShadow(false);
    }

    /// Show without making it key or activating the app (tao's show makes
    /// the window key, which would take focus from whatever you're typing in).
    pub(super) fn show(window: &tauri::WebviewWindow, visible: bool) {
        let Some(ns) = ns_window(window) else { return };
        if visible {
            ns.orderFrontRegardless();
        } else {
            ns.orderOut(None);
        }
    }

    fn ns_window(window: &tauri::WebviewWindow) -> Option<&NSWindow> {
        MainThreadMarker::new()?;
        let ptr = window.ns_window().ok()?;
        // tao's NSWindow, alive as long as `window`.
        unsafe { (ptr as *const NSWindow).as_ref() }
    }

    /// The screen with a notch, else the one with the menu bar.
    pub(super) fn place() -> Option<Place> {
        let mtm = MainThreadMarker::new()?;
        let screens = NSScreen::screens(mtm);
        let primary = screens.firstObject()?;
        let primary_height = primary.frame().size.height;
        let notched = screens.iter().find(|s| s.safeAreaInsets().top > 0.0);
        let screen = notched.clone().unwrap_or(primary);
        let frame = screen.frame();
        let top = primary_height - (frame.origin.y + frame.size.height);
        if notched.is_some() {
            let (left, right) = (screen.auxiliaryTopLeftArea(), screen.auxiliaryTopRightArea());
            let notch_width = (frame.size.width - left.size.width - right.size.width).max(0.0);
            return Some(Place {
                center_x: frame.origin.x + left.size.width + notch_width / 2.0,
                top,
                geometry: Geometry { has_notch: true, notch_width, notch_height: screen.safeAreaInsets().top },
            });
        }
        let visible = screen.visibleFrame();
        let menu_bar = frame.origin.y + frame.size.height - (visible.origin.y + visible.size.height);
        Some(Place {
            center_x: frame.origin.x + frame.size.width / 2.0,
            top,
            geometry: Geometry { has_notch: false, notch_width: 0.0, notch_height: menu_bar.max(24.0) },
        })
    }
}
