// Embeds Conch's Claude Code mods (claude-mods/ at the repo root, the `conch`
// plugin marketplace) in conch-server, so every host it runs shells on can
// register them with its own Claude Code (src/claude_mods.rs). The app ships
// the same folder in its bundle; the remote binaries carry it here.
//
// Writes `$OUT_DIR/claude_mods_files.rs`: one `(relative path, bytes)` pair
// per file, sorted, each through `include_bytes!` (the text is ~360 KB, so the
// binary grows by about that much; the .gz assets by far less).
// `CONCH_CLAUDE_MODS_SRC` names another folder (tests, a packager). A build
// without the folder fails: a server without the mods would quietly leave
// remote Claude sessions without them.

use std::path::{Path, PathBuf};

fn ignores_itself(dir: &Path) -> bool {
    std::fs::read_to_string(dir.join(".gitignore"))
        .is_ok_and(|t| t.lines().map(str::trim).any(|l| l == "*" || l == "/*" || l == "**"))
}

fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let mut entries: Vec<_> = std::fs::read_dir(dir).unwrap_or_else(|e| panic!("{}: {e}", dir.display())).flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let name = e.file_name().to_string_lossy().into_owned();
        // What a checkout may have that the marketplace isn't: installs,
        // editor and OS litter.
        if name == "node_modules" || name == ".DS_Store" || name.ends_with('~') {
            continue;
        }
        let path = std::fs::canonicalize(e.path()).unwrap_or_else(|_| e.path());
        if path.is_dir() {
            // A folder that ignores itself (a `.gitignore` of `*`) is
            // generated, not the marketplace's: Claude Code writes ~1.3 MB of
            // type declarations into `.claude-plugin/types/` of every plugin
            // it loads with --plugin-dir.
            if ignores_itself(&path) {
                continue;
            }
            walk(root, &e.path(), out);
        } else if path.is_file() {
            let rel = e.path().strip_prefix(root).unwrap().components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/");
            out.push((rel, path));
        }
    }
}

fn main() {
    println!("cargo:rerun-if-env-changed=CONCH_CLAUDE_MODS_SRC");
    let root = match std::env::var_os("CONCH_CLAUDE_MODS_SRC").filter(|v| !v.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../claude-mods"),
    };
    // A directory: cargo reruns on any change beneath it.
    println!("cargo:rerun-if-changed={}", root.display());
    if !root.join(".claude-plugin/marketplace.json").is_file() {
        panic!(
            "conch-server embeds Conch's Claude mods from {}, which isn't a plugin marketplace \
             (.claude-plugin/marketplace.json); build from a whole checkout or set CONCH_CLAUDE_MODS_SRC",
            root.display()
        );
    }
    let mut files = Vec::new();
    walk(&root, &root, &mut files);
    let mut src = String::from("pub static FILES: &[(&str, &[u8])] = &[\n");
    for (rel, path) in &files {
        src.push_str(&format!("    ({rel:?}, include_bytes!({:?})),\n", path.display().to_string()));
    }
    src.push_str("];\n");
    let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("claude_mods_files.rs");
    std::fs::write(out, src).unwrap();
    embed_kit();
}

/// kit (crates/hut-kit) for this target, from `$CONCH_KIT_BINS/<target>/kit` (src/kit.rs). Unset: none.
fn embed_kit() {
    println!("cargo:rerun-if-env-changed=CONCH_KIT_BINS");
    let src = match std::env::var_os("CONCH_KIT_BINS").filter(|v| !v.is_empty()) {
        None => "pub static KIT: Option<&[u8]> = None;\n".to_string(),
        Some(dir) => {
            let kit = PathBuf::from(dir).join(std::env::var("TARGET").unwrap()).join("kit");
            assert!(kit.is_file(), "CONCH_KIT_BINS is set, but there is no {}", kit.display());
            println!("cargo:rerun-if-changed={}", kit.display());
            format!("pub static KIT: Option<&[u8]> = Some(include_bytes!({:?}));\n", kit.display().to_string())
        }
    };
    std::fs::write(PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("kit_bin.rs"), src).unwrap();
}
