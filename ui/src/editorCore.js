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
//
// fx contract:
//   readText(path, conn) -> Promise<string>     read a file's text
//   writeText(path, contents, conn) -> Promise  write a file's text
//   getConn() -> connection of the active anchor (null = local)
//   getContents() -> the live buffer's text
//   currentPath() / lastSavedDoc() / setLastSavedDoc(v)  shared editor state
//   captureState(tab)      stash the live view back into `tab`
//   beginTab(tab)          paint the strip/header for the incoming tab
//   installDiff(tab)       show a read-only diff tab
//   buildState(tab, text, {cursor, locate})  build a fresh file's state
//   installTab(tab, {cursor, locate})        put tab.state into the view
//   loadFailed(tab, err)   paint a failed read
//   status(text, cls)      the status line
//   onTabsChanged()        repaint the tab strip (dirty dots)

export function createEditorCore(fx) {
  const autosaveMs = fx.autosaveMs ?? 800;

  let activeTab = null;   // the tab the strip highlights (set before its load)
  let viewTab = null;     // the tab whose state is actually in the view
  let epoch = 0;          // bumped by every activation and every reset
  let saveTimer = null;
  let pendingSave = null; // in-flight write, so switches can order behind it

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

  async function saveNow() {
    if (pendingSave) await pendingSave; // never two writes racing on one file
    const snap = snapshot();
    if (!snap || snap.contents === fx.lastSavedDoc()) return;
    fx.status("saving…", "saving");
    const p = (async () => {
      try {
        await fx.writeText(snap.path, snap.contents, snap.conn);
        // The world may have moved on while the write was in flight: credit
        // the tab that was actually written, and only touch the shared
        // lastSaved doc while that tab still owns the view.
        snap.tab.lastSaved = snap.contents;
        snap.tab.dirty = false;
        fx.onTabsChanged(); // drops the unsaved dot
        if (viewTab === snap.tab && fx.currentPath() === snap.path) {
          fx.setLastSavedDoc(snap.contents);
          fx.status("saved", "saved");
        }
      } catch (e) {
        if (viewTab === snap.tab) fx.status(`save failed: ${e}`, "err");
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
    if (saveTimer) clearTimeout(saveTimer);
    fx.status("editing…", "");
    saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, autosaveMs);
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
      viewTab = null; // no file owns the view while a diff is showing
      fx.installDiff(tab);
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
  }

  return {
    get activeTab() { return activeTab; },
    get viewTab() { return viewTab; },
    activate,
    readActive,
    scheduleSave,
    saveNow,
    flushSave,
    dropTab,
    reset,
  };
}
