// Embeds the checkout's kit/ (the skills, workflows, rules, templates, tools and trace's pages) in
// the kit binary, so a kit that Conch ships installs on a machine with no source checkout
// (src/core/data.rs). Writes `$OUT_DIR/kit_files.rs`: one `(relative path, bytes)` pair per file,
// sorted. The tests and what only a checkout needs stay out.

use std::path::{Path, PathBuf};

const SKIP: [&str; 5] = ["__pycache__", "tests", "PORT.md", ".DS_Store", "node_modules"];

fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let mut entries: Vec<_> = std::fs::read_dir(dir).unwrap_or_else(|e| panic!("{}: {e}", dir.display())).flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let name = e.file_name().to_string_lossy().into_owned();
        if SKIP.contains(&name.as_str()) || name.ends_with('~') || name.ends_with(".pyc") {
            continue;
        }
        let path = e.path();
        if path.is_dir() {
            walk(root, &path, out);
        } else if path.is_file() {
            out.push((path.strip_prefix(root).unwrap().to_string_lossy().into_owned(), path));
        }
    }
}

fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../kit");
    // A directory: cargo reruns on any change beneath it.
    println!("cargo:rerun-if-changed={}", root.display());
    println!("cargo:rerun-if-changed=build.rs");
    if !root.join("install.sh").is_file() || !root.join("standard").is_dir() {
        panic!("kit embeds {}, which isn't there; build from a whole checkout", root.display());
    }
    let mut files = Vec::new();
    walk(&root, &root, &mut files);
    let mut src = String::from("pub static FILES: &[(&str, &[u8])] = &[\n");
    for (rel, path) in &files {
        src.push_str(&format!("    ({rel:?}, include_bytes!({:?})),\n", path.display().to_string()));
    }
    src.push_str("];\n");
    std::fs::write(PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("kit_files.rs"), src).unwrap();
}
