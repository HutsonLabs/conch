// Pins ui/src/remoteSave.js: the base-hash save flow, the conflict dialog's
// three ways out, and offline editing (docs/plans/remote-server.md §3:
// "Saves are conflict-checked", "Offline editing"; T5.5, T5.7).
//
// The invariant every test here serves: NOTHING THE USER TYPED IS LOST, AND
// NOTHING ON THE HOST IS OVERWRITTEN WITHOUT THE USER CHOOSING TO. A save
// carries the hash of what the editor loaded; a file that changed underneath
// is a conflict, never an overwrite. While disconnected a save is kept
// locally instead of failing; on reconnect nothing is written by itself —
// the buffer is re-checked against the host, and saved only when the user
// saves.
//
// The host is a fake: a Map of files behind the same invoke contract the
// backend implements (fs_read_text withHash → {text, hash}; fs_write_text
// with baseHash → {hash}, or a `conflict:` error).
import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import {
  parseConflict,
  sha256Hex,
  CONFLICT_CHOICES,
  saveStatusText,
  createRemoteSaver,
  conflictDiffText,
  missingOnHost,
} from "../src/remoteSave.js";
import { createBackupStore } from "../src/remoteBackup.js";

const h = (text) => createHash("sha256").update(text, "utf8").digest("hex");

function memStorage() {
  const m = new Map();
  return {
    get length() {
      return m.size;
    },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

const BOX = { host: "build-box", user: "dev", port: 22 };
const OTHER = { host: "other-box", user: "dev", port: 22 };
const F = "/srv/app/main.rs";

/// A host per connection key, the invoke log, and the switches a test flips:
/// offline (the workspace is disconnected), and whether fs_write_text answers
/// with the new hash (conch-server does; the legacy local arm returns nothing).
function makeHost({ returnsHash = true } = {}) {
  const host = {
    files: new Map(), // `${host}|${path}` -> text
    calls: [],
    offline: false,
    returnsHash,
    failWrite: null,
    failRead: null,
  };
  const k = (conn, path) => `${conn?.host ?? "local"}|${path}`;
  host.put = (conn, path, text) => host.files.set(k(conn, path), text);
  host.text = (conn, path) => host.files.get(k(conn, path));
  host.invoke = async (cmd, args) => {
    host.calls.push([cmd, args]);
    if (cmd === "fs_read_text") {
      if (host.failRead) throw host.failRead;
      const text = host.files.get(k(args.conn, args.path));
      if (text === undefined) throw "not found";
      return args.withHash ? { text, hash: h(text) } : text;
    }
    if (cmd === "fs_write_text") {
      if (host.failWrite) throw host.failWrite;
      const cur = host.files.get(k(args.conn, args.path));
      if (args.baseHash != null && h(cur) !== args.baseHash) {
        throw `conflict:${JSON.stringify({ remoteHash: h(cur) })}`;
      }
      host.files.set(k(args.conn, args.path), args.contents);
      return host.returnsHash ? { hash: h(args.contents) } : null;
    }
    throw `unexpected ${cmd}`;
  };
  host.writes = () => host.calls.filter(([c]) => c === "fs_write_text");
  return host;
}

function setup(opts) {
  const host = makeHost(opts);
  const storage = memStorage();
  const backups = createBackupStore(storage);
  const saver = createRemoteSaver({ invoke: host.invoke, backups, isOffline: () => host.offline });
  return { host, storage, backups, saver };
}

// --- conflict parsing ----------------------------------------------------------

test("parseConflict reads the remote hash from the backend's conflict error", () => {
  expect(parseConflict('conflict:{"remoteHash":"abc123"}')).toEqual({ remoteHash: "abc123" });
  expect(parseConflict(new Error('conflict:{"remoteHash":"abc123"}'))).toEqual({ remoteHash: "abc123" });
});

test("parseConflict also reads hut-core's local spelling of the same refusal", () => {
  const hex = h("changed underneath\n");
  expect(parseConflict(`conflict: the file changed on disk since it was loaded (now ${hex})`))
    .toEqual({ remoteHash: hex });
});

test("anything that isn't a conflict is not one", () => {
  expect(parseConflict("exists: main.rs")).toBeNull();
  expect(parseConflict("permission denied (conflict: none)")).toBeNull();
  expect(parseConflict("conflict:{broken")).toBeNull();
  expect(parseConflict(null)).toBeNull();
  expect(parseConflict(undefined)).toBeNull();
});

// --- hashing -------------------------------------------------------------------

test("sha256Hex is hut-core's content_hash: lowercase hex of the UTF-8 bytes", async () => {
  expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  expect(await sha256Hex("café ✓\n")).toBe(h("café ✓\n"));
  expect(await sha256Hex("")).toBe(h(""));
});

// --- the dialog ----------------------------------------------------------------

test("the conflict dialog offers keep mine, take theirs, and a diff, in that order", () => {
  expect(CONFLICT_CHOICES).toEqual([
    { id: "keep_mine", label: "Keep mine" },
    { id: "take_theirs", label: "Take theirs" },
    { id: "diff", label: "Show diff" },
  ]);
});

test("the status line says plainly what happened to a save", () => {
  const deferred = saveStatusText({ status: "deferred" }, "build-box");
  expect(deferred).toContain("build-box");
  expect(deferred.toLowerCase()).toContain("offline");
  const conflict = saveStatusText({ status: "conflict", remoteHash: "x" }, "build-box");
  expect(conflict).toContain("build-box");
  expect(conflict.toLowerCase()).toContain("changed");
  expect(saveStatusText({ status: "saved", hash: "x" }, "build-box")).toBe("");
});

// --- open and save -------------------------------------------------------------

test("opening a remote file asks for its hash and remembers it as the save's base", async () => {
  const { host, saver } = setup();
  host.put(BOX, F, "v1\n");
  const r = await saver.open(F, BOX);
  expect(r).toEqual({ text: "v1\n", hash: h("v1\n") });
  expect(host.calls[0]).toEqual(["fs_read_text", { path: F, conn: BOX, withHash: true }]);
  expect(saver.baseHash(F, BOX)).toBe(h("v1\n"));
  expect(saver.state(F, BOX)).toBe("clean");
});

test("the same path on two hosts keeps two base hashes", async () => {
  const { host, saver } = setup();
  host.put(BOX, F, "box\n");
  host.put(OTHER, F, "other\n");
  await saver.open(F, BOX);
  await saver.open(F, OTHER);
  expect(saver.baseHash(F, BOX)).toBe(h("box\n"));
  expect(saver.baseHash(F, OTHER)).toBe(h("other\n"));
});

test("a save carries the base hash, lands, and moves the base to what was written", async () => {
  const { host, saver } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  saver.edit(F, BOX, "v2\n");
  const r = await saver.save(F, BOX, "v2\n");
  expect(r).toEqual({ status: "saved", hash: h("v2\n") });
  expect(host.writes()).toEqual([
    ["fs_write_text", { path: F, contents: "v2\n", conn: BOX, baseHash: h("v1\n") }],
  ]);
  expect(host.text(BOX, F)).toBe("v2\n");
  expect(saver.baseHash(F, BOX)).toBe(h("v2\n"));
  expect(saver.state(F, BOX)).toBe("clean");
});

test("a backend that answers a save with nothing still leaves the right base (hashed locally)", async () => {
  const { host, saver } = setup({ returnsHash: false });
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  const r = await saver.save(F, BOX, "v2\n");
  expect(r).toEqual({ status: "saved", hash: h("v2\n") });
  expect(saver.baseHash(F, BOX)).toBe(h("v2\n"));
});

test("two saves in a row: the second carries the first's hash, not the one loaded", async () => {
  const { host, saver } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  await saver.save(F, BOX, "v2\n");
  await saver.save(F, BOX, "v3\n");
  expect(host.writes()[1][1].baseHash).toBe(h("v2\n"));
  expect(host.text(BOX, F)).toBe("v3\n");
});

test("a file that changed underneath is a conflict, and the host keeps its version", async () => {
  const { host, saver } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  saver.edit(F, BOX, "mine\n");
  host.put(BOX, F, "theirs\n"); // someone else saved on the host
  const r = await saver.save(F, BOX, "mine\n");
  expect(r).toEqual({ status: "conflict", remoteHash: h("theirs\n") });
  expect(host.text(BOX, F)).toBe("theirs\n");
  expect(saver.state(F, BOX)).toBe("conflict");
  // The buffer isn't lost while the user decides.
  expect(saver.baseHash(F, BOX)).toBe(h("v1\n"));
});

test("saving a flagged buffer again reopens the dialog instead of writing", async () => {
  const { host, saver } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  host.put(BOX, F, "theirs\n");
  await saver.save(F, BOX, "mine\n");
  const before = host.writes().length;
  const r = await saver.save(F, BOX, "mine, edited more\n");
  expect(r).toEqual({ status: "conflict", remoteHash: h("theirs\n") });
  expect(host.writes().length).toBe(before);
});

test("any other failure is the caller's to report, and the buffer stays dirty and backed up", async () => {
  const { host, saver, backups } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  saver.edit(F, BOX, "mine\n");
  host.failWrite = "permission denied";
  await expect(saver.save(F, BOX, "mine\n")).rejects.toBe("permission denied");
  expect(saver.state(F, BOX)).toBe("dirty");
  expect(backups.get(BOX, F)?.text).toBe("mine\n");
});

// --- conflict resolution -------------------------------------------------------

async function conflicted() {
  const s = setup();
  s.host.put(BOX, F, "v1\n");
  await s.saver.open(F, BOX);
  s.saver.edit(F, BOX, "mine\n");
  s.host.put(BOX, F, "theirs\n");
  await s.saver.save(F, BOX, "mine\n");
  return s;
}

test("keep mine overwrites exactly the version the user was shown", async () => {
  const { host, saver, backups } = await conflicted();
  const r = await saver.resolve(F, BOX, "keep_mine", "mine\n");
  expect(r).toEqual({ status: "saved", hash: h("mine\n") });
  expect(host.writes().at(-1)[1]).toEqual({ path: F, contents: "mine\n", conn: BOX, baseHash: h("theirs\n") });
  expect(host.text(BOX, F)).toBe("mine\n");
  expect(saver.state(F, BOX)).toBe("clean");
  expect(backups.get(BOX, F)).toBeNull();
});

test("keep mine over a file that changed yet again is another conflict, not a blind overwrite", async () => {
  const { host, saver } = await conflicted();
  host.put(BOX, F, "theirs, again\n");
  const r = await saver.resolve(F, BOX, "keep_mine", "mine\n");
  expect(r).toEqual({ status: "conflict", remoteHash: h("theirs, again\n") });
  expect(host.text(BOX, F)).toBe("theirs, again\n");
});

test("take theirs hands back the host's text, adopts its hash, and drops the backup", async () => {
  const { host, saver, backups } = await conflicted();
  const writes = host.writes().length;
  const r = await saver.resolve(F, BOX, "take_theirs", "mine\n");
  expect(r).toEqual({ status: "replaced", text: "theirs\n" });
  expect(host.writes().length).toBe(writes);
  expect(saver.baseHash(F, BOX)).toBe(h("theirs\n"));
  expect(saver.state(F, BOX)).toBe("clean");
  expect(backups.get(BOX, F)).toBeNull();
});

test("diff shows both sides and changes nothing", async () => {
  const { host, saver, backups } = await conflicted();
  const writes = host.writes().length;
  const r = await saver.resolve(F, BOX, "diff", "mine\n");
  expect(r).toEqual({ status: "diff", mine: "mine\n", theirs: "theirs\n" });
  expect(host.writes().length).toBe(writes);
  expect(saver.state(F, BOX)).toBe("conflict");
  expect(backups.get(BOX, F)?.text).toBe("mine\n");
});

// --- backups while editing ---------------------------------------------------------

test("a dirty remote buffer is backed up with its base hash as it is edited", async () => {
  const { host, saver, backups } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  saver.edit(F, BOX, "v1 edited\n");
  expect(saver.state(F, BOX)).toBe("dirty");
  expect(backups.get(BOX, F)).toMatchObject({ text: "v1 edited\n", baseHash: h("v1\n") });
});

test("editing back to what was loaded is clean again, and the backup goes", async () => {
  const { host, saver, backups } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  saver.edit(F, BOX, "typo\n");
  saver.edit(F, BOX, "v1\n");
  expect(saver.state(F, BOX)).toBe("clean");
  expect(backups.get(BOX, F)).toBeNull();
});

test("a landed save drops the backup", async () => {
  const { host, saver, backups } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  saver.edit(F, BOX, "v2\n");
  await saver.save(F, BOX, "v2\n");
  expect(backups.get(BOX, F)).toBeNull();
});

// --- offline -------------------------------------------------------------------------

test("a save while disconnected is deferred: nothing is sent, the text is kept locally", async () => {
  const { host, saver, backups } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  host.offline = true;
  saver.edit(F, BOX, "offline edit\n");
  const r = await saver.save(F, BOX, "offline edit\n");
  expect(r).toEqual({ status: "deferred" });
  expect(host.writes()).toEqual([]);
  expect(saver.state(F, BOX)).toBe("deferred");
  expect(backups.get(BOX, F)).toMatchObject({ text: "offline edit\n", baseHash: h("v1\n") });
});

test("a deferred save that was never edited first is still kept", async () => {
  // Autosave may fire the save before any edit hook ran; the save itself must
  // put the text somewhere safe.
  const { host, saver, backups } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  host.offline = true;
  await saver.save(F, BOX, "straight to save\n");
  expect(backups.get(BOX, F)?.text).toBe("straight to save\n");
});

test("reconnecting writes nothing by itself; the re-check only reads", async () => {
  const { host, saver } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  host.offline = true;
  saver.edit(F, BOX, "offline edit\n");
  await saver.save(F, BOX, "offline edit\n");
  host.offline = false;
  const checked = await saver.recheck(BOX);
  expect(checked).toEqual([{ path: F, changed: false }]);
  expect(host.writes()).toEqual([]);
  expect(host.text(BOX, F)).toBe("v1\n");
  // The next save — the user's — carries the original base and lands.
  const r = await saver.save(F, BOX, "offline edit\n");
  expect(r.status).toBe("saved");
  expect(host.writes()[0][1].baseHash).toBe(h("v1\n"));
  expect(host.text(BOX, F)).toBe("offline edit\n");
});

test("a file that changed on the host while we were offline is flagged on re-check, before any save", async () => {
  const { host, saver } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  host.offline = true;
  saver.edit(F, BOX, "offline edit\n");
  host.put(BOX, F, "changed on the host\n");
  host.offline = false;
  expect(await saver.recheck(BOX)).toEqual([{ path: F, changed: true }]);
  expect(saver.state(F, BOX)).toBe("conflict");
  const r = await saver.save(F, BOX, "offline edit\n");
  expect(r).toEqual({ status: "conflict", remoteHash: h("changed on the host\n") });
  expect(host.writes()).toEqual([]);
  expect(host.text(BOX, F)).toBe("changed on the host\n");
});

test("the re-check covers only that workspace's dirty buffers", async () => {
  const { host, saver } = setup();
  host.put(BOX, F, "a\n");
  host.put(BOX, "/srv/app/clean.rs", "c\n");
  host.put(OTHER, F, "o\n");
  await saver.open(F, BOX);
  await saver.open("/srv/app/clean.rs", BOX);
  await saver.open(F, OTHER);
  saver.edit(F, BOX, "a2\n");
  saver.edit(F, OTHER, "o2\n");
  host.calls.length = 0;
  expect(await saver.recheck(BOX)).toEqual([{ path: F, changed: false }]);
  expect(host.calls.map(([, a]) => [a.conn.host, a.path])).toEqual([["build-box", F]]);
});

test("a re-check that can't read the file reports it and leaves the buffer as it was", async () => {
  const { host, saver } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  saver.edit(F, BOX, "mine\n");
  host.failRead = "not found";
  const [r] = await saver.recheck(BOX);
  expect(r).toMatchObject({ path: F, error: "not found" });
  expect(saver.state(F, BOX)).toBe("dirty");
});

// --- restart ---------------------------------------------------------------------

test("after an app restart the unsaved buffers come back, with the base hash they were loaded at", async () => {
  const storage = memStorage();
  const host = makeHost();
  host.put(BOX, F, "v1\n");
  {
    const saver = createRemoteSaver({ invoke: host.invoke, backups: createBackupStore(storage), isOffline: () => true });
    await saver.open(F, BOX);
    saver.edit(F, BOX, "typed before quitting\n");
    await saver.save(F, BOX, "typed before quitting\n");
  }
  // A new launch: fresh saver, same storage.
  const saver = createRemoteSaver({ invoke: host.invoke, backups: createBackupStore(storage), isOffline: () => false });
  const restored = saver.restore(BOX);
  expect(restored).toEqual([{ path: F, text: "typed before quitting\n", baseHash: h("v1\n") }]);
  expect(saver.baseHash(F, BOX)).toBe(h("v1\n"));
  expect(saver.state(F, BOX)).toBe("dirty");
  // Saving it is still conflict-checked against the ORIGINAL base: the host
  // changed while the app was closed, so this must not overwrite.
  host.put(BOX, F, "someone else's\n");
  const r = await saver.save(F, BOX, "typed before quitting\n");
  expect(r.status).toBe("conflict");
  expect(host.text(BOX, F)).toBe("someone else's\n");
});

test("restore is per workspace, and a restored buffer is re-checked like any other", async () => {
  const storage = memStorage();
  const backups = createBackupStore(storage);
  backups.put(BOX, F, { text: "box edit\n", baseHash: h("v1\n") });
  backups.put(OTHER, F, { text: "other edit\n", baseHash: h("o1\n") });
  const host = makeHost();
  host.put(BOX, F, "v1\n");
  const saver = createRemoteSaver({ invoke: host.invoke, backups, isOffline: () => false });
  expect(saver.restore(BOX).map((b) => b.text)).toEqual(["box edit\n"]);
  expect(await saver.recheck(BOX)).toEqual([{ path: F, changed: false }]);
  expect(host.writes()).toEqual([]);
});

test("local files take none of this: no backup, no hash bookkeeping on the host", async () => {
  const { host, saver, backups } = setup();
  host.put(null, "/Users/me/a.txt", "x\n");
  await saver.open("/Users/me/a.txt", null);
  saver.edit("/Users/me/a.txt", null, "y\n");
  expect(backups.list()).toEqual([]);
});

// --- line endings ------------------------------------------------------------------

test("a CRLF file edited back to what was loaded is clean: the editor's text is LF", async () => {
  // CodeMirror hands the saver LF text whatever the file on the host uses.
  const { host, saver, backups } = setup();
  host.put(BOX, F, "a\r\nb\r\n");
  await saver.open(F, BOX);
  saver.edit(F, BOX, "a\nb\nX");
  expect(saver.state(F, BOX)).toBe("dirty");
  saver.edit(F, BOX, "a\nb\n");
  expect(saver.state(F, BOX)).toBe("clean");
  expect(backups.get(BOX, F)).toBeNull();
});

test("a CRLF file whose host copy moved on after take-theirs still reads clean when edited back", async () => {
  const { host, saver } = setup();
  host.put(BOX, F, "v1\r\n");
  await saver.open(F, BOX);
  saver.edit(F, BOX, "mine\n");
  host.put(BOX, F, "theirs\r\n");
  await saver.save(F, BOX, "mine\n"); // conflict
  await saver.resolve(F, BOX, "take_theirs", "mine\n");
  saver.edit(F, BOX, "theirs\n");
  expect(saver.state(F, BOX)).toBe("clean");
});

// --- a backup that didn't land ---------------------------------------------------------

function fullSetup() {
  const host = makeHost();
  const storage = memStorage();
  storage.setItem = () => {
    throw new Error("QuotaExceededError");
  };
  const saver = createRemoteSaver({ invoke: host.invoke, backups: createBackupStore(storage), isOffline: () => host.offline });
  return { host, saver };
}

test("a deferred save whose backup didn't fit says so, instead of claiming the text is kept", async () => {
  const { host, saver } = fullSetup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  host.offline = true;
  const r = await saver.save(F, BOX, "big offline edit\n");
  expect(r).toEqual({ status: "deferred", backedUp: false });
  const text = saveStatusText(r, "build-box");
  expect(text).toContain("build-box");
  expect(text).not.toContain("kept locally");
  expect(text.toLowerCase()).toContain("only in this window");
});

test("a conflict whose backup didn't fit says so too", async () => {
  const { host, saver } = fullSetup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  host.put(BOX, F, "theirs\n");
  const r = await saver.save(F, BOX, "mine\n");
  expect(r).toEqual({ status: "conflict", remoteHash: h("theirs\n"), backedUp: false });
  expect(saveStatusText(r, "build-box").toLowerCase()).toContain("only in this window");
});

// --- restoring next to live buffers --------------------------------------------------

test("restore leaves a buffer that already carries unsaved edits (and its conflict) alone", async () => {
  const { host, saver, backups } = setup();
  host.put(BOX, F, "v1\n");
  await saver.open(F, BOX);
  saver.edit(F, BOX, "mine\n");
  host.put(BOX, F, "theirs\n");
  await saver.recheck(BOX);
  expect(saver.state(F, BOX)).toBe("conflict");
  // A backup left by a previous launch for another file, restored on reconnect.
  backups.put(BOX, "/srv/app/old.rs", { text: "old edit\n", baseHash: h("o\n") });
  saver.restore(BOX);
  expect(saver.state(F, BOX)).toBe("conflict");
  expect(saver.state("/srv/app/old.rs", BOX)).toBe("dirty");
  const r = await saver.save(F, BOX, "mine\n");
  expect(r.status).toBe("conflict");
  expect(host.text(BOX, F)).toBe("theirs\n");
});

// --- the conflict diff -----------------------------------------------------------------

test("the conflict diff is one unified hunk from the host's version to yours", () => {
  const d = conflictDiffText("a\nb\nc", "a\nB\nc\nd");
  expect(d.split("\n")).toEqual(["@@ the host's version → yours @@", " a", "-b", "+B", " c", "+d"]);
});

test("identical sides diff to context only; empty sides are all adds or all removes", () => {
  expect(conflictDiffText("x\ny", "x\ny").split("\n").slice(1)).toEqual([" x", " y"]);
  expect(conflictDiffText("", "new").split("\n").slice(1)).toEqual(["-", "+new"]);
  expect(conflictDiffText("old", "").split("\n").slice(1)).toEqual(["-old", "+"]);
});

test("a diff too large to align shows both versions whole rather than hanging", () => {
  const big = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n");
  const other = Array.from({ length: 3000 }, (_, i) => `row ${i}`).join("\n");
  const lines = conflictDiffText(big, other).split("\n");
  expect(lines.length).toBe(1 + 3000 + 3000);
  expect(lines[1]).toBe("-line 0");
  expect(lines[3001]).toBe("+row 0");
});

// --- opening a file that has a pending backup ----------------------------------------

test("opening a file with a pending backup hands the backup back, unsaved, at the base it was made on", async () => {
  // The app launched while the host was down, so nothing could be restored;
  // now the user opens the file from the tree. The host moved on meanwhile.
  const { host, saver, backups } = setup();
  host.put(BOX, F, "v2\n");
  backups.put(BOX, F, { text: "offline edit\n", baseHash: h("v1\n") });
  const r = await saver.open(F, BOX);
  expect(r.text).toBe("v2\n");
  expect(r.hash).toBe(h("v2\n"));
  expect(r.backup).toBe("offline edit\n");
  expect(saver.state(F, BOX)).toBe("dirty");
  expect(saver.baseHash(F, BOX)).toBe(h("v1\n"));
  expect(backups.get(BOX, F)?.text).toBe("offline edit\n"); // kept until it is saved
  // Saving it is conflict-checked against the base the edits were made on:
  // the host's v2 is never silently overwritten, and the backup survives.
  const s = await saver.save(F, BOX, "offline edit\n");
  expect(s.status).toBe("conflict");
  expect(host.text(BOX, F)).toBe("v2\n");
  expect(backups.get(BOX, F)?.text).toBe("offline edit\n");
});

test("a pending backup made on the host's current version saves straight through", async () => {
  const { host, saver, backups } = setup();
  host.put(BOX, F, "v1\n");
  backups.put(BOX, F, { text: "offline edit\n", baseHash: h("v1\n") });
  const r = await saver.open(F, BOX);
  expect(r.backup).toBe("offline edit\n");
  // Typing back to the host's text is clean again: the base text is known.
  saver.edit(F, BOX, "v1\n");
  expect(saver.state(F, BOX)).toBe("clean");
  saver.edit(F, BOX, "offline edit\n");
  expect((await saver.save(F, BOX, "offline edit\n")).status).toBe("saved");
  expect(host.text(BOX, F)).toBe("offline edit\n");
  expect(backups.get(BOX, F)).toBeNull();
});

test("a pending backup that matches what the host holds is dropped on open, and the file is clean", async () => {
  const { host, saver, backups } = setup();
  host.put(BOX, F, "a\r\nb\r\n");
  backups.put(BOX, F, { text: "a\nb\n", baseHash: h("old\n") });
  const r = await saver.open(F, BOX);
  expect(r.backup).toBeUndefined();
  expect(saver.state(F, BOX)).toBe("clean");
  expect(saver.baseHash(F, BOX)).toBe(h("a\r\nb\r\n"));
  expect(backups.get(BOX, F)).toBeNull();
});

test("restore with a root puts back only that workspace's backups", async () => {
  const { saver, backups } = setup();
  backups.put(BOX, "/srv/app/a.rs", { text: "a\n", baseHash: h("a0\n") });
  backups.put(BOX, "/srv/other/b.rs", { text: "b\n", baseHash: h("b0\n") });
  expect(saver.restore(BOX, "/srv/app").map((b) => b.path)).toEqual(["/srv/app/a.rs"]);
  expect(saver.state("/srv/app/a.rs", BOX)).toBe("dirty");
  expect(saver.state("/srv/other/b.rs", BOX)).toBe("clean"); // untracked: not re-tracked
});

test("restore never re-tracks a buffer that is already loaded and clean", async () => {
  // A clean, loaded tab next to an older backup of the same file: the tab is
  // what the user sees and it agrees with the host. Resetting it to the
  // backup's old base would turn its next save into a spurious conflict.
  const { host, saver, backups } = setup();
  host.put(BOX, F, "v2\n");
  await saver.open(F, BOX);
  backups.put(BOX, F, { text: "stale\n", baseHash: h("v1\n") });
  saver.restore(BOX, "/srv/app");
  expect(saver.state(F, BOX)).toBe("clean");
  expect(saver.baseHash(F, BOX)).toBe(h("v2\n"));
  saver.edit(F, BOX, "next\n");
  expect((await saver.save(F, BOX, "next\n")).status).toBe("saved");
});

test("the conflict diff ignores line endings: a CRLF host file differs only where the text does", () => {
  // CodeMirror's text is LF-only whatever the file uses on the host.
  const d = conflictDiffText("a\r\nb\r\nc\r\n", "a\nB\nc\n");
  expect(d.split("\n")).toEqual(["@@ the host's version → yours @@", " a", "-b", "+B", " c", " "]);
});

// --- buffers with no known base ------------------------------------------------------
// A buffer tracked without a base (a save on a buffer never opened through the
// saver, a backup written by one) has nothing to check a write against, so it
// must never be written blind: the host's version is read first, and a host
// that holds something else is the user's call, not an overwrite.

test("a save with no known base never writes blind: a host holding something else is a conflict", async () => {
  const { host, saver, backups } = setup();
  host.put(BOX, F, "theirs\n");
  const r = await saver.save(F, BOX, "mine\n"); // never opened: no base
  expect(r).toEqual({ status: "conflict", remoteHash: h("theirs\n") });
  expect(host.writes()).toEqual([]);
  expect(host.text(BOX, F)).toBe("theirs\n");
  expect(saver.state(F, BOX)).toBe("conflict");
  expect(backups.get(BOX, F).text).toBe("mine\n");
  // Keep mine then writes over exactly the version the user was shown.
  const kept = await saver.resolve(F, BOX, "keep_mine", "mine\n");
  expect(kept.status).toBe("saved");
  expect(host.writes()[0][1].baseHash).toBe(h("theirs\n"));
  expect(host.text(BOX, F)).toBe("mine\n");
});

test("a save with no known base over a host that already holds that text settles without a write", async () => {
  const { host, saver, backups } = setup();
  host.put(BOX, F, "same\n");
  const r = await saver.save(F, BOX, "same\n");
  expect(r).toEqual({ status: "saved", hash: h("same\n") });
  expect(host.writes()).toEqual([]);
  expect(saver.state(F, BOX)).toBe("clean");
  expect(saver.baseHash(F, BOX)).toBe(h("same\n"));
  expect(backups.get(BOX, F)).toBeNull();
});

test("a restored backup with no base hash is conflict-checked too, never saved over the host", async () => {
  const { host, saver, backups } = setup();
  host.put(BOX, F, "v1\n");
  backups.put(BOX, F, { text: "edit\n", baseHash: null });
  saver.restore(BOX);
  const r = await saver.save(F, BOX, "edit\n");
  expect(r).toEqual({ status: "conflict", remoteHash: h("v1\n") });
  expect(host.writes()).toEqual([]);
  expect(host.text(BOX, F)).toBe("v1\n");
});

test("a save with no known base on an unreachable host keeps the text and reports the failure", async () => {
  const { host, saver, backups } = setup();
  host.failRead = "connection lost";
  await expect(saver.save(F, BOX, "mine\n")).rejects.toBe("connection lost");
  expect(host.writes()).toEqual([]);
  expect(saver.state(F, BOX)).toBe("dirty");
  expect(backups.get(BOX, F).text).toBe("mine\n");
});

test("the re-check of a restored backup with no base: a host already holding its text is not a conflict", async () => {
  const backups = createBackupStore(memStorage());
  backups.put(BOX, F, { text: "edit\n", baseHash: null });
  const host = makeHost();
  host.put(BOX, F, "edit\n");
  const saver = createRemoteSaver({ invoke: host.invoke, backups, isOffline: () => false });
  saver.restore(BOX);
  expect(await saver.recheck(BOX)).toEqual([{ path: F, changed: false }]);
  expect(saver.state(F, BOX)).toBe("clean");
  expect(saver.baseHash(F, BOX)).toBe(h("edit\n"));
  expect(backups.get(BOX, F)).toBeNull();
  expect(host.writes()).toEqual([]);
});

test("the re-check of a restored backup with no base over different host text flags it for the user", async () => {
  const backups = createBackupStore(memStorage());
  backups.put(BOX, F, { text: "edit\n", baseHash: null });
  const host = makeHost();
  host.put(BOX, F, "v1\n");
  const saver = createRemoteSaver({ invoke: host.invoke, backups, isOffline: () => false });
  saver.restore(BOX);
  expect(await saver.recheck(BOX)).toEqual([{ path: F, changed: true }]);
  expect(saver.state(F, BOX)).toBe("conflict");
  expect(backups.get(BOX, F).text).toBe("edit\n");
  expect(host.writes()).toEqual([]);
});

// --- a backup the host can no longer serve -------------------------------------------

test("missingOnHost tells a file the host doesn't have from a host that can't be reached", () => {
  expect(missingOnHost("No such file or directory (os error 2)")).toBe(true);
  expect(missingOnHost(`not found: ${F}`)).toBe(true);
  expect(missingOnHost(new Error("no such file"))).toBe(true);
  for (const e of ["connection lost", "timed out", "permission denied", null, undefined]) {
    expect(missingOnHost(e)).toBe(false);
  }
});

test("discarding a backup forgets the buffer: the backup goes and the re-check skips it", async () => {
  const backups = createBackupStore(memStorage());
  backups.put(BOX, F, { text: "edit\n", baseHash: h("v1\n") });
  const host = makeHost(); // F is gone from the host
  const saver = createRemoteSaver({ invoke: host.invoke, backups, isOffline: () => false });
  saver.restore(BOX);
  saver.discard(F, BOX);
  expect(backups.get(BOX, F)).toBeNull();
  expect(saver.state(F, BOX)).toBe("clean");
  host.calls.length = 0;
  expect(await saver.recheck(BOX)).toEqual([]);
  expect(host.calls).toEqual([]);
  expect(saver.restore(BOX)).toEqual([]);
});
