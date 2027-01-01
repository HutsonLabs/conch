// The commands conch-server serves: every `web/dispatch.rs` command that
// `hut_proto::caps` routes to a capability, run through hut-core on this
// host (docs/plans/remote-server.md, Phases 4 and 6, and "Capabilities").
//
// A request is the dispatch command's name and its JSON args object, with
// the dispatch arg names (camelCase) and without `conn`, which only routes.
// The reply is the JSON the app's local arm returns, so the client can hand
// it to the frontend unchanged, or a `RemoteError` at stage `Command` whose
// detail is the local arm's error text (the frontend keys on prefixes such
// as `exists:` and `conflict:`).
//
// What the watch, lsp and agents capabilities (and git's status service and
// worktree watcher) say unasked goes to the `EventSink` the daemon hands
// [`Services::new`], under the app's own event names (`fs://changed`,
// `git://status`, `worktree://changed`, `lsp://status`, `lsp://diagnostics`,
// `lsp://install`, …), and reaches the client as `Event` envelopes. The
// state behind them (watchers, language servers) lives in `Services`, which the daemon keeps
// for its whole life: a dropped connection leaves a language server warm
// and a watch armed, and what they push meanwhile is replayed after the
// resync.
//
// Some commands have no row in the cap table because their dispatch arm
// reads no `conn` (`COMPANIONS`). Each acts on something a routed command
// created, and is served alongside it.
//
// The app's own terminal commands are not served here: `pty_spawn` and its
// companions ride an SSH workspace's own SSH channel (a holder over SSH), as Zed's terminals are separate SSH sessions, so they are unknown
// commands to the server. What the server serves instead is the `term`
// capability (`term`): holder panes multiplexed over the session, which a
// client uses only once it negotiates `term` (`hut_proto::caps::route`).
// Beside it is the `layout` capability (`layout`): each project's layout
// document, kept beside the holders dir and pushed as `layout.changed`.
//
// Each client has one connection at a time, and the laptop multiplexes
// several subscribers over it (the GUI webview and browser tabs share one
// connection per host). So the per-client registrations of the app's web
// dispatch (a tree watch, the open files, a repo's status watch) are keyed
// by the request's optional `clientId`, one default subscriber when it is
// absent: one tab's unwatch or open-file set never touches another's.
//
// Where the server differs from the app's local arm, it is because this is
// a remote host:
// - there is no Trash: `fs_trash` and an overwrite's discard are hut-core's
//   guarded permanent delete, as the SSH arm always did;
// - `~` and relative paths resolve against the daemon's `$HOME` (the SFTP
//   session's cwd was the login home), whatever cwd the daemon inherited;
// - content and file-name search don't follow symlinks (a linked
//   directory's hits must not come back twice);
// - `fs_read_bytes` answers `{"$bin": <base64>}`, the web dispatch's
//   framing, since a reply is JSON;
// - `fs_copy_in` (a Finder drop onto a remote tree) carries the dropped
//   file or folder's contents as `entries`, since its source is on the
//   client, and lays them out with `fs::drop_in`. Files too large to travel
//   in that one request are staged first by `fs_copy_in { part }` requests,
//   each a bounded piece written at its offset under `<data>/drops/<upload>`,
//   and listed in the placing request by index; the staging area goes once
//   the drop is placed or refused, and abandoned ones after a day;
// - a language-server install runs in the host's login shell (`$SHELL -lc`,
//   as the SSH arm does), not the Mac's `/bin/zsh -lc`.
//
// The `agents` capability is the daemon host's agents and Claude Code CLI:
// the new-agent launch, the listing (⌘⇧Y review's leg on this host), the
// context card and the CLI's folder trust, all with the daemon's `$HOME` and
// `$PATH`. Nothing stops, deletes or answers an agent from the app.
//
// A reply must fit in one frame. The reads are capped by hut-core, but a
// JSON-escaped text, a diff of a large generated file or a deep listing can
// still outgrow `MAX_FRAME_LEN`; such a reply becomes an error before it is
// buffered for replay, since a frame that can't be encoded would drop the
// connection on every send and every reconnect's resend.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine as _;
use hut_core::agents::{self, Host, LaunchRequest};
use hut_core::{agent_context, claude_cli, claude_skin, claude_state};
use hut_core::git_watch::{Statuses, Worktrees};
use hut_core::lsp::{Doc, Lsp};
use hut_core::lsp_install::{self, Installs};
use hut_core::watch::Watches;
use hut_core::{fs, git, history, repo, search, CoreError, EventSink};
use hut_proto::caps::{command_cap, Cap, Route};
use hut_proto::codec::MAX_FRAME_LEN;
use hut_proto::{Kind, Remedy, RemoteError, Stage};
use serde::de::DeserializeOwned;

use crate::holders;
use crate::layout::Layouts;
use crate::mods::Watcher;
use crate::paths::{data_dir, private_dir, PathEnv};
use crate::term::Terms;
use serde_json::{json, Value};

/// The capabilities this build serves, advertised in the daemon's `Hello`.
pub const SERVED: [Cap; 9] =
    [Cap::Fs, Cap::Search, Cap::Git, Cap::Watch, Cap::Lsp, Cap::Agents, Cap::Term, Cap::Layout, Cap::Mods];

/// Served commands the cap table doesn't list, because their dispatch arm
/// reads no `conn` (see the module comment).
pub use hut_proto::caps::COMPANIONS;

/// The deepest `fs_list` `depth` served: a tree view expands a few levels
/// ahead, and a huge depth on `/` must not walk the whole disk into one reply.
pub const MAX_LIST_DEPTH: usize = 8;

/// How long a drop's staging area may sit untouched before a new upload
/// sweeps it as abandoned (the app quit or lost the host mid-drop).
const ABANDONED_UPLOAD: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// The largest JSON result a reply carries: the frame limit less room for
/// the envelope around it (ids, ack, field tags and lengths).
const MAX_RESULT_LEN: usize = MAX_FRAME_LEN - 1024;

/// [`SERVED`] by name, for the `Hello`, plus `jj` when this host has a jj
/// new enough to use. `jj` routes no command: it says the host's snapshots
/// and branch names follow jj workspaces. The probe's cached answer
/// (`vcs::jj_probed`, started with the services): the `Hello` is answered on
/// the daemon's main loop, which must not wait on a login shell, so a client
/// that connects within the probe's first moments isn't told. `update` is This
/// Mac's own server's (update.rs).
pub fn served_caps() -> Vec<String> {
    let mut caps: Vec<String> = SERVED.iter().map(|c| c.name().to_string()).collect();
    if hut_core::vcs::jj_probed() {
        caps.push(Cap::Jj.name().to_string());
    }
    if crate::update::offered() {
        caps.push(Cap::Update.name().to_string());
    }
    caps
}

/// Why `cmd` can't be run here, or `Ok` when it is served: an unknown
/// command, or one this build doesn't serve yet (named, so the client can
/// tell the user what is missing).
pub fn check(cmd: &str) -> Result<(), RemoteError> {
    if COMPANIONS.contains(&cmd) {
        return Ok(());
    }
    let cap = match command_cap(cmd).map(|c| c.route) {
        Some(Route::Cap(cap)) if SERVED.contains(&cap) => return Ok(()),
        Some(Route::Cap(Cap::Update)) if crate::update::offered() => return Ok(()),
        Some(Route::Cap(cap)) => cap,
        // A terminal rides the workspace's own SSH channel, never the server.
        Some(Route::SshTerminal | Route::LocalOnly) | None => {
            return Err(RemoteError::new(Stage::Command, Kind::Bug, Remedy::CopyDiagnostics)
                .with_detail(format!("unknown command: {cmd}")))
        }
    };
    Err(RemoteError::new(Stage::Command, Kind::Unsupported, Remedy::CopyDiagnostics).with_detail(format!(
        "conch-server {} does not serve `{cmd}` of the `{}` capability yet",
        env!("CARGO_PKG_VERSION"),
        cap.name()
    )))
}

/// The subscriber a registration belongs to when the request names none.
const DEFAULT_CLIENT: &str = "remote";

/// What outlives a connection: every watcher, language server and install
/// the client started, all pushing to the daemon's sink.
pub struct Services {
    watches: Watches,
    statuses: Statuses,
    worktrees: Worktrees,
    lsp: Lsp,
    installs: Installs,
    /// The holder panes' connections (`term.*`).
    terms: Arc<Terms>,
    /// The projects' layouts (`layout.*`).
    layouts: Layouts,
    /// What the panes' Claude Code mods report (`mods.*`).
    mods: Arc<Watcher>,
}

impl Services {
    /// Nothing started yet; everything started later pushes to `sink`.
    pub fn new(sink: Arc<dyn EventSink>) -> Services {
        // The host's tool environment (its login shell's PATH) is read now,
        // in the background, so the first probe doesn't wait on it.
        hut_core::toolpath::warm();
        // jj's probe, likewise, so the first `Hello` can say whether this
        // host has a usable jj (served_caps).
        hut_core::vcs::warm();
        Services {
            // The tree watches record the local history of the files they
            // see change, in this host's ~/.conch/history.
            watches: Watches::new(sink.clone()).with_history(history::History::from_env()),
            statuses: Statuses::new(sink.clone()),
            worktrees: Worktrees::new(sink.clone()),
            lsp: Lsp::new(sink.clone()),
            installs: Installs::new(sink.clone()),
            terms: Arc::new(Terms::new(holders::holders_dir(), sink.clone())),
            layouts: Layouts::new(holders::holders_dir(), sink.clone()),
            mods: {
                let sink = sink.clone();
                Watcher::new(holders::holders_dir(), move |c| {
                    if let Ok(v) = serde_json::to_value(c) {
                        sink.emit(hut_proto::mods::CHANGED, v);
                    }
                })
            },
        }
    }
}

/// Run a command that passed [`check`]; the JSON-encoded result.
pub fn run(services: &Services, cmd: &str, args: &[u8]) -> Result<Vec<u8>, RemoteError> {
    let args: Value = serde_json::from_slice(args).map_err(|e| bug(format!("{cmd}: unparseable args: {e}")))?;
    if !args.is_object() {
        return Err(bug(format!("{cmd}: args must be an object, got {args}")));
    }
    let result = dispatch(services, cmd, &Args(&args))?;
    let out = serde_json::to_vec(&result).map_err(|e| bug(format!("{cmd}: result doesn't serialize: {e}")))?;
    if out.len() > MAX_RESULT_LEN {
        return Err(RemoteError::new(Stage::Command, Kind::Fixable, Remedy::Retry).with_detail(format!(
            "{cmd}: the result is too large to send ({} MiB, the limit is {} MiB)",
            out.len() / (1024 * 1024),
            MAX_RESULT_LEN / (1024 * 1024)
        )));
    }
    Ok(out)
}

/// A malformed request: the client's bug, not the host's.
fn bug(detail: String) -> RemoteError {
    RemoteError::new(Stage::Command, Kind::Bug, Remedy::CopyDiagnostics).with_detail(detail)
}

/// A command's failure on this host, with hut-core's text. A stale base hash
/// or a taken name is something the user resolves; so is nearly everything
/// else a command can hit (a missing file, git's refusal), and what isn't
/// may still pass on a retry.
fn failed(e: CoreError) -> RemoteError {
    RemoteError::new(Stage::Command, Kind::Fixable, Remedy::Retry).with_detail(e.to_string())
}

/// A request's args object.
struct Args<'a>(&'a Value);

impl Args<'_> {
    /// Arg `key` as a `T`; a missing key reads as null, so it's `None` for an
    /// optional arg and a `Bug` for a required one (the dispatch's rule).
    fn get<T: DeserializeOwned>(&self, key: &str) -> Result<T, RemoteError> {
        serde_json::from_value(self.0.get(key).cloned().unwrap_or(Value::Null))
            .map_err(|e| bug(format!("bad arg {key}: {e}")))
    }

    /// Path arg `key` on this host: absolute as sent, `~` and relative ones
    /// resolved against [`home`].
    fn path(&self, key: &str) -> Result<PathBuf, RemoteError> {
        let path = self.get::<String>(key)?;
        if Path::new(&path).is_absolute() {
            return Ok(PathBuf::from(path));
        }
        Ok(fs::resolve(&path, &home()?))
    }

    /// The subscriber a watch registration belongs to: the `clientId` arg,
    /// or [`DEFAULT_CLIENT`].
    fn client(&self) -> Result<String, RemoteError> {
        Ok(self.get::<Option<String>>("clientId")?.unwrap_or_else(|| DEFAULT_CLIENT.to_string()))
    }

    /// [`Args::path`] as the string that keys a registration and fills
    /// the payloads pushed about it (a watch's root, a language server's
    /// workspace).
    fn path_str(&self, key: &str) -> Result<String, RemoteError> {
        Ok(self.path(key)?.to_string_lossy().into_owned())
    }
}

/// The JSON of a command's result, or its error.
fn reply<T: serde::Serialize>(r: Result<T, CoreError>) -> Result<Value, RemoteError> {
    let v = r.map_err(failed)?;
    serde_json::to_value(v).map_err(|e| bug(format!("result doesn't serialize: {e}")))
}

/// The daemon's `$HOME`: where `~` and relative paths lead, and the
/// directory the delete guard protects.
fn home() -> Result<PathBuf, RemoteError> {
    std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| failed(CoreError::Io("$HOME is not set on the server host".into())))
}

/// hut-core's conflict option from the dispatch flags: keep-both wins over
/// overwrite, as in the app.
fn on_conflict(a: &Args) -> Result<fs::OnConflict, RemoteError> {
    let overwrite: Option<bool> = a.get("overwrite")?;
    let keep_both: Option<bool> = a.get("keepBoth")?;
    Ok(match (overwrite.unwrap_or(false), keep_both.unwrap_or(false)) {
        (_, true) => fs::OnConflict::KeepBoth,
        (true, false) => fs::OnConflict::Overwrite,
        (false, false) => fs::OnConflict::Refuse,
    })
}

/// `{ path }`, the destination a rename or copy-in actually used.
fn dest(p: Result<PathBuf, CoreError>) -> Result<Value, RemoteError> {
    Ok(json!({ "path": p.map_err(failed)?.to_string_lossy() }))
}

/// Null, the reply of a command with nothing to return.
fn done(r: Result<(), CoreError>) -> Result<Value, RemoteError> {
    r.map(|()| Value::Null).map_err(failed)
}

/// `fs_copy_in`'s `entries`: `{ path, dir: true }` for a folder,
/// `{ path, "$bin": <base64> }` for a file, `{ path, staged: <index> }` for
/// a file staged in `staging` (the request's upload). The dropped item is on
/// the client, so a request without entries (the old shape, naming a `src`
/// path) is malformed: that path would be read on this host instead. For
/// the same reason a staged file is named by its index in the upload, never
/// by a path.
fn drop_entries(a: &Args, staging: Option<&Path>) -> Result<Vec<fs::DropEntry>, RemoteError> {
    let raw: Option<Vec<Value>> = a.get("entries")?;
    let raw = raw.ok_or_else(|| bug("fs_copy_in: no entries (the dropped item's contents come with the request)".into()))?;
    raw.iter()
        .map(|e| {
            let path = e.get("path").and_then(Value::as_str).ok_or_else(|| bug(format!("fs_copy_in: entry without a path: {e}")))?;
            let dir = e.get("dir").and_then(Value::as_bool);
            let kind = match (dir, e.get("$bin").and_then(Value::as_str), e.get("staged")) {
                (Some(true), None, None) => fs::DropKind::Dir,
                (None | Some(false), Some(b64), None) => fs::DropKind::File(
                    base64::engine::general_purpose::STANDARD
                        .decode(b64)
                        .map_err(|err| bug(format!("fs_copy_in: {path:?} has bad base64: {err}")))?,
                ),
                (None | Some(false), None, Some(index)) => {
                    let index = index
                        .as_u64()
                        .ok_or_else(|| bug(format!("fs_copy_in: {path:?} is staged as {index}, not as an index")))?;
                    let staging = staging.ok_or_else(|| bug(format!("fs_copy_in: {path:?} is staged, but no upload is named")))?;
                    fs::DropKind::Staged(staging.join(index.to_string()))
                }
                _ => return Err(bug(format!("fs_copy_in: {path:?} is neither a folder nor a file with contents"))),
            };
            Ok(fs::DropEntry { path: path.to_string(), kind })
        })
        .collect()
}

/// Where drops' staged files wait: `<data>/drops`, in the per-user data
/// dir rather than beside the destination, where a long upload would show
/// in the tree. A drop can be private (a dropped `.env` or key) and may
/// wait a day if abandoned, so the staging dirs are 0700 and owner-checked
/// like the server's state dirs, and staged files are 0600.
fn drops_dir() -> PathBuf {
    data_dir(&PathEnv::from_process()).join("drops")
}

/// The staging area of upload `id`. An id is a plain token from the client
/// (letters, digits, `-`, `_`), so it can only name a directory directly in
/// [`drops_dir`].
fn upload_dir(id: &str) -> Result<PathBuf, RemoteError> {
    let plain = !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !plain {
        return Err(bug(format!("fs_copy_in: {id:?} is not an upload id")));
    }
    Ok(drops_dir().join(id))
}

/// `fs_copy_in { part: { upload, file, offset, "$bin" } }`: write one piece
/// of a staged file at its offset, so a piece resent after a reconnect
/// writes the same bytes to the same place. The first piece of an upload
/// sweeps the staging areas abandoned for [`ABANDONED_UPLOAD`].
fn stage_part(part: &Value) -> Result<Value, RemoteError> {
    use std::os::unix::fs::{FileExt as _, OpenOptionsExt as _};
    let a = Args(part);
    let dir = upload_dir(&a.get::<String>("upload")?)?;
    let file: u64 = a.get("file")?;
    let offset: u64 = a.get("offset")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(a.get::<String>("$bin")?)
        .map_err(|err| bug(format!("fs_copy_in: a part has bad base64: {err}")))?;
    let io = |e: std::io::Error| failed(CoreError::Io(e.to_string()));
    if file == 0 && offset == 0 {
        sweep_abandoned_uploads();
    }
    let drops = drops_dir();
    if let Some(data) = drops.parent() {
        std::fs::create_dir_all(data).map_err(io)?;
    }
    private_dir(&drops).and_then(|()| private_dir(&dir)).map_err(io)?;
    let staged = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(dir.join(file.to_string()))
        .map_err(io)?;
    staged.write_all_at(&bytes, offset).map_err(io)?;
    Ok(Value::Null)
}

/// Remove every staging area untouched for [`ABANDONED_UPLOAD`]. Best
/// effort: what can't be read or removed now is swept by a later upload.
fn sweep_abandoned_uploads() {
    let Ok(dir) = std::fs::read_dir(drops_dir()) else { return };
    for entry in dir.flatten() {
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > ABANDONED_UPLOAD);
        if old {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// `fs_copy_in`'s placing request: lay out the drop, then remove its
/// upload's staging area, placed or refused (a refused drop is sent again
/// from the start).
fn copy_in(a: &Args, discard: fs::Discard<'_>) -> Result<Value, RemoteError> {
    let upload: Option<String> = a.get("upload")?;
    let staging = upload.as_deref().map(upload_dir).transpose()?;
    let placed = drop_entries(a, staging.as_deref())
        .and_then(|entries| dest(fs::drop_in(&a.path("destDir")?, &a.get::<String>("name")?, &entries, on_conflict(a)?, discard)));
    if let Some(dir) = staging {
        let _ = std::fs::remove_dir_all(dir);
    }
    placed
}

fn dispatch(s: &Services, cmd: &str, a: &Args) -> Result<Value, RemoteError> {
    // What an overwrite does with the target it replaces: a guarded
    // permanent delete, since a remote host has no Trash.
    let discard = |p: &Path| -> Result<(), CoreError> {
        let home = home().map_err(|e| CoreError::Io(e.detail))?;
        fs::remove(&p.to_string_lossy(), &home)
    };
    match cmd {
        // ---- fs
        "fs_list" => {
            let include_ignored: Option<bool> = a.get("includeIgnored")?;
            let sort: Option<String> = a.get("sort")?;
            let depth: Option<usize> = a.get("depth")?;
            let token: Option<u64> = a.get("token")?;
            let tree = fs::list_tree(
                &a.path("path")?,
                include_ignored.unwrap_or(true),
                fs::Sort::parse(sort.as_deref()),
                depth.unwrap_or(1).min(MAX_LIST_DEPTH),
            );
            // The token is the client's stale-listing bookkeeping; it only
            // rides along.
            let mut v = reply(tree)?;
            v["token"] = json!(token);
            Ok(v)
        }
        "fs_read_text" => reply(fs::read_text(&a.path("path")?)),
        "fs_read_bytes" => {
            let bytes = fs::read_bytes(&a.path("path")?).map_err(failed)?;
            Ok(json!({ "$bin": base64::engine::general_purpose::STANDARD.encode(bytes) }))
        }
        "fs_read_head" => reply(fs::read_head(&a.path("path")?, a.get("max")?)),
        "fs_write_text" => {
            let contents: String = a.get("contents")?;
            let base: Option<String> = a.get("baseHash")?;
            let path = a.path("path")?;
            reply(history::around_save(&path, &contents, || fs::write_text(&path, &contents, base.as_deref())))
        }
        "fs_create" => done(fs::create(&a.path("path")?, a.get("isDir")?)),
        "fs_rename" => dest(fs::rename(&a.path("from")?, &a.path("to")?, on_conflict(a)?, &discard)),
        "fs_trash" => done(fs::remove(&a.get::<String>("path")?, &home()?)),
        "fs_copy_in" => match a.0.get("part") {
            Some(part) => stage_part(part),
            None => copy_in(a, &discard),
        },
        // ---- fs: local history, kept on this host
        "history_list" => Ok(history::list_cmd(&a.path_str("path")?)),
        "history_read" => reply(history::read_cmd(&a.get::<String>("hash")?)),
        "history_record" => {
            let contents: String = a.get("contents")?;
            reply(history::restore_cmd(&a.path_str("path")?, &contents, a.get("from")?))
        }
        "ssh_realpath" => {
            let real = fs::realpath(&a.get::<String>("path")?, &home()?).map_err(failed)?;
            Ok(json!(real.to_string_lossy()))
        }
        // ---- search
        "content_search" => {
            let q = search::Query {
                text: a.get("query")?,
                is_regex: a.get("isRegex")?,
                case_sensitive: a.get("caseSensitive")?,
                whole_word: a.get("wholeWord")?,
            };
            reply(search::content_search(&a.path("root")?, &q, search::Options::default()))
        }
        "fs_search" => {
            let query: String = a.get("query")?;
            Ok(json!(search::file_search(&a.path("root")?, &query, search::Options::default())))
        }
        // ---- git: reads
        "git_status" => reply(Ok(git::status(&a.path("path")?))),
        "git_diff_stat" => reply(Ok(repo::diff_stat(&a.path("path")?))),
        "git_file_diff" => reply(repo::file_diff(&a.path("path")?, &a.get::<String>("file")?, a.get("staged")?)),
        "git_review_base" => {
            let heads: Option<Vec<String>> = a.get("heads")?;
            reply(repo::review_base(&a.path("path")?, heads.as_deref()))
        }
        "git_gutter_diff" => reply(repo::gutter_diff(&a.path("path")?, &a.get::<String>("file")?)),
        "git_blame_line" => reply(repo::blame_line(&a.path("path")?, &a.get::<String>("file")?, a.get("line")?)),
        "git_log" => {
            let file: Option<String> = a.get("file")?;
            let rev: Option<String> = a.get("rev")?;
            reply(repo::log(&a.path("path")?, a.get("limit")?, a.get("skip")?, file.as_deref(), rev.as_deref()))
        }
        "git_show" => {
            let file: Option<String> = a.get("file")?;
            reply(repo::show(&a.path("path")?, &a.get::<String>("hash")?, file.as_deref()))
        }
        "git_branches" => reply(repo::branches(&a.path("path")?)),
        "git_stash_list" => reply(repo::stash_list(&a.path("path")?)),
        "git_submodule_status" => reply(repo::submodule_status(&a.path("path")?)),
        "git_check_lfs" => reply(Ok(repo::is_lfs_pointer(&a.path("path")?, &a.get::<String>("file")?))),
        "list_worktrees" => reply(Ok(repo::list_worktrees(&a.path("repoPath")?))),
        // ---- git: mutations
        "git_stage" => done(repo::stage(&a.path("path")?, &a.get::<String>("file")?)),
        "git_unstage" => done(repo::unstage(&a.path("path")?, &a.get::<String>("file")?)),
        "git_stage_hunk" => done(repo::stage_hunk(&a.path("path")?, &a.get::<String>("patch")?)),
        "git_unstage_hunk" => done(repo::unstage_hunk(&a.path("path")?, &a.get::<String>("patch")?)),
        "git_discard" => done(repo::discard(&a.path("path")?, &a.get::<String>("file")?)),
        "git_commit" => {
            let amend: Option<bool> = a.get("amend")?;
            // `paths`: a jj workspace commits just these (git commits its index).
            let paths: Option<Vec<String>> = a.get("paths")?;
            reply(repo::commit(&a.path("path")?, &a.get::<String>("message")?, amend.unwrap_or(false), &paths.unwrap_or_default()))
        }
        "git_revert" => done(repo::revert(&a.path("path")?, &a.get::<String>("hash")?)),
        "git_undo" => reply(repo::undo(&a.path("path")?)),
        "jj_changes" => reply(hut_core::changes::list(&a.path("path")?)),
        "jj_change_diff" => {
            let file: Option<String> = a.get("file")?;
            reply(hut_core::changes::diff(&a.path("path")?, &a.get::<String>("change")?, file.as_deref()))
        }
        "jj_change" => {
            let action: hut_core::changes::Action = a.get("action")?;
            reply(hut_core::changes::act(&a.path("path")?, &action))
        }
        "jj_review" => reply(hut_core::review::view(&a.path("path")?, &a.get::<String>("change")?)),
        "jj_review_edit" => {
            let edit: hut_core::review::Edit = a.get("edit")?;
            reply(hut_core::review::edit(&a.path("path")?, &a.get::<String>("change")?, &edit, hut_core::review::Owner::You))
        }
        "jj_versions" => reply(hut_core::versions::list(
            &a.path("path")?,
            &a.get::<String>("change")?,
            a.get("limit")?,
        )),
        "jj_compare" => reply(hut_core::versions::compare(
            &a.path("path")?,
            &a.get::<String>("change")?,
            &a.get::<String>("from")?,
            a.get::<Option<String>>("to")?.as_deref(),
            a.get("restore")?,
        )),
        "jj_conflicts" => reply(hut_core::conflicts::list(
            &a.path("path")?,
            &a.get::<String>("change")?,
        )),
        "jj_twins" => reply(hut_core::versions::twins(
            &a.path("path")?,
            &a.get::<String>("change")?,
        )),
        "jj_go_back_plan" => reply(hut_core::go_back::plan(
            &a.path("path")?,
            &a.get::<String>("op")?,
        )),
        "jj_land_info" => reply(hut_core::land::info(&a.path("path")?)),
        "jj_land_target_set" => reply(hut_core::land::set_target(&a.path("path")?, &a.get::<String>("target")?)),
        "jj_land" => {
            let auto: Option<bool> = a.get("auto")?;
            let onto: Option<String> = a.get("onto")?;
            let claude: Option<bool> = a.get("claude")?;
            let path = a.path("path")?;
            reply(if auto.unwrap_or(false) {
                hut_core::land::auto_land(&path, claude.unwrap_or(true))
            } else {
                hut_core::land::land(&path, onto.as_deref())
            })
        }
        "git_reset" => done(repo::reset(&a.path("path")?, &a.get::<String>("hash")?, &a.get::<String>("mode")?)),
        "git_checkout" => done(repo::checkout(&a.path("path")?, &a.get::<String>("branch")?)),
        "git_branch_create" => {
            done(repo::branch_create(&a.path("path")?, &a.get::<String>("name")?, a.get("checkout")?))
        }
        "git_branch_delete" => done(repo::branch_delete(&a.path("path")?, &a.get::<String>("name")?, a.get("force")?)),
        "git_branch_rename" => {
            done(repo::branch_rename(&a.path("path")?, &a.get::<String>("from")?, &a.get::<String>("to")?))
        }
        "git_stash_push" => {
            let message: Option<String> = a.get("message")?;
            done(repo::stash_push(&a.path("path")?, message.as_deref(), a.get("includeUntracked")?))
        }
        "git_stash_apply" => done(repo::stash_apply(&a.path("path")?, a.get("index")?, a.get("pop")?)),
        "git_stash_drop" => done(repo::stash_drop(&a.path("path")?, a.get("index")?)),
        "git_fetch" => done(repo::fetch(&a.path("path")?)),
        "git_pull" => {
            let merge: Option<bool> = a.get("merge")?;
            reply(if merge.unwrap_or(false) { repo::merge_upstream(&a.path("path")?) } else { repo::pull(&a.path("path")?) })
        }
        "git_push" => {
            // `bookmark`: in jj, a name to create on @- before pushing.
            let bookmark: Option<String> = a.get("bookmark")?;
            reply(repo::push(&a.path("path")?, bookmark.as_deref()))
        }
        "create_worktree" => reply(repo::create_worktree(&a.path("repoPath")?, &a.get::<String>("name")?)),
        "remove_worktree" => {
            let force: Option<bool> = a.get("force")?;
            reply(repo::remove_worktree(&a.path("repoPath")?, &a.get::<String>("worktreePath")?, force.unwrap_or(false)))
        }
        // ---- git: the pushers
        "git_status_watch" => {
            s.statuses.watch(&a.client()?, &a.path_str("root")?);
            Ok(Value::Null)
        }
        "git_status_unwatch" => {
            s.statuses.unwatch(&a.client()?, &a.path_str("root")?);
            Ok(Value::Null)
        }
        "git_status_poke" => {
            s.statuses.poke(&a.path_str("root")?);
            Ok(Value::Null)
        }
        "watch_worktrees" => {
            let anchor: String = a.get("anchorId")?;
            done(s.worktrees.watch(&anchor, &a.path_str("repoPath")?))
        }
        "unwatch_worktrees" => {
            s.worktrees.unwatch(&a.get::<String>("anchorId")?);
            Ok(Value::Null)
        }
        // ---- watch
        "fs_watch" => done(s.watches.watch_tree(&a.client()?, &a.path_str("path")?)),
        "fs_unwatch" => {
            s.watches.unwatch_tree(&a.client()?);
            Ok(Value::Null)
        }
        "fs_watch_files" => {
            let paths: Vec<String> = a.get("paths")?;
            done(s.watches.watch_files(&a.client()?, paths))
        }
        _ if cmd.starts_with("term.") => s.terms.run(cmd, a.0),
        _ if cmd.starts_with("layout.") => s.layouts.run(cmd, a.0),
        _ if cmd.starts_with("mods.") => s.mods.run(cmd, a.0),
        hut_proto::update::UPDATE => crate::update::run(a.0),
        _ if cmd.starts_with("lsp_") => lsp(s, cmd, a),
        _ => agent(cmd, a),
    }
}

/// The `lsp` commands.
fn lsp(s: &Services, cmd: &str, a: &Args) -> Result<Value, RemoteError> {
    let target = || -> Result<(String, Vec<String>), RemoteError> { Ok((a.path_str("root")?, a.get("cmd")?)) };
    match cmd {
        "lsp_start" => {
            let (root, lsp_cmd) = target()?;
            Ok(s.lsp.start(&root, &lsp_cmd))
        }
        "lsp_restart" => {
            let (root, lsp_cmd) = target()?;
            Ok(s.lsp.restart(&root, &lsp_cmd))
        }
        "lsp_status" => {
            let (root, lsp_cmd) = target()?;
            Ok(s.lsp.status(&root, &lsp_cmd).unwrap_or(Value::Null))
        }
        // A document that isn't open, or a server never started, is a
        // no-op: the editor closes every tab it had, synced or not.
        "lsp_close" => {
            let (root, lsp_cmd) = target()?;
            done(s.lsp.close(&root, &lsp_cmd, &a.path_str("path")?))
        }
        "lsp_code_action_resolve" => {
            let (root, lsp_cmd) = target()?;
            reply(s.lsp.server_request(&root, &lsp_cmd, "codeAction/resolve", a.get("action")?))
        }
        "lsp_execute_command" => {
            let (root, lsp_cmd) = target()?;
            let command: String = a.get("command")?;
            let arguments: Vec<Value> = a.get("arguments")?;
            let params = json!({ "command": command, "arguments": arguments });
            reply(s.lsp.server_request(&root, &lsp_cmd, "workspace/executeCommand", params))
        }
        "lsp_probe" => Ok(json!(hut_core::lsp::probe(&a.get::<String>("bin")?))),
        "lsp_workspace_langs" => Ok(lsp_install::workspace_langs(&a.path("root")?)),
        "lsp_install_probe" => Ok(json!(lsp_install::probe(&a.get::<Vec<String>>("names")?))),
        "lsp_install_start" => {
            let (id, server, command): (String, String, String) = (a.get("id")?, a.get("server")?, a.get("command")?);
            done(s.installs.start(&id, &server, &command))
        }
        "lsp_install_cancel" => Ok(json!(s.installs.cancel(&a.get::<String>("id")?))),
        _ => document_request(s, cmd, a),
    }
}

/// The `lsp` commands about one document: the live buffer is synced, then
/// the request goes out with the params the app's local arm sends.
fn document_request(s: &Services, cmd: &str, a: &Args) -> Result<Value, RemoteError> {
    let (root, path) = (a.path_str("root")?, a.path_str("path")?);
    let (lang_id, lsp_cmd, text): (String, Vec<String>, String) = (a.get("langId")?, a.get("cmd")?, a.get("text")?);
    let doc = Doc { root: &root, cmd: &lsp_cmd, path: &path, lang_id: &lang_id, text: &text };
    let at = || -> Result<(u32, u32), RemoteError> { Ok((a.get("line")?, a.get("character")?)) };
    let position = |(line, character): (u32, u32)| json!({ "position": { "line": line, "character": character } });
    match cmd {
        "lsp_hover" => {
            let (line, character) = at()?;
            reply(s.lsp.hover(&doc, line, character))
        }
        "lsp_definition" => {
            let (line, character) = at()?;
            reply(s.lsp.definition(&doc, line, character))
        }
        "lsp_references" => {
            let (line, character) = at()?;
            reply(s.lsp.references(&doc, line, character))
        }
        "lsp_completion" => reply(s.lsp.request(&doc, "textDocument/completion", position(at()?))),
        "lsp_signature_help" => reply(s.lsp.request(&doc, "textDocument/signatureHelp", position(at()?))),
        "lsp_prepare_rename" => reply(s.lsp.request(&doc, "textDocument/prepareRename", position(at()?))),
        "lsp_rename" => {
            let mut params = position(at()?);
            params["newName"] = json!(a.get::<String>("newName")?);
            reply(s.lsp.request(&doc, "textDocument/rename", params))
        }
        "lsp_formatting" => {
            let (tab_size, insert_spaces): (u32, bool) = (a.get("tabSize")?, a.get("insertSpaces")?);
            let params = json!({ "options": {
                "tabSize": tab_size,
                "insertSpaces": insert_spaces,
                // The app's own choice: a formatter that leaves trailing
                // whitespace behind isn't formatting.
                "trimTrailingWhitespace": true,
                "insertFinalNewline": true,
            }});
            reply(s.lsp.request(&doc, "textDocument/formatting", params))
        }
        "lsp_code_action" => {
            let (start_line, start_character): (u32, u32) = (a.get("startLine")?, a.get("startCharacter")?);
            let (end_line, end_character): (u32, u32) = (a.get("endLine")?, a.get("endCharacter")?);
            let diagnostics: Vec<Value> = a.get("diagnostics")?;
            let params = json!({
                "range": {
                    "start": { "line": start_line, "character": start_character },
                    "end": { "line": end_line, "character": end_character },
                },
                "context": { "diagnostics": diagnostics },
            });
            reply(s.lsp.request(&doc, "textDocument/codeAction", params))
        }
        "lsp_document_symbols" => reply(s.lsp.request(&doc, "textDocument/documentSymbol", json!({}))),
        _ => Err(bug(format!("{cmd} is routed to a served capability but has no handler"))),
    }
}

/// The `agents` commands, on this host's `$HOME` and `$PATH`.
fn agent(cmd: &str, a: &Args) -> Result<Value, RemoteError> {
    let host = || Host::current().map_err(failed);
    match cmd {
        "new_agent_launch" => {
            let req: LaunchRequest =
                serde_json::from_value(a.0.clone()).map_err(|e| bug(format!("new_agent_launch: bad args: {e}")))?;
            reply(agents::new_agent_launch(&host()?, &req))
        }
        "agents_list" => reply(agents::list(&host()?)),
        "agent_context" => reply(agent_context::agent_context(&home()?, &a.get::<String>("cwd")?)),
        "claude_trust_status" => reply(claude_cli::trust_status(&home()?, &a.get::<String>("path")?)),
        "claude_trust_grant" => done(claude_cli::trust_grant(&home()?, &a.get::<String>("path")?)),
        // Claude Code in the app's theme, on this host (hut_core::claude_skin).
        "claude_skin_apply" => {
            let home = home()?;
            let src: claude_skin::Source = a.get("source")?;
            let accent: Option<String> = a.get("accent")?;
            reply(claude_skin::apply_on_host(&home, claude_skin::claude_installed(&home), &src, accent.as_deref()))
        }
        "claude_skin_enable" => {
            let home = home()?;
            let on: bool = a.get("on")?;
            reply(claude_skin::enable_on_host(&home, on && claude_skin::claude_installed(&home), on))
        }
        // Settings › Claude mods for this host (claude_mods.rs): the mods
        // this host's Claude Code has, and one switched on or off.
        "claude_mods_list" => Ok(json!(hut_core::claude_mods::list_cmd(crate::claude_mods::ctx().as_ref()))),
        "claude_mods_set" => {
            let name: String = a.get("name")?;
            let enabled: bool = a.get("enabled")?;
            Ok(json!(hut_core::claude_mods::set_cmd(crate::claude_mods::ctx().as_ref(), &name, enabled)))
        }
        "claude_agent_view_set" => {
            Ok(json!(hut_core::claude_mods::agent_view_set_cmd(crate::claude_mods::ctx().as_ref(), a.get("off")?)))
        }
        "claude_state" => {
            let pids: Vec<u32> = a.get::<Option<Vec<u32>>>("panePids")?.unwrap_or_default();
            reply(Ok(claude_state::claude_state(&home()?, &pids)))
        }
        _ => Err(bug(format!("{cmd} is routed to a served capability but has no handler"))),
    }
}
