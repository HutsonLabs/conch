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
function makeHarness({ conn = { host: "h1" } } = {}) {
  const h = {
    currentPath: null,
    lastSavedDoc: "",
    doc: "",
    conn,
    reads: {},   // path -> deferred, one slow read per path
    readLog: [], // { path, conn } in invocation order
    writes: [],  // { path, contents, conn, d } in invocation order
  };
  h.core = createEditorCore({
    autosaveMs: 5,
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
    installDiff: () => { h.currentPath = null; h.lastSavedDoc = ""; },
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
  });
  return h;
}

const fileTab = (path) => ({
  kind: "file", path, title: path, state: null, lastSaved: "", dirty: false,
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
