// Framing: a u32 little-endian byte length, then that many bytes of protobuf
// `Envelope` — Zed's `write_message`/`read_message_raw` layout exactly.
//
// The one addition is a length cap. Zed trusts the length prefix and resizes
// its buffer to it; a corrupt or hostile prefix (the peer transport lets
// another device write to us) must not make us allocate 4 GiB, so the decoder
// rejects an oversize length from the header alone, before buffering any body.

use crate::Envelope;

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
    let _ = env;
    todo!("A1.1")
}

/// Incremental frame reader: transports push whatever bytes a read returned
/// and pull out complete envelopes, so a frame split across any number of
/// reads (or many frames in one read) decodes the same.
#[derive(Debug, Default)]
pub struct FrameDecoder {}

impl FrameDecoder {
    pub fn new() -> Self {
        todo!("A1.1")
    }

    /// Buffer bytes from the transport.
    pub fn push(&mut self, bytes: &[u8]) {
        let _ = bytes;
        todo!("A1.1")
    }

    /// The next complete envelope, `Ok(None)` if more bytes are needed.
    pub fn next_frame(&mut self) -> Result<Option<Envelope>, CodecError> {
        todo!("A1.1")
    }
}
