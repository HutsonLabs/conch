// Seq/ack replay buffer: Zed's exactly-once delivery across a reconnect
// (zed `crates/remote/src/protocol.rs` + `ChannelClient`).
//
// Every outgoing envelope gets the next id and `ack_id = max_received`, and a
// copy stays buffered until the peer acknowledges it. Each incoming envelope's
// `ack_id` trims our buffer up to that id; an incoming id at or below
// `max_received` is a resend we already handled and is dropped. After a
// reconnect, `FlushBufferedMessages` makes both sides resend what is still
// buffered, in order. The buffer is bounded: overflowing it means the link has
// been gone too long to replay, and the session must start fresh.

use crate::Envelope;

/// What to do with an incoming envelope.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Receipt {
    /// New: hand it to the application.
    Deliver,
    /// Already seen (`id <= max_received`): drop it.
    Duplicate,
}

/// The buffer is full of unacknowledged envelopes; replay is impossible and
/// the session has to be re-established from scratch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Overflow;

/// One side's send buffer and receive watermark.
#[derive(Debug)]
pub struct ReplayBuffer {}

impl ReplayBuffer {
    /// A buffer holding at most `capacity` unacknowledged envelopes.
    pub fn new(capacity: usize) -> Self {
        let _ = capacity;
        todo!("A1.2")
    }

    /// Stamp an outgoing envelope (next id, `ack_id = max_received`), buffer a
    /// copy, and return the stamped envelope to put on the wire.
    pub fn send(&mut self, env: Envelope) -> Result<Envelope, Overflow> {
        let _ = env;
        todo!("A1.2")
    }

    /// Account for an incoming envelope: trim by its `ack_id`, then decide
    /// whether it is new.
    pub fn receive(&mut self, env: &Envelope) -> Receipt {
        let _ = env;
        todo!("A1.2")
    }

    /// Everything still unacknowledged, oldest first, restamped with the
    /// current `ack_id` — what to resend after `FlushBufferedMessages`.
    pub fn flush(&self) -> Vec<Envelope> {
        todo!("A1.2")
    }

    /// Highest incoming id delivered so far (0 before any).
    pub fn max_received(&self) -> u32 {
        todo!("A1.2")
    }

    /// Number of buffered, unacknowledged envelopes.
    pub fn len(&self) -> usize {
        todo!("A1.2")
    }

    pub fn is_empty(&self) -> bool {
        todo!("A1.2")
    }
}
