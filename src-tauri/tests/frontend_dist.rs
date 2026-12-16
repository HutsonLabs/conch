//! What ships of ui/: `src-tauri/frontend`, tauri.conf.json's frontendDist.
//!
//! The page is embedded once (tauri's assets, which `th web` serves too), and
//! only the page: ui/test and ui/e2e (the bun suites, about 2.3 MB) and
//! anything else that isn't the app stay out of every binary. frontendDist
//! has no exclude list, so `src-tauri/frontend` is a directory of symlinks,
//! one per top-level entry of ui/ that ships; tauri's codegen and the CLI's
//! dev server both follow them, so editing ui/ edits what they serve.
//!
//! This keeps the two in step: a new top-level entry in ui/ must be linked
//! here or named in `LEFT_OUT`, and nothing on that list is linked.

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

/// ui/'s top-level entries that never ship, and why.
const LEFT_OUT: &[(&str, &str)] = &[
    ("test", "the bun unit suites (`bun test ui/test`)"),
    ("e2e", "the Playwright suites and their node_modules"),
    ("node_modules", "a stray install; tauri refuses to bundle one"),
];

fn root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap()
}

#[test]
fn frontend_dist_is_the_linked_dir() {
    let conf = fs::read_to_string(root().join("src-tauri/tauri.conf.json")).unwrap();
    assert!(conf.contains(r#""frontendDist": "frontend""#), "tauri.conf.json embeds src-tauri/frontend");
    for f in ["tauri.ios.conf.json"] {
        let other = fs::read_to_string(root().join("src-tauri").join(f)).unwrap();
        assert!(!other.contains("frontendDist"), "{f} doesn't point frontendDist back at ui/");
    }
}

#[test]
fn every_shipped_ui_entry_is_linked_and_nothing_else() {
    let ui: BTreeSet<String> = fs::read_dir(root().join("ui"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.'))
        .collect();
    let dist = root().join("src-tauri/frontend");
    let mut linked = BTreeSet::new();
    for e in fs::read_dir(&dist).unwrap() {
        let e = e.unwrap();
        let name = e.file_name().to_string_lossy().into_owned();
        let target = fs::read_link(e.path()).unwrap_or_else(|_| panic!("frontend/{name} is a symlink"));
        assert_eq!(
            target,
            Path::new("../../ui").join(&name),
            "frontend/{name} links to the same name in ui/"
        );
        assert!(e.path().exists(), "frontend/{name} resolves");
        linked.insert(name);
    }
    for (name, why) in LEFT_OUT {
        assert!(!why.is_empty());
        assert!(!linked.contains(*name), "ui/{name} is left out ({why}) but frontend/ links it");
    }
    let unaccounted: Vec<&String> = ui
        .iter()
        .filter(|n| !linked.contains(*n) && !LEFT_OUT.iter().any(|(l, _)| l == n))
        .collect();
    assert!(
        unaccounted.is_empty(),
        "ui/ entries neither linked from src-tauri/frontend nor in LEFT_OUT: {unaccounted:?} \
         (ln -s ../../ui/NAME src-tauri/frontend/NAME if it ships)"
    );
    assert!(linked.contains("index.html"), "the page itself ships");
}
