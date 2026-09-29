// A new .excalidraw file: the tree's New drawing (tree.js), excali-rust ex-603.
//
// The file starts as upstream Excalidraw's own empty scene, what its
// serializeAsJSON writes for no elements, the default app state and no files
// (packages/excalidraw/data/json.ts serializeAsJSON with cleanAppStateForExport:
// the appState keys appState.ts marks `export: true`). `source` is its
// getExportSource(), the page's origin, which is what <excali-editor> stamps on
// its own saves too, so the file opens clean and its first save changes only
// what was drawn.
//
// It takes two calls that already work on every workspace, local or SSH:
// fs_create, which never clobbers (a taken name is its `exists:` refusal), then
// fs_write_text of the scene against the hash of the empty file just made, so
// anything that wrote the file in between is a conflict, not overwritten.

export const DRAWING_EXT = ".excalidraw";

/// hut-core's content hash (hex SHA-256) of an empty file.
export const EMPTY_FILE_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// The file name for what was typed: `.excalidraw` added unless it's there
/// (in any case, as preview.js matches it).
export function drawingFileName(typed) {
  return typed.toLowerCase().endsWith(DRAWING_EXT) ? typed : `${typed}${DRAWING_EXT}`;
}

/// Upstream's serializeAsJSON([], getDefaultAppState(), {}, "local").
export function emptyScene(source) {
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source,
    elements: [],
    appState: {
      gridSize: 20,
      gridStep: 5,
      gridModeEnabled: false,
      viewBackgroundColor: "#ffffff",
      lockedMultiSelections: {},
    },
    files: {},
  }, null, 2);
}

/// Create `name` in `dir` as an empty drawing; resolves its path. A refused
/// create rejects with fs_create's error; a failed write rejects with an
/// Error that says the file is there but empty, its path as `created`.
export async function createDrawing(dir, name, { invoke, conn, source }) {
  const file = drawingFileName(name);
  const path = `${dir}/${file}`;
  await invoke("fs_create", { path, isDir: false, conn });
  try {
    await invoke("fs_write_text", { path, contents: emptyScene(source), baseHash: EMPTY_FILE_HASH, conn });
  } catch (e) {
    const err = new Error(`${file} was created, but its empty scene could not be written: ${e?.message ?? e}`);
    err.created = path;
    throw err;
  }
  return path;
}
