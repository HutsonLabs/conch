// File tree sidebar. Lazy-loads directories via the Rust fs_list command.
// Clicking a file inserts an @-mention into the chat input; the IDE server
// can also ask us to reveal a file (openFile tool).
import { invoke } from "@tauri-apps/api/core";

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
        if (!open && !children.childElementCount) {
          await renderDir(children, item.dataset.path);
        }
      });
    } else {
      item.addEventListener("click", () => {
        const input = document.getElementById("chat-input");
        const rel = rootPath && item.dataset.path.startsWith(rootPath + "/")
          ? item.dataset.path.slice(rootPath.length + 1)
          : item.dataset.path;
        input.value = (input.value ? input.value + " " : "") + "@" + rel + " ";
        input.focus();
      });
    }
  }
}

export async function refreshTree() {
  try {
    const [cwd] = await invoke("session_info");
    if (!cwd || cwd === rootPath) return;
    rootPath = cwd;
    rootEl.textContent = "";
    const header = document.createElement("div");
    header.className = "tree-item dir";
    header.textContent = shortName(cwd);
    header.style.fontWeight = "600";
    rootEl.appendChild(header);
    await renderDir(rootEl, cwd);
  } catch {
    // backend not ready
  }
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
  // Follow the shell as it changes directories while the sidebar is open.
  setInterval(() => {
    if (document.body.dataset.files === "on") refreshTree();
  }, 5000);
}
