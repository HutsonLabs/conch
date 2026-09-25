// The one message type on the wire, with Zed's field set
// (zed-industries/zed `crates/proto/proto/zed.proto`, `Envelope`): a sender-
// assigned `id`, the `id` this message answers (`responding_to`), the highest
// id the sender has received (`ack_id`, piggybacked on every send so the peer
// can trim its replay buffer), and a `payload` oneof.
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
    #[prost(oneof = "Payload", tags = "4, 5, 6, 7, 8, 9, 10")]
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
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct Ack {}

#[derive(Clone, PartialEq, prost::Message)]
pub struct Ping {}

#[derive(Clone, PartialEq, prost::Message)]
pub struct FlushBufferedMessages {}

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

    /// The structured error, if one was sent and it decodes.
    pub fn remote(&self) -> Option<RemoteError> {
        serde_json::from_slice(&self.remote_error).ok()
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
