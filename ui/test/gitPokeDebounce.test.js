// The tree's fs → git status poke debounce (gitPokeDebounce.js): one poke
// per quiet burst, a ceiling for bursts that never go quiet, the dirs the
// backend filters gitignored output by, and an unfiltered poke past the cap.
import { describe, expect, test } from "bun:test";
import { gitPokeDebounce, MAX_POKE_DIRS } from "../src/gitPokeDebounce.js";

/// A manual clock: setTimeout/clearTimeout over `now`, advanced by `tick`.
function clock() {
  let now = 0;
  let id = 0;
  const due = new Map();
  const timers = {
    setTimeout(fn, ms) {
      due.set(++id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(t) {
      due.delete(t);
    },
  };
  const tick = (ms) => {
    const end = now + ms;
    for (;;) {
      const next = [...due.entries()].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      due.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
    now = end;
  };
  return { timers, tick };
}

describe("gitPokeDebounce", () => {
  test("a burst of flushes is one poke, after it goes quiet, with every dir once", () => {
    const { timers, tick } = clock();
    const fired = [];
    const d = gitPokeDebounce((dirs) => fired.push(dirs), { wait: 500, maxWait: 3000, timers });
    d.add(["/r/src"]);
    tick(250);
    d.add(["/r/src", "/r/target"]);
    tick(499);
    expect(fired).toEqual([]);
    tick(1);
    expect(fired).toEqual([["/r/src", "/r/target"]]);
    tick(5000);
    expect(fired.length).toBe(1);
  });

  test("a burst that never goes quiet still pokes at the ceiling", () => {
    const { timers, tick } = clock();
    const fired = [];
    const d = gitPokeDebounce((dirs) => fired.push(dirs), { wait: 500, maxWait: 3000, timers });
    for (let t = 0; t < 7000; t += 250) {
      d.add([`/r/target/${t}`]);
      tick(250);
    }
    // ~7 s of nonstop changes: two ceiling pokes, not 28.
    expect(fired.length).toBe(2);
    tick(500);
    expect(fired.length).toBe(3);
  });

  test("past the cap, or with no dirs, the poke goes unfiltered (null)", () => {
    const { timers, tick } = clock();
    const fired = [];
    const d = gitPokeDebounce((dirs) => fired.push(dirs), { wait: 100, timers });
    d.add(Array.from({ length: MAX_POKE_DIRS + 5 }, (_, i) => `/r/${i}`));
    tick(100);
    d.add([]);
    tick(100);
    expect(fired).toEqual([null, null]);
  });

  test("cancel drops the pending burst", () => {
    const { timers, tick } = clock();
    const fired = [];
    const d = gitPokeDebounce((dirs) => fired.push(dirs), { wait: 100, timers });
    d.add(["/old/src"]);
    d.cancel();
    tick(10000);
    expect(fired).toEqual([]);
    d.add(["/new/src"]);
    tick(100);
    expect(fired).toEqual([["/new/src"]]);
  });
});
