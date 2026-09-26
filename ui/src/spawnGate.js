// Per-tab spawn-generation gate: the interleaving-sensitive bookkeeping that
// decides which pty events belong to the tab's *current* shell. Extracted from
// terminals.js so the respawn races are unit-testable (ui/test/spawnGate.test.js).
//
// Backend contract (src-tauri/src/main.rs pty_spawn): generations come from a
// single monotonic counter, so every spawn returns a gen strictly greater than
// any gen this tab has ever seen; a replaced shell's reader keeps emitting
// output — and finally an exit — tagged with its OLD gen while it drains.
//
// Known residue (pinned in the tests): the counter is shared across tabs, so
// a shell's real gen can sit far above this tab's blind `gen + 1` guard. If a
// second respawn begins while the first's invoke is still in flight, the
// superseded shell's events pass the guard until its invoke resolves and
// tells us its gen — the frontend cannot know that number sooner, and this
// design deliberately buffers nothing. The stale settle() ratchets the guard
// past the superseded gen the moment it is known, which closes the window for
// good; the pre-resolution slice is inherent to the no-buffering design.

/// One gate per tab.
export function createSpawnGate() {
  let gen = 0; // the current shell's generation (0 before the first spawn)
  let spawnSeq = 0; // guards a slow spawn resolving after a newer one replaced it

  return {
    get gen() {
      return gen;
    },
    restartCounter() {
      // The daemon that numbered this tab's shells died (a paired device's
      // hut-server restarted) and its successor counts from 1 again: the
      // "strictly greater" contract restarts with it, and nothing of the dead
      // daemon's can arrive any more.
      gen = 0;
    },
    /// A spawn is starting; returns the sequence token the resolution must
    /// present. Raises the gen guard NOW — the backend hangs up the old shell
    /// before the invoke returns, and its reader keeps emitting output (and
    /// finally an exit) tagged with the old gen during the round-trip. The new
    /// shell's gen is strictly greater than anything this tab has seen (the
    /// counter is monotonic), so `gen + 1` blocks every old-gen straggler
    /// without ever rejecting the new shell's events — which can legitimately
    /// beat the invoke reply onto the wire.
    begin() {
      gen += 1;
      return ++spawnSeq;
    },
    /// The spawn resolved with the backend's generation. A stale call (a newer
    /// spawn began since) is inert so gen can never regress onto a replaced
    /// shell.
    settle(seq, g) {
      if (seq !== spawnSeq) {
        // A superseded spawn resolving is still information: its shell was
        // hung up by the newer spawn and is draining events tagged `g` — a
        // gen a blind `+1` guard may sit far below (the counter is shared
        // across tabs). Ratchet past it so those stragglers are filtered
        // from here on. The current spawn's gen is strictly greater (its
        // fetch_add came later), so this can never block the live shell.
        if (g >= gen) gen = g + 1;
        return false;
      }
      gen = g;
      return true;
    },
    /// Whether `seq` is still the latest spawn (the error path writes its
    /// banner only for the spawn the tab is actually waiting on).
    isCurrent(seq) {
      return seq === spawnSeq;
    },
    /// Should an output frame tagged `g` paint into this tab's screen?
    passesOutput(g) {
      return !(g < gen);
    },
    /// Should an exit event tagged `g` print the exit banner? `>=` rather
    /// than `===`: while a spawn is in flight the guard is a lower bound, and
    /// the new shell's real gen (possibly larger — the counter is shared
    /// across tabs) must pass even if its exit beats the invoke reply.
    passesExit(g) {
      return g >= gen;
    },
    /// Is a replay reply tagged `g` from before a respawn (must not paint)?
    staleReplay(g) {
      return g != null && g < gen;
    },
  };
}
