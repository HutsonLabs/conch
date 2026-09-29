// preview.js's routing table and hex dump. The rendering half needs a DOM and
// is exercised in the app; what's pinned here is the part that decides which
// files never reach CodeMirror at all — and the byte formatting, which is the
// only place in the module where an off-by-one would be silent.
import { test, expect } from "bun:test";
import {
  previewKind, osOwns, dualView, isMarkdown, mimeFor, hexDump, HEX_LIMIT, readsText, viewLabel,
} from "../src/preview.js";

test("known binary formats route to their viewer", () => {
  expect(previewKind("/a/b/shot.PNG")).toBe("image");
  expect(previewKind("cat.jpeg")).toBe("image");
  expect(previewKind("/tmp/clip.mp4")).toBe("media");
  expect(previewKind("song.flac")).toBe("media");
  expect(previewKind("/w/analysis.ipynb")).toBe("notebook");
});

test("source files and unknown extensions stay in the editor", () => {
  expect(previewKind("main.rs")).toBe(null);
  expect(previewKind("logo.svg")).toBe(null); // source, not an image to us
  expect(previewKind("Makefile")).toBe(null);
  expect(previewKind("archive.tar.gz")).toBe(null); // no viewer; hex or hand-off
  expect(previewKind("")).toBe(null);
  expect(previewKind(".gitignore")).toBe(null); // a dotfile is not an extension
});

test("PDFs go to the OS on the desktop and preview in a browser", () => {
  expect(previewKind("/docs/spec.pdf")).toBe(null);
  expect(previewKind("/docs/spec.pdf", { gui: false })).toBe("pdf");
  expect(osOwns("/docs/spec.pdf")).toBe(true);
  expect(osOwns("/docs/spec.png")).toBe(false);
});

test("files that read two ways open as source but can be toggled", () => {
  // An SVG is markup you edit: it opens in the editor, and the toggle renders it.
  expect(previewKind("logo.svg")).toBe(null);
  expect(dualView("logo.svg")).toBe("image");
  expect(mimeFor("logo.svg")).toBe("image/svg+xml");
  // A notebook is the other way round: rendered by default, source on request.
  expect(previewKind("run.ipynb")).toBe("notebook");
  expect(dualView("run.ipynb")).toBe("notebook");
  // A drawing is like a notebook: the picture first, its JSON on request.
  expect(previewKind("/d/flow.excalidraw")).toBe("drawing");
  expect(dualView("flow.excalidraw")).toBe("drawing");
  // Everything else has exactly one view.
  expect(dualView("shot.png")).toBe(null);
  expect(dualView("main.rs")).toBe(null);
});

test("an .excalidraw scene opens in the editor, on a remote anchor too", () => {
  // It's read as text like a notebook (editor.js), not handed to the OS — the
  // <excali-editor> is ours (ui/vendor/excali), and nothing about it is
  // platform-specific.
  expect(previewKind("Flow.EXCALIDRAW")).toBe("drawing");
  expect(previewKind("/d/flow.excalidraw", { gui: false })).toBe("drawing");
  expect(osOwns("/d/flow.excalidraw")).toBe(false);
  expect(readsText("drawing")).toBe(true);
  expect(viewLabel("drawing")).toBe("the drawing");
  expect(mimeFor("flow.excalidraw")).toBe("application/json");
});

test("the read-only canvas stays one setting away", () => {
  // excalidrawReadOnly (settings.js) routes a scene to the old canvas view,
  // and the header's toggle flips between it and the JSON, as before.
  const ro = { drawingReadOnly: true };
  expect(previewKind("/d/flow.excalidraw", ro)).toBe("canvas");
  expect(previewKind("/d/flow.excalidraw", { gui: false, ...ro })).toBe("canvas");
  expect(dualView("flow.excalidraw", ro)).toBe("canvas");
  // The flag is about drawings only: every other type routes as it did.
  expect(previewKind("/w/analysis.ipynb", ro)).toBe("notebook");
  expect(dualView("logo.svg", ro)).toBe("image");
  expect(previewKind("/flows/order.bpmn", ro)).toBe("bpmn");
  // Off is the default, and the same as passing nothing.
  expect(previewKind("flow.excalidraw", { drawingReadOnly: false })).toBe("drawing");
  expect(dualView("flow.excalidraw", {})).toBe("drawing");
});

test("blob types are named so the webview will accept the object URL", () => {
  expect(mimeFor("a.png")).toBe("image/png");
  expect(mimeFor("a.JPG")).toBe("image/jpeg");
  expect(mimeFor("a.webm")).toBe("video/webm");
  expect(mimeFor("a.unknown")).toBe("");
});

test("hex dump lays out xxd-style rows", () => {
  const bytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x00, 0x41]);
  const [row] = hexDump(bytes).split("\n");
  expect(row).toBe(
    "00000000  7f 45 4c 46 02 00 41                              |.ELF..A|",
  );
});

test("a full row keeps the mid-row gap and all 16 bytes", () => {
  const bytes = new Uint8Array(Array.from({ length: 32 }, (_, i) => 0x41 + i));
  const rows = hexDump(bytes).split("\n");
  expect(rows).toHaveLength(2);
  expect(rows[1].startsWith("00000010  ")).toBe(true);
  expect(rows[0].endsWith("|ABCDEFGHIJKLMNOP|")).toBe(true);
  // Two spaces between the 8th and 9th byte columns.
  expect(rows[0]).toContain("41 42 43 44 45 46 47 48  49");
});

test("the dump stops at the limit rather than rendering a whole disk image", () => {
  const bytes = new Uint8Array(HEX_LIMIT + 4096);
  expect(hexDump(bytes).split("\n")).toHaveLength(HEX_LIMIT / 16);
  expect(hexDump(bytes, 32).split("\n")).toHaveLength(2);
});

// --- Markdown and HTML: source first, rendered on request (#7, #4) ---------

test("markdown opens as source, and the header's toggle stays out of it", () => {
  // You edit markdown, and the editor already draws the document as you type
  // — headings sized, lists hung, tables laid out. So the rendered copy is a
  // chord (⌘⌥M → editor.js showMarkdownPreview) rather than a button, and
  // dualView naming null is what hides the button (paintRenderToggle).
  expect(previewKind("README.md")).toBe(null);
  expect(previewKind("/docs/spec.markdown")).toBe(null);
  expect(previewKind("notes.MD")).toBe(null);
  expect(dualView("README.md")).toBe(null);
  expect(dualView("/docs/spec.markdown")).toBe(null);
  expect(dualView("guide.mdx")).toBe(null);
  expect(mimeFor("README.md")).toBe("text/markdown");
});

test("isMarkdown is how the chord recognises what dualView won't name", () => {
  expect(isMarkdown("README.md")).toBe(true);
  expect(isMarkdown("/docs/spec.MARKDOWN")).toBe(true);
  expect(isMarkdown("guide.mdx")).toBe(true);
  expect(isMarkdown("index.html")).toBe(false);
  expect(isMarkdown("main.rs")).toBe(false);
  expect(isMarkdown("")).toBe(false);
});

test("the markdown view is still real — the chord's tab renders as text", () => {
  // Nothing routes to it on its own any more, so this is the guard on the
  // plumbing ⌘⌥M relies on: a forced markdown tab reads text, not bytes.
  expect(readsText("markdown")).toBe(true);
});

test("html opens as source and toggles to the rendered page", () => {
  expect(previewKind("index.html")).toBe(null);
  expect(previewKind("/site/about.htm")).toBe(null);
  expect(dualView("index.html")).toBe("html");
  expect(dualView("/site/about.HTM")).toBe("html");
  expect(mimeFor("index.html")).toBe("text/html");
  // The desktop build renders it itself — it never hands HTML to the OS.
  expect(osOwns("index.html")).toBe(false);
});

test("views backed by text are read as text, not as bytes", () => {
  // editor.js picks fs_read_text vs fs_read_bytes from this.
  expect(readsText("markdown")).toBe(true);
  expect(readsText("html")).toBe(true);
  expect(readsText("notebook")).toBe(true);
  expect(readsText("canvas")).toBe(true);
  expect(readsText("image")).toBe(false);
  expect(readsText("media")).toBe(false);
  expect(readsText("hex")).toBe(false);
});

test("every dual view names itself for the toggle's tooltip", () => {
  // The header button says "Show the drawing", not "Show the canvas".
  expect(viewLabel("image")).toBe("the image");
  expect(viewLabel("notebook")).toBe("the rendered notebook");
  expect(viewLabel("canvas")).toBe("the drawing");
  // Markdown has no row: the toggle never sees a markdown tab (dualView is
  // null for one), so the label would only be there to drift.
  expect(viewLabel("markdown")).toBe("the rendered view");
  expect(viewLabel("html")).toBe("the rendered page");
  // Anything unnamed still produces a sentence rather than "Show undefined".
  expect(viewLabel("nonesuch")).toBe("the rendered view");
});

test("a .bpmn file opens as the diagram, with its XML behind the toggle", () => {
  // Unlike .excalidraw this one is editable, so the diagram is not just the
  // default view — it's the one you work in. The XML is the escape hatch.
  expect(previewKind("/flows/order.bpmn")).toBe("bpmn");
  expect(previewKind("ORDER.BPMN")).toBe("bpmn");
  expect(dualView("/flows/order.bpmn")).toBe("bpmn");
  expect(readsText("bpmn")).toBe(true);
  expect(viewLabel("bpmn")).toBe("the diagram");
  expect(mimeFor("order.bpmn")).toBe("application/xml");
  // It's ours to edit, never the OS's to open.
  expect(osOwns("order.bpmn")).toBe(false);
});
