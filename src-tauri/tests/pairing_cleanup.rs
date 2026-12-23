//! What device pairing left behind, removed (coordinator decisions
//! 2026-09-26, after the pairing removal; docs/plans/remote-server.md,
//! "Coordinator log"). tests/no_peer.rs pins the feature's own code; this
//! suite pins the three things it left that had no other user:
//!
//! - **The workspace sync listener.** `th web --sync` / `--sync-port` opened
//!   a WebSocket on 0.0.0.0 that took the workspace document from anything
//!   holding the web token (`x-hut-token`). Its only dialer was the subnet
//!   sync's discovery, which went with pairing, so nothing in term.hut
//!   connects to it any more; an open port nobody uses is only exposure. The
//!   flags (`--sync`, `--no-sync`, `--sync-port`) are gone, so a script that
//!   still passes one fails to parse (cli.rs's unit tests), and `th web`'s
//!   state file no longer reports a sync port. The document itself stays:
//!   `--workspace` loads and watches it as before.
//! - **conch-server's `pty` capability.** It served paired devices' terminals.
//!   An SSH workspace's terminals keep their own SSH channel (holders over SSH),
//!   as Zed's are separate SSH sessions, so the server serves no terminal
//!   and advertises no `pty` (hut-proto's caps tests, conch-server's handler
//!   tests, hut-client's hello test). `hut_core::pty` stays: the app's own
//!   shells run on it.
//! - **Test-only session code.** `Sessions::close` existed only for the unit
//!   test written for unpairing a device, and `SessionKey` was the seam two
//!   session kinds shared; SSH is the only kind left.
//!
//! The scans read the sources as text, like tests/command_caps.rs, with
//! each file's `#[cfg(test)] mod tests` cut off where noted, so a test that
//! names a removed flag (to check it is refused) doesn't count.

use std::path::{Path, PathBuf};

/// The src-tauri directory.
fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn read(rel: &str) -> String {
    let path = root().join(rel);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
}

/// `src` up to its unit-test module, if it has one.
fn without_tests(src: &str) -> &str {
    src.find("#[cfg(test)]\nmod tests").map_or(src, |at| &src[..at])
}

/// `src` with every `//` comment cut off its line (a plain cut: it also
/// ends a line at a `//` inside a string, which only makes a scan miss).
fn code_only(src: &str) -> String {
    src.lines().map(|l| l.split_once("//").map_or(l, |(code, _)| code)).collect::<Vec<_>>().join("\n")
}

/// Every `(file, needle, line)` where one of `needles` appears in `text`.
fn hits(file: &str, text: &str, needles: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    for (n, line) in text.lines().enumerate() {
        for needle in needles {
            if line.contains(needle) {
                out.push(format!("{file}:{}: {needle:?} in {:?}", n + 1, line.trim()));
            }
        }
    }
    out
}

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap_or_else(|e| panic!("read {}: {e}", dir.display())) {
        let path = entry.unwrap().path();
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

// --- the workspace sync listener ---------------------------------------------------

/// What the listener was: its flags and their fields, its server, its
/// token header, and the state file's report of it. Comments count too, so
/// no doc is left describing a listener that isn't there.
const SYNC_LISTENER: [&str; 9] =
    ["--sync", "pub sync: bool", "sync_port", "sync-port", "no_sync", "sync_enabled", "syncPort", "start_server", "x-hut-token"];

#[test]
fn the_workspace_sync_listener_is_gone() {
    let mut found = Vec::new();
    for file in ["src/workspace.rs", "src/cli.rs", "src/web/mod.rs", "src/lib.rs"] {
        found.extend(hits(file, without_tests(&read(file)), &SYNC_LISTENER));
    }
    assert!(found.is_empty(), "the workspace sync listener is still there:\n{}", found.join("\n"));
}

/// The container image mapped `HUT_SYNC`, `HUT_NO_SYNC` and `HUT_SYNC_PORT`
/// onto the removed flags, so a container started with one would exit on a
/// clap error (and restart-loop under a restart policy); it also exposed the
/// listener's port, 6768.
#[test]
fn the_container_image_passes_no_sync_flags() {
    let docker = root().join("../docker");
    let mut found = Vec::new();
    for file in ["entrypoint.sh", "Dockerfile", "docker-compose.yml"] {
        let path = docker.join(file);
        let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
        found.extend(hits(&format!("docker/{file}"), &text, &["--sync", "HUT_SYNC", "HUT_NO_SYNC", "6768"]));
    }
    assert!(found.is_empty(), "the container image still speaks of the sync listener:\n{}", found.join("\n"));
}

#[test]
fn the_workspace_document_serves_no_websocket() {
    let src = read("src/workspace.rs");
    let found = hits("src/workspace.rs", &code_only(&src), &["tokio_tungstenite", "accept_hdr_async", "TcpListener"]);
    assert!(found.is_empty(), "workspace.rs still accepts connections:\n{}", found.join("\n"));
    assert!(src.contains("pub fn init("), "the workspace document itself stays: `init` loads and watches it");
}

// --- conch-server's `pty` capability ---------------------------------------------------

#[test]
fn conch_server_runs_no_terminal() {
    let dir = root().join("crates/conch-server/src");
    let mut files = Vec::new();
    rust_files(&dir, &mut files);
    assert!(files.len() > 3, "found no conch-server sources in {}", dir.display());
    let needles = ["hut_core::pty", "Ptys", "SpawnPty", "TMUX_SOCKET", "\"pty_"];
    let mut found = Vec::new();
    for path in files {
        let file = path.strip_prefix(root()).unwrap().display().to_string();
        let src = std::fs::read_to_string(&path).unwrap();
        found.extend(hits(&file, &code_only(without_tests(&src)), &needles));
    }
    assert!(found.is_empty(), "conch-server still runs terminals:\n{}", found.join("\n"));
}

#[test]
fn the_app_asks_no_server_for_a_pty() {
    let src = read("crates/hut-client/src/client.rs");
    let found = hits("crates/hut-client/src/client.rs", &code_only(without_tests(&src)), &["\"pty\""]);
    assert!(found.is_empty(), "hut-client still asks for the `pty` capability:\n{}", found.join("\n"));
}

#[test]
fn the_app_keeps_its_own_terminals_on_hut_core_pty() {
    // The pane names and rows (check_session, PaneSession) live there.
    assert!(read("src/shells.rs").contains("hut_core::pty"), "src/shells.rs no longer uses hut_core::pty");
    assert!(root().join("crates/hut-core/src/pty.rs").exists(), "hut_core::pty is gone");
}

// --- test-only session code ------------------------------------------------------------

#[test]
fn the_session_manager_keeps_no_pairing_era_seams() {
    let file = "src/remote/session.rs";
    let src = read(file);
    let found = hits(file, &code_only(without_tests(&src)), &["trait SessionKey", "impl SessionKey", "fn close("]);
    assert!(found.is_empty(), "session.rs keeps what only pairing needed:\n{}", found.join("\n"));
    assert!(
        !src.contains("closing_a_session_drops_its_link_at_once"),
        "the unpairing test (and with it the only caller of `Sessions::close`) is still there"
    );
}
