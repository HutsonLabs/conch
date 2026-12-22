// Which background Claude session a pane shows, read off its screen
// (claudeJob.js): the id its mods write, the list's title, a prompt, a reset.
import { describe, expect, test } from "bun:test";
import { beaconIn, createJobTeller, createJobWatch } from "../src/claudeJob.js";

const A = "d7fe4c93";
const B = "0a1b2c3d";

/// A pane whose screen is `rows`, and what its watch said.
function pane() {
  const timers = new Map();
  let n = 0;
  const p = { rows: [], said: [] };
  p.watch = createJobWatch({
    rows: () => p.rows,
    onChange: (v) => p.said.push(v.list ? "list" : v.job),
    later: (fn, ms) => (timers.set(++n, { fn, ms }), n),
    cancel: (id) => timers.delete(id),
  });
  /// Let every timer due within `ms` run.
  p.wait = (ms = 200) => {
    for (const [id, t] of [...timers]) if (t.ms <= ms) (timers.delete(id), t.fn());
  };
  p.show = (...rows) => {
    p.rows = rows;
    p.watch.wrote();
    p.wait();
  };
  return p;
}
const session = (id) => ["❯ hello", "", "❯ ", ` conch:${id} ~/code main`, "  ⏵⏵ auto mode on"];

describe("the id on the screen", () => {
  test("the lowest row that starts with one, and nothing that only looks like it", () => {
    expect(beaconIn(session(A))).toBe(A);
    expect(beaconIn([`conch:${B}`, ...session(A)])).toBe(A);
    for (const bad of [`see conch:${A}`, `conch:${A}0`, "conch:D7FE4C93", "conch:d7fe4c9", "conch:", `conch:${A}/x`, `xconch:${A}`]) {
      expect(beaconIn([bad])).toBeNull();
    }
  });
});

describe("what the pane shows", () => {
  test("a session, the list, another session", () => {
    const p = pane();
    p.watch.title("claude agents");
    p.show("  Working 2");
    p.show(...session(A));
    p.watch.title("claude agents");
    p.show("  Working 2");
    p.show(...session(B));
    expect(p.said).toEqual(["list", A, "list", B]);
  });
  test("the last session's id, still on the screen as the list comes up, isn't taken again", () => {
    const p = pane();
    p.show(...session(A));
    p.watch.title("claude agents");
    p.watch.wrote();
    p.wait();
    expect(p.watch.view).toEqual({ job: null, list: true });
    // Gone from the screen, then the same agent opened again.
    p.show("  Working 2");
    p.show(...session(A));
    expect(p.said).toEqual([A, "list", A]);
  });
  test("one never read before the list came up isn't either", () => {
    const p = pane();
    p.rows = session(A);
    p.watch.wrote();
    p.watch.title("claude agents");
    p.wait();
    expect(p.said).toEqual(["list"]);
  });
  test("the list's title over an agent that stays on the screen was no list", () => {
    const p = pane();
    p.show(...session(A));
    p.watch.title("claude agents");
    p.wait(2000);
    expect(p.said).toEqual([A, "list", A]);
    // But at a prompt, what is left on the screen is not a session.
    p.watch.prompt();
    p.wait(5000);
    p.watch.wrote();
    p.wait();
    expect(p.watch.view.job).toBeNull();
  });
  test("a dialog over the status line leaves it", () => {
    const p = pane();
    p.show(...session(A));
    p.show("Allow this edit?", "1. Yes");
    expect(p.watch.view.job).toBe(A);
  });
  test("back at a prompt, reset, or the list quit: none", () => {
    const p = pane();
    p.show(...session(A));
    p.watch.prompt();
    expect(p.watch.view).toEqual({ job: null, list: false });
    p.show("$ ");
    p.show(...session(A));
    p.watch.reset();
    expect(p.watch.view.job).toBeNull();
    p.watch.title("claude agents");
    p.watch.title("");
    expect(p.watch.view.list).toBe(true); // an agent may be opening
    p.wait(2000);
    expect(p.watch.view.list).toBe(false);
  });
  test("the list's own title set twice, as `claude agents` does, stays the list", () => {
    const p = pane();
    p.watch.title("claude agents");
    p.watch.title("");
    p.watch.title("claude agents");
    p.wait(2000);
    expect(p.said).toEqual(["list"]);
  });
});

test("the backend is told, and again while the terminal has no pane yet", async () => {
  const calls = [];
  const later = [];
  let ok = false;
  let job = A;
  const tell = createJobTeller({
    termId: "t1", current: () => job, later: (fn) => later.push(fn),
    invoke: async (cmd, args) => (calls.push([cmd, args]), ok),
  });
  tell();
  await Bun.sleep(0);
  expect(later.length).toBe(1);
  ok = true;
  later.shift()();
  await Bun.sleep(0);
  expect(later.length).toBe(0);
  expect(calls).toEqual(Array(2).fill(["claude_mods_viewing", { termId: "t1", job: A }]));
  // None shown: nothing to insist on.
  ok = false;
  job = null;
  tell();
  await Bun.sleep(0);
  expect(later.length).toBe(0);
});
