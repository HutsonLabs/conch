// Pure decisions for the BPMN editor (#2): what a blank file should contain,
// and — the part that matters — whether an export is safe to write.
//
// bpmn-js is a real editor with a live undo stack, so it fires a change event
// often and the tempting wiring is "on change, export, write". That's how a
// failed export truncates someone's diagram to zero bytes. So every write goes
// through worthSaving first, and the rules are conservative: an empty export
// is never written, and an export identical to what we loaded isn't either
// (bpmn-js reformats on import, and that reformat is not the user's edit).
//
// No DOM, no bpmn-js — ui/test/bpmnDoc.test.js pins all of it.

/// A minimal, valid BPMN 2.0 document: one process, one diagram plane that
/// points at it. Without the plane bpmn-js imports the file happily and then
/// renders an empty canvas, which reads as "the editor is broken".
const BLANK = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"
                  xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI"
                  xmlns:dc="http://www.omg.org/spec/DD/20100524/DC"
                  id="Definitions_1"
                  targetNamespace="http://bpmn.io/schema/bpmn">
  <bpmn:process id="Process_1" isExecutable="false" />
  <bpmndi:BPMNDiagram id="BPMNDiagram_1">
    <bpmndi:BPMNPlane id="BPMNPlane_1" bpmnElement="Process_1" />
  </bpmndi:BPMNDiagram>
</bpmn:definitions>
`;

/// True when there is nothing in the file to import. Creating `flow.bpmn` in
/// the tree makes a 0-byte file, and bpmn-js throws on an empty string.
export const isEmptyDiagram = (text) => !String(text ?? "").trim();

/// The XML to hand bpmn-js for a file's contents — the file itself, or a blank
/// diagram when there's nothing there yet.
export const diagramSource = (text) => (isEmptyDiagram(text) ? BLANK : String(text));

/// Whether `next` should be written over `prev`.
///
/// Two refusals, both deliberate:
///   - an empty/missing export, which means the export failed and writing it
///     would destroy the diagram;
///   - one that differs from `prev` only in surrounding whitespace, which is
///     bpmn-js's own formatting rather than an edit.
export function worthSaving(prev, next) {
  const out = String(next ?? "").trim();
  if (!out) return false;
  return out !== String(prev ?? "").trim();
}

/// An import failure as a sentence for the pane. bpmn-js throws Errors with
/// useful messages ("unparsable content detected"); anything else still has to
/// read as an explanation rather than as "[object Object]".
export function importMessage(err) {
  const detail = (err instanceof Error ? err.message : typeof err === "string" ? err : "").trim();
  return detail ? `This file isn't valid BPMN: ${detail}` : "This file isn't valid BPMN.";
}
