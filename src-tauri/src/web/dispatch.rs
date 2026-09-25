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
// Two command shapes never reach the match below as themselves. One is a
// `conn` naming a paired peer. See `peer_target`: a command hut-server serves
// runs on that device's hut-server session (`peer_route`,
// src/peer/transport.rs), as do the session's own `remote_state` and
// `remote_remedy`; anything else is forwarded whole to the device's daemon,
// which runs it locally (`dispatch/1`, until Phase 8 retires it), and
// `HUT_PEER_LEGACY=1` forwards everything. When the device can't be reached
// (it is asleep, or on a build this one cannot speak to), that is the answer
// the caller gets — nothing substitutes a different transport for it. The
// other is an SSH workspace's `fs`, `search`, `git`, `watch`, `lsp` or
// `agents` command, which runs on the workspace's hut-server session
// (`remote_route`, src/remote/session.rs) unless `HUT_REMOTE_LEGACY=1` keeps
// the SSH arms below. The conn-less companions of a watch or an install
// (`fs_unwatch`, `unwatch_worktrees`, `lsp_install_cancel`, a conn-less
// `fs_watch_files`) follow what they accompany to its SSH host or paired
// device (`Sessions::route`). Everything else (`conn: null`, an SSH terminal) is
// exactly as it always was.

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
    //
    // Routing's bookkeeping runs first, for every command, on both kinds
    // of session: a client's tree or open files moving to a peer have left
    // the SSH host they were on (and the other way round), and each
    // `Sessions::route` lets go of them where they were. A conn-less
    // companion goes to the device what it follows went to.
    let args = args;
    let routed = remote_target(app, client, cmd, &args);
    let peer_companion = peer_companion_target(app, client, cmd, &args);
    let peer_id = match peer_target(&args)? {
        Some(peer_id) => Some(peer_id),
        None => peer_companion,
    };
    if let Some(peer_id) = peer_id {
        if let Some(reply) = peer_route(app, client, cmd, &args, &peer_id).await {
            return reply;
        }
        let (fwd_app, fwd_cmd, fwd_peer) = (app.clone(), cmd.to_string(), peer_id.clone());
        let frame = local_conn(args.clone());
        // Whatever comes back IS the answer, including a failure. A peer that
        // is asleep or on an older build used to be re-routed over the SSH
        // connection it was paired from; that silently moved the user's work
        // onto a different transport, so now it is reported.
        return tauri::async_runtime::spawn_blocking(move || {
            crate::peer::route::forward(&fwd_app, &fwd_peer, &fwd_cmd, frame)
        })
        .await
        .map_err(|e| format!("dispatch task failed: {e}"))?;
    }

    // An SSH workspace's served commands run on its hut-server session, as
    // do the session's own `remote_state`/`remote_remedy`, and
    // `remote_settings`, which the window sends its `remote.*` settings with.
    // Awaited here: a request on the session blocks no thread.
    if let Some(conn) = routed {
        return remote_route(app, client, &conn, cmd, &args).await;
    }
    // The window's own remote commands, read by `Sessions::window_command`
    // exactly as the webview's invoke handler reads them.
    let sessions = app.state::<crate::remote::session::Sessions>();
    match cmd {
        "remote_settings" => return sessions.window_command(cmd, &args).await.expect("a window command"),
        "remote_state" | "remote_remedy" => {
            arg::<SshConn>(&args, "conn")?;
            return sessions.window_command(cmd, &args).await.expect("a window command");
        }
        _ => {}
    }

    // The genuinely-async commands: they await the language server over a
    // channel rather than blocking a thread, so they run right here.
    if let Some(v) = lsp_dispatch(app, cmd, &args).await? {
        return Ok(v);
    }

    let (app, client, cmd) = (app.clone(), client.to_string(), cmd.to_string());
    tauri::async_runtime::spawn_blocking(move || sync_dispatch(&app, &client, &cmd, args))
        .await
        .map_err(|e| format!("dispatch task failed: {e}"))?
}

/// The SSH workspace whose hut-server session runs `cmd` for web client
/// `client` (`Sessions::route`), unless the legacy arms were asked for
/// (`HUT_REMOTE_LEGACY=1`, until Phase 8 deletes them).
fn remote_target(app: &AppHandle, client: &str, cmd: &str, args: &Value) -> Option<SshConn> {
    use crate::remote::session;
    if session::legacy() {
        return None;
    }
    app.state::<session::Sessions>().route(client, cmd, args)
}

/// The paired device a conn-less companion (`fs_unwatch`,
/// `unwatch_worktrees`, `lsp_install_cancel`, a conn-less `fs_watch_files`)
/// follows its command to, from the peer sessions' records
/// (`Sessions::route`), which this keeps for every command; `None` for
/// anything else (a peer conn is `peer_target`'s) and while
/// `HUT_PEER_LEGACY=1` forwards everything.
fn peer_companion_target(app: &AppHandle, client: &str, cmd: &str, args: &Value) -> Option<String> {
    use crate::peer::transport as peer;
    if peer::legacy() {
        return None;
    }
    let routed = peer::sessions(app).route(client, cmd, args)?;
    let named = args.get("conn").is_some_and(|c| !c.is_null());
    (!named).then_some(routed.id)
}

/// Run a routed command on `conn`'s session (src/remote/session.rs). The
/// app-side parts stay here: `fs_list`'s stale-listing tokens (per client,
/// like the local arm) and the commit-message draft, whose model call runs
/// on this machine.
async fn remote_route(app: &AppHandle, client: &str, conn: &SshConn, cmd: &str, args: &Value) -> Result<Value, String> {
    let sessions = app.state::<crate::remote::session::Sessions>();
    match cmd {
        "fs_list" => routed_fs_list(&sessions, client, conn, args).await,
        "git_commit_message" => routed_commit_message(app, &sessions, conn, args).await,
        _ => sessions.call_as(client, conn, cmd, args.clone()).await,
    }
}

/// Run a command for the paired device `peer_id` on its hut-server session
/// (src/peer/transport.rs), with the same app-side parts as an SSH
/// workspace's; `None` for a command hut-server doesn't serve, which is
/// forwarded over `dispatch/1`, and for every command while
/// `HUT_PEER_LEGACY=1` keeps that link for everything.
async fn peer_route(app: &AppHandle, client: &str, cmd: &str, args: &Value, peer_id: &str) -> Option<Result<Value, String>> {
    use crate::peer::transport::{self as peer, PeerConn};
    if peer::legacy() {
        return None;
    }
    let sessions = peer::sessions(app);
    let device = PeerConn { id: peer_id.to_string() };
    Some(match cmd {
        "remote_state" | "remote_remedy" => sessions.window_command(cmd, args).await?,
        _ if !hut_proto::caps::served_by_server(cmd) => return None,
        "fs_list" => routed_fs_list(sessions, client, &device, args).await,
        "git_commit_message" => routed_commit_message(app, sessions, &device, args).await,
        _ => sessions.call_as(client, &device, cmd, args.clone()).await,
    })
}

/// `fs_list` on the session, with the local arm's stale-token check around
/// it: a listing overtaken by a newer one for the same path answers
/// `{stale, token}`.
async fn routed_fs_list<K: crate::remote::session::SessionKey>(
    sessions: &crate::remote::session::Sessions<K>,
    client: &str,
    conn: &K,
    args: &Value,
) -> Result<Value, String> {
    let path: String = arg(args, "path")?;
    let token: Option<u64> = arg(args, "token")?;
    let stale = |t: u64| json!({ "stale": true, "token": t });
    if let Some(t) = token {
        if crate::fs_list_token_start(client, &path, t) {
            return Ok(stale(t));
        }
    }
    let listing = sessions.call_as(client, conn, "fs_list", args.clone()).await?;
    match token {
        Some(t) if crate::fs_list_token_stale(client, &path, t) => Ok(stale(t)),
        _ => Ok(listing),
    }
}

/// `git_commit_message`: the staged diff and recent subjects from the
/// server, then the draft on this machine ("local: AI").
async fn routed_commit_message<K: crate::remote::session::SessionKey>(
    app: &AppHandle,
    sessions: &crate::remote::session::Sessions<K>,
    conn: &K,
    args: &Value,
) -> Result<Value, String> {
    let path: String = arg(args, "path")?;
    let inputs = sessions.call(conn, "git_commit_message", args.clone()).await?;
    let text = |key: &str| inputs.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
    let (diff, log) = (text("diff"), text("log"));
    let app = app.clone();
    let draft = tauri::async_runtime::spawn_blocking(move || {
        crate::worktrees::draft_commit_message(&app, path, false, &diff, &log)
    })
    .await
    .map_err(|e| format!("dispatch task failed: {e}"))??;
    j(draft)
}

/// The webview's side door: its invokes reach the registered commands
/// directly, so a command [`remote_route`] answers is taken here and
/// answered through [`dispatch`] (as the GUI client, whose per-client state
/// the native commands keep under [`crate::GUI_CLIENT`]); any other invoke is
/// handed back for the command table.
pub fn take_remote_invoke(invoke: tauri::ipc::Invoke) -> Option<tauri::ipc::Invoke> {
    let tauri::ipc::InvokeBody::Json(args) = invoke.message.payload() else {
        return Some(invoke);
    };
    let app = invoke.message.webview().app_handle().clone();
    // Both routings run, for their bookkeeping; a companion following its
    // command to a paired device goes through `dispatch` as well.
    let ssh = remote_target(&app, crate::GUI_CLIENT, invoke.message.command(), args);
    let peer = peer_companion_target(&app, crate::GUI_CLIENT, invoke.message.command(), args);
    if ssh.is_none() && peer.is_none() {
        return Some(invoke);
    }
    let (cmd, args) = (invoke.message.command().to_string(), args.clone());
    invoke.resolver.respond_async(async move {
        dispatch(&app, crate::GUI_CLIENT, &cmd, args).await.map_err(tauri::ipc::InvokeError::from)
    });
    None
}

/// The `lsp.rs` commands, every one an `async fn`: `Some(reply)` for one of
/// them, `None` for anything else so the caller falls through to the sync
/// table (the `lsp_install` family is sync and lives there).
///
/// Most share the position-request signature (`lsp_args!`); the rest build
/// their own tuple from the same camelCase keys ui/src/lsp.js sends.
async fn lsp_dispatch(app: &AppHandle, cmd: &str, a: &Value) -> Result<Option<Value>, String> {
    use crate::lsp;
    // Positional: (app, state, ssh, root, path, langId, cmd, line, character, text, conn).
    macro_rules! lsp_args {
        () => {
            (
                app.clone(),
                app.state(),
                app.state::<crate::ssh::SshManager>(),
                arg(a, "root")?,
                arg(a, "path")?,
                arg(a, "langId")?,
                arg(a, "cmd")?,
                arg(a, "line")?,
                arg(a, "character")?,
                arg(a, "text")?,
                arg(a, "conn")?,
            )
        };
    }
    // A bad arg is the reply (`Err`), never a fall-through to "unknown".
    let v = match cmd {
        "lsp_definition" => {
            let (ah, st, sm, r, p, l, c, ln, ch, t, cn) = lsp_args!();
            j(lsp::lsp_definition(ah, st, sm, r, p, l, c, ln, ch, t, cn).await?)?
        }
        "lsp_hover" => {
            let (ah, st, sm, r, p, l, c, ln, ch, t, cn) = lsp_args!();
            j(lsp::lsp_hover(ah, st, sm, r, p, l, c, ln, ch, t, cn).await?)?
        }
        "lsp_completion" => {
            let (ah, st, sm, r, p, l, c, ln, ch, t, cn) = lsp_args!();
            j(lsp::lsp_completion(ah, st, sm, r, p, l, c, ln, ch, t, cn).await?)?
        }
        "lsp_references" => {
            let (ah, st, sm, r, p, l, c, ln, ch, t, cn) = lsp_args!();
            j(lsp::lsp_references(ah, st, sm, r, p, l, c, ln, ch, t, cn).await?)?
        }
        "lsp_signature_help" => {
            let (ah, st, sm, r, p, l, c, ln, ch, t, cn) = lsp_args!();
            j(lsp::lsp_signature_help(ah, st, sm, r, p, l, c, ln, ch, t, cn).await?)?
        }
        "lsp_prepare_rename" => {
            let (ah, st, sm, r, p, l, c, ln, ch, t, cn) = lsp_args!();
            j(lsp::lsp_prepare_rename(ah, st, sm, r, p, l, c, ln, ch, t, cn).await?)?
        }
        "lsp_rename" => j(lsp::lsp_rename(
            app.clone(),
            app.state(),
            app.state::<crate::ssh::SshManager>(),
            arg(a, "root")?,
            arg(a, "path")?,
            arg(a, "langId")?,
            arg(a, "cmd")?,
            arg(a, "line")?,
            arg(a, "character")?,
            arg(a, "newName")?,
            arg(a, "text")?,
            arg(a, "conn")?,
        )
        .await?)?,
        "lsp_formatting" => j(lsp::lsp_formatting(
            app.clone(),
            app.state(),
            app.state::<crate::ssh::SshManager>(),
            arg(a, "root")?,
            arg(a, "path")?,
            arg(a, "langId")?,
            arg(a, "cmd")?,
            arg(a, "tabSize")?,
            arg(a, "insertSpaces")?,
            arg(a, "text")?,
            arg(a, "conn")?,
        )
        .await?)?,
        "lsp_code_action" => j(lsp::lsp_code_action(
            app.clone(),
            app.state(),
            app.state::<crate::ssh::SshManager>(),
            arg(a, "root")?,
            arg(a, "path")?,
            arg(a, "langId")?,
            arg(a, "cmd")?,
            arg(a, "startLine")?,
            arg(a, "startCharacter")?,
            arg(a, "endLine")?,
            arg(a, "endCharacter")?,
            arg(a, "diagnostics")?,
            arg(a, "text")?,
            arg(a, "conn")?,
        )
        .await?)?,
        "lsp_code_action_resolve" => j(lsp::lsp_code_action_resolve(
            app.clone(),
            app.state(),
            app.state::<crate::ssh::SshManager>(),
            arg(a, "root")?,
            arg(a, "cmd")?,
            arg(a, "action")?,
            arg(a, "conn")?,
        )
        .await?)?,
        "lsp_execute_command" => j(lsp::lsp_execute_command(
            app.clone(),
            app.state(),
            app.state::<crate::ssh::SshManager>(),
            arg(a, "root")?,
            arg(a, "cmd")?,
            arg(a, "command")?,
            arg(a, "arguments")?,
            arg(a, "conn")?,
        )
        .await?)?,
        "lsp_document_symbols" => j(lsp::lsp_document_symbols(
            app.clone(),
            app.state(),
            app.state::<crate::ssh::SshManager>(),
            arg(a, "root")?,
            arg(a, "path")?,
            arg(a, "langId")?,
            arg(a, "cmd")?,
            arg(a, "text")?,
            arg(a, "conn")?,
        )
        .await?)?,
        // The editor closed the document's tab.
        "lsp_close" => j(lsp::lsp_close(app.state(), arg(a, "root")?, arg(a, "path")?, arg(a, "cmd")?, arg(a, "conn")?).await?)?,
        // The status chip (ui/src/lspStatusUi.js). Its events —
        // `lsp://status`, like `lsp://diagnostics` and `lsp://apply-edit`
        // — already go through `web::emit_all`, so a browser sees the
        // server come up the same way the webview does.
        "lsp_status" => j(lsp::lsp_status(app.state(), arg(a, "root")?, arg(a, "cmd")?, arg(a, "conn")?).await?)?,
        "lsp_start" => {
            j(lsp::lsp_start(app.clone(), app.state(), app.state::<crate::ssh::SshManager>(), arg(a, "root")?, arg(a, "cmd")?, arg(a, "conn")?).await?)?
        }
        "lsp_restart" => {
            j(lsp::lsp_restart(app.clone(), app.state(), app.state::<crate::ssh::SshManager>(), arg(a, "root")?, arg(a, "cmd")?, arg(a, "conn")?).await?)?
        }
        _ => return Ok(None),
    };
    Ok(Some(v))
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
                // No persistent (tmux-backed) shells for served browser
                // clients — deliberately, not as an oversight.
                //
                // Two reasons. Ownership: a browser's shells are reaped when
                // ITS client is gone, on a grace timer the webview knows
                // nothing about, while the boot orphan sweep reconciles
                // against the split trees the webview persisted — which never
                // contain a browser's pane keys. A tmux-backed browser shell
                // would therefore be swept as an orphan by the next GUI
                // launch, killing a live remote user's session. Sizing: the
                // ladder assumes one client per window so pane size can be
                // pushed on every fit; two clients on one window letterbox
                // whichever has the larger grid.
                //
                // Browser clients keep the replay ring (web/replay.rs), which
                // is the continuity mechanism actually built for them.
                None,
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
        // Shell persistence (ui/src/shellPersist.js) is webview-only, and for
        // the same reason as reap_orphans: a browser's reconcile runs against
        // ITS persisted pane keys, so served literally these would kill the
        // webview's tmux windows as "orphans", sweep its snapshots as stale,
        // and mint scoped remote names it would then reap. Browser shells are
        // never tmux-backed anyway (see pty_spawn). So each answers exactly
        // what the frontend reads as "not available here", instead of an
        // unknown command it happens to swallow.
        "tmux_probe" | "tmux_probe_remote" => j(crate::shells::TmuxInfo {
            install_hint: crate::shells::install_hint(),
            socket: crate::shells::SOCKET.into(),
            ..Default::default()
        }),
        "tmux_style" | "tmux_style_remote" => Ok(Value::Null),
        "tmux_list" | "tmux_list_remote" | "tmux_kill" | "tmux_kill_remote" | "install_id" => {
            Err("shell persistence is not served to browser clients".into())
        }
        "shell_snapshot_save" | "shell_snapshot_load" => Ok(Value::Null),
        "shell_snapshot_prune" => Ok(json!(0)),
        // The `th` link on the machine running the daemon. The settings row
        // that drives these is not gated on __TAURI__, and the daemon IS the
        // installed app, so "is th linked, link it" means the same thing from
        // a browser; the one admin prompt an install can need appears on the
        // host's screen, as it does for the webview.
        "cli_status" => j(crate::cli::cli_status()),
        "cli_install" => j(crate::cli::cli_install()?),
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
        "fs_read_text" => j(crate::fs_read_text(app.state(), arg(&a, "path")?, arg(&a, "withHash")?, arg(&a, "conn")?)?),
        "fs_write_text" => j(crate::fs_write_text(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "contents")?,
            arg(&a, "baseHash")?,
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
                None => hut_core::fs::read_bytes(std::path::Path::new(&path)).map_err(|e| e.to_string())?,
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
        // Over ssh the probe asks the host (lsp.rs remote_probe_cmd).
        "lsp_probe" => j(crate::lsp::lsp_probe(app.state(), arg(&a, "bin")?, arg(&a, "conn")?)),
        "lsp_probe" => j(crate::lsp::lsp_probe(
            app.state::<crate::ssh::SshManager>(),
            arg(&a, "bin")?,
            arg(&a, "conn")?,
        )),
        "find_definition" => j(crate::nav::find_definition(
            arg(&a, "root")?,
            arg(&a, "symbol")?,
            arg(&a, "ext")?,
        )?),
        // Language-server auto-install (ui/src/lspAutoInstallUi.js). Progress
        // rides `lsp://install` through `web::emit_all`, so the titlebar strip
        // paints in a browser too.
        "lsp_workspace_langs" => j(crate::lsp_install::lsp_workspace_langs(
            app.state(),
            arg(&a, "root")?,
            arg(&a, "conn")?,
        )?),
        "lsp_install_probe" => j(crate::lsp_install::lsp_install_probe(
            app.state(),
            arg(&a, "names")?,
            arg(&a, "conn")?,
        )?),
        "lsp_install_start" => j(crate::lsp_install::lsp_install_start(
            app.clone(),
            app.state(),
            app.state(),
            arg(&a, "id")?,
            arg(&a, "server")?,
            arg(&a, "command")?,
            arg(&a, "conn")?,
        )?),
        "lsp_install_cancel" => {
            j(crate::lsp_install::lsp_install_cancel(app.state(), arg(&a, "id")?))
        }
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
        // The context card (ui/src/agentContextCard.js) and the dashboard's
        // housekeeping sweep (ui/src/dashboard.js): all read the anchor host
        // through the pooled SshManager, nothing about the window.
        "agent_context" => j(crate::agent_context::agent_context(
            app.state(),
            arg(&a, "cwd")?,
            arg(&a, "conn")?,
        )?),
        "housekeep_session_tree" => j(crate::housekeep::housekeep_session_tree(
            app.state(),
            arg(&a, "agentId")?,
            arg(&a, "label")?,
            arg(&a, "live")?,
            arg(&a, "conn")?,
        )?),
        "housekeep_footprint" => j(crate::housekeep::housekeep_footprint(
            app.state(),
            arg(&a, "cwd")?,
            arg(&a, "conn")?,
        )?),
        "housekeep_scan" => j(crate::housekeep::housekeep_scan(
            app.state(),
            arg(&a, "targets")?,
            arg(&a, "excludePaths")?,
        )),
        "housekeep_remove" => {
            j(crate::housekeep::housekeep_remove(app.state(), arg(&a, "items")?))
        }
        "housekeep_autoclean" => j(crate::housekeep::housekeep_autoclean(
            app.state(),
            arg(&a, "targets")?,
            arg(&a, "excludePaths")?,
            arg(&a, "policy")?,
        )),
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
        // The editor's change gutter (ui/src/gitFile.js): `-U0` against the
        // index, on the file's own host.
        "git_gutter_diff" => j(crate::worktrees::git_gutter_diff(
            app.state(),
            arg(&a, "path")?,
            arg(&a, "file")?,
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
        // Ghost text (ui/src/ghostTextUi.js): one headless `claude -p` per
        // request, on the machine running the daemon. The browser's editor is
        // the same editor, so it gets the same completions.
        "claude_complete" => j(crate::complete::claude_complete(
            app.state(),
            arg(&a, "id")?,
            arg(&a, "prompt")?,
            arg(&a, "model")?,
            arg(&a, "timeoutMs")?,
        )?),
        "claude_complete_cancel" => {
            crate::complete::claude_complete_cancel(app.state(), arg(&a, "id")?);
            Ok(Value::Null)
        }
        "agent_stop" => j(crate::agents::agent_stop(
            app.state(),
            arg(&a, "agentId")?,
            arg(&a, "conn")?,
        )?),
        "agent_forget" => {
            j(crate::agents::agent_forget(app.state(), arg(&a, "agentId")?, arg(&a, "conn")?)?)
        }
        "agents_stop_all" => j(crate::agents::agents_stop_all(
            app.state(),
            arg(&a, "agentIds")?,
            arg(&a, "conn")?,
        )?),
        "agents_clear_all" => j(crate::agents::agents_clear_all(
            app.state(),
            arg(&a, "agentIds")?,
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
        // "Open in editor" for command output (ui/src/editor.js
        // openTextInEditor): the file lands in the daemon host's scratch dir,
        // and the tab that opens it reads it from there with a local conn.
        "scratch_write" => j(crate::scratch::scratch_write(
            arg(&a, "title")?,
            arg(&a, "ext")?,
            arg(&a, "contents")?,
        )?),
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
        // The pairing surface. Absent until now purely by omission — the match
        // grew a command at a time — which left a `th web` page with a Pairing
        // pane that could not list a single device and a titlebar pill that
        // never appeared, both failing as "unknown command" rather than as
        // anything a user could act on.
        //
        // No privilege is added by being here. This bridge already serves
        // `pty_spawn`, so a client holding the token can run arbitrary code as
        // the user; withholding the pairing table from it protected nothing and
        // only made the browser build quietly worse than the webview.
        "pairing_enabled" => j(crate::peer::commands::pairing_enabled()),
        "pairing_set_enabled" => {
            j(crate::peer::commands::pairing_set_enabled(app.clone(), arg(&a, "enabled")?)?)
        }
        "peer_list" => j(crate::peer::commands::peer_list(app.clone())?),
        "peer_discovered" => j(crate::peer::commands::peer_discovered(app.clone())?),
        "peer_rescan" => j(crate::peer::commands::peer_rescan(app.clone())?),
        "peer_dismiss" => {
            j(crate::peer::commands::peer_dismiss(app.clone(), arg(&a, "fingerprint")?)?)
        }
        "peer_undismiss_all" => j(crate::peer::commands::peer_undismiss_all(app.clone())?),
        "peer_dismissed_count" => j(crate::peer::commands::peer_dismissed_count()),
        "peer_arm" => j(crate::peer::commands::peer_arm(app.clone())?),
        "peer_disarm" => j(crate::peer::commands::peer_disarm(app.clone())?),
        "peer_armed" => j(crate::peer::commands::peer_armed()),
        "peer_pair_start" => j(crate::peer::commands::peer_pair_start(
            app.clone(),
            arg(&a, "host")?,
            arg(&a, "port")?,
        )?),
        "peer_pair_answer" => j(crate::peer::commands::peer_pair_answer(
            arg(&a, "sessionId")?,
            arg(&a, "approved")?,
        )?),
        "peer_sessions" => j(crate::peer::commands::peer_sessions()),
        "peer_unpair" => j(crate::peer::commands::peer_unpair(app.clone(), arg(&a, "id")?)?),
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
fn unwind_failed_spawn(state: &crate::AppState, term_id: &str, fresh_claim: bool) {
    if fresh_claim && !crate::session_occupied(state, term_id) {
        super::release_term(term_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web::{claim_term, is_web_owned, release_term, replay};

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

    // --- registry parity ------------------------------------------------------
    //
    // The match above grew a command at a time, and every command it missed
    // failed in a browser as "unknown command" — silently, since most callers
    // `.catch(() => {})`. So the table is checked against main.rs's registry
    // at test time: a command is either dispatched here, or it is listed below
    // with the reason a served browser page must not reach it.

    /// Registered commands the WS bridge deliberately does not serve. Each is
    /// either something only the native window can do, or something a browser
    /// client must NOT be allowed to do to the webview's state.
    const NATIVE_ONLY: &[(&str, &str)] = &[
        (
            "take_pending_opens",
            "paths dropped on THIS machine's dock; openWith.js gates on __TAURI__ (see main.rs)",
        ),
        (
            "asset_grant_dir",
            "grants a directory to the `hutasset:` webview URI scheme, which a browser cannot load",
        ),
        ("update_check", "swaps the .app; update.js and the settings section gate on __TAURI__"),
        ("update_status", "seed for the GUI-only update pill (update.js gates on __TAURI__)"),
        ("update_install", "swaps the .app and relaunches; GUI-only by construction"),
        (
            "peer_invoke",
            "the webview's one hop INTO dispatch (ui/src/tauri.js); a WS frame is already here",
        ),
    ];

    /// Web-only commands: arms with no registry entry, by design.
    const WEB_ONLY: &[&str] = &["pty_replay"];

    /// Every `name` in main.rs's `generate_handler![…]`, path prefix stripped.
    fn registered_commands() -> Vec<String> {
        let src = include_str!("../main.rs");
        let start = src.find("generate_handler![").expect("main.rs registers commands");
        let body = &src[start + "generate_handler![".len()..];
        let end = body.find(']').expect("the registry closes");
        body[..end]
            .split(',')
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.rsplit("::").next().unwrap().to_string())
            .collect()
    }

    /// Every string literal in pattern position in THIS file's dispatch code
    /// (the part before the test module): `"name" =>`, `"a" | "b"`, and the
    /// `if let "a" | "b" = cmd` form.
    fn dispatched_commands() -> Vec<String> {
        let src = include_str!("dispatch.rs");
        let code = &src[..src.find("#[cfg(test)]").expect("tests follow the code")];
        let mut out = Vec::new();
        let mut rest = code;
        while let Some(open) = rest.find('"') {
            let after_open = &rest[open + 1..];
            let Some(close) = after_open.find('"') else { break };
            let lit = &after_open[..close];
            let before = rest[..open].trim_end();
            let after = after_open[close + 1..].trim_start();
            let in_pattern = after.starts_with("=>")
                || after.starts_with('|')
                || before.ends_with('|')
                || before.ends_with("let");
            if in_pattern && !lit.is_empty() && lit.chars().all(|c| c.is_ascii_lowercase() || c == '_') {
                out.push(lit.to_string());
            }
            rest = &after_open[close + 1..];
        }
        out
    }

    /// The contract: a command the app registers is reachable from a browser,
    /// or it is on the native-only list with a reason. Nothing falls between.
    #[test]
    fn every_registered_command_is_dispatched_or_declared_native_only() {
        let registered = registered_commands();
        let dispatched = dispatched_commands();
        assert!(registered.len() > 100, "the registry parsed: {}", registered.len());
        assert!(dispatched.len() > 100, "the arms parsed: {}", dispatched.len());
        assert!(dispatched.iter().any(|c| c == "lsp_definition"), "the async lsp arms count");

        let missing: Vec<&str> = registered
            .iter()
            .map(String::as_str)
            .filter(|c| !dispatched.iter().any(|d| d == c))
            .filter(|c| !NATIVE_ONLY.iter().any(|(n, _)| n == c))
            .collect();
        assert!(
            missing.is_empty(),
            "registered in main.rs but unreachable from a browser (add a dispatch arm, \
             or list it in NATIVE_ONLY with a reason): {missing:?}"
        );

        // Keep the allowlist honest in both directions: nothing on it is
        // secretly dispatched anyway, and nothing on it has been unregistered.
        for (name, reason) in NATIVE_ONLY {
            assert!(!reason.is_empty(), "{name} needs a reason");
            assert!(!dispatched.contains(&name.to_string()), "{name} is dispatched; drop it from NATIVE_ONLY");
            assert!(registered.contains(&name.to_string()), "{name} is no longer registered; drop it from NATIVE_ONLY");
        }

        // And every arm names a real command (a typo here would be a dead arm
        // that the browser's call never matches).
        let phantom: Vec<&str> = dispatched
            .iter()
            .map(String::as_str)
            .filter(|c| !registered.iter().any(|r| r == c) && !WEB_ONLY.contains(c))
            .collect();
        assert!(phantom.is_empty(), "dispatch arms for commands main.rs never registers: {phantom:?}");
    }
}
