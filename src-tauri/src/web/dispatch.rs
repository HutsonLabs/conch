// WS invoke → the same command fns the webview's IPC reaches. Arg keys arrive
// camelCase (the Tauri JS convention the frontend already uses) and map to the
// snake_case Rust parameters positionally per command below.
//
// Nearly every command is a sync fn (even `#[tauri::command(async)]` ones —
// that attribute only moves them off Tauri's main thread), and many block on
// SSH round trips or git subprocesses. The WS read loop must never wait behind
// one of those, so each call runs on a blocking worker; only `lsp_definition`
// is a genuine async fn and is awaited in place.

use base64::Engine;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::ssh::SshConn;

/// Pull one named argument out of the invoke payload. A missing key becomes
/// `Null`, which deserializes to `None` for `Option<T>` params and — exactly
/// as Tauri's own IPC would — errors for required ones like `String` or `u16`.
fn arg<T: serde::de::DeserializeOwned>(v: &Value, key: &str) -> Result<T, String> {
    serde_json::from_value(v.get(key).cloned().unwrap_or(Value::Null))
        .map_err(|e| format!("bad arg {key}: {e}"))
}

/// Normalize any command return — `Result<T, String>` already unwrapped by
/// `?`, or a plain `T` — into the JSON the browser's invoke() resolves with.
/// `()` serializes to `Null`, matching what the webview IPC hands back.
fn j<T: serde::Serialize>(v: T) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|e| e.to_string())
}

pub async fn dispatch(
    app: &AppHandle,
    client: &str,
    cmd: &str,
    args: Value,
) -> Result<Value, String> {
    // The one genuinely-async command: it awaits the language server over a
    // channel rather than blocking a thread, so it runs right here.
    if cmd == "lsp_definition" {
        let a = args;
        return crate::lsp::lsp_definition(
            app.state(),
            arg(&a, "root")?,
            arg(&a, "path")?,
            arg(&a, "langId")?,
            arg(&a, "cmd")?,
            arg(&a, "line")?,
            arg(&a, "character")?,
            arg(&a, "text")?,
            arg(&a, "conn")?,
        )
        .await
        .and_then(j);
    }

    let (app, client, cmd) = (app.clone(), client.to_string(), cmd.to_string());
    tauri::async_runtime::spawn_blocking(move || sync_dispatch(&app, &client, &cmd, args))
        .await
        .map_err(|e| format!("dispatch task failed: {e}"))?
}

/// One arm per registered command, in generate_handler! order. State params
/// come from `app.state()` (the fn signature pins the type), AppHandle params
/// from a clone.
fn sync_dispatch(app: &AppHandle, client: &str, cmd: &str, a: Value) -> Result<Value, String> {
    match cmd {
        "pty_spawn" => {
            let term_id: String = arg(&a, "termId")?;
            let spawn_gen = crate::pty_spawn(
                app.clone(),
                app.state(),
                app.state(),
                term_id.clone(),
                arg(&a, "cwd")?,
                arg(&a, "cols")?,
                arg(&a, "rows")?,
                arg::<Option<SshConn>>(&a, "conn")?,
            )?;
            // Record which browser owns this shell so its departure (not a
            // webview reload) is what eventually reaps it.
            super::claim_term(client, &term_id);
            j(spawn_gen)
        }
        "pty_write" => j(crate::pty_write(app.state(), arg(&a, "termId")?, arg(&a, "data")?)?),
        "pty_resize" => j(crate::pty_resize(
            app.state(),
            arg(&a, "termId")?,
            arg(&a, "cols")?,
            arg(&a, "rows")?,
        )?),
        "pty_kill" => {
            let term_id: String = arg(&a, "termId")?;
            crate::pty_kill(app.state(), term_id.clone());
            super::release_term(&term_id);
            Ok(Value::Null)
        }
        // A booting browser page owns nothing, but the backend's other clients
        // (and the webview) do — letting a browser reap "orphans" would kill
        // shells it never held. Ownership-based reaping lives in web/mod.rs.
        "reap_orphans" => Ok(Value::Null),
        "session_info" => j(crate::session_info(app.state(), arg(&a, "termId")?)?),
        // No dock to badge for a headless server; the browser tab has no
        // equivalent surface, so this is a deliberate no-op, not an error.
        "set_dock_badge" => Ok(Value::Null),
        "fs_list" => j(crate::fs_list(app.state(), arg(&a, "path")?, arg(&a, "conn")?)?),
        "fs_watch" => j(crate::fs_watch(
            app.clone(),
            app.state(),
            arg(&a, "path")?,
            arg(&a, "conn")?,
        )?),
        "fs_unwatch" => j(crate::fs_unwatch(app.state())?),
        "fs_read_text" => j(crate::fs_read_text(app.state(), arg(&a, "path")?, arg(&a, "conn")?)?),
        "fs_write_text" => j(crate::fs_write_text(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "contents")?,
            arg(&a, "conn")?,
        )?),
        "fs_create" => j(crate::fs_create(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "isDir")?,
            arg(&a, "conn")?,
        )?),
        "fs_rename" => j(crate::fs_rename(
            app.state(),
            arg(&a, "from")?,
            arg(&a, "to")?,
            arg(&a, "conn")?,
        )?),
        "fs_trash" => j(crate::fs_trash(app.state(), arg(&a, "path")?, arg(&a, "conn")?)?),
        "fs_copy_in" => j(crate::fs_copy_in(
            app.state(),
            arg(&a, "src")?,
            arg(&a, "destDir")?,
            arg(&a, "conn")?,
        )?),
        // A browser has no raw-bytes IPC channel, so the bytes ride inside the
        // JSON reply base64-framed; the frontend unwraps `$bin`.
        "fs_read_bytes" => {
            let bytes = crate::fs_read_bytes_impl(&arg::<String>(&a, "path")?)?;
            Ok(json!({ "$bin": base64::engine::general_purpose::STANDARD.encode(bytes) }))
        }
        "fs_reveal" => j(crate::fs_reveal(arg(&a, "path")?, arg(&a, "conn")?)?),
        "fs_open_default" => j(crate::fs_open_default(arg(&a, "path")?, arg(&a, "conn")?)?),
        "fs_search" => j(crate::fs_search(
            app.state(),
            arg(&a, "root")?,
            arg(&a, "query")?,
            arg(&a, "conn")?,
        )?),
        "nav_probe" => j(crate::nav::nav_probe(arg(&a, "names")?)),
        "find_definition" => j(crate::nav::find_definition(
            arg(&a, "root")?,
            arg(&a, "symbol")?,
            arg(&a, "ext")?,
        )?),
        "usage_fetch" => j(crate::usage::usage_fetch()?),
        "sessions_list" => j(crate::sessions_list(app.state(), arg(&a, "conn")?)?),
        "sessions_clear" => j(crate::sessions_clear(app.state(), arg(&a, "conn")?)?),
        "session_transcript" => j(crate::session_transcript(
            app.state(),
            arg(&a, "id")?,
            arg(&a, "conn")?,
        )?),
        "claude_processes" => j(crate::claude_processes()?),
        "anchors_load" => j(crate::anchors::anchors_load(app.clone())?),
        "anchors_save" => j(crate::anchors::anchors_save(app.clone(), arg(&a, "state")?)?),
        "list_worktrees" => {
            j(crate::worktrees::list_worktrees(arg(&a, "repoPath")?, arg(&a, "conn")?))
        }
        "create_worktree" => j(crate::worktrees::create_worktree(
            arg(&a, "repoPath")?,
            arg(&a, "name")?,
            arg(&a, "conn")?,
        )?),
        "git_status" => {
            j(crate::worktrees::git_status(app.state(), arg(&a, "path")?, arg(&a, "conn")?)?)
        }
        "git_changed_files" => j(crate::worktrees::git_changed_files(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "conn")?,
        )?),
        "git_diff_stat" => {
            j(crate::worktrees::git_diff_stat(app.state(), arg(&a, "path")?, arg(&a, "conn")?)?)
        }
        "git_branches" => {
            j(crate::worktrees::git_branches(app.state(), arg(&a, "path")?, arg(&a, "conn")?)?)
        }
        "git_checkout" => j(crate::worktrees::git_checkout(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "branch")?,
            arg(&a, "conn")?,
        )?),
        "git_file_diff" => j(crate::worktrees::git_file_diff(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "file")?,
            arg(&a, "staged")?,
            arg(&a, "conn")?,
        )?),
        "git_stage" => j(crate::worktrees::git_stage(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "file")?,
            arg(&a, "conn")?,
        )?),
        "git_unstage" => j(crate::worktrees::git_unstage(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "file")?,
            arg(&a, "conn")?,
        )?),
        "git_discard" => j(crate::worktrees::git_discard(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "file")?,
            arg(&a, "conn")?,
        )?),
        "git_commit" => j(crate::worktrees::git_commit(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "message")?,
            arg(&a, "conn")?,
        )?),
        "git_push" => {
            j(crate::worktrees::git_push(app.state(), arg(&a, "path")?, arg(&a, "conn")?)?)
        }
        "git_pull" => {
            j(crate::worktrees::git_pull(app.state(), arg(&a, "path")?, arg(&a, "conn")?)?)
        }
        "git_commit_message" => j(crate::worktrees::git_commit_message(
            app.clone(),
            app.state(),
            arg(&a, "path")?,
            arg(&a, "conn")?,
        )?),
        "git_commit_message_cancel" => j(crate::worktrees::git_commit_message_cancel()),
        "watch_worktrees" => j(crate::worktrees::watch_worktrees(
            app.clone(),
            app.state(),
            arg(&a, "anchorId")?,
            arg(&a, "repoPath")?,
            arg(&a, "conn")?,
        )?),
        "unwatch_worktrees" => {
            j(crate::worktrees::unwatch_worktrees(app.state(), arg(&a, "anchorId")?)?)
        }
        "claude_version" => j(crate::claude::claude_version()?),
        "agent_spawn" => j(crate::agents::agent_spawn(
            app.state(),
            arg(&a, "agentId")?,
            arg(&a, "cwd")?,
            arg(&a, "permissionMode")?,
            arg(&a, "model")?,
            arg(&a, "effort")?,
            arg(&a, "resume")?,
            arg(&a, "fork")?,
            arg(&a, "label")?,
            arg(&a, "conn")?,
        )?),
        "agent_attach" => j(crate::agents::agent_attach(
            app.clone(),
            app.state(),
            app.state(),
            arg(&a, "anchorId")?,
            arg(&a, "agentId")?,
            arg(&a, "conn")?,
        )?),
        "agent_detach" => j(crate::agents::agent_detach(app.state(), arg(&a, "anchorId")?)?),
        "agent_stop" => j(crate::agents::agent_stop(
            app.state(),
            app.state(),
            arg(&a, "anchorId")?,
            arg(&a, "agentId")?,
            arg(&a, "conn")?,
        )?),
        "agent_forget" => {
            j(crate::agents::agent_forget(app.state(), arg(&a, "agentId")?, arg(&a, "conn")?)?)
        }
        "agents_stop_all" => j(crate::agents::agents_stop_all(
            app.state(),
            app.state(),
            arg(&a, "agentIds")?,
            arg(&a, "conn")?,
        )?),
        "agents_clear_all" => j(crate::agents::agents_clear_all(
            app.state(),
            app.state(),
            arg(&a, "agentIds")?,
            arg(&a, "conn")?,
        )?),
        "agent_meta_patch" => j(crate::agents::agent_meta_patch(
            app.state(),
            arg(&a, "agentId")?,
            arg(&a, "patch")?,
            arg(&a, "conn")?,
        )?),
        "agents_list" => j(crate::agents::agents_list(app.state(), arg(&a, "conn")?)?),
        "agent_send" => j(crate::agents::agent_send(
            app.state(),
            arg(&a, "anchorId")?,
            arg(&a, "text")?,
            arg(&a, "content")?,
        )?),
        "agent_control" => {
            j(crate::agents::agent_control(app.state(), arg(&a, "anchorId")?, arg(&a, "msg")?)?)
        }
        "ssh_probe" => j(crate::ssh::ssh_probe(
            app.state(),
            arg(&a, "conn")?,
            arg(&a, "trustHostKey")?,
        )),
        "ssh_disconnect" => j(crate::ssh::ssh_disconnect(app.state(), arg(&a, "conn")?)),
        "ssh_realpath" => {
            j(crate::ssh::ssh_realpath(app.state(), arg(&a, "conn")?, arg(&a, "path")?)?)
        }
        "ssh_agent_add" => {
            j(crate::ssh::ssh_agent_add(arg(&a, "path")?, arg(&a, "passphrase")?)?)
        }
        "ssh_keygen" => j(crate::ssh::ssh_keygen()?),
        "ssh_pubkey" => j(crate::ssh::ssh_pubkey(arg(&a, "path")?)?),
        "ssh_install_key" => j(crate::ssh::ssh_install_key(
            app.state(),
            arg(&a, "conn")?,
            arg(&a, "password")?,
            arg(&a, "pubkey")?,
        )?),
        "ssh_forget_host_key" => {
            j(crate::ssh::ssh_forget_host_key(arg(&a, "hostname")?, arg(&a, "port")?)?)
        }
        "ssh_config_hosts" => j(crate::ssh::ssh_config_hosts()),
        "ide_tool_result" => {
            j(crate::ide::ide_tool_result(app.state(), arg(&a, "id")?, arg(&a, "result")?)?)
        }
        "font_faces" => j(crate::fonts::font_faces(arg(&a, "family")?)),
        "font_families" => j(crate::fonts::font_families()),
        "serve_status" => Ok(super::serve_status(app.clone())),
        "workspace_load" => j(crate::workspace::workspace_load(app.clone(), app.state())?),
        "workspace_update" => j(crate::workspace::workspace_update(
            app.clone(),
            app.state(),
            arg(&a, "patch")?,
        )?),
        "workspace_peers" => j(crate::workspace::workspace_peers(app.state())),
        "workspace_subscribe" => j(crate::workspace::workspace_subscribe(
            app.clone(),
            app.state(),
            arg(&a, "name")?,
            arg(&a, "token")?,
        )?),
        _ => Err(format!("unknown command: {cmd}")),
    }
}
