// Pins the composer-autocomplete logic (ui/src/typeahead.js): the "/" trigger
// must fire for a command token at the start of any composer line (not only
// when it is the entire input), the @-typeahead's debounced search must
// coalesce keystrokes into one call and never apply a stale response out of
// order, and the CLI's advertised-command lists must normalize from either
// wire shape (bare names, or objects with descriptions).
import { test, expect } from "bun:test";
import { slashQuery, makeDebouncedSearch, normalizeCommands } from "../src/typeahead.js";

// --- slashQuery -------------------------------------------------------------

test("slash: whole-input command matches with its query", () => {
  const m = slashQuery("/co", 3);
  expect(m).toEqual({ query: "co", lineStart: 0, lineEnd: 3, whole: true });
});

test("slash: bare '/' matches with an empty query", () => {
  expect(slashQuery("/", 1)).toEqual({ query: "", lineStart: 0, lineEnd: 1, whole: true });
});

test("slash: surrounding whitespace still reads as the whole input", () => {
  const m = slashQuery(" /plan ", 6);
  expect(m.query).toBe("plan");
  expect(m.whole).toBe(true);
});

test("slash: command chars ':' and '-' stay in the query", () => {
  expect(slashQuery("/pr-comments", 12).query).toBe("pr-comments");
  expect(slashQuery("/foo:bar", 8).query).toBe("foo:bar");
});

test("slash: a command on a later line of a draft triggers, marked not-whole", () => {
  const val = "draft text\n/com";
  const m = slashQuery(val, val.length);
  expect(m).toEqual({ query: "com", lineStart: 11, lineEnd: 15, whole: false });
});

test("slash: a command on the first line of a multi-line draft triggers", () => {
  const m = slashQuery("/com\nmore text", 4);
  expect(m.query).toBe("com");
  expect(m.whole).toBe(false);
});

test("slash: only the caret's own line is considered", () => {
  // Caret sits on the prose line; the /cmd on the next line must not trigger.
  expect(slashQuery("abc\n/cmd", 2)).toBe(null);
});

test("slash: no trigger mid-line, after text, or with arguments", () => {
  expect(slashQuery("hi", 2)).toBe(null);
  expect(slashQuery("see /cmd", 8)).toBe(null); // slash not at line start
  expect(slashQuery("/cmd extra", 10)).toBe(null); // token has a tail
  expect(slashQuery("", 0)).toBe(null);
});

// --- makeDebouncedSearch ----------------------------------------------------

/// Manual clock: `timers` plugs into makeDebouncedSearch; advance(ms) runs
/// (and awaits) every callback that has come due.
function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    timers: {
      set: (fn, ms) => {
        const id = nextId++;
        pending.set(id, { fn, at: now + ms });
        return id;
      },
      clear: (id) => pending.delete(id),
    },
    advance: async (ms) => {
      now += ms;
      for (const [id, t] of [...pending]) {
        if (t.at <= now) {
          pending.delete(id);
          // Fire without awaiting: a callback may be parked on a promise the
          // test resolves later (the in-flight-response tests). Draining the
          // microtask queue below settles everything that can settle now.
          t.fn();
        }
      }
      await new Promise((res) => setTimeout(res, 0));
    },
  };
}

test("debounce: rapid keystrokes collapse to one search with the last query", async () => {
  const clock = fakeTimers();
  const searched = [];
  const applied = [];
  const run = makeDebouncedSearch(async (q) => (searched.push(q), [q + "-hit"]), {
    delay: 120,
    timers: clock.timers,
  });
  run("s", (r) => applied.push(r));
  run("sr", (r) => applied.push(r));
  run("src", (r) => applied.push(r));
  await clock.advance(119);
  expect(searched).toEqual([]); // nothing fires inside the quiet window
  await clock.advance(1);
  expect(searched).toEqual(["src"]);
  expect(applied).toEqual([["src-hit"]]);
});

test("debounce: a stale in-flight response is dropped, not applied", async () => {
  const clock = fakeTimers();
  const resolvers = {};
  const applied = [];
  const run = makeDebouncedSearch(
    (q) => new Promise((res) => (resolvers[q] = res)),
    { delay: 120, timers: clock.timers },
  );
  run("a", (r) => applied.push(["a", r]));
  await clock.advance(120); // "a" search now in flight
  run("ab", (r) => applied.push(["ab", r]));
  await clock.advance(120); // "ab" search in flight too
  resolvers["ab"](["ab-hit"]); // later query resolves first
  await Promise.resolve();
  resolvers["a"](["a-hit"]); // stale response lands afterwards
  await Promise.resolve();
  expect(applied).toEqual([["ab", ["ab-hit"]]]); // "a" never applied
});

test("debounce: cancel voids a pending timer", async () => {
  const clock = fakeTimers();
  let calls = 0;
  const run = makeDebouncedSearch(async () => (calls++, []), { delay: 120, timers: clock.timers });
  run("q", () => {
    throw new Error("must not apply");
  });
  run.cancel();
  await clock.advance(500);
  expect(calls).toBe(0);
});

test("debounce: cancel voids an in-flight response", async () => {
  const clock = fakeTimers();
  let resolve;
  const applied = [];
  const run = makeDebouncedSearch(() => new Promise((res) => (resolve = res)), {
    delay: 120,
    timers: clock.timers,
  });
  run("q", (r) => applied.push(r));
  await clock.advance(120);
  run.cancel(); // context changed (popup left @-mode) before the IPC returned
  resolve(["hit"]);
  await Promise.resolve();
  expect(applied).toEqual([]);
});

test("debounce: a run after cancel works normally", async () => {
  const clock = fakeTimers();
  const applied = [];
  const run = makeDebouncedSearch(async (q) => [q], { delay: 120, timers: clock.timers });
  run("dead", () => applied.push("dead"));
  run.cancel();
  run("live", (r) => applied.push(r));
  await clock.advance(120);
  expect(applied).toEqual([["live"]]);
});

// --- normalizeCommands ------------------------------------------------------

test("normalize: bare name strings (today's init message) pass through", () => {
  expect(normalizeCommands(["compact", "review"])).toEqual([
    { name: "compact", desc: "" },
    { name: "review", desc: "" },
  ]);
});

test("normalize: objects keep their description; argumentHint is the fallback", () => {
  expect(
    normalizeCommands([
      { name: "deploy", description: "Ship the current branch" },
      { name: "review", argumentHint: "[pr-number]" },
    ]),
  ).toEqual([
    { name: "deploy", desc: "Ship the current branch" },
    { name: "review", desc: "[pr-number]" },
  ]);
});

test("normalize: non-user-invocable and malformed entries are dropped", () => {
  expect(
    normalizeCommands([
      { name: "internal", description: "hidden", userInvocable: false },
      { description: "nameless" },
      null,
      42,
      { name: "ok" },
    ]),
  ).toEqual([{ name: "ok", desc: "" }]);
});

test("normalize: a non-array is an empty list", () => {
  expect(normalizeCommands(undefined)).toEqual([]);
  expect(normalizeCommands("compact")).toEqual([]);
});
