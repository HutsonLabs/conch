// Pins the per-conversation draft semantics (ui/src/composerDraft.js): a tab
// switch stashes the composer's text on the conversation being left and
// restores the incoming one's, a stash mid-history-browse keeps the pre-browse
// draft (not the recalled entry) and exits browse mode, and the persisted map
// only ever holds non-empty leftovers.
import { test, expect } from "bun:test";
import { stashDraft, restoreDraft, withDraft, savedDraft } from "../src/composerDraft.js";

const conv = (over = {}) => ({ draft: "", histIdx: -1, ...over });

test("stash stores the composer text; restore returns it", () => {
  const c = conv();
  stashDraft(c, "half a thought");
  expect(c.draft).toBe("half a thought");
  expect(restoreDraft(c)).toBe("half a thought");
});

test("stash returns the draft to persist", () => {
  expect(stashDraft(conv(), "abc")).toBe("abc");
});

test("switching away and back round-trips through two conversations", () => {
  const a = conv();
  const b = conv({ draft: "b's earlier text" });
  // Leaving a for b:
  stashDraft(a, "typing in a");
  expect(restoreDraft(b)).toBe("b's earlier text");
  // Leaving b for a (composer shows b's restored text, untouched):
  stashDraft(b, "b's earlier text");
  expect(restoreDraft(a)).toBe("typing in a");
});

test("stash mid-history-browse keeps the pre-browse draft, not the recalled entry", () => {
  // historyNav (claude.js) stashed "my draft" into conv.draft when browsing
  // began; the composer currently shows an old prompt from history.
  const c = conv({ draft: "my draft", histIdx: 2 });
  const persisted = stashDraft(c, "some old prompt from history");
  expect(c.draft).toBe("my draft");
  expect(persisted).toBe("my draft");
  // …and browse mode is left, so the restore shows the draft, not the entry.
  expect(c.histIdx).toBe(-1);
  expect(restoreDraft(c)).toBe("my draft");
});

test("restore tolerates a conversation with no draft", () => {
  expect(restoreDraft({ histIdx: -1 })).toBe("");
  expect(restoreDraft({ draft: null, histIdx: -1 })).toBe("");
});

// --- persisted map -----------------------------------------------------------

test("withDraft sets and clears keys without mutating the input", () => {
  const base = { a: "one" };
  const withB = withDraft(base, "b", "two");
  expect(withB).toEqual({ a: "one", b: "two" });
  expect(base).toEqual({ a: "one" }); // untouched
  // Empty text removes the key entirely — no tombstones.
  const cleared = withDraft(withB, "a", "");
  expect(cleared).toEqual({ b: "two" });
  expect("a" in cleared).toBe(false);
});

test("withDraft tolerates a missing map (first launch)", () => {
  expect(withDraft(undefined, "k", "v")).toEqual({ k: "v" });
  expect(withDraft(null, "k", "")).toEqual({});
});

test("savedDraft reads back only real strings", () => {
  expect(savedDraft({ k: "v" }, "k")).toBe("v");
  expect(savedDraft({ k: "v" }, "missing")).toBe("");
  expect(savedDraft(undefined, "k")).toBe("");
  expect(savedDraft({ k: 42 }, "k")).toBe(""); // corrupt storage shape
});
