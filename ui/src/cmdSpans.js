// Per-terminal OSC 133 command-span tracker — the pure state machine behind
// prompt jump (⌘↑/⌘↓), exit badges, "copy output of last command" and the
// long-command notification. terminals.js feeds it one call per marker
// (A=prompt start, B=prompt end / input starts, C=command executed, D=done
// with exit code) plus an xterm IMarker registered at the cursor line when the
// sequence arrived; markers are opaque here — anything with a `.line` (and an
// optional `.isDisposed`) works, which is what makes this testable without an
// xterm (ui/test/cmdSpans.test.js).
//
// Marker lines are read lazily, never copied: xterm keeps IMarker.line correct
// as scrollback trims, and flips isDisposed / line = -1 when the row is gone —
// so a span whose rows have scrolled away simply stops answering queries.
//
// Shell reality this machine absorbs (all pinned in the tests):
// - D never came (a shell killed mid-command, an integration script that only
//   emits A/C): the next A closes the running span with an unknown exit.
// - C without A (integration turned on mid-session): a span is synthesized.
// - D without C (empty command line — zsh emits A B D for a bare Enter): the
//   span completes but is not "ran", so it earns no badge and no notification.
// - A prompt at or above an older span's rows (`clear`, a tmux repaint):
//   those rows were drawn over, so the older spans are dropped.

/// `readCommand(span)` is how the text of a command reaches this module: it's
/// called once, at C, and whatever it returns is kept on the span. The text
/// lives in the terminal's buffer between B and C, and scrollback will
/// eventually eat those rows — reading once, early, is what lets the history
/// outlive them. Omit it and everything else works unchanged; there is simply
/// no history.
export function createCmdSpans({ maxSpans = 200, readCommand = null } = {}) {
  const spans = []; // oldest → newest; `cur` is always the last entry while open
  let cur = null; // the span being built, or null between D and the next A
  let seen = false; // any OSC 133 at all — the integration-hint signal
  let nextId = 1; // stable handle from a history entry back to its span

  const lineOf = (m) => (m && !m.isDisposed && m.line >= 0 ? m.line : null);

  function open(promptMark) {
    cur = {
      id: nextId++,
      command: "", // filled at C, from readCommand
      promptMark: promptMark ?? null, // A — the prompt's first line
      cmdMark: null, // B — where typed input starts
      execMark: null, // C — first line of the command's output
      endMark: null, // D — line after the last output (the next prompt's home)
      exit: null,
      startedAt: null,
      endedAt: null,
      done: false,
    };
    spans.push(cur);
    if (spans.length > maxSpans) spans.shift();
  }

  function close(exit, endMark, t) {
    cur.done = true;
    cur.exit = exit;
    cur.endMark = endMark ?? null;
    cur.endedAt = t ?? null;
    cur.durationMs =
      cur.startedAt != null && cur.endedAt != null ? cur.endedAt - cur.startedAt : null;
    cur.ran = !!cur.execMark;
    const r = cur;
    cur = null;
    return r;
  }

  function promptLines() {
    const out = [];
    for (const s of spans) {
      const l = lineOf(s.promptMark);
      if (l != null) out.push(l);
    }
    return out;
  }

  return {
    /// True once any OSC 133 sequence has been fed — i.e. the shell has
    /// integration at all.
    get seen() {
      return seen;
    },

    /// A — a new prompt is being drawn. Returns the span this implicitly
    /// closed (a command whose D never arrived), or null.
    promptStart(mark) {
      seen = true;
      const closed = cur && cur.execMark ? close(null, mark, null) : null;
      if (cur) cur = null; // an A B A (prompt redrawn, nothing ran) — drop it
      // A prompt is always drawn below everything before it. Spans whose
      // rows reach below this one were drawn over: `clear`, or tmux
      // clearing its screen, puts the next prompt at the top of rows that
      // still carry their markers, and a block there would name text that
      // is no longer on them.
      const at = lineOf(mark);
      if (at != null) {
        for (let i = spans.length - 1; i >= 0; i--) {
          const s = spans[i];
          const top = lineOf(s.promptMark) ?? lineOf(s.cmdMark) ?? lineOf(s.execMark);
          const end = lineOf(s.endMark);
          if ((top != null && top >= at) || (end != null && end > at)) spans.splice(i, 1);
        }
      }
      open(mark);
      return closed;
    },

    /// B — the prompt ended; typed input starts here.
    commandStart(mark) {
      seen = true;
      if (cur && !cur.done) cur.cmdMark = mark ?? null;
    },

    /// C — the command was accepted and is now executing; output begins at
    /// `mark`'s line. `t` is the start timestamp (ms).
    commandExec(mark, t) {
      seen = true;
      if (!cur) open(null); // integration joined mid-session: no A was seen
      cur.execMark = mark ?? null;
      cur.startedAt = t ?? null;
      // Read now or never: these rows are the command line itself, and the
      // buffer is the only place it exists.
      if (readCommand) {
        try {
          cur.command = String(readCommand(cur) ?? "").trim();
        } catch {
          cur.command = ""; // a terminal mid-teardown; not worth a failed exec
        }
      }
    },

    /// D;<exit> — the command finished. Returns the completed span
    /// ({ exit, durationMs, ran, promptMark, cmdMark, execMark, endMark }) so
    /// the caller can badge/notify, or null when nothing was open (a stray D).
    commandEnd(exit, mark, t) {
      seen = true;
      if (!cur || cur.done) return null;
      return close(exit ?? null, mark, t);
    },

    /// Live buffer lines of every prompt still in scrollback, oldest first.
    promptLines,

    /// Nearest prompt line strictly above / below `fromLine`, or null.
    prevPrompt(fromLine) {
      let best = null;
      for (const l of promptLines()) if (l < fromLine && (best == null || l > best)) best = l;
      return best;
    },
    nextPrompt(fromLine) {
      let best = null;
      for (const l of promptLines()) if (l > fromLine && (best == null || l < best)) best = l;
      return best;
    },

    /// The output rows of the span with `id`, as an inclusive [start, end]
    /// buffer-line range, or null when it printed nothing, never ran, or its
    /// rows have scrolled out of the buffer.
    outputRange(id) {
      const s = spans.find((x) => x.id === id);
      if (!s || !s.done || !s.execMark) return null;
      const start = lineOf(s.execMark);
      const end = lineOf(s.endMark);
      if (start == null || end == null || end - 1 < start) return null;
      return { start, end: end - 1 };
    },

    /// Everything that actually ran and left a command line behind, newest
    /// first. Bounded by maxSpans like the spans themselves, so this is a
    /// recent history and says so.
    history() {
      const out = [];
      for (let i = spans.length - 1; i >= 0; i--) {
        const s = spans[i];
        if (!s.done || !s.execMark || !s.command) continue;
        out.push({
          id: s.id,
          command: s.command,
          exit: s.exit,
          durationMs: s.durationMs ?? null,
          startedAt: s.startedAt ?? null,
        });
      }
      return out;
    },

    /// The last finished command's output rows as an inclusive [start, end]
    /// buffer-line range (plus its exit code), or null — when nothing has
    /// finished, when the command printed nothing, or when the rows have
    /// scrolled out of the buffer.
    lastOutput() {
      for (let i = spans.length - 1; i >= 0; i--) {
        const s = spans[i];
        if (!s.done || !s.execMark) continue;
        const start = lineOf(s.execMark);
        const end = lineOf(s.endMark);
        if (start == null || end == null || end - 1 < start) return null;
        return { id: s.id, start, end: end - 1, exit: s.exit };
      }
      return null;
    },

    /// Every span that ran or is running (C seen), oldest first — the live
    /// span objects, for blocks.js to read marker lines off. A prompt still
    /// waiting for input isn't a block yet, and isn't here.
    blocks() {
      return spans.filter((s) => s.execMark);
    },

    /// The span with `id`, or null once it has aged out of the bounded list.
    get(id) {
      return spans.find((s) => s.id === id) ?? null;
    },

    /// The span currently executing (C seen, D not yet), or null.
    running() {
      return cur && cur.execMark && !cur.done ? cur : null;
    },

    /// A fresh shell in the same tab: drop every span. `seen` survives — the
    /// hint is about whether integration was ever configured, and a respawned
    /// zsh reads the same zshrc.
    reset() {
      spans.length = 0;
      cur = null;
    },
  };
}
