// Deterministic interleaving tests for the editor's tab/save coordination
// (ui/src/editorCore.js). Reads and writes are manually-resolved promises so
// each race is pinned exactly: start a slow operation, do something else,
// resolve it, and assert the late continuation touched only what it owns.
import { test, expect } from "bun:test";
import { createEditorCore } from "../src/editorCore.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Drain the microtask queue a few times so any continuation that CAN run, has.
async function ticks(n = 10) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

// A fake editor around the core: plain fields stand in for the CodeMirror
// view (doc), the module globals (currentPath/lastSavedDoc) and the active
// anchor (conn). Reads and writes are deferreds the test resolves by hand.
function makeHarness({ conn = { host: "h1" }, beforeSave, saveHeld, savedElsewhere } = {}) {
  const h = {
    currentPath: null,
    lastSavedDoc: "",
    doc: "",
    conn,
    clock: 1000, // manual clock: own-write windows are stepped, never slept
    reads: {},   // path -> deferred, one slow read per path
    readLog: [], // { path, conn } in invocation order
    writes: [],  // { path, contents, conn, d } in invocation order
  };
  h.core = createEditorCore({
    autosaveMs: 5,
    ownWriteWindowMs: 100,
    now: () => h.clock,
    readText: (path, conn) => {
      const d = deferred();
      h.reads[path] = d;
      h.readLog.push({ path, conn });
      return d.promise;
    },
    writeText: (path, contents, c) => {
      const d = deferred();
      h.writes.push({ path, contents, conn: c, d });
      return d.promise;
    },
    getConn: () => h.conn,
    getContents: () => h.doc,
    currentPath: () => h.currentPath,
    lastSavedDoc: () => h.lastSavedDoc,
    setLastSavedDoc: (v) => { h.lastSavedDoc = v; },
    captureState: (tab) => {
      if (!tab || tab.kind !== "file") return;
      tab.state = { doc: h.doc };
      tab.lastSaved = h.lastSavedDoc;
    },
    beginTab: () => {},
    installStatic: () => { h.currentPath = null; h.lastSavedDoc = ""; },
    buildState: (tab, text) => {
      tab.lastSaved = text;
      tab.state = { doc: text };
    },
    installTab: (tab) => {
      h.currentPath = tab.path;
      h.lastSavedDoc = tab.lastSaved;
      h.doc = tab.state.doc;
    },
    // Mirrors editor.js: a failed read blanks the live view and shows the
    // error, leaving no file open.
    loadFailed: () => { h.currentPath = null; h.doc = ""; },
    status: () => {},
    onTabsChanged: () => {},
    beforeSave,
    saveHeld,
    savedElsewhere,
  });
  return h;
}

const fileTab = (path) => ({
  kind: "file", path, title: path, state: null, lastSaved: "", dirty: false,
  conflict: false,
});

/// Open `tab` and resolve its read with `text` — the non-racy fast path.
async function open(h, tab, text) {
  const p = h.core.activate(tab);
  await ticks();
  h.reads[tab.path].resolve(text);
  await p;
}

test("workspace-switch autosave flush writes with the conn the tab was opened under", async () => {
  const h = makeHarness({ conn: { host: "h1" } });
  const x = fileTab("/remote/proj/notes.txt");
  await open(h, x, "hello");
  h.doc = "hello, edited";
  h.core.scheduleSave();
  // Anchor switch before the debounce fires: the active conn is now local.
  h.conn = null;
  const p = h.core.flushSave();
  await ticks();
  expect(h.writes.length).toBe(1);
  expect(h.writes[0].path).toBe("/remote/proj/notes.txt");
  // The buffer belongs to the ssh anchor it was opened under — the flush must
  // carry that conn, not the newly active (local) one.
  expect(h.writes[0].conn).toEqual({ host: "h1" });
  h.writes[0].d.resolve();
  await p;
});

test("debounced autosave firing after an anchor switch still uses the tab's own conn", async () => {
  const h = makeHarness({ conn: { host: "h1" } });
  const x = fileTab("/remote/proj/notes.txt");
  await open(h, x, "hello");
  h.doc = "hello, edited";
  h.core.scheduleSave();
  h.conn = null; // anchor switched under the pending timer
  await new Promise((r) => setTimeout(r, 25)); // autosaveMs is 5
  expect(h.writes.length).toBe(1);
  expect(h.writes[0].conn).toEqual({ host: "h1" });
  h.writes[0].d.resolve();
});

test("a stale tab load resolving late must not install over a newer activation", async () => {
  const h = makeHarness();
  const o = fileTab("/ws/o.txt");
  const a = fileTab("/ws/a.txt");
  const b = fileTab("/ws/b.txt");
  await open(h, o, "O text");
  const pA = h.core.activate(a); // parks in its slow read
  await ticks();
  const pB = h.core.activate(b); // user clicks again before A's read returns
  await ticks();
  // B's activation stashes the live view — which still shows O — and must
  // stash it into O, not into the half-activated A.
  expect(a.lastSaved).not.toBe("O text");
  h.reads[b.path].resolve("B text");
  await pB;
  h.reads[a.path].resolve("A text"); // the stale load finally lands
  await pA;
  // B won; A's late continuation must not have taken the view back.
  expect(h.core.activeTab).toBe(b);
  expect(h.currentPath).toBe("/ws/b.txt");
  expect(h.doc).toBe("B text");
  expect(h.lastSavedDoc).toBe("B text");
});

test("an in-flight save resolving after a tab switch credits the saved tab, not the new one", async () => {
  const h = makeHarness();
  const x = fileTab("/ws/x.txt");
  // Y is already loaded (has state), so activating it never touches readText.
  const y = {
    kind: "file", path: "/ws/y.txt", title: "y",
    state: { doc: "y text" }, lastSaved: "y text", dirty: false,
  };
  await open(h, x, "x1");
  h.doc = "x2"; // user edit; the debounce has already fired:
  const pSave = h.core.saveNow(); // write to X now in flight
  await ticks();
  expect(h.writes.length).toBe(1);
  const pY = h.core.activate(y); // switch tabs while the write is pending
  await ticks();
  h.writes[0].d.resolve(); // the slow write finally lands
  await Promise.all([pSave, pY]);
  expect(h.writes[0].path).toBe("/ws/x.txt");
  // The completion belongs to X: Y's saved-state and the shared lastSavedDoc
  // (which now describes Y's buffer) must be untouched…
  expect(h.lastSavedDoc).toBe("y text");
  expect(y.lastSaved).toBe("y text");
  expect(y.dirty).toBe(false);
  // …and X, the tab actually written, gets the credit.
  expect(x.lastSaved).toBe("x2");
});

test("a failed load disowns the view so the old tab's buffer survives", async () => {
  const h = makeHarness();
  const o = fileTab("/ws/o.txt");
  const a = fileTab("/ws/a.txt");
  await open(h, o, "O text");
  const pA = h.core.activate(a);
  await ticks();
  h.reads[a.path].reject(new Error("no such file"));
  expect(await pA).toBe(false); // the pane shows the error, view blanked
  // Going back to O must restore O's text: the blank error pane must not
  // have been stashed into O's tab (whose next autosave would then write
  // near-empty content over O's file).
  await h.core.activate(o);
  expect(h.doc).toBe("O text");
  expect(h.lastSavedDoc).toBe("O text");
  expect(o.state.doc).toBe("O text");
});

test("reloading the open buffer reads with the conn it was opened under", async () => {
  const h = makeHarness({ conn: { host: "h1" } });
  const x = fileTab("/remote/proj/notes.txt");
  await open(h, x, "hello");
  // An anchor switch has begun: the active conn is already the new (local)
  // one, but the buffer still belongs to h1 — a reload landing in this
  // window must not read the old path on the new host.
  h.conn = null;
  const p = h.core.readActive();
  await ticks();
  const last = h.readLog[h.readLog.length - 1];
  expect(last.path).toBe("/remote/proj/notes.txt");
  expect(last.conn).toEqual({ host: "h1" });
  h.reads[x.path].resolve("hello from disk");
  expect(await p).toBe("hello from disk");
});

// --- External changes (fs://file-changed decisions) ---

test("a watcher event during our own in-flight save is suppressed, not reloaded", async () => {
  const h = makeHarness();
  const x = fileTab("/ws/x.txt");
  await open(h, x, "v1");
  h.doc = "v2";
  const pSave = h.core.saveNow(); // write now in flight
  await ticks();
  expect(h.writes.length).toBe(1);
  // The watcher reports our own write while it's still in flight: reloading
  // on it would pull the half-written file (or loop). Suppressed.
  expect(h.core.externalChange(x)).toBe("own-write");
  h.writes[0].d.resolve();
  await pSave;
});

test("a watcher event just after our save completed is still ours; after the window it's external", async () => {
  const h = makeHarness();
  const x = fileTab("/ws/x.txt");
  await open(h, x, "v1");
  h.doc = "v2";
  const pSave = h.core.saveNow();
  await ticks();
  h.writes[0].d.resolve();
  await pSave;
  // Watcher events trail the write by a beat — within the window, the echo of
  // our own save must not be mistaken for an external change.
  h.clock += 50; // inside ownWriteWindowMs (100)
  expect(h.core.externalChange(x)).toBe("own-write");
  // Past the window, the same path changing really is someone else: the
  // buffer is clean (the save landed), so it reloads in place.
  h.clock += 200;
  expect(h.core.externalChange(x)).toBe("reload");
  expect(x.conflict).toBe(false);
});

test("an external change under unsaved edits flags a conflict and cancels the pending autosave", async () => {
  const h = makeHarness();
  const x = fileTab("/ws/x.txt");
  await open(h, x, "v1");
  h.doc = "v1 + typing";
  x.dirty = true; // the update listener flips this on the first keystroke
  h.core.scheduleSave(); // debounce armed
  expect(h.core.externalChange(x)).toBe("conflict");
  expect(x.conflict).toBe(true);
  // The armed debounce was cancelled and nothing re-arms: no write may land
  // while the conflict stands — that write is exactly the silent data loss.
  await new Promise((r) => setTimeout(r, 25)); // autosaveMs is 5
  expect(h.writes.length).toBe(0);
  // Neither the re-schedule on further typing nor an explicit ⌘S writes.
  h.core.scheduleSave();
  await new Promise((r) => setTimeout(r, 25));
  await h.core.saveNow();
  expect(h.writes.length).toBe(0);
});

test("unflushed keystrokes count as dirty even before the dirty flag repaints", async () => {
  const h = makeHarness();
  const x = fileTab("/ws/x.txt");
  await open(h, x, "v1");
  h.doc = "v1 + typing"; // live buffer differs from lastSaved; flag not set yet
  expect(x.dirty).toBe(false);
  expect(h.core.externalChange(x)).toBe("conflict");
  expect(x.conflict).toBe(true);
});

test("keep-mine: clearing the conflict and force-saving writes the buffer, and its echo is suppressed", async () => {
  const h = makeHarness();
  const x = fileTab("/ws/x.txt");
  await open(h, x, "v1");
  h.doc = "mine";
  x.dirty = true;
  expect(h.core.externalChange(x)).toBe("conflict");
  // "Keep mine (overwrite)": the user chose; the write goes through even
  // though the tab was conflicted a moment ago.
  h.core.clearConflict(x);
  const p = h.core.saveNow({ force: true });
  await ticks();
  expect(h.writes.length).toBe(1);
  expect(h.writes[0].contents).toBe("mine");
  h.writes[0].d.resolve();
  await p;
  expect(x.dirty).toBe(false);
  // The watcher reports that very write back: own, not a new conflict.
  h.clock += 50;
  expect(h.core.externalChange(x)).toBe("own-write");
  expect(x.conflict).toBe(false);
});

test("reload-from-disk resolution: the read carries the tab's conn and the buffer takes the disk text", async () => {
  const h = makeHarness({ conn: { host: "h1" } });
  const x = fileTab("/remote/x.txt");
  await open(h, x, "v1");
  h.doc = "mine";
  x.dirty = true;
  expect(h.core.externalChange(x)).toBe("conflict");
  // "Reload from disk (discard my edits)": conflict cleared, then the caller
  // re-reads through the core — with the conn the buffer was opened under.
  h.core.clearConflict(x);
  h.conn = null; // even mid anchor-switch
  const p = h.core.readActive();
  await ticks();
  expect(h.readLog[h.readLog.length - 1].conn).toEqual({ host: "h1" });
  h.reads[x.path].resolve("theirs");
  expect(await p).toBe("theirs");
  expect(x.conflict).toBe(false);
});

test("a background clean tab refreshes (drops state); the view's clean tab reloads", async () => {
  const h = makeHarness();
  const a = fileTab("/ws/a.txt");
  const b = fileTab("/ws/b.txt");
  await open(h, a, "A");
  await open(h, b, "B");
  h.clock += 500; // well past any own-write echo
  expect(h.core.externalChange(a)).toBe("refresh"); // open, not in the view
  expect(h.core.externalChange(b)).toBe("reload");  // owns the view, clean
});

test("a dirty background tab conflicts rather than silently keeping a stale buffer", async () => {
  const h = makeHarness();
  const a = fileTab("/ws/a.txt");
  const b = fileTab("/ws/b.txt");
  await open(h, a, "A");
  h.doc = "A edited";
  // Switching away captures the dirty buffer into a's tab.
  a.dirty = true;
  const pSave = h.core.activate(b); // flushSave writes a's edit first
  await ticks();
  h.writes[0]?.d.resolve();
  await ticks();
  h.reads[b.path].resolve("B");
  await pSave;
  // Now b owns the view. Make a dirty again (simulating an unflushed edit
  // stashed at capture time) and change a's file externally.
  a.dirty = true;
  h.clock += 500;
  expect(h.core.externalChange(a)).toBe("conflict");
  expect(a.conflict).toBe(true);
  // Its paused autosave must also hold when it next owns the view: activating
  // a conflicted tab (flushSave path) may not write it.
  const before = h.writes.length;
  await h.core.activate(a);
  await new Promise((r) => setTimeout(r, 25));
  expect(h.writes.length).toBe(before);
});

test("diff and non-file tabs never classify as external changes", async () => {
  const h = makeHarness();
  expect(h.core.externalChange(null)).toBe("ignore");
  expect(h.core.externalChange({ kind: "diff", title: "d" })).toBe("ignore");
});


// --- Format on save (#6) ---------------------------------------------------
//
// The hook exists so a formatter can rewrite the buffer *before* the bytes are
// chosen. Its whole contract is ordering: run first, run only when asked, and
// never let a failure of its own cost the user a save.

test("an explicit save runs the before-save hook, and writes what it produced", async () => {
  const calls = [];
  const h = makeHarness({
    conn: null,
    beforeSave: async () => { calls.push("hook"); h.doc = "formatted"; },
  });
  await open(h, fileTab("/p/a.js"), "unformatted");
  h.doc = "edited";
  const p = h.core.saveNow({ format: true });
  await ticks();
  expect(calls).toEqual(["hook"]);
  // The snapshot is taken after the hook, so the formatted text is the text
  // that reaches the disk — the point of the whole exercise.
  expect(h.writes.length).toBe(1);
  expect(h.writes[0].contents).toBe("formatted");
  h.writes[0].d.resolve();
  await p;
});

test("autosave leaves the buffer alone", async () => {
  // Reformatting under the caret 800ms after a keystroke is not a save
  // policy, it's a fight. Only an explicit save asks.
  const calls = [];
  const h = makeHarness({ conn: null, beforeSave: async () => { calls.push("hook"); } });
  await open(h, fileTab("/p/a.js"), "x");
  h.doc = "x edited";
  const p = h.core.saveNow();
  await ticks();
  expect(calls).toEqual([]);
  expect(h.writes.length).toBe(1);
  h.writes[0].d.resolve();
  await p;
});

test("a formatter that throws still saves the file", async () => {
  const h = makeHarness({
    conn: null,
    beforeSave: async () => { throw new Error("no server"); },
  });
  await open(h, fileTab("/p/a.js"), "x");
  h.doc = "x edited";
  const p = h.core.saveNow({ format: true });
  await ticks();
  expect(h.writes.length).toBe(1);
  expect(h.writes[0].contents).toBe("x edited");
  h.writes[0].d.resolve();
  await p;
});

test("a clean buffer that the formatter would rewrite is still saved", async () => {
  // Without the hook this save would short-circuit on "contents match
  // lastSaved" before the formatter ever ran, and \u2318S would do nothing.
  const h = makeHarness({ conn: null, beforeSave: async () => { h.doc = "formatted"; } });
  await open(h, fileTab("/p/a.js"), "unformatted");
  const p = h.core.saveNow({ format: true });
  await ticks();
  expect(h.writes.length).toBe(1);
  expect(h.writes[0].contents).toBe("formatted");
  h.writes[0].d.resolve();
  await p;
});

// --- remote saves the host didn't take (remoteSave.js) ----------------------------

test("a deferred remote save leaves the tab dirty, credits nothing, and says why", async () => {
  const held = [];
  const h = makeHarness({ saveHeld: (tab, r) => held.push([tab, r]) });
  const x = fileTab("/remote/proj/a.txt");
  await open(h, x, "v1");
  h.doc = "offline edit";
  x.dirty = true;
  const p = h.core.saveNow();
  await ticks();
  h.writes[0].d.resolve({ status: "deferred" });
  await p;
  expect(x.dirty).toBe(true);
  expect(x.lastSaved).toBe("v1");
  expect(h.lastSavedDoc).toBe("v1");
  expect(held).toEqual([[x, { status: "deferred" }]]);
  expect(x.conflict).toBe(false);
  // Not remembered as our own write: nothing was written.
  expect(h.core.externalChange(x)).toBe("conflict");
});

test("a remote save conflict flags the tab and pauses autosave until the user picks", async () => {
  const held = [];
  const h = makeHarness({ saveHeld: (tab, r) => held.push(r.status) });
  const x = fileTab("/remote/proj/a.txt");
  await open(h, x, "v1");
  h.doc = "mine";
  x.dirty = true;
  const p = h.core.saveNow();
  await ticks();
  h.writes[0].d.resolve({ status: "conflict", remoteHash: "abc" });
  await p;
  expect(x.conflict).toBe(true);
  expect(x.dirty).toBe(true);
  expect(held).toEqual(["conflict"]);
  h.doc = "mine, more";
  h.core.scheduleSave();
  await new Promise((r) => setTimeout(r, 25)); // autosaveMs is 5
  await h.core.saveNow();
  expect(h.writes.length).toBe(1);
});

test("a save flushed as its buffer leaves the view snapshots the text first, and credits the tab's new home", async () => {
  // editor.js detachGroup: the tab moves to another panel's editor inside the
  // autosave debounce. The flush is fired (not awaited), and the view is torn
  // down at once — the write must carry what was typed, never the blank view.
  const elsewhere = [];
  const h = makeHarness({ savedElsewhere: (tab, contents) => elsewhere.push([tab.path, contents]) });
  const x = fileTab("/ws/x.txt");
  await open(h, x, "x");
  h.doc = "x, typed";
  h.core.scheduleSave();
  expect(h.core.savePending).toBe(true);
  const p = h.core.flushSave();
  // Torn down before the write lands: the core reset, the view blanked.
  h.core.reset();
  h.doc = "";
  h.currentPath = null;
  await ticks();
  expect(h.writes.map((w) => [w.path, w.contents])).toEqual([["/ws/x.txt", "x, typed"]]);
  h.writes[0].d.resolve();
  await p;
  expect(x.dirty).toBe(false);
  expect(x.lastSaved).toBe("x, typed");
  // The tab no longer owns this core's view, so its new home hears about it.
  expect(elsewhere).toEqual([["/ws/x.txt", "x, typed"]]);
});
