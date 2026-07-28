// Persistence for anchored workspaces. A single JSON blob in the app config
// dir holds the anchor list + the active anchor id. The frontend owns the
// schema (Anchor { id, path, lastSessionId, permMode, parentId?, ... }); this
// just load/stores the value, mirroring the app's small custom-command style
// (no store plugin).

use tauri::Manager;

fn anchors_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("anchors.json"))
}

/// Load the persisted anchor state, or a default empty state if none exists.
#[tauri::command(async)]
pub fn anchors_load(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let path = anchors_path(&app)?;
    match std::fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Ok(serde_json::json!({ "anchors": [], "activeAnchorId": null }))
        }
        Err(e) => Err(e.to_string()),
    }
}

/// Persist the anchor state (whole blob) to disk.
#[tauri::command(async)]
pub fn anchors_save(app: tauri::AppHandle, state: serde_json::Value) -> Result<(), String> {
    let path = anchors_path(&app)?;
    let s = serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?;
    std::fs::write(&path, s).map_err(|e| e.to_string())
}
