// Per-terminal output replay ring for serve-web clients.
//
// A browser's WebSocket can drop (network blip, laptop lid) while its shell
// stays alive through the ownership grace period; every pty byte emitted in
// that gap used to be permanently lost. This module buffers the tail of each
// *web-owned* terminal's output — GUI-only terminals never touch it — keyed
// by a monotonically increasing byte-offset sequence, so a reconnecting
// client can ask "give me everything from seq N" (`pty_replay`) and know
// deterministically whether it got a gapless catch-up or must repaint from
// the buffered tail (`truncated`).
//
// Memory bound: at most RING_MAX_BYTES of payload per web-owned terminal
// (plus per-chunk overhead), dropped when the terminal is released and
// cleared (sequence preserved) when its shell is respawned.

use hut_core::sync::LockExt;
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

use base64::Engine;
use serde_json::{json, Value};

/// Per-terminal cap on buffered output bytes (~a screenful of scrollback).
pub const RING_MAX_BYTES: usize = 1024 * 1024; // 1 MiB

struct Ring {
    // (seq of first byte, chunk) — chunks arrive from the pty reader whole
    // (≤8 KiB) and are evicted whole from the front.
    chunks: VecDeque<(u64, Vec<u8>)>,
    /// Seq of the first buffered byte (bytes before this are gone for good).
    start_seq: u64,
    /// Seq just past the last buffered byte.
    next_seq: u64,
    /// Total payload bytes currently buffered.
    bytes: usize,
    /// Spawn generation the buffered bytes belong to. A replaced shell's
    /// reader can drain for a while after the respawn; its old-gen chunks
    /// must never enter (or survive in) the ring.
    gen: u64,
}

impl Ring {
    /// Enter generation `gen`: drop the old shell's bytes but keep the
    /// sequence counting, so a client holding an old cursor reads the
    /// situation as `truncated`, never as "nothing happened".
    fn bump_gen(&mut self, gen: u64) {
        self.chunks.clear();
        self.bytes = 0;
        self.start_seq = self.next_seq;
        self.gen = gen;
    }
}

static RINGS: Mutex<Option<HashMap<String, Ring>>> = Mutex::new(None);

fn with_rings<R>(f: impl FnOnce(&mut HashMap<String, Ring>) -> R) -> R {
    let mut g = RINGS.lock_unpoisoned();
    f(g.get_or_insert_with(HashMap::new))
}

/// What a reconnecting client gets back for `replay(term, from_seq)`.
pub struct Replay {
    /// Sequence of the first byte in `bytes` (== `from_seq` unless truncated).
    pub seq: u64,
    /// Sequence just past the last buffered byte (the client's new cursor).
    pub next_seq: u64,
    /// True when `from_seq` fell off the ring: the gap is not fully
    /// recoverable and the client must reset + repaint from `bytes`.
    pub truncated: bool,
    /// Spawn generation the bytes belong to; a client holding a newer
    /// generation must discard the reply instead of painting a dead shell.
    pub gen: u64,
    pub bytes: Vec<u8>,
}

/// Append one output chunk of spawn generation `gen` to `term`'s ring,
/// returning the sequence number of its first byte (what the live WS frame
/// carries as `seq`). A chunk older than the ring's generation — a replaced
/// shell's reader still draining — is refused (None) so dead-shell bytes can
/// neither occupy sequence space nor come back out of `replay`. A newer
/// generation clears the buffered bytes (sequence keeps counting).
pub fn record(term: &str, gen: u64, data: &[u8]) -> Option<u64> {
    with_rings(|rings| {
        let ring = rings.entry(term.to_string()).or_insert_with(|| Ring {
            chunks: VecDeque::new(),
            start_seq: 0,
            next_seq: 0,
            bytes: 0,
            gen,
        });
        if gen < ring.gen {
            // Dead shell still draining: refuse the chunk — it must neither
            // occupy sequence space nor ever come back out of replay().
            return None;
        }
        if gen > ring.gen {
            ring.bump_gen(gen);
        }
        let seq = ring.next_seq;
        ring.chunks.push_back((seq, data.to_vec()));
        ring.bytes += data.len();
        ring.next_seq += data.len() as u64;
        // Evict whole chunks from the front until back under the cap. An
        // oversized single chunk is kept (the ring would otherwise be empty);
        // the pty reader never produces one (8 KiB reads).
        while ring.bytes > RING_MAX_BYTES && ring.chunks.len() > 1 {
            if let Some((_, old)) = ring.chunks.pop_front() {
                ring.bytes -= old.len();
            }
        }
        ring.start_seq = ring.chunks.front().map_or(ring.next_seq, |(s, _)| *s);
        Some(seq)
    })
}

/// Buffered output from `from_seq` on. None if the terminal has no ring.
pub fn replay(term: &str, from_seq: u64) -> Option<Replay> {
    with_rings(|rings| {
        let ring = rings.get(term)?;
        // A cursor at (or somehow past) the head: nothing missed.
        if from_seq >= ring.next_seq {
            return Some(Replay {
                seq: ring.next_seq.min(from_seq),
                next_seq: ring.next_seq,
                truncated: false,
                gen: ring.gen,
                bytes: Vec::new(),
            });
        }
        let truncated = from_seq < ring.start_seq;
        let mut start = from_seq.max(ring.start_seq);
        let mut bytes = Vec::with_capacity((ring.next_seq - start) as usize);
        for (cseq, data) in &ring.chunks {
            let cend = cseq + data.len() as u64;
            if cend <= start {
                continue;
            }
            let skip = start.saturating_sub(*cseq) as usize;
            bytes.extend_from_slice(&data[skip..]);
        }
        if truncated {
            // The eviction cut lands at an arbitrary chunk boundary — possibly
            // mid-escape-sequence or mid-rune; don't start the repaint there.
            let cut = safe_boundary(&bytes);
            bytes.drain(..cut);
            start += cut as u64;
        }
        Some(Replay { seq: start, next_seq: ring.next_seq, truncated, gen: ring.gen, bytes })
    })
}

/// First escape-safe repaint offset within a truncated tail. Heuristic: start
/// at the first ESC byte (a fresh escape sequence begins there) or just past
/// the first newline, whichever comes first in the stream — either point also
/// can't be the middle of a split UTF-8 rune. A tail containing neither is
/// kept whole: a possible one-time artifact beats repainting nothing.
fn safe_boundary(bytes: &[u8]) -> usize {
    for (i, &b) in bytes.iter().enumerate() {
        if b == 0x1b {
            return i;
        }
        if b == b'\n' {
            return i + 1;
        }
    }
    0
}

/// Shell respawned under the same id (`pty_spawn` reports the new spawn
/// generation): the old shell's bytes are no longer meaningful, but the
/// sequence must keep counting so a client holding an old cursor reads the
/// situation as `truncated`, never as "nothing happened".
pub fn advance_gen(term: &str, gen: u64) {
    with_rings(|rings| {
        if let Some(ring) = rings.get_mut(term) {
            if gen > ring.gen {
                ring.bump_gen(gen);
            }
        }
    });
}

/// Terminal gone for good (killed or grace-reaped): free its ring.
pub fn drop_ring(term: &str) {
    with_rings(|rings| {
        rings.remove(term);
    });
}

/// JSON shape for the `pty_replay` bridge command. Null when no ring exists;
/// bytes ride base64 (a browser client has no raw-bytes IPC channel).
pub fn replay_json(term: &str, from_seq: u64) -> Value {
    match replay(term, from_seq) {
        None => Value::Null,
        Some(r) => json!({
            "seq": r.seq,
            "nextSeq": r.next_seq,
            "truncated": r.truncated,
            "gen": r.gen,
            "b64": base64::engine::general_purpose::STANDARD.encode(r.bytes),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sequence_numbers_are_contiguous_byte_offsets() {
        let term = "ring-seq-continuity";
        drop_ring(term);
        assert_eq!(record(term, 1, b"hello"), Some(0), "first chunk starts at seq 0");
        assert_eq!(record(term, 1, b" world"), Some(5), "second chunk starts where the first ended");
        assert_eq!(record(term, 1, b"!"), Some(11));
        let r = replay(term, 0).expect("ring exists after recording");
        assert_eq!(r.seq, 0);
        assert!(!r.truncated);
        assert_eq!(r.bytes, b"hello world!");
        assert_eq!(r.next_seq, 12);
        drop_ring(term);
    }

    #[test]
    fn replay_from_offset_returns_only_missed_bytes() {
        let term = "ring-offset-catchup";
        drop_ring(term);
        record(term, 1, b"AAAAA"); // seq 0..5 — the client saw this
        record(term, 1, b"BBB"); //   seq 5..8 — missed during the gap
        record(term, 1, b"CC"); //    seq 8..10 — missed during the gap
        let r = replay(term, 5).expect("ring exists");
        assert_eq!(r.seq, 5);
        assert!(!r.truncated);
        assert_eq!(r.bytes, b"BBBCC");
        assert_eq!(r.next_seq, 10);
        // Mid-chunk offsets slice within a chunk, not from its boundary.
        let r = replay(term, 6).expect("ring exists");
        assert_eq!(r.seq, 6);
        assert_eq!(r.bytes, b"BBCC");
        drop_ring(term);
    }

    #[test]
    fn wraparound_evicts_oldest_and_reports_truncation() {
        let term = "ring-wraparound";
        drop_ring(term);
        // Write well past the cap in 4 KiB chunks of a deterministic pattern.
        let total: usize = RING_MAX_BYTES + 256 * 1024;
        let chunk = 4096;
        let mut written = 0usize;
        while written < total {
            let data: Vec<u8> =
                (written..written + chunk).map(|i| (i % 251) as u8).collect();
            assert_eq!(
                record(term, 1, &data),
                Some(written as u64),
                "seqs keep counting across eviction"
            );
            written += chunk;
        }
        let r = replay(term, 0).expect("ring exists");
        assert!(r.truncated, "seq 0 must have been evicted");
        assert!(r.seq > 0);
        assert!(r.bytes.len() <= RING_MAX_BYTES, "ring holds at most RING_MAX_BYTES");
        assert_eq!(r.next_seq, written as u64);
        assert_eq!(r.seq + r.bytes.len() as u64, r.next_seq, "buffered tail is gapless");
        // The retained bytes are exactly the tail of the written stream.
        for (i, b) in r.bytes.iter().enumerate() {
            assert_eq!(*b, ((r.seq as usize + i) % 251) as u8, "byte {} of tail", i);
        }
        drop_ring(term);
    }

    #[test]
    fn replay_when_up_to_date_is_empty_not_truncated() {
        let term = "ring-up-to-date";
        drop_ring(term);
        record(term, 1, b"abc");
        let r = replay(term, 3).expect("ring exists");
        assert_eq!(r.bytes, b"");
        assert!(!r.truncated);
        assert_eq!(r.seq, 3);
        assert_eq!(r.next_seq, 3);
        drop_ring(term);
    }

    #[test]
    fn advance_gen_drops_old_bytes_and_keeps_counting() {
        let term = "ring-advance-gen";
        drop_ring(term);
        record(term, 1, b"old shell");
        advance_gen(term, 2); // respawn under the same term id
        assert_eq!(record(term, 2, b"new"), Some(9), "sequence survives the respawn");
        let r = replay(term, 4).expect("ring exists");
        assert!(r.truncated, "old-shell bytes are gone, client must repaint");
        assert_eq!(r.bytes, b"new");
        assert_eq!(r.next_seq, 12);
        assert_eq!(r.gen, 2);
        drop_ring(term);
    }

    /// Pins review item 1a: a replaced shell's reader draining after the
    /// respawn must not splice dead-shell bytes into the ring — in either
    /// arrival order.
    #[test]
    fn old_generation_bytes_are_never_recorded_or_replayed() {
        let term = "ring-old-gen-drain";
        drop_ring(term);
        assert_eq!(record(term, 1, b"live"), Some(0));
        // New shell's first chunk arrives (gen bump implied) …
        assert_eq!(record(term, 2, b"NEWGEN"), Some(4), "gen bump clears but keeps counting");
        // … then the dead shell's reader drains one last chunk.
        assert_eq!(record(term, 1, b"dead-drain"), None, "old-gen chunk is refused");
        let r = replay(term, 0).expect("ring exists");
        assert!(r.truncated, "gen-1 bytes are unrecoverable by design");
        assert_eq!(r.bytes, b"NEWGEN", "no dead-shell bytes in the replay");
        assert_eq!(r.next_seq, 10, "refused chunk consumed no sequence space");
        assert_eq!(r.gen, 2);
        drop_ring(term);
    }

    /// Pins review item 3: a truncated repaint must not start mid-escape —
    /// the tail is advanced to the first ESC (a fresh sequence starts there)
    /// or just past the first newline, whichever comes first.
    #[test]
    fn truncated_repaint_starts_at_an_escape_safe_boundary() {
        let filler = vec![b'a'; 600 * 1024]; // no ESC, no newline
        let base = 600 * 1024u64;

        // ESC rule: the orphaned tail of a split escape sequence is dropped,
        // the repaint starts at the next ESC byte.
        let term = "ring-esc-boundary";
        drop_ring(term);
        record(term, 1, &filler);
        let mut tail = b"orphan;31m\x1b[0m".to_vec(); // ESC at offset 10
        tail.extend_from_slice(&vec![b'X'; 600 * 1024]);
        record(term, 1, &tail);
        let r = replay(term, 0).expect("ring exists");
        assert!(r.truncated);
        assert_eq!(r.seq, base + 10, "repaint starts at the ESC");
        assert_eq!(&r.bytes[..4], b"\x1b[0m");
        assert_eq!(r.seq + r.bytes.len() as u64, r.next_seq);
        drop_ring(term);

        // Newline rule: with no ESC ahead, start just past the first newline.
        let term = "ring-nl-boundary";
        drop_ring(term);
        record(term, 1, &filler);
        let mut tail = b"partial line\n".to_vec(); // newline at offset 12
        tail.extend_from_slice(&vec![b'Y'; 600 * 1024]);
        record(term, 1, &tail);
        let r = replay(term, 0).expect("ring exists");
        assert!(r.truncated);
        assert_eq!(r.seq, base + 13, "repaint starts just past the newline");
        assert_eq!(r.bytes[0], b'Y');
        drop_ring(term);

        // An exact-offset catch-up is never trimmed — only truncated repaints.
        let term = "ring-no-trim-when-exact";
        drop_ring(term);
        record(term, 1, b"abc\ndef");
        let r = replay(term, 2).expect("ring exists");
        assert!(!r.truncated);
        assert_eq!(r.bytes, b"c\ndef");
        drop_ring(term);
    }

    /// Pins the `pty_replay` bridge reply contract (the dispatch arm returns
    /// this value verbatim).
    #[test]
    fn replay_json_carries_the_full_contract() {
        let term = "ring-json-shape";
        drop_ring(term);
        record(term, 3, b"abcdef");
        let v = replay_json(term, 2);
        assert_eq!(v["seq"], json!(2));
        assert_eq!(v["nextSeq"], json!(6));
        assert_eq!(v["truncated"], json!(false));
        assert_eq!(v["gen"], json!(3), "reply names its generation so a client can drop stale replays");
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(v["b64"].as_str().expect("b64 field"))
            .expect("valid base64");
        assert_eq!(bytes, b"cdef");
        assert!(replay_json("ring-json-unknown", 0).is_null());
        drop_ring(term);
    }

    #[test]
    fn unknown_terminal_has_no_ring() {
        assert!(replay("ring-never-recorded", 0).is_none());
    }
}
