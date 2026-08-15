// Pins the editor → chat back-link index (ui/src/editLinks.js, #7): path → the
// message that edited it, for this session only.
//
// Liveness is injected, so the store is exercised without a DOM — in the app
// it asks the recorded element whether it is still in the log, which is how a
// re-attach or a resume (both of which clear the transcript) retire every
// back-link instead of leaving chips that scroll nowhere.
import { test, expect } from "bun:test";
import { createEditIndex, editChipTitle, EDIT_CAP } from "../src/editLinks.js";

// Entries stand in for tool-run elements; `live` is what isConnected would say.
const entry = (id, live = true) => ({ id, live, tool: "Edit" });
const idx = (opts = {}) => createEditIndex({ isLive: (e) => !!e?.live, ...opts });

test("an edit is found again by its path", () => {
  const i = idx();
  i.note("/repo/a.js", entry("run1"));
  expect(i.get("/repo/a.js").id).toBe("run1");
  expect(i.get("/repo/other.js")).toBeNull();
});

test("the newest edit of a file wins — that is the message to jump to", () => {
  const i = idx();
  i.note("/repo/a.js", entry("first"));
  i.note("/repo/a.js", entry("second"));
  expect(i.get("/repo/a.js").id).toBe("second");
  expect(i.size).toBe(1);
});

test("an entry whose message has left the log stops answering, and is dropped", () => {
  const i = idx();
  i.note("/repo/a.js", entry("gone", false));
  expect(i.get("/repo/a.js")).toBeNull();
  expect(i.size).toBe(0); // not left behind to be re-checked forever
});

test("prune clears a whole log's worth of dead entries and says how many", () => {
  const i = idx();
  i.note("/repo/a.js", entry("a", true));
  i.note("/repo/b.js", entry("b", false));
  i.note("/repo/c.js", entry("c", false));
  expect(i.prune()).toBe(2);
  expect(i.size).toBe(1);
  expect(i.get("/repo/a.js").id).toBe("a");
});

test("the cap drops the files touched longest ago", () => {
  const i = idx({ cap: 2 });
  i.note("/a", entry("a"));
  i.note("/b", entry("b"));
  i.note("/c", entry("c"));
  expect(i.size).toBe(2);
  expect(i.get("/a")).toBeNull();
  expect(i.get("/c").id).toBe("c");
});

test("re-editing an old file makes it recent again", () => {
  const i = idx({ cap: 2 });
  i.note("/a", entry("a1"));
  i.note("/b", entry("b1"));
  i.note("/a", entry("a2")); // /a is the freshest now, /b the oldest
  i.note("/c", entry("c1"));
  expect(i.get("/b")).toBeNull();
  expect(i.get("/a").id).toBe("a2");
});

test("nothing to file is filed", () => {
  const i = idx();
  expect(i.note("", entry("x"))).toBeNull();
  expect(i.note("/a", null)).toBeNull();
  expect(i.size).toBe(0);
  expect(i.get(null)).toBeNull();
});

test("clear empties the index (a workspace switch)", () => {
  const i = idx();
  i.note("/a", entry("a"));
  i.clear();
  expect(i.size).toBe(0);
});

test("the default cap is a session's worth of files, not a turn's", () => {
  expect(EDIT_CAP).toBeGreaterThanOrEqual(50);
});

test("the chip names the tool, because 'wrote' and 'edited' are different claims", () => {
  expect(editChipTitle({ tool: "Write" })).toStartWith("Claude wrote this file");
  expect(editChipTitle({ tool: "MultiEdit" })).toStartWith("Claude edited this file (MultiEdit)");
  expect(editChipTitle({})).toBe(
    "Claude edited this file in this session — click to show the message",
  );
  expect(editChipTitle(null)).toContain("click to show the message");
});
