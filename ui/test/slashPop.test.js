// Pins the "/" popup's wiring half (ui/src/slashPop.js, #63 — mockup
// 03-skills.html): rows carry a source badge when provenance is known (panel
// entries included), the hint footer renders verbatim from SLASH_FOOTER,
// ↹ completes without running while ↵ runs and ⌘↵ opens SKILL.md, and the
// ⌘↵ resolution opens the first static candidate that exists — or, for a
// plugin command, searches the plugin cache by basename and filters the hits
// by path (fs_search matches file names only; a "name/SKILL.md" query would
// never hit).
//
// bun has no DOM, and slashPop.js (via dom.js) touches `document` only at
// call time, so the minimal stub markdown.test.js uses is enough here too.
import { test, expect } from "bun:test";

class FakeText {
  constructor(text) { this.nodeText = String(text); }
  get textContent() { return this.nodeText; }
}

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = "";
    this.childNodes = [];
    this.ownText = "";
  }
  appendChild(n) { this.childNodes.push(n); return n; }
  get children() { return this.childNodes.filter((c) => c instanceof FakeElement); }
  addEventListener() {}
  set textContent(v) {
    this.childNodes = [];
    this.ownText = v == null ? "" : String(v);
  }
  get textContent() {
    return this.ownText + this.childNodes.map((c) => c.textContent).join("");
  }
}

globalThis.document = {
  createElement: (tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeText(text),
};

const { srcBadge, slashFooter, popKeyAction, openSkillDoc } =
  await import("../src/slashPop.js");
const { SLASH_FOOTER } = await import("../src/typeahead.js");

// --- srcBadge: the row's provenance badge -----------------------------------

test("badge: a known source renders <span class='src-tag src-<src>'>", () => {
  for (const src of ["project", "user", "plugin"]) {
    const b = srcBadge(src);
    expect(b.tagName).toBe("SPAN");
    expect(b.className).toBe(`src-tag src-${src}`);
    expect(b.textContent).toBe(src);
  }
});

test("badge: the panel's own commands are tagged panel", () => {
  const b = srcBadge("panel");
  expect(b.className).toBe("src-tag src-panel");
  expect(b.textContent).toBe("panel");
});

test("badge: unknown provenance renders no badge at all", () => {
  expect(srcBadge(null)).toBe(null);
  expect(srcBadge("")).toBe(null);
  expect(srcBadge(undefined)).toBe(null);
});

// --- slashFooter: the hint footer, from the data model -----------------------

test("footer: renders SLASH_FOOTER verbatim — every hint, keys bolded", () => {
  const foot = slashFooter();
  expect(foot.className).toBe("qopen-foot");
  const spans = foot.children;
  expect(spans.length).toBe(SLASH_FOOTER.hints.length + 1);
  SLASH_FOOTER.hints.forEach(([key, hint], i) => {
    expect(spans[i].className).toBe("qf-hint");
    expect(spans[i].children[0].tagName).toBe("B");
    expect(spans[i].children[0].textContent).toBe(key);
    expect(spans[i].textContent).toBe(`${key} ${hint}`);
  });
  expect(foot.textContent).toContain("↹ complete");
  expect(foot.textContent).toContain("↵ run");
  expect(foot.textContent).toContain("⌘↵ open SKILL.md");
  expect(foot.textContent).toContain("esc dismiss");
});

test("footer: the provenance note is the right-aligned last span", () => {
  const note = slashFooter().children.at(-1);
  expect(note.className).toBe("qf-note");
  expect(note.textContent).toBe("from the CLI init message — the TUI's own list");
});

// --- popKeyAction: ↹ complete vs ↵ run vs ⌘↵ open ---------------------------

const key = (k, mods = {}) => ({ key: k, metaKey: false, ctrlKey: false, ...mods });

test("keys: Tab completes — it never runs", () => {
  expect(popKeyAction(key("Tab"))).toBe("complete");
});

test("keys: plain Enter runs", () => {
  expect(popKeyAction(key("Enter"))).toBe("run");
});

test("keys: ⌘↵ (and ctrl↵) opens the SKILL.md instead of running", () => {
  expect(popKeyAction(key("Enter", { metaKey: true }))).toBe("open-doc");
  expect(popKeyAction(key("Enter", { ctrlKey: true }))).toBe("open-doc");
});

test("keys: arrows navigate, esc dismisses, anything else falls through", () => {
  expect(popKeyAction(key("ArrowDown"))).toBe("next");
  expect(popKeyAction(key("ArrowUp"))).toBe("prev");
  expect(popKeyAction(key("Escape"))).toBe("dismiss");
  expect(popKeyAction(key("a"))).toBe(null);
  expect(popKeyAction(key("Backspace"))).toBe(null);
});

// --- openSkillDoc: ⌘↵'s resolve-and-open sequence ----------------------------

/// Deps harness: `existing` is the set of paths that exist; `hits` is what
/// fs_search returns. Records every probe, search, and open.
function deps({ existing = [], hits = [] } = {}) {
  const calls = { probed: [], searched: [], opened: [] };
  return {
    calls,
    cwd: "/ws/app",
    home: "/Users/h",
    exists: async (p) => { calls.probed.push(p); return existing.includes(p); },
    open: async (p) => { calls.opened.push(p); },
    search: async (q) => { calls.searched.push(q); return hits; },
  };
}

test("⌘↵ static: candidates are probed in order; the first hit opens", async () => {
  const d = deps({ existing: ["/ws/app/.claude/skills/release/SKILL.md"] });
  const opened = await openSkillDoc({ name: "release", src: "project" }, d);
  expect(opened).toBe("/ws/app/.claude/skills/release/SKILL.md");
  expect(d.calls.probed).toEqual(["/ws/app/.claude/skills/release/SKILL.md"]);
  expect(d.calls.opened).toEqual([opened]);
  expect(d.calls.searched).toEqual([]); // static sources never search
});

test("⌘↵ static: falls to the single-file commands form when skills/ misses", async () => {
  const d = deps({ existing: ["/Users/h/.claude/commands/simplify.md"] });
  const opened = await openSkillDoc({ name: "simplify", src: "user" }, d);
  expect(opened).toBe("/Users/h/.claude/commands/simplify.md");
  expect(d.calls.probed).toEqual([
    "/Users/h/.claude/skills/simplify/SKILL.md",
    "/Users/h/.claude/commands/simplify.md",
  ]);
});

test("⌘↵ search: a plugin command searches the cache by basename, filters by path", async () => {
  const d = deps({
    hits: [
      "mp/other/1.0.0/skills/deploy/SKILL.md",
      "mp/sched/2.1.0/skills/schedule/SKILL.md",
    ],
  });
  const opened = await openSkillDoc({ name: "schedule", src: "plugin" }, d);
  // The query fs_search actually receives is name-shaped (it matches file
  // names only); the path-shaped target query is applied to the hits here.
  expect(d.calls.searched).toEqual([
    { root: "/Users/h/.claude/plugins/cache", query: "SKILL.md" },
  ]);
  expect(opened).toBe(
    "/Users/h/.claude/plugins/cache/mp/sched/2.1.0/skills/schedule/SKILL.md",
  );
  expect(d.calls.opened).toEqual([opened]);
});

test("⌘↵ search: no matching hit opens nothing", async () => {
  const d = deps({ hits: ["mp/other/1.0.0/skills/deploy/SKILL.md"] });
  expect(await openSkillDoc({ name: "schedule", src: "plugin" }, d)).toBe(null);
  expect(d.calls.opened).toEqual([]);
});

test("⌘↵: no target is a no-op — panel commands, unbadged builtins, @-rows", async () => {
  for (const item of [
    { name: "btw", src: "panel" },
    { name: "compact", src: null },
    { name: undefined, src: undefined }, // an @-file row has neither
  ]) {
    const d = deps();
    expect(await openSkillDoc(item, d)).toBe(null);
    expect(d.calls.probed).toEqual([]);
    expect(d.calls.opened).toEqual([]);
    expect(d.calls.searched).toEqual([]);
  }
});

test("⌘↵: nothing on disk and nothing found → null, never a stray open", async () => {
  const d = deps();
  expect(await openSkillDoc({ name: "release", src: "project" }, d)).toBe(null);
  expect(d.calls.probed.length).toBe(2);
  expect(d.calls.opened).toEqual([]);
});
