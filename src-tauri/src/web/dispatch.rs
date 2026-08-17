// WS invoke → the same command fns the webview's IPC reaches. Arg keys arrive
// camelCase (the Tauri JS convention the frontend already uses) and map to the
// snake_case Rust parameters positionally per command below.
//
// Nearly every command is a sync fn (even `#[tauri::command(async)]` ones —
// that attribute only moves them off Tauri's main thread), and many block on
// SSH round trips or git subprocesses. The WS read loop must never wait behind
// one of those, so each call runs on a blocking worker; only the lsp_*
// commands are genuine async fns and are awaited in place.
//
// One command shape never reaches the match below as itself: a `conn` naming a
// paired peer. See `peer_target` — the whole frame is forwarded to that peer's
// daemon, which runs it locally. When the peer link is *degraded* (version
// skew, dead transport), the frame is instead rewritten onto the pairing's
// bootstrap SSH anchor and falls through to the ordinary SSH arms — the plan's
// silent-fallback contract. Everything else (`conn: null`, `conn: {host,…}`)
// is exactly as it always was.

use base64::Engine;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::ssh::SshConn;

/// THE KEYSTONE. Peer routing happens here, at the dispatch layer, and nowhere
/// else in the type system: the tempting `Conn::Local | Conn::Ssh | Conn::Peer`
/// refactor would touch 30+ command signatures across main.rs, while this one
/// interception point gives every existing command (`fs_list`, `pty_spawn`,
/// `content_search`, `lsp_*`, …) peer support for free.
///
/// The three `conn` shapes on the wire, all still deserialized by the arms
/// below exactly as before except the third, which never gets that far:
///   null / absent          → local        (`Option<SshConn>` → None)
///   {host,user?,port?}     → SSH          (`Option<SshConn>` → Some)
///   {kind:"peer",id:"…"}   → forwarded    (this function)
///
/// Hot path: `Value::get` on the args object and a string compare, no lock, no
/// allocation, no state lookup — the local and SSH paths pay one map probe that
/// misses. A peer `conn` is a shape `Option<SshConn>` could never deserialize
/// (no `host`), so intercepting it takes nothing away from anyone.
fn peer_target(a: &Value) -> Result<Option<String>, String> {
    let conn = a.get("conn").filter(|c| !c.is_null());
    let Some(conn) = conn else { return Ok(None) };
    if conn.get("kind").and_then(|k| k.as_str()) != Some("peer") {
        return Ok(None);
    }
    match conn.get("id").and_then(|i| i.as_str()) {
        Some(id) if !id.is_empty() => Ok(Some(id.to_string())),
        _ => Err("peer conn carries no id".into()),
    }
}

/// What the peer actually executes: the frame verbatim, with `conn` nulled. The
/// peer owns the files, so "local to the peer" is the correct meaning of the
/// command there — and nulling it here (rather than trusting the receiver to
/// strip it) is also what makes a forwarding loop impossible to express.
fn local_conn(mut a: Value) -> Value {
    if let Some(obj) = a.as_object_mut() {
        obj.insert("conn".into(), Value::Null);
    }
    a
}

/// Rewrite a degraded peer frame onto the pairing's bootstrap SSH connection.
///
/// `degraded` is the DEGRADED_PREFIX-shaped error the forward came back with;
/// `resolved` is `ssh_fallback_conn`'s answer. On a resolvable fallback the
/// frame's `conn` becomes the anchor's `{host,…}` and the caller lets it fall
/// through to the ordinary SSH arms — the command runs exactly as it did
/// before pairing existed, which is the plan's whole degradation contract.
/// When there is nothing to fall back to, the error names BOTH halves: the
/// user must learn why the peer path failed and why SSH could not step in, or
/// the visible failure is whichever half happened to be reported.
fn fallback_args(mut args: Value, degraded: &str, resolved: Result<Value, String>) -> Result<Value, String> {
    let reason = degraded.strip_prefix(crate::peer::route::DEGRADED_PREFIX).unwrap_or(degraded);
    match resolved {
        Ok(ssh) => {
            if let Some(obj) = args.as_object_mut() {
                obj.insert("conn".into(), ssh);
            }
            Ok(args)
        }
        Err(f) => Err(format!("peer unavailable ({reason}); SSH fallback unavailable ({f})")),
    }
}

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
    // Peer interception, BEFORE the lsp branch and before the per-command
    // match: one point covers both paths (the lsp commands take a `conn` like
    // everything else, and a peer's language server has to run where its files
    // are). Forwarding rides the same blocking worker the sync commands use —
    // `forward` is sync, like every other command-path helper here.
    let mut args = args;
    if let Some(peer_id) = peer_target(&args)? {
        let (fwd_app, fwd_cmd, fwd_peer) = (app.clone(), cmd.to_string(), peer_id.clone());
        let frame = local_conn(args.clone());
        let forwarded = tauri::async_runtime::spawn_blocking(move || {
            crate::peer::route::forward(&fwd_app, &fwd_peer, &fwd_cmd, frame)
        })
        .await
        .map_err(|e| format!("dispatch task failed: {e}"))?;
        match forwarded {
            // A degradation is the one failure that is not an answer: the plan
            // promises version skew and dead peers degrade to SSH, silently.
            // Rewrite the frame onto the pairing's bootstrap anchor and fall
            // THROUGH — the arms below run it as the plain SSH command it was
            // before pairing existed. route.rs has already said why, once.
            // (No loop: the rewritten conn is `{host,…}`, a shape peer_target
            // never intercepts.)
            Err(e) if e.starts_with(crate::peer::route::DEGRADED_PREFIX) => {
                args = fallback_args(args, &e, crate::peer::route::ssh_fallback_conn(app, &peer_id))?;
            }
            done => return done,
        }
    }

    // The genuinely-async commands: they await the language server over a
    // channel rather than blocking a thread, so they run right here. All three
    // share one positional signature.
    if let "lsp_definition" | "lsp_hover" | "lsp_completion" = cmd {
        let a = args;
        macro_rules! lsp_args {
            () => {
                (
                    app.clone(),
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
            };
        }
        return match cmd {
            "lsp_definition" => {
                let (ah, st, r, p, l, c, ln, ch, t, cn) = lsp_args!();
                crate::lsp::lsp_definition(ah, st, r, p, l, c, ln, ch, t, cn).await.and_then(j)
            }
            "lsp_hover" => {
                let (ah, st, r, p, l, c, ln, ch, t, cn) = lsp_args!();
                crate::lsp::lsp_hover(ah, st, r, p, l, c, ln, ch, t, cn).await.and_then(j)
            }
            _ => {
                let (ah, st, r, p, l, c, ln, ch, t, cn) = lsp_args!();
                crate::lsp::lsp_completion(ah, st, r, p, l, c, ln, ch, t, cn).await.and_then(j)
            }
        };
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
            // Claim BEFORE spawning: the reader thread can emit its first
            // chunks the instant the shell exists, and an unclaimed
            // terminal's output is neither seq-stamped nor buffered — the
            // exact loss class the replay ring closes. The claim also records
            // which browser owns this shell so its departure (not a webview
            // reload) is what eventually reaps it.
            let fresh_claim = super::claim_term(client, &term_id);
            let spawned = crate::pty_spawn(
                app.clone(),
                app.state(),
                app.state(),
                term_id.clone(),
                arg(&a, "cwd")?,
                arg(&a, "cols")?,
                arg(&a, "rows")?,
                arg::<Option<SshConn>>(&a, "conn")?,
                // No persistent (zmx-backed) shells for served browser
                // clients — deliberately, not as an oversight.
                //
                // Two reasons. Ownership: a browser's shells are reaped when
                // ITS client is gone, on a grace timer the webview knows
                // nothing about, while the boot orphan sweep reconciles
                // against the split trees the webview persisted — which never
                // contain a browser's pane keys. A zmx-backed browser shell
                // would therefore be swept as an orphan by the next GUI
                // launch, killing a live remote user's session. Sizing: the
                // ladder assumes one client per session so pane size can be
                // pushed on every fit; two clients on one session letterboxes
                // whichever has the larger grid.
                //
                // Browser clients keep the replay ring (web/replay.rs), which
                // is the continuity mechanism actually built for them.
                None,
            );
            match spawned {
                Ok(spawn_gen) => {
                    // A respawn starts a new byte stream: drop the replaced
                    // shell's buffered output (sequence keeps counting, so a
                    // client holding an old cursor sees `truncated`, never a
                    // false "nothing happened").
                    super::replay::advance_gen(&term_id, spawn_gen);
                    j(spawn_gen)
                }
                Err(e) => {
                    let state = app.state::<crate::AppState>();
                    unwind_failed_spawn(&state, &term_id, fresh_claim);
                    Err(e)
                }
            }
        }
        "pty_write" => j(crate::pty_write(app.state(), arg(&a, "termId")?, arg(&a, "data")?)?),
        // Web-only: catch-up after a WS gap or broadcast lag. Returns the
        // buffered output tail from `fromSeq` on (see web::replay), or null
        // when this terminal has no ring (never web-owned / already reaped).
        "pty_replay" => {
            Ok(super::replay::replay_json(&arg::<String>(&a, "termId")?, arg(&a, "fromSeq")?))
        }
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
        // Listings are keyed by client for the stale-token check, like
        // watches: this browser's listing generations never collide with the
        // GUI's (or another browser's).
        "fs_list" => {
            let sm = app.state::<crate::ssh::SshManager>();
            j(crate::fs_list_impl(
                &sm,
                &arg::<String>(&a, "path")?,
                arg(&a, "includeIgnored")?,
                arg(&a, "sort")?,
                arg(&a, "token")?,
                arg::<Option<SshConn>>(&a, "conn")?.as_ref(),
                client,
            )?)
        }
        // Tree watches are keyed by client: this browser's watch must neither
        // replace nor release the GUI's (or another browser's) watcher.
        "fs_watch" => {
            let st = app.state::<crate::TreeWatch>();
            j(crate::fs_watch_for_client(
                app.clone(),
                &st,
                client,
                arg(&a, "path")?,
                arg(&a, "conn")?,
            )?)
        }
        "fs_unwatch" => {
            let st = app.state::<crate::TreeWatch>();
            crate::fs_unwatch_for_client(&st, client);
            Ok(Value::Null)
        }
        // Open-file watches are keyed by client too: this browser's editor
        // tabs must not replace the GUI's (or another browser's) set.
        "fs_watch_files" => {
            let st = app.state::<crate::TreeWatch>();
            j(crate::fs_watch_files_for_client(
                app.clone(),
                &st,
                client,
                arg(&a, "paths")?,
            )?)
        }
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
            arg(&a, "overwrite")?,
            arg(&a, "keepBoth")?,
            arg(&a, "conn")?,
        )?),
        "fs_trash" => j(crate::fs_trash(app.state(), arg(&a, "path")?, arg(&a, "conn")?)?),
        "fs_copy_in" => j(crate::fs_copy_in(
            app.state(),
            arg(&a, "src")?,
            arg(&a, "destDir")?,
            arg(&a, "overwrite")?,
            arg(&a, "keepBoth")?,
            arg(&a, "conn")?,
        )?),
        // A browser has no raw-bytes IPC channel, so the bytes ride inside the
        // JSON reply base64-framed; the frontend unwraps `$bin`.
        "fs_read_bytes" => {
            let path = arg::<String>(&a, "path")?;
            let bytes = match arg::<Option<SshConn>>(&a, "conn")? {
                Some(c) => app.state::<crate::ssh::SshManager>().sftp_read_bytes(&c, &path)?,
                None => crate::fs_read_bytes_impl(&path)?,
            };
            Ok(json!({ "$bin": base64::engine::general_purpose::STANDARD.encode(bytes) }))
        }
        "fs_read_head" => {
            j(crate::fs_read_head(arg(&a, "path")?, arg(&a, "max")?, arg(&a, "conn")?)?)
        }
        "fs_reveal" => j(crate::fs_reveal(arg(&a, "path")?, arg(&a, "conn")?)?),
        "fs_open_default" => j(crate::fs_open_default(arg(&a, "path")?, arg(&a, "conn")?)?),
        "fs_search" => j(crate::fs_search(
            app.state(),
            arg(&a, "root")?,
            arg(&a, "query")?,
            arg(&a, "conn")?,
        )?),
        "content_search" => j(crate::content_search(
            app.state(),
            arg(&a, "root")?,
            arg(&a, "query")?,
            arg(&a, "isRegex")?,
            arg(&a, "caseSensitive")?,
            arg(&a, "wholeWord")?,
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
        "session_delete" => j(crate::session_delete(
            app.state(),
            arg(&a, "id")?,
            arg(&a, "conn")?,
        )?),
        "session_transcript" => j(crate::session_transcript(
            app.state(),
            arg(&a, "id")?,
            arg(&a, "conn")?,
        )?),
        "claude_processes" => j(crate::claude_processes()?),
        "anchors_load" => j(crate::anchors::anchors_load(app.clone())?),
        "anchors_apply" => j(crate::anchors::anchors_apply(app.clone(), arg(&a, "ops")?)?),
        "resolve_local_dir" => j(crate::anchors::resolve_local_dir(arg(&a, "path")?)?),
        "list_worktrees" => j(crate::worktrees::list_worktrees(
            app.state(),
            arg(&a, "repoPath")?,
            arg(&a, "conn")?,
        )),
        "create_worktree" => j(crate::worktrees::create_worktree(
            arg(&a, "repoPath")?,
            arg(&a, "name")?,
            arg(&a, "conn")?,
        )?),
        "remove_worktree" => j(crate::worktrees::remove_worktree(
            app.state(),
            arg(&a, "repoPath")?,
            arg(&a, "worktreePath")?,
            arg(&a, "force")?,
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
        // Status-service watches are keyed by client, like fs_watch: this
        // browser's watch must neither replace nor release the GUI's (or
        // another browser's) stake in the same repo.
        "git_status_watch" => j(crate::worktrees::git_status_watch_for_client(
            app.clone(),
            client,
            arg(&a, "root")?,
            arg(&a, "conn")?,
        )?),
        "git_status_unwatch" => {
            crate::worktrees::git_status_unwatch_for_client(
                client,
                &arg::<String>(&a, "root")?,
                &arg(&a, "conn")?,
            );
            Ok(Value::Null)
        }
        "git_status_poke" => j(crate::worktrees::git_status_poke(
            arg(&a, "root")?,
            arg(&a, "conn")?,
        )),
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
            arg(&a, "amend")?,
            arg(&a, "conn")?,
        )?),
        "git_log" => j(crate::worktrees::git_log(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "limit")?,
            arg(&a, "skip")?,
            arg(&a, "file")?,
            arg(&a, "conn")?,
        )?),
        "git_show" => j(crate::worktrees::git_show(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "hash")?,
            arg(&a, "file")?,
            arg(&a, "conn")?,
        )?),
        "git_blame_line" => j(crate::worktrees::git_blame_line(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "file")?,
            arg(&a, "line")?,
            arg(&a, "conn")?,
        )?),
        "git_stage_hunk" => j(crate::worktrees::git_stage_hunk(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "patch")?,
            arg(&a, "conn")?,
        )?),
        "git_unstage_hunk" => j(crate::worktrees::git_unstage_hunk(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "patch")?,
            arg(&a, "conn")?,
        )?),
        "git_stash_list" => j(crate::worktrees::git_stash_list(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "conn")?,
        )?),
        "git_stash_push" => j(crate::worktrees::git_stash_push(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "message")?,
            arg(&a, "includeUntracked")?,
            arg(&a, "conn")?,
        )?),
        "git_stash_apply" => j(crate::worktrees::git_stash_apply(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "index")?,
            arg(&a, "pop")?,
            arg(&a, "conn")?,
        )?),
        "git_stash_drop" => j(crate::worktrees::git_stash_drop(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "index")?,
            arg(&a, "conn")?,
        )?),
        "git_branch_create" => j(crate::worktrees::git_branch_create(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "name")?,
            arg(&a, "checkout")?,
            arg(&a, "conn")?,
        )?),
        "git_branch_delete" => j(crate::worktrees::git_branch_delete(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "name")?,
            arg(&a, "force")?,
            arg(&a, "conn")?,
        )?),
        "git_branch_rename" => j(crate::worktrees::git_branch_rename(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "from")?,
            arg(&a, "to")?,
            arg(&a, "conn")?,
        )?),
        "git_fetch" => {
            j(crate::worktrees::git_fetch(app.state(), arg(&a, "path")?, arg(&a, "conn")?)?)
        }
        "git_revert" => j(crate::worktrees::git_revert(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "hash")?,
            arg(&a, "conn")?,
        )?),
        "git_reset" => j(crate::worktrees::git_reset(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "hash")?,
            arg(&a, "mode")?,
            arg(&a, "conn")?,
        )?),
        "git_submodule_status" => j(crate::worktrees::git_submodule_status(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "conn")?,
        )?),
        "git_check_lfs" => j(crate::worktrees::git_check_lfs(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "file")?,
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
        "git_commit_message_cancel" => {
            j(crate::worktrees::git_commit_message_cancel(arg(&a, "path")?))
        }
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
        "claude_trust_status" => j(crate::claude::claude_trust_status(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "conn")?,
        )?),
        "claude_trust_grant" => j(crate::claude::claude_trust_grant(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "conn")?,
        )?),
        "claude_agents_registry" => {
            j(crate::claude::claude_agents_registry(app.state(), arg(&a, "conn")?)?)
        }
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
            arg(&a, "crossSessionInbound")?,
            arg(&a, "conn")?,
        )?),
        "agent_attach" => {
            let anchor_id: String = arg(&a, "anchorId")?;
            let agent_id: String = arg(&a, "agentId")?;
            let conn: Option<SshConn> = arg(&a, "conn")?;
            j(attach_with_claim(client, &anchor_id, || {
                crate::agents::agent_attach(
                    app.clone(),
                    app.state(),
                    app.state(),
                    anchor_id.clone(),
                    agent_id.clone(),
                    conn.clone(),
                )
            })?)
        }
        "agent_detach" => {
            let anchor_id: String = arg(&a, "anchorId")?;
            crate::agents::agent_detach(app.state(), anchor_id.clone())?;
            // The attachment is gone for every client; no claim on it means
            // anything anymore.
            super::release_anchor(&anchor_id);
            Ok(Value::Null)
        }
        "agent_stop" => {
            let anchor_id: String = arg(&a, "anchorId")?;
            crate::agents::agent_stop(
                app.state(),
                app.state(),
                anchor_id.clone(),
                arg(&a, "agentId")?,
                arg(&a, "conn")?,
            )?;
            super::release_anchor(&anchor_id);
            Ok(Value::Null)
        }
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
        // The new-agent dialog's launch seam (E10). Peer-shaped conns were
        // intercepted above; this is also the arm a *forwarding* peer lands
        // in (its frame arrives with conn nulled), which is what lets the
        // dialog spawn onto a paired machine.
        "new_agent_launch" => j(crate::new_agent::new_agent_launch(
            app.clone(),
            app.state(),
            arg(&a, "command")?,
            arg(&a, "prompt")?,
            arg(&a, "promptPath")?,
            arg(&a, "writeOnly")?,
            arg(&a, "conn")?,
        )?),
        // The peer leg of fleet_list forwards {scope:"local"} here, so a paired
        // daemon answers with full state derivation instead of the coarse
        // agents_list shape. scope:"local" also makes re-forwarding impossible.
        "fleet_list" => j(crate::fleet::fleet_list(app.clone(), arg(&a, "scope")?)?),
        // Unattached answers from web/peer viewers. Peer-shaped conns were
        // already intercepted above, so these arms only ever see local or SSH.
        "agent_answer_permission" => j(crate::answers::agent_answer_permission(
            app.state(),
            arg(&a, "agentId")?,
            arg(&a, "decision")?,
            arg(&a, "requestId")?,
            arg(&a, "conn")?,
        )?),
        "agent_answer_text" => j(crate::answers::agent_answer_text(
            app.state(),
            arg(&a, "agentId")?,
            arg(&a, "text")?,
            arg(&a, "conn")?,
        )?),
        "agent_send" => j(crate::agents::agent_send(
            app.state(),
            app.state(),
            arg(&a, "anchorId")?,
            arg(&a, "text")?,
            arg(&a, "content")?,
        )?),
        "agent_control" => j(crate::agents::agent_control(
            app.state(),
            app.state(),
            arg(&a, "anchorId")?,
            arg(&a, "msg")?,
        )?),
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

/// Unwind a failed spawn's terminal claim. Only a claim this spawn created is
/// a candidate (`fresh_claim` — a failed respawn must not release the id its
/// predecessor still uses), and only when no session occupies the slot:
/// `fresh_claim` and losing the spawn race are not mutually exclusive — a
/// brand-new tab's slow dial can lose to a respawn on the same id, and its
/// "terminal was replaced while starting" error must not yank ownership and
/// the replay ring from under the winner's live shell.
/// The claim/attach ordering seam for a web client's agent_attach. Claim
/// BEFORE attaching — the terminal path's claim-before-spawn rule: the
/// attachment lands in the global map inside `attach`, and a GUI boot reap
/// interleaving before a claim recorded after the fact would quietly detach
/// the fresh attachment while the browser gets a success gen for a dead
/// stream. A failed attach unwinds only THIS client's claim: some failures
/// (check_id) happen before the attachment is touched at all, so another
/// client's live stream on the same anchor keeps its own claim — stripping
/// every client's (release_anchor) would unshield it from the next reap.
/// Generic over the success value: it only inspects `is_err`, and a superseded
/// attach is a SUCCESS — its claim must stand, because the anchor is still
/// attached (by the winner) and unwinding would unshield that live stream.
fn attach_with_claim<T>(
    client: &str,
    anchor_id: &str,
    attach: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    super::claim_anchor(client, anchor_id);
    let r = attach();
    if r.is_err() {
        super::unclaim_anchor(client, anchor_id);
    }
    r
}

fn unwind_failed_spawn(state: &crate::AppState, term_id: &str, fresh_claim: bool) {
    if fresh_claim && !crate::session_occupied(state, term_id) {
        super::release_term(term_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web::{
        claim_anchor, claim_term, is_web_anchor, is_web_owned, release_anchor, release_term,
        replay,
    };

    /// The backward-compatibility contract of the keystone, pinned shape by
    /// shape: peer routing is an EXTENSION of `conn`, not a replacement. The
    /// two shapes that exist today must still reach the per-command match with
    /// the exact `Option<SshConn>` they always produced.
    #[test]
    fn the_three_conn_shapes_route_where_they_always_did() {
        // null / absent: local. Both spellings, because a missing key and an
        // explicit null are the same thing to `arg()`.
        for a in [json!({ "path": "/tmp" }), json!({ "path": "/tmp", "conn": null })] {
            assert_eq!(peer_target(&a), Ok(None), "a local conn is not a peer conn");
            assert_eq!(
                arg::<Option<SshConn>>(&a, "conn"),
                Ok(None),
                "and still deserializes to None for every command arm"
            );
        }

        // SSH: unchanged, fields and all.
        let ssh = json!({ "conn": { "host": "box", "user": "hutson", "port": 2222 } });
        assert_eq!(peer_target(&ssh), Ok(None), "an SSH conn must never be intercepted");
        let parsed = arg::<Option<SshConn>>(&ssh, "conn").expect("SshConn still deserializes");
        let parsed = parsed.expect("Some, as always");
        assert_eq!((parsed.host.as_str(), parsed.port), ("box", Some(2222)));

        // Peer: the new shape, intercepted.
        let peer = json!({ "conn": { "kind": "peer", "id": "dev-7f3a" } });
        assert_eq!(peer_target(&peer), Ok(Some("dev-7f3a".to_string())));
    }

    /// A peer frame must be forwarded, never executed here — including for a
    /// command this daemon does not even have. If interception ever slipped
    /// below the match, THIS is what would happen: the local arm would answer
    /// (or refuse) a question that was addressed to another machine.
    #[test]
    fn a_peer_conn_is_decided_before_the_command_match() {
        for cmd_args in [
            json!({ "conn": { "kind": "peer", "id": "p1" }, "path": "/repo" }),
            json!({ "conn": { "kind": "peer", "id": "p1" }, "root": "/repo", "langId": "rust" }),
        ] {
            assert_eq!(
                peer_target(&cmd_args),
                Ok(Some("p1".to_string())),
                "both the sync and the lsp arg shapes route on conn alone — the \
                 command name is never consulted"
            );
            // …and the per-command match could not have run it anyway: a peer
            // conn is a shape `Option<SshConn>` refuses outright.
            assert!(
                arg::<Option<SshConn>>(&cmd_args, "conn").is_err(),
                "a peer conn reaching an arm would be a hard error, which is \
                 exactly why interception has to happen above them"
            );
        }
    }

    /// The peer executes with `conn: null` — locally, on the machine that owns
    /// the files. Nulling it on the SENDING side is also what makes a
    /// forwarding loop unexpressible.
    #[test]
    fn a_forwarded_frame_carries_a_local_conn_and_nothing_else_changes() {
        let a = json!({
            "conn": { "kind": "peer", "id": "p1" },
            "path": "/repo",
            "includeIgnored": true,
        });
        let sent = local_conn(a);
        assert_eq!(sent["conn"], Value::Null, "the peer runs it locally");
        assert_eq!(sent["path"], json!("/repo"), "every other arg rides verbatim");
        assert_eq!(sent["includeIgnored"], json!(true));
        assert_eq!(
            peer_target(&sent),
            Ok(None),
            "the forwarded frame can never be forwarded again"
        );
    }

    /// The degradation contract, sender side: a degraded forward is rewritten
    /// onto the pairing's SSH connection and re-enters the ordinary arms — the
    /// command runs as it did before pairing existed, with every other arg
    /// untouched. The rewritten frame must also be un-interceptable, or the
    /// fallback would forward itself back to the peer that just failed.
    #[test]
    fn a_degraded_forward_falls_back_onto_the_anchors_ssh_conn() {
        let args = json!({
            "conn": { "kind": "peer", "id": "p1" },
            "path": "/repo",
            "includeIgnored": true,
        });
        let ssh = json!({ "host": "studio.local", "user": "hutson", "port": 22 });
        let out = fallback_args(args, "peer-degraded: peer protocol 2 vs 1", Ok(ssh.clone()))
            .expect("a resolvable fallback rewrites, not errors");
        assert_eq!(out["conn"], ssh, "the frame now names the bootstrap SSH connection");
        assert_eq!(out["path"], json!("/repo"), "every other arg rides untouched");
        assert_eq!(out["includeIgnored"], json!(true));
        assert_eq!(peer_target(&out), Ok(None), "the fallback frame can never be re-forwarded");
        let parsed = arg::<Option<SshConn>>(&out, "conn").expect("the SSH arms can read it");
        assert_eq!(parsed.expect("Some").host, "studio.local");
    }

    /// When there is nothing to fall back to, the user must learn BOTH halves
    /// — why the peer path failed and why SSH could not step in — or the
    /// visible failure is whichever half happened to be reported.
    #[test]
    fn an_unresolvable_fallback_names_both_failures() {
        let args = json!({ "conn": { "kind": "peer", "id": "p1" }, "path": "/repo" });
        let err = fallback_args(
            args,
            "peer-degraded: peer p1 did not answer within 10s",
            Err("this pairing was not bootstrapped over an SSH anchor".into()),
        )
        .expect_err("no fallback is an error, not a silent local run");
        assert!(err.contains("did not answer"), "names the peer failure: {err}");
        assert!(err.contains("not bootstrapped"), "and names the missing fallback: {err}");
        assert!(
            !err.contains("peer-degraded: "),
            "the marker prefix is stripped — it is routing metadata, not user copy: {err}"
        );
    }

    /// A peer conn without an id is a caller bug, not a local command: it must
    /// fail loudly rather than fall through to the match and be run HERE.
    #[test]
    fn a_peer_conn_without_an_id_is_refused_not_run_locally() {
        assert!(peer_target(&json!({ "conn": { "kind": "peer" } })).is_err());
        assert!(peer_target(&json!({ "conn": { "kind": "peer", "id": "" } })).is_err());
    }

    /// Pins the lost-race unwind hazard: `fresh_claim` and losing the spawn
    /// race are NOT mutually exclusive. A brand-new tab's slow dial can lose
    /// its slot to a respawn on the same id; the loser's error arm must not
    /// yank ownership and the replay ring from under the winner's live shell
    /// (silent buffering loss + reap_orphans killing the browser's shell on a
    /// GUI reload).
    #[test]
    fn a_lost_race_spawn_failure_keeps_the_winners_claim_and_ring() {
        let state = crate::AppState::default();
        let term = "t-unwind-lostrace";
        let fresh = claim_term("c-unwind-1", term);
        assert!(fresh, "brand-new tab: the claim is fresh");
        // The racing respawn won the slot; its session occupies the tab.
        state.sessions.lock().unwrap().insert(
            term.to_string(),
            crate::PtySession { kind: crate::PtyKind::Pending, spawn_gen: 2 },
        );
        replay::record(term, 2, b"winner output");

        unwind_failed_spawn(&state, term, fresh); // loser errors out

        assert!(is_web_owned(term), "the winner's ownership must survive the loser's unwind");
        assert!(replay::replay(term, 0).is_some(), "the winner's replay ring must survive");
        release_term(term);
    }

    /// A genuinely failed fresh spawn (bad cwd, SSH dial error) leaves the
    /// slot empty and must unwind: claim gone, ring freed.
    #[test]
    fn a_genuine_spawn_failure_releases_a_fresh_claim() {
        let state = crate::AppState::default();
        let term = "t-unwind-genuine";
        let fresh = claim_term("c-unwind-2", term);
        assert!(fresh);
        replay::record(term, 1, b"partial noise");

        unwind_failed_spawn(&state, term, fresh); // no session occupies the slot

        assert!(!is_web_owned(term), "a failed fresh spawn unwinds its claim");
        assert!(replay::replay(term, 0).is_none(), "and frees its ring");
    }

    /// The attach→claim ordering race: agent_attach installs the attachment
    /// into the global map, and a GUI boot reap can interleave before the
    /// claim is recorded. The claim must exist BEFORE the attach runs (the
    /// terminal path's claim-before-spawn rule), or the reap quietly detaches
    /// the fresh attachment while the browser gets a success gen for a dead
    /// stream.
    #[test]
    fn the_claim_exists_before_the_attach_installs_the_attachment() {
        let agents = crate::agents::AgentState::default();
        let anchor = "anchor-order-race";

        let gen = super::attach_with_claim("c-order", anchor, || {
            // The attach body: the attachment lands in the map…
            crate::agents::testing::attach_dummy(&agents, anchor);
            // …and a GUI boot reap interleaves before dispatch gets control
            // back. With the claim already in place it must spare us.
            crate::agents::detach_unowned(&agents, crate::web::is_web_anchor);
            Ok(7)
        });

        assert_eq!(gen, Ok(7));
        assert_eq!(
            crate::agents::testing::attached_anchors(&agents),
            vec![anchor.to_string()],
            "a reap interleaving inside the attach must not sever the \
             attachment the browser is about to be told succeeded"
        );
        assert!(is_web_anchor(anchor), "and the claim stands afterwards");
        release_anchor(anchor);
        crate::agents::detach_all(&agents);
    }

    /// A failed attach must not leave a claim behind: nothing was attached,
    /// so there is nothing for the claim to protect — a stale claim would
    /// shield some later GUI attachment on the same anchor from its own reap.
    #[test]
    fn a_failed_attach_releases_its_claim() {
        let anchor = "anchor-attach-fail";
        // The success type is arbitrary here: attach_with_claim is generic over
        // it and only inspects is_err, and this attach never succeeds.
        let r: Result<u64, String> =
            super::attach_with_claim("c-fail", anchor, || Err("agent not found".into()));
        assert_eq!(r, Err("agent not found".to_string()));
        assert!(
            !is_web_anchor(anchor),
            "a failed attach unwinds its claim (mirror of unwind_failed_spawn)"
        );
    }

    /// A superseded attach is a SUCCESS, not a failure: its own reader lost
    /// the slot, but the anchor is still attached — by the winner. Unwinding
    /// the claim here would strip the protection from that live stream and let
    /// the next GUI reload's reap detach it.
    #[test]
    fn a_superseded_attach_keeps_its_claim() {
        let anchor = "anchor-superseded";
        let r = super::attach_with_claim("c-superseded", anchor, || {
            Ok::<_, String>(crate::agents::AttachResult { gen: 4, superseded: true })
        });
        assert!(r.as_ref().is_ok_and(|a| a.superseded));
        assert!(
            is_web_anchor(anchor),
            "losing the gen race is not an attach failure; the winner's stream on this \
             anchor must stay reap-protected"
        );
        release_anchor(anchor);
    }

    /// A failed attach unwinds only ITS OWN claim. check_id fails before
    /// agent_attach's replace path ever touches the attachment, so client B's
    /// stream on the same anchor is alive and still B's — client A's
    /// malformed attach stripping every client's claim would leave that live
    /// stream unshielded from the next GUI reload's reap.
    #[test]
    fn a_failed_attach_unwinds_only_its_own_claim() {
        let anchor = "anchor-foreign-claim";
        claim_anchor("c-owner", anchor);

        let r: Result<u64, String> = super::attach_with_claim("c-mallory", anchor, || {
            // check_id rejects before anything is torn down.
            Err("bad agent id: nope".into())
        });

        assert!(r.is_err());
        assert!(
            is_web_anchor(anchor),
            "A's failed attach must not strip B's claim on the same anchor \
             (B's attachment was never touched and must stay reap-protected)"
        );
        release_anchor(anchor);
    }

    /// A failed respawn (claim not fresh) never releases the id, occupied or
    /// not — the existing gate, kept pinned.
    #[test]
    fn a_failed_respawn_never_releases_the_reused_id() {
        let state = crate::AppState::default();
        let term = "t-unwind-respawn";
        claim_term("c-unwind-3", term);
        let fresh = claim_term("c-unwind-3", term);
        assert!(!fresh, "respawn: the id was already owned");

        unwind_failed_spawn(&state, term, fresh);

        assert!(is_web_owned(term), "respawn failure keeps the ownership");
        release_term(term);
    }
}
