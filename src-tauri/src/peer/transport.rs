// `PeerTransport`: how a paired device's workspace reaches hut-server
// (docs/plans/remote-server.md, Phase 7, T7.1/E7.1).
//
// The client half dials the paired device's daemon over pinned mTLS
// (`peer::route`'s TLS config: our device cert, exactly that peer's
// fingerprint pinned) and asks for the `hut-server` upgrade. The peer
// daemon accepts the upgrade only from a paired fingerprint, installs the
// CLIENT's exact `hut-server` version if it lacks it (`peer::install`), and
// pipes the stream into a locally spawned
// `hut-server proxy --identifier peer-<clientFingerprintPrefix>/<workspace>`
// (`peer::serve`). Everything above the `Connection` is shared with
// `SshTransport`: the server can't tell which transport carried a message.
//
// The identifier's client half is derived by the PEER from the certificate
// the client proved it holds, never from anything the client says, so one
// paired device can never attach to another's daemon.
//
// The link is the peer WebSocket (`/peer/ws`): the peer hellos both ways,
// whose protocol must match exactly (E7.5: a device on protocol 1 is named
// as the machine to update), then one text frame
// `{type: "server", workspace, reconnect, manifest, cached}` turns it into
// this workspace's server link. Until the device's proxy runs, the device
// reports connection stages (`{type: "status"}`), may ask for the client's
// copy of the release (`{type: "fetch", id, target, cached}`), and ends with
// `{type: "ready"}` or `{type: "error", error}`. A fetch is answered, under
// its id, with `{type: "fetching"}` right away and every few seconds while
// the client gets its copy (its own download may outlast the device's stall
// limit), then `{type: "sending"}`, the copy as binary frames and
// `{type: "fetched"}`, or `{type: "fetch_failed", why}`. The id lets the
// device tell the answer to a fetch it gave up on from the next one's. From then on
// binary frames are the proxy's stdin and stdout, and text frames its log
// lines (`log`), its exit status (`exit`), and the device's own workspace
// document (`event`), which crosses as `peer://anchors` (`peer::relay`).
//
// A device that doesn't answer (off, asleep, out of range) is one plain
// `Transient` error at `Connect` that says "the device is offline or
// asleep", whatever the dial saw. A dial is bounded by 10 s, and a
// reconnect's by half the reconnect attempt, so an attempt on a sleeping
// device fails with that sentence rather than being timed out without one.
// A machine that does answer, but with a certificate other than the pinned
// one, is not a sleeping device: that is a `Fixable` handshake error that
// says to pair again, since retrying can't change who holds the address.
//
// Paired devices' workspaces keep one session each in `sessions` (the same
// `Sessions` as SSH workspaces', keyed by `PeerConn`). It is the way to a
// device: the `dispatch/1` bridge that forwarded whole invoke frames is gone
// (Phase 8), so a command hut-server doesn't serve is refused for a device
// rather than run there. The one exception is a change to the device's own
// workspace list (`hut_proto::caps::DEVICE_COMMANDS`), which lives in the
// device's app, out of its hut-server's reach: `apply_anchors` dials the
// device as a session would, and the link's first frame
// `{type: "anchors_apply", ops}` asks its app to apply them; it answers with
// its document (`{type: "anchors", doc}`) or its error, and closes.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use hut_client::transport::BoxFuture;
use hut_client::{Connection, StatusSink, Transport};
use hut_proto::install::Target;
use hut_proto::manifest::Manifest;
use hut_proto::{ConnectStatus, Kind, Remedy, RemoteError, Stage};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::Message;

use crate::peer::caps::{negotiate, Mismatch, PeerHello};
use crate::peer::store::Pairing;
use crate::remote::install::{cached_release, download_to_cache, load_manifest, InstallSettings};
use crate::remote::session::{Emit, SessionKey, Sessions, TransportFor};

/// The workspace a paired device's conn names: a `{kind: "peer", id}` conn
/// names the device, not a folder on it, so each client has one daemon per
/// device.
pub const DEVICE_WORKSPACE: &str = "device";

/// Dial, TLS, WebSocket upgrade and the peer hellos, all in.
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);

/// Bytes buffered between the link and the client, each way.
const PIPE: usize = 256 * 1024;

/// How much of the client's release copy one frame carries.
const COPY_CHUNK: usize = 1024 * 1024;

/// How often a client getting its copy for the device says it still is:
/// well inside the device's stall limit for an upload (30 s).
const FETCHING_EVERY: Duration = Duration::from_secs(5);

/// How long closing a finished link may take, and then how long its reader
/// may take to see the end, before it is stopped: a link that went silent
/// never answers either.
const CLOSE_WAIT: Duration = Duration::from_secs(2);

type PeerWs = tokio_tungstenite::WebSocketStream<tokio_rustls::client::TlsStream<tokio::net::TcpStream>>;

/// Starts `hut-server proxy` on a paired device for one workspace.
pub struct PeerTransport {
    app: tauri::AppHandle,
    peer_id: String,
    workspace: String,
    /// How long a reconnect's dial may take.
    reconnect_dial: Duration,
}

impl PeerTransport {
    /// A transport to the paired device `peer_id` (its id in our pairing
    /// store) for the workspace `workspace` on it.
    pub fn new(app: tauri::AppHandle, peer_id: String, workspace: String) -> Self {
        Self { app, peer_id, workspace, reconnect_dial: DIAL_TIMEOUT }
    }

    /// Fit a reconnect's dial into an attempt of `reconnect_timeout`: half
    /// of it at most, so a device that doesn't answer is reported as such
    /// before the attempt is given up on.
    pub fn with_reconnect_timeout(mut self, reconnect_timeout: Duration) -> Self {
        self.reconnect_dial = DIAL_TIMEOUT.min(reconnect_timeout / 2);
        self
    }

    /// The device's peer WebSocket, with the hellos exchanged: our
    /// certificate, exactly its fingerprint pinned, and the same peer
    /// protocol on both ends. Everything short of the device's hello is the
    /// device not answering, except a certificate that isn't the pinned
    /// one: that is someone else answering.
    async fn dial(&self, limit: Duration) -> Result<PeerWs, RemoteError> {
        use crate::peer::normalize_fingerprint as norm;
        let pairing = crate::peer::store::get(&self.peer_id).ok_or_else(|| {
            RemoteError::new(Stage::Connect, Kind::Fixable, Remedy::CopyDiagnostics)
                .with_status(ConnectStatus::Connecting)
                .with_detail(format!("{} is not a paired device", self.peer_id))
        })?;
        // mDNS first, as the authority on where a device is right now; then
        // the address it was paired at, which is all there is for a device
        // on a tailnet or a VPN, where multicast never arrives.
        let (ip, port) = crate::workspace::peer_addr_for_fingerprint(&self.app, &pairing.fingerprint)
            .or_else(|| pairing.address.as_deref().and_then(crate::peer::store::rpc_endpoint))
            .ok_or_else(|| offline_error("it isn't on the network, and has no address it was paired at"))?;
        let tls = crate::peer::route::client_tls(&pairing.fingerprint).map_err(|e| {
            RemoteError::new(Stage::Connect, Kind::Bug, Remedy::CopyDiagnostics).with_detail(format!("this device's TLS: {e}"))
        })?;
        let offline = |why: String| offline_error(&why);
        let dialed = tokio::time::timeout(limit, async {
            let tcp = tokio::net::TcpStream::connect((ip.as_str(), port))
                .await
                .map_err(|e| offline(format!("cannot reach {ip}:{port}: {e}")))?;
            let _ = tcp.set_nodelay(true);
            let name = rustls_pki_types::ServerName::try_from(crate::peer::tls::PEER_SERVER_NAME)
                .map_err(|e| offline(format!("bad peer server name: {e}")))?;
            let tls = tokio_rustls::TlsConnector::from(tls).connect(name, tcp).await.map_err(|e| {
                let why = format!("TLS with {ip}:{port} failed: {e}");
                if rejected_certificate(&e) {
                    identity_error(&self.peer_id, &format!("{ip}:{port}"), &why)
                } else {
                    offline(why)
                }
            })?;
            let presented = crate::peer::tls::presented_fingerprint(tls.get_ref().1).map_err(offline)?;
            let url = format!("ws://{}{}", crate::peer::tls::PEER_SERVER_NAME, crate::peer::route::PEER_WS_PATH);
            let (mut ws, _) = tokio_tungstenite::client_async(url, tls)
                .await
                .map_err(|e| offline(format!("the peer WebSocket was refused: {e}")))?;
            ws.send(Message::text(crate::peer::route::local_hello().map_err(offline)?.to_string()))
                .await
                .map_err(|e| offline(format!("the hello was not sent: {e}")))?;
            let greeting = loop {
                match ws.next().await {
                    Some(Ok(Message::Text(t))) => break Some(t.to_string()),
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    // A device that closes on our hello refused it.
                    _ => break None,
                }
            };
            Ok::<_, RemoteError>((ws, presented, greeting))
        })
        .await;
        let (ws, presented, greeting) = match dialed {
            Ok(Ok(dialed)) => dialed,
            Ok(Err(err)) => return Err(err),
            Err(_) => return Err(offline_error(&format!("no answer from {ip}:{port} within {} ms", limit.as_millis()))),
        };
        let handshake = |kind: Kind, detail: String| {
            RemoteError::new(Stage::Handshake, kind, Remedy::CopyDiagnostics)
                .with_status(ConnectStatus::Handshaking)
                .with_detail(detail)
        };
        // The cert is the identity; the hello is a claim about it.
        if norm(&presented) != norm(&pairing.fingerprint) {
            return Err(handshake(Kind::Bug, format!("{} authenticated as {presented}, not its pairing", self.peer_id)));
        }
        let Some(greeting) = greeting else {
            return Err(handshake(
                Kind::Fixable,
                "the device refused this device's hello: it is on a term.hut that can't serve this one — update the older machine".into(),
            ));
        };
        let hello: Value = serde_json::from_str(&greeting).unwrap_or(Value::Null);
        if hello["type"] != "hello" || hello["fingerprint"].as_str().map(norm) != Some(norm(&presented)) {
            return Err(handshake(Kind::Bug, format!("{} greeted as a different device, or not at all", self.peer_id)));
        }
        let theirs: PeerHello = serde_json::from_value(hello["hello"].clone())
            .map_err(|e| handshake(Kind::Bug, format!("the device's hello is unreadable: {e}")))?;
        negotiate(&PeerHello::local(), &theirs).map_err(|m| mismatch_error(&m))?;
        crate::peer::store::touch(&pairing.fingerprint);
        Ok(ws)
    }

    /// Ask for the workspace's server on a dialed link, and see its install
    /// through: report the device's stages, send our copy of the release
    /// when it asks, and hand over the link once its proxy runs.
    async fn start(&self, mut ws: PeerWs, reconnect: bool, status: &StatusSink) -> Result<Connection, RemoteError> {
        let manifest = load_manifest()?;
        let cached = {
            let manifest = manifest.clone();
            tokio::task::spawn_blocking(move || {
                Target::ALL.into_iter().filter(|t| cached_release(&manifest, *t).is_some()).map(Target::triple).collect()
            })
            .await
            .unwrap_or_else(|_| Vec::<&str>::new())
        };
        let request = json!({
            "type": "server",
            "workspace": self.workspace,
            "reconnect": reconnect,
            "manifest": manifest_json(&manifest),
            "cached": cached,
        });
        ws.send(Message::text(request.to_string())).await.map_err(|e| link_lost(&e.to_string()))?;
        // The link failing under our answer to a fetch: most likely the
        // device gave up and closed it, and its `error` saying why may still
        // be ahead of the close, so it is looked for before this is reported.
        let mut lost = None;
        loop {
            let next = match lost {
                None => ws.next().await,
                Some(_) => tokio::time::timeout(CLOSE_WAIT, ws.next()).await.unwrap_or(None),
            };
            let text = match next {
                Some(Ok(Message::Text(text))) => text,
                Some(Ok(Message::Close(_))) | None => {
                    return Err(lost.unwrap_or_else(|| link_lost("the device closed the link")))
                }
                Some(Err(e)) => return Err(lost.unwrap_or_else(|| link_lost(&e.to_string()))),
                Some(Ok(_)) => continue,
            };
            let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            match v["type"].as_str() {
                Some("status") => {
                    if let Ok(stage) = serde_json::from_value::<ConnectStatus>(v["status"].clone()) {
                        status.set(stage);
                    }
                }
                Some("fetch") if lost.is_none() => {
                    let target = Target::ALL.into_iter().find(|t| v["target"] == t.triple());
                    let id = v["id"].clone();
                    lost = send_copy(&mut ws, &manifest, id, target, v["cached"] == true).await.err();
                }
                Some("error") => {
                    return Err(serde_json::from_value(v["error"].clone()).unwrap_or_else(|_| {
                        RemoteError::new(Stage::Spawn, Kind::Bug, Remedy::CopyDiagnostics)
                            .with_detail(format!("the device's error is unreadable: {text}"))
                    }))
                }
                Some("ready") => return Ok(wire(ws, self.app.clone(), self.peer_id.clone())),
                _ => {}
            }
        }
    }
}

impl Transport for PeerTransport {
    /// Dial the device and start its proxy, fresh or `--reconnect`. The
    /// device verifies (and if need be installs) the client's version
    /// either way: checking a local file is cheap, and a reconnect then
    /// never runs a binary that changed since.
    fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        Box::pin(async move {
            status.set(ConnectStatus::Connecting);
            let limit = if reconnect { self.reconnect_dial } else { DIAL_TIMEOUT };
            let ws = self.dial(limit).await?;
            self.start(ws, reconnect, &status).await
        })
    }
}

/// How long a device may take to apply an anchors request once it has the
/// request.
const ANCHORS_WAIT: Duration = Duration::from_secs(10);

/// Apply `ops` (as the device's own `anchors_apply` takes them) to the
/// workspace list of the paired device `peer_id`, and answer with the
/// device's document (see the module comment). A device that can't be
/// reached is the error its session would report.
pub async fn apply_anchors(app: tauri::AppHandle, peer_id: String, ops: Value) -> Result<Value, String> {
    let device = PeerConn { id: peer_id.clone() }.host_label();
    let unreachable = |e: RemoteError| format!("{device}: {}", e.detail);
    let mut ws = PeerTransport::new(app, peer_id, DEVICE_WORKSPACE.to_string()).dial(DIAL_TIMEOUT).await.map_err(unreachable)?;
    anchors_exchange(&mut ws, &device, ops, ANCHORS_WAIT).await
}

/// The anchors request on a dialed link `ws` to `device`: send the ops, take
/// the device's answer within `wait`, and close the link.
async fn anchors_exchange<S>(ws: &mut S, device: &str, ops: Value, wait: Duration) -> Result<Value, String>
where
    S: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>>
        + futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error>
        + Unpin,
{
    let request = json!({ "type": "anchors_apply", "ops": ops });
    ws.send(Message::text(request.to_string())).await.map_err(|e| format!("{device}: the link dropped: {e}"))?;
    let answer = tokio::time::timeout(wait, async {
        while let Some(frame) = ws.next().await {
            match frame {
                Ok(Message::Text(text)) => {
                    if let Some(answer) = anchors_reply(&text) {
                        return Some(answer);
                    }
                }
                Ok(Message::Close(_)) | Err(_) => return None,
                Ok(_) => {}
            }
        }
        None
    })
    .await;
    let _ = tokio::time::timeout(CLOSE_WAIT, ws.close()).await;
    match answer {
        Ok(Some(answer)) => answer,
        // It may still have applied them: its next document says.
        Ok(None) => Err(format!("{device}: the link dropped before the device answered")),
        // A device on a build without this request takes it for an old
        // client's frame and never answers.
        Err(_) => Err(format!(
            "{device} didn't answer within {} s: it may be on a term.hut that can't change its workspaces for \
             another machine — update it",
            wait.as_secs()
        )),
    }
}

/// The device's answer to an anchors request (`peer::serve::anchors_answer`),
/// if `text` is one: its document, or its error.
pub(crate) fn anchors_reply(text: &str) -> Option<Result<Value, String>> {
    let v: Value = serde_json::from_str(text).ok()?;
    match v["type"].as_str()? {
        "anchors" => Some(Ok(v["doc"].clone())),
        "error" => Some(Err(v["error"].as_str().map_or_else(|| v["error"].to_string(), str::to_string))),
        _ => None,
    }
}

/// The manifest as the device parses it (`hut_proto::manifest::parse`).
fn manifest_json(manifest: &Manifest) -> Value {
    let assets: Vec<Value> = manifest
        .assets
        .iter()
        .map(|a| json!({ "target": a.target.triple(), "name": a.name, "sha256": a.sha256, "binary_sha256": a.binary_sha256 }))
        .collect();
    json!({ "version": manifest.version, "channel": manifest.channel.as_str(), "assets": assets })
}

/// Answer the device's fetch `id`: our verified copy of the release for
/// its `target` (from the server cache only, when `cached`; else downloaded
/// into it now), or why there is none, in the words `tried` records. The
/// device hears that we are fetching while we do, however long our own
/// download takes.
async fn send_copy(
    ws: &mut PeerWs,
    manifest: &Manifest,
    id: Value,
    target: Option<Target>,
    cached: bool,
) -> Result<(), RemoteError> {
    let lost = |e: tokio_tungstenite::tungstenite::Error| link_lost(&e.to_string());
    let answer = |kind: &str, extra: Value| {
        let mut v = json!({ "type": kind, "id": id });
        if let (Value::Object(v), Value::Object(extra)) = (&mut v, extra) {
            v.extend(extra);
        }
        Message::text(v.to_string())
    };
    let manifest = manifest.clone();
    let mut copy = tokio::task::spawn_blocking(move || {
        let target = target.ok_or("local download: the device named a target this build doesn't know")?;
        let path = if cached {
            cached_release(&manifest, target).ok_or("local cache: no verified copy")?
        } else {
            download_to_cache(&manifest, target)?
        };
        std::fs::read(&path).map_err(|e| format!("local download: {}: {e}", path.display()))
    });
    let mut working = tokio::time::interval(FETCHING_EVERY);
    let copy = loop {
        tokio::select! {
            done = &mut copy => break done.unwrap_or_else(|e| Err(format!("local download: {e}"))),
            _ = working.tick() => ws.send(answer("fetching", json!({}))).await.map_err(lost)?,
        }
    };
    match copy {
        Ok(bytes) => {
            ws.send(answer("sending", json!({}))).await.map_err(lost)?;
            for chunk in bytes.chunks(COPY_CHUNK) {
                ws.send(Message::binary(chunk.to_vec())).await.map_err(lost)?;
            }
            ws.send(answer("fetched", json!({}))).await.map_err(lost)
        }
        Err(why) => ws.send(answer("fetch_failed", json!({ "why": why }))).await.map_err(lost),
    }
}

/// The link dropped after the device answered, before its server ran.
fn link_lost(why: &str) -> RemoteError {
    RemoteError::new(Stage::Spawn, Kind::Transient, Remedy::Retry)
        .with_status(ConnectStatus::StartingProxy)
        .with_detail(format!("the link to the device dropped while its server was starting: {why}"))
}

/// The `Connection` over a link whose proxy runs. One task moves the
/// device's frames to the client (stdout to the stream, log lines to the
/// log, the exit status to `exit`, the device's document to the event bus);
/// another moves the client's bytes to the device, and closes the link once
/// the client drops the stream, which is how the device learns to stop the
/// proxy.
fn wire(ws: PeerWs, app: tauri::AppHandle, peer_id: String) -> Connection {
    let (mut sink, mut frames) = ws.split();
    let (stream, pipe) = tokio::io::duplex(PIPE);
    let (log, mut log_pipe) = tokio::io::duplex(PIPE);
    let (mut from_client, mut to_client) = tokio::io::split(pipe);
    let (exit_tx, exit_rx) = tokio::sync::oneshot::channel();

    let reader = tokio::spawn(async move {
        let mut exit = None;
        while let Some(Ok(frame)) = frames.next().await {
            match frame {
                Message::Binary(bytes) => {
                    if to_client.write_all(&bytes).await.is_err() {
                        break;
                    }
                }
                Message::Text(text) => {
                    let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                    match v["type"].as_str() {
                        // The log is best-effort: a client that stopped
                        // reading it must not stall the frames.
                        Some("log") => {
                            let line = format!("{}\n", v["line"].as_str().unwrap_or_default());
                            let _ = log_pipe.write_all(line.as_bytes()).await;
                        }
                        Some("exit") => exit = v["code"].as_i64().and_then(|c| i32::try_from(c).ok()),
                        Some("event") => {
                            let (event, payload) = (v["event"].as_str().unwrap_or_default(), v["payload"].clone());
                            if let Some((name, payload)) = crate::peer::relay::relay(&peer_id, event, payload) {
                                crate::web::emit_all(&app, &name, payload);
                            }
                        }
                        _ => {}
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        let _ = to_client.shutdown().await;
        drop(log_pipe);
        let _ = exit_tx.send(exit);
    });

    tokio::spawn(async move {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match from_client.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if sink.send(Message::binary(buf[..n].to_vec())).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = tokio::time::timeout(CLOSE_WAIT, sink.close()).await;
        // The device ends the link once its proxy stops; one that went
        // silent never does.
        let stop = reader.abort_handle();
        if tokio::time::timeout(CLOSE_WAIT, reader).await.is_err() {
            stop.abort();
        }
    });

    Connection {
        stream: Box::new(stream),
        log: Some(Box::new(log)),
        exit: Box::pin(async move { exit_rx.await.ok().flatten() }),
    }
}

/// The hut-server identifier the peer daemon runs a client's workspace
/// under: `peer-<clientFingerprintPrefix>/<workspace>`, where the prefix is
/// the one the peer's pairing id for that client carries.
pub fn peer_identifier(client_fingerprint: &str, workspace: &str) -> String {
    format!("{}/{workspace}", Pairing::new("", client_fingerprint, None).id)
}

/// The error a client reports when the paired device speaks another peer
/// protocol (a v1 device, E7.5): one that names the machine to update.
pub fn mismatch_error(mismatch: &Mismatch) -> RemoteError {
    RemoteError::new(Stage::Handshake, Kind::Fixable, Remedy::CopyDiagnostics)
        .with_status(ConnectStatus::Handshaking)
        .with_detail(mismatch.reason())
}

/// Whether a TLS connect failed because we refused the certificate the
/// other end presented (with pinning: it isn't the paired device's).
fn rejected_certificate(e: &std::io::Error) -> bool {
    e.get_ref()
        .and_then(|inner| inner.downcast_ref::<tokio_rustls::rustls::Error>())
        .is_some_and(|e| matches!(e, tokio_rustls::rustls::Error::InvalidCertificate(_)))
}

/// The error for a device's address answering with a certificate other
/// than the one paired: another machine has that address now, or the
/// device's identity changed. Retrying can't fix either, and the device may
/// well be awake, so it isn't "offline or asleep"; pairing again can.
/// `why` is what the TLS handshake said.
pub fn identity_error(peer_id: &str, addr: &str, why: &str) -> RemoteError {
    let device = crate::peer::store::get(peer_id).map_or_else(|| peer_id.to_string(), |p| p.display_name);
    RemoteError::new(Stage::Handshake, Kind::Fixable, Remedy::CopyDiagnostics)
        .with_status(ConnectStatus::Handshaking)
        .with_tried(vec![why.to_string()])
        .with_detail(format!(
            "{addr} answered with a certificate that isn't {device}'s paired one: another machine has that address, \
             or the device's identity changed — pair the device again"
        ))
}

/// The error for a paired device that can't be reached at all (asleep,
/// off, out of range): `why` is what the dial saw.
pub fn offline_error(why: &str) -> RemoteError {
    RemoteError::new(Stage::Connect, Kind::Transient, Remedy::Retry)
        .with_status(ConnectStatus::Connecting)
        .with_tried(vec![why.to_string()])
        .with_detail(format!("the device is offline or asleep ({why})"))
}

// ---- sessions --------------------------------------------------------------------

/// A paired device's conn: `{kind: "peer", id}`, `id` its pairing id here.
#[derive(Debug, Clone, PartialEq, Eq, Hash, serde::Deserialize)]
pub struct PeerConn {
    pub id: String,
}

impl SessionKey for PeerConn {
    fn conn_json(&self) -> Value {
        json!({ "kind": "peer", "id": self.id })
    }

    fn workspace(&self) -> String {
        format!("{}/{DEVICE_WORKSPACE}", self.id)
    }

    fn host_label(&self) -> String {
        crate::peer::store::get(&self.id).map_or_else(|| self.id.clone(), |p| p.display_name)
    }

    /// What a device may say here is `peer::relay`'s allowlist.
    fn relay_event(&self, name: &str, payload: Value) -> Option<(String, Value)> {
        crate::peer::relay::relay(&self.id, name, payload)
    }

    /// A `{kind: "peer", id}` conn with an id.
    fn from_conn(args: &Value) -> Option<Self> {
        let conn = args.get("conn")?;
        if conn.get("kind").and_then(Value::as_str) != Some("peer") {
            return None;
        }
        let id = conn.get("id").and_then(Value::as_str).filter(|id| !id.is_empty())?;
        Some(PeerConn { id: id.to_string() })
    }

    /// Everything hut-server serves, terminals included: a paired device
    /// has no SSH channel to keep them on (`hut_proto::caps::carrier`).
    fn served(cmd: &str) -> bool {
        use hut_proto::caps::{carrier, Carrier, ConnKind};
        carrier(cmd, ConnKind::Peer) == Carrier::Session
    }

    /// Nothing to set aside: the device verifies the binary on every
    /// connect, reinstalling a bad one, and falls back to our copy by
    /// itself when it can't download, so the Retry is the remedy.
    fn install_remedy(&self, _settings: &InstallSettings, _remedy: Remedy) {}
}

static SESSIONS: OnceLock<Sessions<PeerConn>> = OnceLock::new();

/// The paired devices' sessions, if anything has made them yet.
pub fn started_sessions() -> Option<&'static Sessions<PeerConn>> {
    SESSIONS.get()
}

/// Every paired device's session, made on first use: over `PeerTransport`,
/// with the chaos suite's timer hooks (`remote::session`), events to every
/// window.
pub fn sessions(app: &tauri::AppHandle) -> &'static Sessions<PeerConn> {
    SESSIONS.get_or_init(|| {
        let timing = crate::remote::session::timing_from_env();
        let dialer = app.clone();
        let transport_for: TransportFor<PeerConn> = Arc::new(move |conn: &PeerConn| {
            let transport = PeerTransport::new(dialer.clone(), conn.id.clone(), DEVICE_WORKSPACE.to_string())
                .with_reconnect_timeout(timing.reconnect_timeout);
            Arc::new(transport) as Arc<dyn Transport>
        });
        let events = app.clone();
        let emit: Emit = Arc::new(move |name: &str, payload: Value| crate::web::emit_all(&events, name, payload));
        Sessions::new(transport_for, emit).with_timing(timing)
    })
}

/// The Mac woke, or its network changed: every paired device's session
/// retries now, as the SSH workspaces' do (`remote::wake`).
pub fn on_wake(network_changed: bool) {
    if let Some(sessions) = SESSIONS.get() {
        if network_changed {
            sessions.on_network_change();
        } else {
            sessions.on_wake();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::peer::caps::{negotiate, PeerHello, LOCAL_CAPS};
    use crate::peer::store::Pairing;
    use hut_proto::{Kind, Remedy, Stage};

    const FP: &str = "AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89";

    /// T8.1: a paired device's session serves exactly what the cut-over's
    /// routing sends it (`hut_proto::caps::carrier`), its terminals and the
    /// companions included; nothing is left for `dispatch/1` to carry.
    #[test]
    fn a_device_session_serves_what_the_cut_over_routes_to_it() {
        use hut_proto::caps::{carrier, command_caps, Carrier, ConnKind, COMPANIONS};
        let names = command_caps().iter().map(|c| c.name).chain(COMPANIONS).chain(["cli_status", "no_such_command"]);
        for cmd in names {
            let want = carrier(cmd, ConnKind::Peer) == Carrier::Session;
            assert_eq!(<PeerConn as crate::remote::session::SessionKey>::served(cmd), want, "{cmd}");
        }
    }

    /// The client half of the identifier is the prefix the peer's pairing
    /// id for that client carries, so the daemon a client reaches is keyed
    /// by who it proved it is.
    #[test]
    fn the_identifier_is_the_clients_pairing_id_and_the_workspace() {
        let pairing_id = Pairing::new("laptop", FP, None).id;
        assert_eq!(peer_identifier(FP, "repo"), format!("{pairing_id}/repo"));
        assert!(peer_identifier(FP, "repo").starts_with("peer-"));
    }

    /// Two spellings of one fingerprint are one client; two clients never
    /// share a daemon, and neither do two workspaces of one client.
    #[test]
    fn identifiers_are_per_client_and_per_workspace() {
        assert_eq!(peer_identifier(FP, "ws"), peer_identifier(&FP.to_lowercase().replace(':', ""), "ws"));
        let other = FP.replacen("AB", "AC", 1);
        assert_ne!(peer_identifier(FP, "ws"), peer_identifier(&other, "ws"));
        assert_ne!(peer_identifier(FP, "one"), peer_identifier(FP, "two"));
    }

    /// E7.5: a device still on peer protocol 1 is reported as the machine to
    /// update, as a structured error the incident message can show.
    #[test]
    fn a_v1_device_is_a_fixable_handshake_error_naming_the_older_side() {
        let v1 = PeerHello { proto: 1, build: "26.8.54".into(), caps: LOCAL_CAPS.iter().map(|c| c.to_string()).collect() };
        let mismatch = negotiate(&PeerHello::local(), &v1).expect_err("a v1 device must not negotiate");
        let err = mismatch_error(&mismatch);
        assert_eq!((err.stage, err.kind), (Stage::Handshake, Kind::Fixable), "{err:?}");
        assert!(!err.retryable, "retrying unchanged can't fix a version skew: {err:?}");
        assert!(err.detail.contains("26.8.54"), "names the device's build: {err:?}");
        assert!(err.detail.contains("update"), "says what to do: {err:?}");
    }

    /// The two ends of an in-memory websocket link: ours (the client's) and
    /// the device's.
    async fn link() -> (
        tokio_tungstenite::WebSocketStream<tokio::io::DuplexStream>,
        tokio_tungstenite::WebSocketStream<tokio::io::DuplexStream>,
    ) {
        use tokio_tungstenite::tungstenite::protocol::Role;
        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        let ours = tokio_tungstenite::WebSocketStream::from_raw_socket(ours, Role::Client, None).await;
        let theirs = tokio_tungstenite::WebSocketStream::from_raw_socket(theirs, Role::Server, None).await;
        (ours, theirs)
    }

    /// The device's first frame: what the client asked it to apply.
    async fn read_request(device: &mut tokio_tungstenite::WebSocketStream<tokio::io::DuplexStream>) -> Value {
        loop {
            match device.next().await {
                Some(Ok(Message::Text(text))) => return serde_json::from_str(&text).unwrap(),
                Some(Ok(_)) => continue,
                other => panic!("the device got no request: {other:?}"),
            }
        }
    }

    const OPS: &str = r#"[{"op":"upsert","anchor":{"id":"a","path":"/srv/a"}}]"#;

    /// The device is asked with one `anchors_apply` frame carrying the ops,
    /// and its `anchors` answer is the document, its `error` answer the error.
    #[tokio::test]
    async fn an_anchors_request_answers_with_the_devices_document_or_its_error() {
        let ops: Value = serde_json::from_str(OPS).unwrap();
        for (answer, want) in [
            (json!({ "type": "anchors", "doc": { "anchors": [], "rev": 4 } }), Ok(json!({ "anchors": [], "rev": 4 }))),
            (json!({ "type": "error", "error": "no such folder" }), Err("no such folder".to_string())),
        ] {
            let (mut ours, mut device) = link().await;
            let asked = tokio::spawn(async move {
                let request = read_request(&mut device).await;
                device.send(Message::text(answer.to_string())).await.unwrap();
                let _ = device.next().await;
                request
            });
            let got = anchors_exchange(&mut ours, "studio", ops.clone(), Duration::from_secs(5)).await;
            assert_eq!(got, want);
            assert_eq!(asked.await.unwrap(), json!({ "type": "anchors_apply", "ops": ops }));
        }
    }

    /// Failure path: a device on a build without this request reads it as an
    /// old client's frame and never answers. The client gives up after its
    /// wait and says to update the device.
    #[tokio::test]
    async fn a_device_that_never_answers_is_told_to_update() {
        let (mut ours, mut device) = link().await;
        let silent = tokio::spawn(async move {
            read_request(&mut device).await;
            // Holds the link open, answering nothing, until the client closes it.
            while let Some(Ok(frame)) = device.next().await {
                if matches!(frame, Message::Close(_)) {
                    break;
                }
            }
        });
        let err = anchors_exchange(&mut ours, "studio", serde_json::from_str(OPS).unwrap(), Duration::from_millis(300))
            .await
            .expect_err("no answer is an error");
        assert!(err.starts_with("studio"), "names the device: {err}");
        assert!(err.contains("update it"), "says what to do: {err}");
        let _ = silent.await;
    }

    /// Failure path: a link that drops before the device answers is reported
    /// as such, not as a device that needs updating (it may have applied the
    /// ops; its next document says).
    #[tokio::test]
    async fn a_link_that_drops_before_the_answer_says_so() {
        let (mut ours, mut device) = link().await;
        let closing = tokio::spawn(async move {
            read_request(&mut device).await;
            device.close(None).await.unwrap();
        });
        let err = anchors_exchange(&mut ours, "studio", serde_json::from_str(OPS).unwrap(), Duration::from_secs(5))
            .await
            .expect_err("a dropped link is an error");
        assert_eq!(err, "studio: the link dropped before the device answered");
        closing.await.unwrap();
    }

    /// A device that doesn't answer is one plain, retryable sentence, not a
    /// stack of transport errors.
    #[test]
    fn an_unreachable_device_is_transient_and_says_offline_or_asleep() {
        let err = offline_error("cannot reach 10.0.0.9:6769: Connection refused");
        assert_eq!((err.stage, err.kind, err.remedy), (Stage::Connect, Kind::Transient, Remedy::Retry), "{err:?}");
        assert!(err.retryable);
        assert!(err.detail.contains("the device is offline or asleep"), "{err:?}");
        assert!(err.tried.len() <= 1, "one reason, not a stack: {err:?}");
    }
}
