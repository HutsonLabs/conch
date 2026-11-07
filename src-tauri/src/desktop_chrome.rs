//! The Linux window frame, made to behave like the desktop's own.
//!
//! Off macOS the window is built undecorated and ui/ draws the titlebar and
//! its controls (main_window_config, html.csd). Left at that, a GNOME window
//! was a flat rectangle — no shadow, square corners — and its controls sat
//! where we put them whatever GNOME Tweaks said. Two jobs here:
//!
//! - **The frame.** On Wayland the window is turned back into a GTK
//!   client-side-decorated one after it is built: tao already gave it an empty
//!   titlebar (so the compositor draws nothing), and `set_decorated(true)`
//!   then has GTK draw the theme's own shadow and resize margin around it.
//!   The window is transparent (an RGBA visual), its GTK background cleared,
//!   and ui/ rounds its corners (html.round); the decoration's radius is set
//!   to the same value so the shadow hugs them. X11 keeps tao's undecorated
//!   window — GTK can't take a titlebar once the window exists — and gets the
//!   rounded corners without the shadow.
//! - **The desktop's settings.** GTK already mirrors the ones a titlebar needs
//!   — `gtk-decoration-layout` is Tweaks' button placement and which buttons
//!   show, `gtk-titlebar-*-click` its click actions — from GSettings, or from
//!   the settings portal under Flatpak. `desktop_chrome` hands them to the
//!   page, and every change is pushed as `desktop://chrome`, live.
//!
//! The window's maximized / tiled / fullscreen state is pushed per window as
//! `desktop://window-state`: square corners then, like every other window.
//!
//! **A tiling compositor** (Hyprland — Omarchy's — sway, niri, river, i3)
//! places, sizes, rounds and borders every window itself, and none of them
//! has titlebar buttons. There the window keeps tao's bare surface (no GTK
//! shadow, which would sit inside the tile as a dead margin), the button
//! layout is empty, and the corners are always square: the compositor's own
//! rounding, if any, is the only one drawn.

use serde::Serialize;
use tauri::{Emitter, Manager};

/// Must match ui/'s --r-window (index.html): the corners the page rounds and
/// the ones GTK draws the shadow around.
const WINDOW_RADIUS_PX: u32 = 12;
/// The style class that scopes our GTK CSS to our own windows.
const CSS_CLASS: &str = "termhut-csd";

/// What the page needs to draw a titlebar the way this desktop would.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Chrome {
    /// `gtk-decoration-layout`: "appmenu:minimize,maximize,close" and the like.
    pub layout: String,
    pub double_click: String,
    pub middle_click: String,
    pub right_click: String,
    /// The asking window's own state (see `square`), answered with the first
    /// read: the push from `adopt` lands before the page is listening.
    /// Absent from the settings-change pushes, which go to every window.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub square: Option<bool>,
    /// A tiling compositor (`tiling`): no buttons, no frame, square corners.
    pub tiling: bool,
}

#[derive(Serialize, Clone, Debug)]
struct WindowState {
    square: bool,
}

/// Whether this session runs under a tiling compositor. Hyprland sets
/// HYPRLAND_INSTANCE_SIGNATURE even where XDG_CURRENT_DESKTOP is left unset
/// (a bare `Hyprland` from a TTY).
pub fn tiling() -> bool {
    use std::sync::OnceLock;
    static TILING: OnceLock<bool> = OnceLock::new();
    *TILING.get_or_init(|| {
        tiling_session(
            std::env::var("XDG_CURRENT_DESKTOP").ok().as_deref(),
            std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some(),
        )
    })
}

/// XDG_CURRENT_DESKTOP is a colon-separated list ("Hyprland",
/// "sway:wlroots"); any tiling compositor in it counts.
fn tiling_session(desktop: Option<&str>, hyprland: bool) -> bool {
    const TILING: [&str; 5] = ["hyprland", "sway", "niri", "river", "i3"];
    hyprland
        || desktop.is_some_and(|d| {
            d.split(':')
                .any(|n| TILING.contains(&n.trim().to_ascii_lowercase().as_str()))
        })
}

fn read(settings: &gtk::Settings) -> Chrome {
    use gtk::prelude::ObjectExt;
    let get = |key: &str, fallback: &str| {
        settings
            .property::<Option<String>>(key)
            .unwrap_or_else(|| fallback.into())
    };
    let tiling = tiling();
    Chrome {
        // The compositor manages the window; there is nothing to click.
        layout: if tiling {
            String::new()
        } else {
            get("gtk-decoration-layout", "menu:minimize,maximize,close")
        },
        double_click: get("gtk-titlebar-double-click", "toggle-maximize"),
        middle_click: get("gtk-titlebar-middle-click", "none"),
        right_click: get("gtk-titlebar-right-click", "menu"),
        square: None,
        tiling,
    }
}

/// Corners square: maximized, fullscreen or tiled to an edge, as GNOME
/// squares its own windows' then.
fn square(state: gtk::gdk::WindowState) -> bool {
    use gtk::gdk::WindowState as S;
    state.intersects(
        S::MAXIMIZED
            | S::FULLSCREEN
            | S::TILED
            | S::TOP_TILED
            | S::BOTTOM_TILED
            | S::LEFT_TILED
            | S::RIGHT_TILED,
    )
}

/// The desktop's titlebar settings, and the calling window's state, for
/// ui/src/desktopChrome.js. GTK objects live on the main thread, so the read
/// is a round trip there.
#[tauri::command(async)]
pub fn desktop_chrome(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Chrome, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        use gtk::prelude::WidgetExt;
        let chrome = gtk::Settings::default().map(|s| Chrome {
            square: window
                .gtk_window()
                .ok()
                .and_then(|w| w.window())
                .map(|g| tiling() || square(g.state())),
            ..read(&s)
        });
        let _ = tx.send(chrome);
    })
    .map_err(|e| e.to_string())?;
    rx.recv()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "no GTK settings".into())
}

/// Give a freshly built window the desktop's frame and start reporting its
/// state. Every window: main and each File ▸ New Window.
pub fn adopt(window: &tauri::WebviewWindow) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        if let Err(e) = adopt_on_main(&w) {
            eprintln!("desktop chrome: {e}");
        }
    });
}

fn adopt_on_main(window: &tauri::WebviewWindow) -> Result<(), String> {
    use gtk::prelude::*;
    let gtk_win = window.gtk_window().map_err(|e| e.to_string())?;
    watch_settings(window.app_handle());

    let wayland = gtk_win.display().type_().name() == "GdkWaylandDisplay";
    if wayland && !tiling() {
        install_css(&gtk_win);
        gtk_win.style_context().add_class(CSS_CLASS);
        // tao made the window app-paintable for transparency, which also stops
        // GTK drawing the decoration — the shadow is the point.
        gtk_win.set_app_paintable(false);
        gtk_win.set_decorated(true);
    }

    let target = window.label().to_string();
    let app = window.app_handle().clone();
    gtk_win.connect_window_state_event(move |_, ev| {
        let square = tiling() || square(ev.new_window_state());
        let _ = app.emit_to(
            target.as_str(),
            "desktop://window-state",
            WindowState { square },
        );
        gtk::glib::Propagation::Proceed
    });
    Ok(())
}

/// Clear the window's own background (the page paints it, rounded) and give
/// the decoration — the shadow GTK draws — the page's corner radius. Once per
/// screen; it is scoped to CSS_CLASS, so nothing else GTK draws is touched.
fn install_css(win: &gtk::ApplicationWindow) {
    use gtk::prelude::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    static DONE: AtomicBool = AtomicBool::new(false);
    if DONE.swap(true, Ordering::SeqCst) {
        return;
    }
    let Some(screen) = GtkWindowExt::screen(win) else {
        return;
    };
    let css = format!(
        "window.{CSS_CLASS} {{ background-color: transparent; }}\n\
         window.{CSS_CLASS} decoration {{ border-radius: {WINDOW_RADIUS_PX}px; }}\n\
         window.{CSS_CLASS}.maximized decoration, window.{CSS_CLASS}.tiled decoration,\n\
         window.{CSS_CLASS}.fullscreen decoration {{ border-radius: 0; }}"
    );
    let provider = gtk::CssProvider::new();
    if provider.load_from_data(css.as_bytes()).is_ok() {
        gtk::StyleContext::add_provider_for_screen(
            &screen,
            &provider,
            gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
    }
}

/// Push `desktop://chrome` to every window whenever one of the settings
/// changes — Tweaks applies them live, and so do we. Connected once.
fn watch_settings(app: &tauri::AppHandle) {
    use gtk::prelude::ObjectExt;
    use std::sync::atomic::{AtomicBool, Ordering};
    static DONE: AtomicBool = AtomicBool::new(false);
    let Some(settings) = gtk::Settings::default() else {
        return;
    };
    if DONE.swap(true, Ordering::SeqCst) {
        return;
    }
    for key in [
        "gtk-decoration-layout",
        "gtk-titlebar-double-click",
        "gtk-titlebar-middle-click",
        "gtk-titlebar-right-click",
    ] {
        let app = app.clone();
        settings.connect_notify_local(Some(key), move |s, _| {
            let _ = app.emit("desktop://chrome", read(s));
        });
    }
}

#[cfg(test)]
mod tests {
    use super::tiling_session;

    #[test]
    fn tiling_compositors_and_not() {
        assert!(tiling_session(Some("Hyprland"), false));
        assert!(tiling_session(Some("sway:wlroots"), false));
        assert!(tiling_session(None, true), "a bare Hyprland from a TTY");
        assert!(!tiling_session(Some("GNOME"), false));
        assert!(!tiling_session(Some("KDE"), false));
        assert!(!tiling_session(Some("ubuntu:GNOME"), false));
        assert!(!tiling_session(None, false));
    }
}
