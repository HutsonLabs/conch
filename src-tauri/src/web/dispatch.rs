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
// Where a command runs is decided before the match below, by
// `hut_proto::caps::carrier` (docs/plans/remote-server.md, Phase 8). An SSH
// workspace's served commands (`fs`, `search`, `git`, `watch`, `lsp`,
// `agents`) run on the workspace's conch-server session (`remote_route`,
// src/remote/session.rs). The conn-less companions of a watch or an install
// (`fs_unwatch`, `unwatch_worktrees`, `lsp_install_cancel`, a conn-less
// `fs_watch_files`) follow what they accompany to its SSH host
// (`Sessions::route`). What reaches the match is this machine's: `conn:
// null`, an SSH workspace's terminals (their own SSH channel, as Zed keeps
// them) and its connection management.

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
    // Routing runs BEFORE the lsp branch and before the per-command match:
    // one point covers both paths (the lsp commands take a `conn` like
    // everything else, and an SSH workspace's language server has to run
    // where its files are). Its bookkeeping runs for every command: a
    // client's tree or open files moving off an SSH host have left it, and
    // `Sessions::route` lets go of them there.
    let routed = remote_target(app, client, cmd, &args);

    // An SSH workspace's served commands run on its conch-server session, as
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
        // "Also allow over Tailscale" (#66): this device's record of the
        // host's tailnet listener, set over SSH or by hand.
        "remote_tailnet" => {
            arg::<SshConn>(&args, "conn")?;
            return crate::remote::tailnet::command(app, &args).await;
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

/// The SSH workspace whose conch-server session runs `cmd` for web client
/// `client` (`Sessions::route`).
fn remote_target(app: &AppHandle, client: &str, cmd: &str, args: &Value) -> Option<SshConn> {
    app.state::<crate::remote::session::Sessions>().route(client, cmd, args)
}

/// Run a routed command on `conn`'s session (src/remote/session.rs). The
/// app-side part stays here: `fs_list`'s stale-listing tokens (per client,
/// like the local arm).
async fn remote_route(app: &AppHandle, client: &str, conn: &SshConn, cmd: &str, args: &Value) -> Result<Value, String> {
    let sessions = app.state::<crate::remote::session::Sessions>();
    match cmd {
        "fs_list" => routed_fs_list(&sessions, client, conn, args).await,
        _ => sessions.call_as(client, conn, cmd, args.clone()).await,
    }
}

/// `fs_list` on the session, with the local arm's stale-token check around
/// it: a listing overtaken by a newer one for the same path answers
/// `{stale, token}`.
async fn routed_fs_list(
    sessions: &crate::remote::session::Sessions,
    client: &str,
    conn: &SshConn,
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

/// The webview's side door: its invokes reach the registered commands
/// directly, so a command [`remote_route`] answers is taken here and
/// answered through [`dispatch`] (as the invoking window's GUI client, the
/// same [`crate::gui_client_id`] its native commands keep per-client state
/// under); any other invoke is handed back for the command table.
pub fn take_remote_invoke(invoke: tauri::ipc::Invoke) -> Option<tauri::ipc::Invoke> {
    let tauri::ipc::InvokeBody::Json(args) = invoke.message.payload() else {
        return Some(invoke);
    };
    let webview = invoke.message.webview();
    let app = webview.app_handle().clone();
    let client = crate::gui_client_id(webview.label());
    if remote_target(&app, &client, invoke.message.command(), args).is_none() {
        return Some(invoke);
    }
    let (cmd, args) = (invoke.message.command().to_string(), args.clone());
    invoke.resolver.respond_async(async move {
        dispatch(&app, &client, &cmd, args).await.map_err(tauri::ipc::InvokeError::from)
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
    // Positional: (app, state, root, path, langId, cmd, line, character, text, conn).
    macro_rules! lsp_args {
        () => {
            (
                app.clone(),
                app.state(),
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
            let (ah, st, r, p, l, c, ln, ch, t, cn) = lsp_args!();
            j(lsp::lsp_definition(ah, st, r, p, l, c, ln, ch, t, cn).await?)?
        }
        "lsp_hover" => {
            let (ah, st, r, p, l, c, ln, ch, t, cn) = lsp_args!();
            j(lsp::lsp_hover(ah, st, r, p, l, c, ln, ch, t, cn).await?)?
        }
        "lsp_completion" => {
            let (ah, st, r, p, l, c, ln, ch, t, cn) = lsp_args!();
            j(lsp::lsp_completion(ah, st, r, p, l, c, ln, ch, t, cn).await?)?
        }
        "lsp_references" => {
            let (ah, st, r, p, l, c, ln, ch, t, cn) = lsp_args!();
            j(lsp::lsp_references(ah, st, r, p, l, c, ln, ch, t, cn).await?)?
        }
        "lsp_signature_help" => {
            let (ah, st, r, p, l, c, ln, ch, t, cn) = lsp_args!();
            j(lsp::lsp_signature_help(ah, st, r, p, l, c, ln, ch, t, cn).await?)?
        }
        "lsp_prepare_rename" => {
            let (ah, st, r, p, l, c, ln, ch, t, cn) = lsp_args!();
            j(lsp::lsp_prepare_rename(ah, st, r, p, l, c, ln, ch, t, cn).await?)?
        }
        "lsp_rename" => j(lsp::lsp_rename(
            app.clone(),
            app.state(),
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
            arg(a, "root")?,
            arg(a, "cmd")?,
            arg(a, "action")?,
            arg(a, "conn")?,
        )
        .await?)?,
        "lsp_execute_command" => j(lsp::lsp_execute_command(
            app.clone(),
            app.state(),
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
            j(lsp::lsp_start(app.clone(), app.state(), arg(a, "root")?, arg(a, "cmd")?, arg(a, "conn")?).await?)?
        }
        "lsp_restart" => {
            j(lsp::lsp_restart(app.clone(), app.state(), arg(a, "root")?, arg(a, "cmd")?, arg(a, "conn")?).await?)?
        }
        _ => return Ok(None),
    };
    Ok(Some(v))
}

/// Tests only: the integration suites' `th web` serves persistent shells
/// (pty_spawn's `session`) as the webview gets them.
pub const SERVED_PANES_ENV: &str = "HUT_TEST_SERVED_PANES";

fn served_panes() -> bool {
    std::env::var(SERVED_PANES_ENV).as_deref() == Ok("1")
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
            let spawned = crate::pty_spawn_impl(
                app.clone(),
                app.state(),
                app.state(),
                term_id.clone(),
                arg(&a, "cwd")?,
                crate::PtyGrid::new(
                    arg(&a, "cols")?,
                    arg(&a, "rows")?,
                    arg(&a, "pxWidth")?,
                    arg(&a, "pxHeight")?,
                ),
                arg::<Option<SshConn>>(&a, "conn")?,
                // No persistent (held) shells for served browser
                // clients — deliberately, not as an oversight.
                //
                // Two reasons. Ownership: a browser's shells are reaped when
                // ITS client is gone, on a grace timer the webview knows
                // nothing about, while the boot orphan sweep reconciles
                // against the tabs the webview persisted — which never
                // contain a browser's pane keys. A held browser shell
                // would therefore be swept as an orphan by the next GUI
                // launch, killing a live remote user's session. Sizing: the
                // ladder assumes one client per window so pane size can be
                // pushed on every fit; two clients on one window letterbox
                // whichever has the larger grid.
                //
                // Browser clients keep the replay ring (web/replay.rs), which
                // is the continuity mechanism actually built for them.
                //
                // Except under SERVED_PANES_ENV, which only the integration
                // suites set: there the frame's `session`/`project` are the
                // webview's, so a suite can drive the persistent remote route
                // (Route::SshTerminal) through a headless app.
                if served_panes() { arg(&a, "session")? } else { None },
                if served_panes() { arg(&a, "project")? } else { None },
                // Browser shells are owned through claim_term above.
                None,
                // No persistent shells for a browser, so nothing to watch
                // either.
                crate::Watch::Own,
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
            arg(&a, "pxWidth")?,
            arg(&a, "pxHeight")?,
        )?),
        "claude_mods_shown" => {
            crate::claude_mods_shown(app.state(), arg(&a, "termId")?, arg(&a, "mods")?);
            Ok(Value::Null)
        }
        "claude_mods_viewing" => j(crate::claude_mods_viewing(app.state(), arg(&a, "termId")?, arg(&a, "job")?)?),
        "claude_mod_action" => j(crate::claude_mod_action(
            app.state(),
            arg(&a, "termId")?,
            arg(&a, "mod")?,
            arg(&a, "action")?,
            arg(&a, "target")?,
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
        // webview's panes as "orphans", sweep its snapshots as stale, and
        // mint scoped remote names it would then reap. Browser shells are
        // never held anyway (see pty_spawn). So each answers exactly
        // what the frontend reads as "not available here", instead of an
        // unknown command it happens to swallow.
        "holders_probe_remote" => Ok(json!({ "available": false })),
        // The window's Shell integration setting is the app's: a browser's
        // copy (its own localStorage) must not flip it for every shell.
        "shell_integration" => Ok(Value::Null),
        "pane_list" | "pane_list_remote" | "pane_sessions" | "pane_kill" | "pane_kill_remote" | "pane_capture"
        | "pane_capture_remote" | "install_id" => {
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
        // kit (Settings › Repo standards, kit.rs) on the machine running the
        // daemon, for the same reason: the daemon is the installed app, and
        // its projects are that machine's.
        "kit_info" => j(crate::kit::info_now()),
        "kit_set_enabled" => j(crate::kit::set_enabled_now(arg(&a, "on")?)?),
        "kit_status" => j(crate::kit::status_now(&arg::<String>(&a, "path")?)?),
        "kit_jj_adopt" => j(crate::kit::adopt_now(&arg::<String>(&a, "path")?)?),
        "jj_install" => j(crate::jj_install::install_now()?),
        // Settings › Claude mods (claude_mods.rs): the daemon's machine's
        // Claude Code, for the same reason; an SSH host's (`conn`) went to
        // its conch-server session before this.
        "claude_mods_list" => j(crate::claude_mods::list_now(arg::<Option<SshConn>>(&a, "conn")?.as_ref())?),
        "claude_mods_set" => j(crate::claude_mods::set_now(
            &arg::<String>(&a, "name")?,
            arg(&a, "enabled")?,
            arg::<Option<SshConn>>(&a, "conn")?.as_ref(),
        )?),
        "claude_agent_view_set" => j(crate::claude_mods::agent_view_set_now(
            arg(&a, "off")?,
            arg::<Option<SshConn>>(&a, "conn")?.as_ref(),
        )?),
        "session_info" => j(crate::session_info(app.state(), arg(&a, "termId")?)?),
        // Listings are keyed by client for the stale-token check, like
        // watches: this browser's listing generations never collide with the
        // GUI's (or another browser's).
        "fs_list" => {
            j(crate::fs_list_impl(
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
        "fs_read_text" => j(crate::fs_read_text(arg(&a, "path")?, arg(&a, "withHash")?, arg(&a, "conn")?)?),
        "fs_write_text" => j(crate::fs_write_text(
            arg(&a, "path")?,
            arg(&a, "contents")?,
            arg(&a, "baseHash")?,
            arg(&a, "conn")?,
        )?),
        "history_list" => j(crate::history_list(arg(&a, "path")?, arg(&a, "conn")?)?),
        "history_read" => j(crate::history_read(arg(&a, "hash")?, arg(&a, "conn")?)?),
        "history_record" => j(crate::history_record(
            arg(&a, "path")?,
            arg(&a, "contents")?,
            arg(&a, "from")?,
            arg(&a, "conn")?,
        )?),
        "fs_create" => j(crate::fs_create(
            arg(&a, "path")?,
            arg(&a, "isDir")?,
            arg(&a, "conn")?,
        )?),
        "fs_rename" => j(crate::fs_rename(
            arg(&a, "from")?,
            arg(&a, "to")?,
            arg(&a, "overwrite")?,
            arg(&a, "keepBoth")?,
            arg(&a, "conn")?,
        )?),
        "fs_trash" => j(crate::fs_trash(arg(&a, "path")?, arg(&a, "conn")?)?),
        "fs_copy_in" => j(crate::fs_copy_in(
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
            crate::remote::local_only(arg::<Option<SshConn>>(&a, "conn")?.as_ref())?;
            let bytes = hut_core::fs::read_bytes(std::path::Path::new(&path)).map_err(|e| e.to_string())?;
            Ok(json!({ "$bin": base64::engine::general_purpose::STANDARD.encode(bytes) }))
        }
        // A browser can't load the `hutasset:` scheme, so its grant is a key
        // for the web server's `/hutasset/<key>/` route (assets.rs,
        // web/mod.rs); preview.js builds the page's <base> from `web:<key>`.
        "asset_grant_dir" => {
            let dir: String = arg(&a, "dir")?;
            let conn: Option<SshConn> = arg(&a, "conn")?;
            j(crate::assets::grant_key(conn.as_ref(), &dir, || crate::cli::random_hex().ok()).map(|k| format!("web:{k}")))
        }
        "fs_read_head" => {
            j(crate::fs_read_head(arg(&a, "path")?, arg(&a, "max")?, arg(&a, "conn")?)?)
        }
        "fs_reveal" => j(crate::fs_reveal(arg(&a, "path")?, arg(&a, "conn")?)?),
        "fs_open_default" => j(crate::fs_open_default(arg(&a, "path")?, arg(&a, "conn")?)?),
        "fs_search" => j(crate::fs_search(
            arg(&a, "root")?,
            arg(&a, "query")?,
            arg(&a, "conn")?,
        )?),
        "content_search" => j(crate::content_search(
            arg(&a, "root")?,
            arg(&a, "query")?,
            arg(&a, "isRegex")?,
            arg(&a, "caseSensitive")?,
            arg(&a, "wholeWord")?,
            arg(&a, "conn")?,
        )?),
        "nav_probe" => j(crate::nav::nav_probe(arg(&a, "names")?)),
        "lsp_probe" => j(crate::lsp::lsp_probe(arg(&a, "bin")?, arg(&a, "conn")?)),
        "find_definition" => j(crate::nav::find_definition(
            arg(&a, "root")?,
            arg(&a, "symbol")?,
            arg(&a, "ext")?,
        )?),
        // Language-server auto-install (ui/src/lspAutoInstallUi.js). Progress
        // rides `lsp://install` through `web::emit_all`, so the titlebar strip
        // paints in a browser too.
        "lsp_workspace_langs" => j(crate::lsp_install::lsp_workspace_langs(
            arg(&a, "root")?,
            arg(&a, "conn")?,
        )?),
        "lsp_install_probe" => j(crate::lsp_install::lsp_install_probe(
            arg(&a, "names")?,
            arg(&a, "conn")?,
        )?),
        "lsp_install_start" => j(crate::lsp_install::lsp_install_start(
            app.clone(),
            app.state(),
            arg(&a, "id")?,
            arg(&a, "server")?,
            arg(&a, "command")?,
            arg(&a, "conn")?,
        )?),
        "lsp_install_cancel" => {
            j(crate::lsp_install::lsp_install_cancel(app.state(), arg(&a, "id")?))
        }
        // The context card (ui/src/agentContextCard.js): reads the anchor
        // host (an SSH workspace's through its conch-server session, routed
        // above), nothing about the window.
        "agent_context" => j(crate::agent_context::agent_context(
            arg(&a, "cwd")?,
            arg(&a, "conn")?,
        )?),
        "anchors_load" => j(crate::anchors::anchors_load(app.clone())?),
        "anchors_apply" => j(crate::anchors::anchors_apply(app.clone(), arg(&a, "ops")?)?),
        "resolve_local_dir" => j(crate::anchors::resolve_local_dir(arg(&a, "path")?)?),
        // The About dialog's version line in a served page, which has no
        // window.__TAURI__.app.getVersion (ui/src/about.js).
        "app_version" => j(env!("CARGO_PKG_VERSION")),
        "list_worktrees" => j(crate::worktrees::list_worktrees(
            arg(&a, "repoPath")?,
            arg(&a, "conn")?,
        )),
        "create_worktree" => j(crate::worktrees::create_worktree(
            arg(&a, "repoPath")?,
            arg(&a, "name")?,
            arg(&a, "conn")?,
        )?),
        "remove_worktree" => j(crate::worktrees::remove_worktree(
            arg(&a, "repoPath")?,
            arg(&a, "worktreePath")?,
            arg(&a, "force")?,
            arg(&a, "conn")?,
        )?),
        "git_status" => {
            j(crate::worktrees::git_status(arg(&a, "path")?, arg(&a, "conn")?)?)
        }
        "git_diff_stat" => {
            j(crate::worktrees::git_diff_stat(arg(&a, "path")?, arg(&a, "conn")?)?)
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
        "git_status_poke" => {
            crate::worktrees::git_status_poke(
                arg(&a, "root")?,
                arg(&a, "conn")?,
                arg(&a, "dirs")?,
            );
            Ok(Value::Null)
        }
        "git_branches" => {
            j(crate::worktrees::git_branches(arg(&a, "path")?, arg(&a, "conn")?)?)
        }
        "git_checkout" => j(crate::worktrees::git_checkout(
            arg(&a, "path")?,
            arg(&a, "branch")?,
            arg(&a, "conn")?,
        )?),
        "git_file_diff" => j(crate::worktrees::git_file_diff(
            arg(&a, "path")?,
            arg(&a, "file")?,
            arg(&a, "staged")?,
            arg(&a, "conn")?,
        )?),
        // The editor's change gutter (ui/src/gitFile.js): `-U0` against the
        // index, on the file's own host.
        // The agent review (ui/src/agentReviewUi.js): every change against
        // HEAD under the agent's cwd, or with `heads` those files' HEAD text,
        // on its own host.
        "git_review_base" => j(crate::worktrees::git_review_base(
            arg(&a, "path")?,
            arg(&a, "heads")?,
            arg(&a, "conn")?,
        )?),
        "git_gutter_diff" => j(crate::worktrees::git_gutter_diff(
            arg(&a, "path")?,
            arg(&a, "file")?,
            arg(&a, "conn")?,
        )?),
        "git_stage" => j(crate::worktrees::git_stage(
            arg(&a, "path")?,
            arg(&a, "file")?,
            arg(&a, "conn")?,
        )?),
        "git_unstage" => j(crate::worktrees::git_unstage(
            arg(&a, "path")?,
            arg(&a, "file")?,
            arg(&a, "conn")?,
        )?),
        "git_discard" => j(crate::worktrees::git_discard(
            arg(&a, "path")?,
            arg(&a, "file")?,
            arg(&a, "conn")?,
        )?),
        "git_commit" => j(crate::worktrees::git_commit(
            arg(&a, "path")?,
            arg(&a, "message")?,
            arg(&a, "amend")?,
            arg(&a, "paths")?,
            arg(&a, "conn")?,
        )?),
        "git_log" => j(crate::worktrees::git_log(
            arg(&a, "path")?,
            arg(&a, "limit")?,
            arg(&a, "skip")?,
            arg(&a, "file")?,
            arg(&a, "rev")?,
            arg(&a, "conn")?,
        )?),
        "git_show" => j(crate::worktrees::git_show(
            arg(&a, "path")?,
            arg(&a, "hash")?,
            arg(&a, "file")?,
            arg(&a, "conn")?,
        )?),
        "git_blame_line" => j(crate::worktrees::git_blame_line(
            arg(&a, "path")?,
            arg(&a, "file")?,
            arg(&a, "line")?,
            arg(&a, "conn")?,
        )?),
        "git_stage_hunk" => j(crate::worktrees::git_stage_hunk(
            arg(&a, "path")?,
            arg(&a, "patch")?,
            arg(&a, "conn")?,
        )?),
        "git_unstage_hunk" => j(crate::worktrees::git_unstage_hunk(
            arg(&a, "path")?,
            arg(&a, "patch")?,
            arg(&a, "conn")?,
        )?),
        "git_stash_list" => j(crate::worktrees::git_stash_list(
            arg(&a, "path")?,
            arg(&a, "conn")?,
        )?),
        "git_stash_push" => j(crate::worktrees::git_stash_push(
            arg(&a, "path")?,
            arg(&a, "message")?,
            arg(&a, "includeUntracked")?,
            arg(&a, "conn")?,
        )?),
        "git_stash_apply" => j(crate::worktrees::git_stash_apply(
            arg(&a, "path")?,
            arg(&a, "index")?,
            arg(&a, "pop")?,
            arg(&a, "conn")?,
        )?),
        "git_stash_drop" => j(crate::worktrees::git_stash_drop(
            arg(&a, "path")?,
            arg(&a, "index")?,
            arg(&a, "conn")?,
        )?),
        "git_branch_create" => j(crate::worktrees::git_branch_create(
            arg(&a, "path")?,
            arg(&a, "name")?,
            arg(&a, "checkout")?,
            arg(&a, "conn")?,
        )?),
        "git_branch_delete" => j(crate::worktrees::git_branch_delete(
            arg(&a, "path")?,
            arg(&a, "name")?,
            arg(&a, "force")?,
            arg(&a, "conn")?,
        )?),
        "git_branch_rename" => j(crate::worktrees::git_branch_rename(
            arg(&a, "path")?,
            arg(&a, "from")?,
            arg(&a, "to")?,
            arg(&a, "conn")?,
        )?),
        "git_fetch" => {
            j(crate::worktrees::git_fetch(arg(&a, "path")?, arg(&a, "conn")?)?)
        }
        "git_revert" => j(crate::worktrees::git_revert(
            arg(&a, "path")?,
            arg(&a, "hash")?,
            arg(&a, "conn")?,
        )?),
        "git_undo" => j(crate::worktrees::git_undo(arg(&a, "path")?, arg(&a, "conn")?)?),
        "jj_changes" => j(crate::worktrees::jj_changes(arg(&a, "path")?, arg(&a, "conn")?)?),
        "jj_change_diff" => j(crate::worktrees::jj_change_diff(
            arg(&a, "path")?,
            arg(&a, "change")?,
            arg(&a, "file")?,
            arg(&a, "conn")?,
        )?),
        "jj_change" => j(crate::worktrees::jj_change(arg(&a, "path")?, arg(&a, "action")?, arg(&a, "conn")?)?),
        "jj_review" => j(crate::worktrees::jj_review(arg(&a, "path")?, arg(&a, "change")?, arg(&a, "conn")?)?),
        "jj_review_edit" => j(crate::worktrees::jj_review_edit(
            arg(&a, "path")?,
            arg(&a, "change")?,
            arg(&a, "edit")?,
            arg(&a, "conn")?,
        )?),
        "jj_versions" => j(crate::worktrees::jj_versions(
            arg(&a, "path")?,
            arg(&a, "change")?,
            arg(&a, "limit")?,
            arg(&a, "conn")?,
        )?),
        "jj_compare" => j(crate::worktrees::jj_compare(
            arg(&a, "path")?,
            arg(&a, "change")?,
            arg(&a, "from")?,
            arg(&a, "to")?,
            arg(&a, "restore")?,
            arg(&a, "conn")?,
        )?),
        "jj_conflicts" => j(crate::worktrees::jj_conflicts(
            arg(&a, "path")?,
            arg(&a, "change")?,
            arg(&a, "conn")?,
        )?),
        "jj_twins" => j(crate::worktrees::jj_twins(
            arg(&a, "path")?,
            arg(&a, "change")?,
            arg(&a, "conn")?,
        )?),
        "jj_go_back_plan" => j(crate::worktrees::jj_go_back_plan(
            arg(&a, "path")?,
            arg(&a, "op")?,
            arg(&a, "conn")?,
        )?),
        "jj_land_info" => j(crate::worktrees::jj_land_info(arg(&a, "path")?, arg(&a, "conn")?)?),
        "jj_land_target_set" => j(crate::worktrees::jj_land_target_set(
            arg(&a, "path")?,
            arg(&a, "target")?,
            arg(&a, "conn")?,
        )?),
        "jj_land" => j(crate::worktrees::jj_land(
            arg(&a, "path")?,
            arg(&a, "auto")?,
            arg(&a, "onto")?,
            arg(&a, "claude")?,
            arg(&a, "conn")?,
        )?),
        "git_reset" => j(crate::worktrees::git_reset(
            arg(&a, "path")?,
            arg(&a, "hash")?,
            arg(&a, "mode")?,
            arg(&a, "conn")?,
        )?),
        "git_submodule_status" => j(crate::worktrees::git_submodule_status(
            arg(&a, "path")?,
            arg(&a, "conn")?,
        )?),
        "git_check_lfs" => j(crate::worktrees::git_check_lfs(
            arg(&a, "path")?,
            arg(&a, "file")?,
            arg(&a, "conn")?,
        )?),
        "git_push" => {
            j(crate::worktrees::git_push(arg(&a, "path")?, arg(&a, "bookmark")?, arg(&a, "conn")?)?)
        }
        "git_pull" => {
            j(crate::worktrees::git_pull(arg(&a, "path")?, arg(&a, "merge")?, arg(&a, "conn")?)?)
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
        "claude_path" => j(crate::claude::claude_path()),
        "claude_trust_status" => j(crate::claude::claude_trust_status(
            arg(&a, "path")?,
            arg(&a, "conn")?,
        )?),
        "claude_trust_grant" => j(crate::claude::claude_trust_grant(
            arg(&a, "path")?,
            arg(&a, "conn")?,
        )?),
        // Claude Code in the app's theme (claudeSkin.js); an SSH host's is
        // written by its conch-server.
        "claude_skin_apply" => j(crate::claude::claude_skin_apply(arg(&a, "source")?, arg(&a, "accent")?, arg(&a, "conn")?)?),
        "claude_skin_enable" => j(crate::claude::claude_skin_enable(arg(&a, "on")?, arg(&a, "conn")?)?),
        "claude_skin_preview" => j(crate::claude::claude_skin_preview(arg(&a, "source")?, arg(&a, "accent")?)?),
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
        // The terminal's ⌘I context: the anchor's host, local or over SSH.
        "host_facts" => j(crate::complete::host_facts(app.state(), arg(&a, "conn")?)),
        "agents_list" => j(crate::agents::agents_list(arg(&a, "conn")?)?),
        // The new-agent dialog's launch seam (E10), on this machine: a launch
        // on an SSH host was routed to its session above.
        "new_agent_launch" => j(crate::new_agent::new_agent_launch(
            arg(&a, "command")?,
            arg(&a, "prompt")?,
            arg(&a, "promptPath")?,
            arg(&a, "writeOnly")?,
            arg(&a, "conn")?,
        )?),
        "ssh_probe" => j(crate::ssh::ssh_probe(
            app.state(),
            arg(&a, "conn")?,
            arg(&a, "trustHostKey")?,
        )),
        "ssh_disconnect" => {
            crate::ssh::ssh_disconnect(app.state(), arg(&a, "conn")?);
            Ok(Value::Null)
        }
        "ssh_realpath" => {
            j(crate::ssh::ssh_realpath(arg(&a, "conn")?, arg(&a, "path")?)?)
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
        // Remote ports (ports.rs): the scan and the forward ride the
        // workspace's own SSH session, never its conch-server.
        "ports_scan" => j(crate::ports::ports_scan(app.state(), arg(&a, "conn")?)?),
        "ports_forward" => j(crate::ports::ports_forward(
            app.clone(),
            arg(&a, "conn")?,
            arg(&a, "remoteHost")?,
            arg(&a, "remotePort")?,
            arg(&a, "localPort")?,
        )?),
        "ports_unforward" => {
            crate::ports::ports_unforward(app.clone(), arg(&a, "id")?);
            Ok(Value::Null)
        }
        "ports_list" => j(crate::ports::ports_list(app.state())),
        "ports_address" => j(crate::ports::ports_address(arg(&a, "conn")?)),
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
        "claude_state" => j(crate::claude_state(arg(&a, "panePids")?, arg(&a, "conn")?)?),
        "serve_status" => Ok(super::serve_status(app.clone())),
        "workspace_load" => j(crate::workspace::workspace_load(app.clone(), app.state())?),
        "workspace_update" => j(crate::workspace::workspace_update(
            app.clone(),
            app.state(),
            arg(&a, "patch")?,
        )?),
        // The config file is the server user's (config.rs), as a served
        // page's settings are the server's to keep.
        "config_read" => j(crate::config::config_read()?),
        "config_write" => j(crate::config::config_write(arg(&a, "sets")?, arg(&a, "keybinds")?)?),
        "config_ensure" => j(crate::config::config_ensure()?),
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
    use hut_core::sync::LockExt;
    use super::*;
    use crate::web::{claim_term, is_web_owned, release_term, replay};

    /// The two conn shapes reach the per-command match with the exact
    /// `Option<SshConn>` they always produced. (A third, `{kind:"peer", id}`,
    /// went with device pairing.)
    #[test]
    fn the_two_conn_shapes_route_where_they_always_did() {
        // null / absent: local. Both spellings, because a missing key and an
        // explicit null are the same thing to `arg()`.
        for a in [json!({ "path": "/tmp" }), json!({ "path": "/tmp", "conn": null })] {
            assert_eq!(arg::<Option<SshConn>>(&a, "conn"), Ok(None), "a local conn deserializes to None");
        }

        // SSH: unchanged, fields and all.
        let ssh = json!({ "conn": { "host": "box", "user": "hutson", "port": 2222 } });
        let parsed = arg::<Option<SshConn>>(&ssh, "conn").expect("SshConn still deserializes");
        let parsed = parsed.expect("Some, as always");
        assert_eq!((parsed.host.as_str(), parsed.port), ("box", Some(2222)));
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
        state.sessions.lock_unpoisoned().insert(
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
            "remote_sudo_install",
            "takes the admin password for the direct install's sudo step; the password only ever goes to the native app, never through the web dispatch",
        ),
        (
            "take_pending_opens",
            "paths dropped on THIS machine's dock; openWith.js gates on __TAURI__ (see main.rs)",
        ),
        ("update_check", "swaps the .app; update.js and the settings section gate on __TAURI__"),
        (
            "device_key_public",
            "THIS install's device public key (src/device_key.rs), from its Keychain or config dir; a browser served by `th web` must not be handed the host's identity",
        ),
        (
            "this_mac",
            "links THIS app to a conch-server on its own machine with its device key (src/remote/this_mac.rs); a browser is on neither",
        ),
        (
            "omarchy_theme",
            "THIS Linux desktop's Omarchy palette, for its native window; a browser keeps its own theme (omarchyTheme.js ignores a failed invoke)",
        ),
        (
            "ios_window_controls",
            "where THIS iPad's native window controls sit, read from its WKWebView; a browser has none to dodge",
        ),
        (
            "ios_window_drag_area",
            "tells THIS iPad app's Mac window where its top row is empty (src/ios_mac_window.rs); a browser has no window to drag",
        ),
        (
            "ui_heartbeat",
            "the hang watchdog's pulse from THIS machine's windows (hang.rs); hangWatch.js only beats inApp",
        ),
        ("update_status", "seed for the GUI-only update pill (update.js gates on __TAURI__)"),
        ("update_install", "swaps the .app and relaunches; GUI-only by construction"),
        ("quit_join", "THIS app's native windows join its quit flush (quit.rs); quitFlush.js only runs inApp"),
        ("quit_ready", "a native window's answer to app://before-quit; a browser page never quits the app"),
        ("quit_hold", "a native window asking its user about unsaved edits before the app quits"),
        ("quit_cancel", "a native window's user cancelling the app's quit"),
        ("open_new_window", "opens a native window on THIS machine; a browser opens a tab (keys.js)"),
        (
            "pick_path",
            "opens a GTK chooser over THIS Linux machine's window (linux_picker.rs); a browser types a path instead (anchors.js addFolder)",
        ),
        (
            "desktop_chrome",
            "GTK titlebar settings for THIS machine's undecorated Linux window; desktopChrome.js runs only under html.round and tolerates a failed invoke",
        ),
        (
            "os_reduce_transparency",
            "THIS Mac's Reduce transparency switch, for a native window's glass; a browser follows prefers-reduced-transparency (settings.js applyGlass tolerates a failed invoke)",
        ),
        (
            "os_voiceover",
            "whether VoiceOver runs on THIS Mac or iPhone (reduce_transparency.rs, ios_a11y.rs), for a native window's terminals; a browser has no way to ask and its auto setting stays off (termA11y.js tolerates a failed invoke)",
        ),
        (
            "os_increase_contrast",
            "THIS iPhone's Increase Contrast switch (ios_a11y.rs), for the native app's high-contrast colour roles; a browser follows prefers-contrast",
        ),
        (
            "gui_windows",
            "the native windows' labels, for shellPersist.js's boot sweep, which a browser never runs",
        ),
        ("pty_live_ids", "input to the same webview-only sweep; a browser's shells are never held"),
        (
            "window_buttons",
            "THIS Mac's traffic lights on a native window (window_buttons.rs); topbar.js only asks when native, and a browser tab has none",
        ),
        (
            "app_icon_set",
            "THIS Mac's Dock icon or THIS iPhone's home-screen icon; appIconSync.js only runs in the app (__TAURI__)",
        ),
        ("quick_terminal_configure", "a global hotkey on THIS machine, for the native quick terminal window"),
        ("quick_terminal_hide", "hides the native quick terminal window (quick.rs)"),
        (
            "clipboard_write",
            "THIS machine's clipboard via pbcopy/wl-copy; a browser's copy lands on the browser's machine (clipboard.js)",
        ),
        (
            "secure_input",
            "secure keyboard entry for THIS machine's native window; a browser's keys never pass through it",
        ),
        (
            "take_pending_spaces_links",
            "conch:// links THIS machine's browser handed the app; spacesLinkUi.js gates on __TAURI__",
        ),
        (
            "spaces_key",
            "makes and reads THIS machine's ~/.ssh/id_ed25519 for Open in Conch, which only the native window runs",
        ),
        (
            "spaces_redeem",
            "redeems a launch ticket for THIS machine's key (spacesLinkUi.js, native only)",
        ),
        (
            "spaces_start_folder",
            "where THIS machine's native folder picker starts for Open in Conch (spacesLinkUi.js, native only)",
        ),
        (
            "spaces_clone",
            "clones into a folder on THIS machine for Open in Conch, which only the native window runs (spacesLinkUi.js)",
        ),
        (
            "spaces_server_redeem",
            "redeems a launch ticket with a server's key over the app's own SSH link (spacesLinkUi.js, native only)",
        ),
        (
            "spaces_server_clone",
            "clones onto a server over the app's own SSH link for Open in Conch, which only the native window runs (spacesLinkUi.js)",
        ),
    ];

    /// Web-only commands: arms with no registry entry, by design.
    const WEB_ONLY: &[&str] = &["pty_replay", "app_version"];

    /// Every `name` in lib.rs's `generate_handler![…]`, path prefix stripped
    /// (a `#[cfg(desktop)]` entry is still registered, so it counts).
    fn registered_commands() -> Vec<String> {
        let src = include_str!("../lib.rs");
        let start = src.find("generate_handler![").expect("lib.rs registers commands");
        let body: String = src[start + "generate_handler![".len()..]
            .lines()
            .filter(|l| !l.trim_start().starts_with("#["))
            .collect::<Vec<_>>()
            .join("\n");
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
