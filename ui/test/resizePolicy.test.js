// Whose size a held pane takes when several clients show it
// (ui/src/resizePolicy.js): the client that last focused or typed into it,
// as tmux's `window-size latest` did. Below, two clients share one holder
// the way the backend wires them: a resize goes to the holder, and the
// holder's new size is reported to every client (pty://size).
import { test, expect } from "bun:test";
import { createResizePolicy, ECHO_MS } from "../src/resizePolicy.js";

/// A held pane's holder: counts the resizes it is sent and reports each
/// one to every client, as the backend's pty://size does.
function fakeHolder(cols, rows) {
  const clients = [];
  const h = {
    size: { cols, rows },
    resizes: 0,
    join(c) {
      clients.push(c);
    },
    resize(cols, rows) {
      h.resizes++;
      h.size = { cols, rows };
      for (const c of clients) c.heard(cols, rows);
    },
  };
  return h;
}

/// One client: its policy, and the xterm whose size terminals.js sets from
/// it. As there, a change of the xterm's size is sent to the holder only
/// while the client drives (term.onResize).
function client(holder, fit, clock) {
  const policy = createResizePolicy({ now: () => clock.t });
  const c = {
    policy,
    shown: null,
    show(size) {
      if (!size) return;
      if (c.shown && c.shown.cols === size.cols && c.shown.rows === size.rows) return;
      c.shown = size;
      if (policy.driving) {
        policy.sent(size.cols, size.rows);
        holder.resize(size.cols, size.rows);
      }
    },
    fit(cols, rows) {
      c.show(policy.fitted(cols, rows));
    },
    use() {
      c.show(policy.claim());
    },
    heard(cols, rows) {
      c.show(policy.holder(cols, rows));
    },
  };
  holder.join(c);
  c.fit(fit.cols, fit.rows);
  return c;
}

test("a lone client drives: its fits reach the holder, its focus and typing send nothing", () => {
  const clock = { t: 0 };
  const h = fakeHolder(80, 24);
  const a = client(h, { cols: 120, rows: 40 }, clock);
  expect(h.resizes).toBe(1);
  a.fit(100, 30);
  expect(h.size).toEqual({ cols: 100, rows: 30 });
  expect(h.resizes).toBe(2);
  for (let i = 0; i < 20; i++) a.use();
  expect(h.resizes).toBe(2);
});

test("switching focus between two clients resizes the holder once per switch", () => {
  const clock = { t: 0 };
  const h = fakeHolder(80, 24);
  const a = client(h, { cols: 200, rows: 50 }, clock);
  const b = client(h, { cols: 90, rows: 30 }, clock); // attaching sizes it: b is the latest
  expect(h.size).toEqual({ cols: 90, rows: 30 });
  expect(a.policy.driving).toBe(false);
  // The passive one shows the holder's size, not its own.
  expect(a.shown).toEqual({ cols: 90, rows: 30 });
  const before = h.resizes;
  for (const [i, c] of [a, b, a, b, a].entries()) {
    clock.t += 5000;
    c.use();
    c.use(); // a second focus or keystroke is nothing new
    expect(h.resizes).toBe(before + i + 1);
    expect(h.size).toEqual(c === a ? { cols: 200, rows: 50 } : { cols: 90, rows: 30 });
    const other = c === a ? b : a;
    expect(other.policy.driving).toBe(false);
    expect(other.shown).toEqual(h.size);
  }
});

test("a passive client's own refits never resize the holder back: no storm", () => {
  const clock = { t: 0 };
  const h = fakeHolder(80, 24);
  const a = client(h, { cols: 200, rows: 50 }, clock);
  const b = client(h, { cols: 90, rows: 30 }, clock);
  clock.t += 5000;
  a.use();
  const n = h.resizes;
  // b's window is dragged around and refits every frame: it shows a's size.
  for (let i = 0; i < 30; i++) b.fit(80 + i, 25);
  expect(h.resizes).toBe(n);
  expect(b.shown).toEqual({ cols: 200, rows: 50 });
  // Then b is used: its newest fit, once.
  b.use();
  expect(h.resizes).toBe(n + 1);
  expect(h.size).toEqual({ cols: 109, rows: 25 });
});

test("a late report of a size this client sent is its own echo, not a takeover", () => {
  const clock = { t: 0 };
  const p = createResizePolicy({ now: () => clock.t });
  p.fitted(100, 30);
  p.sent(100, 30);
  p.fitted(90, 30);
  p.sent(90, 30);
  clock.t += ECHO_MS / 2;
  expect(p.holder(100, 30)).toBe(null);
  expect(p.driving).toBe(true);
  // Long after, the same size is someone else's.
  clock.t += ECHO_MS;
  expect(p.holder(100, 30)).toEqual({ cols: 100, rows: 30 });
  expect(p.driving).toBe(false);
});

test("a client taken over whose fit matches the holder anyway has nothing to send on use", () => {
  const p = createResizePolicy({ now: () => 0 });
  p.fitted(100, 30);
  expect(p.holder(100, 30)).toBe(null); // its own size: still driving
  expect(p.holder(80, 24)).toEqual({ cols: 80, rows: 24 });
  expect(p.claim()).toEqual({ cols: 100, rows: 30 });
  expect(p.claim()).toBe(null);
});
