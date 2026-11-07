//! The file and folder picker on Linux: GTK's chooser, as a dialog OF the
//! window that asked.
//!
//! tauri-plugin-dialog's GTK backend (rfd) builds its chooser with no parent
//! window, so a tiling compositor took it for one more app window. Under
//! Omarchy, Hyprland tiled it into half of term.hut's tile, smaller than the
//! chooser's own minimum: it drew squeezed while clicks landed rows away from
//! the pointer, and picking a project was close to impossible. Made transient
//! for the window that asked, it is a dialog: Hyprland floats it at its own
//! size, centred over that window, and every other desktop does the same.
//! (The plugin's xdg-portal backend would have a parent too, but its message
//! dialogs then need zenity, which Omarchy doesn't ship.)
//!
//! ui/src/picker.js routes here on Linux; elsewhere it uses the plugin.
//!
//! GTK opens its chooser at the size it was last closed at, remembered per
//! user (GSettings org.gtk.Settings.FileChooser window-size). A size that no
//! longer fits — saved by the old tiled chooser, or on a bigger screen — put
//! the floating dialog's title bar and buttons off the top of the screen, with
//! nothing to grab: fit_saved_size caps it to the window's monitor first.

use serde::Deserialize;
use std::path::PathBuf;

#[derive(Deserialize)]
pub struct Filter {
    name: String,
    extensions: Vec<String>,
}

/// One path, or None when cancelled. `directory` picks a folder.
#[tauri::command(async)]
pub fn pick_path(
    window: tauri::WebviewWindow,
    title: Option<String>,
    directory: bool,
    default_path: Option<String>,
    filters: Option<Vec<Filter>>,
) -> Result<Option<String>, String> {
    let (tx, rx) = std::sync::mpsc::channel::<Option<PathBuf>>();
    let w = window.clone();
    window
        .run_on_main_thread(move || {
            use gtk::prelude::*;
            let parent = w.gtk_window().ok();
            if let Some(p) = parent.as_ref() {
                fit_saved_size(p);
            }
            let action = if directory {
                gtk::FileChooserAction::SelectFolder
            } else {
                gtk::FileChooserAction::Open
            };
            let dialog = gtk::FileChooserDialog::with_buttons(
                title.as_deref(),
                parent.as_ref(),
                action,
                &[
                    ("Cancel", gtk::ResponseType::Cancel),
                    ("Open", gtk::ResponseType::Accept),
                ],
            );
            dialog.set_modal(true);
            dialog.set_default_response(gtk::ResponseType::Accept);
            if let Some(p) = default_path.as_deref().filter(|p| !p.is_empty()) {
                let p = std::path::Path::new(p);
                if p.is_dir() {
                    dialog.set_current_folder(p);
                } else {
                    dialog.set_filename(p);
                }
            }
            for f in filters.unwrap_or_default() {
                let filter = gtk::FileFilter::new();
                filter.set_name(Some(&f.name));
                for ext in &f.extensions {
                    filter.add_pattern(&format!("*.{ext}"));
                }
                dialog.add_filter(filter);
            }
            dialog.connect_response(move |d, response| {
                let picked = (response == gtk::ResponseType::Accept)
                    .then(|| d.filename())
                    .flatten();
                let _ = tx.send(picked);
                d.close();
            });
            dialog.show();
        })
        .map_err(|e| e.to_string())?;
    // The response always comes: a closed window answers DeleteEvent.
    let picked = rx.recv().map_err(|e| e.to_string())?;
    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

/// Cap GTK's remembered chooser size to 80% of the work area of the monitor
/// `parent` is on, before the chooser reads it. Nothing when the schema isn't
/// installed (GSettings would abort on a missing one) or the size fits.
fn fit_saved_size(parent: &gtk::ApplicationWindow) {
    use gtk::gio;
    use gtk::prelude::*;
    const SCHEMA: &str = "org.gtk.Settings.FileChooser";
    let Some(source) = gio::SettingsSchemaSource::default() else {
        return;
    };
    match source.lookup(SCHEMA, true) {
        Some(schema) if schema.has_key("window-size") => {}
        _ => return,
    }
    let Some(gdk_window) = parent.window() else {
        return;
    };
    let Some(monitor) = parent.display().monitor_at_window(&gdk_window) else {
        return;
    };
    let area = monitor.workarea();
    let settings = gio::Settings::new(SCHEMA);
    let (w, h) = settings.get::<(i32, i32)>("window-size");
    if let Some(fit) = fitted((w, h), (area.width(), area.height())) {
        let _ = settings.set("window-size", fit);
    }
}

/// The remembered size capped to 80% of the work area (GTK adds its header
/// bar on top of it, ~50px), or None when it
/// already fits (or is unset: GTK's -1 means "pick one").
fn fitted((w, h): (i32, i32), (aw, ah): (i32, i32)) -> Option<(i32, i32)> {
    let (mw, mh) = (aw * 8 / 10, ah * 8 / 10);
    (mw > 0 && mh > 0 && (w > mw || h > mh)).then(|| (w.min(mw), h.min(mh)))
}

#[cfg(test)]
mod tests {
    use super::fitted;

    #[test]
    fn a_remembered_size_bigger_than_the_screen_is_capped() {
        // The other VM: a 1668x1298 chooser on a 1496x967 work area.
        assert_eq!(fitted((1668, 1298), (1496, 967)), Some((1196, 773)));
        assert_eq!(fitted((1668, 300), (1496, 967)), Some((1196, 300)));
    }

    #[test]
    fn a_size_that_fits_or_none_is_left_alone() {
        assert_eq!(fitted((629, 303), (1040, 547)), None);
        assert_eq!(fitted((-1, -1), (1040, 547)), None);
        assert_eq!(fitted((900, 900), (0, 0)), None);
    }
}
