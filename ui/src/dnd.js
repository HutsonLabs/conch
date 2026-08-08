// Drag and drop between the file tree, the terminal, the chat composer and
// Finder. Two independent mechanisms share this module:
//
// - Internal drags are pointer-based (the same idiom as layout.js's pane
//   grips), not HTML5 DnD — Tauri's native drag-drop interception owns that
//   channel for external drops, and a pointer drag can't fight it. A tree row
//   dragged onto a folder moves it (fs_rename, so the no-clobber guard and
//   SSH support come for free) — and dragging a row that's part of the tree's
//   multi-selection carries the whole selection; onto the terminal it pastes
//   the shell-quoted path(s); onto the Claude pane it inserts @-mention(s).
//
// - External drops arrive from Finder via the tauri://drag-* events, which
//   carry full paths (physical-pixel positions; scaled below). Over the tree
//   they copy into the folder under the cursor — an SFTP upload on a remote
//   anchor. Over the terminal they paste quoted paths. Over the composer an
//   image attaches to the next message, anything else inserts an @-mention.
//
// Drag *out* to Finder is deliberately absent: a webview can't start a native
// drag session, and "Show in Finder" already covers the export path.
import { invoke, listen } from "./tauri.js";
import { activeConn } from "./anchors.js";
import { treeRootPath, reloadDir } from "./tree.js";
import { activeTermId } from "./terminals.js";
import { addImageBytes } from "./attachments.js";
import { mentionInComposer } from "./dom.js";
import { toast, choiceDialog } from "./toast.js";

const parentOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
const baseOf = (p) => p.slice(p.lastIndexOf("/") + 1);

/// Quote a path the way you'd type it at a shell prompt: bare when it's plain,
/// single-quoted (with embedded quotes escaped) otherwise.
const shQuote = (p) =>
  /^[A-Za-z0-9_\-./~]+$/.test(p) ? p : `'${p.replaceAll("'", `'\\''`)}'`;

/// Type the given paths into the active shell, space-separated and with a
/// trailing space so the next path (or the user) can follow on.
function pasteIntoTerminal(paths) {
  const id = activeTermId();
  if (!id) return;
  invoke("pty_write", { termId: id, data: paths.map(shQuote).join(" ") + " " }).catch(() => {});
}

/// @-mention `path` in the composer, repo-relative when it's under the root
/// (the form the tree's dblclick uses), absolute otherwise.
function mentionPath(path) {
  const root = treeRootPath();
  mentionInComposer(root && path.startsWith(root + "/") ? path.slice(root.length + 1) : path);
}

// --- Drop-target resolution (shared by both mechanisms) -------------------

/// The sidebar takes drops only while it's showing the file tree — the git
/// view renders unrelated rows into the same-looking .tree-item markup.
const treeVisible = () =>
  document.body.dataset.files === "on" &&
  document.getElementById("sidebar").dataset.view !== "git" &&
  !!treeRootPath();

/// What sits under a viewport point: a tree directory, the terminal, the
/// Claude pane, or nothing droppable. A file row targets its containing
/// directory — dropping "onto a file" means "next to it".
function targetAt(x, y) {
  const under = document.elementFromPoint(x, y);
  if (!under) return null;
  if (document.getElementById("sidebar").contains(under)) {
    if (!treeVisible()) return null;
    const row = under.closest(".tree-item[data-path]");
    const dir = !row
      ? treeRootPath()
      : row.classList.contains("dir")
        ? row.dataset.path
        : parentOf(row.dataset.path);
    return { kind: "tree", dir };
  }
  if (under.closest("#terminal-pane")) return { kind: "terminal" };
  if (under.closest("#claude-pane")) return { kind: "claude" };
  return null;
}

/// The element whose highlight says "this is where it lands": the target
/// directory's own row, the whole tree for the root, or the pane.
function highlightEl(target) {
  if (!target) return null;
  if (target.kind === "terminal") return document.getElementById("terminal-pane");
  if (target.kind === "claude") return document.getElementById("claude-pane");
  if (target.dir === treeRootPath()) return document.getElementById("tree-root");
  return (
    [...document.querySelectorAll("#tree-root .tree-item.dir")].find(
      (r) => r.dataset.path === target.dir,
    ) ?? document.getElementById("tree-root")
  );
}

let marked = null;
function mark(el) {
  if (marked === el) return;
  marked?.classList.remove("drop-target");
  marked = el;
  marked?.classList.add("drop-target");
}

// --- Internal drags (tree rows) -------------------------------------------

/// A tree-target is pointless when it wouldn't move anything (same parent) and
/// forbidden when it would move a folder into itself.
function validMove(src, isDir, target) {
  if (!target) return false;
  if (target.kind !== "tree") return true;
  if (target.dir === parentOf(src)) return false;
  if (isDir && (target.dir === src || target.dir.startsWith(src + "/"))) return false;
  return true;
}

/// Name collision at the destination (the backend flags it with an `exists:`
/// error prefix): ask what to do. Resolves "overwrite", "keepBoth" or null —
/// the ids double as the retry flag fs_rename/fs_copy_in take.
function conflictChoice(name) {
  return choiceDialog({
    title: `“${name}” already exists here`,
    body: "Replace the existing item, or keep both?",
    choices: [
      { id: "overwrite", label: "Replace", danger: true },
      { id: "keepBoth", label: "Keep Both" },
    ],
  });
}

async function moveEntry(src, destDir) {
  const args = { from: src, to: `${destDir}/${baseOf(src)}`, conn: activeConn() };
  let res;
  try {
    res = await invoke("fs_rename", args);
  } catch (e) {
    if (!String(e).startsWith("exists:")) {
      toast(`Could not move: ${e}`, "err");
      return;
    }
    const choice = await conflictChoice(baseOf(src));
    if (!choice) return;
    try {
      res = await invoke("fs_rename", { ...args, [choice]: true });
    } catch (e2) {
      toast(`Could not move: ${e2}`, "err");
      return;
    }
  }
  // Both ends re-list: the row leaves one directory and appears in the other.
  // The destination comes from the returned path, not the asked-for one —
  // under keep-both the file landed beside the original, under a new name.
  await reloadDir(parentOf(src));
  await reloadDir(parentOf(res.path));
}

function initInternalDrag() {
  const rootEl = document.getElementById("tree-root");
  rootEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    // Not from the inline create/rename field or a button — and only genuine
    // rows (the git view delegates off #git-root, which never reaches here).
    const row = e.target.closest?.(".tree-item[data-path]");
    if (!row || e.target.closest("input, button")) return;
    const src = row.dataset.path;
    // Dragging a row that's part of a multi-selection carries the whole
    // selection (nested paths collapse into their selected ancestor — moving
    // the parent already moves them). Any other row drags alone.
    const selRows = row.classList.contains("selected")
      ? [...document.querySelectorAll("#tree-root .tree-item.selected")]
      : [row];
    let srcs = selRows.map((r) => ({
      path: r.dataset.path,
      isDir: r.classList.contains("dir"),
    }));
    srcs = srcs.filter((s) => !srcs.some((q) => q.path !== s.path && s.path.startsWith(q.path + "/")));
    const startX = e.clientX;
    const startY = e.clientY;
    let ghost = null; // non-null once the threshold is crossed
    let target = null;

    const activate = () => {
      row.setPointerCapture(e.pointerId);
      document.getSelection()?.removeAllRanges();
      document.body.classList.add("tree-dragging");
      ghost = document.createElement("div");
      ghost.id = "drag-ghost";
      ghost.textContent = srcs.length > 1 ? `${srcs.length} items` : baseOf(src);
      document.body.appendChild(ghost);
    };

    const teardown = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("keydown", onKey, true);
      if (!ghost) return;
      ghost.remove();
      document.body.classList.remove("tree-dragging");
      mark(null);
      // A click follows this pointerup and would open the dragged file in the
      // editor. Eat exactly that one; the timeout disarms the trap in case the
      // browser decides this gesture produced no click at all.
      const eat = (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
      };
      window.addEventListener("click", eat, true);
      setTimeout(() => window.removeEventListener("click", eat, true), 0);
    };

    const onMove = (ev) => {
      if (!ghost) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        activate();
      }
      ghost.style.left = `${ev.clientX + 12}px`;
      ghost.style.top = `${ev.clientY + 12}px`;
      const t = targetAt(ev.clientX, ev.clientY);
      // A tree target is live when it moves at least one of the dragged rows.
      target = srcs.some((s) => validMove(s.path, s.isDir, t)) ? t : null;
      mark(highlightEl(target));
    };

    const onUp = () => {
      const t = ghost ? target : null;
      teardown();
      if (!t) return;
      if (t.kind === "tree") {
        // Sequential, so a conflict dialog for one entry doesn't race the
        // next; rows the move wouldn't change (same parent) are skipped.
        (async () => {
          for (const s of srcs) {
            if (validMove(s.path, s.isDir, t)) await moveEntry(s.path, t.dir);
          }
        })();
      } else if (t.kind === "terminal") {
        pasteIntoTerminal(srcs.map((s) => s.path));
      } else if (t.kind === "claude") {
        for (const s of srcs) mentionPath(s.path);
      }
    };

    const onKey = (ev) => {
      if (ev.key !== "Escape") return;
      ev.stopPropagation();
      target = null;
      teardown();
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("keydown", onKey, true);
  });
}

// --- External drops (Finder) ----------------------------------------------

// Media types the chat pipeline attaches directly; anything else raster-ish
// still goes through addImageBytes, whose canvas fallback re-encodes to PNG.
const IMAGE_EXT = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["bmp", "image/bmp"],
  ["tiff", "image/tiff"],
  ["tif", "image/tiff"],
  ["heic", "image/heic"],
]);
const imageType = (path) => IMAGE_EXT.get(path.slice(path.lastIndexOf(".") + 1).toLowerCase());

/// Copy dropped paths into a tree directory, sequentially so the error toast
/// (if any) names the first failure instead of racing several.
async function copyIntoTree(paths, destDir) {
  const conn = activeConn();
  if (conn) toast(`Uploading to ${baseOf(destDir)}…`);
  let copied = 0;
  for (const src of paths) {
    try {
      try {
        await invoke("fs_copy_in", { src, destDir, conn });
      } catch (e) {
        if (!String(e).startsWith("exists:")) throw e;
        const choice = await conflictChoice(baseOf(src));
        if (!choice) continue; // declining one collision isn't a failure — keep going
        await invoke("fs_copy_in", { src, destDir, conn, [choice]: true });
      }
      copied++;
    } catch (e) {
      toast(`Could not copy "${baseOf(src)}": ${e}`, "err");
      break;
    }
  }
  if (copied) {
    await reloadDir(destDir);
    if (conn || copied > 1) toast(`Copied ${copied} item${copied === 1 ? "" : "s"}`);
  }
}

/// A Finder drop on the composer: images attach to the next message, anything
/// else becomes an @-mention (only meaningful when the session's filesystem is
/// this machine's — on a remote anchor the CLI can't read a local path).
async function dropOnComposer(paths) {
  for (const path of paths) {
    const type = imageType(path);
    if (type) {
      try {
        const bytes = await invoke("fs_read_bytes", { path });
        addImageBytes(baseOf(path), type, new Uint8Array(bytes));
      } catch (e) {
        toast(`Could not read "${baseOf(path)}": ${e}`, "err");
      }
    } else if (activeConn()) {
      toast("Can't mention a local file in a remote workspace", "err");
    } else {
      mentionPath(path);
    }
  }
}

function initExternalDrops() {
  // Positions arrive in physical pixels; elementFromPoint wants CSS pixels.
  const at = (payload) => {
    const s = window.devicePixelRatio || 1;
    return { x: payload.position.x / s, y: payload.position.y / s };
  };
  const over = (e) => {
    const { x, y } = at(e.payload);
    mark(highlightEl(targetAt(x, y)));
  };
  listen("tauri://drag-enter", over);
  listen("tauri://drag-over", over);
  listen("tauri://drag-leave", () => mark(null));
  listen("tauri://drag-drop", (e) => {
    mark(null);
    const { x, y } = at(e.payload);
    const target = targetAt(x, y);
    const paths = e.payload.paths ?? [];
    if (!target || !paths.length) return;
    if (target.kind === "tree") copyIntoTree(paths, target.dir);
    else if (target.kind === "terminal") pasteIntoTerminal(paths);
    else if (target.kind === "claude") dropOnComposer(paths);
  });
}

export function initDnd() {
  initInternalDrag();
  initExternalDrops();
}
