// The .bpmn editor: bpmn-js's modeller, in the preview pane (#2).
//
// This is the one embedded editor in the app that isn't ours. bpmn-js is
// framework-free (diagram-js underneath), so the whole modeller — palette,
// context pad, direct editing, its own undo stack — mounts into a plain div,
// and a BPMN file gets a real editor rather than a rendering of one. That's
// the difference from excalidrawView.js, whose format is portable but whose
// editor is a React application.
//
// Saving mirrors the CodeMirror pane: bpmn-js fires `commandStack.changed` on
// every edit, and an idle debounce exports the XML and writes it. What must
// never happen is writing a failed export over a real diagram, so every write
// goes through bpmnDoc.worthSaving first — see that module for the rules.
//
// The bpmn.io watermark (.bjs-powered-by) is a licence condition, not a
// decoration: it must stay visible and unobscured. Nothing here floats over
// the canvas — Fit and Save are contributed to the pane header instead
// (viewActions.js), which also means the modeller gets the whole pane below.
import { BpmnModeler } from "../vendor/bpmn-js/bpmn.js";
import { div, el } from "./dom.js";
import { diagramSource, worthSaving, importMessage } from "./bpmnDoc.js";
import { bpmnColorModule, closeBpmnColors } from "./bpmnColors.js";

/// Same idle window as the text editor's autosave, so the two feel like one
/// app rather than two.
const AUTOSAVE_MS = 800;

/// The stylesheet is 124 KB and most sessions never open a .bpmn file, so it's
/// injected the first time one is opened rather than living in index.html.
///
/// bpmn-theme.css follows it and must stay second: it overrides bpmn-js's own
/// custom properties with the app's tokens, and several of its rules match the
/// vendor's specificity exactly, where the later sheet wins. (Its shape rules
/// are `!important` and order-independent — the chrome's are not.)
let styleLoaded = false;
async function ensureStyles() {
  if (styleLoaded) return;
  styleLoaded = true;
  for (const href of ["vendor/bpmn-js/bpmn.css", "src/bpmn-theme.css"]) {
    const link = el("link");
    link.rel = "stylesheet";
    link.href = href;
    document.head.appendChild(link);
  }
}

/// Mount the modeller for `text` into `host`. `onSave(xml)` persists; it may
/// throw, and a throw is reported through `onActions` rather than swallowed.
/// `onActions(list)` takes this view's contributions to the pane header — Fit,
/// and a save button that dims whenever there is nothing to write.
/// Returns a dispose function — a modeller left running in a closed tab keeps
/// listeners and an SVG canvas alive.
export function renderBpmn(host, text, { onSave, onActions } = {}) {
  ensureStyles();

  const canvasEl = div("bpmn-canvas");
  // additionalModules extends the stock modeller rather than replacing any of
  // it: bpmnColors adds the paint entry to the context pad, which bpmn-js has
  // the modeling API for but no UI to reach.
  const modeler = new BpmnModeler({
    container: canvasEl,
    additionalModules: [bpmnColorModule],
  });

  let disposed = false;
  let timer = null;
  // What's on disk, as far as we know. Seeded after the import so bpmn-js's
  // own reformatting isn't mistaken for the user's first edit.
  let saved = String(text ?? "");
  let inFlight = false;
  // What the header's save button says about itself. "" is the resting state:
  // nothing to write, so the button dims and reads "Saved" on hover.
  let state = "";
  let error = "";

  const fit = () => {
    try {
      modeler.get("canvas").zoom("fit-viewport", "auto");
    } catch { /* nothing imported yet */ }
  };

  const saveNow = () => {
    clearTimeout(timer);
    timer = null;
    save();
  };

  /// The pane header is the only toolbar. A failed export or a failed write is
  /// the one state worth a word of its own; every other one is the icon.
  const paint = () => {
    if (disposed) return;
    onActions?.([
      { id: "bpmn-fit", icon: "fit", title: "Fit the diagram to the pane", run: fit },
      {
        id: "bpmn-save",
        icon: "save",
        title: state === "editing" ? "Save now" : state === "saving" ? "Saving…" : "Saved",
        run: saveNow,
        disabled: state !== "editing",
      },
      ...(error ? [{ id: "bpmn-error", kind: "status", text: error, tone: "err" }] : []),
    ]);
  };

  const setStatus = (next, message = "") => {
    if (disposed) return;
    state = next;
    error = message;
    paint();
  };

  const save = async () => {
    if (disposed || !onSave || inFlight) return;
    let xml;
    try {
      ({ xml } = await modeler.saveXML({ format: true }));
    } catch (e) {
      // An export failure leaves the file exactly as it was, which is the
      // only safe outcome — worthSaving would refuse this anyway.
      setStatus("editing", `couldn't export: ${e?.message ?? e}`);
      return;
    }
    if (disposed || !worthSaving(saved, xml)) return;
    inFlight = true;
    setStatus("saving");
    try {
      await onSave(xml);
      saved = xml;
      setStatus("");
    } catch (e) {
      setStatus("editing", `save failed: ${e}`);
    } finally {
      inFlight = false;
    }
  };

  const schedule = () => {
    if (disposed) return;
    setStatus("editing");
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      save();
    }, AUTOSAVE_MS);
  };

  paint();
  host.append(canvasEl);

  (async () => {
    try {
      await modeler.importXML(diagramSource(text));
    } catch (e) {
      if (disposed) return;
      // A file we can't parse must not be silently replaced by a blank canvas
      // — that would be one stray keystroke away from overwriting it. The
      // editor is torn down and the pane says what's wrong; the header's
      // toggle is right there to open the XML.
      modeler.destroy();
      canvasEl.remove();
      onActions?.([]); // nothing imported, so neither Fit nor Save has a job
      host.appendChild(div("preview-note", importMessage(e)));
      return;
    }
    if (disposed) return;
    fit();
    // Seeded from the export, not from the file: bpmn-js normalizes on import,
    // and comparing against the raw file would make every open look dirty.
    try {
      const { xml } = await modeler.saveXML({ format: true });
      if (!disposed && xml) saved = xml;
    } catch { /* keep the file's own text as the baseline */ }
    if (disposed) return;
    setStatus("");
    modeler.on("commandStack.changed", schedule);
  })();

  return () => {
    // A tab closing on a debounce that hasn't fired yet is an edit the user
    // made and would never see again, so the pending save is flushed before
    // the modeller goes — `disposed` stays false until it lands, which is what
    // lets save() run at all.
    const pending = timer != null;
    clearTimeout(timer);
    timer = null;
    const teardown = () => {
      disposed = true;
      // The popover lives in <body>, not in the pane, so a tab closing while it
      // is open would strand it on screen.
      closeBpmnColors();
      try {
        modeler.destroy();
      } catch { /* already torn down by a failed import */ }
    };
    if (pending) save().then(teardown, teardown);
    else teardown();
  };
}
