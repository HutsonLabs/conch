// File tree sidebar. Lazy-loads directories via the Rust fs_list command.
// Clicking a file inserts an @-mention into the chat input; the IDE server
// can also ask us to reveal a file (openFile tool).
//
// The root is the active anchor (anchors.js), not the shell's cwd — the tree
// follows explicit anchor selection, never `cd`.
//
// Entries can be created, renamed and deleted in place: the toolbar creates at
// the root, right-click acts on one entry. Names are typed into an inline row
// rather than a modal, and deletes go to the Trash (see fs_trash) so a misclick
// is recoverable.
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

// Directory path -> the element its entries are rendered into. Lets a single
// directory be reloaded after a change without rebuilding the whole tree (and
// losing every expanded folder).
const dirContainers = new Map();
// Directory path -> a function that expands it (and resolves once its children
// are listed). Lets a create-inside-a-collapsed-folder reuse the same lazy-load
// the click handler uses, instead of racing a second listing against it.
const dirOpeners = new Map();

// --- Git status ----------------------------------------------------------
// Repo-relative path -> status letter (M/A/D/R/U), plus every directory that
// contains a change. Feeds the tree's diff indicators and the git view; kept
// fresh by a modest poll while the sidebar is open (see initTree). Untracked
// directories arrive from porcelain with a trailing slash.

const gitRootEl = document.getElementById("git-root");
let gitFiles = new Map();
let gitDirs = new Set();
let gitFingerprint = ""; // skip DOM work when status output is unchanged

async function refreshGitStatus() {
  if (!rootPath) {
    gitFiles = new Map();
    gitDirs = new Set();
    gitFingerprint = "";
    gitRootEl.textContent = "";
    return;
  }
  let entries = [];
  try {
    entries = await invoke("git_changed_files", { path: rootPath });
  } catch {
    // Not a git repo — leave both views unmarked.
  }
  const fp = JSON.stringify(entries);
  if (fp === gitFingerprint) return;
  gitFingerprint = fp;
  gitFiles = new Map(entries.map((e) => [e.path, e.status]));
  gitDirs = new Set();
  for (const rel of gitFiles.keys()) {
    if (rel.endsWith("/")) gitDirs.add(rel.slice(0, -1));
    let i = rel.lastIndexOf("/", rel.length - 2);
    while (i > 0) {
      gitDirs.add(rel.slice(0, i));
      i = rel.lastIndexOf("/", i - 1);
    }
  }
  for (const item of rootEl.querySelectorAll(".tree-item")) decorateItem(item);
  if (sidebar.dataset.view === "git") renderGitView();
}

/// Add (or clear) the git indicator on one tree row: a status letter on
/// files, a subtle dot on directories that contain a change.
function decorateItem(item) {
  const path = item.dataset.path;
  if (!path || !rootPath || !path.startsWith(rootPath + "/")) return;
  const rel = path.slice(rootPath.length + 1);
  item.querySelector(".gstat, .gdot")?.remove();
  if (item.classList.contains("dir")) {
    if (gitDirs.has(rel) || gitFiles.has(rel + "/")) {
      item.appendChild(Object.assign(document.createElement("span"), { className: "gdot" }));
    }
  } else {
    const st = gitFiles.get(rel);
    if (st) {
      const b = document.createElement("span");
      b.className = "gstat " + st.toLowerCase();
      b.textContent = st;
      item.appendChild(b);
    }
  }
}

/// Flat changed-files list, swapped in for the tree (#git-root vs #tree-root
/// via the sidebar's data-view). Clicking a row opens the file in the editor;
/// deleted entries have nothing to open and render struck through.
function renderGitView() {
  gitRootEl.textContent = "";
  if (!rootPath) return;
  if (gitFiles.size === 0) {
    gitRootEl.appendChild(Object.assign(document.createElement("div"), {
      className: "git-empty", textContent: "no changes",
    }));
    return;
  }
  for (const [rel, status] of [...gitFiles].sort((a, b) => a[0].localeCompare(b[0]))) {
    const isDir = rel.endsWith("/");
    const name = isDir ? rel.slice(0, -1) : rel;
    const item = document.createElement("div");
    item.className = "tree-item" + (status === "D" ? " gdel" : "");
    item.dataset.path = `${rootPath}/${name}`;
    item.title = name;
    item.appendChild(iconSpan(isDir ? folderIcon(baseOf(name), false) : fileIcon(baseOf(name))));
    item.appendChild(document.createTextNode(name));
    const b = document.createElement("span");
    b.className = "gstat " + status.toLowerCase();
    b.textContent = status;
    item.appendChild(b);
    if (!isDir && status !== "D") {
      item.addEventListener("click", () => {
        openInEditor(item.dataset.path);
        window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
      });
    }
    gitRootEl.appendChild(item);
  }
}

const parentOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
const baseOf = (p) => p.slice(p.lastIndexOf("/") + 1);

function shortName(p) {
  return p.replace(/^\/Users\/[^/]+/, "~");
}

// --- Inline name entry ---------------------------------------------------
// One row containing an icon and a text field, used for both "new entry" and
// "rename". `commit` receives the typed name and may throw; its message is
// shown under the field and the field stays open so the name can be fixed.

function inlineEdit({ container, before, icon, initial, selectBase, commit, onDone }) {
  const row = document.createElement("div");
  row.className = "tree-item";
  row.appendChild(Object.assign(document.createElement("span"), { className: "twisty" }));
  row.appendChild(iconSpan(icon));
  const field = document.createElement("input");
  field.className = "tree-edit";
  field.value = initial ?? "";
  field.spellcheck = false;
  row.appendChild(field);
  const err = document.createElement("div");
  err.className = "tree-error";
  err.hidden = true;

  container.insertBefore(row, before ?? null);
  container.insertBefore(err, row.nextSibling);
  field.focus();
  if (initial) {
    // Preselect the stem so a rename edits the name, not the extension.
    const dot = selectBase ? initial.lastIndexOf(".") : -1;
    field.setSelectionRange(0, dot > 0 ? dot : initial.length);
  }

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    row.remove();
    err.remove();
    onDone?.();
  };

  const submit = async () => {
    const name = field.value.trim();
    if (!name) return close();
    field.disabled = true;
    try {
      await commit(name);
      close();
    } catch (e) {
      field.disabled = false;
      err.hidden = false;
      err.textContent = String(e);
      field.focus();
      field.select();
    }
  };

  field.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter") { ev.preventDefault(); submit(); }
    else if (ev.key === "Escape") { ev.preventDefault(); close(); }
  });
  // Clicking away cancels — but not while the commit is in flight.
  field.addEventListener("blur", () => { if (!field.disabled) close(); });
}

// --- Mutations -----------------------------------------------------------

/// Re-list one directory in place. Falls back to a full rebuild if we've lost
/// track of its container (e.g. it was never expanded).
async function reloadDir(path) {
  const container = dirContainers.get(path);
  if (!container) return refreshTree();
  // Drop the stale child registrations under this path before re-rendering.
  for (const key of [...dirContainers.keys()]) {
    if (key !== path && key.startsWith(path + "/")) {
      dirContainers.delete(key);
      dirOpeners.delete(key);
    }
  }
  container.textContent = "";
  container.loading = renderDir(container, path);
  await container.loading;
}

/// Make sure a directory's children are visible and listed, so a newly created
/// entry inside a collapsed folder is actually seen.
async function expandDir(path) {
  await dirOpeners.get(path)?.();
}

async function startCreate(dirPath, isDir) {
  await expandDir(dirPath);
  const container = dirContainers.get(dirPath);
  if (!container) return;
  inlineEdit({
    container,
    // Append at the bottom of the target's entries. Inserting at the top would
    // land above the root header (which is `container`'s first child), so the
    // field looked like it belonged to the parent rather than to this folder.
    before: null,
    icon: isDir ? folderIcon("", false) : fileIcon(""),
    commit: async (name) => {
      await invoke("fs_create", { path: `${dirPath}/${name}`, isDir });
      await reloadDir(dirPath);
    },
  });
}

function startRename(item) {
  const path = item.dataset.path;
  const dir = parentOf(path);
  const isDir = item.classList.contains("dir");
  item.hidden = true;
  inlineEdit({
    container: item.parentElement,
    before: item,
    icon: isDir ? folderIcon(baseOf(path), false) : fileIcon(baseOf(path)),
    initial: baseOf(path),
    selectBase: !isDir,
    commit: async (name) => {
      if (name !== baseOf(path)) {
        await invoke("fs_rename", { from: path, to: `${dir}/${name}` });
        await reloadDir(dir);
      }
    },
    onDone: () => { item.hidden = false; },
  });
}

async function deleteEntry(item) {
  const path = item.dataset.path;
  const what = item.classList.contains("dir") ? "folder" : "file";
  if (!window.confirm(`Move ${what} "${baseOf(path)}" to the Trash?`)) return;
  try {
    await invoke("fs_trash", { path });
    await reloadDir(parentOf(path));
  } catch (e) {
    window.alert(`Could not delete: ${e}`);
  }
}

// --- Context menu --------------------------------------------------------

let openMenuEl = null;

function closeMenu() {
  openMenuEl?.remove();
  openMenuEl = null;
}

function showMenu(x, y, entries) {
  closeMenu();
  const menu = document.createElement("div");
  menu.className = "tree-menu";
  for (const entry of entries) {
    if (entry === "-") {
      menu.appendChild(document.createElement("hr"));
      continue;
    }
    const b = document.createElement("button");
    b.textContent = entry.label;
    if (entry.danger) b.className = "danger";
    b.addEventListener("click", () => { closeMenu(); entry.run(); });
    menu.appendChild(b);
  }
  menu.style.visibility = "hidden";
  document.body.appendChild(menu);
  // Keep the menu on screen when opened near the bottom/right edge.
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - r.width - 6)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - r.height - 6)}px`;
  menu.style.visibility = "";
  openMenuEl = menu;
}

function menuForItem(ev, item) {
  ev.preventDefault();
  ev.stopPropagation();
  const isDir = item.classList.contains("dir");
  const dir = isDir ? item.dataset.path : parentOf(item.dataset.path);
  showMenu(ev.clientX, ev.clientY, [
    { label: "New file", run: () => startCreate(dir, false) },
    { label: "New folder", run: () => startCreate(dir, true) },
    "-",
    { label: "Rename…", run: () => startRename(item) },
    { label: "Delete", danger: true, run: () => deleteEntry(item) },
  ]);
}

// --- Rendering -----------------------------------------------------------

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
    item.addEventListener("contextmenu", (ev) => menuForItem(ev, item));
    container.appendChild(item);
    decorateItem(item);

    if (isDir) {
      const children = document.createElement("div");
      children.className = "tree-children";
      children.style.display = "none";
      container.appendChild(children);
      dirContainers.set(item.dataset.path, children);
      // List once, and hand the same promise to every later caller — expanding
      // and creating-inside can both ask for the listing concurrently.
      const load = () => (children.loading ??= renderDir(children, item.dataset.path));
      const setOpen = (open) => {
        children.style.display = open ? "" : "none";
        twisty.textContent = open ? "▾" : "▸";
        icon.innerHTML = folderIcon(name, open);
        return open ? load() : Promise.resolve();
      };
      item.addEventListener("click", () => setOpen(children.style.display === "none"));
      dirOpeners.set(item.dataset.path, () => setOpen(true));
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
  dirContainers.clear();
  dirOpeners.clear();
  gitFingerprint = ""; // force a re-fetch against the (possibly new) root
  if (!rootPath) return refreshGitStatus();
  dirContainers.set(rootPath, rootEl);
  const header = document.createElement("div");
  header.className = "tree-item dir";
  header.style.fontWeight = "600";
  const base = rootPath.split("/").filter(Boolean).pop() || rootPath;
  header.appendChild(iconSpan(folderIcon(base, true)));
  header.appendChild(document.createTextNode(shortName(rootPath)));
  rootEl.appendChild(header);
  await refreshGitStatus();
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

  // Git toggle swaps the sidebar between the file tree and the changed-files
  // view (data-view on #sidebar; CSS shows one root and hides the other).
  const gitToggle = document.getElementById("git-toggle");
  gitToggle.addEventListener("click", () => {
    const on = sidebar.dataset.view === "git";
    sidebar.dataset.view = on ? "files" : "git";
    gitToggle.classList.toggle("active", !on);
    document.getElementById("tree-toolbar-label").textContent = on ? "files" : "changes";
    if (!on) {
      renderGitView(); // show current data now; the refresh repaints if stale
      gitFingerprint = "";
      refreshGitStatus();
    }
  });
  // Modest poll keeps indicators and the git view fresh while the sidebar is
  // open; the fingerprint check makes unchanged polls DOM-free.
  setInterval(() => {
    if (document.body.dataset.files === "on" && rootPath) refreshGitStatus();
  }, 4000);

  // Toolbar creates at the tree root.
  document.getElementById("tree-toolbar")?.addEventListener("click", (ev) => {
    const kind = ev.target.closest("[data-tree-new]")?.dataset.treeNew;
    if (kind && rootPath) startCreate(rootPath, kind === "dir");
  });
  // Right-clicking the blank area below the tree targets the root.
  rootEl.addEventListener("contextmenu", (ev) => {
    if (ev.target !== rootEl || !rootPath) return;
    ev.preventDefault();
    showMenu(ev.clientX, ev.clientY, [
      { label: "New file", run: () => startCreate(rootPath, false) },
      { label: "New folder", run: () => startCreate(rootPath, true) },
    ]);
  });
  window.addEventListener("click", closeMenu);
  window.addEventListener("blur", closeMenu);
  window.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeMenu(); });

  // Re-root whenever the active anchor changes. Rebuild only while the sidebar
  // is open; otherwise drop the cache so the next open rebuilds fresh.
  onAnchorChange((anchor) => {
    if (document.body.dataset.files === "on") {
      setTreeRoot(anchor?.path ?? null);
    } else {
      rootPath = null;
      rootEl.textContent = "";
      dirContainers.clear();
      dirOpeners.clear();
    }
  });
}
