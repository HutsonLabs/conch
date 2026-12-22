// Read-modify-write of a Claude Code JSON file (settings.json), shared by the
// theme (claude_skin) and the agent view (claude_mods).
//
// `edit_json_file` gets the file's current text and answers the new text, or
// None for no change. Edits are serialized across this process, so two
// writers here never lose each other's write, and land through a temp file
// and a rename, keeping the file's permissions.

use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::Mutex;

use crate::CoreError;

/// Read-modify-write a Claude Code JSON file (settings.json): `edit` gets the
/// current text ("" when the file is missing) and answers the new text, or
/// None for no change. A missing file is created (with its directory) only
/// when `create`; otherwise a missing file is left missing.
pub fn edit_json_file(
    file: &Path,
    create: bool,
    edit: impl FnOnce(&str) -> Result<Option<String>, CoreError>,
) -> Result<(), CoreError> {
    static EDITS: Mutex<()> = Mutex::new(());
    let _one_at_a_time = EDITS.lock().unwrap_or_else(|e| e.into_inner());
    let dir = file.parent().ok_or_else(|| CoreError::Io(format!("{}: no parent directory", file.display())))?;
    let (text, perms) = match std::fs::read_to_string(file) {
        Ok(t) => (t, std::fs::metadata(file)?.permissions()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if !create {
                return Ok(());
            }
            std::fs::create_dir_all(dir).map_err(|e| CoreError::Io(format!("{}: {e}", dir.display())))?;
            (String::new(), std::fs::Permissions::from_mode(0o644))
        }
        Err(e) => return Err(CoreError::Io(format!("reading {}: {e}", file.display()))),
    };
    let Some(updated) = edit(&text)? else { return Ok(()) };
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = dir.join(format!("{name}.hut-tmp-{}", std::process::id()));
    let failed = |what: String, e: std::io::Error| {
        let _ = std::fs::remove_file(&tmp);
        CoreError::Io(format!("{what}: {e}"))
    };
    std::fs::write(&tmp, &updated).map_err(|e| failed(format!("writing {}", tmp.display()), e))?;
    std::fs::set_permissions(&tmp, perms).map_err(|e| failed(format!("setting permissions on {}", tmp.display()), e))?;
    std::fs::rename(&tmp, file).map_err(|e| failed(format!("replacing {}", file.display()), e))
}
