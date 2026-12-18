// Settings › Appearance › App icon: the Conch icons, put on the Dock.
//
// macOS has no alternate-app-icon API, so this follows Bear's Dock icon
// (macos/Sources/BearBeta/AppIcon.swift). The app is built with Midnight
// (tauri.conf.json bundle.icon lists icons/conch/midnight.icon, which the
// bundler compiles with actool into Assets.car, so the bundle's own icon has
// real Default, Dark, Clear and Tinted appearances). The others are pictures:
// icons/app-icons/<id>-default.png and <id>-dark.png, drawn from their Icon
// Composer documents by scripts/render-app-icons.sh and shipped as bundle
// resources, and the chosen one is handed to NSApplication's
// applicationIconImage while the app runs.
//
// The choice is the setting `appIcon` (ui/src/settings.js): "" (or
// "midnight") for the app's own icon, an icon id otherwise. The page sends it
// at boot and on every change (ui/src/appIconSync.js); a copy is kept in the
// app's data dir, so the next launch puts it on the Dock before any page has
// loaded. It is applied again each time the app becomes active, which is when
// the Mac's icon style can have changed.
//
// A picture on the Dock is drawn as it is: the Mac's Clear and Tinted icon
// styles can't restyle it. With either one on, the Dock gets the bundle's own
// icon back (nil), which follows the style, and the settings row says so.

/// The icons offered, the default first. Display names are the ids
/// capitalized (ui/src/appIcons.js keeps the same list).
pub const ICONS: [&str; 12] = [
    "midnight",
    "ink",
    "lagoon",
    "sunset",
    "shallows",
    "abyss",
    "pearl",
    "coral",
    "kelp",
    "terminal",
    "driftwood",
    "mist",
];

/// The icon the app is built with: choosing it is choosing the bundle's own.
pub const DEFAULT_ID: &str = "midnight";

/// The Mac's icon style, System Settings › Appearance › Icon & widget style:
/// the global default AppleIconAppearanceTheme ("RegularDark", "ClearLight",
/// "TintedAutomatic", ...), absent for Default.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum IconStyle {
    Regular,
    Dark,
    Clear,
    Tinted,
}

impl IconStyle {
    pub fn read(raw: Option<&str>) -> Self {
        let Some(raw) = raw else { return Self::Regular };
        if raw.starts_with("Clear") {
            Self::Clear
        } else if raw.starts_with("Tinted") {
            Self::Tinted
        } else if raw.ends_with("Dark") {
            Self::Dark
        } else {
            Self::Regular
        }
    }

    /// The Mac draws every icon alike in it, from the bundle's own.
    pub fn restyles(self) -> bool {
        matches!(self, Self::Clear | Self::Tinted)
    }
}

/// What a saved value means: one of the other icons, or "" (the app's own,
/// which the default id and anything no longer offered settle to).
pub fn settle(saved: &str) -> String {
    let id = saved.trim();
    if id == DEFAULT_ID || !ICONS.contains(&id) {
        String::new()
    } else {
        id.to_string()
    }
}

/// The picture the Dock should show for a settled id in a style: None for
/// the bundle's own icon.
pub fn artwork(id: &str, style: IconStyle) -> Option<String> {
    if id.is_empty() || style.restyles() {
        return None;
    }
    let rendition = if style == IconStyle::Dark {
        "dark"
    } else {
        "default"
    };
    Some(format!("{id}-{rendition}.png"))
}

#[cfg(target_os = "macos")]
pub use mac::*;

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use hut_core::sync::LockExt;
    use std::path::PathBuf;
    use std::ptr::NonNull;
    use std::sync::Mutex;

    use block2::RcBlock;
    use objc2::{AnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSApplicationDidBecomeActiveNotification, NSImage};
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSString, NSUserDefaults};
    use tauri::Manager;

    struct State {
        /// The settled choice.
        chosen: String,
        /// What the Dock was last given (the id and the style it was for),
        /// so coming forward redraws only when one of them changed.
        shown: Option<(String, IconStyle)>,
        /// Whether a picture of ours is on the Dock: until one is, the
        /// bundle's own icon is already there (and under `cargo tauri dev`
        /// tauri's own dev icon, which a nil would take away).
        custom: bool,
    }

    static STATE: Mutex<State> = Mutex::new(State {
        chosen: String::new(),
        shown: None,
        custom: false,
    });

    pub fn current_style() -> IconStyle {
        let raw = NSUserDefaults::standardUserDefaults()
            .stringForKey(&NSString::from_str("AppleIconAppearanceTheme"));
        IconStyle::read(raw.map(|s| s.to_string()).as_deref())
    }

    /// The bundle's Contents/Resources/icons/app-icons; in a debug build run
    /// from the tree, the source's own.
    fn artwork_path(app: &tauri::AppHandle, file: &str) -> Option<PathBuf> {
        let bundled = app
            .path()
            .resource_dir()
            .ok()
            .map(|d| d.join("icons/app-icons").join(file));
        if let Some(p) = bundled.filter(|p| p.is_file()) {
            return Some(p);
        }
        #[cfg(debug_assertions)]
        {
            let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("icons/app-icons")
                .join(file);
            if p.is_file() {
                return Some(p);
            }
        }
        None
    }

    fn saved_path(app: &tauri::AppHandle) -> Option<PathBuf> {
        app.path().app_data_dir().ok().map(|d| d.join("app-icon"))
    }

    /// Put the choice on the Dock. Main thread only.
    fn apply(app: &tauri::AppHandle, mtm: MainThreadMarker) {
        let style = current_style();
        let mut st = STATE.lock_unpoisoned();
        let now = (st.chosen.clone(), style);
        if st.shown.as_ref() == Some(&now) {
            return;
        }
        let image = artwork(&now.0, style).and_then(|file| {
            let path = artwork_path(app, &file)?;
            NSImage::initWithContentsOfFile(
                NSImage::alloc(),
                &NSString::from_str(&path.to_string_lossy()),
            )
        });
        st.shown = Some(now);
        if image.is_none() && !st.custom {
            return;
        }
        st.custom = image.is_some();
        let ns_app = NSApplication::sharedApplication(mtm);
        // SAFETY: nil is documented to restore the bundle's icon.
        unsafe { ns_app.setApplicationIconImage(image.as_deref()) };
    }

    fn apply_on_main(app: &tauri::AppHandle) {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(mtm) = MainThreadMarker::new() {
                apply(&handle, mtm);
            }
        });
    }

    /// What the settings row shows: the settled choice and the Mac's icon
    /// style (Clear and Tinted put the app's own icon on the Dock).
    #[derive(serde::Serialize)]
    pub struct AppIconState {
        id: String,
        style: IconStyle,
    }

    /// Choose the Dock's icon ("" for the app's own) and say what the Mac's
    /// icon style is. The same id twice is a no-op on the Dock.
    #[tauri::command]
    pub fn app_icon_set(app: tauri::AppHandle, id: String) -> AppIconState {
        let id = settle(&id);
        let changed = {
            let mut st = STATE.lock_unpoisoned();
            let changed = st.chosen != id;
            st.chosen = id.clone();
            changed
        };
        if changed {
            if let Some(path) = saved_path(&app) {
                let _ = path.parent().map(std::fs::create_dir_all);
                let _ = std::fs::write(path, &id);
            }
        }
        apply_on_main(&app);
        AppIconState {
            id,
            style: current_style(),
        }
    }

    /// At launch, from setup (the main thread): the last choice, from the
    /// copy the page last sent, and the observer that re-applies it each time
    /// the app becomes active.
    pub fn setup(app: &tauri::AppHandle) {
        let saved = saved_path(app)
            .and_then(|p| std::fs::read_to_string(p).ok())
            .unwrap_or_default();
        STATE.lock_unpoisoned().chosen = settle(&saved);
        if let Some(mtm) = MainThreadMarker::new() {
            apply(app, mtm);
        }
        let handle = app.clone();
        let block = RcBlock::new(move |_: NonNull<NSNotification>| {
            if let Some(mtm) = MainThreadMarker::new() {
                apply(&handle, mtm);
            }
        });
        // SAFETY: AppKit's constant name; no object filter and no queue, so
        // the block runs on the posting thread, which for this notification
        // is the main one; it captures only an AppHandle (Send + Sync).
        let observer = unsafe {
            NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
                Some(NSApplicationDidBecomeActiveNotification),
                None,
                None,
                &block,
            )
        };
        // Observed for the life of the app.
        std::mem::forget(observer);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn style_reads_the_global_default() {
        assert_eq!(IconStyle::read(None), IconStyle::Regular);
        assert_eq!(IconStyle::read(Some("RegularLight")), IconStyle::Regular);
        assert_eq!(IconStyle::read(Some("RegularDark")), IconStyle::Dark);
        assert_eq!(IconStyle::read(Some("Dark")), IconStyle::Dark);
        assert_eq!(IconStyle::read(Some("ClearLight")), IconStyle::Clear);
        assert_eq!(IconStyle::read(Some("ClearDark")), IconStyle::Clear);
        assert_eq!(IconStyle::read(Some("TintedAutomatic")), IconStyle::Tinted);
        assert_eq!(IconStyle::read(Some("TintedDark")), IconStyle::Tinted);
        assert!(IconStyle::Clear.restyles() && IconStyle::Tinted.restyles());
        assert!(!IconStyle::Regular.restyles() && !IconStyle::Dark.restyles());
    }

    #[test]
    fn ids_settle() {
        assert_eq!(settle("lagoon"), "lagoon");
        assert_eq!(settle("mist"), "mist");
        assert_eq!(settle(""), "");
        assert_eq!(
            settle("midnight"),
            "",
            "the default is the bundle's own icon"
        );
        assert_eq!(
            settle("ember"),
            "",
            "an unknown id settles to the app's own"
        );
        assert_eq!(settle("../midnight"), "");
    }

    #[test]
    fn artwork_follows_the_style() {
        assert_eq!(
            artwork("coral", IconStyle::Regular).as_deref(),
            Some("coral-default.png")
        );
        assert_eq!(
            artwork("coral", IconStyle::Dark).as_deref(),
            Some("coral-dark.png")
        );
        assert_eq!(artwork("coral", IconStyle::Clear), None);
        assert_eq!(artwork("coral", IconStyle::Tinted), None);
        assert_eq!(artwork("", IconStyle::Regular), None);
    }

    #[test]
    fn every_icon_has_its_artwork_and_document() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("icons");
        for id in ICONS {
            for r in ["default", "dark"] {
                assert!(
                    root.join(format!("app-icons/{id}-{r}.png")).is_file(),
                    "{id}-{r}.png"
                );
            }
            assert!(
                root.join(format!("conch/{id}.icon/icon.json")).is_file(),
                "{id}.icon"
            );
        }
    }
}
