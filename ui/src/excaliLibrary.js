// The personal Excalidraw library (excali-rust ex-604).
//
// One .excalidrawlib per host, at ~/.term-hut/excalidraw/library.excalidrawlib
// on the host that owns the workspace: a local workspace's is this Mac's (the
// backend resolves `~`), an SSH workspace's is its host's (conch-server resolves
// `~/…` against the login home), so it follows the anchored-workspace model
// the same way the drawings do.
//
// <excali-editor> does the library itself, as upstream's does: an import is
// its importLibrary(textOrUrl, { merge: true }), which parses and restores
// the items (parseLibraryJSON), merges them (mergeLibraryItems: new ones
// first, known ones kept once) and, for a URL, checks upstream's allow-list
// and resolves a libraries.excalidraw.com `#addLibrary=` link before asking
// the host to fetch (library-fetch). This module only keeps the file: the
// stored library goes into the editor first, the import merges on top, and
// exportLibrary()'s text is written against the hash of what was read, so a
// library another window wrote in between is merged again, not overwritten.
import { sha256Hex, parseConflict } from "./remoteSave.js";

/// The library's path under the home directory.
export const LIBRARY_REL = ".term-hut/excalidraw/library.excalidrawlib";

/// Upstream's serializeLibraryAsJSON([]) (data/json.ts): what an editor's
/// library is replaced with when there is no stored one yet.
export function emptyLibrary(source) {
  return JSON.stringify({ type: "excalidrawlib", version: 2, source, libraryItems: [] }, null, 2);
}

const exists = (e) => String(e?.message ?? e).startsWith("exists:");

/// The library file of the workspace on `conn` (null: this Mac), through the
/// same commands the tree and the editor use.
export function createLibraryStore({ invoke, conn = null }) {
  let home = null;
  const homeDir = async () => (home ??= conn ? "~" : await invoke("resolve_local_dir", { path: "~" }));
  const store = {
    path: async () => `${await homeDir()}/${LIBRARY_REL}`,
    /// `{ text, hash }`, the hash being what a write checks against; null
    /// when the file can't be read (most often: there is none yet).
    async read() {
      const path = await store.path();
      try {
        const text = await invoke("fs_read_text", { path, conn });
        return { text, hash: await sha256Hex(text) };
      } catch {
        return null;
      }
    },
    /// The file, made empty (with its directories) if there is none. A file
    /// that is there but can't be read rejects with the read's error: it is
    /// never replaced by a new library.
    async ensure() {
      const got = await store.read();
      if (got) return got;
      const base = await homeDir();
      const path = await store.path();
      for (const dir of [`${base}/.term-hut`, `${base}/.term-hut/excalidraw`]) {
        try {
          await invoke("fs_create", { path: dir, isDir: true, conn });
        } catch (e) {
          if (!exists(e)) throw e;
        }
      }
      try {
        await invoke("fs_create", { path, isDir: false, conn });
      } catch (e) {
        if (!exists(e)) throw e;
        // It appeared, or it was there all along and the read failed: read
        // again, and let a real failure say what it is.
        let text;
        try {
          text = await invoke("fs_read_text", { path, conn });
        } catch (err) {
          throw asError(err);
        }
        return { text, hash: await sha256Hex(text) };
      }
      return { text: "", hash: await sha256Hex("") };
    },
    async write(text, baseHash) {
      await invoke("fs_write_text", { path: await store.path(), contents: text, baseHash, conn });
    },
  };
  return store;
}

const asError = (e) => (e instanceof Error ? e : new Error(String(e)));

/// Merge `input` (library text, a library URL or a `#addLibrary=` link) into
/// the stored library through `ed`, an <excali-editor>, and write the result.
/// Resolves `{ count, path }`, the library's item count and where it went.
/// Nothing is written when the editor refuses the input or the stored file.
export async function importLibraryInto(ed, input, store, { source = globalThis.location?.origin ?? "" } = {}) {
  const path = await store.path();
  for (let attempt = 0; ; attempt++) {
    const { text, hash } = await store.ensure();
    try {
      await ed.importLibrary(text.trim() ? text : emptyLibrary(source), { merge: false });
    } catch (e) {
      throw new Error(`${path} could not be read: ${asError(e).message}`);
    }
    const count = await ed.importLibrary(input, { merge: true });
    try {
      await store.write(ed.exportLibrary(), hash);
      return { count, path };
    } catch (e) {
      if (attempt === 0 && parseConflict(e)) continue;
      throw asError(e);
    }
  }
}

/// The body of `url`, for <excali-editor>'s library-fetch (which only asks
/// for URLs its allow-list passed).
export async function fetchLibraryText(url, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.text();
}
