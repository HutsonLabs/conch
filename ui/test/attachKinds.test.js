// Pins the composer attachment rules (ui/src/attachKinds.js): what a picked
// file classifies as, the per-kind size caps behind the error toast, and the
// content-block shapes the CLI's stream-json input actually accepts.
import { test, expect } from "bun:test";
import {
  classifyAttachment,
  sizeError,
  buildBlocks,
  textAttachmentBody,
  MAX_ATTACH_BYTES,
  FILE_ACCEPT,
} from "../src/attachKinds.js";

// --- classification ---------------------------------------------------------

test("image MIME types classify as image, whatever the extension", () => {
  expect(classifyAttachment("shot.png", "image/png")).toBe("image");
  expect(classifyAttachment("photo.jpeg", "image/jpeg")).toBe("image");
  // TIFF isn't API-supported but still routes to the canvas re-encode path.
  expect(classifyAttachment("scan.tiff", "image/tiff")).toBe("image");
  expect(classifyAttachment("weird.bin", "image/webp")).toBe("image");
});

test("PDFs classify by MIME or by extension", () => {
  expect(classifyAttachment("paper.pdf", "application/pdf")).toBe("pdf");
  // File inputs sometimes report no type at all.
  expect(classifyAttachment("paper.pdf", "")).toBe("pdf");
  expect(classifyAttachment("PAPER.PDF", "")).toBe("pdf");
});

test("text-like files classify as text via MIME, app-MIME, or extension", () => {
  expect(classifyAttachment("notes.whatever", "text/plain")).toBe("text");
  expect(classifyAttachment("data.json", "application/json")).toBe("text");
  // Source files usually arrive with an empty or generic MIME.
  expect(classifyAttachment("main.rs", "")).toBe("text");
  expect(classifyAttachment("script.PY", "application/octet-stream")).toBe("text");
  // Dotless well-known names: the whole name is the "extension".
  expect(classifyAttachment("Makefile", "")).toBe("text");
  expect(classifyAttachment("Dockerfile", "")).toBe("text");
});

test("unknown binaries are refused (null)", () => {
  expect(classifyAttachment("app.zip", "application/zip")).toBe(null);
  expect(classifyAttachment("movie.mp4", "video/mp4")).toBe(null);
  expect(classifyAttachment("blob.bin", "")).toBe(null);
  expect(classifyAttachment("", "")).toBe(null);
});

test("the file-picker accept list covers every kind the classifier takes", () => {
  expect(FILE_ACCEPT).toContain("image/*");
  expect(FILE_ACCEPT).toContain("application/pdf");
  expect(FILE_ACCEPT).toContain("text/*");
  expect(FILE_ACCEPT).toContain(".md");
});

// --- size caps ---------------------------------------------------------------

test("files at or under the cap pass; over the cap yields a message naming the file", () => {
  expect(sizeError("image", "a.png", MAX_ATTACH_BYTES.image)).toBe(null);
  expect(sizeError("text", "a.txt", 10)).toBe(null);
  const err = sizeError("pdf", "big.pdf", MAX_ATTACH_BYTES.pdf + 1);
  expect(err).toContain("big.pdf");
  expect(err).toContain("too large");
  // Text cap is well under the binary ones — it's inlined as tokens.
  expect(sizeError("text", "huge.log", MAX_ATTACH_BYTES.text + 1)).toContain("huge.log");
});

test("an unknown kind never produces a size error", () => {
  expect(sizeError("nope", "x", Number.MAX_SAFE_INTEGER)).toBe(null);
});

// --- content blocks ----------------------------------------------------------

test("no attachments → null (bare-string send path)", () => {
  expect(buildBlocks("hello", [])).toBe(null);
});

test("blocks keep attachment order, with the typed text last", () => {
  const atts = [
    { kind: "image", mediaType: "image/png", data: "AAAA" },
    { kind: "pdf", name: "spec.pdf", data: "BBBB" },
    { kind: "text", name: "notes.md", text: "# hi" },
  ];
  const blocks = buildBlocks("what do you think?", atts);
  expect(blocks.length).toBe(4);
  expect(blocks[0]).toEqual({
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "AAAA" },
  });
  expect(blocks[1]).toEqual({
    type: "document",
    source: { type: "base64", media_type: "application/pdf", data: "BBBB" },
    title: "spec.pdf",
  });
  expect(blocks[2]).toEqual({ type: "text", text: textAttachmentBody("notes.md", "# hi") });
  expect(blocks[3]).toEqual({ type: "text", text: "what do you think?" });
});

test("attachments with no typed text omit the trailing text block", () => {
  const blocks = buildBlocks("", [{ kind: "text", name: "a.txt", text: "x" }]);
  expect(blocks.length).toBe(1);
  expect(blocks[0].type).toBe("text");
});

test("the text-block header names the file ahead of its content", () => {
  const body = textAttachmentBody("notes.md", "content here");
  expect(body.startsWith("Attached file: notes.md\n")).toBe(true);
  expect(body.endsWith("content here")).toBe(true);
});
