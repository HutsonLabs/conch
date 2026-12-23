//! hut-core claude_cli: workspace trust grants under concurrency.
//!
//! conch-server runs each request on its own thread in one process, so two
//! `claude_trust_grant`s (two anchors opening at once) can run together.
//! Each is a read-modify-write of ~/.claude.json; every grant must land,
//! every call must report the truth, and no temp file may be left behind.

mod support;

use std::sync::{Arc, Barrier};

use hut_core::claude_cli::{trust_grant, trust_status};
use serde_json::json;

use support::TempDir;

#[test]
fn concurrent_grants_all_land() {
    const THREADS: usize = 8;
    const ROUNDS: usize = 20;
    let home = TempDir::new("trust");
    std::fs::write(home.join(".claude.json"), r#"{ "keep": 1 }"#).unwrap();
    for round in 0..ROUNDS {
        let barrier = Arc::new(Barrier::new(THREADS));
        let handles: Vec<_> = (0..THREADS)
            .map(|i| {
                let (home, barrier) = (home.path().to_path_buf(), barrier.clone());
                std::thread::spawn(move || {
                    barrier.wait();
                    trust_grant(&home, &format!("/w/r{round}/p{i}"))
                })
            })
            .collect();
        for (i, h) in handles.into_iter().enumerate() {
            if let Err(e) = h.join().unwrap() {
                panic!("round {round}: grant {i} failed: {e}");
            }
        }
        for i in 0..THREADS {
            let status = trust_status(home.path(), &format!("/w/r{round}/p{i}")).unwrap();
            assert_eq!(status, json!({ "trusted": true, "exists": true }), "round {round}: grant {i} was lost");
        }
    }
    let text = std::fs::read_to_string(home.join(".claude.json")).unwrap();
    assert!(text.contains("\"keep\": 1"), "other keys were lost: {text}");
    let left: Vec<String> = std::fs::read_dir(home.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|n| n != ".claude.json")
        .collect();
    assert!(left.is_empty(), "temp files left behind: {left:?}");
}

// ---- where the CLI is (moved from src-tauri claude.rs with find_claude) ----

#[test]
fn find_claude_prefers_the_login_path_resolver() {
    use hut_core::claude_cli::pick_claude;
    use std::path::PathBuf;
    let got = pick_claude(Some("/x/bin/claude".into()), Some("/h"), |_| true);
    assert_eq!(got, Some(PathBuf::from("/x/bin/claude")));
}

#[test]
fn find_claude_falls_back_to_install_locations_in_order() {
    use hut_core::claude_cli::pick_claude;
    use std::path::{Path, PathBuf};
    let got = pick_claude(None, Some("/h"), |p| p == Path::new("/opt/homebrew/bin/claude"));
    assert_eq!(got, Some(PathBuf::from("/opt/homebrew/bin/claude")));
    let got = pick_claude(None, Some("/h"), |p| p.starts_with("/h") || p.starts_with("/usr"));
    assert_eq!(got, Some(PathBuf::from("/h/.local/bin/claude")));
    assert_eq!(pick_claude(None, None, |_| false), None);
}
