// The commands hut-server serves: every `web/dispatch.rs` command that
// `hut_proto::caps` routes to a capability listed in `SERVED`, run through
// hut-core on this host (docs/plans/remote-server.md, Phase 4 and
// "Capabilities").
//
// A request is the dispatch command's name and its JSON args object, with
// the dispatch arg names (camelCase) and without `conn`, which only routes.
// The reply is the JSON the app's local arm returns, so the client can hand
// it to the frontend unchanged, or a `RemoteError` at stage `Command` whose
// detail is the local arm's error text (the frontend keys on prefixes such
// as `exists:` and `conflict:`).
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
// - `git_commit_message` returns the draft's inputs (staged diff and recent
//   subjects), and the AI call runs in the app ("local: AI");
// - the protocol has no event payload until Phase 6, so `git_status_watch`,
//   `git_status_poke` and `watch_worktrees` are accepted and push nothing
//   yet; the client reads git state with the served reads meanwhile.
//
// A reply must fit in one frame. The reads are capped by hut-core, but a
// JSON-escaped text, a diff of a large generated file or a deep listing can
// still outgrow `MAX_FRAME_LEN`; such a reply becomes an error before it is
// buffered for replay, since a frame that can't be encoded would drop the
// connection on every send and every reconnect's resend.

use std::path::{Path, PathBuf};

use base64::Engine as _;
use hut_core::{fs, git, repo, search, CoreError};
use hut_proto::caps::{command_cap, Cap, Route};
use hut_proto::codec::MAX_FRAME_LEN;
use hut_proto::{Kind, Remedy, RemoteError, Stage};
use serde::de::DeserializeOwned;

use crate::paths::{data_dir, private_dir, PathEnv};
use serde_json::{json, Value};

/// The capabilities this build serves, advertised in the daemon's `Hello`.
pub const SERVED: [Cap; 3] = [Cap::Fs, Cap::Search, Cap::Git];

/// The deepest `fs_list` `depth` served: a tree view expands a few levels
/// ahead, and a huge depth on `/` must not walk the whole disk into one reply.
pub const MAX_LIST_DEPTH: usize = 8;

/// How long a drop's staging area may sit untouched before a new upload
/// sweeps it as abandoned (the app quit or lost the host mid-drop).
const ABANDONED_UPLOAD: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// The largest JSON result a reply carries: the frame limit less room for
/// the envelope around it (ids, ack, field tags and lengths).
const MAX_RESULT_LEN: usize = MAX_FRAME_LEN - 1024;

/// [`SERVED`] by name, for the `Hello`.
pub fn served_caps() -> Vec<String> {
    SERVED.iter().map(|c| c.name().to_string()).collect()
}

/// Why `cmd` can't be run here, or `Ok` when it is served: an unknown
/// command, or one whose capability this build doesn't serve yet (named, so
/// the client can tell the user what is missing).
pub fn check(cmd: &str) -> Result<(), RemoteError> {
    let cap = match command_cap(cmd).map(|c| c.route) {
        Some(Route::Cap(cap)) if SERVED.contains(&cap) => return Ok(()),
        Some(Route::Cap(cap)) => cap,
        // A terminal on a peer is the `pty` cap's; over SSH it never reaches
        // the server at all.
        Some(Route::SshTerminal) => Cap::Pty,
        Some(Route::LocalOnly) | None => {
            return Err(RemoteError::new(Stage::Command, Kind::Bug, Remedy::CopyDiagnostics)
                .with_detail(format!("unknown command: {cmd}")))
        }
    };
    Err(RemoteError::new(Stage::Command, Kind::Unsupported, Remedy::CopyDiagnostics).with_detail(format!(
        "hut-server {} does not serve the `{}` capability yet ({cmd})",
        env!("CARGO_PKG_VERSION"),
        cap.name()
    )))
}

/// Run a command that passed [`check`]; the JSON-encoded result.
pub fn run(cmd: &str, args: &[u8]) -> Result<Vec<u8>, RemoteError> {
    let args: Value = serde_json::from_slice(args).map_err(|e| bug(format!("{cmd}: unparseable args: {e}")))?;
    if !args.is_object() {
        return Err(bug(format!("{cmd}: args must be an object, got {args}")));
    }
    let result = dispatch(cmd, &Args(&args))?;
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

fn dispatch(cmd: &str, a: &Args) -> Result<Value, RemoteError> {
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
            reply(fs::write_text(&a.path("path")?, &contents, base.as_deref()))
        }
        "fs_create" => done(fs::create(&a.path("path")?, a.get("isDir")?)),
        "fs_rename" => dest(fs::rename(&a.path("from")?, &a.path("to")?, on_conflict(a)?, &discard)),
        "fs_trash" => done(fs::remove(&a.get::<String>("path")?, &home()?)),
        "fs_copy_in" => match a.0.get("part") {
            Some(part) => stage_part(part),
            None => copy_in(a, &discard),
        },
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
        "git_changed_files" => reply(git::changed_files(&a.path("path")?)),
        "git_diff_stat" => reply(Ok(repo::diff_stat(&a.path("path")?))),
        "git_file_diff" => reply(repo::file_diff(&a.path("path")?, &a.get::<String>("file")?, a.get("staged")?)),
        "git_gutter_diff" => reply(repo::gutter_diff(&a.path("path")?, &a.get::<String>("file")?)),
        "git_blame_line" => reply(repo::blame_line(&a.path("path")?, &a.get::<String>("file")?, a.get("line")?)),
        "git_log" => {
            let file: Option<String> = a.get("file")?;
            reply(repo::log(&a.path("path")?, a.get("limit")?, a.get("skip")?, file.as_deref()))
        }
        "git_show" => {
            let file: Option<String> = a.get("file")?;
            reply(repo::show(&a.path("path")?, &a.get::<String>("hash")?, file.as_deref()))
        }
        "git_branches" => reply(repo::branches(&a.path("path")?)),
        "git_stash_list" => reply(repo::stash_list(&a.path("path")?)),
        "git_submodule_status" => reply(repo::submodule_status(&a.path("path")?)),
        "git_check_lfs" => reply(Ok(repo::is_lfs_pointer(&a.path("path")?, &a.get::<String>("file")?))),
        "git_commit_message" => reply(repo::commit_message_inputs(&a.path("path")?)),
        "list_worktrees" => reply(Ok(repo::list_worktrees(&a.path("repoPath")?))),
        // ---- git: mutations
        "git_stage" => done(repo::stage(&a.path("path")?, &a.get::<String>("file")?)),
        "git_unstage" => done(repo::unstage(&a.path("path")?, &a.get::<String>("file")?)),
        "git_stage_hunk" => done(repo::stage_hunk(&a.path("path")?, &a.get::<String>("patch")?)),
        "git_unstage_hunk" => done(repo::unstage_hunk(&a.path("path")?, &a.get::<String>("patch")?)),
        "git_discard" => done(repo::discard(&a.path("path")?, &a.get::<String>("file")?)),
        "git_commit" => {
            let amend: Option<bool> = a.get("amend")?;
            reply(repo::commit(&a.path("path")?, &a.get::<String>("message")?, amend.unwrap_or(false)))
        }
        "git_revert" => done(repo::revert(&a.path("path")?, &a.get::<String>("hash")?)),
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
        "git_pull" => reply(repo::pull(&a.path("path")?)),
        "git_push" => reply(repo::push(&a.path("path")?)),
        "create_worktree" => reply(repo::create_worktree(&a.path("repoPath")?, &a.get::<String>("name")?)),
        "remove_worktree" => {
            let force: Option<bool> = a.get("force")?;
            reply(repo::remove_worktree(&a.path("repoPath")?, &a.get::<String>("worktreePath")?, force.unwrap_or(false)))
        }
        // Accepted, with nothing pushed until the protocol carries events
        // (see the module comment); the args are still checked.
        "git_status_watch" | "git_status_unwatch" | "git_status_poke" => a.path("root").map(|_| Value::Null),
        "watch_worktrees" => {
            a.get::<String>("anchorId")?;
            a.path("repoPath").map(|_| Value::Null)
        }
        _ => Err(bug(format!("{cmd} is routed to a served capability but has no handler"))),
    }
}
