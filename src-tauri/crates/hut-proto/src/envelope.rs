// The one message type on the wire, with Zed's field set
// (zed-industries/zed `crates/proto/proto/zed.proto`, `Envelope`): a sender-
// assigned `id`, the `id` this message answers (`responding_to`), the highest
// id the sender has received (`ack_id`, piggybacked on every send so the peer
// can trim its replay buffer), and a `payload` oneof.
//
// One payload is ours, not Zed's: `Event`, what the server says without
// being asked (a watcher's change, a language server's diagnostics, a
// shell's output). It carries the app's own event name and JSON payload
// (`fs://changed`, `lsp://diagnostics`, `pty://output/<term_id>`,
// `git://status`, …), so the client re-emits it to the frontend verbatim.
//
// Hand-written prost structs, not generated code: the build has no protoc.

use crate::error::RemoteError;

/// A framed protocol message. Ids start at 1; 0 never names a real message,
/// so `ack_id = 0` means "nothing received yet".
#[derive(Clone, PartialEq, prost::Message)]
pub struct Envelope {
    #[prost(uint32, tag = "1")]
    pub id: u32,
    #[prost(uint32, optional, tag = "2")]
    pub responding_to: Option<u32>,
    #[prost(uint32, optional, tag = "266")]
    pub ack_id: Option<u32>,
    #[prost(oneof = "Payload", tags = "4, 5, 6, 7, 8, 9, 10, 11")]
    pub payload: Option<Payload>,
}

/// What an envelope carries.
#[derive(Clone, PartialEq, prost::Oneof)]
pub enum Payload {
    /// Capability and version negotiation; the first message each way.
    #[prost(message, tag = "4")]
    Hello(crate::hello::Hello),
    /// Reply to `FlushBufferedMessages` (and any request with no body).
    #[prost(message, tag = "5")]
    Ack(Ack),
    /// A request failed on the far side.
    #[prost(message, tag = "6")]
    Error(ErrorPayload),
    /// Heartbeat probe; answered with `Ack`.
    #[prost(message, tag = "7")]
    Ping(Ping),
    /// Sent by the client first thing after a reconnect: both sides resend
    /// every unacknowledged envelope.
    #[prost(message, tag = "8")]
    FlushBufferedMessages(FlushBufferedMessages),
    /// A dispatch command: name plus its JSON args.
    #[prost(message, tag = "9")]
    Request(Request),
    /// A dispatch command's JSON result.
    #[prost(message, tag = "10")]
    Response(Response),
    /// Something the server pushes unasked, under the app's event name.
    #[prost(message, tag = "11")]
    Event(Event),
}

/// The reply to `Ping`, to a request with no body, and to
/// `FlushBufferedMessages`. On the flush's reply, `lost_events` counts the
/// events the server dropped since the previous resync because they
/// outgrew its replay budget while no client was attached (responses are
/// never dropped), so the client knows to refresh what they would have
/// told it. An empty `Ack` encodes to nothing, as it always did.
#[derive(Clone, PartialEq, prost::Message)]
pub struct Ack {
    #[prost(uint64, tag = "1")]
    pub lost_events: u64,
    /// Set only on a flush's refusal: the session of the daemon the client
    /// reached, which is not the one it named (see `FlushBufferedMessages`).
    #[prost(string, tag = "2")]
    pub session: String,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct Ping {}

/// A resume. `session` is the daemon session the client means (the server
/// `Hello`'s `session`); a daemon whose own differs (another daemon now
/// holds the identifier) refuses: it answers with an out-of-sequence `Ack`
/// (id 0) carrying its own session, applies nothing, and closes the
/// connection. Empty names no session and is never refused.
#[derive(Clone, PartialEq, prost::Message)]
pub struct FlushBufferedMessages {
    #[prost(string, tag = "1")]
    pub session: String,
}

/// Why a request failed. `message` is the text the frontend shows (and, for
/// a command, exactly what the local arm's error string would be: the UI
/// keys on prefixes like `exists:` and `conflict:`). `remote_error` is the
/// same failure as a JSON-encoded [`RemoteError`], which callers match on;
/// it is empty only for failures that predate the structured type.
#[derive(Clone, PartialEq, prost::Message)]
pub struct ErrorPayload {
    #[prost(string, tag = "1")]
    pub message: String,
    #[prost(bytes = "vec", tag = "2")]
    pub remote_error: Vec<u8>,
}

impl ErrorPayload {
    /// The payload for `error`: its `detail` as the message, the whole
    /// error in `remote_error`.
    pub fn from_remote(error: &RemoteError) -> Self {
        let remote_error = serde_json::to_vec(error).expect("RemoteError is plain data and always serializes");
        Self { message: error.detail.clone(), remote_error }
    }

    /// The structured error, if one was sent and it decodes. A remedy this
    /// build doesn't know (a newer peer's) reads as `CopyDiagnostics`, the
    /// one every incident offers anyway, rather than losing the stage, kind
    /// and detail with it.
    pub fn remote(&self) -> Option<RemoteError> {
        if let Ok(error) = serde_json::from_slice(&self.remote_error) {
            return Some(error);
        }
        let mut value: serde_json::Value = serde_json::from_slice(&self.remote_error).ok()?;
        let remedy = value.get_mut("remedy").filter(|r| r.is_string())?;
        *remedy = serde_json::Value::from("copy_diagnostics");
        serde_json::from_value(value).ok()
    }
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct Request {
    #[prost(string, tag = "1")]
    pub cmd: String,
    /// The command's args object, JSON-encoded.
    #[prost(bytes = "vec", tag = "2")]
    pub args: Vec<u8>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct Response {
    /// The command's result, JSON-encoded.
    #[prost(bytes = "vec", tag = "1")]
    pub result: Vec<u8>,
}

/// A pushed event: the app's event name and its JSON payload.
#[derive(Clone, PartialEq, prost::Message)]
pub struct Event {
    #[prost(string, tag = "1")]
    pub name: String,
    /// The event's payload, JSON-encoded.
    #[prost(bytes = "vec", tag = "2")]
    pub payload: Vec<u8>,
}

impl Event {
    /// The event `name` with `payload` encoded.
    pub fn new(name: &str, payload: &serde_json::Value) -> Self {
        let payload = serde_json::to_vec(payload).expect("a JSON value always serializes");
        Self { name: name.to_string(), payload }
    }

    /// The payload decoded, or `None` when it isn't JSON.
    pub fn json(&self) -> Option<serde_json::Value> {
        serde_json::from_slice(&self.payload).ok()
    }
}
