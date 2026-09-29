// A drawing tab's save and conflict state (ui/src/drawingDoc.js), without the
// editor or the DOM: reads and writes are scripted, the clock is stepped, and
// each case pins what the code editor does for text files (editorCore.js) in
// the drawing's terms — the dirty flag, the echo of our own write, a change on
// disk under unsaved edits, and the two ways out of it.
import { test, expect } from "bun:test";
import { createDrawingDoc } from "../src/drawingDoc.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/// A doc over a fake file: `disk` is what a read returns, `writes` logs every
/// write (and lands it on disk unless `failWrite` is set).
function harness(initial = "A") {
  const h = { disk: initial, writes: [], reads: 0, clock: 1000, changes: 0, failWrite: null, gate: null };
  h.tab = { path: "/w/a.excalidraw", dirty: false, conflict: false };
  h.doc = createDrawingDoc(h.tab, {
    read: async () => {
      h.reads++;
      if (h.disk === null) throw "No such file or directory (os error 2)";
      return h.disk;
    },
    write: async (text) => {
      if (h.gate) await h.gate;
      if (h.failWrite) throw h.failWrite;
      h.writes.push(text);
      h.disk = text;
    },
    now: () => h.clock,
    ownWriteWindowMs: 100,
    onChange: () => { h.changes++; },
  });
  return h;
}

test("opened() takes the file as the clean baseline and shows it", () => {
  const h = harness();
  expect(h.doc.opened("A")).toBe("A");
  expect(h.tab).toMatchObject({ dirty: false, conflict: false });
  expect(h.doc.draft).toBe(null);
});

test("edited() is the tab's dirty flag, and repaints only on a change", () => {
  const h = harness();
  h.doc.opened("A");
  h.doc.edited(true);
  expect(h.tab.dirty).toBe(true);
  const n = h.changes;
  h.doc.edited(true);
  expect(h.changes).toBe(n);
  h.doc.edited(false);
  expect(h.tab.dirty).toBe(false);
});

test("a save writes the scene and leaves the tab clean", async () => {
  const h = harness();
  h.doc.opened("A");
  h.doc.edited(true);
  expect(await h.doc.save("B")).toBe("saved");
  expect(h.writes).toEqual(["B"]);
  expect(h.tab).toMatchObject({ dirty: false, conflict: false });
});

test("the echo of our own write is not an outside change", async () => {
  const h = harness();
  h.doc.opened("A");
  await h.doc.save("B");
  expect(h.doc.external()).toBe("own-write");
  h.clock += 101;
  expect(h.doc.external()).toBe("reload");
});

test("a change event while our write is in flight is its echo", async () => {
  const h = harness();
  h.doc.opened("A");
  const gate = deferred();
  h.gate = gate.promise;
  const p = h.doc.save("B");
  await Promise.resolve();
  await Promise.resolve();
  expect(h.doc.external()).toBe("own-write");
  gate.resolve();
  expect(await p).toBe("saved");
});

test("a clean drawing reloads when its file changes; reload() takes the disk as the baseline", async () => {
  const h = harness();
  h.doc.opened("A");
  h.disk = "C";
  expect(h.doc.external()).toBe("reload");
  expect(await h.doc.reload()).toBe("C");
  expect(h.tab).toMatchObject({ dirty: false, conflict: false });
  // The next save compares against C, so it is not a conflict.
  expect(await h.doc.save("D")).toBe("saved");
});

test("an outside change under unsaved edits is a conflict, and saves are held until it is resolved", async () => {
  const h = harness();
  h.doc.opened("A");
  h.doc.edited(true);
  h.disk = "C";
  expect(h.doc.external()).toBe("conflict");
  expect(h.tab.conflict).toBe(true);
  expect(await h.doc.save("B")).toBe("held");
  expect(h.writes).toEqual([]);
  expect(h.disk).toBe("C");
  // The held text is kept, so a view that goes away doesn't lose it.
  expect(h.doc.draft).toBe("B");
  expect(h.tab.dirty).toBe(true);
});

test("a save finds a file changed on disk since it was loaded: conflict, nothing written (SSH has no watcher)", async () => {
  const h = harness();
  h.doc.opened("A");
  h.doc.edited(true);
  h.disk = "C"; // no event: a host's files aren't watched
  expect(await h.doc.save("B")).toBe("conflict");
  expect(h.writes).toEqual([]);
  expect(h.tab).toMatchObject({ dirty: true, conflict: true });
  expect(h.doc.draft).toBe("B");
});

test("a disk that already holds the scene is not a conflict", async () => {
  const h = harness();
  h.doc.opened("A");
  h.disk = "B";
  expect(await h.doc.save("B")).toBe("saved");
  expect(h.tab.conflict).toBe(false);
});

test("keep mine overwrites the outside change and clears the conflict", async () => {
  const h = harness();
  h.doc.opened("A");
  h.doc.edited(true);
  h.disk = "C";
  h.doc.external();
  expect(await h.doc.save("B", { force: true })).toBe("saved");
  expect(h.disk).toBe("B");
  expect(h.tab).toMatchObject({ dirty: false, conflict: false });
  expect(h.doc.draft).toBe(null);
  expect(h.doc.external()).toBe("own-write");
});

test("reload from disk discards the edits and clears the conflict", async () => {
  const h = harness();
  h.doc.opened("A");
  h.doc.edited(true);
  h.disk = "C";
  await h.doc.save("B");
  expect(await h.doc.reload()).toBe("C");
  expect(h.tab).toMatchObject({ dirty: false, conflict: false });
  expect(h.doc.draft).toBe(null);
});

test("a drawing reopened with a draft shows the draft, unsaved, against the old baseline", async () => {
  const h = harness();
  h.doc.opened("A");
  h.doc.edited(true);
  h.disk = "C";
  h.doc.external();
  h.doc.stash("B2");
  // The tab comes back to the front: the read sees C, but the user's edits win
  // the view and the conflict stays until they choose.
  expect(h.doc.opened("C")).toBe("B2");
  expect(h.tab).toMatchObject({ dirty: true, conflict: true });
  expect(await h.doc.save("B2")).toBe("held");
});

test("a failed write keeps the scene as a draft and the tab dirty", async () => {
  const h = harness();
  h.doc.opened("A");
  h.doc.edited(true);
  h.failWrite = "disk full";
  await expect(h.doc.save("B")).rejects.toBe("disk full");
  expect(h.tab).toMatchObject({ dirty: true, conflict: false });
  expect(h.doc.draft).toBe("B");
  h.failWrite = null;
  expect(await h.doc.save("B")).toBe("saved");
  expect(h.doc.draft).toBe(null);
});

test("a file that is gone is written back rather than refused", async () => {
  const h = harness();
  h.doc.opened("A");
  h.disk = null;
  expect(await h.doc.save("B")).toBe("saved");
  expect(h.disk).toBe("B");
});

test("saves are serialized: the second waits for the first", async () => {
  const h = harness();
  h.doc.opened("A");
  const gate = deferred();
  h.gate = gate.promise;
  const p1 = h.doc.save("B");
  const p2 = h.doc.save("C");
  await Promise.resolve();
  expect(h.writes).toEqual([]);
  gate.resolve();
  expect(await p1).toBe("saved");
  expect(await p2).toBe("saved");
  expect(h.writes).toEqual(["B", "C"]);
  expect(h.tab.conflict).toBe(false);
});

test("idle() waits out the save in flight", async () => {
  const h = harness();
  h.doc.opened("A");
  const gate = deferred();
  h.gate = gate.promise;
  h.doc.save("B");
  let done = false;
  const idle = h.doc.idle().then(() => { done = true; });
  await Promise.resolve();
  expect(done).toBe(false);
  gate.resolve();
  await idle;
  expect(h.writes).toEqual(["B"]);
});
