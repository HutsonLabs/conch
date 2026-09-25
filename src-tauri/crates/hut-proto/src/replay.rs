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
//
// Pushed events are the exception to "replay everything". A server with no
// client attached keeps producing them (a build's watch events, a shell's
// output), so their bytes are budgeted: `trim_events` drops the oldest
// buffered events until they fit, never a response, and counts what it
// dropped for the next resync to report. Dropping leaves holes in the ids,
// and a receiver treats a hole as a lost frame, so `flush` renumbers what it
// resends consecutively from the peer's ack.

use std::collections::VecDeque;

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
pub struct ReplayBuffer {
    capacity: usize,
    /// Sent but unacknowledged, oldest (lowest id) first.
    unacked: VecDeque<Envelope>,
    /// The id the next outgoing envelope gets.
    next_id: u32,
    max_received: u32,
}

impl ReplayBuffer {
    /// A buffer holding at most `capacity` unacknowledged envelopes.
    pub fn new(capacity: usize) -> Self {
        Self { capacity, unacked: VecDeque::new(), next_id: 1, max_received: 0 }
    }

    /// Stamp an outgoing envelope (next id, `ack_id = max_received`), buffer a
    /// copy, and return the stamped envelope to put on the wire. A refused
    /// send consumes no id, so the peer never sees a gap.
    pub fn send(&mut self, mut env: Envelope) -> Result<Envelope, Overflow> {
        if self.unacked.len() >= self.capacity {
            return Err(Overflow);
        }
        env.id = self.next_id;
        env.ack_id = Some(self.max_received);
        self.next_id += 1;
        self.unacked.push_back(env.clone());
        Ok(env)
    }

    /// Account for an incoming envelope: trim by its `ack_id`, then decide
    /// whether it is new. A duplicate's `ack_id` still counts: it is the
    /// peer's current watermark, whatever the envelope it rides on.
    pub fn receive(&mut self, env: &Envelope) -> Receipt {
        if let Some(ack) = env.ack_id {
            while self.unacked.front().is_some_and(|e| e.id <= ack) {
                self.unacked.pop_front();
            }
        }
        if env.id <= self.max_received {
            return Receipt::Duplicate;
        }
        self.max_received = env.id;
        Receipt::Deliver
    }

    /// Everything still unacknowledged, oldest first, restamped with the
    /// current `ack_id` — what to resend after `FlushBufferedMessages`.
    pub fn flush(&self) -> Vec<Envelope> {
        self.unacked
            .iter()
            .map(|e| Envelope { ack_id: Some(self.max_received), ..e.clone() })
            .collect()
    }

    /// Highest incoming id delivered so far (0 before any).
    pub fn max_received(&self) -> u32 {
        self.max_received
    }

    /// Number of buffered, unacknowledged envelopes.
    pub fn len(&self) -> usize {
        self.unacked.len()
    }

    pub fn is_empty(&self) -> bool {
        self.unacked.is_empty()
    }

    /// Encoded bytes of the buffered, unacknowledged `Event` envelopes.
    pub fn event_bytes(&self) -> usize {
        todo!("ReplayBuffer::event_bytes")
    }

    /// Drop the oldest buffered events until [`Self::event_bytes`] is at
    /// most `budget`, counting each one lost. Nothing but events is ever
    /// dropped.
    pub fn trim_events(&mut self, budget: usize) {
        todo!("ReplayBuffer::trim_events({budget})")
    }

    /// Events dropped by [`Self::trim_events`] since the last call; resets
    /// the count.
    pub fn take_lost_events(&mut self) -> u64 {
        todo!("ReplayBuffer::take_lost_events")
    }
}
