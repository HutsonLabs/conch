// The theme picker's logic (ui/src/themePicker.js): the color family each
// theme is filed under, the search and chips, and the gate that keeps a
// scroll from previewing every card it slides under the pointer.
import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { DEFAULT_SOURCE, fromGogh } from "../src/themes.js";
import {
  FAMILIES, countLabel, familyOf, filterThemes, hueFamily, previewGate, themeFamily, themeMatches, toggleFamily,
} from "../src/themePicker.js";

import { GOGH_ROWS } from "./support/goghRows.js";

const catalog = JSON.parse(readFileSync(new URL("../themes/gogh.json", import.meta.url), "utf8")).map(fromGogh);
const named = (n) => [...catalog, ...GOGH_ROWS.map(fromGogh)].find((s) => s.name === n);
const src = (background, foreground = "#e0e0e0", extra = {}) =>
  ({ id: "t", name: "T", variant: "dark", background, foreground, cursor: foreground, ansi: [], ...extra });

describe("themeFamily", () => {
  test("a grey background under white text is neutral", () => {
    expect(themeFamily(DEFAULT_SOURCE)).toBe("neutral");
    expect(themeFamily(src("#262427", "#fcfcfa"))).toBe("neutral");
    expect(themeFamily(src("#ffffff", "#000000"))).toBe("neutral");
  });

  test("a tinted background files the theme by the background's hue", () => {
    expect(themeFamily(src("#0a1a3a"))).toBe("blue"); // navy
    expect(themeFamily(src("#2a0f12"))).toBe("red");
    expect(themeFamily(src("#0f2a12"))).toBe("green");
    expect(themeFamily(src("#2a0f33"))).toBe("purple");
    expect(themeFamily(src("#3a2a00"))).toBe("orange");
    expect(themeFamily(src("#2e2923"))).toBe("brown"); // a desaturated warm
  });

  test("a neutral background with tinted text goes by the text", () => {
    expect(themeFamily(src("#282828", "#ebdbb2"))).toBe("brown"); // Gruvbox
    expect(themeFamily(src("#282828", "#fcfcfa"))).toBe("neutral");
  });

  test("the well-known themes land where a person would look for them", () => {
    const want = {
      Nord: "blue", "One Dark": "blue", "Solarized Dark": "blue", "Night Owl": "blue",
      Dracula: "purple", "Rose Pine": "purple", "Catppuccin Mocha": "purple", "Synthwave 84": "purple",
      "Gruvbox Dark": "brown", "Gruvbox Light": "brown", "Solarized Light": "brown",
      "Github Light": "neutral", "Monokai Pro": "neutral", Material: "neutral",
      "Green Phosphor CRT": "green", "Red Alert": "red", "Aperture Science": "orange",
    };
    const got = Object.fromEntries(Object.keys(want).map((n) => [n, themeFamily(named(n))]));
    expect(got).toEqual(want);
    expect(new Set(Object.values(got))).toEqual(new Set(FAMILIES.map((f) => f.id))); // no family goes untested
  });

  test("every catalog theme gets a known family", () => {
    const ids = new Set(FAMILIES.map((f) => f.id));
    for (const s of catalog) expect(ids.has(themeFamily(s))).toBe(true);
  });

  test("hue buckets: red wraps past 360, cyan goes with blue", () => {
    expect(hueFamily(350, 0.1)).toBe("red");
    expect(hueFamily(10, 0.1)).toBe("red");
    expect(hueFamily(60, 0.1)).toBe("orange");
    expect(hueFamily(60, 0.03)).toBe("brown");
    expect(hueFamily(140, 0.1)).toBe("green");
    expect(hueFamily(200, 0.1)).toBe("blue");
    expect(hueFamily(300, 0.1)).toBe("purple");
  });

  test("familyOf caches per source", () => {
    const s = src("#0a1a3a");
    expect(familyOf(s)).toBe("blue");
    s.background = "#2a0f12"; // a source is never mutated; the cache holds
    expect(familyOf(s)).toBe("blue");
  });
});

describe("filterThemes", () => {
  const list = [
    { ...src("#0a1a3a"), id: "a", name: "Gruvbox Dark", variant: "dark" },
    { ...src("#fbf1c7", "#3c3836"), id: "b", name: "Gruvbox Light", variant: "light" },
    { ...src("#2e3440"), id: "c", name: "Nord", variant: "dark" },
    { ...src("#fcfcfa", "#111111"), id: "d", name: "Paper", variant: "light" },
  ];
  const ids = (f) => filterThemes(list, f).map((s) => s.id);

  test("no filter shows everything", () => {
    expect(ids({})).toEqual(["a", "b", "c", "d"]);
    expect(ids({ query: "  ", variant: "all", families: [] })).toEqual(["a", "b", "c", "d"]);
  });

  test("the search is a case-insensitive name substring, separators optional", () => {
    expect(ids({ query: "GRUV" })).toEqual(["a", "b"]);
    expect(ids({ query: "box l" })).toEqual(["b"]);
    expect(ids({ query: "gruvboxlight" })).toEqual(["b"]);
    expect(ids({ query: "zzz" })).toEqual([]);
  });

  test("light/dark and family chips AND with the search", () => {
    expect(ids({ variant: "light" })).toEqual(["b", "d"]);
    expect(ids({ variant: "dark", query: "gruv" })).toEqual(["a"]);
    expect(ids({ families: ["blue"] })).toEqual(["a", "c"]);
    expect(ids({ families: ["blue"], variant: "light" })).toEqual([]);
    expect(themeMatches(list[1], { families: ["brown"], variant: "light", query: "light" })).toBe(true);
  });

  test("several families show themes in any of them; none selected is all", () => {
    expect(ids({ families: ["blue", "brown"] })).toEqual(["a", "b", "c"]);
    expect(ids({ families: new Set(["neutral", "brown"]) })).toEqual(["b", "d"]);
    expect(ids({ families: new Set() })).toEqual(["a", "b", "c", "d"]);
    expect(ids({ families: ["blue", "brown"], query: "gruv", variant: "light" })).toEqual(["b"]);
  });

  test("toggleFamily adds and removes; the last one off is all colors; all clears", () => {
    expect(toggleFamily([], "blue")).toEqual(["blue"]);
    expect(toggleFamily(["blue"], "red")).toEqual(["blue", "red"]);
    expect(toggleFamily(["blue", "red"], "blue")).toEqual(["red"]);
    expect(toggleFamily(["red"], "red")).toEqual([]);
    expect(toggleFamily(["blue", "red"], "all")).toEqual([]);
    expect(toggleFamily([], "all")).toEqual([]);
    // Kept in chip order, whatever the click order.
    expect(toggleFamily(["green"], "blue")).toEqual(["blue", "green"]);
  });

  test("the count reads as a count", () => {
    expect(countLabel(1251, 1251)).toBe("1,251 themes");
    expect(countLabel(12, 1251)).toBe("12 of 1,251 themes");
    expect(countLabel(0, 1251)).toBe("0 of 1,251 themes");
  });
});

describe("previewGate", () => {
  // A fake clock: timers fire only when time is advanced past them.
  function clock() {
    let t = 0, seq = 0;
    const timers = new Map();
    return {
      now: () => t,
      setTimer: (fn, ms) => (timers.set(++seq, { fn, at: t + ms }), seq),
      clearTimer: (id) => timers.delete(id),
      advance(ms) {
        const end = t + ms;
        for (;;) {
          const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
          if (!next || next[1].at > end) break;
          timers.delete(next[0]);
          t = next[1].at;
          next[1].fn();
        }
        t = end;
      },
    };
  }
  const gate = (opts = {}) => {
    const c = clock(), log = [];
    const g = previewGate({ preview: (id) => log.push(id), restore: () => log.push("restore"),
      dwell: 300, quiet: 250, ...c, ...opts });
    return { g, c, log };
  };

  test("a card previews only after the pointer rests on it", () => {
    const { g, c, log } = gate();
    g.hover("nord");
    c.advance(299);
    expect(log).toEqual([]);
    c.advance(1);
    expect(log).toEqual(["nord"]);
  });

  test("sweeping across cards previews none of the ones passed, only where it stops", () => {
    const { g, c, log } = gate();
    for (const id of ["a", "b", "c", "d", "e"]) {
      g.hover(id);
      c.advance(80);
    }
    expect(log).toEqual([]);
    c.advance(300);
    expect(log).toEqual(["e"]);
  });

  test("moving within the same card doesn't restart the wait", () => {
    const { g, c, log } = gate();
    g.hover("a");
    c.advance(200);
    g.hover("a");
    c.advance(100);
    expect(log).toEqual(["a"]);
  });

  test("a scroll cancels the pending preview, and the cards it slides under the pointer don't count", () => {
    const { g, c, log } = gate();
    g.hover("a");
    c.advance(200);
    g.scroll();
    c.advance(500);
    expect(log).toEqual([]); // "a" was dropped by the scroll
    // A wheel tick every 50 ms, each sliding a new card under the pointer.
    for (const id of ["b", "c", "d", "e", "f", "g"]) {
      g.scroll();
      g.hover(id);
      c.advance(50);
    }
    expect(log).toEqual([]);
    // The scroll stops with "g" under the pointer: a full dwell from when it
    // arrived, which also outlasts the quiet after the last tick.
    c.advance(249);
    expect(log).toEqual([]);
    c.advance(1);
    expect(log).toEqual(["g"]);
  });

  test("a wheel that doesn't move the pointer still holds off a pending preview", () => {
    const { g, c, log } = gate();
    g.hover("a");
    c.advance(250);
    g.scroll(); // no hover follows: the pointer is still, the list moved
    c.advance(1000);
    expect(log).toEqual([]);
  });

  test("leaving restores at once; a gap between cards cancels", () => {
    const { g, c, log } = gate();
    g.hover("a");
    c.advance(100);
    g.hover(null);
    c.advance(500);
    expect(log).toEqual([]);
    g.hover("b");
    c.advance(300);
    g.leave();
    expect(log).toEqual(["b", "restore"]);
    c.advance(1000);
    expect(log).toEqual(["b", "restore"]);
  });

  test("cancel drops a pending preview (a click kept a theme)", () => {
    const { g, c, log } = gate();
    g.hover("a");
    expect(g.pending).toBe(true);
    g.cancel();
    expect(g.pending).toBe(false);
    c.advance(1000);
    expect(log).toEqual([]);
  });
});
