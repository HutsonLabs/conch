// Pins the client-side output sequencing for the serve-web transport
// (ui/src/replayCursor.js): the per-terminal byte cursor that dedups and
// overlap-trims live frames, detects gaps and pulls them from the server's
// replay ring, folds frames arriving mid-replay into the next round instead
// of painting out of order, and abandons in-flight replays when the shell is
// respawned (epoch invalidation). The webview (Tauri) transport never
// produces sequenced frames and passes through untouched.
import { test, expect } from "bun:test";
import { createOutputCursor } from "../src/replayCursor.js";

const bytes = (s) => Uint8Array.from(Buffer.from(s, "latin1"));
const tick = () => new Promise((r) => setTimeout(r, 0));

/// A cursor wired to a scriptable fake transport. `respond` maps a fromSeq to
/// a reply (or a promise of one); every call is recorded in `calls`.
function harness(respond) {
  const writes = [];
  const calls = [];
  const cur = createOutputCursor({
    write: (b) => writes.push(Buffer.from(b).toString("latin1")),
    reset: () => writes.push("<RESET>"),
    fetchReplay: (from) => {
      calls.push(from);
      return Promise.resolve(respond(from));
    },
  });
  return { cur, writes, calls };
}

test("webview transport (no seq) passes through without sequencing", () => {
  const { cur, writes } = harness(() => null);
  cur.onFrame(null, bytes("plain"));
  cur.onFrame(undefined, bytes(" bytes"));
  expect(writes).toEqual(["plain", " bytes"]);
  expect(cur.seq).toBe(null);
});

test("contiguous frames advance the cursor; duplicates are dropped", () => {
  const { cur, writes } = harness(() => null);
  cur.onFrame(0, bytes("abcde"));
  cur.onFrame(0, bytes("abcde")); // exact duplicate (redelivered around a replay)
  cur.onFrame(2, bytes("cde")); //   fully covered
  expect(writes).toEqual(["abcde"]);
  expect(cur.seq).toBe(5);
});

test("a frame straddling the cursor writes only its unseen suffix", () => {
  const { cur, writes } = harness(() => null);
  cur.onFrame(0, bytes("abcde"));
  cur.onFrame(3, bytes("deFGH")); // overlaps [3,5), new from 5
  expect(writes).toEqual(["abcde", "FGH"]);
  expect(cur.seq).toBe(8);
});

test("a gap triggers a replay from the cursor and folds the gap frame into the next round", async () => {
  const replies = {
    5: { seq: 5, nextSeq: 9, truncated: false, bytes: bytes("WXYZ") },
    9: { seq: 9, nextSeq: 14, truncated: false, bytes: bytes("later") },
  };
  const { cur, writes, calls } = harness((from) => replies[from]);
  cur.onFrame(0, bytes("abcde"));
  cur.onFrame(9, bytes("later")); // seq jumped: 5..9 was dropped on the wire
  await tick();
  await tick();
  expect(calls).toEqual([5, 9]);
  expect(writes).toEqual(["abcde", "WXYZ", "later"]);
  expect(cur.seq).toBe(14);
});

test("live frames arriving mid-replay are never painted out of order", async () => {
  let release;
  const first = new Promise((r) => (release = r));
  let round = 0;
  const { cur, writes, calls } = harness(() => {
    round++;
    if (round === 1) return first; // hold the first round open
    return { seq: 10, nextSeq: 16, truncated: false, bytes: bytes("late##") };
  });
  cur.onFrame(0, bytes("early")); // cursor at 5
  const done = cur.resync(); // e.g. WS reopened
  cur.onFrame(5, bytes("live!")); // contiguous, but a replay round is open
  release({ seq: 5, nextSeq: 10, truncated: false, bytes: bytes("live!misc") });
  await done;
  // The live frame was folded into round 2, its bytes arrived exactly once.
  expect(calls).toEqual([5, 10]);
  expect(writes).toEqual(["early", "live!misc", "late##"]);
  expect(cur.seq).toBe(16);
});

test("respawn abandons an in-flight replay and restarts the byte stream", async () => {
  let release;
  const held = new Promise((r) => (release = r));
  let calls2 = 0;
  const { cur, writes } = harness(() => {
    calls2++;
    return calls2 === 1 ? held : null;
  });
  cur.onFrame(0, bytes("old shell"));
  const done = cur.resync();
  cur.respawn(); // user hit restart while the replay was in flight
  release({ seq: 9, nextSeq: 20, truncated: false, bytes: bytes("DEAD SHELL") });
  await done;
  expect(writes).toEqual(["old shell"]); // stale bytes discarded
  expect(cur.seq).toBe(null); // fresh stream: first framed chunk re-anchors
  cur.onFrame(0, bytes("new shell"));
  expect(writes).toEqual(["old shell", "new shell"]);
  expect(cur.seq).toBe(9);
});

test("a truncated replay resets the terminal before repainting the tail", async () => {
  const { cur, writes } = harness(() => ({
    seq: 100,
    nextSeq: 110,
    truncated: true,
    bytes: bytes("fresh tail"),
  }));
  cur.onFrame(0, bytes("seen"));
  await cur.resync();
  expect(writes).toEqual(["seen", "<RESET>", "fresh tail"]);
  expect(cur.seq).toBe(110);
});

test("a null replay reply (no ring) ends the resync without touching state", async () => {
  const { cur, writes } = harness(() => null);
  cur.onFrame(0, bytes("keep"));
  await cur.resync();
  expect(writes).toEqual(["keep"]);
  expect(cur.seq).toBe(4);
  expect(cur.replaying).toBe(false); // a later resync is not wedged out
});
