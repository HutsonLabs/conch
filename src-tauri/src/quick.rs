// The quick terminal: a global hotkey (⌃` by default) that drops a shell down
// from the top of the screen under the mouse, from any app, and puts it away
// again on the next press. Ghostty's quick terminal and iTerm2's Hotkey Window
// are the models.
//
// The window is a second webview onto ui/quick.html — one xterm, not the whole
// app — labelled `quick`. It is built on the first press and only ever hidden
// after that, so the shell in it stays attached between presses. What makes it
// survive more than that is the tier every other shell already has: the page
// attaches to a dedicated tmux window per project (`hut_quick_<project>`, see
// ui/src/shellKeys.js quickSession) on the `-L hut` server, so a restart, or a
// press after switching projects and back, finds the same shell with its
// scrollback and jobs.
//
// The hotkey lives here, not in the page: tauri-plugin-global-shortcut wants
// the main thread, and a hotkey has to work when no term.hut window exists to
// hear a key. The preferences that drive it live in the UI's settings blob
// (localStorage), so every GUI window pushes them down at boot and on change
// (ui/src/quickSync.js → quick_terminal_configure); the same values arriving
// twice are a no-op.
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutEvent, ShortcutState};

pub(crate) const QUICK_WINDOW: &str = "quick";

/// How much of the screen's height the drop-down takes. Ghostty's default
/// is a quarter; a shell you run `git log` in wants a little more.
const HEIGHT_FRACTION: f64 = 0.4;
/// The slide: a handful of position steps, eased out. Short on purpose —
/// the hotkey is for a quick look, and a long animation is a wait.
const SLIDE_STEPS: u32 = 8;
const SLIDE_STEP: Duration = Duration::from_millis(12);

#[derive(Default)]
pub struct QuickState {
    /// What is registered. Held across the register call, which waits on the
    /// main thread — so nothing that runs ON the main thread (the hotkey and
    /// window handlers below) may take it, or the two wait on each other.
    config: Mutex<Config>,
    /// Read by the blur handler, on the main thread: an atomic, not config.
    hide_on_blur: AtomicBool,
    /// Serializes building the window: every GUI window pushes its settings
    /// at boot, and two builds of one label fail.
    building: Mutex<()>,
    /// Set when the window was summoned while another app was in front, so
    /// putting it away hands focus back to that app instead of raising our
    /// main window in its place.
    summoned_from_elsewhere: AtomicBool,
    /// Bumped by every slide, so a press mid-animation stops the old one.
    slide: AtomicU64,
}

#[derive(Default)]
struct Config {
    enabled: bool,
    hotkey: Option<Shortcut>,
}

/// The plugin, with the one handler every registered shortcut shares — only
/// ever one is registered, the quick terminal's.
pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, _shortcut, event: ShortcutEvent| {
            if event.state == ShortcutState::Pressed {
                toggle(app);
            }
        })
        .build()
}

/// Settings ▸ Terminal ▸ Quick terminal, pushed down by every GUI window.
/// Errors are for the settings row to show: a hotkey that will not parse, or
/// one another app has already taken. Either way nothing stays registered
/// rather than the old hotkey lingering behind a setting that says otherwise.
///
/// Async (off the main thread): registering hops to the main thread and waits
/// for it, which from the main thread itself would wait forever.
#[tauri::command(async)]
pub fn quick_terminal_configure(
    app: tauri::AppHandle,
    enabled: bool,
    hotkey: String,
    hide_on_blur: bool,
) -> Result<(), String> {
    let state = app.state::<QuickState>();
    state.hide_on_blur.store(hide_on_blur, Ordering::SeqCst);
    let mut config = state.config.lock().unwrap();
    let parsed = enabled.then(|| hotkey.parse::<Shortcut>());
    let want = parsed.as_ref().and_then(|p| p.as_ref().ok()).copied();
    let unparsable = matches!(parsed, Some(Err(_)));
    if config.enabled == enabled && config.hotkey == want && !unparsable {
        return Ok(());
    }
    let shortcuts = app.global_shortcut();
    if let Some(old) = config.hotkey.take() {
        let _ = shortcuts.unregister(old);
    }
    config.enabled = enabled;
    if unparsable {
        return Err(format!("not a shortcut: {hotkey}"));
    }
    if let Some(key) = want {
        shortcuts
            .register(key)
            .map_err(|e| format!("couldn't claim the shortcut — another app may have it ({e})"))?;
        config.hotkey = Some(key);
    }
    drop(config);
    let _building = state.building.lock().unwrap();
    match app.get_webview_window(QUICK_WINDOW) {
        // Built now rather than on the first press, so the press doesn't wait
        // on a page load (or flash an unpainted window). Its shell waits for
        // the press all the same (quick.js).
        None if enabled => {
            build(&app);
        }
        // Off: the window goes, and with it the tmux client in it. The tmux
        // window stays, for when it's switched back on.
        Some(w) if !enabled => {
            let _ = w.destroy();
        }
        _ => {}
    }
    Ok(())
}

/// Put the window away: the page's shell exited, so there is nothing to look
/// at until the next press starts another.
#[tauri::command]
pub fn quick_terminal_hide(app: tauri::AppHandle) {
    if let Some(w) = app.get_webview_window(QUICK_WINDOW) {
        hide(&app, &w);
    }
}

/// Is the quick terminal the window in front? (main.rs emit_to_focused, which
/// only the macOS menu bar has.)
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn is_focused(app: &tauri::AppHandle) -> bool {
    app.get_webview_window(QUICK_WINDOW).is_some_and(|w| w.is_focused().unwrap_or(false))
}

/// What a press does, given the window's state.
#[derive(Debug, PartialEq, Eq)]
enum Press {
    Show,
    /// Up, but behind something else: a press brings it forward rather than
    /// putting away a window the user is about to look at.
    Focus,
    Hide,
}

fn press_action(visible: bool, focused: bool) -> Press {
    match (visible, focused) {
        (false, _) => Press::Show,
        (true, false) => Press::Focus,
        (true, true) => Press::Hide,
    }
}

fn toggle(app: &tauri::AppHandle) {
    let window = match app.get_webview_window(QUICK_WINDOW) {
        Some(w) => w,
        None => match build(app) {
            Some(w) => w,
            None => return,
        },
    };
    let visible = window.is_visible().unwrap_or(false);
    let focused = window.is_focused().unwrap_or(false);
    match press_action(visible, focused) {
        Press::Show => show(app, &window),
        Press::Focus => {
            let _ = window.set_focus();
        }
        Press::Hide => hide(app, &window),
    }
}

/// Built hidden; `show` places it. Borderless, above other windows and on
/// every Space, so it comes down over whatever you are looking at instead of
/// switching Spaces to wherever the main window is.
fn build(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    let built = WebviewWindowBuilder::new(app, QUICK_WINDOW, WebviewUrl::App("quick.html".into()))
        .title("term.hut")
        .decorations(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(true)
        .visible(false)
        // Mocha's mantle, the page's background, for the moment before the
        // page paints (a press that had to build the window first).
        .background_color(tauri::window::Color(0x18, 0x18, 0x25, 0xff))
        .build();
    let window = match built {
        Ok(w) => w,
        Err(e) => {
            eprintln!("quick terminal: window create failed: {e}");
            return None;
        }
    };
    let handle = app.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::Focused(false) = event {
            let state = handle.state::<QuickState>();
            if !state.hide_on_blur.load(Ordering::SeqCst) {
                return;
            }
            if let Some(w) = handle.get_webview_window(QUICK_WINDOW) {
                if w.is_visible().unwrap_or(false) {
                    // Focus went to another app or window by the user's own
                    // hand: put this away, but leave focus where they sent it.
                    state.summoned_from_elsewhere.store(false, Ordering::SeqCst);
                    hide(&handle, &w);
                }
            }
        }
    });
    Some(window)
}

/// The drop-down's frame on a screen whose usable area (below the menu bar,
/// clear of the Dock) is `work`: full width, HEIGHT_FRACTION tall, along the
/// top edge. Physical pixels throughout, as the monitor reports them.
fn drop_frame(work: (i32, i32, u32, u32)) -> (i32, i32, u32, u32) {
    let (x, y, w, h) = work;
    let height = ((h as f64) * HEIGHT_FRACTION).round().max(1.0) as u32;
    (x, y, w, height)
}

/// Ease-out: fast at first, settling into place.
fn ease_out(t: f64) -> f64 {
    let t = t.clamp(0.0, 1.0);
    1.0 - (1.0 - t).powi(3)
}

/// The screen under the mouse (the quick terminal comes to you, not to the
/// main window's screen), falling back to the primary one.
fn target_monitor(app: &tauri::AppHandle) -> Option<tauri::Monitor> {
    let at = app.cursor_position().ok();
    at.and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
}

fn show(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    let state = app.state::<QuickState>();
    // Was term.hut in front? If none of its windows has focus, the press came
    // from another app, and that's where focus goes back to on hide.
    let ours = app.webview_windows().values().any(|w| w.is_focused().unwrap_or(false));
    state.summoned_from_elsewhere.store(!ours, Ordering::SeqCst);
    let Some(monitor) = target_monitor(app) else {
        let _ = window.show();
        let _ = window.set_focus();
        return;
    };
    let area = monitor.work_area();
    let (x, y, w, h) = drop_frame((area.position.x, area.position.y, area.size.width, area.size.height));
    let _ = window.set_size(PhysicalSize::new(w, h));
    let _ = window.set_position(PhysicalPosition::new(x, y - h as i32));
    let _ = window.show();
    let _ = window.set_focus();
    // The page re-checks which project is active and focuses its xterm.
    let _ = window.emit_to(QUICK_WINDOW, "quick://shown", ());
    slide(app, window, x, y - h as i32, y, None);
}

fn hide(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    let state = app.state::<QuickState>();
    let elsewhere = state.summoned_from_elsewhere.swap(false, Ordering::SeqCst);
    let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) else {
        let _ = window.hide();
        return;
    };
    let app = app.clone();
    let done = move |w: &tauri::WebviewWindow| {
        let _ = w.hide();
        // Hand focus back to the app the press came from. Hiding the app is
        // how macOS does that (the previous app comes forward); the main
        // window was behind that app anyway and returns with ours.
        #[cfg(target_os = "macos")]
        if elsewhere {
            let _ = app.hide();
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (&app, elsewhere);
    };
    slide(window.app_handle(), window, pos.x, pos.y, pos.y - size.height as i32, Some(Box::new(done)));
}

type After = Box<dyn FnOnce(&tauri::WebviewWindow) + Send>;

/// Move the window vertically from `from` to `to`, then run `after`. A newer
/// slide (another press mid-animation) stops this one where it is, and its
/// `after` with it — the newer press decides where the window ends up.
fn slide(app: &tauri::AppHandle, window: &tauri::WebviewWindow, x: i32, from: i32, to: i32, after: Option<After>) {
    let state = app.state::<QuickState>();
    let mine = state.slide.fetch_add(1, Ordering::SeqCst) + 1;
    let window = window.clone();
    let app = app.clone();
    std::thread::spawn(move || {
        let state = app.state::<QuickState>();
        for step in 1..=SLIDE_STEPS {
            std::thread::sleep(SLIDE_STEP);
            if state.slide.load(Ordering::SeqCst) != mine {
                return;
            }
            let t = ease_out(step as f64 / SLIDE_STEPS as f64);
            let y = from + ((to - from) as f64 * t).round() as i32;
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
        if let Some(after) = after {
            after(&window);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_press_shows_focuses_or_hides() {
        assert_eq!(press_action(false, false), Press::Show);
        assert_eq!(press_action(false, true), Press::Show);
        assert_eq!(press_action(true, false), Press::Focus, "up but behind: bring it forward");
        assert_eq!(press_action(true, true), Press::Hide);
    }

    #[test]
    fn the_frame_runs_along_the_top_of_the_usable_area() {
        // A 1512×982pt Retina screen at 2x, menu bar 74px tall.
        assert_eq!(drop_frame((0, 74, 3024, 1890)), (0, 74, 3024, 756));
        // A second screen to the left of the first.
        assert_eq!(drop_frame((-1920, 25, 1920, 1055)), (-1920, 25, 1920, 422));
        assert_eq!(drop_frame((0, 0, 800, 1)).3, 1, "never zero tall");
    }

    #[test]
    fn the_slide_eases_out_and_lands_exactly() {
        assert_eq!(ease_out(0.0), 0.0);
        assert_eq!(ease_out(1.0), 1.0);
        assert!(ease_out(0.5) > 0.5, "front-loaded");
        assert_eq!(ease_out(2.0), 1.0, "clamped");
    }

    #[test]
    fn the_default_hotkey_parses() {
        // ui/src/quickTerm.js's default, in the plugin's accelerator syntax.
        assert!("Control+Backquote".parse::<Shortcut>().is_ok());
        assert!("Control+Option+Shift+Command+KeyK".parse::<Shortcut>().is_ok());
        assert!("Control+Backquote+KeyK".parse::<Shortcut>().is_err());
    }
}
