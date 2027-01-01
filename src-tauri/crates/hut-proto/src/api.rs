// `th api list` / `th api describe` (#60): every method a conch-server daemon
// knows, with its request class and a JSON example, generated from the cap
// table (`caps.rs`) so the listing can't drift from what routes and resends.
//
// [`methods`] walks the table in its order: every `conn`-taking dispatch
// command (`command_caps`), the [`COMPANIONS`] served beside them, the
// `term.*` and `layout.*` requests, then the events the `term` and `layout`
// capabilities push. Each row is a [`Method`]: its route (a capability, the
// app, or an SSH workspace's own channel), its class, whether the daemon
// answers it (its capability is among those the daemon serves), and an
// example of its args (a request) or payload (an event) from [`example`].
// conch-server adds its `ctl.sock` verbs (`th split/send/read/wait`) in front
// and answers the whole list over `ctl.sock`, so `th api` shows what the
// running daemon serves rather than what `th`'s own build would.
//
// The examples are what keeps the shapes honest: this crate's tests parse
// every `term.*` example into its `term.rs` type, and conch-server's parse the
// layout and ctl examples into theirs and check every dispatch example's
// keys against the args its handler reads. A row with no example fails the
// tests, so a new row can't be listed without one.
//
// A served command's args are the dispatch command's (camelCase) without
// `conn`, which only routes (conch-server `handlers.rs`); a row the app runs
// itself (local-only, or a terminal on its SSH channel) takes the web
// dispatch's args, `conn` included.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::caps::{command_caps, layout_requests, mods_requests, term_requests, update_requests, Cap, CommandCap, RequestClass, Route};
use crate::caps::{COMPANIONS, LAYOUT_EVENTS, MODS_EVENTS, TERM_EVENTS};
use crate::recovery::classify;

/// Where a method is answered (`Method::on`) besides a capability's name.
pub const ON_APP: &str = "app";
pub const ON_SSH: &str = "ssh";
pub const ON_CTL: &str = "ctl";

/// One method of the API.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Method {
    pub name: String,
    /// `"request"` or `"event"`.
    pub kind: String,
    /// `"read"` or `"mutation"`; none for an event.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub class: Option<String>,
    /// The capability (`fs`, `term`, …) that serves or pushes it; [`ON_APP`]
    /// for a command the app runs itself, [`ON_SSH`] for one on an SSH
    /// workspace's own channel, [`ON_CTL`] for a `ctl.sock` verb.
    pub on: String,
    /// Whether the daemon answers it (or, for an event, pushes it).
    pub served: bool,
    /// The args (a request) or payload (an event), as JSON.
    pub example: Value,
}

/// A request row.
pub fn request(name: &str, class: RequestClass, on: &str, served: bool, example: Value) -> Method {
    let class = match class {
        RequestClass::Read => "read",
        RequestClass::Mutation => "mutation",
    };
    Method { name: name.into(), kind: "request".into(), class: Some(class.into()), on: on.into(), served, example }
}

fn event(name: &str, cap: Cap, served: &[Cap]) -> Method {
    Method {
        name: name.into(),
        kind: "event".into(),
        class: None,
        on: cap.name().into(),
        served: served.contains(&cap),
        example: example_value(name),
    }
}

fn example_value(name: &str) -> Value {
    example(name).and_then(|e| serde_json::from_str(e).ok()).unwrap_or(Value::Null)
}

fn row(c: &CommandCap, served: &[Cap]) -> Method {
    let (on, is_served) = match c.route {
        Route::Cap(cap) => (cap.name(), served.contains(&cap)),
        Route::LocalOnly => (ON_APP, false),
        Route::SshTerminal => (ON_SSH, false),
    };
    request(c.name, c.class, on, is_served, example_value(c.name))
}

/// Every method of the cap table, for a daemon serving `served`: the
/// dispatch commands, their companions, the `term.*`, `layout.*`, `mods.*`
/// and `server.*` requests, then the `term`, `layout` and `mods` events.
pub fn methods(served: &[Cap]) -> Vec<Method> {
    let mut out: Vec<Method> = command_caps().iter().map(|c| row(c, served)).collect();
    // A companion is served beside the capability of what it acts on, which
    // every daemon that serves that serves too; its class is recovery's.
    out.extend(COMPANIONS.iter().map(|&name| {
        let on = if name.starts_with("lsp_") { Cap::Lsp } else if name.contains("worktrees") { Cap::Git } else { Cap::Watch };
        request(name, classify(name), on.name(), served.contains(&on), example_value(name))
    }));
    out.extend(term_requests().iter().chain(layout_requests()).chain(mods_requests()).chain(update_requests()).map(|c| row(c, served)));
    out.extend(TERM_EVENTS.iter().map(|&e| event(e, Cap::Term, served)));
    out.extend(LAYOUT_EVENTS.iter().map(|&e| event(e, Cap::Layout, served)));
    out.extend(MODS_EVENTS.iter().map(|&e| event(e, Cap::Mods, served)));
    out
}

/// `th api list`: one line per method, `header` first.
pub fn render_list(header: &str, methods: &[Method]) -> String {
    let width = methods.iter().map(|m| m.name.len()).max().unwrap_or(0);
    let mut out = format!("{header}\n");
    for m in methods {
        let class = m.class.as_deref().unwrap_or("event");
        let note = if m.served { "" } else { "  (not served by the daemon)" };
        out.push_str(&format!("{:width$}  {:8}  {}{note}\n", m.name, class, m.on));
    }
    out
}

/// `th api describe <method>`.
pub fn render_describe(m: &Method) -> String {
    let over = match m.on.as_str() {
        ON_CTL => "ctl.sock: `th`, one JSON line each way".to_string(),
        ON_APP => "the app itself (its web dispatch), never the daemon".to_string(),
        ON_SSH => "an SSH workspace's own channel, or the `term` capability when the daemon serves it".to_string(),
        cap => format!("a hut-proto session, `{cap}` capability"),
    };
    let what = match (m.kind.as_str(), m.class.as_deref()) {
        ("event", _) => "event, pushed by the daemon".to_string(),
        (_, Some("read")) => "request, read: resent after a daemon restart".to_string(),
        (_, Some(_)) => "request, mutation: never resent blindly after a daemon restart".to_string(),
        (kind, None) => kind.to_string(),
    };
    let served = if m.served { "yes" } else { "no" };
    let label = if m.kind == "event" { "payload" } else { "args" };
    let json = serde_json::to_string_pretty(&m.example).unwrap_or_default();
    let json: String = json.lines().map(|l| format!("  {l}\n")).collect();
    format!("{}\n  kind:   {what}\n  over:   {over}\n  served: {served}\n  {label}:\n{json}", m.name)
}

/// A method's example args (a request) or payload (an event), as JSON
/// text; `None` for a name the table doesn't list.
pub fn example(name: &str) -> Option<&'static str> {
    Some(match name {
        // ---- fs
        "fs_list" => r#"{"path": "~/src/app", "depth": 1, "includeIgnored": true, "sort": "name", "token": 7}"#,
        "fs_read_text" => r#"{"path": "~/src/app/README.md"}"#,
        "fs_read_bytes" => r#"{"path": "~/src/app/logo.png"}"#,
        "fs_read_head" => r#"{"path": "~/src/app/data.csv", "max": 4096}"#,
        "fs_write_text" => r#"{"path": "~/src/app/README.md", "contents": "hello\n", "baseHash": "9b2d6c0e"}"#,
        "fs_create" => r#"{"path": "~/src/app/notes", "isDir": true}"#,
        "fs_rename" => r#"{"from": "~/src/app/a.txt", "to": "~/src/app/b.txt", "overwrite": false, "keepBoth": false}"#,
        "fs_trash" => r#"{"path": "~/src/app/old.txt"}"#,
        "fs_copy_in" => {
            r#"{"destDir": "~/src/app", "name": "logo.png", "entries": [{"path": "logo.png", "$bin": "iVBORw0KGgo="}], "upload": null, "overwrite": false, "keepBoth": true}"#
        }
        "history_list" => r#"{"path": "~/src/app/README.md"}"#,
        "history_read" => r#"{"hash": "9b2d6c0e"}"#,
        "history_record" => r#"{"path": "~/src/app/README.md", "contents": "hello\n", "from": 1730000000}"#,
        "ssh_realpath" => r#"{"path": "~/src/app"}"#,
        // ---- search
        "content_search" => {
            r#"{"root": "~/src/app", "query": "TODO", "isRegex": false, "caseSensitive": false, "wholeWord": false}"#
        }
        "fs_search" => r#"{"root": "~/src/app", "query": "main.rs"}"#,
        // ---- git
        "git_status" | "git_diff_stat" | "git_branches" | "git_stash_list" | "git_fetch" | "git_undo"
        | "git_submodule_status" => r#"{"path": "~/src/app"}"#,
        "git_push" => r#"{"path": "~/src/app", "bookmark": null}"#,
        "jj_changes" => r#"{"path": "~/src/app"}"#,
        "jj_change_diff" => r#"{"path": "~/src/app", "change": "kxqpwvmz", "file": null}"#,
        "jj_change" => r#"{"path": "~/src/app", "action": {"op": "describe", "change": "kxqpwvmz", "message": "fix: the parser"}}"#,
        "jj_review" => r#"{"path": "~/src/app", "change": "kxqpwvmz"}"#,
        "jj_review_edit" => {
            r#"{"path": "~/src/app", "change": "kxqpwvmz", "edit": {"op": "mark", "commit": "4fce77f1c0b9d1a26f3b7f0a5f0d9e8c7b6a5948", "files": [{"path": "src/main.rs", "units": [0]}]}}"#
        }
        "jj_versions" => r#"{"path": "~/src/app", "change": "kxqpwvmz", "limit": 30}"#,
        "jj_compare" => {
            r#"{"path": "~/src/app", "change": "kxqpwvmz", "from": "4fce77f1c0b9d1a26f3b7f0a5f0d9e8c7b6a5948", "to": null, "restore": true}"#
        }
        "jj_conflicts" => r#"{"path": "~/src/app", "change": "kxqpwvmz"}"#,
        "jj_twins" => r#"{"path": "~/src/app", "change": "kxqpwvmz"}"#,
        "jj_go_back_plan" => {
            r#"{"path": "~/src/app", "op": "6a2f0c4e9b1d8f3a7c5e6a2f0c4e9b1d8f3a7c5e6a2f0c4e9b1d8f3a7c5e6a2f"}"#
        }
        "jj_land_info" => r#"{"path": "~/src/app/.worktrees/fix-parser"}"#,
        "jj_land_target_set" => r#"{"path": "~/src/app/.worktrees/fix-parser", "target": "feat/parser"}"#,
        "jj_land" => r#"{"path": "~/src/app/.worktrees/fix-parser", "auto": false, "onto": null, "claude": true}"#,
        "git_file_diff" => r#"{"path": "~/src/app", "file": "src/main.rs", "staged": false}"#,
        "git_review_base" => r#"{"path": "~/src/app", "heads": ["main"]}"#,
        "git_gutter_diff" | "git_stage" | "git_unstage" | "git_discard" | "git_check_lfs" => {
            r#"{"path": "~/src/app", "file": "src/main.rs"}"#
        }
        "git_blame_line" => r#"{"path": "~/src/app", "file": "src/main.rs", "line": 12}"#,
        "git_pull" => r#"{"path": "~/src/app", "merge": false}"#,
        "git_log" => r#"{"path": "~/src/app", "limit": 50, "skip": 0, "file": null, "rev": null}"#,
        "git_show" => r#"{"path": "~/src/app", "hash": "4f1c2ab", "file": null}"#,
        "git_stage_hunk" | "git_unstage_hunk" => {
            r#"{"path": "~/src/app", "patch": "--- a/src/main.rs\n+++ b/src/main.rs\n@@ -1 +1 @@\n-fn main() {}\n+fn main() { run() }\n"}"#
        }
        "git_commit" => r#"{"path": "~/src/app", "message": "fix: the parser", "amend": false, "paths": null}"#,
        "git_revert" => r#"{"path": "~/src/app", "hash": "4f1c2ab"}"#,
        "git_reset" => r#"{"path": "~/src/app", "hash": "4f1c2ab", "mode": "mixed"}"#,
        "git_checkout" => r#"{"path": "~/src/app", "branch": "main"}"#,
        "git_branch_create" => r#"{"path": "~/src/app", "name": "fix-parser", "checkout": true}"#,
        "git_branch_delete" => r#"{"path": "~/src/app", "name": "fix-parser", "force": false}"#,
        "git_branch_rename" => r#"{"path": "~/src/app", "from": "fix-parser", "to": "parser"}"#,
        "git_stash_push" => r#"{"path": "~/src/app", "message": "wip", "includeUntracked": false}"#,
        "git_stash_apply" => r#"{"path": "~/src/app", "index": 0, "pop": true}"#,
        "git_stash_drop" => r#"{"path": "~/src/app", "index": 0}"#,
        "git_status_watch" => r#"{"root": "~/src/app", "clientId": "tab-1"}"#,
        "git_status_unwatch" => r#"{"root": "~/src/app", "clientId": "tab-1"}"#,
        "git_status_poke" => r#"{"root": "~/src/app"}"#,
        "list_worktrees" => r#"{"repoPath": "~/src/app"}"#,
        "create_worktree" => r#"{"repoPath": "~/src/app", "name": "fix-parser"}"#,
        "remove_worktree" => r#"{"repoPath": "~/src/app", "worktreePath": "~/src/app/.worktrees/fix-parser", "force": false}"#,
        "watch_worktrees" => r#"{"anchorId": "a1", "repoPath": "~/src/app"}"#,
        "unwatch_worktrees" => r#"{"anchorId": "a1"}"#,
        // ---- watch
        "fs_watch" => r#"{"path": "~/src/app", "clientId": "tab-1"}"#,
        "fs_unwatch" => r#"{"clientId": "tab-1"}"#,
        "fs_watch_files" => r#"{"paths": ["~/src/app/README.md"], "clientId": "tab-1"}"#,
        // ---- lsp
        "lsp_start" | "lsp_restart" | "lsp_status" => r#"{"root": "~/src/app", "cmd": ["rust-analyzer"]}"#,
        "lsp_close" => r#"{"root": "~/src/app", "cmd": ["rust-analyzer"], "path": "~/src/app/src/main.rs"}"#,
        "lsp_definition" | "lsp_hover" | "lsp_completion" | "lsp_references" | "lsp_signature_help"
        | "lsp_prepare_rename" => {
            r#"{"root": "~/src/app", "cmd": ["rust-analyzer"], "path": "~/src/app/src/main.rs", "langId": "rust", "text": "fn main() {}\n", "line": 0, "character": 3}"#
        }
        "lsp_rename" => {
            r#"{"root": "~/src/app", "cmd": ["rust-analyzer"], "path": "~/src/app/src/main.rs", "langId": "rust", "text": "fn main() {}\n", "line": 0, "character": 3, "newName": "start"}"#
        }
        "lsp_formatting" => {
            r#"{"root": "~/src/app", "cmd": ["rust-analyzer"], "path": "~/src/app/src/main.rs", "langId": "rust", "text": "fn main() {}\n", "tabSize": 4, "insertSpaces": true}"#
        }
        "lsp_code_action" => {
            r#"{"root": "~/src/app", "cmd": ["rust-analyzer"], "path": "~/src/app/src/main.rs", "langId": "rust", "text": "fn main() {}\n", "startLine": 0, "startCharacter": 0, "endLine": 0, "endCharacter": 12, "diagnostics": []}"#
        }
        "lsp_code_action_resolve" => r#"{"root": "~/src/app", "cmd": ["rust-analyzer"], "action": {"title": "Inline variable"}}"#,
        "lsp_execute_command" => {
            r#"{"root": "~/src/app", "cmd": ["rust-analyzer"], "command": "rust-analyzer.applySourceChange", "arguments": []}"#
        }
        "lsp_document_symbols" => {
            r#"{"root": "~/src/app", "cmd": ["rust-analyzer"], "path": "~/src/app/src/main.rs", "langId": "rust", "text": "fn main() {}\n"}"#
        }
        "lsp_probe" => r#"{"bin": "rust-analyzer"}"#,
        "lsp_workspace_langs" => r#"{"root": "~/src/app"}"#,
        "lsp_install_probe" => r#"{"names": ["rust-analyzer"]}"#,
        "lsp_install_start" => r#"{"id": "i1", "server": "rust-analyzer", "command": "rustup component add rust-analyzer"}"#,
        "lsp_install_cancel" => r#"{"id": "i1"}"#,
        // ---- terminals (the app's, on an SSH workspace's own channel)
        "pty_spawn" => {
            r#"{"termId": "t1", "cwd": "~/src/app", "cols": 80, "rows": 24, "pxWidth": 640, "pxHeight": 384, "conn": {"host": "devbox", "user": null, "port": null}, "session": null, "project": null}"#
        }
        // ---- agents
        "new_agent_launch" => {
            r#"{"command": "conch agent run --name fix-tests \"Fix the failing tests\"", "prompt": "Fix the failing tests", "promptPath": "~/.term-hut/prompts/fix-tests.md", "writeOnly": false}"#
        }
        "agents_list" => "{}",
        "agent_context" => r#"{"cwd": "~/src/app"}"#,
        "claude_trust_status" | "claude_trust_grant" => r#"{"path": "~/src/app"}"#,
        "claude_state" => r#"{"panePids": [4242]}"#,
        "claude_skin_apply" => {
            r##"{"source": {"name": "Dracula", "variant": "dark", "background": "#282a36", "foreground": "#f8f8f2", "ansi": ["#21222c", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#f8f8f2", "#6272a4", "#ff6e6e", "#69ff94", "#ffffa5", "#d6acff", "#ff92df", "#a4ffff", "#ffffff"]}, "accent": "#bd93f9"}"##
        }
        "claude_skin_enable" => r#"{"on": true}"#,
        "claude_mods_list" => "{}",
        "claude_mods_set" => r#"{"name": "conch-status-bridge", "enabled": true}"#,
        "claude_agent_view_set" => r#"{"off": true}"#,
        // ---- the app's own (local only)
        "asset_grant_dir" => r#"{"dir": "~/src/app/site", "conn": {"host": "devbox", "user": null, "port": null}}"#,
        "ssh_probe" => r#"{"conn": {"host": "devbox", "user": null, "port": null}, "trustHostKey": false}"#,
        "ssh_disconnect" | "remote_state" | "ports_scan" | "ports_address" | "host_facts" => {
            r#"{"conn": {"host": "devbox", "user": null, "port": null}}"#
        }
        "ssh_install_key" => {
            r#"{"conn": {"host": "devbox", "user": null, "port": null}, "password": "…", "pubkey": "ssh-ed25519 AAAAC3Nza… me@mac"}"#
        }
        "remote_tailnet" => {
            r#"{"conn": {"host": "devbox", "user": null, "port": null}, "on": true, "name": null, "port": null, "check": true, "forgetOnly": false}"#
        }
        "remote_remedy" => r#"{"conn": {"host": "devbox", "user": null, "port": null}, "remedy": "retry", "serverDir": null}"#,
        "fs_reveal" | "fs_open_default" => r#"{"path": "~/src/app/README.md", "conn": null}"#,
        "ports_forward" => {
            r#"{"conn": {"host": "devbox", "user": null, "port": null}, "remoteHost": "127.0.0.1", "remotePort": 3000, "localPort": null}"#
        }
        // ---- term (shapes in term.rs)
        "term.attach" => r#"{"pane": "hut_sh_k3v9", "from_seq": 0}"#,
        "term.snapshot" => r#"{"pane": "hut_sh_k3v9", "max_tail": 0}"#,
        "term.list" => "{}",
        "term.kill" => r#"{"pane": "hut_sh_k3v9"}"#,
        "term.spawn" => {
            r#"{"pane": "hut_sh_k3v9", "cwd": "~/src/app", "env": {"TERM_PROGRAM": "Conch"}, "argv": ["/bin/zsh", "-l"], "cols": 80, "rows": 24}"#
        }
        "term.write" => r#"{"pane": "hut_sh_k3v9", "bytes": "bHMK"}"#,
        "term.resize" | "term.resized" => r#"{"pane": "hut_sh_k3v9", "cols": 120, "rows": 40}"#,
        "term.output" => r#"{"pane": "hut_sh_k3v9", "seq": 1024, "bytes": "aGkK"}"#,
        "term.gap" => r#"{"pane": "hut_sh_k3v9", "from": 0, "to": 4096}"#,
        "term.exited" => r#"{"pane": "hut_sh_k3v9", "status": 0}"#,
        "term.status" => {
            r#"{"pane": "hut_sh_k3v9", "records": [{"state": "working", "app": "claude", "msg": "Running the tests"}]}"#
        }
        // ---- layout (ops in hut_core::layout)
        "layout.get" => r#"{"project": "~/src/app", "since_rev": 12}"#,
        "layout.open" => {
            r#"{"project": "~/src/app", "leaf": {"pane": "hut_sh_k3v9"}, "beside": "p1", "dir": "row", "ratio": 0.5}"#
        }
        "layout.close" => r#"{"project": "~/src/app", "leaf": "hut_sh_k3v9"}"#,
        "layout.move" => r#"{"project": "~/src/app", "leaf": "hut_sh_k3v9", "panel": "p1", "index": 0}"#,
        "layout.rename" => r#"{"project": "~/src/app", "leaf": "hut_sh_k3v9", "label": {"mode": "name", "text": "server"}}"#,
        "layout.resize" => r#"{"project": "~/src/app", "panel": "p2", "ratio": 0.6}"#,
        "layout.changed" => {
            r#"{"project": "~/src/app", "rev": 13, "ops": [{"rev": 13, "op": "open", "leaf": {"pane": "hut_sh_k3v9"}, "beside": "p1", "dir": "row", "ratio": 0.5, "panel": "p2", "index": 0}]}"#
        }
        // ---- mods (shapes in mods.rs)
        "mods.watch" => {
            r#"{"pane": "hut_sh_k3v9", "client": "app-1", "shows": ["conch-collision-guard"], "fresh": true, "gone": false}"#
        }
        "mods.act" => r#"{"pane": "hut_sh_k3v9", "mod": "conch-collision-guard", "action": "allow", "target": null}"#,
        "server.update" => {
            r#"{"version": "261231.1200.370", "channel": "stable", "sha256": "<of the .gz>", "binary_sha256": "<of the binary in it>"}"#
        }
        "mods.changed" => {
            r#"{"pane": "hut_sh_k3v9", "now": 1766385000000, "mods": [{"id": "conch-secret-shield", "blocked": 1, "masked": 0, "events": []}]}"#
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::term;
    use serde::de::DeserializeOwned;
    use std::collections::BTreeSet;

    const ALL: [Cap; 9] =
        [Cap::Fs, Cap::Search, Cap::Git, Cap::Watch, Cap::Lsp, Cap::Agents, Cap::Term, Cap::Layout, Cap::Mods];

    #[test]
    fn api_lists_every_caps_row_once() {
        let listed: Vec<String> = methods(&ALL).into_iter().map(|m| m.name).collect();
        let mut want: Vec<&str> = command_caps().iter().map(|c| c.name).collect();
        want.extend(COMPANIONS);
        want.extend(term_requests().iter().chain(layout_requests()).chain(mods_requests()).chain(update_requests()).map(|c| c.name));
        want.extend(TERM_EVENTS);
        want.extend(LAYOUT_EVENTS);
        want.extend(MODS_EVENTS);
        assert_eq!(listed, want);
        assert_eq!(listed.iter().collect::<BTreeSet<_>>().len(), listed.len(), "a name listed twice");
    }

    #[test]
    fn api_every_method_has_an_object_example() {
        for m in methods(&ALL) {
            let text = example(&m.name).unwrap_or_else(|| panic!("{} has no example", m.name));
            let v: Value = serde_json::from_str(text).unwrap_or_else(|e| panic!("{}'s example: {e}", m.name));
            assert!(v.is_object(), "{}'s example isn't an object", m.name);
            assert_eq!(m.example, v);
        }
    }

    #[test]
    fn api_rows_carry_the_tables_class_route_and_kind() {
        let ms = methods(&[Cap::Fs, Cap::Term]);
        let get = |n: &str| ms.iter().find(|m| m.name == n).unwrap().clone();
        let fs = get("fs_write_text");
        assert_eq!((fs.kind.as_str(), fs.class.as_deref(), fs.on.as_str(), fs.served), ("request", Some("mutation"), "fs", true));
        let git = get("git_status");
        assert_eq!((git.class.as_deref(), git.on.as_str(), git.served), (Some("read"), "git", false));
        assert_eq!((get("ssh_probe").on.as_str(), get("ssh_probe").served), (ON_APP, false));
        assert_eq!((get("pty_spawn").on.as_str(), get("pty_spawn").served), (ON_SSH, false));
        let out = get("term.output");
        assert_eq!((out.kind.as_str(), out.class, out.on.as_str(), out.served), ("event", None, "term", true));
        assert!(!get("layout.changed").served);
        assert_eq!(get("fs_unwatch").on, "watch");
        assert_eq!(get("lsp_install_cancel").on, "lsp");
        assert_eq!(get("unwatch_worktrees").on, "git");
    }

    fn parses<T: DeserializeOwned + Serialize>(name: &str) {
        let v: Value = serde_json::from_str(example(name).unwrap()).unwrap();
        let t: T = serde_json::from_value(v.clone()).unwrap_or_else(|e| panic!("{name}'s example: {e}"));
        // Nothing in the example that the type drops.
        let back = serde_json::to_value(&t).unwrap();
        for k in v.as_object().unwrap().keys() {
            assert!(back.get(k).is_some(), "{name}'s example has {k}, which its type doesn't");
        }
    }

    #[test]
    fn api_term_examples_are_their_types() {
        parses::<term::Attach>(term::ATTACH);
        parses::<term::SnapshotArgs>(term::SNAPSHOT);
        parses::<term::ListArgs>(term::LIST);
        parses::<term::Spawn>(term::SPAWN);
        parses::<term::Write>(term::WRITE);
        parses::<term::Resize>(term::RESIZE);
        parses::<term::Pane>(term::KILL);
        parses::<term::Output>(term::OUTPUT);
        parses::<term::Gap>(term::GAP);
        parses::<term::Exited>(term::EXITED);
        parses::<term::Resized>(term::RESIZED);
        parses::<term::Status>(term::STATUS);
        // Every term name is one of those.
        let checked = [
            term::ATTACH, term::SNAPSHOT, term::LIST, term::SPAWN, term::WRITE, term::RESIZE, term::KILL, term::OUTPUT, term::GAP,
            term::EXITED, term::RESIZED, term::STATUS,
        ];
        for m in methods(&ALL).iter().filter(|m| m.on == "term") {
            assert!(checked.contains(&m.name.as_str()), "{} has no type check", m.name);
        }
    }

    #[test]
    fn api_mods_examples_are_their_types() {
        use crate::mods;
        parses::<mods::Watch>(mods::WATCH);
        parses::<mods::Act>(mods::ACT);
        parses::<mods::Changed>(mods::CHANGED);
        assert_eq!(methods(&ALL).iter().filter(|m| m.on == "mods").count(), 3);
    }
}
