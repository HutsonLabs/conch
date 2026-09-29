// The personal Excalidraw library (ui/src/excaliLibrary.js, excali-rust
// ex-604): where it lives (~/.term-hut/excalidraw/library.excalidrawlib on the
// host that owns the workspace), how it is made the first time, and how an
// import — a libraries.excalidraw.com #addLibrary link, a library URL or a
// .excalidrawlib file's text — is merged into it by <excali-editor> and
// written back against the hash of what was read.
import { test, expect, describe } from "bun:test";
import { createHash } from "node:crypto";
import {
  LIBRARY_REL,
  emptyLibrary,
  createLibraryStore,
  importLibraryInto,
  fetchLibraryText,
} from "../src/excaliLibrary.js";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const HOME = "/Users/me";
const PATH = `${HOME}/.term-hut/excalidraw/library.excalidrawlib`;

/// A backend over a Map of files and a Set of directories, as hut-core
/// behaves: fs_create never clobbers and needs its parent, fs_write_text
/// needs the file and refuses a stale base hash with `conflict:`.
function fakeBackend({ files = {}, dirs = [HOME], unreadable = new Set() } = {}) {
  const store = new Map(Object.entries(files));
  const folders = new Set(dirs);
  const calls = [];
  const parent = (p) => p.slice(0, p.lastIndexOf("/"));
  const invoke = async (cmd, args) => {
    calls.push([cmd, args]);
    switch (cmd) {
      case "resolve_local_dir":
        if (args.path !== "~") throw `unexpected ${args.path}`;
        return HOME;
      case "fs_read_text":
        if (unreadable.has(args.path)) throw "invalid: not a UTF-8 text file";
        if (!store.has(args.path)) throw "No such file or directory (os error 2)";
        return store.get(args.path);
      case "fs_create": {
        const { path, isDir } = args;
        if (store.has(path) || folders.has(path)) throw `exists: "${path.split("/").pop()}" already exists`;
        if (!folders.has(parent(path))) throw "No such file or directory (os error 2)";
        if (isDir) folders.add(path);
        else store.set(path, "");
        return null;
      }
      case "fs_write_text": {
        const { path, contents, baseHash } = args;
        if (!store.has(path)) throw "No such file or directory (os error 2)";
        const now = sha(store.get(path));
        if (baseHash != null && baseHash !== now) throw `conflict: the file changed on disk (now ${now})`;
        store.set(path, contents);
        return null;
      }
      default:
        throw `unhandled ${cmd}`;
    }
  };
  return { invoke, store, folders, calls, of: (cmd) => calls.filter(([c]) => c === cmd).map(([, a]) => a) };
}

/// <excali-editor>'s library surface, as the vendored element has it: a URL
/// (or an #addLibrary link) is fetched through `fetch` (the element's
/// library-fetch), text is parsed, and the library merges or is replaced.
function fakeEditor({ fetch = async () => { throw new Error("no fetch"); } } = {}) {
  let items = [];
  const ed = {
    imports: [],
    async importLibrary(input, { merge = true } = {}) {
      ed.imports.push({ input, merge });
      const text = /^https?:\/\//.test(input) ? await fetch(input) : input;
      let data;
      try {
        data = JSON.parse(text);
      } catch (e) {
        throw new Error(`The library could not be imported (${e.message}).`);
      }
      const next = data.libraryItems ?? [];
      items = merge ? [...next.filter((n) => !items.some((i) => i.id === n.id)), ...items] : next;
      return items.length;
    },
    exportLibrary: () => JSON.stringify({ type: "excalidrawlib", version: 2, source: "x", libraryItems: items }, null, 2),
    items: () => items.map((i) => i.id),
  };
  return ed;
}

const lib = (...ids) => JSON.stringify({
  type: "excalidrawlib",
  version: 2,
  source: "https://excalidraw.com",
  libraryItems: ids.map((id) => ({ id, status: "published", created: 1, elements: [] })),
}, null, 2);

describe("where the library lives", () => {
  test("LIBRARY_REL is under ~/.term-hut", () => {
    expect(LIBRARY_REL).toBe(".term-hut/excalidraw/library.excalidrawlib");
  });

  test("a local workspace's library is in this Mac's home, resolved by the backend", async () => {
    const b = fakeBackend();
    expect(await createLibraryStore({ invoke: b.invoke }).path()).toBe(PATH);
    expect(b.of("resolve_local_dir")).toEqual([{ path: "~" }]);
  });

  test("an SSH workspace's library is in its host's home, and every call names the connection", async () => {
    const conn = { host: "box", user: "dev" };
    const calls = [];
    const invoke = async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === "fs_read_text") return lib("a");
      return null;
    };
    const store = createLibraryStore({ invoke, conn });
    expect(await store.path()).toBe(`~/${LIBRARY_REL}`);
    const r = await store.read();
    expect(r).toEqual({ text: lib("a"), hash: sha(lib("a")) });
    await store.write("x", r.hash);
    expect(calls.map(([c]) => c)).toEqual(["fs_read_text", "fs_write_text"]);
    for (const [, a] of calls) expect(a.conn).toEqual(conn);
    expect(calls[1][1]).toEqual({ path: `~/${LIBRARY_REL}`, contents: "x", baseHash: r.hash, conn });
  });
});

describe("the empty library", () => {
  test("is upstream's serializeLibraryAsJSON([]) (data/json.ts:137-145)", () => {
    expect(emptyLibrary("https://excalidraw.com")).toBe(`{
  "type": "excalidrawlib",
  "version": 2,
  "source": "https://excalidraw.com",
  "libraryItems": []
}`);
  });
});

describe("the store", () => {
  test("read is the file and the hash a save checks against, or null when there is none", async () => {
    const b = fakeBackend({ files: { [PATH]: lib("a") } });
    expect(await createLibraryStore({ invoke: b.invoke }).read()).toEqual({ text: lib("a"), hash: sha(lib("a")) });
    const empty = fakeBackend();
    expect(await createLibraryStore({ invoke: empty.invoke }).read()).toBeNull();
  });

  test("ensure makes ~/.term-hut/excalidraw and an empty file the first time, and never clobbers", async () => {
    const b = fakeBackend();
    const got = await createLibraryStore({ invoke: b.invoke }).ensure();
    expect(got).toEqual({ text: "", hash: sha("") });
    expect(b.of("fs_create")).toEqual([
      { path: `${HOME}/.term-hut`, isDir: true, conn: null },
      { path: `${HOME}/.term-hut/excalidraw`, isDir: true, conn: null },
      { path: PATH, isDir: false, conn: null },
    ]);
    expect(b.store.get(PATH)).toBe("");
  });

  test("ensure keeps directories that are already there", async () => {
    const b = fakeBackend({ dirs: [HOME, `${HOME}/.term-hut`] });
    await createLibraryStore({ invoke: b.invoke }).ensure();
    expect(b.folders.has(`${HOME}/.term-hut/excalidraw`)).toBe(true);
    expect(b.store.get(PATH)).toBe("");
  });

  test("a library file that exists but can't be read is an error, not a new empty library", async () => {
    const b = fakeBackend({ files: { [PATH]: "\u0000" }, dirs: [HOME, `${HOME}/.term-hut`, `${HOME}/.term-hut/excalidraw`], unreadable: new Set([PATH]) });
    await expect(createLibraryStore({ invoke: b.invoke }).ensure()).rejects.toThrow("not a UTF-8 text file");
    expect(b.store.get(PATH)).toBe("\u0000");
    expect(b.of("fs_write_text")).toEqual([]);
  });
});

describe("importing", () => {
  test("the first import makes the file and writes the merged library against the empty file's hash", async () => {
    const b = fakeBackend();
    const ed = fakeEditor();
    const r = await importLibraryInto(ed, lib("a", "b"), createLibraryStore({ invoke: b.invoke }), { source: "tauri://localhost" });
    expect(r).toEqual({ count: 2, path: PATH });
    // The editor's library starts as the stored one (none yet: upstream's
    // empty library), then the import merges into it.
    expect(ed.imports).toEqual([
      { input: emptyLibrary("tauri://localhost"), merge: false },
      { input: lib("a", "b"), merge: true },
    ]);
    const [w] = b.of("fs_write_text");
    expect(w.path).toBe(PATH);
    expect(w.baseHash).toBe(sha(""));
    expect(JSON.parse(b.store.get(PATH)).libraryItems.map((i) => i.id)).toEqual(["a", "b"]);
  });

  test("an import merges into the stored library: new items first, known ones kept once", async () => {
    const b = fakeBackend({ files: { [PATH]: lib("a", "b") } });
    const ed = fakeEditor();
    const r = await importLibraryInto(ed, lib("b", "c"), createLibraryStore({ invoke: b.invoke }));
    expect(r.count).toBe(3);
    expect(ed.imports[0]).toEqual({ input: lib("a", "b"), merge: false });
    expect(b.of("fs_write_text")[0].baseHash).toBe(sha(lib("a", "b")));
    expect(JSON.parse(b.store.get(PATH)).libraryItems.map((i) => i.id)).toEqual(["c", "a", "b"]);
    expect(b.of("fs_create")).toEqual([]);
  });

  test("a URL goes to the editor as is, which fetches it (the allow-list is the editor's)", async () => {
    const b = fakeBackend({ files: { [PATH]: lib("a") } });
    const fetched = [];
    const ed = fakeEditor({ fetch: async (u) => (fetched.push(u), lib("z")) });
    const url = "https://libraries.excalidraw.com/#addLibrary=https%3A%2F%2Fraw.githubusercontent.com%2Fexcalidraw%2Fexcalidraw-libraries%2Fmain%2Flibraries%2Fx%2Fy.excalidrawlib&token=t";
    await importLibraryInto(ed, url, createLibraryStore({ invoke: b.invoke }));
    expect(ed.imports[1]).toEqual({ input: url, merge: true });
    expect(fetched).toEqual([url]);
    expect(JSON.parse(b.store.get(PATH)).libraryItems.map((i) => i.id)).toEqual(["z", "a"]);
  });

  test("an import the editor refuses writes nothing", async () => {
    const b = fakeBackend({ files: { [PATH]: lib("a") } });
    const ed = fakeEditor();
    await expect(importLibraryInto(ed, "not json", createLibraryStore({ invoke: b.invoke }))).rejects.toThrow("could not be imported");
    expect(b.of("fs_write_text")).toEqual([]);
    expect(b.store.get(PATH)).toBe(lib("a"));
  });

  test("a stored library the editor can't read is reported, and not overwritten", async () => {
    const b = fakeBackend({ files: { [PATH]: "{ broken" } });
    const ed = fakeEditor();
    await expect(importLibraryInto(ed, lib("c"), createLibraryStore({ invoke: b.invoke }))).rejects.toThrow(
      `${PATH} could not be read`,
    );
    expect(b.of("fs_write_text")).toEqual([]);
    expect(b.store.get(PATH)).toBe("{ broken");
  });

  test("a library written by another window in between is merged, not overwritten", async () => {
    const b = fakeBackend({ files: { [PATH]: lib("a") } });
    const store = createLibraryStore({ invoke: b.invoke });
    // Another window adds "w" after this import read the file.
    const read = store.read;
    let once = true;
    store.read = async () => {
      const r = await read();
      if (once) {
        once = false;
        b.store.set(PATH, lib("w", "a"));
      }
      return r;
    };
    const ed = fakeEditor();
    const r = await importLibraryInto(ed, lib("c"), store);
    expect(b.of("fs_write_text").length).toBe(2);
    expect(r.count).toBe(3);
    expect(JSON.parse(b.store.get(PATH)).libraryItems.map((i) => i.id)).toEqual(["c", "w", "a"]);
  });

  test("a conflict that keeps happening is an error after the retry", async () => {
    const b = fakeBackend({ files: { [PATH]: lib("a") } });
    const store = createLibraryStore({ invoke: b.invoke });
    store.write = async () => {
      throw "conflict: the file changed on disk (now abc)";
    };
    await expect(importLibraryInto(fakeEditor(), lib("c"), store)).rejects.toThrow("conflict:");
  });
});

describe("fetching a library", () => {
  test("resolves the body of a 2xx reply", async () => {
    const f = async (url) => ({ ok: true, status: 200, text: async () => `body of ${url}` });
    expect(await fetchLibraryText("https://raw.githubusercontent.com/excalidraw/excalidraw-libraries/x", f)).toBe(
      "body of https://raw.githubusercontent.com/excalidraw/excalidraw-libraries/x",
    );
  });

  test("rejects with the status otherwise", async () => {
    const f = async () => ({ ok: false, status: 404, text: async () => "" });
    await expect(fetchLibraryText("https://excalidraw.com/x", f)).rejects.toThrow("HTTP 404");
  });
});
