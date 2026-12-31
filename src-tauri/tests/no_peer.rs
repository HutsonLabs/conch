//! Device pairing is gone (owner decision 2026-09-26, reversing plan owner
//! decision 3; docs/remote-server.md, "Decisions"), and nothing of the
//! paired-device ("peer") experiment is left: no mTLS identity, pairing
//! store, device-to-device approval, invite, peer RPC listener,
//! `PeerTransport`, `th peer`, peer events, or the `ConnKind::Peer` and
//! `Carrier::Device`/`Carrier::Refused` the cap table kept for it.
//!
//! Decision D1 (2026-12-18, design/plans/conch-direct.html §3) brings two of
//! those back in a new shape: a device has its own key, and a running
//! conch-server is discoverable (mDNS on the LAN, tailnet peers, or a typed
//! address). A new device is admitted only by proving it can log in to the
//! host account the server runs as, never by another device, and there are
//! no invites or codes. So this suite allows device keys and discovery, and
//! still forbids device-to-device approval, invites and peer RPC.
//!
//! Decision D2 (same plan, §3) makes the direct link TLS 1.3 with the server
//! pinned by its self-signed certificate, and the client sends no certificate
//! of its own. So TLS and certificate words (`tls`, `rustls`, `cert`,
//! `certificate`, `x509`) are allowed in the direct-link module set, and only
//! there: `DIRECT_LINK_FILES` (the DirectTransport module and the client's
//! admission) plus every file in `crates/conch-server/src/direct/` (the server's
//! listener, admission and authorized keys). Every other crate source is
//! still scanned for them. `rcgen` is narrower still: it may appear only in
//! `crates/conch-server/src/direct/`, where it builds the server's own
//! self-signed certificate from the identity key. Mutual TLS, invites,
//! approvals and peer RPC stay forbidden everywhere, and no crate may use
//! `rcgen` to mint a client identity.
//!
//! This Mac (docs/this-mac.md) is D1's one exception, for the same machine
//! only: `conch-server link <key>`, run by the account itself, admits the key
//! it is given and turns the direct listener on for loopback alone. Running a
//! command as the account is the proof D1 asks for. No device approves
//! another, and the command adds no listener and no TLS of its own, so the
//! lists below need no new file.
//!
//! On 2026-11-06 the owner approved one opt-in way in besides SSH (Spaces
//! #62, docs/hut-server-next.html §8), reversing "SSH is the only remote
//! transport": a tailnet listener in conch-server that feeds the same hut-proto
//! frames into the same daemon. It is off by default, binds only the host's
//! tailnet addresses, and admits only the Tailscale login that owns the host
//! (WhoIs through tailscaled). SSH stays the default and the only install
//! path. So the tailnet part of this suite allows a `Carrier::Tailnet` beside
//! the existing carriers, and a TCP listener in conch-server's tailnet module
//! (`crates/conch-server/src/tailnet.rs` or `tailnet/`). Neither has to exist
//! yet; both pass whether or not they do.
//!
//! This suite pins the removal. Most of it is a plain-text scan of the
//! sources, like tests/command_caps.rs: the app's `src/` and every crate's
//! `src/`, with comments and `#[cfg(test)]` modules cut out first, so that
//! the words only count where they are code. The scan is precise rather than
//! a grep for "peer": it splits identifiers and string literals into words
//! (`peer_list` → `peer`, `list`; `PairingStore` → `pairing`, `store`), so
//! `pair` (a pty's master/slave pair), "peer dependency" in a doc comment, or
//! a socket's `.peer_addr()` never trip it.
//!
//! What a user who paired devices is left with is handled, not deleted:
//! - their workspace document's anchors on a device (`connection:
//!   {kind:"peer", …}`) are dropped when it loads, with one log line
//!   (`anchors::drop_removed_peer_anchors`, unit-tested in src/anchors.rs;
//!   the daemon case below checks it end to end);
//! - `~/.term.hut/peer/` (the device key, the pairing store, the experiment
//!   switch) is left on disk as it is: nothing reads it and nothing deletes
//!   it. The user can remove it by hand.
//!
//! The daemon case needs `HUT_SSH_IT=1`, like the other suites that boot the
//! app; the scans need nothing.

mod support;

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use support::daemon::{Daemon, DaemonOpts};
use support::install::enabled;

// --- reading the sources -------------------------------------------------------

/// The src-tauri directory.
fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// One source file, split three ways at the same byte offsets: `code` with
/// every comment blanked, `blank` with string and char literal contents
/// blanked as well (for brace matching), and `comments` holding only the
/// comments. `#[cfg(test)]` modules are blanked in all three.
struct Source {
    /// Relative to src-tauri/.
    file: String,
    code: String,
    blank: String,
    comments: String,
}

/// Blank `s` to spaces, byte for byte (so the three views of a file keep
/// the same offsets), keeping newlines so line numbers survive.
fn spaces(s: &str) -> String {
    s.chars().map(|c| if c == '\n' { "\n".to_string() } else { " ".repeat(c.len_utf8()) }).collect()
}

/// Split Rust source into code, blanked code and comments (see [`Source`]).
/// A small lexer: line and (nested) block comments, string literals with
/// escapes, raw strings (`r"…"`, `r#"…"#`, and their byte forms), char
/// literals, and lifetimes, which are not char literals.
fn lex(src: &str) -> (String, String, String) {
    let b = src.as_bytes();
    let (mut code, mut blank, mut comments) = (String::new(), String::new(), String::new());
    let mut i = 0;
    let push = |out: &mut String, s: &str| out.push_str(s);
    while i < b.len() {
        let rest = &src[i..];
        let raw = if ident_before(b, i) { None } else { raw_string_len(rest) };
        if rest.starts_with("//") {
            let end = rest.find('\n').map_or(src.len(), |n| i + n);
            let text = &src[i..end];
            push(&mut code, &spaces(text));
            push(&mut blank, &spaces(text));
            push(&mut comments, text);
            i = end;
        } else if rest.starts_with("/*") {
            let (mut depth, mut j) = (0usize, i);
            while j < b.len() {
                if src[j..].starts_with("/*") {
                    depth += 1;
                    j += 2;
                } else if src[j..].starts_with("*/") {
                    depth -= 1;
                    j += 2;
                    if depth == 0 {
                        break;
                    }
                } else {
                    j += src[j..].chars().next().unwrap().len_utf8();
                }
            }
            let text = &src[i..j];
            push(&mut code, &spaces(text));
            push(&mut blank, &spaces(text));
            push(&mut comments, text);
            i = j;
        } else if let Some(len) = raw {
            let text = &src[i..i + len];
            push(&mut code, text);
            push(&mut blank, &spaces(text));
            push(&mut comments, &spaces(text));
            i += len;
        } else if b[i] == b'"' || (b[i] == b'b' && rest.starts_with("b\"") && !ident_before(b, i)) {
            let start = i;
            let mut j = if b[i] == b'b' { i + 2 } else { i + 1 };
            while j < b.len() && b[j] != b'"' {
                j += if b[j] == b'\\' { 2 } else { 1 };
            }
            let end = (j + 1).min(b.len());
            let text = &src[start..end];
            push(&mut code, text);
            push(&mut blank, &spaces(text));
            push(&mut comments, &spaces(text));
            i = end;
        } else if b[i] == b'\'' {
            // A char literal is 'x' or '\…'; anything else is a lifetime.
            let len = char_literal_len(rest);
            let text = &src[i..i + len];
            push(&mut code, text);
            push(&mut blank, &spaces(text));
            push(&mut comments, &spaces(text));
            i += len;
        } else {
            let c = rest.chars().next().unwrap();
            let text = &src[i..i + c.len_utf8()];
            push(&mut code, text);
            push(&mut blank, text);
            push(&mut comments, &spaces(text));
            i += c.len_utf8();
        }
    }
    (code, blank, comments)
}

fn ident_before(b: &[u8], i: usize) -> bool {
    i > 0 && (b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_')
}

/// The length of a raw string literal at the start of `s`, if one starts
/// there.
fn raw_string_len(s: &str) -> Option<usize> {
    let body = s.strip_prefix("br").or_else(|| s.strip_prefix('r'))?;
    let hashes = body.len() - body.trim_start_matches('#').len();
    let after = &body[hashes..];
    if !after.starts_with('"') {
        return None;
    }
    let close = format!("\"{}", "#".repeat(hashes));
    let end = after[1..].find(&close)? + 1 + close.len();
    Some(s.len() - body.len() + hashes + end)
}

/// The length of the char literal (or the lone `'` of a lifetime) at the
/// start of `s`.
fn char_literal_len(s: &str) -> usize {
    let mut chars = s.char_indices().skip(1);
    match chars.next() {
        Some((_, '\\')) => s.get(3..).and_then(|r| r.find('\'')).map_or(1, |n| n + 4),
        Some((_, c)) => {
            let after = 1 + c.len_utf8();
            if s[after..].starts_with('\'') {
                after + 1
            } else {
                1
            }
        }
        None => 1,
    }
}

/// The byte range of the `{…}` block that opens at or after `from` in
/// `blank`, braces included.
fn block_at(blank: &str, from: usize) -> Option<(usize, usize)> {
    let open = from + blank[from..].find('{')?;
    let mut depth = 0usize;
    for (k, c) in blank[open..].char_indices() {
        match c {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some((open, open + k + 1));
                }
            }
            _ => {}
        }
    }
    None
}

/// Blank `range` of each of the three views.
fn blank_range(src: &mut Source, (from, to): (usize, usize)) {
    for view in [&mut src.code, &mut src.blank, &mut src.comments] {
        let cut = spaces(&view[from..to]);
        view.replace_range(from..to, &cut);
    }
}

/// Read and split `path`, with its `#[cfg(test)]` modules blanked.
fn source(path: &Path) -> Source {
    let text = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
    let (code, blank, comments) = lex(&text);
    let file = path.strip_prefix(root()).unwrap_or(path).to_string_lossy().into_owned();
    let mut src = Source { file, code, blank, comments };
    let mut from = 0;
    while let Some(at) = src.blank[from..].find("#[cfg(test)]").map(|n| from + n) {
        let after = at + "#[cfg(test)]".len();
        let next = src.blank[after..].trim_start();
        if next.starts_with("mod ") {
            let range = block_at(&src.blank, after).expect("a test module's block");
            blank_range(&mut src, (at, range.1));
            from = range.1;
        } else {
            from = after;
        }
    }
    src
}

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let p = e.path();
        if p.is_dir() {
            rust_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "rs") {
            out.push(p);
        }
    }
}

/// The app's `src/` and every crate's `src/`: the production sources.
fn sources() -> Vec<Source> {
    let mut files = Vec::new();
    rust_files(&root().join("src"), &mut files);
    for krate in std::fs::read_dir(root().join("crates")).unwrap().flatten() {
        // hut-kit is kit, the devkit CLI the app bundles, not app code: its "peers" are other Claude
        // sessions, its listener is kit trace's dev server, and the rule here is about the app.
        if krate.file_name() == "hut-kit" {
            continue;
        }
        rust_files(&krate.path().join("src"), &mut files);
    }
    files.sort();
    files.iter().map(|f| source(f)).collect()
}

fn app_source(rel: &str) -> Source {
    source(&root().join(rel))
}

// --- the words -----------------------------------------------------------------

/// Words that name the paired-device feature and nothing else in this
/// codebase. Discovery (D1, D6) is not one of them: mDNS is allowed now, and
/// its code should say "host" or "neighbor" rather than "peer".
const PEER_WORDS: &[&str] = &["peer", "peers", "pairing", "pairings", "paired", "unpair", "unpaired"];

/// Identifiers that contain a peer word but belong to the OS or a library:
/// a socket's other end, not a paired device.
const FOREIGN_IDENTS: &[&str] = &[
    "peer_addr",
    "peer_cred",
    // rustls's error variant (rustls::Error::PeerIncompatible), not a pairing.
    "PeerIncompatible",
];

/// `ident` split into lowercase words: at `_`, `-`, and CamelCase humps.
fn words(ident: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in ident.split(|c: char| !c.is_ascii_alphanumeric()) {
        let mut word = String::new();
        let chars: Vec<char> = part.chars().collect();
        for (k, &c) in chars.iter().enumerate() {
            let hump = c.is_ascii_uppercase()
                && k > 0
                && (chars[k - 1].is_ascii_lowercase()
                    || chars.get(k + 1).is_some_and(|n| n.is_ascii_lowercase()) && chars[k - 1].is_ascii_uppercase());
            if hump && !word.is_empty() {
                out.push(std::mem::take(&mut word).to_ascii_lowercase());
            }
            word.push(c);
        }
        if !word.is_empty() {
            out.push(word.to_ascii_lowercase());
        }
    }
    out
}

fn is_peer_name(name: &str) -> bool {
    !FOREIGN_IDENTS.contains(&name) && words(name).iter().any(|w| PEER_WORDS.contains(&w.as_str()))
}

/// Every identifier-like token in `code` (identifiers, and the words of
/// string literals) with its line number.
fn tokens(code: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    for (n, line) in code.lines().enumerate() {
        for tok in line.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
            if !tok.is_empty() {
                out.push((n + 1, tok));
            }
        }
    }
    out
}

/// The migration that drops a device's anchors from an old document names
/// what it drops: it (doc comment, attributes and body) is the one place the
/// words stay.
fn without_the_migration(mut src: Source) -> Source {
    if src.file == "src/anchors.rs" {
        if let Some(at) = src.blank.find("fn drop_removed_peer_anchors") {
            let range = block_at(&src.blank, at).expect("the migration's body");
            // Back over the doc comment and attributes right above it.
            let mut start = src.blank[..at].rfind('\n').map_or(0, |n| n + 1);
            while start > 0 {
                let prev = src.blank[..start - 1].rfind('\n').map_or(0, |n| n + 1);
                let (code, comment) = (src.code[prev..start].trim(), src.comments[prev..start].trim());
                if code.starts_with("#[") || (code.is_empty() && comment.starts_with("///")) {
                    start = prev;
                } else {
                    break;
                }
            }
            blank_range(&mut src, (start, range.1));
        }
        src.code = src.code.replace("drop_removed_peer_anchors", "drop_removed_xxxx_anchors");
    }
    src
}

// --- the scans -------------------------------------------------------------------

#[test]
fn the_word_split_is_precise() {
    // Guards the scans below: a split that missed these would pass vacuously,
    // and one that flagged the others would fail on code that has nothing to
    // do with pairing.
    let flagged = ["peer_list", "PeerConn", "PairingStore", "workspace_peers", "peer", "pairing_set_enabled"];
    for flagged in flagged.into_iter().chain(["unpair"]) {
        assert!(is_peer_name(flagged), "{flagged} not flagged: {:?}", words(flagged));
    }
    for fine in ["pair", "pty_pair", "PAIR_WAIT", "pair_deadline", "version_pair", "peer_addr", "repair", "compare", "device_key", "mdns_sd"] {
        assert!(!is_peer_name(fine), "{fine} flagged: {:?}", words(fine));
    }
    let (code, _, comments) = lex("let a = \"peer://x\"; // a paired device\nlet b = '\"'; /* peer */ let c = r#\"pair\"#;");
    assert!(code.contains("\"peer://x\"") && !code.contains("paired") && !code.contains("/* peer */"), "{code}");
    assert!(comments.contains("a paired device") && comments.contains("/* peer */"), "{comments}");
    assert!(code.contains("r#\"pair\"#"), "{code}");
}

#[test]
fn the_peer_module_is_gone() {
    assert!(!root().join("src/peer").exists(), "src-tauri/src/peer/ still exists");
    for file in ["src/main.rs", "src/lib.rs"] {
        assert!(!app_source(file).code.contains("mod peer;"), "{file} still declares mod peer");
    }
}

/// Every name in lib.rs's `generate_handler![…]` lists, with its path. The
/// registry moved there from main.rs when the app became a library (main.rs
/// is the desktop binary's two-line entry point).
fn tauri_commands() -> Vec<String> {
    let lib = app_source("src/lib.rs");
    let mut out = Vec::new();
    let mut rest = lib.code.as_str();
    while let Some(start) = rest.find("generate_handler![") {
        let body = &rest[start + "generate_handler![".len()..];
        // `#[cfg(desktop)]` attributes sit inside the list, so its end is the
        // `]` that brings the bracket depth back to zero, not the first one.
        let mut depth = 1;
        let end = body
            .char_indices()
            .find(|&(_, c)| {
                depth += match c {
                    '[' => 1,
                    ']' => -1,
                    _ => 0,
                };
                depth == 0
            })
            .expect("the registry closes")
            .0;
        out.extend(
            body[..end]
                .split(',')
                .map(|s| s.lines().filter(|l| !l.trim_start().starts_with("#[")).collect::<String>().trim().to_string())
                .filter(|s| !s.is_empty()),
        );
        rest = &body[end..];
    }
    assert!(!out.is_empty(), "lib.rs registers commands");
    out
}

#[test]
fn no_tauri_command_is_about_pairing() {
    let commands = tauri_commands();
    assert!(commands.iter().any(|c| c.ends_with("anchors_load")), "the registry parsed: {commands:?}");
    let peer: Vec<&String> = commands.iter().filter(|c| c.split("::").any(is_peer_name)).collect();
    assert!(peer.is_empty(), "Tauri commands about pairing: {peer:?}");
}

/// Every command name a `web/dispatch.rs` match arm starts with.
fn dispatch_commands() -> BTreeSet<String> {
    let dispatch = app_source("src/web/dispatch.rs");
    let mut out = BTreeSet::new();
    for line in dispatch.code.lines() {
        let Some((pat, _)) = line.trim_start().split_once("=>") else { continue };
        let pat = pat.trim();
        if !pat.starts_with('"') {
            continue;
        }
        for alt in pat.split('|') {
            let alt = alt.trim().split(" if ").next().unwrap().trim();
            if let Some(name) = alt.strip_prefix('"').and_then(|a| a.strip_suffix('"')) {
                out.insert(name.to_string());
            }
        }
    }
    out
}

#[test]
fn no_dispatch_command_is_about_pairing() {
    let commands = dispatch_commands();
    assert!(commands.contains("fs_list") && commands.contains("anchors_load"), "the arms parsed: {commands:?}");
    let peer: Vec<&String> = commands.iter().filter(|c| is_peer_name(c)).collect();
    assert!(peer.is_empty(), "web::dispatch commands about pairing: {peer:?}");
    let dispatch = app_source("src/web/dispatch.rs");
    for gone in ["\"peer\"", "peer_target", "peer_route", "peer_companion_target"] {
        assert!(!dispatch.code.contains(gone), "web/dispatch.rs still routes {gone}");
    }
}

#[test]
fn there_is_no_th_peer_subcommand() {
    let cli = app_source("src/cli.rs");
    let argv = cli.code.find("\"web\" | \"install-cli\"").expect("the subcommand allowlist in cli::parse");
    let line = cli.code[argv..].lines().next().unwrap();
    assert!(!line.contains("\"peer\""), "`th peer` is still let through to clap: {line}");
    let start = cli.blank.find("enum Cmd {").expect("cli.rs's enum Cmd");
    let (from, to) = block_at(&cli.blank, start).unwrap();
    let variants: Vec<&str> = cli.code[from + 1..to - 1]
        .lines()
        .map(str::trim)
        .filter(|l| l.chars().next().is_some_and(|c| c.is_ascii_uppercase()))
        .map(|l| l.split(|c: char| !c.is_ascii_alphanumeric()).next().unwrap())
        .collect();
    assert!(variants.contains(&"Web") && variants.contains(&"Remote"), "enum Cmd parsed: {variants:?}");
    let peer: Vec<&&str> = variants.iter().filter(|v| is_peer_name(v)).collect();
    assert!(peer.is_empty(), "`th` subcommands about pairing: {peer:?}");
}

#[test]
fn no_event_is_about_pairing() {
    let mut found = Vec::new();
    for src in sources().into_iter().map(without_the_migration) {
        for (n, line) in src.code.lines().enumerate() {
            for lit in line.split('"').skip(1).step_by(2) {
                let Some((scheme, path)) = lit.split_once("://") else { continue };
                let is_scheme = !scheme.is_empty() && scheme.chars().all(|c| c.is_ascii_lowercase());
                if is_scheme && (is_peer_name(scheme) || is_peer_name(path)) {
                    found.push(format!("{}:{}: {lit}", src.file, n + 1));
                }
            }
        }
    }
    assert!(found.is_empty(), "events about pairing (peer://…, workspace://peers): {found:#?}");
}

/// The carriers a local or SSH workspace had when pairing went.
const CARRIERS: &[&str] = &["App", "Session", "SshChannel"];

/// The one carrier added since: the opt-in tailnet listener (2026-11-06).
const ADDED_CARRIER: &str = "Tailnet";

/// Whether `variants` (the names of `enum Carrier`) are the existing
/// carriers, with or without `Tailnet`, and nothing else.
fn check_carriers(variants: &[String]) -> Result<(), String> {
    let missing: Vec<&&str> = CARRIERS.iter().filter(|c| !variants.iter().any(|v| v == *c)).collect();
    let extra: Vec<&String> =
        variants.iter().filter(|v| !CARRIERS.contains(&v.as_str()) && v.as_str() != ADDED_CARRIER).collect();
    if !missing.is_empty() || !extra.is_empty() {
        return Err(format!("carriers {variants:?}: missing {missing:?}, not allowed {extra:?}"));
    }
    Ok(())
}

/// The variant names of `pub enum {name}` in hut-proto's caps.rs.
fn cap_enum(name: &str) -> Vec<String> {
    let caps = source(&root().join("crates/hut-proto/src/caps.rs"));
    let at = caps.blank.find(&format!("pub enum {name} {{")).unwrap_or_else(|| panic!("caps.rs has no enum {name}"));
    let (from, to) = block_at(&caps.blank, at).unwrap();
    // A variant may carry data (`Tailnet { .. }`, `Tailnet(..)`): its name
    // is the identifier it starts with, and its fields are skipped.
    let body = &caps.blank[from + 1..to - 1];
    let mut out = Vec::new();
    let (mut depth, mut start) = (0usize, 0usize);
    for (k, c) in body.char_indices().chain([(body.len(), ',')]) {
        match c {
            '{' | '(' => depth += 1,
            '}' | ')' => depth -= 1,
            ',' if depth == 0 => {
                let item = caps.code[from + 1 + start..from + 1 + k].trim();
                let name: String = item.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
                if !name.is_empty() {
                    out.push(name);
                }
                start = k + 1;
            }
            _ => {}
        }
    }
    out
}

#[test]
fn the_carrier_check_allows_tailnet_and_nothing_else() {
    // Guards the cap table test below: today's carriers pass, with or
    // without Tailnet; Device, Refused, or any other new carrier fails, and
    // so does losing one of the three.
    let v = |names: &[&str]| names.iter().map(|n| n.to_string()).collect::<Vec<_>>();
    assert_eq!(check_carriers(&v(&["App", "Session", "SshChannel"])), Ok(()));
    assert_eq!(check_carriers(&v(&["App", "Session", "SshChannel", "Tailnet"])), Ok(()));
    for bad in [
        v(&["App", "Session", "SshChannel", "Device"]),
        v(&["App", "Session", "SshChannel", "Refused"]),
        v(&["App", "Session", "SshChannel", "Tailnet", "Quic"]),
        v(&["App", "Session", "Tailnet"]),
    ] {
        assert!(check_carriers(&bad).is_err(), "{bad:?} passed");
    }
}

#[test]
fn the_cap_table_knows_only_local_and_ssh_workspaces() {
    assert_eq!(cap_enum("ConnKind"), ["Local", "Ssh"], "a conn names this machine or an SSH host");
    let carriers = cap_enum("Carrier");
    assert!(carriers.contains(&"SshChannel".to_string()), "enum Carrier parsed: {carriers:?}");
    check_carriers(&carriers).unwrap_or_else(|e| panic!("the carriers are a local or SSH workspace's, plus Tailnet: {e}"));
    let caps = source(&root().join("crates/hut-proto/src/caps.rs"));
    assert!(!caps.code.contains("DEVICE_COMMANDS"), "caps.rs still lists what a paired device's app runs");
}

#[test]
fn nothing_serves_a_paired_client_its_workspace_document() {
    // The app published its anchors for conch-server so a paired client could
    // mirror them (`hut_core::workspace_doc`); nothing asks for them now.
    assert!(
        !root().join("crates/hut-core/src/workspace_doc.rs").exists(),
        "crates/hut-core/src/workspace_doc.rs still exists"
    );
    let mut found = Vec::new();
    for src in sources() {
        for (n, tok) in tokens(&src.code) {
            if tok == "workspace_doc" || tok == "publish_for_server" || tok == "publish_to" {
                found.push(format!("{}:{n}: {tok}", src.file));
            }
        }
    }
    assert!(found.is_empty(), "the published workspace document is still wired: {found:#?}");
}

#[test]
fn leftover_pairing_state_is_neither_read_nor_deleted() {
    // `~/.term.hut/peer/` stays on disk as the user left it: no code names
    // it, so nothing reads it and nothing (housekeeping, reset) removes it.
    let mut found = Vec::new();
    for src in sources() {
        for (n, line) in src.code.lines().enumerate() {
            if line.contains(".term.hut/peer") || line.contains("join(\"peer\")") || line.contains("\"pairings.json\"") {
                found.push(format!("{}:{}: {}", src.file, n + 1, line.trim()));
            }
        }
    }
    assert!(found.is_empty(), "code still reaches for ~/.term.hut/peer: {found:#?}");
}

#[test]
fn no_code_names_a_peer_or_a_pairing() {
    let mut found = Vec::new();
    for src in sources().into_iter().map(without_the_migration) {
        for (n, tok) in tokens(&src.code) {
            // rustls's accessor for the other end's certificate chain (D2): a
            // TLS name in the direct link, not a paired device.
            if tok == "peer_certificates" && is_direct_link(&src.file) {
                continue;
            }
            if is_peer_name(tok) {
                found.push(format!("{}:{n}: {tok}", src.file));
            }
        }
    }
    let files: BTreeSet<&str> = found.iter().map(|f| f.split(':').next().unwrap()).collect();
    assert!(found.is_empty(), "{} peer names left in {files:?}: {found:#?}", found.len());
}

/// Phrases that describe pairing as a feature this code has. Plain words
/// like "peer" stay legal in comments: the replay buffer's "the peer
/// acknowledges" is the other end of a link, and "peer dep" is npm's.
const PEER_PHRASES: &[&str] = &[
    "paired device",
    "paired client",
    "paired peer",
    "paired machine",
    "paired workstation",
    "device pairing",
    "pairing store",
    "the pairing",
    "peer transport",
    "peertransport",
    "peerconn",
    "peer link",
    "peer listener",
    "peer route",
    "peer port",
    "peer rpc",
    "server_peer",
    "serverpeer",
    "server/peer",
    "mtls",
    "device approval",
    "approve a device",
    "approve device",
];

#[test]
fn no_comment_describes_pairing_as_a_feature() {
    let mut found = Vec::new();
    for src in sources().into_iter().map(without_the_migration) {
        for (n, line) in src.comments.lines().enumerate() {
            let lower = line.to_ascii_lowercase();
            if let Some(p) = PEER_PHRASES.iter().find(|p| lower.contains(*p)) {
                found.push(format!("{}:{}: [{p}] {}", src.file, n + 1, line.trim()));
            }
        }
    }
    let files: BTreeSet<&str> = found.iter().map(|f| f.split(':').next().unwrap()).collect();
    assert!(found.is_empty(), "{} comments still describe pairing, in {files:?}: {found:#?}", found.len());
}

/// The `[dependencies]` table of src-tauri/Cargo.toml, by crate name.
fn app_dependencies() -> BTreeSet<String> {
    dependencies(&root().join("Cargo.toml"))
}

/// Every dependency table of the manifest at `path`, by crate name.
fn dependencies(path: &Path) -> BTreeSet<String> {
    let toml = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
    let mut out = BTreeSet::new();
    let mut in_deps = false;
    for line in toml.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_deps = line == "[dependencies]" || line.ends_with(".dependencies]");
            continue;
        }
        if in_deps && !line.starts_with('#') {
            if let Some((name, _)) = line.split_once('=') {
                out.insert(name.trim().to_string());
            }
        }
    }
    out
}

#[test]
fn the_peer_only_dependencies_are_gone() {
    // rcgen minted the paired device's certificate; D2 pins raw public keys,
    // so it stays out. mdns-sd is allowed again for discovery (D1, D6).
    // (`th web`'s own TLS keeps rustls through axum-server.)
    let deps = app_dependencies();
    assert!(deps.contains("hut-core") && deps.contains("axum-server"), "Cargo.toml parsed: {deps:?}");
    let left: Vec<&str> = ["rcgen"].into_iter().filter(|d| deps.contains(*d)).collect();
    assert!(left.is_empty(), "dependencies only pairing used: {left:?}");
}

#[test]
fn device_keys_and_discovery_are_allowed_again() {
    // D1: a device has its own key, and a running server is discoverable.
    // Nothing above flags them: their words are not peer words, and the
    // crates may name mDNS, TLS and the device's key. Invites, approval
    // between devices and peer RPC stay caught (the tests above).
    for ok in ["device_key", "DeviceKey", "mdns_sd", "discovery", "bonjour", "zeroconf", "DiscoveryEvent"] {
        assert!(!is_peer_name(ok), "{ok} flagged as pairing: {:?}", words(ok));
        assert!(!words(ok).iter().any(|w| TRUST_WORDS.contains(&w.as_str())), "{ok} flagged by the trust words");
    }
    for still in ["invite", "pairing", "peer_rpc"] {
        assert!(
            is_peer_name(still) || words(still).iter().any(|w| TRUST_WORDS.contains(&w.as_str())),
            "{still} is no longer caught"
        );
    }
}

// --- the tailnet listener, and what stays gone around it -------------------------------

/// Whether `file` (relative to src-tauri/) is conch-server's tailnet module,
/// the one place a crate may open a network listener.
fn is_tailnet_module(file: &str) -> bool {
    let file = file.replace('\\', "/");
    file == "crates/conch-server/src/tailnet.rs" || file.starts_with("crates/conch-server/src/tailnet/")
}

/// Names that open a network socket. A crate's sockets are Unix sockets
/// (the daemon's, ctl.sock, a holder's) and the SSH proxy's stdio.
const NET_LISTENERS: &[&str] = &["TcpListener", "TcpSocket", "UdpSocket", "socket2"];

/// Words that name invites or the mTLS identity: the pairing experiment's
/// machinery, forbidden in every crate source, direct-link modules included.
/// Discovery (D1, D6) is not one of them, and neither are TLS or certificates
/// (D2), which have their own list. The tailnet listener trusts tailscaled's
/// WhoIs, not a certificate. `rcgen` is not here: it has its own rule below.
const TRUST_WORDS: &[&str] = &["mtls", "invite", "invites", "invitation"];

/// Words that name TLS or a pinned certificate (D1, D2). The direct link needs
/// them, so only DIRECT_LINK_FILES, DIRECT_DIR and TLS_SCHEMA_FILES may name
/// them; every other crate source is still scanned for them. (The app's own `th web` TLS lives in
/// src/, which this scan leaves alone.)
const TLS_WORDS: &[&str] = &["tls", "rustls", "cert", "certs", "certificate", "certificates", "x509"];

/// The crate that builds the server's own self-signed certificate from its
/// identity key (D2). Allowed only in DIRECT_DIR, and never to mint a client
/// identity.
const RCGEN: &str = "rcgen";

/// The direct-link production files outside the server's direct module: the
/// client's DirectTransport (D1-D3) and its admission (D1, D5). Relative to
/// src-tauri/. Nothing else is exempt from the TLS and certificate words.
const DIRECT_LINK_FILES: &[&str] = &["crates/hut-client/src/direct.rs", "crates/hut-client/src/admission.rs"];

/// The server's direct-link module, relative to src-tauri/: every file in it
/// (the listener, admission, authorized keys, tests). The only place a crate
/// may name `rcgen`, and the only server code that may open the direct
/// listener (D3).
const DIRECT_DIR: &str = "crates/conch-server/src/direct/";

/// Production files outside the direct-link set that may name TLS and
/// certificate words, by exact path. hut-proto's identity.rs defines the
/// direct-link identity schema's `cert` field (design/plans/conch-direct.html
/// §3 D2). No other hut-proto file is exempt.
const TLS_SCHEMA_FILES: &[&str] = &["crates/hut-proto/src/identity.rs"];

/// Production files that may open a TCP listener, by exact path, beyond the
/// tailnet and direct modules. conch-server's doctor.rs binds 127.0.0.1 at a
/// port only to probe whether it is free: it never accepts or serves. No
/// broader exemption for TcpListener exists.
const PORT_PROBE_FILES: &[&str] = &["crates/conch-server/src/doctor.rs"];

fn norm(file: &str) -> String {
    file.replace('\\', "/")
}

/// Whether `file` is one of the direct-link modules: the client's two files,
/// or any file in the server's direct module.
fn is_direct_link(file: &str) -> bool {
    let file = norm(file);
    DIRECT_LINK_FILES.contains(&file.as_str()) || file.starts_with(DIRECT_DIR)
}

/// Whether `file` is one of the exempt schema files (`TLS_SCHEMA_FILES`).
fn is_tls_schema(file: &str) -> bool {
    TLS_SCHEMA_FILES.contains(&norm(file).as_str())
}

/// Whether `file` is one of the exempt port-probe files (`PORT_PROBE_FILES`).
fn is_port_probe(file: &str) -> bool {
    PORT_PROBE_FILES.contains(&norm(file).as_str())
}

/// Whether `file` is in the server's direct module (`DIRECT_DIR`).
fn is_server_direct(file: &str) -> bool {
    norm(file).starts_with(DIRECT_DIR)
}

/// Whether `tok` in `file` is forbidden: a trust word anywhere; a TLS or
/// certificate word outside the direct-link modules; `rcgen` outside the
/// server's direct module.
fn forbidden_in(file: &str, tok: &str) -> bool {
    let ws = words(tok);
    let has = |list: &[&str]| ws.iter().any(|w| list.contains(&w.as_str()));
    has(TRUST_WORDS)
        || (has(TLS_WORDS) && !is_direct_link(file) && !is_tls_schema(file))
        || (has(&[RCGEN]) && !is_server_direct(file))
}

/// Every forbidden token in `src`, as `file:line: token`.
fn scan_forbidden(src: &Source) -> Vec<String> {
    tokens(&src.code)
        .into_iter()
        .filter(|(_, tok)| forbidden_in(&src.file, tok))
        .map(|(n, tok)| format!("{}:{n}: {tok}", src.file))
        .collect()
}

/// The crates' production sources (not the app's `src/`).
fn crate_sources() -> Vec<Source> {
    sources().into_iter().filter(|s| s.file.replace('\\', "/").starts_with("crates/")).collect()
}

#[test]
fn the_tailnet_module_is_named_exactly() {
    assert!(is_tailnet_module("crates/conch-server/src/tailnet.rs"));
    assert!(is_tailnet_module("crates/conch-server/src/tailnet/whois.rs"));
    for not in ["crates/conch-server/src/daemon.rs", "crates/hut-core/src/tailnet.rs", "crates/conch-server/src/tailnets.rs", "src/tailnet.rs"] {
        assert!(!is_tailnet_module(not), "{not} counted as the tailnet module");
    }
}

#[test]
fn only_the_tailnet_module_opens_a_network_listener() {
    let mut found = Vec::new();
    // The direct listener (D3, all interfaces) is the other allowed one: DIRECT_DIR.
    // doctor.rs's port probe (PORT_PROBE_FILES) binds only to see if a port is free.
    for src in crate_sources()
        .into_iter()
        .filter(|s| !is_tailnet_module(&s.file) && !is_server_direct(&s.file) && !is_port_probe(&s.file))
    {
        for (n, tok) in tokens(&src.code) {
            if NET_LISTENERS.contains(&tok) {
                found.push(format!("{}:{n}: {tok}", src.file));
            }
        }
    }
    assert!(found.is_empty(), "network listeners outside the tailnet and direct modules: {found:#?}");
}

#[test]
fn the_schema_and_probe_exemptions_are_exact_paths() {
    assert!(is_tls_schema("crates/hut-proto/src/identity.rs"));
    assert!(!is_tls_schema("crates/hut-proto/src/keys.rs"), "only identity.rs of hut-proto is exempt");
    assert!(!is_tls_schema("crates/hut-proto/src/identity_extra.rs"));
    assert!(is_port_probe("crates/conch-server/src/doctor.rs"));
    assert!(!is_port_probe("crates/conch-server/src/daemon.rs"), "only doctor.rs may open a listener outside the tailnet and direct modules");
    assert!(forbidden_in("crates/hut-proto/src/keys.rs", "cert"), "TLS words still refused in other hut-proto files");
}

#[test]
fn the_tailnet_listener_never_binds_every_address() {
    // It binds only the host's tailnet addresses (100.64.0.0/10, fd7a:115c:a1e0::/48).
    let mut found = Vec::new();
    for src in crate_sources().into_iter().filter(|s| is_tailnet_module(&s.file)) {
        for (n, line) in src.code.lines().enumerate() {
            if ["0.0.0.0", "[::]", "UNSPECIFIED"].iter().any(|a| line.contains(a)) {
                found.push(format!("{}:{}: {}", src.file, n + 1, line.trim()));
            }
        }
    }
    assert!(found.is_empty(), "the tailnet listener binds an unspecified address: {found:#?}");
}

#[test]
fn no_crate_names_certificates_or_invites() {
    let mut found = Vec::new();
    for src in crate_sources() {
        found.extend(scan_forbidden(&src));
    }
    assert!(found.is_empty(), "TLS, certificate, invite or discovery code in the crates: {found:#?}");
}

#[test]
fn rcgen_is_named_only_in_the_servers_direct_module() {
    // rcgen builds the server's own self-signed certificate (D2). Nothing else
    // in a crate may name it, least of all to mint a client identity.
    let mut found = Vec::new();
    for src in crate_sources() {
        if is_server_direct(&src.file) {
            continue;
        }
        for (n, tok) in tokens(&src.code) {
            if words(tok).iter().any(|w| w == RCGEN) {
                found.push(format!("{}:{n}: {tok}", src.file));
            }
        }
    }
    assert!(found.is_empty(), "rcgen outside crates/conch-server/src/direct/: {found:#?}");
}

#[test]
fn a_non_direct_crate_file_using_tls_words_still_fails() {
    // The exemption is for the direct-link set only: the same TLS code in any
    // other crate file, the client's or the server's, is still caught.
    let snippet = "use rustls::ServerConfig;\nlet pin: x509::Certificate = todo!();\nlet c = TlsStream::new();\n";
    for file in ["crates/conch-server/src/daemon.rs", "crates/hut-client/src/lib.rs", "crates/hut-client/src/direct_helpers.rs"] {
        let (code, blank, comments) = lex(snippet);
        let src = Source { file: file.to_string(), code, blank, comments };
        let found = scan_forbidden(&src);
        for tok in ["rustls", "x509", "Certificate", "TlsStream"] {
            assert!(found.iter().any(|f| f.ends_with(&format!(": {tok}"))), "{tok} not caught in {file}: {found:#?}");
        }
    }
    // And the same snippet in a direct-link file is not forbidden.
    let (code, blank, comments) = lex(snippet);
    let direct = Source { file: "crates/hut-client/src/direct.rs".to_string(), code, blank, comments };
    assert!(scan_forbidden(&direct).is_empty(), "TLS words refused in the direct link: {:?}", scan_forbidden(&direct));
}

#[test]
fn the_direct_link_alone_may_name_tls_and_certificates() {
    let direct = "crates/hut-client/src/direct.rs";
    let admission = "crates/hut-client/src/admission.rs";
    let server_direct = "crates/conch-server/src/direct/mod.rs";
    let other = "crates/hut-client/src/lib.rs";
    let server = "crates/conch-server/src/daemon.rs";
    assert!(is_direct_link(direct) && is_direct_link(admission) && is_direct_link(server_direct));
    assert!(!is_direct_link("crates/conch-server/src/direct.rs"), "a sibling of the direct dir is not the direct dir");
    assert!(!is_direct_link("crates/hut-client/src/admission_extra.rs"));
    assert!(!is_direct_link(server) && !is_direct_link(other));
    // The exemption is live: the real modules do name TLS, and they are scanned.
    for file in [direct, admission, server_direct] {
        assert!(crate_sources().iter().any(|s| s.file.replace('\\', "/") == file), "{file} is one of the crate sources");
    }
    let module = crate_sources().into_iter().find(|s| s.file.replace('\\', "/") == direct).unwrap();
    assert!(tokens(&module.code).iter().any(|(_, t)| words(t).iter().any(|w| w == "rustls")), "{direct} names no rustls");
    // TLS and certificate words: allowed in the direct-link set, refused in every other crate file.
    for tok in ["rustls", "TlsStream", "cert_der", "ServerCertVerifier", "x509"] {
        for ok in [direct, admission, server_direct] {
            assert!(!forbidden_in(ok, tok), "{tok} refused in {ok}");
        }
        assert!(forbidden_in(other, tok), "{tok} allowed in {other}");
        assert!(forbidden_in(server, tok), "{tok} allowed in {server}");
    }
    // mTLS and invite words: still refused in every direct-link file.
    for tok in ["mtls", "MtlsIdentity", "invite", "Invites", "invitation"] {
        for ok in [direct, admission, server_direct] {
            assert!(forbidden_in(ok, tok), "{tok} allowed in {ok}");
        }
    }
    // rcgen: refused in the client's direct-link files, allowed only in the server's direct module.
    assert!(forbidden_in(direct, "rcgen") && forbidden_in(admission, "rcgen"));
    assert!(!forbidden_in(server_direct, "rcgen"), "rcgen refused in the server's direct module");
    assert!(forbidden_in(server, "rcgen") && forbidden_in("crates/conch-server/src/identity.rs", "rcgen"));
}

#[test]
fn no_crate_depends_on_a_certificate_stack() {
    // TLS is allowed (D2), and so is mDNS (D1, D6); certificates and the
    // x509 stacks stay out while the default is pinned raw keys. rcgen is the
    // one exception, and only for conch-server, whose direct module builds the
    // server's own certificate.
    let mut found = Vec::new();
    for krate in std::fs::read_dir(root().join("crates")).unwrap().flatten() {
        let manifest = krate.path().join("Cargo.toml");
        if !manifest.exists() {
            continue;
        }
        let banned: &[&str] = if krate.file_name() == "conch-server" {
            &["native-tls", "openssl", "x509-parser"]
        } else {
            &["native-tls", "openssl", RCGEN, "x509-parser"]
        };
        let deps = dependencies(&manifest);
        found.extend(deps.iter().filter(|d| banned.contains(&d.as_str())).map(|d| format!("{}: {d}", manifest.display())));
    }
    assert!(found.is_empty(), "crates depending on a certificate stack: {found:?}");
}

// --- an existing user's state, end to end ------------------------------------------

/// Where the app keeps anchors.json under `home` (Tauri's app config dir).
fn anchors_json(home: &Path) -> PathBuf {
    let conf: Value = serde_json::from_str(&std::fs::read_to_string(root().join("tauri.conf.json")).unwrap()).unwrap();
    let id = conf["identifier"].as_str().expect("tauri.conf.json identifier");
    let base = if cfg!(target_os = "macos") { home.join("Library/Application Support") } else { home.join(".config") };
    base.join(id).join("anchors.json")
}

/// What pairing left in `~/.term.hut/peer/`: the switch that had the
/// experiment on, a pairing, and a device key.
const LEFTOVERS: &[(&str, &str)] = &[
    ("enabled", "on\n"),
    ("pairings.json", "{\"pairings\":[{\"id\":\"peer-ab\",\"displayName\":\"studio\",\"fingerprint\":\"ab\"}]}\n"),
    ("device.key", "-----BEGIN PRIVATE KEY-----\nnot a real key\n-----END PRIVATE KEY-----\n"),
];

/// An app started over a home a pairing user left behind: its anchors
/// include a device's workspaces, and `~/.term.hut/peer/` holds the
/// experiment's state. The app starts, `anchors_load` answers without a
/// `loadError` and without the device's anchors, local and SSH anchors come
/// back as they were, and the leftover files are still there, byte for
/// byte, after the app has run and saved.
#[test]
fn an_upgraded_install_loads_without_its_device_anchors_and_keeps_the_leftovers() {
    if !enabled("no_peer") {
        return;
    }
    let local_dir = std::env::temp_dir();
    let local = local_dir.to_string_lossy().into_owned();
    let doc = json!({
        "anchors": [
            { "id": "local", "path": local, "agentId": null },
            { "id": "ssh", "path": "/srv/app", "connection": { "host": "box", "user": "me", "port": 2222 } },
            { "id": "dev", "path": "/Users/me/proj", "connection": { "kind": "peer", "id": "peer-ab" } },
            { "id": "mirror", "path": "/Users/me/other", "origin": "peer-ab",
              "connection": { "kind": "peer", "id": "peer-ab" } },
        ],
        "activeAnchorId": "dev",
    });
    let seeded = doc.clone();
    let app = Daemon::start("no-peer-upgrade", DaemonOpts::default(), move |home| {
        let path = anchors_json(home);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, serde_json::to_string_pretty(&seeded).unwrap()).unwrap();
        let peer = home.join(".term.hut/peer");
        std::fs::create_dir_all(&peer).unwrap();
        for (name, text) in LEFTOVERS {
            std::fs::write(peer.join(name), text).unwrap();
        }
    });
    let mut c = app.client();

    let loaded = c.call("anchors_load", json!({})).unwrap_or_else(|e| panic!("anchors_load: {e}; log:\n{}", app.log()));
    assert!(loaded.get("loadError").is_none(), "{loaded}");
    let anchors = loaded["anchors"].as_array().expect("anchors");
    let ids: Vec<&str> = anchors.iter().filter_map(|a| a["id"].as_str()).collect();
    assert_eq!(ids, ["local", "ssh"], "the device's anchors are dropped: {loaded}");
    assert_eq!(anchors[1], doc["anchors"][1], "the SSH anchor is untouched");
    assert_eq!(loaded["activeAnchorId"], Value::Null, "the active anchor was on the device");

    // A save, and the file drops them for good; the leftovers stay.
    c.call("anchors_apply", json!({ "ops": [{ "op": "setActive", "id": "ssh" }] })).expect("anchors_apply");
    let on_disk: Value = serde_json::from_str(&std::fs::read_to_string(anchors_json(&app.home)).unwrap()).unwrap();
    let ids: Vec<&str> = on_disk["anchors"].as_array().unwrap().iter().filter_map(|a| a["id"].as_str()).collect();
    assert_eq!(ids, ["local", "ssh"], "{on_disk}");
    for (name, text) in LEFTOVERS {
        let path = app.home.join(".term.hut/peer").join(name);
        assert_eq!(std::fs::read_to_string(&path).ok().as_deref(), Some(*text), "{} was touched", path.display());
    }
    let log = app.log();
    let lines: Vec<&str> = log.lines().filter(|l| l.contains("[anchors]") && l.contains('2')).collect();
    assert_eq!(lines.len(), 1, "one log line says the two device anchors went:\n{log}");
}
