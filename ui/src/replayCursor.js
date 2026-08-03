// Client-side byte cursor for the serve-web terminal transport.
//
// Over the WebSocket bridge every pty output frame carries a byte-offset
// `seq`, and the server keeps a bounded replay ring per web-owned terminal
// (src-tauri/src/web/replay.rs). This module owns the interleaving-sensitive
// bookkeeping — pure logic, injected IO — so terminals.js stays a thin shell
// and the rules are unit-testable (ui/test/replayCursor.test.js):
//
// - contiguous frames advance the cursor; duplicates and covered overlaps
//   (redelivered around a replay) are dropped or suffix-trimmed;
// - a sequence gap pulls the missing bytes from the server ring (fetchReplay)
//   instead of silently desyncing the screen;
// - frames arriving while a replay round is in flight are folded into the
//   next round, never painted out of order;
// - a `truncated` replay (the gap outran the ring) resets the terminal and
//   repaints from the buffered tail;
// - respawn() bumps an epoch that invalidates in-flight replays, so a dead
//   shell's bytes can never land in a fresh shell's screen.
//
// The webview (Tauri) transport is lossless and unsequenced: frames with a
// null seq pass straight through.

/// `write(Uint8Array)`, `reset()` paint the terminal; `fetchReplay(fromSeq)`
/// resolves `{ seq, nextSeq, truncated, bytes: Uint8Array }` or null (no ring
/// / stale generation — ends the resync).
export function createOutputCursor({ write, reset, fetchReplay }) {
  let seq = null; // next expected byte offset; null until the first framed chunk
  let high = 0; // highest byte end observed in live frames this epoch
  let epoch = 0; // bumped on respawn; invalidates in-flight replays
  let replaying = false;
  let replayAgain = false;

  function onFrame(frameSeq, bytes) {
    if (frameSeq == null) {
      write(bytes); // webview transport: lossless, no sequencing
      return;
    }
    if (frameSeq + bytes.length > high) high = frameSeq + bytes.length;
    if (replaying) {
      // These bytes are already in the server ring (recorded before
      // broadcast); fold them into the next round rather than painting
      // out of order.
      replayAgain = true;
      return;
    }
    if (seq != null && frameSeq + bytes.length <= seq) return; // already painted
    if (seq != null && frameSeq > seq) {
      void resync(); // frames were dropped on the wire: pull the gap
      return;
    }
    // Contiguous (or first) frame; trim any partial overlap with a replay.
    write(seq != null && frameSeq < seq ? bytes.subarray(seq - frameSeq) : bytes);
    seq = frameSeq + bytes.length;
  }

  /// Catch up from the server ring, looping until the cursor covers both
  /// every frame observed live (`high`) and every round folded in mid-flight.
  async function resync() {
    if (replaying) {
      replayAgain = true;
      return;
    }
    replaying = true;
    const myEpoch = epoch;
    try {
      do {
        replayAgain = false;
        const before = seq ?? 0;
        const r = await fetchReplay(before);
        if (epoch !== myEpoch) return; // respawned mid-flight: stale bytes
        if (!r) return; // no ring, or stale generation
        if (r.truncated) reset(); // gap outran the ring: repaint from the tail
        if (r.bytes.length) write(r.bytes);
        seq = r.nextSeq;
        if (seq <= before && !replayAgain) break; // no progress: stop, don't spin
      } while (replayAgain || (seq ?? 0) < high);
    } catch {
      // Best-effort: the next detected gap (or resync signal) tries again.
    } finally {
      if (epoch === myEpoch) replaying = false;
    }
  }

  /// Fresh shell under the same terminal: new byte stream, dead replays.
  function respawn() {
    epoch++;
    seq = null;
    high = 0;
    replaying = false;
    replayAgain = false;
  }

  return {
    onFrame,
    resync,
    respawn,
    get seq() {
      return seq;
    },
    get replaying() {
      return replaying;
    },
  };
}
