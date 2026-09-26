//! The app's LOCAL fs, search and git commands answer exactly as they did
//! before B4.1 moved their bodies into hut-core (docs/plans/remote-server.md,
//! Phase 4: "legacy-mode local tests must stay green throughout").
//!
//! Each case drives the real app as `th web` (support/daemon.rs) with
//! `conn: null`, so the command runs its local arm, against the conformance
//! suite's seeded repo in the daemon's own isolated home. The expectations
//! are the local arm's, including where it differs from what hut-server
//! returns (see "What the legacy paths got wrong" in remote_conformance.rs):
//! OS error text, a search that follows directory symlinks, and a trash that
//! refuses a missing path. Those differences are the app's to keep; hut-core
//! offers both behaviors and the app picks its old one.
//!
//! One behavior is new: `fs_write_text` takes the optional `baseHash` the
//! editor loaded (hex SHA-256 of the file) and refuses a stale one with a
//! `conflict:` error instead of overwriting (plan §3, "Saves are
//! conflict-checked"). Without `baseHash` a save is unconditional, as today.
//! The contract is the app's, the same for local and remote files, because
//! the editor handles both: `fs_read_text` with `withHash: true` answers
//! `{text, hash}` (the plain string otherwise), and the conflict error is
//! `conflict:` followed by the JSON `{remoteHash}`, the hash of what is on
//! disk now.
//!
//! No case lets the Finder run: `fs_trash` is only called on a missing path,
//! which the local arm refuses before anything else, and no rename or copy
//! overwrites.
//!
//! Gated behind `HUT_SSH_IT=1` with the other suites that start daemons:
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test local_core_parity
//! ```

mod support;

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use support::daemon::{Daemon, DaemonOpts, WsClient};

fn enabled() -> bool {
    static NOTED: OnceLock<()> = OnceLock::new();
    if std::env::var("HUT_SSH_IT").as_deref() == Ok("1") {
        return true;
    }
    NOTED.get_or_init(|| {
        let _ = writeln!(
            std::io::stderr(),
            "local_core_parity: skipped. These cases start a daemon; run with HUT_SSH_IT=1."
        );
    });
    false
}

/// One daemon for the whole suite, its home seeded with the conformance
/// repo at `~/repo`.
fn daemon() -> &'static Daemon {
    static D: OnceLock<Daemon> = OnceLock::new();
    D.get_or_init(|| {
        Daemon::start("localcore", DaemonOpts::default(), |home| {
            let seed = Path::new(env!("CARGO_MANIFEST_DIR")).join("../docker/sshd-test/seed-repo.sh");
            let out = Command::new("/bin/sh")
                .arg(&seed)
                .arg(home.join("repo"))
                .env("HOME", home)
                .env("XDG_CONFIG_HOME", home.join(".config"))
                .output()
                .expect("run seed-repo.sh");
            assert!(out.status.success(), "seed failed: {}", String::from_utf8_lossy(&out.stderr));
        })
    })
}

/// A client per case, calls serialized so cases can't interleave frames.
fn client() -> std::sync::MutexGuard<'static, WsClient> {
    static C: OnceLock<Mutex<WsClient>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(daemon().client())).lock().unwrap_or_else(|e| e.into_inner())
}

fn repo() -> PathBuf {
    daemon().home.join("repo")
}

fn repo_s() -> String {
    repo().to_string_lossy().into_owned()
}

/// A fresh scratch directory in the daemon's home.
fn scratch(case: &str) -> PathBuf {
    let d = daemon().home.join("work").join(case);
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn ok(cmd: &str, args: Value) -> Value {
    client().call(cmd, args.clone()).unwrap_or_else(|e| panic!("{cmd} {args} failed: {e}"))
}

fn err(cmd: &str, args: Value) -> String {
    match client().call(cmd, args.clone()) {
        Ok(v) => panic!("{cmd} {args} succeeded ({v}) but should have failed"),
        Err(e) => e,
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn names(l: &Value) -> Vec<String> {
    l["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap().to_string()).collect()
}

fn search(query: &str, is_regex: bool, case_sensitive: bool, whole_word: bool) -> Vec<(String, u64, Value)> {
    let r = ok(
        "content_search",
        json!({ "root": repo_s(), "query": query, "isRegex": is_regex,
                "caseSensitive": case_sensitive, "wholeWord": whole_word }),
    );
    let mut v: Vec<_> = r["matches"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| (m["path"].as_str().unwrap().to_string(), m["lineNumber"].as_u64().unwrap(), m["ranges"].clone()))
        .collect();
    v.sort_by(|a, b| (&a.0, a.1).cmp(&(&b.0, b.1)));
    v
}

macro_rules! case {
    ($name:ident, $body:block) => {
        #[test]
        fn $name() {
            if !enabled() {
                return;
            }
            $body
        }
    };
}

// --- fs_list -------------------------------------------------------------------

case!(fs_list_root, {
    let l = ok("fs_list", json!({ "path": repo_s(), "token": 3 }));
    assert_eq!(l["total"], 21);
    assert_eq!(l["capped"], false);
    assert_eq!(l["token"], 3);
    let n = names(&l);
    assert_eq!(n[..4], [".config", "build", "link-to-src", "src"]);
    assert!(!n.contains(&".git".to_string()) && !n.contains(&"node_modules".to_string()));
    let get = |name: &str| l["entries"].as_array().unwrap().iter().find(|e| e["name"] == name).unwrap().clone();
    assert_eq!(get("build")["ignored"], true);
    assert_eq!(get("debug.log")["ignored"], true);
    assert_eq!(get("link-to-src")["isDir"], true);
    assert_eq!(get("link-to-src")["symlink"], true);
    assert_eq!(get("broken-link")["size"], Value::Null);
    assert_eq!(get("broken-link")["mtime"], Value::Null);
    assert_eq!(get("README.md")["size"], 26);
});

case!(fs_list_hide_ignored, {
    let l = ok("fs_list", json!({ "path": repo_s(), "includeIgnored": false }));
    assert_eq!(l["total"], 19);
    let n = names(&l);
    assert!(!n.contains(&"build".to_string()) && !n.contains(&"debug.log".to_string()));
});

case!(fs_list_sort_type, {
    let l = ok("fs_list", json!({ "path": repo_s(), "sort": "type" }));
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
});

case!(fs_list_errors_are_the_oss, {
    assert_eq!(err("fs_list", json!({ "path": format!("{}/nope", repo_s()) })), "No such file or directory (os error 2)");
    assert_eq!(err("fs_list", json!({ "path": format!("{}/README.md", repo_s()) })), "Not a directory (os error 20)");
});

// --- read ------------------------------------------------------------------------

case!(read_text, {
    assert_eq!(ok("fs_read_text", json!({ "path": format!("{}/utf8.txt", repo_s()) })), "héllo wörld\n日本語\n🎉 party\n");
    assert_eq!(err("fs_read_text", json!({ "path": format!("{}/data.bin", repo_s()) })), "not a UTF-8 text file");
    assert_eq!(err("fs_read_text", json!({ "path": format!("{}/src", repo_s()) })), "path is a directory");
    assert_eq!(
        err("fs_read_text", json!({ "path": format!("{}/nope", repo_s()) })),
        "No such file or directory (os error 2)"
    );
});

case!(read_bytes, {
    use base64::Engine;
    let v = ok("fs_read_bytes", json!({ "path": format!("{}/data.bin", repo_s()) }));
    let bytes = base64::engine::general_purpose::STANDARD.decode(v["$bin"].as_str().unwrap()).unwrap();
    assert_eq!(bytes, b"\x00\x01\x02\xff\xfeneedle\x00");
});

// --- write -------------------------------------------------------------------------

case!(write_text_truncates, {
    let d = scratch("write_text_truncates");
    let p = d.join("f.txt");
    std::fs::write(&p, "a much longer original body").unwrap();
    assert_eq!(ok("fs_write_text", json!({ "path": p, "contents": "short" })), Value::Null);
    assert_eq!(std::fs::read_to_string(&p).unwrap(), "short");
});

case!(write_text_refuses_missing_and_dirs, {
    let d = scratch("write_text_refuses");
    let p = d.join("new.txt");
    assert_eq!(err("fs_write_text", json!({ "path": p, "contents": "x" })), "No such file or directory (os error 2)");
    assert!(!p.exists());
    assert_eq!(err("fs_write_text", json!({ "path": d, "contents": "x" })), "path is a directory");
});

case!(write_text_with_a_current_base_hash_saves, {
    let d = scratch("write_base_ok");
    let p = d.join("f.txt");
    std::fs::write(&p, "loaded\n").unwrap();
    let base = sha256_hex(b"loaded\n");
    assert_eq!(ok("fs_write_text", json!({ "path": p, "contents": "mine\n", "baseHash": base })), Value::Null);
    assert_eq!(std::fs::read_to_string(&p).unwrap(), "mine\n");
});

case!(write_text_with_a_stale_base_hash_is_refused, {
    let d = scratch("write_base_stale");
    let p = d.join("f.txt");
    std::fs::write(&p, "loaded\n").unwrap();
    let base = sha256_hex(b"loaded\n");
    std::fs::write(&p, "theirs\n").unwrap();
    let e = err("fs_write_text", json!({ "path": p, "contents": "mine\n", "baseHash": base }));
    let body = e.strip_prefix("conflict:").unwrap_or_else(|| panic!("a conflict: error, got {e:?}"));
    let body: Value = serde_json::from_str(body.trim()).unwrap_or_else(|_| panic!("JSON after conflict:, got {e:?}"));
    assert_eq!(body, json!({ "remoteHash": sha256_hex(b"theirs\n") }), "{e}");
    assert_eq!(std::fs::read_to_string(&p).unwrap(), "theirs\n", "a conflicted save overwrote the file");
});

case!(read_text_answers_the_hash_only_when_asked, {
    let p = format!("{}/utf8.txt", repo_s());
    let text = "héllo wörld\n日本語\n🎉 party\n";
    assert_eq!(ok("fs_read_text", json!({ "path": p })), json!(text));
    assert_eq!(ok("fs_read_text", json!({ "path": p, "withHash": false })), json!(text));
    assert_eq!(
        ok("fs_read_text", json!({ "path": p, "withHash": true })),
        json!({ "text": text, "hash": sha256_hex(text.as_bytes()) })
    );
});

// --- create / rename / copy-in / trash ------------------------------------------------

case!(create_and_refuse_existing, {
    let d = scratch("create");
    assert_eq!(ok("fs_create", json!({ "path": d.join("a.txt"), "isDir": false })), Value::Null);
    assert_eq!(ok("fs_create", json!({ "path": d.join("sub"), "isDir": true })), Value::Null);
    assert_eq!(err("fs_create", json!({ "path": d.join("a.txt"), "isDir": false })), r#"exists: "a.txt" already exists"#);
    assert_eq!(err("fs_create", json!({ "path": d.join("x/y"), "isDir": false })), "parent directory does not exist");
});

case!(rename_keep_both_and_refuse, {
    let d = scratch("rename");
    std::fs::write(d.join("a.txt"), "src").unwrap();
    std::fs::write(d.join("b.txt"), "dst").unwrap();
    let args = |kb: bool| json!({ "from": d.join("a.txt"), "to": d.join("b.txt"), "overwrite": false, "keepBoth": kb });
    assert_eq!(err("fs_rename", args(false)), r#"exists: "b.txt" already exists"#);
    let r = ok("fs_rename", args(true));
    assert_eq!(r, json!({ "path": d.join("b 2.txt") }));
    assert_eq!(std::fs::read_to_string(d.join("b 2.txt")).unwrap(), "src");
    assert_eq!(
        err("fs_rename", json!({ "from": d.join("ghost"), "to": d.join("c"), "overwrite": false, "keepBoth": false })),
        "source no longer exists"
    );
});

case!(copy_in_keep_both, {
    let d = scratch("copy_in");
    std::fs::create_dir(d.join("dest")).unwrap();
    std::fs::write(d.join("f.txt"), "new").unwrap();
    std::fs::write(d.join("dest/f.txt"), "old").unwrap();
    let r = ok("fs_copy_in", json!({ "src": d.join("f.txt"), "destDir": d.join("dest"), "keepBoth": true }));
    assert_eq!(r, json!({ "path": d.join("dest/f 2.txt") }));
    assert_eq!(std::fs::read_to_string(d.join("dest/f 2.txt")).unwrap(), "new");
    assert_eq!(std::fs::read_to_string(d.join("dest/f.txt")).unwrap(), "old");
});

// The local arm checks existence before the Finder is ever involved.
case!(trash_missing_path, {
    let d = scratch("trash_missing");
    assert_eq!(err("fs_trash", json!({ "path": d.join("ghost") })), "path no longer exists");
});

// --- content_search ----------------------------------------------------------------------

// The local arm follows the `link-to-src` directory link, so each `src/`
// hit appears twice; ignored `build/` and `debug.log` are dropped.
case!(content_search_follows_links_and_honors_gitignore, {
    let got = search("needle", false, false, false);
    let src = [
        (2, json!([[8, 14], [18, 24]])),
        (3, json!([[7, 13], [19, 25]])),
        (4, json!([[19, 25]])),
        (6, json!([[6, 12]])),
        (7, json!([[3, 9], [11, 17]])),
    ];
    let mut want = Vec::new();
    for dir in ["link-to-src", "src"] {
        for (l, r) in &src {
            want.push((format!("{dir}/main.rs"), *l, r.clone()));
        }
        want.push((format!("{dir}/nested/deep.txt"), 1, json!([[0, 6]])));
    }
    want.sort_by(|a, b| (&a.0, a.1).cmp(&(&b.0, b.1)));
    assert_eq!(got, want);
});

case!(content_search_modes, {
    assert_eq!(
        search("needle[0-9]+", true, true, false),
        [
            ("link-to-src/main.rs".to_string(), 7, json!([[3, 10], [11, 19]])),
            ("src/main.rs".to_string(), 7, json!([[3, 10], [11, 19]])),
        ]
    );
    assert_eq!(
        search("after emoji", false, true, false),
        [
            ("link-to-src/main.rs".to_string(), 6, json!([[13, 24]])),
            ("src/main.rs".to_string(), 6, json!([[13, 24]])),
        ]
    );
    assert!(search("needle in", false, true, false).is_empty());
    let e = err(
        "content_search",
        json!({ "root": repo_s(), "query": "(", "isRegex": true, "caseSensitive": false, "wholeWord": false }),
    );
    assert!(e.starts_with("bad pattern: "), "{e}");
    assert_eq!(
        ok("content_search", json!({ "root": repo_s(), "query": "", "isRegex": false, "caseSensitive": false, "wholeWord": false })),
        json!({ "matches": [], "capped": false })
    );
});

// --- git -------------------------------------------------------------------------------------

case!(git_status_and_changed_files, {
    assert_eq!(
        ok("git_status", json!({ "path": repo_s() })),
        json!({ "branch": "main", "dirty": true, "error": null, "op": null })
    );
    let row = |path: &str, status: &str, index: &str, work: &str| {
        json!({ "path": path, "status": status, "index": index, "work": work, "conflicted": false, "orig": null })
    };
    assert_eq!(
        ok("git_changed_files", json!({ "path": repo_s() })),
        json!([
            row("README.md", "M", "", "M"),
            row("gone.txt", "D", "", "D"),
            row("staged.txt", "A", "A", ""),
            row("broken-link", "U", "", "U"),
            row("link-to-readme", "U", "", "U"),
            row("link-to-src", "U", "", "U"),
            row("new.txt", "U", "", "U"),
            row("node_modules/", "U", "", "U"),
        ])
    );
});

case!(git_status_outside_a_repo, {
    let d = scratch("git_none");
    let s = ok("git_status", json!({ "path": d }));
    assert_eq!(s["branch"], Value::Null);
    assert_eq!(s["dirty"], false);
    assert!(s["error"].as_str().unwrap().starts_with("fatal: not a git repository"), "{s}");
    let e = err("git_changed_files", json!({ "path": d }));
    assert!(e.starts_with("fatal: not a git repository"), "{e}");
});
