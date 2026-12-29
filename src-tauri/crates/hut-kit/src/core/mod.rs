//! The shared core of the Rust kit: what every command module builds on.
//!
//! Each file ports one concern of kit/bin/kit (and its helpers in kit/bin/*.py), with the Python
//! names in its docs so a port can find its counterpart:
//!
//! | module | what | Python |
//! |---|---|---|
//! | [`config`] | `.devkit.toml` as typed structs ([`config::Manifest`]), `fnmatch` globs; any TOML file as a [`pyjson::Py`] (`load_toml`, `user_toml`) | `load`, `match`, `tomllib` |
//! | [`repo`] | the checkout, the main checkout, git dirs, kit's state dirs, path spelling | `toplevel`, `root_of`, `state_dir`, `rev`, `is_dirty` |
//! | [`integration`] | the integration branch and its source, the epic flow (hut_core's order) | `integration`, `integration_source`, `flow`, `home_branch`, `active_epic` |
//! | [`worktree`] | worktrees and jj workspaces, `integrated`, land targets, removal | `worktrees`, `integrated`, `ws_target`, `jj_unlanded`, `remove_worktree` |
//! | [`state`] | activity markers, session files, ~/.config/devkit, ~/.local/state/devkit | `activity`, `set_activity`, `session_file`, `user_config` |
//! | [`run`] | git and shell runners with kit's semantics | `git`, `run_git` |
//! | [`jj`] | jj: the binary (`KIT_JJ`), workspaces, changes, kit's land tools | bin/jjvcs.py |
//! | [`jobs`] | what kit is doing now (landings, releases, runs), for `kit jobs` | new here |
//! | [`forge`] | the forges repos live on (forges.toml), their API kind and token | new here |
//! | [`hosts`] | hosts.toml's named machines and resolving NAME to a reachable user@addr | bin/hosts.py |
//! | [`http`] | HTTP through curl (the token in a config on its stdin), urllib's error words, URL encodings | `urllib.request`, `urllib.parse` |
//! | [`notify`] | desktop notifications, off under `KIT_NO_NOTIFY` | `notify_cmd`, `notify` |
//! | [`procs`] | processes left in a worktree, reaping them | `process_table`, `processes_in`, `reap` |
//! | [`kit`] | kit running itself (setup-worktree, verify, sync) and what follows main moving | `spawn`, `spawn_verify`, `after_main_moved` |
//! | [`pyjson`] | JSON byte-for-byte as Python's `json.dumps` (or JavaScript's `JSON.stringify`) writes it; parsing as `json.loads` | `json.dumps`, `json.loads` |
//! | [`sys`] | `print`, `subprocess.run`, `shutil.which`, `os.path`, `execvp`, `strerror`, a temp dir | the standard library |
//! | [`time`] | UNIX time, `datetime.fromisoformat`, JavaScript's `Date.parse`/`toISOString`, local time | `datetime`, `Date` |
//! | [`pyre`] | Python `re` patterns (`[[value]]` pins) as fancy_regex reads them | `re` |
//!
//! Conventions: functions take the checkout (`top`) or main checkout (`root`) explicitly, return
//! `Option`/`Result` where Python returned None or raised, and never print except where the
//! Python did (removal notes go to a `log` writer the caller picks). Text a test or term.hut
//! parses is produced here exactly as the Python does.

pub mod config;
pub mod drivers;
pub mod forge;
pub mod hosts;
pub mod http;
pub mod data;
pub mod integration;
pub mod jj;
pub mod jobs;
pub mod kit;
pub mod notify;
pub mod procs;
pub mod pyjson;
pub mod pyre;
pub mod repo;
pub mod run;
pub mod state;
pub mod sys;
pub mod time;
pub mod worktree;

/// Python's `repr()` of a str: single quotes unless the text holds one and no double quote;
/// backslashes, the quote, `\n`, `\r`, `\t` and other control characters escaped.
pub fn pyrepr(s: &str) -> String {
    let q = if s.contains('\'') && !s.contains('"') { '"' } else { '\'' };
    let mut out = String::with_capacity(s.len() + 2);
    out.push(q);
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c == q => {
                out.push('\\');
                out.push(c);
            }
            c if (c as u32) < 0x20 || c as u32 == 0x7f => out.push_str(&format!("\\x{:02x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push(q);
    out
}

#[cfg(test)]
mod tests {
    use super::pyrepr;

    #[test]
    fn repr_like_python() {
        assert_eq!(pyrepr("a b"), "'a b'");
        assert_eq!(pyrepr("it's"), "\"it's\"");
        assert_eq!(pyrepr("a'\"b"), "'a\\'\"b'");
        assert_eq!(pyrepr("x\ny\\"), "'x\\ny\\\\'");
    }
}
