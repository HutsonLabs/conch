// The .excalidraw editor: excali-rust's <excali-editor>, in the preview pane.
//
// excali-rust (HutsonLabs/excali-rust) ports Excalidraw to Rust and WASM, and
// its release is vendored as-is under ui/vendor/excali (scripts/vendor-excali.sh
// writes it; ui/test/excaliVendor.test.js holds it to its checksums).
// Excalidraw itself is a React application, which a frontend with no build
// step can't carry; the port is one plain ES module plus its wasm, no React,
// no bare imports. Fonts are fetched relative to the module, by unicode range,
// only when a scene uses them.
//
// The module is ~1.5 MB of gzip wasm that most sessions never need, so it is
// imported the first time a drawing opens, not from index.html. It is the only
// drawing view (owner decision 2026-09-30: no read-only mode). If it fails to
// load (a webview without WebAssembly, a broken vendor directory) the pane
// says why, and the header's toggle still opens the file's JSON.
//
// The editor follows the app's theme: `theme` is the active theme's
// appearance (themes.js puts it on <html data-appearance>), and
// src/excali-theme.css re-points the editor's own CSS properties at the app's
// tokens — the chrome, the canvas background behind a white scene, the
// selection color. A theme switch rewrites those tokens and fires
// "theme-changed"; the chrome follows by itself, and the canvas, which holds
// pixels, is asked to repaint by setting `theme` again.
//
// The element owns the drawing; this module only mounts it and carries its
// side effects to the host, which is the contract on excali-rust's term.hut
// integration page: the editor never touches the file system, so a save is a
// `save-request` from the editor (⌘S inside it) or the header's Save button,
// and both go to `onSave(text)` — editor.js's fs_write_text, local or SSH,
// through the tab's drawingDoc.js, which holds the code editor's dirty and
// conflict rules.
//
// The header's Import library merges a libraries.excalidraw.com link, a
// library URL or a .excalidrawlib file into the personal library that
// excaliLibrary.js keeps under ~/.term-hut (excali-rust ex-604); the editor
// checks a URL against upstream's allow-list before it asks for the fetch
// (library-fetch), which is answered here.
import { div, el } from "./dom.js";
import { openExternal } from "./links.js";
import { toast, choiceDialog, promptDialog } from "./toast.js";
import { LIBRARY_REL, importLibraryInto, fetchLibraryText } from "./excaliLibrary.js";

const VENDOR = "../vendor/excali/";

/// The stylesheets go in with the module, the first time a drawing opens:
/// upstream's, then the app's overrides (excali-theme.css), in that order.
/// The overrides also outrank upstream's rules on specificity, since the
/// element puts the rest of upstream's stylesheet first in <head>; the order
/// is what settles anything that ties.
let styleLoaded = false;
function ensureStyles() {
  if (styleLoaded) return;
  styleLoaded = true;
  for (const href of ["vendor/excali/excali.css", "src/excali-theme.css"]) {
    const link = el("link");
    link.rel = "stylesheet";
    link.href = href;
    document.head.appendChild(link);
  }
}

/// The app theme's appearance, as the editor's `theme` wants it. themes.js
/// applyTheme sets it before anything paints; "dark" is the shipped default
/// theme's, for a page that never ran it.
export const appearance = () =>
  document.documentElement.dataset.appearance === "light" ? "light" : "dark";

/// Put `ed`'s `theme` on the app's appearance. Setting it again even when it
/// hasn't changed is the point: the element repaints its canvas, which reads
/// the canvas background and selection color from the tokens just rewritten.
export const retheme = (ed) => ed.setAttribute("theme", appearance());

/// Keep `ed`'s `theme` on the app's appearance, now and on every switch.
/// "theme-changed" is the window's event, not the element's, so calling into
/// the element from it is not the re-entrancy renderDrawing warns about.
/// Returns the listener's removal.
export function followTheme(ed) {
  retheme(ed);
  const on = () => retheme(ed);
  window.addEventListener("theme-changed", on);
  return () => window.removeEventListener("theme-changed", on);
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

/// Same idle window as the text editor's autosave and the BPMN modeller's,
/// so the three feel like one app.
const AUTOSAVE_MS = 800;

/// Ask for a library to import and merge it into `library.store` through
/// `ed`. `library.pickFile()` resolves a chosen .excalidrawlib's text, or
/// null when nothing was chosen.
async function importLibraryFlow(ed, library) {
  const where = `~/${LIBRARY_REL}${library.host ? ` on ${library.host}` : ""}`;
  const how = await choiceDialog({
    title: "Import library",
    body: `A libraries.excalidraw.com link, a library URL or a .excalidrawlib file, merged into your library at ${where}.`,
    choices: [
      { id: "link", label: "Paste a link" },
      { id: "file", label: "Choose a file" },
    ],
  });
  if (!how) return;
  let input;
  try {
    input = how === "link"
      ? (await promptDialog({
        title: "Import library",
        body: "A libraries.excalidraw.com Add to Excalidraw link, or the library's URL.",
        placeholder: "https://libraries.excalidraw.com/#addLibrary=…",
        confirmLabel: "Import",
        validate: (v) => (v.trim() ? null : "Paste a link"),
      }))?.trim()
      : await library.pickFile();
    if (!input) return;
    const { count } = await importLibraryInto(ed, input, library.store);
    toast(`Library: ${count} ${count === 1 ? "item" : "items"}, saved to ${where}`, "info");
  } catch (e) {
    toast(`Could not import the library: ${e?.message ?? e}`, "err");
  }
}

/// Mount the editor for `text` into `host`.
///
/// Saving follows the code editor (drawingDoc.js holds the rules): an edit
/// reports the unsaved state through `onDirty(dirty)` and autosaves after
/// AUTOSAVE_MS; ⌘S, the header's Save button and a view going away with
/// unsaved edits save at once.
///
/// `onSave(text, { force })` persists and resolves "saved", or "held" /
/// "conflict" when the file changed on disk and nothing was written (the
/// host's conflict bar takes it from there); it may throw, and the failure is
/// shown in the header. `unsaved` says `text` is kept unsaved work rather
/// than the file, so the view opens dirty.
/// `onActions(list)` takes this view's contributions to the pane header.
/// `onReady({ save, reload })` hands the host the live view once the scene is
/// in: `save({ force })` saves now (the conflict bar's Keep mine forces it),
/// `reload(text)` replaces the scene with the file's (Reload from disk).
/// `library` is the personal library: `{ store, pickFile, host }`
/// (excaliLibrary.js's store, a file picker, the SSH host's name or null);
/// without it the header has no Import library.
/// Returns a dispose function.
export function renderDrawing(host, text, { onSave, onDirty, onActions, onReady, library, unsaved: startUnsaved = false } = {}) {
  let disposed = false;
  let ed = null;
  let unfollow = null;
  let state = "";
  let error = "";
  // The last scene handed to onSave hasn't landed (in flight, held by a
  // conflict, or failed). ed.save() makes the editor's own state clean, so
  // this is what keeps the view unsaved until the write is through.
  let held = startUnsaved;
  // The editor's own dirty flag, as its last `change` said. Read from the
  // events rather than getState(): the element dispatches `change` from inside
  // the wasm editor, and calling back into it there is a re-entrant borrow
  // (a panic), so nothing here calls the element synchronously from an event.
  let edDirty = false;
  let timer = null;
  let seq = 0;
  let saving = 0;

  const unsaved = () => held || edDirty;

  const paint = () => {
    if (disposed || !ed) return;
    onActions?.([
      {
        id: "drawing-save",
        icon: "save",
        title: state === "saving" ? "Saving…" : unsaved() ? "Save now" : "Saved",
        run: () => save(),
        disabled: state === "saving" || !unsaved() || !onSave,
      },
      ...(library
        ? [{ id: "drawing-import-library", icon: "library", title: "Import library", run: () => importLibraryFlow(ed, library) }]
        : []),
      ...(error ? [{ id: "drawing-error", kind: "status", text: error, tone: "err" }] : []),
    ]);
  };

  const setStatus = (next, message = "") => {
    if (disposed) return;
    state = next;
    error = message;
    paint();
  };

  const report = () => {
    if (disposed || !ed) return;
    onDirty?.(unsaved());
    paint();
  };

  const save = async ({ force = false } = {}) => {
    clearTimeout(timer);
    timer = null;
    if (disposed || !ed || !onSave) return;
    if (!force && !unsaved()) return;
    const out = ed.save();
    edDirty = false;
    const mine = ++seq;
    held = true;
    saving++;
    setStatus("saving");
    let result;
    let failure = "";
    try {
      result = await onSave(out, { force });
    } catch (e) {
      failure = `save failed: ${e}`;
    } finally {
      saving--;
    }
    // Saves land in order (drawingDoc serializes them): only the latest one
    // decides whether the view still holds unsaved work.
    if (mine === seq) held = result !== "saved";
    if (!saving) setStatus(unsaved() ? "editing" : "", failure);
    report();
    return result;
  };

  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      save();
    }, AUTOSAVE_MS);
  };

  const reload = async (next) => {
    if (disposed || !ed) return;
    clearTimeout(timer);
    timer = null;
    await ed.load(String(next ?? ""));
    if (disposed || !ed) return;
    retheme(ed); // see the first load's
    held = false;
    edDirty = false;
    setStatus("");
    report();
  };

  ensureStyles();
  onActions?.([]);
  (async () => {
    try {
      await loadExcaliModule();
    } catch (e) {
      if (disposed) return;
      // No other drawing view to fall back to: the reason stays in the pane,
      // and the header's toggle is right there to open the JSON.
      host.appendChild(div("preview-note", `The drawing editor failed to load: ${e?.message ?? e}`));
      return;
    }
    if (disposed) return;
    ed = document.createElement("excali-editor");
    // The app's appearance, before the element connects (it reads `theme`
    // then), and again on every theme switch. The pane is desktop-sized.
    unfollow = followTheme(ed);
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
      unfollow();
      unfollow = null;
      ed.remove();
      ed = null;
      onActions?.([]);
      host.appendChild(div("preview-note", String(e?.message ?? e)));
      return;
    }
    if (disposed) return;
    // Once more after the scene is in. excali-rust 26.9.3's load() takes the
    // theme from the file's app state (none, so light), host-controlled or
    // not: the first paint drew a dark theme's ink unfiltered (#1e1e1e on
    // Mocha's base) and the next chrome render dropped `theme--dark`.
    // Setting it again after load puts both back; harmless once fixed there.
    retheme(ed);
    ed.addEventListener("change", (e) => {
      edDirty = !!e.detail?.dirty;
      report();
      // Only an edit schedules a save: ed.save() making the scene clean is a
      // change too, and must not start another round.
      if (edDirty) schedule();
    });
    // ⌘S inside the editor arrives from inside it: save once it has returned.
    ed.addEventListener("save-request", () => queueMicrotask(() => save()));
    ed.addEventListener("open-link", (e) => {
      // The host decides (the element emits it cancelable): the same opener
      // every other link in the app goes through, http(s) only (links.js).
      e.preventDefault();
      const href = e.detail?.href;
      if (href) openExternal(href);
    });
    // Only a URL the editor's allow-list passed gets here (a
    // libraries.excalidraw.com link already resolved to its library's URL).
    ed.addEventListener("library-fetch", (e) => {
      e.preventDefault();
      e.detail.respond(fetchLibraryText(e.detail.url));
    });
    // The personal library, so the editor starts with it. None yet, or one
    // it can't read, leaves the editor's empty; an import says why.
    library?.store.read().then((got) => {
      if (got?.text.trim() && ed) return ed.importLibrary(got.text, { merge: false });
    }).catch(() => {});
    setStatus(unsaved() ? "editing" : "");
    report();
    onReady?.({ save, reload });
  })();

  return () => {
    // Leaving with unsaved edits is a save, as leaving a text file's tab is:
    // the scene goes to onSave, which keeps it as a draft when it can't be
    // written (a conflict), so reopening the tab brings it back.
    clearTimeout(timer);
    timer = null;
    if (ed && onSave && unsaved()) {
      const out = ed.save();
      Promise.resolve(onSave(out, {})).catch(() => {});
    }
    disposed = true;
    unfollow?.();
    unfollow = null;
    ed?.remove();
    ed = null;
  };
}
