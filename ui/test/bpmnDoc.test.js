// The pure half of the BPMN editor (#2): what counts as a BPMN file, what a
// blank one should contain, and whether an export is worth writing to disk.
//
// bpmn-js itself needs a DOM and is exercised in the app. What's pinned here
// is everything that decides *whether to write to the user's file*, which is
// the only part of this feature that can lose work.
import { test, expect } from "bun:test";
import { diagramSource, isEmptyDiagram, worthSaving, importMessage } from "../src/bpmnDoc.js";

test("a file with contents is imported as-is", () => {
  const xml = '<?xml version="1.0"?><bpmn:definitions/>';
  expect(diagramSource(xml)).toBe(xml);
});

test("a blank file becomes a blank diagram rather than an import error", () => {
  // Creating `flow.bpmn` in the tree makes a 0-byte file, and bpmn-js throws
  // on an empty string. Opening one has to give you a canvas to draw on.
  for (const blank of ["", "   ", "\n\n", null, undefined]) {
    const out = diagramSource(blank);
    expect(out).toContain("bpmn:definitions");
    expect(out).toContain("bpmn:process");
    // A diagram plane, or bpmn-js imports it and renders nothing at all.
    expect(out).toContain("bpmndi:BPMNDiagram");
    expect(isEmptyDiagram(blank)).toBe(true);
  }
  expect(isEmptyDiagram("<bpmn:definitions/>")).toBe(false);
});

test("the blank diagram is valid enough to round-trip its own ids", () => {
  const out = diagramSource("");
  // The plane must point at the process it draws, or the canvas comes up empty.
  const proc = /bpmn:process id="([^"]+)"/.exec(out)?.[1];
  expect(proc).toBeTruthy();
  expect(out).toContain(`bpmnElement="${proc}"`);
});

// --- Deciding to write -----------------------------------------------------

test("an export that matches what we loaded is not written", () => {
  // bpmn-js reformats on import, so the first commandStack event would
  // otherwise write a cosmetically-different file the user never edited.
  const xml = "<bpmn:definitions>a</bpmn:definitions>";
  expect(worthSaving(xml, xml)).toBe(false);
  expect(worthSaving(xml, "<bpmn:definitions>b</bpmn:definitions>")).toBe(true);
});

test("an empty or missing export is never written over a real file", () => {
  // A failed export must not truncate the user's diagram to nothing. This is
  // the one that would actually destroy work.
  const prev = "<bpmn:definitions>real</bpmn:definitions>";
  expect(worthSaving(prev, "")).toBe(false);
  expect(worthSaving(prev, "   ")).toBe(false);
  expect(worthSaving(prev, null)).toBe(false);
  expect(worthSaving(prev, undefined)).toBe(false);
});

test("whitespace-only differences don't count as an edit", () => {
  const a = "<bpmn:definitions>  x  </bpmn:definitions>\n";
  const b = "<bpmn:definitions>  x  </bpmn:definitions>";
  expect(worthSaving(a, b)).toBe(false);
});

// --- Reporting a broken file ----------------------------------------------

test("an import failure is reported as a sentence, not as an object", () => {
  expect(importMessage(new Error("unparsable content detected"))).toBe(
    "This file isn't valid BPMN: unparsable content detected",
  );
  expect(importMessage("no root element")).toBe("This file isn't valid BPMN: no root element");
  expect(importMessage(null)).toBe("This file isn't valid BPMN.");
  expect(importMessage(new Error(""))).toBe("This file isn't valid BPMN.");
});
