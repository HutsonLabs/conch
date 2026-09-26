// Pins ui/src/remoteBackup.js: the local copy of unsaved remote buffers
// (docs/plans/remote-server.md §3 "Never lose work"; Zed backs dirty remote
// buffers up locally so a failed reconnect loses nothing).
//
// What matters: a backup survives the app restarting (a new store over the
// same storage finds it), it is keyed by connection AND path (the same path
// on two hosts is two files), it keeps the base hash the buffer was loaded
// at (so the eventual save is still conflict-checked), and a storage that is
// full or corrupt costs the backup, never the editor.
import { test, expect } from "bun:test";
import { createBackupStore, backupsUnder } from "../src/remoteBackup.js";

/// localStorage's interface over a Map, including the enumeration (length,
/// key(i)) a restart needs to find what was left behind.
function memStorage() {
  const m = new Map();
  return {
    map: m,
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
const NOTES = { host: "notes-box", user: "me", port: 2222 };

test("a backup reads back with its text and base hash", () => {
  const b = createBackupStore(memStorage());
  expect(b.put(BOX, "/srv/app/main.rs", { text: "fn main() {}\n", baseHash: "aa11" })).toBe(true);
  expect(b.get(BOX, "/srv/app/main.rs")).toMatchObject({
    conn: BOX,
    path: "/srv/app/main.rs",
    text: "fn main() {}\n",
    baseHash: "aa11",
  });
});

test("every backup is stamped with when it was taken", () => {
  const b = createBackupStore(memStorage());
  const before = Date.now();
  b.put(BOX, "/a", { text: "x", baseHash: "h" });
  expect(b.get(BOX, "/a").savedAt).toBeGreaterThanOrEqual(before);
});

test("a backup survives an app restart: a new store over the same storage finds it", () => {
  const storage = memStorage();
  createBackupStore(storage).put(NOTES, "/Users/me/notes.md", { text: "unsaved", baseHash: "bb22" });
  const after = createBackupStore(storage);
  expect(after.list()).toEqual([
    expect.objectContaining({ conn: NOTES, path: "/Users/me/notes.md", text: "unsaved", baseHash: "bb22" }),
  ]);
});

test("the same path on two hosts is two backups", () => {
  const b = createBackupStore(memStorage());
  b.put(BOX, "/srv/app/main.rs", { text: "box", baseHash: "1" });
  b.put(OTHER, "/srv/app/main.rs", { text: "other", baseHash: "2" });
  expect(b.get(BOX, "/srv/app/main.rs").text).toBe("box");
  expect(b.get(OTHER, "/srv/app/main.rs").text).toBe("other");
});

test("list(conn) is only that workspace's backups", () => {
  const b = createBackupStore(memStorage());
  b.put(BOX, "/a", { text: "1", baseHash: "h" });
  b.put(BOX, "/b", { text: "2", baseHash: "h" });
  b.put(OTHER, "/a", { text: "3", baseHash: "h" });
  expect(b.list(BOX).map((e) => e.path).sort()).toEqual(["/a", "/b"]);
  expect(b.list(OTHER).map((e) => e.text)).toEqual(["3"]);
  expect(b.list()).toHaveLength(3);
});

test("a connection is matched by its key, not by object identity", () => {
  const b = createBackupStore(memStorage());
  b.put({ host: "build-box", user: "dev", port: 22 }, "/a", { text: "x", baseHash: "h" });
  expect(b.get({ port: 22, user: "dev", host: "build-box" }, "/a")?.text).toBe("x");
});

test("a newer backup replaces the older one for the same file", () => {
  const b = createBackupStore(memStorage());
  b.put(BOX, "/a", { text: "one", baseHash: "h" });
  b.put(BOX, "/a", { text: "two", baseHash: "h" });
  expect(b.get(BOX, "/a").text).toBe("two");
  expect(b.list(BOX)).toHaveLength(1);
});

test("remove forgets the backup (a save landed, or the user took theirs)", () => {
  const storage = memStorage();
  const b = createBackupStore(storage);
  b.put(BOX, "/a", { text: "x", baseHash: "h" });
  b.remove(BOX, "/a");
  expect(b.get(BOX, "/a")).toBeNull();
  expect(createBackupStore(storage).list()).toEqual([]);
});

test("local files are never backed up: the disk is right there", () => {
  const storage = memStorage();
  const b = createBackupStore(storage);
  expect(b.put(null, "/Users/me/a.txt", { text: "x", baseHash: "h" })).toBe(false);
  expect(b.get(null, "/Users/me/a.txt")).toBeNull();
  expect(storage.length).toBe(0);
});

test("a full storage costs the backup, not the editor", () => {
  const storage = memStorage();
  storage.setItem = () => {
    throw new Error("QuotaExceededError");
  };
  const b = createBackupStore(storage);
  expect(b.put(BOX, "/a", { text: "x".repeat(10), baseHash: "h" })).toBe(false);
});

test("a corrupt entry is skipped, and the rest are still found", () => {
  const storage = memStorage();
  const b = createBackupStore(storage);
  b.put(BOX, "/good", { text: "ok", baseHash: "h" });
  // Something under the store's own key prefix, mangled (a crash mid-write,
  // an older format): derived from the key the store wrote, so the test
  // doesn't depend on how keys are spelled.
  const goodKey = [...storage.map.keys()][0];
  storage.setItem(`${goodKey}#mangled`, "{not json");
  expect(createBackupStore(storage).list().map((e) => e.path)).toEqual(["/good"]);
});

test("other things in localStorage are never mistaken for backups", () => {
  const storage = memStorage();
  storage.setItem("termhut.ui.v1", JSON.stringify({ panels: [] }));
  storage.setItem("something-else", "{}");
  expect(createBackupStore(storage).list()).toEqual([]);
});

// --- which backups belong to a workspace -------------------------------------------

test("a workspace's backups are the ones under its root, however the root is spelled", () => {
  const e = (path) => ({ conn: BOX, path, text: "x", baseHash: null });
  const all = [e("/srv/app/main.rs"), e("/srv/app/src/lib.rs"), e("/srv/application/x.rs"), e("/srv/app"), e("/etc/hosts")];
  const paths = (root) => backupsUnder(all, root).map((b) => b.path);
  expect(paths("/srv/app")).toEqual(["/srv/app/main.rs", "/srv/app/src/lib.rs"]);
  // A trailing slash is the same root, not a root that matches nothing.
  expect(paths("/srv/app/")).toEqual(["/srv/app/main.rs", "/srv/app/src/lib.rs"]);
  // A workspace at the filesystem root owns every absolute path.
  expect(paths("/")).toEqual(all.map((b) => b.path));
});
