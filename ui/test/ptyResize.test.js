// When the shell hears about a resize (ui/src/ptyResize.js).
//
// The regression these pin is a real one, captured in the field: dragging a
// pane gutter drove one fit per animation frame, each fit a TIOCSWINSZ, each
// TIOCSWINSZ a SIGWINCH, and each SIGWINCH a zsh prompt redraw. Mid-drag those
// redraws stack instead of overwriting, so the pane filled with copies of the
// prompt and flickered — a scrollback snapshot from that session held 2000
// lines and nothing in it but the same two lines a thousand times over.
//
// Time is injected rather than waited on: these are decisions about ordering,
// not about duration.
import { test, expect } from "bun:test";
import { makeResizeGate, RESIZE_SETTLE_MS } from "../src/ptyResize.js";

/// A controllable clock standing in for setTimeout/clearTimeout.
function fakeClock() {
  let next = 1;
  const jobs = new Map();
  return {
    schedule: (fn) => {
      const id = next++;
      jobs.set(id, fn);
      return id;
    },
    clear: (id) => jobs.delete(id),
    /// Run everything currently due, as the event loop eventually would.
    settle() {
      const due = [...jobs.values()];
      jobs.clear();
      due.forEach((fn) => fn());
    },
    get scheduled() {
      return jobs.size;
    },
  };
}

const gateWith = (sent, clock) =>
  makeResizeGate((cols, rows) => sent.push(`${cols}x${rows}`), {
    schedule: clock.schedule,
    clear: clock.clear,
  });

test("a whole drag costs the shell one resize, not one per frame", () => {
  const sent = [];
  const clock = fakeClock();
  const gate = gateWith(sent, clock);
  // The shape of the captured trace: ~12px per frame, sixty frames a second.
  for (let cols = 110; cols <= 126; cols++) gate.push(cols, 33);
  expect(sent).toEqual([]); // nothing while the geometry is still moving
  clock.settle();
  expect(sent).toEqual(["126x33"]); // only where it came to rest
});

test("the size sent is the one the drag ended on, even when it reversed", () => {
  const sent = [];
  const clock = fakeClock();
  const gate = gateWith(sent, clock);
  // The real trace grew 950->1086px and then shrank again as the hand moved
  // back; the shell must learn the final size, not the peak.
  [111, 117, 124, 126, 125, 123, 122].forEach((c) => gate.push(c, 33));
  clock.settle();
  expect(sent).toEqual(["122x33"]);
});

test("separate drags are separate resizes", () => {
  const sent = [];
  const clock = fakeClock();
  const gate = gateWith(sent, clock);
  gate.push(100, 30);
  clock.settle();
  gate.push(120, 30);
  clock.settle();
  expect(sent).toEqual(["100x30", "120x30"]);
});

test("a pane that goes away owes nothing", () => {
  const sent = [];
  const clock = fakeClock();
  const gate = gateWith(sent, clock);
  gate.push(100, 30);
  gate.cancel();
  clock.settle();
  // destroyPane cancels; a deferred ioctl against a dead termId helps nobody.
  expect(sent).toEqual([]);
  expect(gate.pending).toBe(null);
});

test("the settle delay is short enough to read as instant", () => {
  // Not a magic number for its own sake: long enough to swallow a drag at one
  // fit per frame (~16ms), short enough that letting go feels immediate.
  expect(RESIZE_SETTLE_MS).toBeGreaterThan(16 * 4);
  expect(RESIZE_SETTLE_MS).toBeLessThanOrEqual(200);
});
