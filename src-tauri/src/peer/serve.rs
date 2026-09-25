// The paired device's half of `PeerTransport` (docs/plans/remote-server.md,
// Phase 7: T7.1/E7.1, T7.2/E7.2, T7.4/E7.4).
//
// A paired client's peer WebSocket (web/mod.rs, after the pinned mTLS and
// the hellos) whose first frame is `{type: "server", ...}` becomes that
// client's workspace server link, with the protocol `peer::transport`
// describes:
//
// 1. the request names the workspace, whether this is a `--reconnect`, and
//    the client's manifest, whose version is the exact hut-server to run;
// 2. `peer::install` makes sure that version is installed here, checked
//    against the client's manifest, reporting each stage to the client and
//    asking it for its copy of the release when this machine can't download
//    one;
// 3. `hut-server proxy --identifier peer-<clientFingerprintPrefix>/<workspace>`
//    runs here, its stdio piped to the link, until either side ends: the
//    client going away stops the proxy (the daemon lives on for its
//    `--reconnect`), and the proxy ending sends its exit status and closes
//    the link.
//
// The identifier's client half comes from the certificate the client proved
// it holds, so a client can only ever reach its own daemons, and only a
// paired client gets this far: the TLS acceptor pins the pairing store.
//
// The daemon's own events reach the client through the proxy. What this
// device says about itself on its own event bus stays here, except its
// workspace document, which the client mirrors (`peer://anchors`).
//
// One other link is served, for one command: a client changing this
// device's own workspace list ("Add folder on <device>"), which lives in this
// app's anchor store, where the proxy's hut-server can't reach it. Its first
// frame is `{type: "anchors_apply", ops}` (`anchors_request`); the app
// applies the ops as its own `anchors_apply` would, answers
// `{type: "anchors", doc}` or `{type: "error", error}` (`anchors_answer`),
// and closes the link.
//
// Nothing else is: `dispatch/1`, which ran whole invoke frames from a client
// here, is gone (Phase 8). A client on a build from before that still opens
// the link as that bridge; each of its invokes is answered with an error
// that says to update it (`dispatch_refusal`), and nothing runs.
//
// hut-server launches an agent by running the new-agent dialog's
// `th agent run` line, and on a paired device `th` is this app: the proxy
// (and so the daemon) runs with this binary first on `$PATH` as `th`,
// whether or not the user installed the CLI link.

use std::ffi::OsString;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use futures_util::{Sink, SinkExt, Stream, StreamExt};
use hut_proto::install::Target;
use hut_proto::{manifest, ConnectStatus, Kind, Remedy, RemoteError, Stage};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Child;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

use crate::peer::transport::peer_identifier;

/// This device's own events a client's server link carries: its workspace
/// document, which the client mirrors as this device's workspaces.
const DEVICE_EVENTS: [&str; 1] = ["anchors://changed"];

/// How long the proxy's last log lines may take to arrive after it exits,
/// and the link to close after that.
const DRAIN_WAIT: Duration = Duration::from_secs(2);

/// The longest workspace name a client may ask for.
const MAX_WORKSPACE_LEN: usize = 64;

/// The largest release copy a client may send: many times any hut-server
/// build, and far short of filling a disk.
const MAX_COPY_LEN: u64 = 256 * 1024 * 1024;

/// How long a client asked for its copy may go without a word (a byte of
/// it, or word that it is still fetching it) before it is given up on: the
/// stall limit this machine's own downloads have. A client asleep
/// mid-upload leaves its link half-open, and nothing else would ever end
/// the wait.
const UPLOAD_STALL: Duration = Duration::from_secs(crate::remote::install::STALL_SECS as u64);

/// The request a client's first frame after the hellos makes, if it asks
/// for its workspace's server (an old client's `dispatch/1` bridge doesn't).
pub fn server_request(frame: &Message) -> Option<Value> {
    let Message::Text(text) = frame else { return None };
    let v: Value = serde_json::from_str(text).ok()?;
    (v["type"] == "server").then_some(v)
}

/// The ops of a client's request to change this device's workspace list,
/// if `frame` is one: `Err` for a request whose ops aren't a list, which is
/// answered with that error and applies nothing.
pub fn anchors_request(frame: &Message) -> Option<Result<Vec<Value>, String>> {
    let Message::Text(text) = frame else { return None };
    let v: Value = serde_json::from_str(text).ok()?;
    if v["type"] != "anchors_apply" {
        return None;
    }
    Some(v["ops"].as_array().cloned().ok_or_else(|| format!("anchors_apply: ops is not a list: {}", v["ops"])))
}

/// The answer to an anchors request: the workspace document this device's
/// `anchors_apply` returned, or its error.
pub fn anchors_answer(result: Result<Value, String>) -> Message {
    frame(match result {
        Ok(doc) => json!({ "type": "anchors", "doc": doc }),
        Err(error) => json!({ "type": "error", "error": error }),
    })
}

/// The answer to a frame from a client that still speaks the `dispatch/1`
/// bridge (a build from before the cut-over), which this device no longer
/// runs: an invoke gets an error under its id that names the machine to
/// update, the client; anything else gets nothing.
pub fn dispatch_refusal(msg: &Message) -> Option<Message> {
    let Message::Text(text) = msg else { return None };
    let v: Value = serde_json::from_str(text).ok()?;
    if v["type"] != "invoke" {
        return None;
    }
    let cmd = v["cmd"].as_str().unwrap_or("the command");
    let err = format!(
        "this device no longer runs commands sent over the old peer link, so it didn't run {cmd}: \
         update term.hut on the machine that sent it to reach this device through its hut-server"
    );
    Some(frame(json!({ "id": v["id"], "err": err })))
}

/// Serve one client's server link: install, run the proxy, pipe it.
/// `client_fingerprint` is the certificate the client proved it holds.
pub async fn serve<Si, St>(mut sink: Si, mut frames: St, client_fingerprint: String, request: Value)
where
    Si: Sink<Message, Error = WsError> + Unpin + Send + 'static,
    St: Stream<Item = Result<Message, WsError>> + Unpin + Send + 'static,
{
    match start(&mut sink, &mut frames, &client_fingerprint, &request).await {
        Ok(child) => {
            if sink.send(frame(json!({ "type": "ready" }))).await.is_ok() {
                pipe(sink, frames, child).await;
            }
        }
        Err(error) => {
            let _ = sink.send(frame(json!({ "type": "error", "error": error }))).await;
            let _ = sink.close().await;
        }
    }
}

/// A JSON text frame.
fn frame(v: Value) -> Message {
    Message::text(v.to_string())
}

/// A request no client of this build would send.
fn malformed(detail: String) -> RemoteError {
    RemoteError::new(Stage::Handshake, Kind::Bug, Remedy::CopyDiagnostics).with_detail(detail)
}

/// Read the request, install the client's version, and start its proxy.
async fn start<Si, St>(sink: &mut Si, frames: &mut St, client_fingerprint: &str, request: &Value) -> Result<Child, RemoteError>
where
    Si: Sink<Message, Error = WsError> + Unpin,
    St: Stream<Item = Result<Message, WsError>> + Unpin,
{
    let workspace = request["workspace"].as_str().unwrap_or_default();
    let plain = !workspace.is_empty()
        && workspace.len() <= MAX_WORKSPACE_LEN
        && !workspace.starts_with('.')
        && workspace.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'));
    if !plain {
        return Err(malformed(format!("the client asked for the workspace {workspace:?}, which is not a plain name")));
    }
    let manifest = manifest::parse(&request["manifest"].to_string()).map_err(|e| malformed(format!("the client's {e}")))?;
    let client_cached = Target::host()
        .is_some_and(|t| request["cached"].as_array().is_some_and(|cached| cached.iter().any(|c| c == t.triple())));
    let identifier = peer_identifier(client_fingerprint, workspace);
    let reconnect = request["reconnect"] == true;
    let run = move |binary: &Path| {
        let mut cmd = tokio::process::Command::new(binary);
        cmd.args(["proxy", "--identifier", &identifier]);
        if reconnect {
            cmd.arg("--reconnect");
        }
        if let Some(path) = path_with_th() {
            cmd.env("PATH", path);
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // The link ending takes the proxy with it; the daemon it started
            // lives on for the client's `--reconnect`.
            .kill_on_drop(true);
        cmd.spawn().map_err(|e| {
            RemoteError::new(Stage::Spawn, Kind::Fixable, Remedy::ReinstallServer)
                .with_status(ConnectStatus::StartingProxy)
                .with_detail(format!("could not run {} proxy: {e}", binary.display()))
        })
    };
    install(sink, frames, manifest, client_cached, run).await
}

/// What the install, on a blocking worker, needs from the link.
enum Ask {
    Status(ConnectStatus),
    /// The client's copy of the release, into `dest`.
    Fetch { cached: bool, dest: PathBuf, reply: std::sync::mpsc::Sender<Result<(), String>> },
}

/// Run `peer::install` for `manifest` on a blocking worker, carrying its
/// stages and its requests for the client's copy over the link, and `run`
/// the verified binary there: the install runs it before another install
/// can replace it.
async fn install<Si, St>(
    sink: &mut Si,
    frames: &mut St,
    manifest: manifest::Manifest,
    client_cached: bool,
    run: impl FnOnce(&Path) -> Result<Child, RemoteError> + Send + 'static,
) -> Result<Child, RemoteError>
where
    Si: Sink<Message, Error = WsError> + Unpin,
    St: Stream<Item = Result<Message, WsError>> + Unpin,
{
    let (asks, mut asked) = mpsc::unbounded_channel();
    // Each fetch's id, which the client's answer carries.
    let mut fetches = 0u64;
    let fetcher = asks.clone();
    let starting = asks.clone();
    let mut installing = tokio::task::spawn_blocking(move || {
        let mut status = |status| {
            let _ = asks.send(Ask::Status(status));
        };
        let mut fetch = |cached: bool, dest: &Path| {
            let gone = || "upload: the client went away".to_string();
            let (reply, answer) = std::sync::mpsc::channel();
            fetcher.send(Ask::Fetch { cached, dest: dest.to_path_buf(), reply }).map_err(|_| gone())?;
            answer.recv().unwrap_or_else(|_| Err(gone()))
        };
        crate::peer::install::install(&manifest, client_cached, &mut status, &mut fetch, |binary| {
            let _ = starting.send(Ask::Status(ConnectStatus::StartingProxy));
            run(binary)
        })
    });
    loop {
        tokio::select! {
            done = &mut installing => {
                // Stages reported just before the end still go out, in order.
                while let Ok(Ask::Status(status)) = asked.try_recv() {
                    let _ = sink.send(frame(json!({ "type": "status", "status": status }))).await;
                }
                return done.unwrap_or_else(|e| {
                    Err(RemoteError::new(Stage::Install, Kind::Bug, Remedy::CopyDiagnostics)
                        .with_detail(format!("the install task failed: {e}")))
                });
            }
            Some(ask) = asked.recv() => match ask {
                Ask::Status(status) => {
                    let _ = sink.send(frame(json!({ "type": "status", "status": status }))).await;
                }
                Ask::Fetch { cached, dest, reply } => {
                    fetches += 1;
                    let _ = reply.send(receive_copy(sink, frames, fetches, cached, &dest, UPLOAD_STALL).await);
                }
            },
        }
    }
}

/// Ask the client for its copy of the release for this machine (fetch
/// `id`) and write what arrives to `dest`, giving up once `stall` passes
/// with nothing from the client. `Err` is what the install's `tried`
/// records: the client's own reason when it has no copy.
///
/// The client may still be answering an earlier fetch this device gave up
/// on: answers carry their fetch's id, and only this one's count. Its
/// copy's bytes follow a `sending` frame with its id, which is when `dest`
/// is created and, unless the copy is `cached` (which the install shows as
/// the upload from the start), the upload stage reported: only the link
/// sees the client's download end and its copy start across.
async fn receive_copy<Si, St>(
    sink: &mut Si,
    frames: &mut St,
    id: u64,
    cached: bool,
    dest: &Path,
    stall: Duration,
) -> Result<(), String>
where
    Si: Sink<Message, Error = WsError> + Unpin,
    St: Stream<Item = Result<Message, WsError>> + Unpin,
{
    let gone = || "upload: the client went away".to_string();
    let target = Target::host().map(Target::triple);
    sink.send(frame(json!({ "type": "fetch", "id": id, "target": target, "cached": cached }))).await.map_err(|_| gone())?;
    let written = |e: std::io::Error| format!("upload: {}: {e}", dest.display());
    // Created at this fetch's `sending`.
    let mut file: Option<std::fs::File> = None;
    let mut received = 0u64;
    // Whose copy the binary frames are: they follow their fetch's `sending`.
    let mut sending = None;
    // Only the client's own frames count as progress (its copy, earlier
    // answers, word that it is fetching): a link that answers pings but
    // sends nothing is as stuck as a silent one.
    let mut deadline = tokio::time::Instant::now() + stall;
    loop {
        let Ok(next) = tokio::time::timeout_at(deadline, frames.next()).await else {
            return Err(format!("upload: the client stopped sending (nothing for {stall:?}, {received} bytes in)"));
        };
        match next {
            Some(Ok(Message::Binary(bytes))) => {
                deadline = tokio::time::Instant::now() + stall;
                if sending != Some(id) {
                    continue;
                }
                received += bytes.len() as u64;
                if received > MAX_COPY_LEN {
                    return Err(format!("upload: the client's copy is over {MAX_COPY_LEN} bytes"));
                }
                let Some(file) = file.as_mut() else { continue };
                file.write_all(&bytes).map_err(written)?
            }
            Some(Ok(Message::Text(text))) => {
                let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                let ours = v["id"].as_u64() == Some(id);
                match v["type"].as_str() {
                    Some("fetching") => {}
                    Some("sending") => {
                        sending = v["id"].as_u64();
                        if ours && file.is_none() {
                            file = Some(start_copy(sink, dest, cached).await.map_err(written)?);
                        }
                    }
                    Some("fetched") if ours => {
                        let file = match file {
                            Some(file) => file,
                            None => start_copy(sink, dest, cached).await.map_err(written)?,
                        };
                        return file.sync_all().map_err(written);
                    }
                    Some("fetch_failed") if ours => {
                        return Err(v["why"].as_str().unwrap_or("upload: the client has no copy").to_string())
                    }
                    Some("fetched" | "fetch_failed") => {}
                    _ => continue,
                }
                deadline = tokio::time::Instant::now() + stall;
            }
            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return Err(gone()),
            Some(Ok(_)) => {}
        }
    }
}

/// The client's copy starts across: create `dest` for it, and report the
/// upload stage unless the install already shows it (`cached`).
async fn start_copy<Si>(sink: &mut Si, dest: &Path, cached: bool) -> std::io::Result<std::fs::File>
where
    Si: Sink<Message, Error = WsError> + Unpin,
{
    let file = std::fs::File::create(dest)?;
    if !cached {
        let _ = sink.send(frame(json!({ "type": "status", "status": ConnectStatus::UploadingServer }))).await;
    }
    Ok(file)
}

/// Pipe the running proxy and the link until either ends (see the module
/// comment).
async fn pipe<Si, St>(sink: Si, mut frames: St, mut child: Child)
where
    Si: Sink<Message, Error = WsError> + Unpin + Send + 'static,
    St: Stream<Item = Result<Message, WsError>> + Unpin + Send + 'static,
{
    let (Some(mut stdin), Some(mut stdout), Some(stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        return;
    };
    // One writer owns the sink; everything the link carries goes through it.
    let (out, mut outgoing) = mpsc::unbounded_channel::<Message>();
    let mut writer = tokio::spawn(async move {
        let mut sink = sink;
        while let Some(msg) = outgoing.recv().await {
            if sink.send(msg).await.is_err() {
                return;
            }
        }
        let _ = sink.close().await;
    });
    let tx = out.clone();
    let mut output = tokio::spawn(async move {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match stdout.read(&mut buf).await {
                Ok(0) | Err(_) => return,
                Ok(n) => {
                    if tx.send(Message::binary(buf[..n].to_vec())).is_err() {
                        return;
                    }
                }
            }
        }
    });
    let tx = out.clone();
    let log = tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if tx.send(frame(json!({ "type": "log", "line": line }))).is_err() {
                return;
            }
        }
    });
    let tx = out.clone();
    let events = tokio::spawn(async move {
        use tokio::sync::broadcast::error::RecvError;
        let mut bus = crate::web::subscribe_events();
        loop {
            match bus.recv().await {
                Ok(event) if DEVICE_EVENTS.contains(&event.0.as_str()) => {
                    if tx.send(frame(json!({ "type": "event", "event": event.0, "payload": event.1 }))).is_err() {
                        return;
                    }
                }
                Ok(_) | Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return,
            }
        }
    });
    // Its own task, so a proxy slow to read never holds up its output.
    let (to_stdin, mut input) = mpsc::unbounded_channel::<Vec<u8>>();
    let feed = tokio::spawn(async move {
        while let Some(bytes) = input.recv().await {
            if stdin.write_all(&bytes).await.is_err() {
                return;
            }
        }
    });

    let client_gone = loop {
        tokio::select! {
            msg = frames.next() => match msg {
                Some(Ok(Message::Binary(bytes))) => {
                    let _ = to_stdin.send(bytes.to_vec());
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break true,
                Some(Ok(_)) => {}
            },
            _ = &mut output => break false,
        }
    };
    events.abort();
    feed.abort();
    if client_gone {
        output.abort();
        log.abort();
        writer.abort();
        let _ = child.kill().await;
        return;
    }
    // The proxy ended its output: its last log lines, then its exit status,
    // then the end of the link.
    let code = child.wait().await.ok().and_then(|status| status.code());
    let _ = tokio::time::timeout(DRAIN_WAIT, log).await;
    let _ = out.send(frame(json!({ "type": "exit", "code": code })));
    drop(out);
    if tokio::time::timeout(DRAIN_WAIT, &mut writer).await.is_err() {
        writer.abort();
    }
}

/// `$PATH` with this app's own binary first, as `th` (see the module
/// comment), or `None` to leave `$PATH` as it is when the link can't be
/// made.
fn path_with_th() -> Option<OsString> {
    // Serves for several clients may start at once; one of them makes the
    // link.
    static LINKING: Mutex<()> = Mutex::new(());
    let _one = LINKING.lock().unwrap_or_else(|p| p.into_inner());
    let exe = std::env::current_exe().ok()?;
    let dir = PathBuf::from(std::env::var_os("HOME")?).join(".term-hut/server-bin");
    std::fs::create_dir_all(&dir).ok()?;
    let link = dir.join("th");
    if std::fs::read_link(&link).ok().as_deref() != Some(exe.as_path()) {
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(&exe, &link).ok()?;
    }
    let inherited = std::env::var_os("PATH").unwrap_or_default();
    std::env::join_paths(std::iter::once(dir).chain(std::env::split_paths(&inherited))).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::stream;
    use std::sync::Arc;

    /// A text frame as the link delivers it.
    fn text(v: Value) -> Result<Message, WsError> {
        Ok(Message::text(v.to_string()))
    }

    /// A sink that throws every frame away.
    fn drain() -> impl Sink<Message, Error = WsError> + Unpin {
        futures_util::sink::drain().sink_map_err(|e| -> WsError { match e {} })
    }

    /// T8.1: `dispatch/1` is gone. A client on a build from before the
    /// cut-over still sends whole invoke frames over the link; each is
    /// answered under its id with an error that tells the user to update
    /// that client, and nothing runs here.
    #[test]
    fn a_dispatch_frame_is_refused_with_the_update_error() {
        let invoke = Message::text(
            json!({ "id": 7, "type": "invoke", "cmd": "fs_list", "args": { "path": "/", "conn": null } }).to_string(),
        );
        let reply = dispatch_refusal(&invoke).expect("an invoke is answered");
        let Message::Text(reply) = reply else { panic!("a text frame, got {reply:?}") };
        let reply: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(reply["id"], 7, "answered under the frame's id: {reply}");
        assert!(reply.get("ok").is_none(), "nothing ran: {reply}");
        let err = reply["err"].as_str().unwrap_or_else(|| panic!("an error: {reply}"));
        assert!(err.contains("update"), "names the fix: {err:?}");
    }

    /// Only invokes are answered: a ping, a server request or anything
    /// unreadable on the old bridge gets nothing back.
    #[test]
    fn only_a_dispatch_invoke_is_answered() {
        for frame in [
            Message::text(json!({ "type": "ping" }).to_string()),
            Message::text(json!({ "type": "server", "workspace": "w" }).to_string()),
            Message::text("not json"),
            Message::binary(vec![1u8, 2, 3]),
        ] {
            assert!(dispatch_refusal(&frame).is_none(), "{frame:?}");
        }
    }

    /// A client's request to change this device's workspace list is its
    /// first frame, `{type: "anchors_apply", ops}`, and is read as nothing
    /// else: a server request or an old client's invoke isn't one.
    #[test]
    fn an_anchors_request_is_read_from_the_first_frame() {
        let ops = json!([{ "op": "upsert", "anchor": { "id": "a", "path": "/w" } }]);
        let request = Message::text(json!({ "type": "anchors_apply", "ops": ops }).to_string());
        assert_eq!(anchors_request(&request), Some(Ok(ops.as_array().unwrap().clone())));
        for other in [
            Message::text(json!({ "type": "server", "workspace": "device" }).to_string()),
            Message::text(json!({ "id": 1, "type": "invoke", "cmd": "anchors_apply", "args": {} }).to_string()),
            Message::text("not json"),
            Message::binary(vec![1u8]),
        ] {
            assert_eq!(anchors_request(&other), None, "{other:?}");
        }
    }

    /// A request whose ops aren't a list is answered with an error, and
    /// nothing is applied.
    #[test]
    fn an_anchors_request_without_a_list_of_ops_is_an_error() {
        for ops in [json!(null), json!("upsert"), json!({ "op": "upsert" })] {
            let request = Message::text(json!({ "type": "anchors_apply", "ops": ops }).to_string());
            let answer = anchors_request(&request).expect("still an anchors request");
            assert!(answer.is_err(), "{ops}: {answer:?}");
        }
    }

    /// The device's answer reaches the client as what its own
    /// `anchors_apply` returned: the document, or the device's error text.
    #[test]
    fn an_anchors_answer_reads_back_on_the_client() {
        let doc = json!({ "anchors": [{ "id": "a", "path": "/w" }], "rev": 3 });
        let back = |answer: Message| {
            let Message::Text(text) = answer else { panic!("a text frame") };
            crate::peer::transport::anchors_reply(&text).expect("an anchors answer")
        };
        assert_eq!(back(anchors_answer(Ok(doc.clone()))), Ok(doc));
        let why = "not a directory: /w/missing".to_string();
        assert_eq!(back(anchors_answer(Err(why.clone()))), Err(why));
        assert_eq!(crate::peer::transport::anchors_reply(r#"{"type":"log","line":"x"}"#), None);
    }

    /// A temp path for one test's copy.
    fn dest(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("hut-serve-{name}-{}.gz", std::process::id()))
    }

    /// A client that sends part of its copy and then goes silent (a laptop
    /// asleep mid-upload: its link half-open, never closing) is given up on
    /// once nothing has arrived for the stall limit, with a reason `tried`
    /// can show, rather than waited on forever.
    #[tokio::test]
    async fn a_client_that_stops_sending_its_copy_is_given_up_on() {
        let mut sink = drain();
        let mut frames = stream::iter(vec![
            text(json!({ "type": "sending", "id": 1 })),
            Ok(Message::binary(vec![0u8; 1024])),
        ])
        .chain(stream::pending());
        let dest = dest("stall");
        let stall = Duration::from_millis(200);
        let result =
            tokio::time::timeout(Duration::from_secs(5), receive_copy(&mut sink, &mut frames, 1, false, &dest, stall)).await;
        let _ = std::fs::remove_file(&dest);
        let err = result.expect("still waiting on a silent client").expect_err("a partial copy was accepted");
        assert!(err.starts_with("upload: the client stopped sending"), "{err}");
    }

    /// A client still downloading the copy it was asked for says so while
    /// it works, and is waited on for as long as it does: its own download
    /// can take longer than the stall limit without the device giving up on
    /// it.
    #[tokio::test]
    async fn a_client_still_fetching_its_copy_is_waited_on() {
        let mut sink = drain();
        let working = (0..6).map(|_| text(json!({ "type": "fetching", "id": 1 })));
        let copy = [
            text(json!({ "type": "sending", "id": 1 })),
            Ok(Message::binary(b"the copy".to_vec())),
            text(json!({ "type": "fetched", "id": 1 })),
        ];
        let mut frames = Box::pin(stream::iter(working.chain(copy)).then(|frame| async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            frame
        }));
        let dest = dest("working");
        let stall = Duration::from_millis(250);
        let result =
            tokio::time::timeout(Duration::from_secs(5), receive_copy(&mut sink, &mut frames, 1, false, &dest, stall)).await;
        let written = std::fs::read(&dest).unwrap_or_default();
        let _ = std::fs::remove_file(&dest);
        result.expect("still waiting").expect("a working client was given up on");
        assert_eq!(written, b"the copy");
    }

    /// Each fetch has its own id, and only the answer to this one counts: a
    /// late answer to an earlier fetch the device gave up on (its failure,
    /// or its bytes) is not taken for this one's.
    #[tokio::test]
    async fn a_late_answer_to_an_earlier_fetch_is_not_taken_for_this_one() {
        let mut sink = drain();
        let mut frames = stream::iter(vec![
            text(json!({ "type": "fetch_failed", "id": 1, "why": "local cache: no verified copy" })),
            text(json!({ "type": "sending", "id": 1 })),
            Ok(Message::binary(b"the old copy".to_vec())),
            text(json!({ "type": "fetched", "id": 1 })),
            text(json!({ "type": "sending", "id": 2 })),
            Ok(Message::binary(b"the new copy".to_vec())),
            text(json!({ "type": "fetched", "id": 2 })),
        ])
        .chain(stream::pending());
        let dest = dest("late");
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            receive_copy(&mut sink, &mut frames, 2, false, &dest, Duration::from_secs(2)),
        )
        .await;
        let written = std::fs::read(&dest).unwrap_or_default();
        let _ = std::fs::remove_file(&dest);
        result.expect("still waiting").expect("the answer to this fetch was not taken");
        assert_eq!(String::from_utf8_lossy(&written), "the new copy");
    }

    /// Serve `request` over an in-memory link that says nothing more; every
    /// frame the device sent.
    async fn served(request: Value) -> Vec<Value> {
        let sent: Arc<std::sync::Mutex<Vec<Value>>> = Arc::default();
        let log = sent.clone();
        let sink = Box::pin(futures_util::sink::unfold(log, |log, msg: Message| async move {
            if let Message::Text(t) = &msg {
                log.lock().unwrap().push(serde_json::from_str(t).unwrap_or(Value::Null));
            }
            Ok::<_, WsError>(log)
        }));
        let frames = stream::pending::<Result<Message, WsError>>();
        tokio::time::timeout(Duration::from_secs(5), serve(sink, frames, "AB:CD".repeat(16), request))
            .await
            .expect("the serve never ended");
        let frames = sent.lock().unwrap().clone();
        frames
    }

    /// A request no client of this build would send (a workspace that could
    /// name more than one plain directory entry, or a manifest that doesn't
    /// parse) is answered with a `Handshake`/`Bug` error frame, and nothing
    /// is installed or run for it: the error is the only frame.
    #[tokio::test]
    async fn a_malformed_request_gets_an_error_and_no_server() {
        let manifest = serde_json::from_str::<Value>(include_str!("../../hut-server-manifest.json")).unwrap();
        let long = "w".repeat(MAX_WORKSPACE_LEN + 1);
        let mut requests: Vec<Value> = ["../x", ".hidden", "", "a/b", long.as_str()]
            .into_iter()
            .map(|workspace| json!({ "type": "server", "workspace": workspace, "manifest": manifest }))
            .collect();
        requests.push(json!({ "type": "server", "workspace": "device" }));
        requests.push(json!({ "type": "server", "workspace": "device", "manifest": { "version": "26.9.10" } }));
        for request in requests {
            let frames = served(request.clone()).await;
            assert_eq!(frames.len(), 1, "{request} got {frames:?}");
            assert_eq!(frames[0]["type"], "error", "{request} got {frames:?}");
            let e = &frames[0]["error"];
            assert_eq!((e["stage"].as_str(), e["kind"].as_str()), (Some("handshake"), Some("bug")), "{request} got {e}");
        }
    }
}
