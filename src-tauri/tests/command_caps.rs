//! T0.3: the command inventory meta-test (docs/plans/remote-server.md,
//! "Capabilities"). Every command in `src/web/dispatch.rs` whose arm reads a
//! `conn` argument must appear exactly once in `hut_proto::caps::COMMAND_CAPS`,
//! mapped to one capability or declared `LocalOnly`, and classed as a read or
//! a mutation. A new conn-taking command therefore can't ship without a
//! decision about where it runs for a remote workspace and whether a lost
//! request may be resent.
//!
//! The parser is deliberately plain text: a match arm is a line that starts
//! with one or more quoted command names joined by `|` and followed by `=>`,
//! and its body runs until the next such line. An arm takes `conn` when its
//! body contains `"conn"` or expands `lsp_args!()` (whose tuple ends with the
//! `conn` arg). The `#[cfg(test)]` module at the bottom of dispatch.rs is not
//! scanned.

use std::collections::{BTreeMap, BTreeSet};

use hut_proto::caps::command_caps;

const DISPATCH: &str = include_str!("../src/web/dispatch.rs");

/// The command names an arm-start line matches, if it is one.
fn arm_names(line: &str) -> Option<Vec<String>> {
    let (pat, _) = line.trim_start().split_once("=>")?;
    let pat = pat.trim();
    if !pat.starts_with('"') {
        return None;
    }
    let mut names = Vec::new();
    for alt in pat.split('|') {
        let name = alt.trim().strip_prefix('"')?.strip_suffix('"')?;
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') {
            return None;
        }
        names.push(name.to_string());
    }
    Some(names)
}

/// Every dispatch command whose arm reads `conn`.
fn conn_commands(src: &str) -> BTreeSet<String> {
    let src = src.split("#[cfg(test)]").next().unwrap();
    let mut out = BTreeSet::new();
    let mut current: Option<(Vec<String>, String)> = None;
    let mut flush = |arm: Option<(Vec<String>, String)>, out: &mut BTreeSet<String>| {
        if let Some((names, body)) = arm {
            if body.contains("\"conn\"") || body.contains("lsp_args!()") {
                out.extend(names);
            }
        }
    };
    for line in src.lines() {
        if let Some(names) = arm_names(line) {
            flush(current.take(), &mut out);
            current = Some((names, String::new()));
        }
        if let Some((_, body)) = current.as_mut() {
            body.push_str(line);
            body.push('\n');
        }
    }
    flush(current, &mut out);
    out
}

#[test]
fn the_parser_sees_the_known_conn_commands() {
    // Guards the parser itself: if these vanish, dispatch.rs changed shape and
    // the inventory below would pass vacuously.
    let found = conn_commands(DISPATCH);
    for cmd in ["fs_list", "fs_write_text", "content_search", "git_status", "lsp_hover", "pty_spawn", "new_agent_launch"] {
        assert!(found.contains(cmd), "parser missed {cmd}; found {found:?}");
    }
    for local in ["cli_status", "font_families", "peer_list", "nav_probe"] {
        assert!(!found.contains(local), "{local} takes no conn");
    }
}

#[test]
fn every_conn_command_has_exactly_one_cap_entry() {
    let mut table: BTreeMap<&str, usize> = BTreeMap::new();
    for cap in command_caps() {
        *table.entry(cap.name).or_default() += 1;
    }
    let dupes: Vec<_> = table.iter().filter(|(_, n)| **n > 1).map(|(c, _)| *c).collect();
    assert!(dupes.is_empty(), "listed more than once in COMMAND_CAPS: {dupes:?}");

    let missing: Vec<_> = conn_commands(DISPATCH).into_iter().filter(|c| !table.contains_key(c.as_str())).collect();
    assert!(
        missing.is_empty(),
        "{} conn-taking dispatch commands have no hut_proto::caps::COMMAND_CAPS entry \
         (map each to a Cap or Route::LocalOnly, with a RequestClass): {missing:?}",
        missing.len()
    );
}

#[test]
fn the_cap_table_names_only_real_conn_commands() {
    let conn = conn_commands(DISPATCH);
    let stale: Vec<_> = command_caps().iter().map(|c| c.name).filter(|c| !conn.contains(*c)).collect();
    assert!(stale.is_empty(), "COMMAND_CAPS lists commands dispatch.rs doesn't route with a conn: {stale:?}");
}
