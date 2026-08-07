// Fence-tag → grammar resolution and span building (ui/src/codeBlocks.js),
// against the real vendored CodeMirror bundle (it imports cleanly under bun —
// no DOM is touched at module load). highlightInto needs `document` at call
// time only, so a tiny stub stands in: enough to record the exact nodes and
// classes produced, which is the safety property under test — every character
// reaches the DOM as text, and the only markup is spans with table classes.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { highlightInto } from "../src/codeBlocks.js";

function fakeNode(tag) {
  return {
    tag,
    className: "",
    children: [],
    _text: "",
    set textContent(v) { this._text = v; },
    get textContent() { return this._text; },
    appendChild(c) { this.children.push(c); },
  };
}

const hadDocument = "document" in globalThis;
beforeAll(() => {
  globalThis.document = {
    createElement: (tag) => fakeNode(tag),
    createTextNode: (text) => ({ text }),
  };
});
afterAll(() => {
  if (!hadDocument) delete globalThis.document;
});

// Reassemble the rendered text: text nodes + span textContent, in order.
function flatten(parent) {
  return parent.children
    .map((c) => (c.text !== undefined ? c.text : c.textContent))
    .join("");
}

function classesOf(parent) {
  return parent.children.filter((c) => c.tag === "span").map((c) => c.className);
}

test("known fence tag highlights: js strings/comments/keywords", () => {
  const parent = fakeNode("pre");
  const code = 'const x = "hi"; // note';
  expect(highlightInto(parent, code, "js")).toBe(true);
  expect(flatten(parent)).toBe(code); // lossless: every character survives
  const classes = classesOf(parent);
  expect(classes).toContain("hl-kw"); // const
  expect(classes).toContain("hl-str"); // "hi"
  expect(classes).toContain("hl-cmt"); // // note
});

test("spelled-out fence tags resolve through the alias table", () => {
  const parent = fakeNode("pre");
  const code = "def f():\n    return 'ok'";
  expect(highlightInto(parent, code, "python")).toBe(true);
  expect(flatten(parent)).toBe(code);
  expect(classesOf(parent)).toContain("hl-kw"); // def / return
});

test("legacy StreamLanguage modes highlight too (shell)", () => {
  const parent = fakeNode("pre");
  const code = 'echo "hello" # comment';
  expect(highlightInto(parent, code, "bash")).toBe(true);
  expect(flatten(parent)).toBe(code);
  const classes = classesOf(parent);
  expect(classes).toContain("hl-str");
  expect(classes).toContain("hl-cmt");
});

test("unknown or empty fence tags fall back to plain", () => {
  const parent = fakeNode("pre");
  expect(highlightInto(parent, "whatever", "notalanguage")).toBe(false);
  expect(highlightInto(parent, "whatever", "")).toBe(false);
  expect(parent.children.length).toBe(0); // untouched — caller renders plain
});

test("markup-looking code stays text, never markup", () => {
  const parent = fakeNode("pre");
  const code = '<script>alert("xss")</script>';
  expect(highlightInto(parent, code, "html")).toBe(true);
  expect(flatten(parent)).toBe(code);
  // Only span elements are ever created, with classes from the fixed table.
  for (const c of parent.children) {
    if (c.tag !== undefined) {
      expect(c.tag).toBe("span");
      for (const cls of c.className.split(" ")) expect(cls).toMatch(/^hl-/);
    }
  }
});
