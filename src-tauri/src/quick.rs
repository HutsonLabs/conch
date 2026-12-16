// The quick terminal: a global hotkey (⌃` by default) that drops a shell down
// from the top of the screen under the mouse, from any app, and puts it away
// again on the next press. Ghostty's quick terminal and iTerm2's Hotkey Window
// are the models.
//
// The window is a second webview onto ui/quick.html — one xterm, not the whole
// app — labelled `quick`. It is built on the first press and only ever hidden
// after that, so the shell in it stays attached between presses. What makes it
// survive more than that is the tier every other shell already has: the page
// attaches to a dedicated persistent shell per project (`hut_quick_<project>`,
// see ui/src/shellKeys.js quickSession) in a shell holder, so a restart, or a
// press after switching projects and back, finds the same shell with its
// scrollback and jobs.
//
// The hotkey lives here, not in the page: tauri-plugin-global-shortcut wants
// the main thread, and a hotkey has to work when no term.hut window exists to
// hear a key. The preferences that drive it live in the UI's settings blob
// (localStorage), so every GUI window pushes them down at boot and on change
// (ui/src/quickSync.js → quick_terminal_configure); the same values arriving
// twice are a no-op.
use hut_core::sync::LockExt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{
    Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewUrl,
    WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutEvent, ShortcutState};

pub(crate) const QUICK_WINDOW: &str = "quick";

/// How much of the screen's height the drop-down takes. Ghostty's default
/// is a quarter; a shell you run `git log` in wants a little more.
const HEIGHT_FRACTION: f64 = 0.4;
/// The slide: a handful of position steps, eased out. Short on purpose —
/// the hotkey is for a quick look, and a long animation is a wait.
const SLIDE_STEPS: u32 = 8;
const SLIDE_STEP: Duration = Duration::from_millis(12);

/// Default's mantle (ui/src/themes.js), the background before any window has
/// said which theme is on.
const DEFAULT_MANTLE: [u8; 3] = [0x1a, 0x1a, 0x1a];

fn color_of([r, g, b]: [u8; 3]) -> tauri::window::Color {
    tauri::window::Color(r, g, b, 0xff)
}

/// "#rrggbb" → its channels; anything else → None.
fn parse_hex_rgb(s: &str) -> Option<[u8; 3]> {
    let hex = s.strip_prefix('#')?;
    if hex.len() != 6 || !hex.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let ch = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    Some([ch(0)?, ch(2)?, ch(4)?])
}

#[derive(Default)]
pub struct QuickState {
    /// What is registered. Held across the register call, which waits on the
    /// main thread — so nothing that runs ON the main thread (the hotkey and
    /// window handlers below) may take it, or the two wait on each other.
    config: Mutex<Config>,
    /// Read by the blur handler, on the main thread: an atomic, not config.
    hide_on_blur: AtomicBool,
    /// Serializes building the window: every GUI window pushes its settings
    /// at boot, a press can come before any of them has, and two builds of
    /// one label fail. Held across a build, which from a command thread
    /// waits on the main thread — so the hotkey (main thread) only ever
    /// try_locks it, and leaves `show_pending` for the holder instead.
    building: Mutex<()>,
    /// A press that came while another thread was building the window: the
    /// builder shows it once it's done (see toggle).
    show_pending: AtomicBool,
    /// The theme's mantle, the page's background, as the GUI windows last
    /// pushed it (quickSync.js): what the window shows for the moment before
    /// its page paints. None until one has; Default's then. Only ever locked
    /// for a read or a write, never across a call into a window.
    background: Mutex<Option<[u8; 3]>>,
    /// Set when the window was summoned while another app was in front, so
    /// putting it away hands focus back to that app instead of raising our
    /// main window in its place. Read when the hide lands, not when it
    /// starts: a press that reverses the hide keeps it.
    summoned_from_elsewhere: AtomicBool,
    /// The hide slide is running: the window is still up and focused, but
    /// on its way out, so a press brings it back down rather than hiding it
    /// again.
    hiding: AtomicBool,
    /// Bumped by every slide, so a press mid-animation stops the old one.
    slide: AtomicU64,
    /// Where the window is, in the logical units of the screen it was shown
    /// on — what a slide moves and a hide starts from. Never held across a
    /// call into the window.
    placed: Mutex<Option<Placed>>,
}

/// The drop-down's frame on its screen. Logical units of that screen: on
/// macOS the window system's own (points), and elsewhere the screen's
/// physical pixels over its scale, which to_window multiplies back exactly.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Frame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Clone, Copy, Debug)]
struct Placed {
    frame: Frame,
    /// The screen's scale factor, which the frame is in units of.
    scale: f64,
    /// The window's top edge right now: frame.y when down, frame.y - height
    /// when up, and in between mid-slide.
    y: f64,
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
                crate::crash::guard("quick terminal hotkey", || toggle(app));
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
    background: Option<String>,
) -> Result<(), String> {
    let state = app.state::<QuickState>();
    state.hide_on_blur.store(hide_on_blur, Ordering::SeqCst);
    // The theme's mantle: the next build starts in it, and a window already
    // built takes it now, so a press after a theme switch never flashes the
    // old one before the page repaints.
    if let Some(rgb) = background.as_deref().and_then(parse_hex_rgb) {
        let changed = state.background.lock_unpoisoned().replace(rgb) != Some(rgb);
        if changed {
            if let Some(w) = app.get_webview_window(QUICK_WINDOW) {
                let _ = w.set_background_color(Some(color_of(rgb)));
            }
        }
    }
    let mut config = state.config.lock_unpoisoned();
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
    let building = state.building.lock_unpoisoned();
    match app.get_webview_window(QUICK_WINDOW) {
        // Built now rather than on the first press, so the press doesn't wait
        // on a page load (or flash an unpainted window). Its shell waits for
        // the press all the same (quick.js).
        None if enabled => {
            build(&app);
        }
        // Off: the window goes, and with it its attach. The shell stays in
        // its holder, for when it's switched back on.
        Some(w) if !enabled => {
            let _ = w.destroy();
        }
        _ => {}
    }
    drop(building);
    // A press while this was building: it's built now, so show it. After the
    // unlock, so a press that set the flag after this build finished (and
    // then failed to get the lock) is still seen here.
    if state.show_pending.swap(false, Ordering::SeqCst) {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || show_now(&handle));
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

/// Put the window away at once, focus staying where it is: ⌘, from the
/// quick terminal hands over to the window behind (main.rs emit_to_focused).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn dismiss(app: &tauri::AppHandle) {
    let state = app.state::<QuickState>();
    state.slide.fetch_add(1, Ordering::SeqCst); // stops any slide
    state.hiding.store(false, Ordering::SeqCst);
    state.summoned_from_elsewhere.store(false, Ordering::SeqCst);
    if let Some(w) = app.get_webview_window(QUICK_WINDOW) {
        let _ = w.hide();
    }
    let mut placed = state.placed.lock_unpoisoned();
    if let Some(p) = placed.as_mut() {
        p.y = p.frame.y - p.frame.height;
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

/// `hiding`: the hide slide is running. The window is still visible and
/// focused then, but a press means "no, come back", not a second hide.
fn press_action(visible: bool, focused: bool, hiding: bool) -> Press {
    match (visible, focused) {
        _ if hiding => Press::Show,
        (false, _) => Press::Show,
        (true, false) => Press::Focus,
        (true, true) => Press::Hide,
    }
}

/// The hotkey. Main thread.
fn toggle(app: &tauri::AppHandle) {
    let Some(window) = window_or_build(app) else { return };
    let state = app.state::<QuickState>();
    let visible = window.is_visible().unwrap_or(false);
    let focused = window.is_focused().unwrap_or(false);
    match press_action(visible, focused, state.hiding.load(Ordering::SeqCst)) {
        Press::Show => show(app, &window),
        Press::Focus => {
            let _ = window.set_focus();
        }
        Press::Hide => hide(app, &window),
    }
}

/// The window, building it if it isn't there — unless a build is already
/// running elsewhere (quick_terminal_configure, at boot), which this can't
/// wait for: that build is waiting on the main thread this runs on. The
/// press is left for that build to carry out (show_pending) instead.
fn window_or_build(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    if let Some(w) = app.get_webview_window(QUICK_WINDOW) {
        return Some(w);
    }
    let state = app.state::<QuickState>();
    // Flag first, then the lock: a builder that unlocks between the two
    // still sees the flag (configure checks it after unlocking).
    state.show_pending.store(true, Ordering::SeqCst);
    let Ok(_building) = state.building.try_lock() else {
        return None;
    };
    state.show_pending.store(false, Ordering::SeqCst);
    // The builder may have finished between the first look and the lock.
    app.get_webview_window(QUICK_WINDOW).or_else(|| build(app))
}

/// Show the window if it isn't up — a press that waited on a build. Unlike
/// a press, never a hide: a press of its own may have shown it already.
fn show_now(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window(QUICK_WINDOW) else { return };
    let state = app.state::<QuickState>();
    if state.hiding.load(Ordering::SeqCst) || !window.is_visible().unwrap_or(false) {
        show(app, &window);
    }
}

/// Built hidden; `show` places it. Borderless, above other windows and on
/// every Space, so it comes down over whatever you are looking at instead of
/// switching Spaces to wherever the main window is. Only under `building`.
fn build(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    // An earlier quick window that was destroyed (switched off, or the last
    // real window closed) left the label marked closed; this page's shell
    // must not be refused as that window's.
    crate::reopen_gui_label(app, QUICK_WINDOW);
    // Read before the build, which may wait on the main thread: the lock is
    // not held across it.
    let background = app.state::<QuickState>().background.lock_unpoisoned().unwrap_or(DEFAULT_MANTLE);
    let built = WebviewWindowBuilder::new(app, QUICK_WINDOW, WebviewUrl::App("quick.html".into()))
        .title("term.hut")
        .decorations(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(true)
        .visible(false)
        // The theme's mantle, the page's background, for the moment before
        // the page paints (a press that had to build the window first).
        .background_color(color_of(background))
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
        crate::crash::guard("quick terminal window event", || on_window_event(&handle, event));
    });
    Some(window)
}

/// Put the quick terminal away when focus leaves it (hide-on-blur).
fn on_window_event(handle: &tauri::AppHandle, event: &tauri::WindowEvent) {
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
                hide(handle, &w);
            }
        }
    }
}

/// The drop-down's frame on a screen whose usable area (below the menu bar,
/// clear of the Dock) is `work`, in the physical pixels the monitor reports,
/// at scale factor `scale`: full width, HEIGHT_FRACTION tall, along the top
/// edge — in that screen's logical units.
///
/// Not physical: a physical size or position is turned into the window
/// system's units with the scale of the screen the window is on NOW, which,
/// with the window last shown on a 1x display and the mouse on a 2x one, made
/// it twice the size and misplaced. Logical units are what macOS positions in
/// (tao converts a monitor's points to pixels by that monitor's own scale, so
/// dividing by it gets the points back), and to_window turns them into exact
/// physical pixels for everywhere else.
fn drop_frame(work: (i32, i32, u32, u32), scale: f64) -> Frame {
    let (x, y, w, h) = work;
    let scale = if scale > 0.0 { scale } else { 1.0 };
    let height = (h as f64 / scale * HEIGHT_FRACTION).round().max(1.0);
    Frame { x: x as f64 / scale, y: y as f64 / scale, width: w as f64 / scale, height }
}

/// The frame's units as the window takes them: logical on macOS (see
/// drop_frame), elsewhere the screen's own physical pixels — windows there
/// are placed in pixels, and a logical value would be converted with the
/// scale of whichever screen the window is on now.
fn to_window(v: f64, scale: f64) -> f64 {
    if cfg!(target_os = "macos") {
        v
    } else {
        (v * scale).round()
    }
}

fn place_at(window: &tauri::WebviewWindow, x: f64, y: f64, scale: f64) {
    let (x, y) = (to_window(x, scale), to_window(y, scale));
    let _ = window.set_position(if cfg!(target_os = "macos") {
        Position::Logical(LogicalPosition::new(x, y))
    } else {
        Position::Physical(PhysicalPosition::new(x as i32, y as i32))
    });
}

fn size_to(window: &tauri::WebviewWindow, width: f64, height: f64, scale: f64) {
    let (w, h) = (to_window(width, scale).max(1.0), to_window(height, scale).max(1.0));
    let _ = window.set_size(if cfg!(target_os = "macos") {
        Size::Logical(LogicalSize::new(w, h))
    } else {
        Size::Physical(PhysicalSize::new(w as u32, h as u32))
    });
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
    // A press during the hide slide: back down from where it is, on the
    // screen it is on, and whoever summoned it still gets focus back.
    if state.hiding.swap(false, Ordering::SeqCst) {
        let placed = *state.placed.lock_unpoisoned();
        if let Some(p) = placed {
            let _ = window.set_focus();
            slide(app, window, p.y, p.frame.y, None);
            return;
        }
    }
    // Was term.hut in front? If none of its windows has focus, the press came
    // from another app, and that's where focus goes back to on hide.
    let ours = app.webview_windows().values().any(|w| w.is_focused().unwrap_or(false));
    state.summoned_from_elsewhere.store(!ours, Ordering::SeqCst);
    let Some(monitor) = target_monitor(app) else {
        *state.placed.lock_unpoisoned() = None;
        let _ = window.show();
        let _ = window.set_focus();
        return;
    };
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let frame = drop_frame((area.position.x, area.position.y, area.size.width, area.size.height), scale);
    let up = frame.y - frame.height;
    *state.placed.lock_unpoisoned() = Some(Placed { frame, scale, y: up });
    // Placed before the size: moving onto the target screen first means a
    // window system that rescales a window crossing screens (Windows) does
    // it before the size is set, not after.
    place_at(window, frame.x, up, scale);
    size_to(window, frame.width, frame.height, scale);
    let _ = window.show();
    let _ = window.set_focus();
    // The page re-checks which project is active and focuses its xterm.
    let _ = window.emit_to(QUICK_WINDOW, "quick://shown", ());
    slide(app, window, up, frame.y, None);
}

fn hide(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    let state = app.state::<QuickState>();
    let placed = *state.placed.lock_unpoisoned();
    let Some(p) = placed else {
        state.hiding.store(false, Ordering::SeqCst);
        let _ = window.hide();
        hand_back(app);
        return;
    };
    state.hiding.store(true, Ordering::SeqCst);
    let handle = app.clone();
    let done = move |w: &tauri::WebviewWindow| {
        handle.state::<QuickState>().hiding.store(false, Ordering::SeqCst);
        let _ = w.hide();
        hand_back(&handle);
    };
    slide(app, window, p.y, p.frame.y - p.frame.height, Some(Box::new(done)));
}

/// The window is away: hand focus back to the app the press came from.
/// Hiding the app is how macOS does that (the previous app comes forward);
/// the main window was behind that app anyway and returns with ours.
fn hand_back(app: &tauri::AppHandle) {
    let elsewhere = app.state::<QuickState>().summoned_from_elsewhere.swap(false, Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    if elsewhere {
        let _ = app.hide();
    }
    #[cfg(not(target_os = "macos"))]
    let _ = elsewhere;
}

type After = Box<dyn FnOnce(&tauri::WebviewWindow) + Send>;

/// Move the window's top edge from `from` to `to` (the placed frame's units),
/// then run `after`. A newer slide (another press mid-animation) stops this
/// one where it is, and its `after` with it — the newer press decides where
/// the window ends up, starting from where this one left it (`placed.y`).
fn slide(app: &tauri::AppHandle, window: &tauri::WebviewWindow, from: f64, to: f64, after: Option<After>) {
    let state = app.state::<QuickState>();
    let mine = state.slide.fetch_add(1, Ordering::SeqCst) + 1;
    let window = window.clone();
    let app = app.clone();
    std::thread::spawn(move || {
        let state = app.state::<QuickState>();
        for step in 1..=SLIDE_STEPS {
            std::thread::sleep(SLIDE_STEP);
            let t = ease_out(step as f64 / SLIDE_STEPS as f64);
            let y = from + (to - from) * t;
            let (x, scale) = {
                let mut placed = state.placed.lock_unpoisoned();
                if state.slide.load(Ordering::SeqCst) != mine {
                    return;
                }
                let Some(p) = placed.as_mut() else { return };
                p.y = y;
                (p.frame.x, p.scale)
            };
            place_at(&window, x, y, scale);
        }
        if let Some(after) = after {
            if state.slide.load(Ordering::SeqCst) != mine {
                return;
            }
            after(&window);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_press_shows_focuses_or_hides() {
        assert_eq!(press_action(false, false, false), Press::Show);
        assert_eq!(press_action(false, true, false), Press::Show);
        assert_eq!(press_action(true, false, false), Press::Focus, "up but behind: bring it forward");
        assert_eq!(press_action(true, true, false), Press::Hide);
    }

    #[test]
    fn a_press_during_the_hide_slide_brings_it_back() {
        // Still up and focused while it slides away: not a second hide.
        assert_eq!(press_action(true, true, true), Press::Show);
        assert_eq!(press_action(true, false, true), Press::Show);
    }

    fn frame(x: f64, y: f64, width: f64, height: f64) -> Frame {
        Frame { x, y, width, height }
    }

    #[test]
    fn the_frame_runs_along_the_top_of_the_usable_area() {
        // A 1512×982pt Retina screen at 2x, menu bar 37pt tall.
        assert_eq!(drop_frame((0, 74, 3024, 1890), 2.0), frame(0.0, 37.0, 1512.0, 378.0));
        // A 1x screen to the left of it.
        assert_eq!(drop_frame((-1920, 25, 1920, 1055), 1.0), frame(-1920.0, 25.0, 1920.0, 422.0));
        assert_eq!(drop_frame((0, 0, 800, 1), 1.0).height, 1.0, "never zero tall");
        assert_eq!(drop_frame((0, 0, 800, 600), 0.0).width, 800.0, "a scale of 0 is taken as 1");
    }

    #[test]
    fn the_frame_is_in_the_target_screens_units_whatever_screen_the_window_was_on() {
        // A 1x screen at points (0,0) 1920×1080 and a 2x Retina to its right
        // at points (1920,0) 1512×982, which tao reports as physical
        // (3840,0) 3024×1964: each monitor's pixels are its points times its
        // OWN scale. The frame comes out in the Retina's points, the same
        // size and place it is from a window last on either screen.
        let f = drop_frame((3840, 0, 3024, 1964), 2.0);
        assert_eq!(f, frame(1920.0, 0.0, 1512.0, 393.0));
        // And on the 1x screen, its own points.
        assert_eq!(drop_frame((0, 0, 1920, 1080), 1.0), frame(0.0, 0.0, 1920.0, 432.0));
    }

    #[test]
    fn off_macos_the_frame_goes_back_to_the_screens_own_pixels() {
        if cfg!(target_os = "macos") {
            assert_eq!(to_window(1512.0, 2.0), 1512.0, "points as they are");
        } else {
            // A 150% screen: back to its own pixels exactly.
            let f = drop_frame((2560, 0, 2880, 1620), 1.5);
            assert_eq!(to_window(f.x, 1.5), 2560.0);
            assert_eq!(to_window(f.width, 1.5), 2880.0);
            assert_eq!(to_window(f.height, 1.5), 648.0);
        }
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

    #[test]
    fn the_background_is_a_hex_color_or_nothing() {
        assert_eq!(parse_hex_rgb("#1a1a1a"), Some(DEFAULT_MANTLE));
        assert_eq!(parse_hex_rgb("#181825"), Some([0x18, 0x18, 0x25]));
        assert_eq!(parse_hex_rgb("#FFaa00"), Some([0xff, 0xaa, 0x00]));
        for bad in ["", "#", "1a1a1a", "#1a1a1", "#1a1a1a1a", "#gggggg", "#1é1a1a"] {
            assert_eq!(parse_hex_rgb(bad), None, "{bad:?}");
        }
    }
}
