// Pins the per-tab spawn-generation gate (ui/src/spawnGate.js): the filter
// that keeps a replaced shell's dying output and its exit banner out of the
// freshly reset terminal. The sev-3 respawn race this exists for: spawn()
// resets the xterm, then awaits pty_spawn; the backend hangs up the old shell
// *before* returning the new gen, so during the in-flight invoke window the
// old shell's reader is still emitting output/exit events tagged with the OLD
// gen. The gate must reject those the moment the respawn *begins*, not once
// the invoke resolves — while still letting the NEW shell's events through
// even when they beat the invoke reply onto the wire (serve-web shares one WS
// for events and replies; ordering is not guaranteed either way).
import { test, expect } from "bun:test";
import { createSpawnGate } from "../src/spawnGate.js";

/// A gate for a tab whose first shell is already up as generation 1.
function runningGate() {
  const gate = createSpawnGate();
  gate.settle(gate.begin(), 1);
  return gate;
}

// --- The respawn race (the sev-3 defect) ---

test("old shell's dying output is rejected while the respawn invoke is in flight", () => {
  const gate = runningGate();
  gate.begin(); // Restart shell: term was reset, pty_spawn not yet resolved
  // zsh "logout" / TUI teardown bytes from the SIGHUP'd shell, tagged gen 1.
  expect(gate.passesOutput(1)).toBe(false);
});

test("old shell's exit banner is rejected while the respawn invoke is in flight", () => {
  const gate = runningGate();
  gate.begin();
  // The old reader hits EOF and emits exit {gen:1} before the invoke reply.
  expect(gate.passesExit(1)).toBe(false);
});

test("in-flight replay reply from the old shell is stale during the respawn window", () => {
  const gate = runningGate();
  gate.begin();
  expect(gate.staleReplay(1)).toBe(true);
});

// --- The new shell's events may beat the invoke reply ---

test("new shell's early output passes even before the invoke resolves", () => {
  const gate = runningGate();
  gate.begin();
  // The new shell (gen 2) prints its prompt; the event wins the race against
  // the invoke reply. Dropping it would eat bytes for good in the webview
  // (lossless transport, no replay ring).
  expect(gate.passesOutput(2)).toBe(true);
});

test("new shell's instant exit passes even before the invoke resolves", () => {
  const gate = runningGate();
  gate.begin();
  // A shell that dies immediately (bad rc file, dead SSH channel): its exit
  // event, tagged with the real new gen, may arrive before the reply.
  expect(gate.passesExit(2)).toBe(true);
});

// --- Settled behavior (pre-existing semantics, must not regress) ---

test("after the invoke settles, the current shell's output and exit pass", () => {
  const gate = runningGate();
  gate.settle(gate.begin(), 2);
  expect(gate.gen).toBe(2);
  expect(gate.passesOutput(2)).toBe(true);
  expect(gate.passesExit(2)).toBe(true);
});

test("after the invoke settles, the replaced shell stays filtered", () => {
  const gate = runningGate();
  gate.settle(gate.begin(), 2);
  expect(gate.passesOutput(1)).toBe(false);
  expect(gate.passesExit(1)).toBe(false);
  expect(gate.staleReplay(1)).toBe(true);
});

test("a slow spawn resolving after a newer one replaced it is inert", () => {
  const gate = runningGate();
  const slow = gate.begin(); // e.g. an SSH connect that hangs
  const fast = gate.begin(); // user restarts again
  expect(gate.settle(fast, 3)).toBe(true);
  expect(gate.settle(slow, 2)).toBe(false); // must not regress onto gen 2
  expect(gate.gen).toBe(3);
  expect(gate.isCurrent(slow)).toBe(false);
  expect(gate.isCurrent(fast)).toBe(true);
});

test("a failed spawn leaves the old shell's events blocked", () => {
  const gate = runningGate();
  const seq = gate.begin();
  // invoke rejected: the backend already hung up the old shell before failing,
  // and the xterm was reset — letting gen-1 stragglers paint now would smear
  // a dead shell over the error banner.
  expect(gate.isCurrent(seq)).toBe(true); // the error banner may be written
  expect(gate.passesOutput(1)).toBe(false);
  expect(gate.passesExit(1)).toBe(false);
});

test("first spawn of a fresh tab accepts its shell's events pre-settle", () => {
  const gate = createSpawnGate();
  gate.begin();
  expect(gate.passesOutput(1)).toBe(true); // backend gens start at 1
  expect(gate.passesExit(1)).toBe(true);
});

// --- Double-respawn with a sparse counter (the D1 review finding) ---
// The gen counter is shared across tabs, so a shell's real gen can sit far
// above this tab's guard. Restarting twice in quick succession (B's invoke
// still in flight when C begins) raises the guard from the *guard*, not from
// B's real gen — the frontend can't know B's gen until B's invoke resolves.
// The moment it does resolve, the stale settle must ratchet the guard past
// B's gen so B's dying output, exit banner, and replay replies are filtered
// from then on.

/// Gate mid-double-respawn: A settled at gen 1 while other tabs pushed the
/// counter to 6; spawn B began (guard 2, backend installs gen 7); spawn C
/// began before B's invoke resolved (guard 3). Returns B's and C's tokens.
function doubleRespawnGate() {
  const gate = createSpawnGate();
  gate.settle(gate.begin(), 1);
  const seqB = gate.begin();
  const seqC = gate.begin();
  return { gate, seqB, seqC };
}

test("a superseded spawn's settle still ratchets the guard past its gen", () => {
  const { gate, seqB } = doubleRespawnGate();
  // B's invoke resolves with the real gen 7 after C already began. It must
  // not become the current shell — but its gen is now known, and every event
  // it emits from here on must be filtered.
  expect(gate.settle(seqB, 7)).toBe(false);
  expect(gate.passesOutput(7)).toBe(false); // B's dying bytes
  expect(gate.passesExit(7)).toBe(false); // B's exit banner
  expect(gate.staleReplay(7)).toBe(true); // a replay reply built for B
});

test("after the ratchet, shell C's events still pass", () => {
  const { gate, seqB, seqC } = doubleRespawnGate();
  gate.settle(seqB, 7);
  // C's fetch_add happened after B's, so C's gen is at least 8 — never below
  // the ratcheted guard. Its events pass even before its own invoke resolves.
  expect(gate.passesOutput(8)).toBe(true);
  expect(gate.passesExit(8)).toBe(true);
  expect(gate.settle(seqC, 8)).toBe(true);
  expect(gate.gen).toBe(8);
  expect(gate.passesOutput(7)).toBe(false); // B stays filtered
});

test("KNOWN RESIDUE: before B's invoke resolves, B's gen is unknowable and its events pass", () => {
  const { gate } = doubleRespawnGate();
  // Documented limitation (see spawnGate.js): between C's begin() and B's
  // settle(), B's real gen (7) exceeds the blind guard (3) and passes. The
  // frontend cannot know 7 yet, and the design buffers nothing. This test
  // pins the behavior so any future change to it is deliberate.
  expect(gate.passesOutput(7)).toBe(true);
  expect(gate.passesExit(7)).toBe(true);
});

test("replay replies without a gen are not stale", () => {
  const gate = runningGate();
  expect(gate.staleReplay(null)).toBe(false);
  expect(gate.staleReplay(undefined)).toBe(false);
});

// --- A daemon restart (a paired device's hut-server) ---

test("after the daemon that numbered the generations dies, a re-attach takes the fresh daemon's low gens", () => {
  // The fresh daemon's counter starts over, so its first gen is below
  // anything this tab has seen; nothing of the dead daemon's can arrive.
  const gate = createSpawnGate();
  gate.settle(gate.begin(), 7);
  gate.restartCounter();
  gate.begin(); // the re-attach's pty_spawn is in flight
  expect(gate.passesOutput(1)).toBe(true); // tmux's redraw can beat the reply
  gate.settle(2, 1);
  expect(gate.passesOutput(1)).toBe(true);
  expect(gate.passesExit(1)).toBe(true);
});
