//! hut-core `fs::list_tree` (plan T4.2): a directory's listing with its
//! subdirectories' listings nested under it, so the file tree can show a
//! directory expanded several levels deep with one request per level at
//! most, instead of one per directory. conch-server's fs_list takes a `depth`
//! and answers with this (crates/conch-server/tests/handlers.rs pins the wire
//! side and the request count).
//!
//! Each nested listing is exactly what `fs::list` returns for that directory;
//! the tree adds only which directories get one.

mod support;

use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::Path;

use hut_core::fs::{self, Sort, TreeListing};
use hut_core::CoreError;
use serde_json::json;

use support::{seeded, TempDir};

/// `root/d0..d2/e0..e2/f0..f2/leaf.txt`: three levels of directories.
fn three_levels(root: &Path) {
    for d in 0..3 {
        for e in 0..3 {
            for f in 0..3 {
                let dir = root.join(format!("d{d}/e{e}/f{f}"));
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(dir.join("leaf.txt"), "leaf\n").unwrap();
            }
        }
    }
    std::fs::write(root.join("top.txt"), "top\n").unwrap();
}

/// Every nested listing in `tree` equals `fs::list` of its directory.
fn assert_matches_list(tree: &TreeListing, dir: &Path, include_ignored: bool, sort: Sort) {
    assert_eq!(tree.listing, fs::list(dir, include_ignored, sort).unwrap(), "listing of {}", dir.display());
    for (name, child) in &tree.children {
        assert_matches_list(child, &dir.join(name), include_ignored, sort);
    }
}

#[test]
fn depth_three_nests_two_levels_of_subdirectory_listings() {
    let tmp = TempDir::new("tree3");
    three_levels(tmp.path());
    let tree = fs::list_tree(tmp.path(), true, Sort::Name, 3).unwrap();

    let names: Vec<&str> = tree.children.keys().map(String::as_str).collect();
    assert_eq!(names, ["d0", "d1", "d2"], "every directory entry, no files");
    for d in tree.children.values() {
        assert_eq!(d.children.len(), 3, "second level expanded");
        for e in d.children.values() {
            assert_eq!(e.listing.entries.len(), 3, "third level listed");
            assert!(e.children.is_empty(), "the depth stops at the third level");
        }
    }
    assert_matches_list(&tree, tmp.path(), true, Sort::Name);
}

#[test]
fn depth_one_is_a_plain_listing_on_the_wire() {
    let tmp = TempDir::new("tree1");
    three_levels(tmp.path());
    for depth in [0, 1] {
        let tree = fs::list_tree(tmp.path(), true, Sort::Name, depth).unwrap();
        assert!(tree.children.is_empty(), "depth {depth}");
        assert_eq!(
            serde_json::to_value(&tree).unwrap(),
            serde_json::to_value(fs::list(tmp.path(), true, Sort::Name).unwrap()).unwrap(),
            "depth {depth}: no `children` key, so a client that never asks for depth sees no change"
        );
    }
}

#[test]
fn children_serialize_by_name_beside_the_listing_fields() {
    let tmp = TempDir::new("treejson");
    std::fs::create_dir_all(tmp.join("a/b")).unwrap();
    let v = serde_json::to_value(fs::list_tree(tmp.path(), true, Sort::Name, 2).unwrap()).unwrap();
    assert_eq!(v["total"], json!(1));
    assert_eq!(v["capped"], json!(false));
    assert_eq!(v["entries"][0]["name"], json!("a"));
    assert_eq!(v["children"]["a"]["entries"][0]["name"], json!("b"));
    assert_eq!(v["children"]["a"]["total"], json!(1));
    assert!(v["children"]["a"].get("children").is_none(), "empty children are omitted");
}

/// The seeded repo: `build/` is gitignored, `node_modules/` excluded, and
/// `link-to-src` is a symlinked directory. Hidden ignored directories are
/// not descended because they are not listed; symlinked ones are listed but
/// not descended.
#[test]
fn follows_the_listing_filters_and_never_descends_a_symlink() {
    let s = seeded();
    let tree = fs::list_tree(&s.repo, false, Sort::Name, 3).unwrap();
    let names: Vec<&str> = tree.children.keys().map(String::as_str).collect();
    assert_eq!(names, [".config", "src"], "ignored build/ dropped, node_modules excluded, link-to-src not descended");
    assert!(tree.children["src"].children.contains_key("nested"));
    assert_matches_list(&tree, &s.repo, false, Sort::Name);

    let with_ignored = fs::list_tree(&s.repo, true, Sort::Name, 2).unwrap();
    assert!(with_ignored.children.contains_key("build"), "an ignored directory is listed when ignored entries are");
    assert!(!with_ignored.children.contains_key("link-to-src"));
    assert_matches_list(&with_ignored, &s.repo, true, Sort::Name);
}

#[test]
fn a_symlink_loop_ends() {
    let tmp = TempDir::new("treeloop");
    std::fs::create_dir(tmp.join("a")).unwrap();
    symlink(tmp.path(), tmp.join("a/up")).unwrap();
    let tree = fs::list_tree(tmp.path(), true, Sort::Name, 50).unwrap();
    assert!(tree.children["a"].children.is_empty(), "the link back up is listed, not followed");
}

#[test]
fn an_unreadable_subdirectory_is_left_out_not_an_error() {
    let tmp = TempDir::new("treeperm");
    std::fs::create_dir_all(tmp.join("open/inner")).unwrap();
    std::fs::create_dir(tmp.join("locked")).unwrap();
    std::fs::set_permissions(tmp.join("locked"), std::fs::Permissions::from_mode(0o000)).unwrap();
    let tree = fs::list_tree(tmp.path(), true, Sort::Name, 3);
    std::fs::set_permissions(tmp.join("locked"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let tree = tree.expect("one unreadable directory doesn't fail the tree");
    assert!(tree.listing.entries.iter().any(|e| e.name == "locked"), "still listed as an entry");
    assert!(!tree.children.contains_key("locked"), "no listing for it: expanding it reports its error then");
    assert!(tree.children["open"].children.contains_key("inner"));
}

#[test]
fn a_root_that_cannot_be_listed_is_the_listing_error() {
    let tmp = TempDir::new("treeroot");
    let missing = tmp.join("missing");
    assert_eq!(
        fs::list_tree(&missing, true, Sort::Name, 3).unwrap_err(),
        fs::list(&missing, true, Sort::Name).unwrap_err()
    );
    std::fs::write(tmp.join("file"), "x").unwrap();
    assert!(matches!(fs::list_tree(&tmp.join("file"), true, Sort::Name, 2), Err(CoreError::NotADirectory(_))));
}
