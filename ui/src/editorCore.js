// Async coordination for the editor pane: which tab owns the view, when the
// autosave debounce fires and flushes, and which (path, conn) a save writes
// to. Extracted from editor.js so the interleavings are testable without
// CodeMirror or the DOM — editor.js supplies the effects (fx) and keeps all
// the painting.
//
// Invariants (each one closes a real cross-tab/cross-anchor race):
//  - Every activation takes an epoch token and re-checks it after every
//    await: a stale continuation (a slow load resolving after the user moved
//    on) never installs into the view or touches the shared state.
//  - captureState always targets `viewTab` — the tab whose state is actually
//    in the view — never the tab the strip merely highlights, so a switch
//    during a slow load can't stash one file's buffer into another's tab.
//  - A save binds (tab, path, conn, contents) when it starts and never
//    re-reads them after its await: the write goes to the anchor the buffer
//    was opened under, its completion credits only the tab it wrote, and the
//    shared lastSaved doc changes only while that tab still owns the view.
//  - flushSave also waits out the write in flight when it's called, so tab
//    switches and workspace switches are ordered behind it.
//  - An on-disk change that is (or could be) the echo of our own write —
//    the save in flight, or one that completed within the own-write window —
//    is never treated as external: reloading on it would loop.
//  - A conflicted tab (external change under unsaved edits) never autosaves:
//    its pending debounce is cancelled when the conflict is flagged, new
//    schedules are refused, and saveNow skips it unless forced ("keep mine").
//
// fx contract:
//   readText(path, conn) -> Promise<string>     read a file's text
//   writeText(path, contents, conn) -> Promise  write a file's text; may
//                          resolve { status: "deferred" | "conflict" } when a
//                          remote host didn't take the save
//   saveHeld(tab, result)  optional: paint a save the host didn't take
//   getConn() -> connection of the active anchor (null = local)
//   getContents() -> the live buffer's text
//   currentPath() / lastSavedDoc() / setLastSavedDoc(v)  shared editor state
//   captureState(tab)      stash the live view back into `tab`
//   beginTab(tab)          paint the strip/header for the incoming tab
//   installStatic(tab)     show a tab with no buffer (a diff, or a preview)
//   buildState(tab, text, {cursor, locate})  build a fresh file's state
//   installTab(tab, {cursor, locate})        put tab.state into the view
//   loadFailed(tab, err)   paint a failed read
//   status(text, cls)      the status line
//   onTabsChanged()        repaint the tab strip (dirty/conflict dots)
//   savedElsewhere(tab, contents)  optional: a write completed for a tab
//                          whose buffer has since left this core's view
//   autosaveMs / ownWriteWindowMs / now   optional knobs (tests pin them)

export function createEditorCore(fx) {
  const autosaveMs = fx.autosaveMs ?? 800;
  const ownWriteWindowMs = fx.ownWriteWindowMs ?? 2000;
  const now = fx.now ?? Date.now;

  let activeTab = null;   // the tab the strip highlights (set before its load)
  let viewTab = null;     // the tab whose state is actually in the view
  let epoch = 0;          // bumped by every activation and every reset
  let saveTimer = null;
  let pendingSave = null; // in-flight write, so switches can order behind it
  // Own-write tracking. `fx.shared` ({ inFlight: Set, recentWrites: Map })
  // pools it across cores — the editor runs one per view, and a buffer moved
  // to another view must still recognise the echo of a write the first one
  // made. Shared, a reset leaves it alone: entries age out on their own.
  const shared = fx.shared ?? null;
  const inFlight = shared?.inFlight ?? new Set(); // paths with a write in flight
  const recentWrites = shared?.recentWrites ?? new Map(); // path -> completion time of our last write

  const stale = (tok) => tok !== epoch;

  /// Everything a save needs, bound at initiation. Never re-read after an
  /// await: the write is keyed to the (tab, path, conn) it started with.
  function snapshot() {
    if (!viewTab || !fx.currentPath()) return null;
    return {
      tab: viewTab,
      path: fx.currentPath(),
      conn: viewTab.conn,
      contents: fx.getContents(),
    };
  }

  /// `force` is the conflict bar's "keep mine (overwrite)": it writes even
  /// over a flagged conflict and even when the buffer matches our own last
  /// save (the disk may hold someone else's version of that same text's file).
  /// `format` is the explicit-save path (\u2318S): it runs fx.beforeSave first, so a
  /// formatter can rewrite the buffer and have *that* be what lands on disk.
  /// Autosave never passes it — reformatting under the caret 800ms after a
  /// keystroke is a fight, not a save policy.
  async function saveNow({ force = false, format = false } = {}) {
    if (pendingSave) await pendingSave; // never two writes racing on one file
    if (format && fx.beforeSave) {
      // A formatter's failure is never the save's problem: no server, an
      // unsupported language and a crashed formatter all just mean the bytes
      // go to disk unchanged.
      try {
        await fx.beforeSave();
      } catch {
        /* saved unformatted, which is the right answer */
      }
    }
    // Snapshotted *after* the hook, so a rewrite by the formatter is included
    // — and so the "nothing changed" check below sees the formatted text.
    const snap = snapshot();
    if (!snap) return;
    // A conflicted tab's autosave is paused: writing would silently clobber
    // the external change the conflict is about.
    if (snap.tab.conflict && !force) return;
    if (!force && snap.contents === fx.lastSavedDoc()) return;
    fx.status("saving…", "saving");
    const p = (async () => {
      inFlight.add(snap.path);
      try {
        const r = await fx.writeText(snap.path, snap.contents, snap.conn);
        // A remote save the host didn't take (remoteSave.js): `deferred`
        // (disconnected; the text is kept locally) or `conflict` (the file
        // changed underneath). Either way nothing landed, so the tab stays
        // dirty; a conflict also pauses autosave like an external change.
        if (r?.status === "deferred" || r?.status === "conflict") {
          if (r.status === "conflict") markConflict(snap.tab);
          fx.saveHeld?.(snap.tab, r);
          return;
        }
        // The watcher will report this write back to us; remember it so the
        // echo isn't mistaken for an external change (pruning keeps the map
        // bounded by the files touched within one window).
        for (const [k, t] of recentWrites)
          if (now() - t > ownWriteWindowMs) recentWrites.delete(k);
        recentWrites.set(snap.path, now());
        // The world may have moved on while the write was in flight: credit
        // the tab that was actually written, and only touch the shared
        // lastSaved doc while that tab still owns the view.
        snap.tab.lastSaved = snap.contents;
        snap.tab.dirty = false;
        fx.onTabsChanged(); // drops the unsaved dot
        if (viewTab === snap.tab && fx.currentPath() === snap.path) {
          fx.setLastSavedDoc(snap.contents);
          fx.status("saved", "saved");
        } else {
          // The buffer moved to another view while its write was in flight
          // (editor.js: a tab dragged to another panel): that view's notion of
          // "saved" is this text now.
          fx.savedElsewhere?.(snap.tab, snap.contents);
        }
      } catch (e) {
        if (viewTab === snap.tab) fx.status(`save failed: ${e}`, "err");
      } finally {
        inFlight.delete(snap.path); // writes serialize behind pendingSave, so one per core
      }
    })();
    pendingSave = p;
    try {
      await p;
    } finally {
      if (pendingSave === p) pendingSave = null;
    }
  }

  /// Read the current buffer's file back from disk (reloads). Reads with the
  /// conn the tab was opened under, not the active anchor's — a reload landing
  /// mid workspace-switch must not fetch the old path from the new host.
  function readActive() {
    if (!viewTab || !fx.currentPath()) return Promise.reject(new Error("no file open"));
    return fx.readText(fx.currentPath(), viewTab.conn);
  }

  function scheduleSave() {
    // Autosave stays paused while the buffer's file is conflicted — the
    // user's edits keep accumulating locally until they pick a side.
    if (viewTab?.conflict) {
      fx.status("changed on disk — reload or keep your edits", "err");
      return;
    }
    if (saveTimer) clearTimeout(saveTimer);
    fx.status("editing…", "");
    saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, autosaveMs);
  }

  /// True when a change event for `path` looks like the echo of our own
  /// write: the save in flight right now, or one that completed within the
  /// own-write window (watcher events trail the write by a beat).
  function isOwnWrite(path) {
    if (inFlight.has(path)) return true;
    const t = recentWrites.get(path);
    return t != null && now() - t <= ownWriteWindowMs;
  }

  /// Flag `tab`: its file changed on disk under unsaved edits. Cancels the
  /// pending autosave when the tab owns the view (scheduleSave/saveNow keep
  /// refusing until the conflict is resolved) and badges the strip.
  function markConflict(tab) {
    if (tab.conflict) return;
    tab.conflict = true;
    if (tab === viewTab && saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    fx.onTabsChanged();
  }

  /// The user picked a side (or the buffer was reloaded): autosave resumes.
  function clearConflict(tab) {
    if (!tab.conflict) return;
    tab.conflict = false;
    fx.onTabsChanged();
  }

  /// Classify an on-disk change to `tab`'s file. Synchronous — no await ever
  /// separates the decision from the state it read. Returns:
  ///   "own-write" — the echo of our own save: ignore, or we'd reload-loop
  ///   "reload"    — clean buffer in the view: safe to reload in place
  ///   "refresh"   — clean background tab: drop its cached state so it
  ///                 re-reads when it next comes forward
  ///   "conflict"  — unsaved edits: flagged (autosave paused), caller shows
  ///                 the choices; nothing is silently overwritten
  function externalChange(tab) {
    if (!tab || tab.kind !== "file") return "ignore";
    if (isOwnWrite(tab.path)) return "own-write";
    // The dirty flag is set on the first keystroke, but the live comparison
    // also covers a buffer whose flag was just cleared by a save completion
    // that hasn't repainted yet.
    const dirty = tab.conflict || tab.dirty ||
      (tab === viewTab && fx.getContents() !== fx.lastSavedDoc());
    if (dirty) {
      markConflict(tab);
      return "conflict";
    }
    return tab === viewTab ? "reload" : "refresh";
  }

  /// Cancel a pending autosave and run it now; otherwise wait out the write
  /// in flight at call time (a write started while parked here is its own
  /// caller's to await).
  async function flushSave() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      await saveNow();
    } else if (pendingSave) {
      await pendingSave;
    }
  }

  /// Bring `tab` to the front, loading its file if this is its first showing.
  async function activate(tab, opts = {}) {
    const tok = ++epoch;
    // A pending autosave belongs to the buffer we're leaving — and an
    // in-flight one must land before the view changes hands.
    await flushSave();
    if (stale(tok)) return false;
    activeTab = tab;
    fx.beginTab(tab);
    if (tab.kind !== "file") {
      fx.captureState(viewTab);
      viewTab = null; // no file owns the view while a diff or preview is up
      fx.installStatic(tab);
      return true;
    }
    // Bind the tab to the anchor it's opened under: its saves carry this
    // conn for life, whatever anchor is active when they fire.
    if (tab.conn === undefined) tab.conn = fx.getConn();
    if (!tab.state) {
      fx.status("opening…", "");
      let text;
      try {
        text = await fx.readText(tab.path, tab.conn);
      } catch (e) {
        if (!stale(tok)) {
          // The error paint blanks the live view, so stash the outgoing
          // buffer first and disown the view — otherwise the next switch
          // would capture the blank pane into the old tab and its autosave
          // would write that over the old file.
          fx.captureState(viewTab);
          viewTab = null;
          fx.loadFailed(tab, e);
        }
        return false;
      }
      if (stale(tok)) return false; // a newer activation owns the view now
      fx.buildState(tab, text, opts);
    }
    // Stash the outgoing buffer as late as possible — into the tab that
    // actually owns the view, which during a slow load is not `activeTab`.
    fx.captureState(viewTab);
    viewTab = tab;
    fx.installTab(tab, opts);
    return true;
  }

  /// A tab is being closed: forget it.
  function dropTab(tab) {
    if (activeTab === tab) activeTab = null;
    if (viewTab === tab) viewTab = null;
  }

  /// Everything is torn down (workspace switch, last tab closed): outstanding
  /// activations and timers must not touch the fresh state.
  function reset() {
    epoch++;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    activeTab = null;
    viewTab = null;
    if (!shared) recentWrites.clear();
  }

  return {
    get activeTab() { return activeTab; },
    get viewTab() { return viewTab; },
    /// An autosave is waiting on its debounce (the editor carries it over
    /// when a buffer moves to another view).
    get savePending() { return saveTimer != null; },
    /// A write is in flight right now.
    get saving() { return pendingSave != null; },
    activate,
    readActive,
    scheduleSave,
    saveNow,
    flushSave,
    dropTab,
    reset,
    isOwnWrite,
    externalChange,
    markConflict,
    clearConflict,
  };
}
