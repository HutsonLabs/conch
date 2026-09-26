// Framing: a u32 little-endian byte length, then that many bytes of protobuf
// `Envelope` — Zed's `write_message`/`read_message_raw` layout exactly.
//
// The one addition is a length cap. Zed trusts the length prefix and resizes
// its buffer to it; a corrupt or hostile prefix (the peer transport lets
// another device write to us) must not make us allocate 4 GiB, so the decoder
// rejects an oversize length from the header alone, before buffering any body.

use prost::Message;

use crate::Envelope;

/// Bytes in the length prefix.
const HEADER_LEN: usize = 4;

/// Largest encoded `Envelope` either side will send or accept.
pub const MAX_FRAME_LEN: usize = 64 * 1024 * 1024;

/// Why a frame could not be encoded or decoded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodecError {
    /// The length prefix (or the message being encoded) exceeds `MAX_FRAME_LEN`.
    Oversize { len: usize, max: usize },
    /// The body was not a valid `Envelope`.
    Decode(String),
}

/// Encode `env` as one frame: length prefix plus body.
pub fn encode_frame(env: &Envelope) -> Result<Vec<u8>, CodecError> {
    let len = env.encoded_len();
    if len > MAX_FRAME_LEN {
        return Err(CodecError::Oversize { len, max: MAX_FRAME_LEN });
    }
    let mut frame = Vec::with_capacity(HEADER_LEN + len);
    frame.extend_from_slice(&(len as u32).to_le_bytes());
    env.encode(&mut frame).expect("a Vec grows to fit");
    Ok(frame)
}

/// Incremental frame reader: transports push whatever bytes a read returned
/// and pull out complete envelopes, so a frame split across any number of
/// reads (or many frames in one read) decodes the same.
///
/// The buffer only ever holds bytes that actually arrived; the claimed body
/// length is never reserved up front.
#[derive(Debug, Default)]
pub struct FrameDecoder {
    buf: Vec<u8>,
}

impl FrameDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Buffer bytes from the transport.
    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    /// The next complete envelope, `Ok(None)` if more bytes are needed.
    ///
    /// An oversize length leaves the stream unusable (there is no way to find
    /// the next frame boundary), so it is reported again on every call. A
    /// body that fails to decode is consumed first, because its length was
    /// still a valid frame boundary.
    pub fn next_frame(&mut self) -> Result<Option<Envelope>, CodecError> {
        let Some(header) = self.buf.get(..HEADER_LEN) else {
            return Ok(None);
        };
        let len = u32::from_le_bytes(header.try_into().expect("4 bytes")) as usize;
        if len > MAX_FRAME_LEN {
            return Err(CodecError::Oversize { len, max: MAX_FRAME_LEN });
        }
        let end = HEADER_LEN + len;
        if self.buf.len() < end {
            return Ok(None);
        }
        let decoded = Envelope::decode(&self.buf[HEADER_LEN..end]);
        self.buf.drain(..end);
        decoded.map(Some).map_err(|e| CodecError::Decode(e.to_string()))
    }
}
