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

use prost::Message;

use crate::envelope::Payload;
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
    /// The highest `ack_id` the peer has sent: everything up to it arrived,
    /// so a resend is numbered on from here.
    acked: u32,
    /// Encoded bytes of the `Event` envelopes in `unacked`.
    event_bytes: usize,
    /// Events `trim_events` dropped since `take_lost_events` last asked.
    lost_events: u64,
}

impl ReplayBuffer {
    /// A buffer holding at most `capacity` unacknowledged envelopes.
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity,
            unacked: VecDeque::new(),
            next_id: 1,
            max_received: 0,
            acked: 0,
            event_bytes: 0,
            lost_events: 0,
        }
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
        self.event_bytes += event_len(&env);
        self.unacked.push_back(env.clone());
        Ok(env)
    }

    /// Account for an incoming envelope: trim by its `ack_id`, then decide
    /// whether it is new. A duplicate's `ack_id` still counts: it is the
    /// peer's current watermark, whatever the envelope it rides on.
    pub fn receive(&mut self, env: &Envelope) -> Receipt {
        if let Some(ack) = env.ack_id {
            self.acked = self.acked.max(ack);
            while self.unacked.front().is_some_and(|e| e.id <= ack) {
                if let Some(e) = self.unacked.pop_front() {
                    self.event_bytes -= event_len(&e);
                }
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
    ///
    /// The resend is numbered consecutively from the peer's ack, and the
    /// next send carries on after it, so ids a trim dropped leave no hole.
    /// With nothing trimmed the ids are already consecutive from there and
    /// keep their numbers. The buffered copies are restamped too: they are
    /// what the peer now holds under those ids, and what a later ack trims.
    pub fn flush(&mut self) -> Vec<Envelope> {
        let mut id = self.acked;
        for e in self.unacked.iter_mut() {
            id += 1;
            e.id = id;
            e.ack_id = Some(self.max_received);
        }
        self.next_id = id + 1;
        self.event_bytes = self.unacked.iter().map(event_len).sum();
        self.unacked.iter().cloned().collect()
    }

    /// [`Self::flush`], with `first` buffered ahead of everything
    /// unacknowledged, so it takes the first id of the resend and goes out
    /// before it. The server answers a `FlushBufferedMessages` this way: its
    /// `Ack` reaches the client at once instead of behind a resend that may
    /// take longer than the client waits (a large reply on a slow link), and
    /// the ids still run on consecutively from the peer's ack. Like
    /// [`Self::send`] it is buffered until acknowledged; unlike it, the
    /// capacity is not checked, as the resend has to happen regardless.
    pub fn flush_with_first(&mut self, first: Envelope) -> Vec<Envelope> {
        self.unacked.push_front(first);
        self.flush()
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
        self.event_bytes
    }

    /// Drop the oldest buffered events until [`Self::event_bytes`] is at
    /// most `budget`, counting each one lost. Nothing but events is ever
    /// dropped.
    pub fn trim_events(&mut self, budget: usize) {
        while self.event_bytes > budget {
            let Some(oldest) = self.unacked.iter().position(is_event) else { break };
            if let Some(e) = self.unacked.remove(oldest) {
                self.event_bytes -= event_len(&e);
                self.lost_events += 1;
            }
        }
    }

    /// Events dropped by [`Self::trim_events`] since the last call; resets
    /// the count.
    pub fn take_lost_events(&mut self) -> u64 {
        std::mem::take(&mut self.lost_events)
    }
}

fn is_event(env: &Envelope) -> bool {
    matches!(env.payload, Some(Payload::Event(_)))
}

/// What `env` adds to the event budget: its encoded length if it is an
/// event, else nothing.
fn event_len(env: &Envelope) -> usize {
    if is_event(env) {
        env.encoded_len()
    } else {
        0
    }
}
