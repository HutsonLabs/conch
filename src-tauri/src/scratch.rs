// Scratch files: a command's output, parked on disk so the editor can open it
// as an ordinary file (#10).
//
// The alternative was a new "scratch" tab kind carrying a buffer that belongs
// to nothing — and every feature the editor already has (highlighting by
// extension, find, the LSP, save, reopen-on-restart) would have had to learn
// about it. A real file in a known directory gets all of that for free, and
// has the property a buffer doesn't: it's still there tomorrow, and it can be
// pointed at.
//
// They live in ~/.term-hut/scratch/, next to the agent directories, and are
// named after the command that produced them.
use std::path::PathBuf;

/// Characters that have no business in a filename. The command line is the
/// title, and command lines are full of slashes, pipes and quotes.
fn sanitize(title: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in title.chars() {
        let ok = ch.is_alphanumeric() || ch == '.' || ch == '_' || ch == '-';
        if ok {
            out.push(ch);
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            // Runs of punctuation and whitespace collapse to one dash, so
            // `cat pkg.json | jq .` doesn't become a row of hyphens.
            out.push('-');
            last_dash = true;
        }
    }
    while out.ends_with('-') || out.ends_with('.') {
        out.pop();
    }
    // Leading dots would make the file hidden, which is not what a scratch
    // file the user just asked to see should be.
    let out = out.trim_start_matches(['-', '.']).to_string();
    // Keep it comfortably inside every filesystem's limit once the extension
    // and the uniquifier are appended.
    let capped: String = out.chars().take(60).collect();
    if capped.is_empty() { "output".into() } else { capped }
}

/// ~/.term-hut/scratch
pub fn scratch_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(hut_core::app_dir::under(&PathBuf::from(home)).join("scratch"))
}

/// The first free path for `title`.`ext` in `dir`: "git-diff.diff", then
/// "git-diff-2.diff", and so on. Running the same command twice keeps both
/// outputs rather than one silently replacing the other.
pub fn free_path(dir: &std::path::Path, title: &str, ext: &str) -> PathBuf {
    let stem = sanitize(title);
    let ext = if ext.is_empty() { "txt" } else { ext };
    let first = dir.join(format!("{stem}.{ext}"));
    if !first.exists() {
        return first;
    }
    for n in 2..10_000 {
        let p = dir.join(format!("{stem}-{n}.{ext}"));
        if !p.exists() {
            return p;
        }
    }
    dir.join(format!("{stem}-x.{ext}"))
}

/// Write `contents` to a new scratch file and return its absolute path.
#[tauri::command]
pub fn scratch_write(title: String, ext: String, contents: String) -> Result<String, String> {
    let dir = scratch_dir().ok_or_else(|| "no home directory".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = free_path(&dir, &title, &ext);
    std::fs::write(&path, contents).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_line_becomes_a_filename() {
        assert_eq!(sanitize("git diff"), "git-diff");
        assert_eq!(sanitize("cat pkg.json | jq ."), "cat-pkg.json-jq");
        assert_eq!(sanitize("ls -la"), "ls--la");
        assert_eq!(sanitize("make test"), "make-test");
    }

    #[test]
    fn punctuation_runs_collapse_rather_than_pile_up() {
        assert_eq!(sanitize("a   ///   b"), "a-b");
        assert_eq!(sanitize("echo '***'"), "echo");
    }

    #[test]
    fn a_scratch_file_is_never_hidden_and_never_empty() {
        // A leading dot would hide the file the user just asked to look at.
        assert_eq!(sanitize(".hidden"), "hidden");
        assert_eq!(sanitize("///"), "output");
        assert_eq!(sanitize(""), "output");
        assert_eq!(sanitize("   "), "output");
    }

    #[test]
    fn names_are_capped_well_inside_the_filesystem_limit() {
        let long = "a".repeat(500);
        assert_eq!(sanitize(&long).chars().count(), 60);
    }

    #[test]
    fn running_the_same_command_twice_keeps_both_outputs() {
        let dir = std::env::temp_dir().join(format!("hut-scratch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = free_path(&dir, "git diff", "diff");
        assert_eq!(a.file_name().unwrap(), "git-diff.diff");
        std::fs::write(&a, "x").unwrap();
        let b = free_path(&dir, "git diff", "diff");
        assert_eq!(b.file_name().unwrap(), "git-diff-2.diff");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_missing_extension_falls_back_to_txt() {
        let dir = std::env::temp_dir().join(format!("hut-scratch-ext-{}", std::process::id()));
        let p = free_path(&dir, "ls", "");
        assert_eq!(p.file_name().unwrap(), "ls.txt");
    }
}
