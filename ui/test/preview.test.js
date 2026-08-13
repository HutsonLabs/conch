// preview.js's routing table and hex dump. The rendering half needs a DOM and
// is exercised in the app; what's pinned here is the part that decides which
// files never reach CodeMirror at all — and the byte formatting, which is the
// only place in the module where an off-by-one would be silent.
import { test, expect } from "bun:test";
import { previewKind, osOwns, dualView, mimeFor, hexDump, HEX_LIMIT } from "../src/preview.js";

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
  expect(previewKind("/d/flow.excalidraw")).toBe("canvas");
  expect(dualView("flow.excalidraw")).toBe("canvas");
  // Everything else has exactly one view.
  expect(dualView("shot.png")).toBe(null);
  expect(dualView("main.rs")).toBe(null);
});

test("an .excalidraw scene opens as the drawing, on a remote anchor too", () => {
  // It's read as text like a notebook (editor.js), not handed to the OS — the
  // canvas is ours to draw, and nothing about it is platform-specific.
  expect(previewKind("Flow.EXCALIDRAW")).toBe("canvas");
  expect(previewKind("/d/flow.excalidraw", { gui: false })).toBe("canvas");
  expect(osOwns("/d/flow.excalidraw")).toBe(false);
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
