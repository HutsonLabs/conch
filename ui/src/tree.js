// File tree sidebar. Lazy-loads directories via the Rust fs_list command.
// Clicking a file inserts an @-mention into the chat input; the IDE server
// can also ask us to reveal a file (openFile tool).
//
// The root is the active anchor (anchors.js), not the shell's cwd — the tree
// follows explicit anchor selection, never `cd`.
import { invoke } from "./tauri.js";
import { activePath, onAnchorChange } from "./anchors.js";
import { openInEditor } from "./editor.js";
import { fileIcon, folderIcon } from "./icons.js";

// Inline the (unflavored) SVG so its --vscode-ctp-* CSS vars resolve against
// the document. An <img src> would render but stay uncolored.
function iconSpan(markup) {
  const span = document.createElement("span");
  span.className = "ficon";
  span.innerHTML = markup;
  return span;
}

const sidebar = document.getElementById("sidebar");
const rootEl = document.getElementById("tree-root");
let rootPath = null;

function shortName(p) {
  return p.replace(/^\/Users\/[^/]+/, "~");
}

async function renderDir(container, path) {
  let entries;
  try {
    entries = await invoke("fs_list", { path });
  } catch (e) {
    container.appendChild(Object.assign(document.createElement("div"), {
      className: "tree-item", textContent: String(e),
    }));
    return;
  }
  for (const { name, isDir } of entries) {
    if (name === ".git" || name === "node_modules" || name === ".DS_Store") continue;
    const item = document.createElement("div");
    item.className = "tree-item" + (isDir ? " dir" : "");
    item.dataset.path = `${path}/${name}`;
    const twisty = document.createElement("span");
    twisty.className = "twisty";
    twisty.textContent = isDir ? "▸" : "";
    item.appendChild(twisty);
    const icon = iconSpan(isDir ? folderIcon(name, false) : fileIcon(name));
    item.appendChild(icon);
    item.appendChild(document.createTextNode(name));
    container.appendChild(item);

    if (isDir) {
      const children = document.createElement("div");
      children.className = "tree-children";
      children.style.display = "none";
      container.appendChild(children);
      item.addEventListener("click", async () => {
        const open = children.style.display !== "none";
        children.style.display = open ? "none" : "";
        twisty.textContent = open ? "▸" : "▾";
        icon.innerHTML = folderIcon(name, !open);
        if (!open && !children.childElementCount) {
          await renderDir(children, item.dataset.path);
        }
      });
    } else {
      // Single click inserts an @-mention; double click opens the file in the
      // editor. Delay the single-click action so a following dblclick can
      // cancel it (otherwise dblclick would also insert two mentions).
      let clickTimer = null;
      item.addEventListener("click", () => {
        if (clickTimer) return; // second click of a dblclick; ignore here
        clickTimer = setTimeout(() => {
          clickTimer = null;
          const input = document.getElementById("chat-input");
          const rel = rootPath && item.dataset.path.startsWith(rootPath + "/")
            ? item.dataset.path.slice(rootPath.length + 1)
            : item.dataset.path;
          input.value = (input.value ? input.value + " " : "") + "@" + rel + " ";
          input.focus();
        }, 220);
      });
      item.addEventListener("dblclick", () => {
        if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
        openInEditor(item.dataset.path);
        // Ensure the editor pane is open (idempotent) — main.js owns panels.
        window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
      });
    }
  }
}

/// Render the tree rooted at `path` (the active anchor). Null path = empty
/// state: the switcher's "+ Add folder" is the only thing shown.
export async function setTreeRoot(path) {
  rootPath = path ?? null;
  rootEl.textContent = "";
  if (!rootPath) return;
  const header = document.createElement("div");
  header.className = "tree-item dir";
  header.style.fontWeight = "600";
  const base = rootPath.split("/").filter(Boolean).pop() || rootPath;
  header.appendChild(iconSpan(folderIcon(base, true)));
  header.appendChild(document.createTextNode(shortName(rootPath)));
  rootEl.appendChild(header);
  await renderDir(rootEl, rootPath);
}

export function refreshTree() {
  return setTreeRoot(activePath());
}

/// Reveal + highlight a path (used by the IDE openFile tool). Returns true
/// if the file is under the current root.
export function revealFile(path) {
  const el = [...sidebar.querySelectorAll(".tree-item")].find((i) => i.dataset.path === path);
  sidebar.querySelectorAll(".tree-item.highlight").forEach((i) => i.classList.remove("highlight"));
  if (el) {
    el.classList.add("highlight");
    el.scrollIntoView({ block: "center" });
    return true;
  }
  return false;
}

export function initTree() {
  const toggle = document.getElementById("files-toggle");
  toggle.addEventListener("click", () => {
    const on = document.body.dataset.files === "on";
    document.body.dataset.files = on ? "off" : "on";
    toggle.classList.toggle("active", !on);
    if (!on) refreshTree();
    window.dispatchEvent(new Event("resize"));
  });
  // Re-root whenever the active anchor changes. Rebuild only while the sidebar
  // is open; otherwise drop the cache so the next open rebuilds fresh.
  onAnchorChange((anchor) => {
    if (document.body.dataset.files === "on") {
      setTreeRoot(anchor?.path ?? null);
    } else {
      rootPath = null;
      rootEl.textContent = "";
    }
  });
}
