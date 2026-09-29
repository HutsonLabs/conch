// The .excalidraw editor: excali-rust's <excali-editor>, in the preview pane.
//
// excali-rust (HutsonLabs/excali-rust) ports Excalidraw to Rust and WASM, and
// its release is vendored as-is under ui/vendor/excali (scripts/vendor-excali.sh
// writes it; ui/test/excaliVendor.test.js holds it to its checksums). That
// answers what vendor/roughjs/README.md says ruled out Excalidraw itself: the
// module is one plain ES module plus its wasm, no React, no bare imports, no
// build step. Fonts are fetched relative to the module, by unicode range, only
// when a scene uses them.
//
// The module is ~0.85 MB of gzip wasm that most sessions never need, so it is
// imported the first time a drawing opens, not from index.html. If it fails to
// load (a webview without WebAssembly, a broken vendor directory) the caller's
// fallback — the read-only canvas, excalidrawView.js — draws the scene instead
// and the pane says why, so a drawing is never a blank pane.
//
// The element owns the drawing; this module only mounts it and carries its
// side effects to the host, which is the contract on excali-rust's term.hut
// integration page: the editor never touches the file system, so a save is a
// `save-request` from the editor (⌘S inside it) or the header's Save button,
// and both go to `onSave(text)` — editor.js's fs_write_text, local or SSH.
import { div, el } from "./dom.js";
import { openExternal } from "./links.js";

const VENDOR = "../vendor/excali/";

/// The stylesheet goes in with the module, the first time a drawing opens.
let styleLoaded = false;
function ensureStyles() {
  if (styleLoaded) return;
  styleLoaded = true;
  const link = el("link");
  link.rel = "stylesheet";
  link.href = "vendor/excali/excali.css";
  document.head.appendChild(link);
}

/// init() and defineExcaliEditor(), once per page. A failure is not cached:
/// the next drawing tries again rather than inheriting a transient error.
let moduleReady = null;
export function loadExcaliModule() {
  moduleReady ??= (async () => {
    const mod = await import(`${VENDOR}excali_editor.js`);
    await mod.default();
    mod.defineExcaliEditor();
  })().catch((e) => {
    moduleReady = null;
    throw e;
  });
  return moduleReady;
}

/// Mount the editor for `text` into `host`.
///
/// `onSave(text)` persists and may throw; the failure is shown in the header.
/// `onActions(list)` takes this view's contributions to the pane header.
/// `fallback(host, reason)` draws the scene another way when the module can't
/// load, and returns its own dispose.
/// Returns a dispose function.
export function renderDrawing(host, text, { onSave, onActions, fallback } = {}) {
  let disposed = false;
  let ed = null;
  let disposeFallback = null;
  let state = "";
  let error = "";

  const paint = () => {
    if (disposed || !ed) return;
    onActions?.([
      {
        id: "drawing-save",
        icon: "save",
        title: state === "editing" ? "Save now" : state === "saving" ? "Saving…" : "Saved",
        run: () => save(),
        disabled: state !== "editing" || !onSave,
      },
      ...(error ? [{ id: "drawing-error", kind: "status", text: error, tone: "err" }] : []),
    ]);
  };

  const setStatus = (next, message = "") => {
    if (disposed) return;
    state = next;
    error = message;
    paint();
  };

  let inFlight = false;
  const save = async () => {
    if (disposed || !ed || !onSave || inFlight) return;
    const out = ed.save();
    inFlight = true;
    setStatus("saving");
    try {
      await onSave(out);
      setStatus(ed?.getState().dirty ? "editing" : "");
    } catch (e) {
      setStatus("editing", `save failed: ${e}`);
    } finally {
      inFlight = false;
    }
  };

  ensureStyles();
  onActions?.([]);
  (async () => {
    try {
      await loadExcaliModule();
    } catch (e) {
      if (disposed) return;
      host.appendChild(div("preview-note", `The drawing editor failed to load, so this is the read-only view: ${e?.message ?? e}`));
      disposeFallback = fallback?.(host) ?? null;
      return;
    }
    if (disposed) return;
    ed = document.createElement("excali-editor");
    // term.hut is dark-only (PRODUCT.md), and the pane is desktop-sized.
    ed.setAttribute("theme", "dark");
    ed.setAttribute("ui", "full");
    ed.className = "drawing-editor";
    host.appendChild(ed);
    try {
      await ed.load(String(text ?? ""));
    } catch (e) {
      if (disposed) return;
      // A scene the editor refuses must not become a blank canvas one save
      // away from overwriting the file: the editor goes, the reason stays,
      // and the header's toggle is right there to open the JSON.
      ed.remove();
      ed = null;
      onActions?.([]);
      host.appendChild(div("preview-note", String(e?.message ?? e)));
      return;
    }
    if (disposed) return;
    ed.addEventListener("change", (e) => {
      if (!inFlight) setStatus(e.detail?.dirty ? "editing" : "", error);
    });
    ed.addEventListener("save-request", () => save());
    ed.addEventListener("open-link", (e) => {
      // The host decides (the element emits it cancelable): the same opener
      // every other link in the app goes through, http(s) only (links.js).
      e.preventDefault();
      const href = e.detail?.href;
      if (href) openExternal(href);
    });
    setStatus("");
  })();

  return () => {
    disposed = true;
    ed?.remove();
    ed = null;
    disposeFallback?.();
    disposeFallback = null;
  };
}
