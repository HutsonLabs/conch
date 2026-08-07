// Pins the withholding logic in ui/src/clip.js: truncation plans render a
// visible expander instead of a silent cut, and tool_result image blocks make
// it to the transcript instead of being filtered out.
import { test, expect } from "bun:test";
import {
  clipPlan, toolResultParts, TOOL_RESULT_CLIP, PERM_DETAIL_CLIP,
} from "../src/clip.js";

// --- clipPlan ----------------------------------------------------------------

test("text at or under the limit shows whole, nothing withheld", () => {
  expect(clipPlan("hello", 10)).toEqual({ head: "hello", hidden: 0 });
  expect(clipPlan("exactly10!", 10)).toEqual({ head: "exactly10!", hidden: 0 });
});

test("text over the limit clips to the head and counts the remainder", () => {
  const { head, hidden } = clipPlan("a".repeat(4100), TOOL_RESULT_CLIP);
  expect(head.length).toBe(TOOL_RESULT_CLIP);
  expect(hidden).toBe(100);
});

test("the permission-detail limit clips the same way", () => {
  const { head, hidden } = clipPlan("x".repeat(2001), PERM_DETAIL_CLIP);
  expect(head.length).toBe(PERM_DETAIL_CLIP);
  expect(hidden).toBe(1);
});

test("null/undefined text is an empty, unclipped plan", () => {
  expect(clipPlan(null, 10)).toEqual({ head: "", hidden: 0 });
  expect(clipPlan(undefined, 10)).toEqual({ head: "", hidden: 0 });
});

// --- toolResultParts ---------------------------------------------------------

test("string content is all text, no images", () => {
  expect(toolResultParts("plain output")).toEqual({ text: "plain output", images: [] });
});

test("text blocks join with newlines, exactly like the old filter", () => {
  const { text, images } = toolResultParts([
    { type: "text", text: "line one" },
    { type: "text", text: "line two" },
  ]);
  expect(text).toBe("line one\nline two");
  expect(images).toEqual([]);
});

test("base64 image blocks become data-URI entries alongside the text", () => {
  const { text, images } = toolResultParts([
    { type: "text", text: "a screenshot:" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
  ]);
  expect(text).toBe("a screenshot:");
  expect(images).toEqual([
    { src: "data:image/png;base64,AAAA", mediaType: "image/png" },
  ]);
});

test("non-image media types and non-base64 sources are refused (the src lands in <img>)", () => {
  const { images } = toolResultParts([
    { type: "image", source: { type: "base64", media_type: "text/html", data: "AAAA" } },
    { type: "image", source: { type: "base64", media_type: "image/svg+xml;x", data: "AAAA" } },
    { type: "image", source: { type: "url", url: "https://example.com/x.png" } },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
    { type: "image" },
  ]);
  expect(images).toEqual([]);
});

test("malformed content shapes yield an empty result, never a throw", () => {
  expect(toolResultParts(null)).toEqual({ text: "", images: [] });
  expect(toolResultParts({ nope: 1 })).toEqual({ text: "", images: [] });
  expect(toolResultParts([null, 42, { type: "text" }])).toEqual({ text: "", images: [] });
});
