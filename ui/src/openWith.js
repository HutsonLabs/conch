// Files handed to term.hut from outside it: a Finder double-click or Open With
// (the CFBundleDocumentTypes in src-tauri/Info.plist), `open -a term.hut …`,
// or `th src/main.rs` from a shell. The backend funnels all three into one
// queue (queue_opens in main.rs) rather than emitting straight at us, because a
// cold launch delivers the file before this module exists — so the event is
// only a nudge and the queue is the truth. We drain it once at startup and
// again on every nudge; draining an empty queue is free, so a nudge that
// arrives twice, or before anyone was listening, both cost nothing.
//
// Opening a file means opening its *workspace*: the backend resolves each path
// to the enclosing git repo (or its parent directory) and we anchor that first,
// so the tree, the terminal and the LSP are looking at the same project as the editor
// rather than at whatever was anchored an hour ago.
import { invoke, listen } from "./tauri.js";
import { openInEditor } from "./editor.js";
import { anchorFolder, anchorsSettled } from "./anchors.js";
import { revealFile } from "./tree.js";
import { toast } from "./toast.js";

/// Open one queued item: anchor its workspace, then show the file.
async function openOne({ path, isDir, anchor }) {
  await anchorFolder(anchor);
  // The anchor switch is what re-roots the tree and restores that workspace's
  // editor tabs; opening into it before that finishes loses the race (see
  // anchorsSettled).
  await anchorsSettled();
  // A folder *is* the workspace — anchoring it was the whole job.
  if (isDir) return;
  await openInEditor(path);
  // "show-panel" *adds* the editor to whatever is already on screen — it is
  // main.js's setPanel(name, true), not a switch — so a `th open` fired from a
  // shell running inside the terminal pane puts the file next to that shell
  // rather than over it. The PTY is never touched: the pane keeps its slot in
  // the layout and only gets refit for its new width.
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  // Best-effort: puts the file under the cursor in the sidebar too. Fails
  // harmlessly for a path the tree can't reach (a hidden file with hidden
  // files off), which is not worth a message.
  revealFile(path).catch(() => {});
}

/// Take everything waiting and open it. Sequential: several files dropped on
/// the dock icon at once become several tabs, and the last one ends in front,
/// which matches how the tree's own multi-open behaves.
async function drain() {
  let items;
  try {
    items = await invoke("take_pending_opens");
  } catch (e) {
    console.error("take_pending_opens failed", e);
    return;
  }
  for (const item of items) {
    try {
      await openOne(item);
    } catch (e) {
      console.error("open failed", item?.path, e);
      toast(`Could not open ${item?.path}: ${e}`, "err");
    }
  }
}

/// Desktop only, and deliberately so: these paths are on the machine running
/// the app, delivered by that machine's Finder. A browser client on the LAN
/// draining the same queue would take files off the webview's hands and open
/// something its own user never asked for.
export function initOpenWith() {
  if (!window.__TAURI__) return;
  listen("file://open", drain);
  drain();
}
