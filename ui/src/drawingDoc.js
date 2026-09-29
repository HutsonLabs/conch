// A drawing tab's save and conflict state: what editorCore.js does for a text
// buffer, for a .excalidraw tab whose buffer is the <excali-editor> in the
// preview pane (excalidrawEditor.js). Pure — the reads and writes are the
// caller's (editor.js: fs_read_text / fs_write_text with the tab's conn), so
// the rules are testable without the editor or the DOM
// (ui/test/drawingDoc.test.js).
//
// The rules are the code editor's:
//  - `tab.dirty` is the unsaved dot: the scene differs from what was loaded or
//    last written.
//  - A change on disk that is (or could be) the echo of our own write — the
//    save in flight, or one that completed within the own-write window — is
//    not an outside change.
//  - An outside change to a clean drawing reloads it; under unsaved edits it
//    is a conflict (`tab.conflict`): saves are held, nothing is overwritten,
//    until the user keeps theirs (a forced save) or reloads from disk.
//  - Every save also reads the file first and compares it with the text it
//    was loaded as (or last saved as). A host's files are not watched, so on
//    an SSH workspace this check is what turns "someone else changed it" into
//    the same conflict instead of an overwrite.
//  - Unsaved text that could not be written (a held save, a failed write, a
//    view that went away mid-conflict) is kept as `draft`, and the drawing
//    reopens with it rather than with the file.
//
// fx contract:
//   read() -> Promise<string>    the file's text now (throws when it's gone)
//   write(text) -> Promise       write the file
//   onChange()                   tab.dirty / tab.conflict changed: repaint
//   now / ownWriteWindowMs       optional knobs (tests pin them)

export function createDrawingDoc(tab, fx) {
  const now = fx.now ?? Date.now;
  const ownWriteWindowMs = fx.ownWriteWindowMs ?? 2000;

  let base = null;   // the file's text as we last read or wrote it
  let draft = null;  // unsaved scene text with no view holding it
  let busy = false;  // a save is reading or writing right now
  let lastWrite = -Infinity;
  let pending = null;

  const set = (dirty, conflict) => {
    if (tab.dirty === dirty && tab.conflict === conflict) return;
    tab.dirty = dirty;
    tab.conflict = conflict;
    fx.onChange?.();
  };

  /// The file was read to show it: the text the view should load. A kept
  /// draft wins, unsaved, and keeps the baseline it was edited against, so
  /// its save is still checked against the file it came from.
  function opened(text) {
    if (draft != null) {
      set(true, tab.conflict);
      return draft;
    }
    base = text;
    set(false, false);
    return text;
  }

  /// The view reports whether its scene differs from what it last saved.
  function edited(dirty) {
    set(dirty || draft != null, tab.conflict);
  }

  /// The view is going away with `text` unsaved.
  function stash(text) {
    draft = text;
    set(true, tab.conflict);
  }

  /// Write `text`. Resolves "saved", "held" (conflicted and not forced) or
  /// "conflict" (the file changed since it was loaded; nothing written).
  /// A failed write rejects, with `text` kept as the draft.
  function save(text, { force = false } = {}) {
    const run = async () => {
      if (tab.conflict && !force) {
        draft = text;
        set(true, true);
        return "held";
      }
      busy = true;
      try {
        if (!force && base != null) {
          let disk;
          try {
            disk = await fx.read();
          } catch {
            disk = undefined; // gone or unreadable: writing it back is the save
          }
          if (disk !== undefined && disk !== base && disk !== text) {
            draft = text;
            set(true, true);
            return "conflict";
          }
        }
        try {
          await fx.write(text);
        } catch (e) {
          draft = text;
          set(true, tab.conflict);
          throw e;
        }
        lastWrite = now();
        base = text;
        draft = null;
        set(false, false);
        return "saved";
      } finally {
        busy = false;
      }
    };
    const p = (pending ?? Promise.resolve()).then(run, run);
    const tail = p.catch(() => {});
    pending = tail;
    tail.then(() => {
      if (pending === tail) pending = null;
    });
    return p;
  }

  /// The watcher says the file changed: "own-write" (our echo; ignore),
  /// "reload" (clean: safe to reload) or "conflict" (flagged; show the bar).
  function external() {
    if (busy || now() - lastWrite <= ownWriteWindowMs) return "own-write";
    if (tab.dirty || tab.conflict || draft != null) {
      set(true, true);
      return "conflict";
    }
    return "reload";
  }

  /// Take the file's text as it is now, dropping any unsaved edits.
  async function reload() {
    const text = await fx.read();
    base = text;
    draft = null;
    set(false, false);
    return text;
  }

  return {
    opened,
    edited,
    stash,
    save,
    external,
    reload,
    /// Resolves once no save is in flight.
    idle: () => pending ?? Promise.resolve(),
    get draft() { return draft; },
  };
}
