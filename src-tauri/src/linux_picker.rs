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
