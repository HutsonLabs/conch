// Regression for issue #12: very large markdown payloads (background-agent
// completion reports) must render as structured markdown — headings, lists and
// fences as real elements, newlines intact inside code — with no size cutoff
// or bail-out to free text anywhere in the renderer.
//
// bun has no DOM, and markdown.js only touches `document` at call time, so a
// minimal stub is enough: createElement/createTextNode, appendChild,
// textContent get/set. Everything the renderer emits lands via textContent /
// createTextNode (its XSS contract), which this stub reproduces faithfully.
import { test, expect } from "bun:test";

class FakeText {
  constructor(text) { this.text = String(text); }
  get textContent() { return this.text; }
  cloneNode() { return new FakeText(this.text); }
}

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.childNodes = [];
    this.style = {};
    this.className = "";
    this.innerHTML = "";
    this.attrs = {};
    this.classList = {
      add: () => {},
      remove: () => {},
    };
  }
  appendChild(n) { this.childNodes.push(n); return n; }
  get children() { return this.childNodes.filter((c) => c instanceof FakeElement); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener() {}
  cloneNode(deep) {
    const c = new FakeElement(this.tagName);
    c.className = this.className;
    c.innerHTML = this.innerHTML;
    c.attrs = { ...this.attrs };
    if (deep) c.childNodes = this.childNodes.map((n) => n.cloneNode(true));
    return c;
  }
  set textContent(v) {
    this.childNodes = v === "" || v == null ? [] : [new FakeText(v)];
  }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(""); }
}

// Imported before the stub goes up: markdown.js pulls in the vendored
// CodeMirror (codeBlocks.js), which reads `document.documentElement` once at
// load. Loaded under this stub it would throw, and bun's module cache would
// hand the broken module to every later test file in the same run.
const { renderMarkdown } = await import("../src/markdown.js");

globalThis.document = {
  createElement: (tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeText(text),
};

function collect(el, tag, out = []) {
  for (const c of el.children ?? []) {
    if (c.tagName === tag) out.push(c);
    collect(c, tag, out);
  }
  return out;
}

// A >10KB multi-section report shaped like the real repro ("background task
// completed — I have enough to report. ## Chat feature inventory …").
function bigReport() {
  let md = "I have enough to report.\n\n";
  for (let s = 1; s <= 40; s++) {
    md += `## Section ${s} inventory\n\n`;
    md += `Prose paragraph for section ${s}, long enough to matter and to `;
    md += `carry some **bold** and \`code\` inline.\n\n`;
    md += `- item one of section ${s}\n- item two of section ${s}\n- item three of section ${s}\n\n`;
    md += "```js\n" + `const section = ${s};\nfunction f${s}() {\n  return ${s};\n}\n` + "```\n\n";
  }
  return md;
}

test("a >10KB multi-section report renders as structured markdown, not free text", () => {
  const md = bigReport();
  expect(md.length).toBeGreaterThan(10_000);
  const root = new FakeElement("div");
  renderMarkdown(root, md);

  // Every section survived — no size cutoff truncated the tail.
  const h2 = collect(root, "H2");
  expect(h2.length).toBe(40);
  expect(h2[0].textContent).toBe("Section 1 inventory");
  expect(h2[39].textContent).toBe("Section 40 inventory");

  // Lists are real ULs with real LIs, not run-on prose.
  const uls = collect(root, "UL");
  expect(uls.length).toBe(40);
  expect(collect(root, "LI").length).toBe(120);

  // Fences are PRE blocks with their interior newlines byte-for-byte intact.
  const pres = collect(root, "PRE");
  expect(pres.length).toBe(40);
  expect(pres[6].textContent).toBe("const section = 7;\nfunction f7() {\n  return 7;\n}");

  // Nothing rendered as one flat text run: the root holds structured children,
  // and the report's markup never shows literally in a paragraph.
  const paragraphs = collect(root, "P");
  expect(paragraphs.length).toBeGreaterThan(0);
  for (const p of paragraphs) {
    expect(p.textContent).not.toContain("##");
    expect(p.textContent).not.toContain("```");
  }
});

test("headings, list, and fence structure survive in a small sanity document", () => {
  const root = new FakeElement("div");
  renderMarkdown(root, "# T\n\ntext\n\n- a\n- b\n\n```\nx\ny\n```\n");
  expect(collect(root, "H1").length).toBe(1);
  expect(collect(root, "LI").map((li) => li.textContent)).toEqual(["a", "b"]);
  expect(collect(root, "PRE")[0].textContent).toBe("x\ny");
});

// Nested lists: an indented list line belongs to the item above it, at any
// depth, rather than being folded into that item's text.
function childList(li) {
  return li.children.find((c) => c.tagName === "UL" || c.tagName === "OL");
}
// The item's own words, without any nested list's text mixed in.
function ownText(li) {
  return li.childNodes
    .filter((c) => c.tagName !== "UL" && c.tagName !== "OL")
    .map((c) => c.textContent)
    .join("");
}

test("a nested bullet list becomes a child UL, not run-on text", () => {
  const root = new FakeElement("div");
  renderMarkdown(root, "- a\n  - a1\n  - a2\n- b\n");
  const top = collect(root, "UL")[0];
  expect(top.children.map(ownText)).toEqual(["a", "b"]);
  const nested = childList(top.children[0]);
  expect(nested.tagName).toBe("UL");
  expect(nested.children.map(ownText)).toEqual(["a1", "a2"]);
  expect(childList(top.children[1])).toBeUndefined();
});

test("nesting recurses to depth 3", () => {
  const root = new FakeElement("div");
  renderMarkdown(root, "- a\n  - b\n    - c\n");
  const l1 = collect(root, "UL")[0];
  const l2 = childList(l1.children[0]);
  const l3 = childList(l2.children[0]);
  expect(ownText(l1.children[0])).toBe("a");
  expect(ownText(l2.children[0])).toBe("b");
  expect(ownText(l3.children[0])).toBe("c");
  expect(childList(l3.children[0])).toBeUndefined();
});

test("a bullet list nests an ordered list and vice versa", () => {
  const root = new FakeElement("div");
  renderMarkdown(root, "- a\n  1. one\n  2. two\n\n1. x\n   - y\n");
  const ul = collect(root, "UL")[0];
  const inner = childList(ul.children[0]);
  expect(inner.tagName).toBe("OL");
  expect(inner.children.map(ownText)).toEqual(["one", "two"]);

  const ol = collect(root, "OL").find((l) => l !== inner);
  expect(ownText(ol.children[0])).toBe("x");
  expect(childList(ol.children[0]).tagName).toBe("UL");
  expect(ownText(childList(ol.children[0]).children[0])).toBe("y");
});

test("an ordered list starts at its first marker", () => {
  const root = new FakeElement("div");
  renderMarkdown(root, "3. c\n4. d\n");
  const ol = collect(root, "OL")[0];
  expect(ol.attrs.start).toBe("3");
  expect(ol.children.map(ownText)).toEqual(["c", "d"]);

  const plain = new FakeElement("div");
  renderMarkdown(plain, "1. a\n2. b\n");
  expect(collect(plain, "OL")[0].attrs.start).toBeUndefined();
});

test("dedenting closes the child list and continues the parent", () => {
  const root = new FakeElement("div");
  renderMarkdown(root, "- a\n  - a1\n    - a1a\n  - a2\n- b\n- c\n");
  const top = collect(root, "UL")[0];
  expect(top.children.map(ownText)).toEqual(["a", "b", "c"]);
  const l2 = childList(top.children[0]);
  expect(l2.children.map(ownText)).toEqual(["a1", "a2"]);
  expect(childList(l2.children[0]).children.map(ownText)).toEqual(["a1a"]);
  expect(childList(l2.children[1])).toBeUndefined();
});

test("an indented non-list line is still lazy continuation of its item", () => {
  const root = new FakeElement("div");
  renderMarkdown(root, "- a wrapped\n  item\n  - child\n- b\n");
  const top = collect(root, "UL")[0];
  expect(ownText(top.children[0])).toBe("a wrapped item");
  expect(childList(top.children[0]).children.map(ownText)).toEqual(["child"]);
  expect(ownText(top.children[1])).toBe("b");
});
