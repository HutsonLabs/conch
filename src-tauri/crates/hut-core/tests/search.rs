//! hut-core content search (plan Phase 4, B4.1), on temp dirs.
//!
//! The seeded-repo cases are the conformance suite's content_search cases
//! with the answers every server mode must give: ranges in UTF-16 units,
//! binary files skipped, `.git`/`node_modules` excluded, and gitignored files
//! dropped. With the default options symlinks are not followed, so nothing
//! under `link-to-src/` comes back. With `follow_symlinks` the app's local
//! arm is reproduced exactly, `link-to-src/` duplicates included, which is
//! what the local app keeps passing.

mod support;

use hut_core::search::{self, Options, Query};
use hut_core::CoreError;
use serde_json::json;

use support::{seeded, sh, within, TempDir};

type Hit = (String, usize, String, Vec<[usize; 2]>);

fn q(text: &str, is_regex: bool, case_sensitive: bool, whole_word: bool) -> Query {
    Query { text: text.into(), is_regex, case_sensitive, whole_word }
}

/// Hits sorted by (path, line): walk order isn't part of the contract.
fn hits(r: &search::Results) -> Vec<Hit> {
    let mut v: Vec<Hit> = r
        .matches
        .iter()
        .map(|m| (m.path.clone(), m.line_number, m.line_text.clone(), m.ranges.clone()))
        .collect();
    v.sort_by(|a, b| (&a.0, a.1).cmp(&(&b.0, b.1)));
    v
}

fn hit(path: &str, line: usize, text: &str, ranges: &[[usize; 2]]) -> Hit {
    (path.into(), line, text.into(), ranges.to_vec())
}

/// `want` plus a `link-to-src/` copy of every `src/` hit, sorted: what a walk
/// that follows the directory link finds.
fn with_link_copies(want: Vec<Hit>) -> Vec<Hit> {
    let mut all = want.clone();
    for h in &want {
        if let Some(rest) = h.0.strip_prefix("src/") {
            all.push((format!("link-to-src/{rest}"), h.1, h.2.clone(), h.3.clone()));
        }
    }
    all.sort_by(|a, b| (&a.0, a.1).cmp(&(&b.0, b.1)));
    all
}

fn server() -> Options {
    Options::default()
}

fn local() -> Options {
    Options { follow_symlinks: true }
}

/// The literal case-insensitive "needle" hits outside ignored files.
fn needle_hits() -> Vec<Hit> {
    vec![
        hit("src/main.rs", 2, "    let needle = \"Needle\";", &[[8, 14], [18, 24]]),
        hit("src/main.rs", 3, "    // needles and NEEDLE", &[[7, 13], [19, 25]]),
        hit("src/main.rs", 4, "    println!(\"{}\", needle);", &[[19, 25]]),
        hit("src/main.rs", 6, "// 🎉 needle after emoji", &[[6, 12]]),
        hit("src/main.rs", 7, "// needle1 needle22", &[[3, 9], [11, 17]]),
        hit("src/nested/deep.txt", 1, "needle deep", &[[0, 6]]),
    ]
}

// --- conformance cases ----------------------------------------------------------------

#[test]
fn literal_case_insensitive() {
    let s = seeded();
    let r = search::content_search(&s.repo, &q("needle", false, false, false), server()).unwrap();
    assert!(!r.capped);
    assert_eq!(hits(&r), needle_hits());
}

/// The local app's walk follows `link-to-src`, so each `src/` hit comes back
/// again under it (the app's behavior before the extraction).
#[test]
fn literal_case_insensitive_following_symlinks() {
    let s = seeded();
    let r = search::content_search(&s.repo, &q("needle", false, false, false), local()).unwrap();
    assert_eq!(hits(&r), with_link_copies(needle_hits()));
}

#[test]
fn case_sensitive() {
    let s = seeded();
    let r = search::content_search(&s.repo, &q("Needle", false, true, false), server()).unwrap();
    assert_eq!(hits(&r), [hit("src/main.rs", 2, "    let needle = \"Needle\";", &[[18, 24]])]);
}

/// Whole-word: "needles", "needle1" and "needle22" don't match "needle".
#[test]
fn whole_word() {
    let s = seeded();
    let r = search::content_search(&s.repo, &q("needle", false, false, true), server()).unwrap();
    let got: Vec<_> = hits(&r).into_iter().map(|(p, l, _, r)| (p, l, r)).collect();
    assert_eq!(
        got,
        [
            ("src/main.rs".to_string(), 2, vec![[8, 14], [18, 24]]),
            ("src/main.rs".to_string(), 3, vec![[19, 25]]),
            ("src/main.rs".to_string(), 4, vec![[19, 25]]),
            ("src/main.rs".to_string(), 6, vec![[6, 12]]),
            ("src/nested/deep.txt".to_string(), 1, vec![[0, 6]]),
        ]
    );
}

#[test]
fn regex_mode() {
    let s = seeded();
    let r = search::content_search(&s.repo, &q("needle[0-9]+", true, true, false), server()).unwrap();
    assert_eq!(hits(&r), [hit("src/main.rs", 7, "// needle1 needle22", &[[3, 10], [11, 19]])]);
}

/// A hit after an astral-plane character is offset by its two UTF-16 units,
/// not its four UTF-8 bytes.
#[test]
fn utf16_ranges() {
    let s = seeded();
    let r = search::content_search(&s.repo, &q("after emoji", false, true, false), server()).unwrap();
    assert_eq!(hits(&r), [hit("src/main.rs", 6, "// 🎉 needle after emoji", &[[13, 24]])]);
}

/// Ignored `build/` and `debug.log`, excluded `node_modules`, and binary
/// `data.bin` all contain "needle", and none of them is searched.
#[test]
fn ignored_and_excluded_files_are_skipped() {
    let s = seeded();
    let r = search::content_search(&s.repo, &q("needle in", false, true, false), server()).unwrap();
    assert_eq!(hits(&r), []);
    let r = search::content_search(&s.repo, &q("needle in", false, true, false), local()).unwrap();
    assert_eq!(hits(&r), [], "the local walk honors .gitignore too");
}

#[test]
fn empty_query_returns_nothing_without_walking() {
    let r = search::content_search(
        std::path::Path::new("/definitely/not/a/dir"),
        &q("", false, false, false),
        server(),
    )
    .unwrap();
    assert_eq!(serde_json::to_value(&r).unwrap(), json!({ "matches": [], "capped": false }));
}

#[test]
fn bad_regex_is_bad_pattern() {
    let s = seeded();
    let e = search::content_search(&s.repo, &q("(", true, false, false), server()).unwrap_err();
    assert!(matches!(e, CoreError::BadPattern(_)), "{e:?}");
    assert!(e.to_string().starts_with("bad pattern: "), "{e}");
}

/// A root that can't be read has no matches (the local arm's answer).
#[test]
fn unreadable_root_has_no_matches() {
    let t = TempDir::new("search-missing");
    let r = search::content_search(&t.join("nope"), &q("x", false, false, false), server()).unwrap();
    assert!(r.matches.is_empty() && !r.capped);
}

// --- walk rules -----------------------------------------------------------------------

/// Hidden names, walk-excluded trees, non-UTF-8 files and files over 2 MiB
/// are skipped; a nested .gitignore and .git/info/exclude apply.
#[test]
fn walk_skips_hidden_excluded_invalid_and_huge_files() {
    let t = TempDir::new("search-walk");
    let root = t.path();
    std::fs::create_dir_all(root.join(".git/info")).unwrap();
    std::fs::write(root.join(".git/info/exclude"), "excluded.txt\n").unwrap();
    for d in ["target", "dist", ".claude", ".hidden-dir", "node_modules", "sub", "ok"] {
        std::fs::create_dir_all(root.join(d)).unwrap();
        std::fs::write(root.join(d).join("f.txt"), "zzhit\n").unwrap();
    }
    std::fs::write(root.join("sub/.gitignore"), "f.txt\n").unwrap();
    std::fs::write(root.join(".hidden.txt"), "zzhit\n").unwrap();
    std::fs::write(root.join("excluded.txt"), "zzhit\n").unwrap();
    std::fs::write(root.join("latin1.txt"), b"zzhit caf\xe9\n").unwrap();
    std::fs::write(root.join("nul.txt"), b"zzhit\0\n").unwrap();
    let mut big = "zzhit\n".repeat(10).into_bytes();
    big.resize(search::MAX_FILE as usize + 1, b'a');
    std::fs::write(root.join("big.txt"), &big).unwrap();
    std::fs::write(root.join("top.txt"), "zzhit\n").unwrap();

    let r = search::content_search(root, &q("zzhit", false, true, false), server()).unwrap();
    let paths: Vec<_> = hits(&r).into_iter().map(|h| h.0).collect();
    assert_eq!(paths, ["ok/f.txt", "top.txt"]);
}

/// Without `follow_symlinks`, symlinked files are skipped as well as
/// symlinked directories (`grep -r`'s rule).
#[test]
fn server_walk_skips_symlinked_files() {
    let t = TempDir::new("search-filelink");
    std::fs::write(t.join("real.txt"), "zzhit\n").unwrap();
    std::os::unix::fs::symlink(t.join("real.txt"), t.join("alias.txt")).unwrap();
    let r = search::content_search(t.path(), &q("zzhit", false, true, false), server()).unwrap();
    assert_eq!(hits(&r).into_iter().map(|h| h.0).collect::<Vec<_>>(), ["real.txt"]);
    let r = search::content_search(t.path(), &q("zzhit", false, true, false), local()).unwrap();
    assert_eq!(hits(&r).into_iter().map(|h| h.0).collect::<Vec<_>>(), ["alias.txt", "real.txt"]);
}

/// Special files (a named pipe here, whose open blocks with no writer) are
/// skipped, not read, in both walk modes.
#[test]
fn walk_skips_named_pipes() {
    let t = TempDir::new("search-fifo");
    std::fs::write(t.join("real.txt"), "zzhit\n").unwrap();
    sh(t.path(), "mkfifo pipe.txt");
    for opts in [server(), local()] {
        let root = t.path().to_path_buf();
        let r = within("content_search", move || {
            search::content_search(&root, &q("zzhit", false, true, false), opts).unwrap()
        });
        assert_eq!(hits(&r).into_iter().map(|h| h.0).collect::<Vec<_>>(), ["real.txt"]);
    }
}

/// Past 2000 matches the reply is cut and says so.
#[test]
fn match_cap() {
    let t = TempDir::new("search-cap");
    std::fs::write(t.join("many.txt"), "hit\n".repeat(search::CAP + 100)).unwrap();
    let r = search::content_search(t.path(), &q("hit", false, true, false), server()).unwrap();
    assert!(r.capped);
    assert_eq!(r.matches.len(), search::CAP);
}

#[test]
fn match_serializes_to_the_content_search_shape() {
    let m = search::Match { path: "a/b.rs".into(), line_number: 3, line_text: "x".into(), ranges: vec![[0, 1]] };
    assert_eq!(
        serde_json::to_value(&m).unwrap(),
        json!({ "path": "a/b.rs", "lineNumber": 3, "lineText": "x", "ranges": [[0, 1]] })
    );
}

// --- the matcher (ported from src-tauri's content_search_tests) -----------------------

#[test]
fn literal_queries_are_escaped_and_case_folds_by_flag() {
    let re = search::compile(&q("a.b", false, false, false)).unwrap();
    assert!(re.is_match("xA.By"));
    assert!(!re.is_match("axb"), "the dot is literal");
    let cs = search::compile(&q("a.b", false, true, false)).unwrap();
    assert!(!cs.is_match("A.B"));
}

#[test]
fn whole_word_wraps_in_boundaries_for_both_modes() {
    let re = search::compile(&q("cat", false, true, true)).unwrap();
    assert!(re.is_match("a cat sat"));
    assert!(!re.is_match("concatenate"));
    let rx = search::compile(&q("ca+t", true, true, true)).unwrap();
    assert!(rx.is_match("a caat sat"));
    assert!(!rx.is_match("scaats"));
    // An alternation stays grouped inside the boundaries.
    let alt = search::compile(&q("cat|dog", true, true, true)).unwrap();
    assert!(!alt.is_match("hotdogs"));
    assert!(alt.is_match("a dog"));
}

#[test]
fn a_bad_pattern_is_an_error_not_a_panic() {
    assert!(matches!(search::compile(&q("(unclosed", true, true, false)), Err(CoreError::BadPattern(_))));
}

#[test]
fn ranges_are_utf16_offsets_not_bytes() {
    let re = search::compile(&q("x", false, true, false)).unwrap();
    assert_eq!(search::ranges(&re, "éx"), vec![(1, 2)]);
    assert_eq!(search::ranges(&re, "😀x"), vec![(2, 3)]);
}

#[test]
fn at_most_fifty_ranges_per_line() {
    let re = search::compile(&q("a", false, true, false)).unwrap();
    assert_eq!(search::ranges(&re, &"a".repeat(80)).len(), 50);
}

#[test]
fn long_lines_are_cut_and_their_ranges_clipped() {
    let line = format!("hit {}hit", "a".repeat(search::MAX_LINE));
    let re = search::compile(&q("hit", false, true, false)).unwrap();
    let m = search::entry("f.txt", 3, &line, &re);
    assert!(m.line_text.len() <= search::MAX_LINE);
    assert_eq!(m.ranges, vec![[0, 3]], "only the in-window hit survives");
    assert_eq!((m.path.as_str(), m.line_number), ("f.txt", 3));
}

/// The cut lands on a char boundary, and a range straddling it is clipped.
#[test]
fn long_line_cut_respects_char_boundaries() {
    let line = format!("{}é tail", "a".repeat(search::MAX_LINE - 1));
    let re = search::compile(&q("aé", false, true, false)).unwrap();
    let m = search::entry("f.txt", 1, &line, &re);
    assert_eq!(m.line_text, "a".repeat(search::MAX_LINE - 1));
    assert_eq!(m.ranges, vec![[search::MAX_LINE - 2, search::MAX_LINE - 1]]);
}
