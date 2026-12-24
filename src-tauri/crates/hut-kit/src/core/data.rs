//! The files kit needs besides its binary (the checkout's `kit/`: skills, workflows, rules,
//! templates, tools, trace's pages), carried in the binary by build.rs. A kit with no checkout,
//! as Conch ships it, writes them to `~/.local/libexec/kit/data` and uses them there.

use std::path::{Path, PathBuf};

mod embedded {
    include!(concat!(env!("OUT_DIR"), "/kit_files.rs"));
}

/// Written last in the copy, holding the version that wrote it.
const MARK: &str = ".kit-version";

/// Where the copy goes.
pub fn dir(home: &Path) -> PathBuf {
    home.join(".local").join("libexec").join("kit").join("data")
}

/// The copy at [`dir`], if this version of kit wrote it.
pub fn current(home: &Path) -> Option<PathBuf> {
    let d = dir(home);
    std::fs::read_to_string(d.join(MARK)).is_ok_and(|v| v.trim() == env!("CARGO_PKG_VERSION")).then_some(d)
}

/// Writes the copy afresh: beside it first, then swapped in, so nothing reads half of one.
pub fn write(home: &Path) -> std::io::Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let to = dir(home);
    let parent = to.parent().unwrap_or(Path::new("."));
    let (new, old) = (parent.join(format!(".data.new-{}", std::process::id())), parent.join(format!(".data.old-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&new);
    for (rel, bytes) in embedded::FILES {
        let f = new.join(rel);
        std::fs::create_dir_all(f.parent().unwrap_or(&new))?;
        std::fs::write(&f, bytes)?;
        if bytes.starts_with(b"#!") {
            std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755))?;
        }
    }
    std::fs::write(new.join(MARK), concat!(env!("CARGO_PKG_VERSION"), "\n"))?;
    let _ = std::fs::remove_dir_all(&old);
    if to.exists() {
        std::fs::rename(&to, &old)?;
    }
    std::fs::rename(&new, &to)?;
    let _ = std::fs::remove_dir_all(&old);
    Ok(to)
}

/// Removes the copy, when it is one kit wrote.
pub fn remove(home: &Path) -> bool {
    let d = dir(home);
    d.join(MARK).is_file() && std::fs::remove_dir_all(&d).is_ok()
}
