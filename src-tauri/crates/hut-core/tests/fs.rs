//! hut-core fs (plan Phase 4, B4.1): list, stat, read, write, create,
//! rename, remove, realpath, copy-in and upload, on temp dirs.
//!
//! The listing, read, write, create and rename expectations are the
//! conformance suite's (tests/remote_conformance.rs), which every server
//! mode must return, run here against the same seeded repo. Where the app's
//! local arm and the SSH arm used to answer differently, the choice made for
//! hut-core is stated at the case:
//!
//! - Errors keep the OS's text ("No such file or directory (os error 2)"),
//!   as the local arm's did, but callers match on the `CoreError` variant.
//! - Saves take a base hash and refuse a stale one (plan §3), truncate, and
//!   are on disk when the call returns.
//! - `remove` is the SSH arm's permanent delete with its lexical guard. The
//!   Finder trash stays in the app (and is never driven from a test).
//! - `realpath` is the SSH arm's (`~` is the given home); the local arm had
//!   none.

mod support;

use std::cell::RefCell;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

use hut_core::fs::{self, Entry, OnConflict, Sort};
use hut_core::CoreError;
use serde_json::{json, Value};

use support::{seeded, sh, sha256_hex, within, TempDir};

// --- helpers --------------------------------------------------------------------

fn names(l: &fs::Listing) -> Vec<&str> {
    l.entries.iter().map(|e| e.name.as_str()).collect()
}

fn entry<'a>(l: &'a fs::Listing, name: &str) -> &'a Entry {
    l.entries.iter().find(|e| e.name == name).unwrap_or_else(|| panic!("no {name}"))
}

/// The listing's rows as JSON without `mtime`, which the fixture can't hold
/// still (the conformance suite's `rows`).
fn rows(l: &fs::Listing) -> Vec<Value> {
    serde_json::to_value(l).unwrap()["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            let mut e = e.clone();
            e.as_object_mut().unwrap().remove("mtime");
            e
        })
        .collect()
}

fn file(name: &str, mtime: Option<u64>) -> Entry {
    Entry { name: name.into(), is_dir: false, ignored: false, size: Some(1), mtime, symlink: false }
}

fn dir(name: &str) -> Entry {
    Entry { name: name.into(), is_dir: true, ignored: false, size: None, mtime: Some(0), symlink: false }
}

/// A discard step that must never run.
fn no_discard(p: &Path) -> Result<(), CoreError> {
    panic!("discard called for {}", p.display())
}

/// A discard step that records what it was asked to discard, then deletes it
/// for real (as the server's `remove` would).
struct Recorder(RefCell<Vec<PathBuf>>);

impl Recorder {
    fn new() -> Recorder {
        Recorder(RefCell::new(Vec::new()))
    }

    fn discard(&self, p: &Path) -> Result<(), CoreError> {
        self.0.borrow_mut().push(p.to_path_buf());
        if p.is_dir() {
            std::fs::remove_dir_all(p).unwrap();
        } else {
            std::fs::remove_file(p).unwrap();
        }
        Ok(())
    }

    fn calls(&self) -> Vec<PathBuf> {
        self.0.borrow().clone()
    }
}

fn read(p: &Path) -> String {
    std::fs::read_to_string(p).unwrap()
}

/// Run the test named `test` again in a child copy of this test binary with
/// the file-size limit at 32 KiB and SIGXFSZ ignored, so a write past the
/// limit fails with EFBIG the way a write to a full disk fails with ENOSPC.
/// The child finds `dir` in `HUT_CORE_FULL_DIR` and is the side that makes
/// the call under test; the parent checks the aftermath.
fn run_with_file_limit(test: &str, dir: &Path) {
    let out = Command::new("/bin/sh")
        .args(["-c", "trap '' XFSZ; ulimit -f 64; exec \"$0\" --exact \"$1\" --test-threads=1 --nocapture"])
        .arg(std::env::current_exe().unwrap())
        .arg(test)
        .env("HUT_CORE_FULL_DIR", dir)
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        out.status.success() && stdout.contains("1 passed"),
        "child {test} failed:\n{stdout}\n{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

// --- exclusion sets ---------------------------------------------------------------

#[test]
fn walk_exclusions_are_a_superset_of_tree_exclusions() {
    for name in fs::EXCLUDED {
        assert!(fs::excluded(name));
        assert!(fs::walk_excluded(name), "{name} must be skipped by walks too");
    }
    for name in fs::WALK_EXCLUDED_EXTRA {
        assert!(fs::walk_excluded(name));
        assert!(!fs::excluded(name), "{name} is walk-only, the tree still shows it");
    }
    assert!(!fs::excluded("src") && !fs::walk_excluded("src"));
}

/// jj's store is hidden exactly like git's: the tree never shows it and the
/// walks never enter it.
#[test]
fn jj_store_is_excluded_like_git() {
    for name in [".git", ".jj"] {
        assert!(fs::excluded(name), "{name} must be hidden from the tree");
        assert!(fs::walk_excluded(name), "{name} must be skipped by walks");
    }
}

// --- list: the conformance cases --------------------------------------------------

/// The repo root: directories first, each group ordered case-insensitively.
/// Hidden entries are included, `.git`, `.jj`, `node_modules` and `.DS_Store`
/// (`fs::EXCLUDED`) are dropped by name, and gitignored entries are flagged,
/// not dropped.
#[test]
fn list_root_matches_conformance() {
    let s = seeded();
    let l = fs::list(&s.repo, true, Sort::Name).unwrap();
    assert!(!l.capped);
    assert_eq!(l.total, 21);
    let f = |name: &str, size: u64| {
        json!({ "name": name, "isDir": false, "ignored": false, "size": size, "symlink": false })
    };
    let d = |name: &str, ignored: bool, symlink: bool| {
        json!({ "name": name, "isDir": true, "ignored": ignored, "size": null, "symlink": symlink })
    };
    assert_eq!(
        rows(&l),
        vec![
            d(".config", false, false),
            d("build", true, false),
            d("link-to-src", false, true),
            d("src", false, false),
            f(".gitignore", 13),
            f(".hidden", 12),
            f("alpha.txt", 6),
            f("Beta.txt", 5),
            json!({ "name": "broken-link", "isDir": false, "ignored": false, "size": null, "symlink": true }),
            f("café.txt", 7),
            f("data.bin", 12),
            json!({ "name": "debug.log", "isDir": false, "ignored": true, "size": 14, "symlink": false }),
            f("empty.txt", 0),
            f("latin1.txt", 5),
            json!({ "name": "link-to-readme", "isDir": false, "ignored": false, "size": 26, "symlink": true }),
            f("new.txt", 10),
            f("notes with spaces.txt", 7),
            f("README.md", 26),
            f("staged.txt", 7),
            f("utf8.txt", 35),
            f("zeta.txt", 5),
        ]
    );
    for e in &l.entries {
        assert_eq!(e.mtime.is_some(), e.name != "broken-link", "mtime of {}", e.name);
    }
}

/// A jj-adopted checkout lists like a git one: `.jj` is dropped by name next
/// to `.git`, and the ordinary entries beside them are untouched.
#[test]
fn list_drops_jj_store_like_git() {
    let t = TempDir::new("list-jj");
    std::fs::create_dir_all(t.join(".git")).unwrap();
    std::fs::create_dir_all(t.join(".jj/repo/op_heads/heads")).unwrap();
    std::fs::write(t.join(".jj/repo/op_heads/heads/x"), "").unwrap();
    std::fs::create_dir_all(t.join("src")).unwrap();
    std::fs::write(t.join("README.md"), "x").unwrap();
    let l = fs::list(t.path(), true, Sort::Name).unwrap();
    assert_eq!(names(&l), ["src", "README.md"]);
    assert_eq!(l.total, 2);
}

/// The wire shape is the app's: `{ entries: [{name, isDir, ignored, size,
/// mtime, symlink}], capped, total }`.
#[test]
fn listing_serializes_to_the_fs_list_shape() {
    let l = fs::Listing {
        entries: vec![Entry {
            name: "a".into(),
            is_dir: false,
            ignored: true,
            size: Some(3),
            mtime: None,
            symlink: false,
        }],
        capped: false,
        total: 1,
    };
    assert_eq!(
        serde_json::to_value(&l).unwrap(),
        json!({
            "entries": [{ "name": "a", "isDir": false, "ignored": true, "size": 3, "mtime": null, "symlink": false }],
            "capped": false,
            "total": 1,
        })
    );
}

/// Hiding ignored entries drops them before counting, and what's left is all
/// flagged not-ignored.
#[test]
fn list_hide_ignored_drops_before_the_count() {
    let s = seeded();
    let l = fs::list(&s.repo, false, Sort::Name).unwrap();
    assert_eq!(l.total, 19);
    let n = names(&l);
    assert!(!n.contains(&"build") && !n.contains(&"debug.log"), "{n:?}");
    assert!(l.entries.iter().all(|e| !e.ignored));
}

/// Symlinks are stat-followed for isDir/size but keep `symlink: true`, and
/// listing through a directory link shows the target's children.
#[test]
fn list_follows_symlinks_for_metadata() {
    let s = seeded();
    let l = fs::list(&s.repo, true, Sort::Name).unwrap();
    assert!(entry(&l, "link-to-src").is_dir && entry(&l, "link-to-src").symlink);
    assert_eq!(entry(&l, "link-to-readme").size, Some(26));
    assert_eq!(entry(&l, "broken-link").mtime, None);
    let through = fs::list(&s.repo.join("link-to-src"), true, Sort::Name).unwrap();
    assert_eq!(names(&through), ["nested", "lib.rs", "main.rs"]);
}

#[test]
fn list_sort_type_matches_conformance() {
    let s = seeded();
    let l = fs::list(&s.repo, true, Sort::Type).unwrap();
    assert_eq!(
        names(&l),
        [
            ".config", "build", "link-to-src", "src",
            ".gitignore", ".hidden", "broken-link", "link-to-readme",
            "data.bin", "debug.log", "README.md",
            "alpha.txt", "Beta.txt", "café.txt", "empty.txt", "latin1.txt",
            "new.txt", "notes with spaces.txt", "staged.txt", "utf8.txt", "zeta.txt",
        ]
    );
}

#[test]
fn list_sort_mtime_matches_conformance() {
    let t = TempDir::new("mtime");
    sh(
        t.path(),
        "mkdir d-old d-new && touch old new mid tie-b tie-a && \
         touch -t 202001010000 old d-old && touch -t 202201010000 mid tie-a tie-b && \
         touch -t 202401010000 new d-new",
    );
    let l = fs::list(t.path(), true, Sort::Mtime).unwrap();
    assert_eq!(names(&l), ["d-new", "d-old", "new", "mid", "tie-a", "tie-b", "old"]);
    assert_eq!(entry(&l, "old").mtime, Some(1577836800));
}

/// Past 500 entries the listing is cut and `capped` set; `total` is the
/// pre-cap count, and the order is plain string order, not natural order.
#[test]
fn list_cap_matches_conformance() {
    let t = TempDir::new("cap");
    for i in 0..600 {
        std::fs::write(t.join(&format!("f{i}")), "").unwrap();
    }
    let l = fs::list(t.path(), true, Sort::Name).unwrap();
    assert!(l.capped);
    assert_eq!(l.total, 600);
    assert_eq!(l.entries.len(), fs::LIST_CAP);
    assert_eq!(names(&l)[..4], ["f0", "f1", "f10", "f100"]);
}

/// Hide-ignored filtering happens before the cap, so a huge ignored
/// directory can't crowd real entries out of the window.
#[test]
fn list_hide_ignored_filters_before_the_cap() {
    let t = TempDir::new("cap-ignored");
    std::fs::create_dir(t.join(".git")).unwrap();
    std::fs::write(t.join(".gitignore"), "*.o\n").unwrap();
    for i in 0..600 {
        std::fs::write(t.join(&format!("a{i:03}.o")), "").unwrap();
    }
    std::fs::write(t.join("z-real.rs"), "").unwrap();
    let l = fs::list(t.path(), false, Sort::Name).unwrap();
    assert!(!l.capped);
    assert_eq!(l.total, 2, "{:?}", names(&l));
    assert_eq!(names(&l), [".gitignore", "z-real.rs"]);
}

/// A missing directory keeps the OS's text (the local arm's), typed NotFound.
#[test]
fn list_missing_dir_is_not_found() {
    let s = seeded();
    let e = fs::list(&s.repo.join("nope"), true, Sort::Name).unwrap_err();
    assert!(matches!(e, CoreError::NotFound(_)), "{e:?}");
    assert_eq!(e.to_string(), "No such file or directory (os error 2)");
}

#[test]
fn list_of_a_file_is_not_a_directory() {
    let s = seeded();
    let e = fs::list(&s.repo.join("README.md"), true, Sort::Name).unwrap_err();
    assert!(matches!(e, CoreError::NotADirectory(_)), "{e:?}");
    assert_eq!(e.to_string(), "Not a directory (os error 20)");
}

#[test]
fn sort_parse_reads_the_wire_spelling() {
    assert_eq!(Sort::parse(None), Sort::Name);
    assert_eq!(Sort::parse(Some("name")), Sort::Name);
    assert_eq!(Sort::parse(Some("mtime")), Sort::Mtime);
    assert_eq!(Sort::parse(Some("type")), Sort::Type);
    assert_eq!(Sort::parse(Some("bogus")), Sort::Name);
}

// --- sort_entries (ported from src-tauri's fs_list_tests) ------------------------

#[test]
fn default_sort_is_dirs_first_then_name() {
    let mut e = vec![file("b.txt", None), dir("zeta"), file("A.txt", None), dir("alpha")];
    fs::sort_entries(&mut e, Sort::Name);
    assert_eq!(e.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["alpha", "zeta", "A.txt", "b.txt"]);
}

#[test]
fn mtime_sort_puts_unstamped_last() {
    let mut e = vec![
        file("old.txt", Some(100)),
        file("new.txt", Some(300)),
        file("mid.txt", Some(200)),
        file("unstamped.txt", None),
    ];
    fs::sort_entries(&mut e, Sort::Mtime);
    assert_eq!(
        e.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
        ["new.txt", "mid.txt", "old.txt", "unstamped.txt"]
    );
}

#[test]
fn type_sort_groups_by_extension_dirs_still_first() {
    let mut e = vec![
        file("main.rs", None),
        file("readme.md", None),
        file("lib.RS", None),
        file("Makefile", None),
        dir("src"),
    ];
    fs::sort_entries(&mut e, Sort::Type);
    assert_eq!(
        e.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
        ["src", "Makefile", "readme.md", "lib.RS", "main.rs"]
    );
}

// --- gitignore matching (ported from src-tauri's fs_list_tests) -------------------

#[test]
fn gitignore_chain_and_negation() {
    let t = TempDir::new("ignore");
    std::fs::create_dir(t.join(".git")).unwrap();
    std::fs::write(t.join(".gitignore"), "build/\n*.log\n!keep.log\n").unwrap();
    std::fs::create_dir(t.join("sub")).unwrap();
    std::fs::write(t.join("sub/.gitignore"), "secret.txt\n").unwrap();

    let ig = fs::git_ignored(t.path(), [(true, "build"), (false, "app.log"), (false, "keep.log"), (true, "src")]);
    assert!(ig.contains("build"));
    assert!(ig.contains("app.log"));
    assert!(!ig.contains("keep.log"), "negation wins");
    assert!(!ig.contains("src"));

    let ig = fs::git_ignored(&t.join("sub"), [(false, "secret.txt"), (false, "sub.log"), (false, "ok.rs")]);
    assert!(ig.contains("secret.txt"));
    assert!(ig.contains("sub.log"), "root patterns apply below");
    assert!(!ig.contains("ok.rs"));
}

/// Outside a repo nothing is ignored, like check-ignore's exit 128.
#[test]
fn gitignore_outside_a_repo_ignores_nothing() {
    let t = TempDir::new("ignore-norepo");
    std::fs::write(t.join(".gitignore"), "*.log\n").unwrap();
    assert!(fs::git_ignored(t.path(), [(false, "app.log")]).is_empty());
}

/// `.git/info/exclude` applies, and doesn't trip the ignore crate's
/// under-the-root assert (the regression that hung fs_list forever).
#[test]
fn info_exclude_matches_without_panicking() {
    let t = TempDir::new("ignore-exclude");
    std::fs::create_dir_all(t.join(".git/info")).unwrap();
    std::fs::write(t.join(".git/info/exclude"), "scratch/\n").unwrap();
    std::fs::write(t.join(".gitignore"), "*.log\n").unwrap();
    let ig = fs::git_ignored(t.path(), [(true, "scratch"), (false, "app.log"), (true, "src")]);
    assert!(ig.contains("scratch"));
    assert!(ig.contains("app.log"));
    assert!(!ig.contains("src"));
}

/// An entry under an ignored directory is ignored too.
#[test]
fn gitignore_propagates_from_an_ignored_parent() {
    let t = TempDir::new("ignore-parent");
    std::fs::create_dir(t.join(".git")).unwrap();
    std::fs::write(t.join(".gitignore"), "build/\n").unwrap();
    std::fs::create_dir_all(t.join("build/deep")).unwrap();
    let ig = fs::git_ignored(&t.join("build"), [(true, "deep"), (false, "out.txt")]);
    assert!(ig.contains("deep") && ig.contains("out.txt"), "{ig:?}");
}

/// An edit to a .gitignore takes effect on the next call, no restart.
#[test]
fn gitignore_reloads_when_the_file_changes() {
    let t = TempDir::new("ignore-reload");
    std::fs::create_dir(t.join(".git")).unwrap();
    let gi = t.join(".gitignore");
    std::fs::write(&gi, "*.tmp\n").unwrap();
    assert!(fs::git_ignored(t.path(), [(false, "a.tmp")]).contains("a.tmp"));

    std::fs::write(&gi, "*.bak\n").unwrap();
    let f = std::fs::OpenOptions::new().write(true).open(&gi).unwrap();
    f.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5)).unwrap();
    let ig = fs::git_ignored(t.path(), [(false, "a.tmp"), (false, "b.bak")]);
    assert!(!ig.contains("a.tmp"), "old rule gone after reload");
    assert!(ig.contains("b.bak"), "new rule live without restart");
}

// --- stat and hashes -----------------------------------------------------------------

#[test]
fn stat_reads_files_dirs_and_links_like_a_listing_row() {
    let s = seeded();
    let r = fs::stat(&s.repo.join("README.md")).unwrap();
    assert_eq!((r.is_dir, r.size, r.symlink), (false, Some(26), false));
    assert!(r.mtime.is_some());

    let d = fs::stat(&s.repo.join("src")).unwrap();
    assert!(d.is_dir && d.size.is_none() && d.mtime.is_some() && !d.symlink);

    let l = fs::stat(&s.repo.join("link-to-src")).unwrap();
    assert!(l.is_dir && l.symlink);

    let b = fs::stat(&s.repo.join("broken-link")).unwrap();
    assert_eq!((b.is_dir, b.size, b.mtime, b.symlink), (false, None, None, true));

    let e = fs::stat(&s.repo.join("nope")).unwrap_err();
    assert!(matches!(e, CoreError::NotFound(_)), "{e:?}");
}

#[test]
fn stat_serializes_camel_case() {
    let st = fs::Stat { is_dir: true, size: None, mtime: Some(5), symlink: false };
    assert_eq!(
        serde_json::to_value(&st).unwrap(),
        json!({ "isDir": true, "size": null, "mtime": 5, "symlink": false })
    );
}

#[test]
fn content_hash_is_lowercase_hex_sha256() {
    assert_eq!(
        fs::content_hash(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(fs::content_hash("héllo".as_bytes()), sha256_hex("héllo".as_bytes()));
}

#[test]
fn hash_file_matches_the_hash_of_what_read_text_returned() {
    let s = seeded();
    let p = s.repo.join("utf8.txt");
    let text = fs::read_text(&p).unwrap();
    assert_eq!(fs::hash_file(&p).unwrap(), fs::content_hash(text.as_bytes()));
    assert!(matches!(fs::hash_file(&s.repo.join("src")), Err(CoreError::IsADirectory)));
    assert!(matches!(fs::hash_file(&s.repo.join("nope")), Err(CoreError::NotFound(_))));
}

// --- read ------------------------------------------------------------------------------

#[test]
fn read_text_utf8_and_empty() {
    let s = seeded();
    assert_eq!(fs::read_text(&s.repo.join("utf8.txt")).unwrap(), "héllo wörld\n日本語\n🎉 party\n");
    assert_eq!(fs::read_text(&s.repo.join("empty.txt")).unwrap(), "");
}

/// Binary and invalid-UTF-8 files are refused, not decoded lossily.
#[test]
fn read_text_refuses_non_utf8() {
    let s = seeded();
    for f in ["data.bin", "latin1.txt"] {
        let e = fs::read_text(&s.repo.join(f)).unwrap_err();
        assert_eq!(e, CoreError::NotUtf8, "{f}");
        assert_eq!(e.to_string(), "not a UTF-8 text file");
    }
}

#[test]
fn read_text_refuses_a_directory_and_a_missing_path() {
    let s = seeded();
    let e = fs::read_text(&s.repo.join("src")).unwrap_err();
    assert_eq!(e, CoreError::IsADirectory);
    assert_eq!(e.to_string(), "path is a directory");
    let e = fs::read_text(&s.repo.join("nope.txt")).unwrap_err();
    assert!(matches!(e, CoreError::NotFound(_)), "{e:?}");
    assert_eq!(e.to_string(), "No such file or directory (os error 2)");
}

/// The 12 MiB cap is checked against the size, before any bytes are read.
#[test]
fn read_text_too_large() {
    let t = TempDir::new("big");
    let p = t.join("big.txt");
    let f = std::fs::File::create(&p).unwrap();
    f.set_len(13_000_000).unwrap();
    let e = fs::read_text(&p).unwrap_err();
    assert_eq!(e, CoreError::TooLarge(13_000_000));
    assert_eq!(e.to_string(), "file too large (13000000 bytes)");
}

#[test]
fn read_bytes_is_byte_exact() {
    let s = seeded();
    assert_eq!(fs::read_bytes(&s.repo.join("data.bin")).unwrap(), b"\x00\x01\x02\xff\xfeneedle\x00");

    let t = TempDir::new("blob");
    let blob: Vec<u8> = (0..1_500_000u32).map(|i| (i.wrapping_mul(2654435761) >> 13) as u8).collect();
    std::fs::write(t.join("blob.bin"), &blob).unwrap();
    let got = fs::read_bytes(&t.join("blob.bin")).unwrap();
    assert_eq!(got.len(), 1_500_000);
    assert_eq!(sha256_hex(&got), sha256_hex(&blob));
}

#[test]
fn read_bytes_refuses_directories_and_files_over_20_mib() {
    let s = seeded();
    assert_eq!(fs::read_bytes(&s.repo.join("src")).unwrap_err(), CoreError::IsADirectory);
    let t = TempDir::new("huge");
    let p = t.join("huge.bin");
    std::fs::File::create(&p).unwrap().set_len(fs::READ_BYTES_MAX + 1).unwrap();
    assert_eq!(fs::read_bytes(&p).unwrap_err(), CoreError::TooLarge(fs::READ_BYTES_MAX + 1));
}

// --- write -----------------------------------------------------------------------------

#[test]
fn write_roundtrips_utf8_and_returns_the_new_hash() {
    let t = TempDir::new("w-utf8");
    let p = t.join("f.txt");
    std::fs::write(&p, "").unwrap();
    let text = "ünïcödé ✓\r\nline two\n\tτab 🎉\n";
    let w = fs::write_text(&p, text, None).unwrap();
    assert_eq!(std::fs::read(&p).unwrap(), text.as_bytes());
    assert_eq!(w.hash, sha256_hex(text.as_bytes()));
    assert_eq!(fs::read_text(&p).unwrap(), text);
}

/// A >1 MB save lands byte-exact before the call returns (legacy SSH could
/// report success and keep only a prefix).
#[test]
fn write_large_is_exact_on_return() {
    let t = TempDir::new("w-large");
    let p = t.join("big.txt");
    std::fs::write(&p, "").unwrap();
    let text: String = (0..40_000).map(|i| format!("line {i:05} — ✓ mixed ascii and ünicode\n")).collect();
    assert!(text.len() > 1_500_000);
    fs::write_text(&p, &text, None).unwrap();
    assert_eq!(sha256_hex(&std::fs::read(&p).unwrap()), sha256_hex(text.as_bytes()));
}

/// Saves truncate: shorter contents replace the file entirely, and an empty
/// save empties it (legacy SSH kept the old tail).
#[test]
fn write_truncates() {
    let t = TempDir::new("w-trunc");
    let p = t.join("f.txt");
    std::fs::write(&p, "a much longer original body").unwrap();
    fs::write_text(&p, "short", None).unwrap();
    assert_eq!(read(&p), "short");
    fs::write_text(&p, "", None).unwrap();
    assert_eq!(std::fs::read(&p).unwrap(), b"");
}

/// A file the user may write but not read (mode 0200) still saves when no
/// base hash asks for a comparison, as the old `std::fs::write` arm did.
#[test]
fn write_without_a_base_hash_saves_a_write_only_file() {
    let t = TempDir::new("w-wronly");
    let p = t.join("drop.txt");
    std::fs::write(&p, "old").unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o200)).unwrap();
    let r = fs::write_text(&p, "new", None);
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(r.unwrap().hash, sha256_hex(b"new"));
    assert_eq!(read(&p), "new");
}

/// Autosave never creates files, and never clobbers a directory.
#[test]
fn write_refuses_missing_paths_and_directories() {
    let t = TempDir::new("w-refuse");
    let p = t.join("new.txt");
    let e = fs::write_text(&p, "x", None).unwrap_err();
    assert!(matches!(e, CoreError::NotFound(_)), "{e:?}");
    assert!(!p.exists(), "a refused save created the file");
    let e = fs::write_text(t.path(), "x", None).unwrap_err();
    assert_eq!(e, CoreError::IsADirectory);
    assert_eq!(e.to_string(), "path is a directory");
}

/// With the base hash the editor loaded, a save over an unchanged file lands.
#[test]
fn write_with_a_current_base_hash_saves() {
    let t = TempDir::new("w-base-ok");
    let p = t.join("f.txt");
    std::fs::write(&p, "loaded\n").unwrap();
    let base = fs::content_hash(b"loaded\n");
    let w = fs::write_text(&p, "edited\n", Some(&base)).unwrap();
    assert_eq!(read(&p), "edited\n");
    // The returned hash is the base for the next save, which must land too.
    fs::write_text(&p, "edited again\n", Some(&w.hash)).unwrap();
    assert_eq!(read(&p), "edited again\n");
}

/// The file changed underneath the editor: the save is refused as a
/// conflict carrying the hash of what's on disk, and nothing is overwritten
/// (plan §3, T5.5).
#[test]
fn write_with_a_stale_base_hash_is_a_conflict_and_changes_nothing() {
    let t = TempDir::new("w-base-stale");
    let p = t.join("f.txt");
    std::fs::write(&p, "loaded\n").unwrap();
    let base = fs::content_hash(b"loaded\n");
    std::fs::write(&p, "changed by someone else\n").unwrap();
    let e = fs::write_text(&p, "mine\n", Some(&base)).unwrap_err();
    assert_eq!(
        e,
        CoreError::Conflict { current_hash: sha256_hex(b"changed by someone else\n") }
    );
    assert!(e.to_string().starts_with("conflict:"), "{e}");
    assert_eq!(read(&p), "changed by someone else\n");
}

/// A base hash doesn't turn a save into a create: a file deleted underneath
/// is still NotFound, and stays deleted.
#[test]
fn write_with_a_base_hash_over_a_deleted_file_is_not_found() {
    let t = TempDir::new("w-base-gone");
    let p = t.join("f.txt");
    let e = fs::write_text(&p, "mine\n", Some(&fs::content_hash(b"x"))).unwrap_err();
    assert!(matches!(e, CoreError::NotFound(_)), "{e:?}");
    assert!(!p.exists());
}

/// Saving through a symlink writes the target and leaves the link a link;
/// the file keeps its permissions (an atomic replace would lose both).
#[test]
fn write_goes_through_symlinks_and_keeps_the_mode() {
    let t = TempDir::new("w-link");
    let target = t.join("script.sh");
    std::fs::write(&target, "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
    let link = t.join("link.sh");
    symlink(&target, &link).unwrap();

    fs::write_text(&link, "#!/bin/sh\necho hi\n", None).unwrap();
    assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
    assert_eq!(read(&target), "#!/bin/sh\necho hi\n");
    assert_eq!(std::fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o755);
}

// --- create ---------------------------------------------------------------------------

#[test]
fn create_file_and_dir() {
    let t = TempDir::new("create");
    fs::create(&t.join("a.txt"), false).unwrap();
    fs::create(&t.join("sub"), true).unwrap();
    assert_eq!(std::fs::metadata(t.join("a.txt")).unwrap().len(), 0);
    assert!(t.join("sub").is_dir());
}

/// Create never clobbers: an existing name is `exists:`, whatever its kind.
#[test]
fn create_existing_refused() {
    let t = TempDir::new("create-exists");
    std::fs::write(t.join("a.txt"), "keep").unwrap();
    std::fs::create_dir(t.join("sub")).unwrap();
    let e = fs::create(&t.join("a.txt"), false).unwrap_err();
    assert_eq!(e, CoreError::Exists("a.txt".into()));
    assert_eq!(e.to_string(), r#"exists: "a.txt" already exists"#);
    let e = fs::create(&t.join("sub"), false).unwrap_err();
    assert_eq!(e.to_string(), r#"exists: "sub" already exists"#);
    assert_eq!(read(&t.join("a.txt")), "keep");
}

#[test]
fn create_refuses_bad_names_and_missing_parents() {
    let t = TempDir::new("create-bad");
    let e = fs::create(&t.join(".."), true).unwrap_err();
    assert_eq!(e, CoreError::InvalidName);
    assert_eq!(e.to_string(), "invalid name");
    let e = fs::create(&t.join("no/such/parent.txt"), false).unwrap_err();
    assert_eq!(e, CoreError::NoParent);
    assert_eq!(e.to_string(), "parent directory does not exist");
}

/// The tree's New drawing (excali-rust ex-603, ui/src/newDrawing.js) is a
/// create, which never clobbers, then a save of the empty scene against the
/// empty file's hash: on this path the scene lands, and a file that gained
/// content between the two calls is a conflict, never overwritten.
#[test]
fn a_new_drawing_is_a_create_then_a_save_against_the_empty_hash() {
    let t = TempDir::new("create-drawing");
    let p = t.join("flow.excalidraw");
    let scene = "{\n  \"type\": \"excalidraw\",\n  \"elements\": []\n}";
    fs::create(&p, false).unwrap();
    let w = fs::write_text(&p, scene, Some(&sha256_hex(b""))).unwrap();
    assert_eq!(w.hash, sha256_hex(scene.as_bytes()));
    assert_eq!(read(&p), scene);

    let raced = t.join("raced.excalidraw");
    fs::create(&raced, false).unwrap();
    std::fs::write(&raced, "theirs").unwrap();
    let e = fs::write_text(&raced, scene, Some(&sha256_hex(b""))).unwrap_err();
    assert!(e.to_string().starts_with("conflict:"), "{e}");
    assert_eq!(read(&raced), "theirs");

    let e = fs::create(&p, false).unwrap_err();
    assert_eq!(e, CoreError::Exists("flow.excalidraw".into()));
    assert_eq!(read(&p), scene);
}

// --- rename -------------------------------------------------------------------------------

#[test]
fn rename_simple_returns_the_destination() {
    let t = TempDir::new("mv");
    std::fs::write(t.join("a.txt"), "one").unwrap();
    std::fs::create_dir(t.join("d")).unwrap();
    let got = fs::rename(&t.join("a.txt"), &t.join("d/b.txt"), OnConflict::Refuse, &no_discard).unwrap();
    assert_eq!(got, t.join("d/b.txt"));
    assert!(!t.join("a.txt").exists());
    assert_eq!(read(&t.join("d/b.txt")), "one");
}

/// A taken destination is refused with `exists:`; both files stay put.
#[test]
fn rename_conflict_refused() {
    let t = TempDir::new("mv-conflict");
    std::fs::write(t.join("a.txt"), "src").unwrap();
    std::fs::write(t.join("b.txt"), "dst").unwrap();
    let e = fs::rename(&t.join("a.txt"), &t.join("b.txt"), OnConflict::Refuse, &no_discard).unwrap_err();
    assert_eq!(e.to_string(), r#"exists: "b.txt" already exists"#);
    assert_eq!(read(&t.join("a.txt")), "src");
    assert_eq!(read(&t.join("b.txt")), "dst");
}

/// Overwrite discards the target exactly once, through the caller's step,
/// then moves the source into its place.
#[test]
fn rename_overwrite_file_discards_the_target_once() {
    let t = TempDir::new("mv-over");
    std::fs::write(t.join("a.txt"), "src").unwrap();
    std::fs::write(t.join("b.txt"), "dst").unwrap();
    let rec = Recorder::new();
    let got = fs::rename(&t.join("a.txt"), &t.join("b.txt"), OnConflict::Overwrite, &|p| rec.discard(p)).unwrap();
    assert_eq!(got, t.join("b.txt"));
    assert_eq!(rec.calls(), [t.join("b.txt")]);
    assert_eq!(sh(t.path(), "ls -A"), "b.txt\n");
    assert_eq!(read(&t.join("b.txt")), "src");
}

/// Overwriting a non-empty directory replaces it wholesale; nothing merges.
#[test]
fn rename_overwrite_dir_replaces_wholesale() {
    let t = TempDir::new("mv-over-dir");
    sh(t.path(), "mkdir -p s d/inner && printf new > s/only-src && printf old > d/inner/only-dst");
    let rec = Recorder::new();
    let got = fs::rename(&t.join("s"), &t.join("d"), OnConflict::Overwrite, &|p| rec.discard(p)).unwrap();
    assert_eq!(got, t.join("d"));
    assert_eq!(sh(t.path(), "find . | sort"), ".\n./d\n./d/only-src\n");
}

/// A discard that fails stops the rename: the source stays where it was.
#[test]
fn rename_overwrite_stops_when_the_discard_fails() {
    let t = TempDir::new("mv-over-fail");
    std::fs::write(t.join("a.txt"), "src").unwrap();
    std::fs::write(t.join("b.txt"), "dst").unwrap();
    let e = fs::rename(&t.join("a.txt"), &t.join("b.txt"), OnConflict::Overwrite, &|_| {
        Err(CoreError::Refused("nope".into()))
    })
    .unwrap_err();
    assert_eq!(e, CoreError::Refused("nope".into()));
    assert_eq!(read(&t.join("a.txt")), "src");
    assert_eq!(read(&t.join("b.txt")), "dst");
}

/// keep-both picks the first free "name N" sibling: before the extension
/// for files, at the end for directories and extensionless names, after the
/// whole name for dotfiles.
#[test]
fn rename_keep_both_matches_conformance() {
    let t = TempDir::new("mv-keep");
    sh(
        t.path(),
        "mkdir -p src && cd src && printf 1 > r1 && printf 2 > r2 && printf 3 > env && mkdir d1 && \
         cd .. && printf taken > report.txt && printf taken > .env && mkdir docs",
    );
    let kb = |from: &str, to: &str| {
        fs::rename(&t.join(&format!("src/{from}")), &t.join(to), OnConflict::KeepBoth, &no_discard).unwrap()
    };
    assert_eq!(kb("r1", "report.txt"), t.join("report 2.txt"));
    assert_eq!(kb("r2", "report.txt"), t.join("report 3.txt"));
    assert_eq!(kb("env", ".env"), t.join(".env 2"));
    assert_eq!(kb("d1", "docs"), t.join("docs 2"));
    assert_eq!(read(&t.join("report.txt")), "taken");
    assert_eq!(read(&t.join("report 3.txt")), "2");
}

/// A free destination is used as-is whatever the conflict option.
#[test]
fn rename_to_a_free_name_ignores_the_conflict_option() {
    let t = TempDir::new("mv-free");
    std::fs::write(t.join("a"), "x").unwrap();
    let got = fs::rename(&t.join("a"), &t.join("b"), OnConflict::KeepBoth, &no_discard).unwrap();
    assert_eq!(got, t.join("b"));
    std::fs::write(t.join("c"), "y").unwrap();
    let got = fs::rename(&t.join("c"), &t.join("d"), OnConflict::Overwrite, &no_discard).unwrap();
    assert_eq!(got, t.join("d"));
}

/// A case-only rename (Foo.txt to foo.txt) is a rename of the same entry,
/// never a conflict: on a case-insensitive volume (APFS's default) `to`
/// resolves to the source itself. Neither option may discard anything, or
/// the source goes with it.
#[test]
fn rename_case_only_is_not_a_conflict() {
    for on_conflict in [OnConflict::Refuse, OnConflict::Overwrite, OnConflict::KeepBoth] {
        let t = TempDir::new("mv-case");
        std::fs::write(t.join("Foo.txt"), "keep").unwrap();
        sh(t.path(), "mkdir Dir && printf in > Dir/f");
        let got = fs::rename(&t.join("Foo.txt"), &t.join("foo.txt"), on_conflict, &no_discard).unwrap();
        assert_eq!(got, t.join("foo.txt"), "{on_conflict:?}");
        let got = fs::rename(&t.join("Dir"), &t.join("dir"), on_conflict, &no_discard).unwrap();
        assert_eq!(got, t.join("dir"), "{on_conflict:?}");
        assert_eq!(sh(t.path(), "ls -A"), "dir\nfoo.txt\n", "{on_conflict:?}");
        assert_eq!(read(&t.join("foo.txt")), "keep");
        assert_eq!(read(&t.join("dir/f")), "in");
    }
}

/// Renaming an entry onto its own path is a no-op that succeeds and never
/// discards the source.
#[test]
fn rename_onto_itself_keeps_the_source() {
    for on_conflict in [OnConflict::Refuse, OnConflict::Overwrite, OnConflict::KeepBoth] {
        let t = TempDir::new("mv-self");
        std::fs::write(t.join("a.txt"), "keep").unwrap();
        let got = fs::rename(&t.join("a.txt"), &t.join("a.txt"), on_conflict, &no_discard).unwrap();
        assert_eq!(got, t.join("a.txt"), "{on_conflict:?}");
        assert_eq!(read(&t.join("a.txt")), "keep");
    }
}

/// A second hard link to the source is a different entry: the conflict
/// rules apply to it as to any taken name.
#[test]
fn rename_onto_a_hard_link_of_the_source_is_a_conflict() {
    let t = TempDir::new("mv-hardlink");
    std::fs::write(t.join("a"), "same").unwrap();
    std::fs::hard_link(t.join("a"), t.join("b")).unwrap();
    let e = fs::rename(&t.join("a"), &t.join("b"), OnConflict::Refuse, &no_discard).unwrap_err();
    assert_eq!(e, CoreError::Exists("b".into()));
    assert_eq!(sh(t.path(), "ls -A"), "a\nb\n");
}

/// Overwriting a directory that holds the source would discard the source
/// with it: refused, with nothing discarded.
#[test]
fn rename_overwrite_refuses_a_target_that_contains_the_source() {
    let t = TempDir::new("mv-over-parent");
    sh(t.path(), "mkdir -p d/sub && printf keep > d/sub/f");
    let e = fs::rename(&t.join("d/sub"), &t.join("d"), OnConflict::Overwrite, &no_discard).unwrap_err();
    assert!(matches!(e, CoreError::Refused(_)), "{e:?}");
    assert_eq!(read(&t.join("d/sub/f")), "keep");
}

/// A dangling symlink is an entry like any other (a listing shows it): it
/// can be renamed, and it moves as the link.
#[test]
fn rename_moves_a_dangling_symlink() {
    let t = TempDir::new("mv-dangling");
    symlink("nowhere", t.join("link")).unwrap();
    let got = fs::rename(&t.join("link"), &t.join("moved"), OnConflict::Refuse, &no_discard).unwrap();
    assert_eq!(got, t.join("moved"));
    assert_eq!(std::fs::read_link(t.join("moved")).unwrap(), PathBuf::from("nowhere"));
    assert!(std::fs::symlink_metadata(t.join("link")).is_err());
}

/// A dangling symlink at the destination takes the name: Refuse is `Exists`
/// and leaves the link, and keep-both steps past it.
#[test]
fn rename_onto_a_dangling_symlink_is_a_conflict() {
    let t = TempDir::new("mv-onto-dangling");
    std::fs::write(t.join("a.txt"), "src").unwrap();
    symlink("nowhere", t.join("b.txt")).unwrap();
    symlink("nowhere", t.join("b 2.txt")).unwrap();
    let e = fs::rename(&t.join("a.txt"), &t.join("b.txt"), OnConflict::Refuse, &no_discard).unwrap_err();
    assert_eq!(e, CoreError::Exists("b.txt".into()));
    assert_eq!(std::fs::read_link(t.join("b.txt")).unwrap(), PathBuf::from("nowhere"));
    assert_eq!(read(&t.join("a.txt")), "src");
    let got = fs::rename(&t.join("a.txt"), &t.join("b.txt"), OnConflict::KeepBoth, &no_discard).unwrap();
    assert_eq!(got, t.join("b 3.txt"));
    assert_eq!(std::fs::read_link(t.join("b 2.txt")).unwrap(), PathBuf::from("nowhere"));
}

#[test]
fn rename_missing_source() {
    let t = TempDir::new("mv-ghost");
    let e = fs::rename(&t.join("ghost"), &t.join("b"), OnConflict::Refuse, &no_discard).unwrap_err();
    assert_eq!(e, CoreError::SourceGone);
    assert_eq!(e.to_string(), "source no longer exists");
}

#[test]
fn rename_refuses_bad_names_and_missing_parents() {
    let t = TempDir::new("mv-bad");
    std::fs::write(t.join("a"), "x").unwrap();
    let e = fs::rename(&t.join("a"), &t.join("sub/.."), OnConflict::Refuse, &no_discard).unwrap_err();
    assert_eq!(e, CoreError::InvalidName);
    let e = fs::rename(&t.join("a"), &t.join("no/where"), OnConflict::Refuse, &no_discard).unwrap_err();
    assert_eq!(e, CoreError::NoParent);
    assert!(t.join("a").exists());
}

#[test]
fn keep_both_name_suffixes() {
    assert_eq!(fs::keep_both_name("report.txt", false, 2), "report 2.txt");
    assert_eq!(fs::keep_both_name("archive.tar.gz", false, 3), "archive.tar 3.gz");
    assert_eq!(fs::keep_both_name("Makefile", false, 2), "Makefile 2");
    assert_eq!(fs::keep_both_name(".env", false, 2), ".env 2");
    assert_eq!(fs::keep_both_name("v1.2", true, 2), "v1.2 2");
    assert_eq!(fs::keep_both_name("src", true, 4), "src 4");
}

// --- remove (the server's trash) ------------------------------------------------------

/// A permanent recursive delete: files and non-empty directories both go.
#[test]
fn remove_file_and_dir() {
    let t = TempDir::new("rm");
    sh(t.path(), "printf x > f && mkdir -p d/e && printf y > d/e/g && printf k > keep");
    let home = t.path();
    fs::remove(&t.join("f").to_string_lossy(), home).unwrap();
    fs::remove(&t.join("d").to_string_lossy(), home).unwrap();
    assert_eq!(sh(t.path(), "ls -A"), "keep\n");
}

/// A path that is already gone succeeds (`rm -rf` semantics), so a retried
/// delete is harmless.
#[test]
fn remove_missing_path_succeeds() {
    let t = TempDir::new("rm-ghost");
    fs::remove(&t.join("ghost").to_string_lossy(), t.path()).unwrap();
}

/// A symlink goes as the link; its target survives.
#[test]
fn remove_a_symlink_keeps_its_target() {
    let t = TempDir::new("rm-link");
    sh(t.path(), "mkdir -p real && printf k > real/kept && ln -s real link");
    fs::remove(&t.join("link").to_string_lossy(), t.path()).unwrap();
    assert!(std::fs::symlink_metadata(t.join("link")).is_err());
    assert_eq!(read(&t.join("real/kept")), "k");
}

/// `~/…` is relative to the given home, never the process's.
#[test]
fn remove_expands_tilde_against_the_given_home() {
    let t = TempDir::new("rm-tilde");
    sh(t.path(), "mkdir -p scratch && printf x > scratch/f");
    fs::remove("~/scratch/f", t.path()).unwrap();
    assert!(!t.join("scratch/f").exists());
    assert!(t.join("scratch").is_dir());
}

/// The lexical guard, with the conformance suite's table, refuses before
/// anything is touched.
#[test]
fn remove_refuses_shallow_paths() {
    let t = TempDir::new("rm-guard");
    for (path, why) in [
        ("/", "refusing to delete a root path"),
        ("~", "refusing to delete a root path"),
        ("~/", "refusing to delete a root path"),
        ("", "refusing to delete a root path"),
        ("relative/path/x", "refusing to delete a relative path"),
        ("/home/nonexistent-conformance", "refusing to delete a top-level path"),
        ("/a/b/../../..", "refusing to delete a path that escapes its root"),
    ] {
        assert_eq!(fs::trash_refusal(path).as_deref(), Some(why), "{path}");
        let e = fs::remove(path, t.path()).unwrap_err();
        assert_eq!(e, CoreError::Refused(why.into()), "{path}");
        assert_eq!(e.to_string(), why, "{path}");
    }
}

/// A drawing is deleted under the same guard as any file (excali-rust
/// ex-603): a top-level one is refused and stays, one in a project goes.
#[test]
fn remove_guards_a_drawing_like_any_file() {
    let why = "refusing to delete a top-level path";
    assert_eq!(fs::trash_refusal("/tmp/flow.excalidraw").as_deref(), Some(why));
    assert_eq!(fs::trash_refusal("~/proj/..").as_deref(), Some("refusing to delete a top-level path"));
    let t = TempDir::new("rm-drawing");
    sh(t.path(), "mkdir -p proj && printf '{}' > proj/flow.excalidraw");
    let p = t.join("proj/flow.excalidraw");
    assert_eq!(fs::trash_refusal(&p.to_string_lossy()), None);
    fs::remove(&p.to_string_lossy(), t.path()).unwrap();
    assert!(!p.exists());
}

/// A home three or more components deep passes the depth rule, so it's
/// refused by identity: the home itself and every ancestor of it, however
/// the path is spelled (a symlinked parent included). Below it, removal
/// works as usual.
#[test]
fn remove_refuses_a_deep_home_and_its_ancestors() {
    let t = TempDir::new("rm-home");
    sh(t.path(), "mkdir -p var/lib/jenkins/proj && printf k > var/lib/jenkins/kept && ln -s var/lib alias");
    let home = t.join("var/lib/jenkins");
    let why = "refusing to delete the home directory or an ancestor of it";
    for path in [home.clone(), t.join("var/lib"), t.join("var"), t.join("alias/jenkins"), home.join("proj/..")] {
        let e = fs::remove(&path.to_string_lossy(), &home).unwrap_err();
        assert_eq!(e, CoreError::Refused(why.into()), "{}", path.display());
    }
    assert_eq!(read(&home.join("kept")), "k");
    fs::remove(&home.join("proj").to_string_lossy(), &home).unwrap();
    assert!(!home.join("proj").exists());
}

/// The depth rule applies to the real path: a symlinked parent can't make a
/// top-level path look deep. The link itself, as the final component, is
/// still removed as the link.
#[test]
fn remove_applies_the_depth_rule_through_symlinked_parents() {
    let t = TempDir::new("rm-rootlink");
    symlink("/", t.join("root")).unwrap();
    let ghost = t.join(&format!("root/hut-core-no-such-entry-{}", std::process::id()));
    let e = fs::remove(&ghost.to_string_lossy(), t.path()).unwrap_err();
    assert_eq!(e, CoreError::Refused("refusing to delete a top-level path".into()));
    fs::remove(&t.join("root").to_string_lossy(), t.path()).unwrap();
    assert!(std::fs::symlink_metadata(t.join("root")).is_err());
}

/// Ported from ssh.rs's remote_trash_guard_tests.
#[test]
fn trash_refusal_folds_dots_and_allows_deep_paths() {
    assert!(fs::trash_refusal("/home").is_some());
    assert!(fs::trash_refusal("/home/user").is_some(), "2 deep under /");
    assert!(fs::trash_refusal("/home/user/proj/../..").is_some(), ".. folds shallow");
    assert!(fs::trash_refusal("/home/user/x/../../../..").is_some(), "escapes /");
    assert!(fs::trash_refusal("~/x/..").is_some(), "folds back to ~");
    assert!(fs::trash_refusal("/home/user/proj").is_none());
    assert!(fs::trash_refusal("/home/user/proj/file.txt").is_none());
    assert!(fs::trash_refusal("~/scratch").is_none());
    assert!(fs::trash_refusal("/home/user/a/./b").is_none());
}

// --- realpath -------------------------------------------------------------------------------

/// `~` resolves to the given home, and `..` is folded.
#[test]
fn realpath_resolves_tilde_against_home() {
    let s = seeded();
    let home = s.tmp.path();
    assert_eq!(fs::realpath("~", home).unwrap(), home);
    assert_eq!(fs::realpath("", home).unwrap(), home);
    assert_eq!(fs::realpath("~/repo/src/..", home).unwrap(), s.repo);
}

/// A relative path is relative to home (the SFTP session's cwd), and
/// symlinks resolve.
#[test]
fn realpath_resolves_relative_paths_and_symlinks() {
    let s = seeded();
    let home = s.tmp.path();
    assert_eq!(fs::realpath("repo", home).unwrap(), s.repo);
    assert_eq!(fs::realpath("~/repo/link-to-src", home).unwrap(), s.repo.join("src"));
    let abs = s.repo.join("src/../README.md");
    assert_eq!(fs::realpath(&abs.to_string_lossy(), home).unwrap(), s.repo.join("README.md"));
}

#[test]
fn realpath_of_a_missing_directory_is_not_found() {
    let t = TempDir::new("realpath-missing");
    let e = fs::realpath("~/no/such/dir", t.path()).unwrap_err();
    assert!(matches!(e, CoreError::NotFound(_)), "{e:?}");
}

// --- copy-in and upload ------------------------------------------------------------------

#[test]
fn copy_in_copies_files_and_trees() {
    let src = TempDir::new("cp-src");
    let dst = TempDir::new("cp-dst");
    sh(src.path(), "printf one > a.txt && mkdir -p tree/sub && printf two > tree/sub/b.txt");
    let got = fs::copy_in(&src.join("a.txt"), dst.path(), OnConflict::Refuse, &no_discard).unwrap();
    assert_eq!(got, dst.join("a.txt"));
    assert_eq!(read(&dst.join("a.txt")), "one");
    let got = fs::copy_in(&src.join("tree"), dst.path(), OnConflict::Refuse, &no_discard).unwrap();
    assert_eq!(got, dst.join("tree"));
    assert_eq!(read(&dst.join("tree/sub/b.txt")), "two");
    assert_eq!(read(&src.join("a.txt")), "one", "the source stays");
}

/// A linked directory arrives as a real one (what a Finder drag-copy does).
#[test]
fn copy_in_follows_symlinks() {
    let src = TempDir::new("cp-link-src");
    let dst = TempDir::new("cp-link-dst");
    sh(src.path(), "mkdir -p real && printf k > real/f && mkdir pack && ln -s ../real pack/linked");
    fs::copy_in(&src.join("pack"), dst.path(), OnConflict::Refuse, &no_discard).unwrap();
    let linked = dst.join("pack/linked");
    assert!(!std::fs::symlink_metadata(&linked).unwrap().file_type().is_symlink());
    assert_eq!(read(&linked.join("f")), "k");
}

#[test]
fn copy_in_conflicts_follow_rename_rules() {
    let src = TempDir::new("cp-c-src");
    let dst = TempDir::new("cp-c-dst");
    std::fs::write(src.join("a.txt"), "new").unwrap();
    std::fs::write(dst.join("a.txt"), "old").unwrap();

    let e = fs::copy_in(&src.join("a.txt"), dst.path(), OnConflict::Refuse, &no_discard).unwrap_err();
    assert_eq!(e, CoreError::Exists("a.txt".into()));

    let got = fs::copy_in(&src.join("a.txt"), dst.path(), OnConflict::KeepBoth, &no_discard).unwrap();
    assert_eq!(got, dst.join("a 2.txt"));
    assert_eq!(read(&dst.join("a.txt")), "old");

    let rec = Recorder::new();
    let got = fs::copy_in(&src.join("a.txt"), dst.path(), OnConflict::Overwrite, &|p| rec.discard(p)).unwrap();
    assert_eq!(got, dst.join("a.txt"));
    assert_eq!(rec.calls(), [dst.join("a.txt")]);
    assert_eq!(read(&dst.join("a.txt")), "new");
}

/// Copying a directory into itself or a descendant would recurse until the
/// path is too long: refused up front, with nothing created.
#[test]
fn copy_in_refuses_a_directory_into_itself() {
    let t = TempDir::new("cp-self");
    sh(t.path(), "mkdir -p A/sub && printf a > A/f");
    for dest in ["A", "A/sub"] {
        let e = fs::copy_in(&t.join("A"), &t.join(dest), OnConflict::KeepBoth, &no_discard).unwrap_err();
        assert!(matches!(e, CoreError::Refused(_)), "{dest}: {e:?}");
    }
    assert_eq!(sh(t.path(), "find . | sort"), ".\n./A\n./A/f\n./A/sub\n");
}

/// Copying an item into its own directory under Overwrite would discard the
/// source before copying it: refused, with nothing discarded.
#[test]
fn copy_in_overwrite_refuses_to_replace_the_source() {
    let t = TempDir::new("cp-over-self");
    sh(t.path(), "printf keep > a.txt && mkdir -p d/d && printf in > d/d/f");
    let e = fs::copy_in(&t.join("a.txt"), t.path(), OnConflict::Overwrite, &no_discard).unwrap_err();
    assert!(matches!(e, CoreError::Refused(_)), "{e:?}");
    assert_eq!(read(&t.join("a.txt")), "keep");
    let e = fs::copy_in(&t.join("d/d"), t.path(), OnConflict::Overwrite, &no_discard).unwrap_err();
    assert!(matches!(e, CoreError::Refused(_)), "{e:?}");
    assert_eq!(read(&t.join("d/d/f")), "in");
}

/// A copy that fails partway leaves nothing behind at the target.
#[test]
fn copy_in_clears_a_partial_copy() {
    let src = TempDir::new("cp-partial-src");
    let dst = TempDir::new("cp-partial-dst");
    sh(src.path(), "mkdir -p tree && printf a > tree/a && printf z > tree/z");
    std::fs::set_permissions(src.join("tree/z"), std::fs::Permissions::from_mode(0o000)).unwrap();
    let r = fs::copy_in(&src.join("tree"), dst.path(), OnConflict::Refuse, &no_discard);
    std::fs::set_permissions(src.join("tree/z"), std::fs::Permissions::from_mode(0o644)).unwrap();
    assert!(r.is_err(), "{r:?}");
    assert_eq!(sh(dst.path(), "ls -A"), "");
}

/// An Overwrite copy that fails partway loses nothing: the entry it was
/// replacing is never discarded (on the server that discard is permanent),
/// and no partial copy or scratch file is left beside it.
#[test]
fn copy_in_overwrite_that_fails_keeps_the_replaced_entry() {
    let src = TempDir::new("cp-over-fail-src");
    let dst = TempDir::new("cp-over-fail-dst");
    sh(src.path(), "mkdir -p tree && printf a > tree/a && printf z > tree/z");
    sh(dst.path(), "mkdir -p tree && printf mine > tree/keep");
    std::fs::set_permissions(src.join("tree/z"), std::fs::Permissions::from_mode(0o000)).unwrap();
    let rec = Recorder::new();
    let r = fs::copy_in(&src.join("tree"), dst.path(), OnConflict::Overwrite, &|p| rec.discard(p));
    std::fs::set_permissions(src.join("tree/z"), std::fs::Permissions::from_mode(0o644)).unwrap();
    assert!(r.is_err(), "{r:?}");
    assert_eq!(rec.calls(), Vec::<PathBuf>::new());
    assert_eq!(sh(dst.path(), "find . | sort"), ".\n./tree\n./tree/keep\n");
    assert_eq!(read(&dst.join("tree/keep")), "mine");
}

/// A dangling symlink at the target name is taken, as a listing shows it.
#[test]
fn copy_in_treats_a_dangling_symlink_target_as_taken() {
    let src = TempDir::new("cp-dangling-src");
    let dst = TempDir::new("cp-dangling-dst");
    std::fs::write(src.join("a.txt"), "new").unwrap();
    symlink("nowhere", dst.join("a.txt")).unwrap();
    let e = fs::copy_in(&src.join("a.txt"), dst.path(), OnConflict::Refuse, &no_discard).unwrap_err();
    assert_eq!(e, CoreError::Exists("a.txt".into()));
    assert_eq!(std::fs::read_link(dst.join("a.txt")).unwrap(), PathBuf::from("nowhere"));
}

#[test]
fn copy_in_missing_source() {
    let dst = TempDir::new("cp-ghost");
    let e = fs::copy_in(&dst.join("ghost"), dst.path(), OnConflict::Refuse, &no_discard).unwrap_err();
    assert_eq!(e, CoreError::SourceGone);
}

#[test]
fn upload_writes_exact_bytes_under_the_rename_rules() {
    let t = TempDir::new("up");
    let bytes: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
    let got = fs::upload(&t.join("blob.bin"), &bytes, OnConflict::Refuse, &no_discard).unwrap();
    assert_eq!(got, t.join("blob.bin"));
    assert_eq!(std::fs::read(&got).unwrap(), bytes);

    let e = fs::upload(&t.join("blob.bin"), b"x", OnConflict::Refuse, &no_discard).unwrap_err();
    assert_eq!(e, CoreError::Exists("blob.bin".into()));
    let got = fs::upload(&t.join("blob.bin"), b"x", OnConflict::KeepBoth, &no_discard).unwrap();
    assert_eq!(got, t.join("blob 2.bin"));
    assert_eq!(std::fs::read(&got).unwrap(), b"x");

    let rec = Recorder::new();
    let got = fs::upload(&t.join("blob.bin"), b"y", OnConflict::Overwrite, &|p| rec.discard(p)).unwrap();
    assert_eq!(got, t.join("blob.bin"));
    assert_eq!(rec.calls(), [t.join("blob.bin")]);
    assert_eq!(std::fs::read(&got).unwrap(), b"y");
}

/// An upload that runs out of space (plan fault row: disk full) fails
/// without losing anything: an Overwrite never discards the file it was
/// replacing, and no truncated file is left at the destination or beside
/// it, so a stat before retry sees exactly what was there before.
#[test]
fn upload_that_runs_out_of_space_keeps_the_original() {
    if let Some(dir) = std::env::var_os("HUT_CORE_FULL_DIR") {
        let dir = PathBuf::from(dir);
        let big = vec![7u8; 1 << 20];
        let rec = Recorder::new();
        let e = fs::upload(&dir.join("keep.bin"), &big, OnConflict::Overwrite, &|p| rec.discard(p)).unwrap_err();
        assert!(matches!(e, CoreError::Io(_)), "{e:?}");
        assert_eq!(rec.calls(), Vec::<PathBuf>::new());
        let e = fs::upload(&dir.join("new.bin"), &big, OnConflict::Refuse, &no_discard).unwrap_err();
        assert!(matches!(e, CoreError::Io(_)), "{e:?}");
        let e = fs::upload(&dir.join("keep.bin"), &big, OnConflict::KeepBoth, &no_discard).unwrap_err();
        assert!(matches!(e, CoreError::Io(_)), "{e:?}");
        return;
    }
    let t = TempDir::new("up-full");
    std::fs::write(t.join("keep.bin"), "original").unwrap();
    run_with_file_limit("upload_that_runs_out_of_space_keeps_the_original", t.path());
    assert_eq!(read(&t.join("keep.bin")), "original");
    assert_eq!(sh(t.path(), "ls -A"), "keep.bin\n");
}

#[test]
fn upload_refuses_bad_names_and_missing_parents() {
    let t = TempDir::new("up-bad");
    assert_eq!(
        fs::upload(&t.join("x/.."), b"x", OnConflict::Refuse, &no_discard).unwrap_err(),
        CoreError::InvalidName
    );
    assert_eq!(
        fs::upload(&t.join("no/where"), b"x", OnConflict::Refuse, &no_discard).unwrap_err(),
        CoreError::NoParent
    );
}

// --- error text ------------------------------------------------------------------------------

/// Every variant's text is what the app's local arm sent before (the
/// frontend keys on `exists:`), plus `conflict:` for the new save refusal.
#[test]
fn error_text_matches_the_local_arm() {
    let cases = [
        (CoreError::NotFound("No such file or directory (os error 2)".into()), "No such file or directory (os error 2)"),
        (CoreError::NotADirectory("Not a directory (os error 20)".into()), "Not a directory (os error 20)"),
        (CoreError::IsADirectory, "path is a directory"),
        (CoreError::TooLarge(42), "file too large (42 bytes)"),
        (CoreError::NotUtf8, "not a UTF-8 text file"),
        (CoreError::Exists("a b.txt".into()), r#"exists: "a b.txt" already exists"#),
        (CoreError::InvalidName, "invalid name"),
        (CoreError::NoParent, "parent directory does not exist"),
        (CoreError::SourceGone, "source no longer exists"),
        (CoreError::NoAvailableName, "no available name"),
        (CoreError::Refused("refusing to delete a root path".into()), "refusing to delete a root path"),
        (CoreError::BadPattern("regex parse error".into()), "bad pattern: regex parse error"),
        (CoreError::Git("fatal: not a git repository".into()), "fatal: not a git repository"),
        (CoreError::Io("Permission denied (os error 13)".into()), "Permission denied (os error 13)"),
    ];
    for (e, want) in cases {
        assert_eq!(e.to_string(), want, "{e:?}");
    }
    let c = CoreError::Conflict { current_hash: "ab".into() };
    assert!(c.to_string().starts_with("conflict:"), "{c}");
}

#[test]
fn io_errors_map_onto_variants() {
    let nf = std::io::Error::from_raw_os_error(2);
    assert_eq!(CoreError::from(nf), CoreError::NotFound("No such file or directory (os error 2)".into()));
    let nd = std::io::Error::from_raw_os_error(20);
    assert_eq!(CoreError::from(nd), CoreError::NotADirectory("Not a directory (os error 20)".into()));
    let perm = std::io::Error::from_raw_os_error(13);
    assert_eq!(CoreError::from(perm), CoreError::Io("Permission denied (os error 13)".into()));
}

// --- special files ----------------------------------------------------------------------------

/// A named pipe in `dir`, as `name`.
fn fifo(dir: &Path, name: &str) -> PathBuf {
    sh(dir, &format!("mkfifo {name}"));
    dir.join(name)
}

/// Opening a named pipe with no writer blocks forever, so the readers and
/// the hash refuse anything that isn't a regular file instead of opening it.
#[test]
fn readers_refuse_a_named_pipe_without_blocking() {
    let t = TempDir::new("fifo-read");
    let p = fifo(t.path(), "pipe");
    for (what, e) in [
        ("read_text", within("read_text", { let p = p.clone(); move || fs::read_text(&p).unwrap_err() })),
        ("read_bytes", within("read_bytes", { let p = p.clone(); move || fs::read_bytes(&p).unwrap_err() })),
        ("hash_file", within("hash_file", { let p = p.clone(); move || fs::hash_file(&p).unwrap_err() })),
    ] {
        assert_eq!(e.to_string(), "not a regular file", "{what}");
    }
}

/// A save aimed at a named pipe is refused rather than opening it (an open
/// for writing blocks until a reader appears).
#[test]
fn write_refuses_a_named_pipe_without_blocking() {
    let t = TempDir::new("fifo-write");
    let p = fifo(t.path(), "pipe");
    let e = within("write_text", move || fs::write_text(&p, "x", None).unwrap_err());
    assert_eq!(e.to_string(), "not a regular file");
}

/// Copying a named pipe, alone or inside a tree, fails instead of blocking,
/// and leaves nothing behind at the destination.
#[test]
fn copy_in_refuses_named_pipes_without_blocking() {
    let src = TempDir::new("fifo-cp-src");
    let dst = TempDir::new("fifo-cp-dst");
    sh(src.path(), "mkdir tree && printf a > tree/a.txt");
    fifo(&src.join("tree"), "pipe");
    let pipe = fifo(src.path(), "pipe");
    for from in [pipe, src.join("tree")] {
        let to = dst.path().to_path_buf();
        let e = within("copy_in", move || fs::copy_in(&from, &to, OnConflict::Refuse, &no_discard).unwrap_err());
        assert_eq!(e.to_string(), "not a regular file");
    }
    assert_eq!(sh(dst.path(), "ls -A"), "");
}
