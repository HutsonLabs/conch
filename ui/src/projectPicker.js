// ⌘P project picker: every project on every location in one list, most
// recently used first — type a few letters of its name, host or path, ⏎
// switches to it (owner request 2026-09-29: "command p should open a project
// selector. command o should open a file."). Opens on the previous project,
// so ⌘P ⏎ flips between the last two. The list's last rows are the project
// menu's own "+ Open folder…" and "No project" — on the iPad and phone, which
// have no "this machine", server projects only, then "Add a project on <server>…"
// and "Add a server…" (locations.js projectPickerModel remoteOnly).
//
// The rows are locations.js projectPickerModel (pure, unit-tested); this is
// quickopen.js's overlay around them (same .modal-overlay class, so keys.js
// stands down while it's up; input + list; ↑↓ ⏎ ⎋).
import { el } from "./dom.js";
import { projectPickerRows, setActiveAnchor, addFolder, openFolderOnServer, connLabel } from "./anchors.js";

let overlay = null; // non-null exactly while the picker is up
let listEl, inputEl, emptyEl;
let rows = [];
let sel = 0;

export function closeProjectPicker() {
  if (!overlay) return;
  overlay.remove();
  overlay = null;
  rows = [];
}

function detail(r) {
  if (r.kind !== "project") return "";
  const a = r.anchor;
  return a.connection ? `${connLabel(a.connection)}:${a.path}` : a.path;
}

function rowFor(r, i) {
  const row = document.createElement("div");
  row.className = "qopen-item" + (i === sel ? " sel" : "") + (r.active ? " current" : "");
  row.appendChild(el("span", "qopen-name", r.title));
  const d = detail(r);
  if (d) row.appendChild(el("span", "qopen-dir", d));
  if (r.active) row.appendChild(el("span", "qopen-tag", "current"));
  // mousedown, not click: the input's blur would otherwise close the picker
  // before the click landed.
  row.addEventListener("mousedown", (e) => {
    e.preventDefault();
    choose(i);
  });
  return row;
}

function render() {
  listEl.replaceChildren(...rows.map(rowFor));
  emptyEl.hidden = rows.length > 0;
  listEl.children[sel]?.scrollIntoView({ block: "nearest" });
}

function refilter() {
  ({ rows, sel } = projectPickerRows(inputEl.value));
  render();
}

function move(delta) {
  if (!rows.length) return;
  sel = (sel + delta + rows.length) % rows.length;
  render();
}

function choose(i) {
  const r = rows[i];
  if (!r) return;
  closeProjectPicker();
  if (r.kind === "project") setActiveAnchor(r.anchor.id);
  else if (r.kind === "none") setActiveAnchor(null);
  else if (r.kind === "server") import("./mobileServerSheet.js").then((m) => m.openServerSheet());
  else if (r.conn) openFolderOnServer(r.conn);
  else addFolder();
}

function onKey(e) {
  // The picker owns the keyboard while it's up.
  e.stopPropagation();
  if (e.key === "Escape" || (e.key === "p" && e.metaKey && !e.shiftKey)) {
    e.preventDefault();
    closeProjectPicker();
  } else if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) {
    e.preventDefault();
    move(1);
  } else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) {
    e.preventDefault();
    move(-1);
  } else if (e.key === "Enter") {
    e.preventDefault();
    choose(sel);
  }
}

/// Open the picker (or, if it's already up, just re-focus it).
export function openProjectPicker() {
  if (overlay) return inputEl.focus();
  overlay = document.createElement("div");
  overlay.className = "modal-overlay qopen-overlay";
  const panel = document.createElement("div");
  panel.className = "qopen";
  inputEl = document.createElement("input");
  inputEl.className = "qopen-input";
  inputEl.type = "text";
  inputEl.spellcheck = false;
  inputEl.autocapitalize = "off";
  inputEl.placeholder = "Switch project…";
  inputEl.setAttribute("aria-label", "Switch project");
  listEl = document.createElement("div");
  listEl.className = "qopen-list";
  emptyEl = document.createElement("div");
  emptyEl.className = "qopen-empty";
  emptyEl.textContent = "no matching projects";
  panel.append(inputEl, listEl, emptyEl);
  overlay.appendChild(panel);

  inputEl.addEventListener("input", refilter);
  inputEl.addEventListener("keydown", onKey);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closeProjectPicker();
  });

  document.body.appendChild(overlay);
  refilter();
  inputEl.focus();
}
