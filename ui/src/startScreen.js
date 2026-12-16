// The start screen: what the pane area shows once every panel is closed.
//
// Closing the last panel used to be refused, which read as a broken button.
// Now it is allowed, and the space it leaves says where to go next — the
// terminal (with how many shells are still running in it: closing the panel
// only hides them), a file, another project — with the keys that do the same
// thing, so the screen teaches itself away. The decisions are in
// startScreenModel.js; this is the DOM and the IO.
//
// With no project anywhere it is the welcome instead (main.js shows it at a
// new install's launch): two lines on what a project is, the ways to one,
// and the notch's switch — a start screen, not a tour (hints.js's policy).
import { div, el } from "./dom.js";
import {
  activeAnchor,
  addFolder,
  allAnchors,
  connKey,
  connectServer,
  onAnchorChange,
  setActiveAnchor,
} from "./anchors.js";
import { projectFor, shellCounts, shellsReady } from "./shellPersist.js";
import { workspaceShellCount } from "./terminals.js";
import { openInEditor } from "./editor.js";
import { getUiState } from "./uistate.js";
import { getSetting, setSettings } from "./settings.js";
import { hasDesktopShell } from "./platform.js";
import { recentFiles, startModel } from "./startScreenModel.js";

let root = null;
let api = null;
let renderSeq = 0;

const panes = () => document.getElementById("panes");
const showing = () => panes()?.dataset.count === "0";

/// Put the caret on the screen's first row, so ⏎ opens the terminal and the
/// arrows walk the rest. Only while it is on screen.
export function focusStartScreen() {
  if (!root || !showing()) return;
  (root.querySelector(".ss-row") ?? root).focus({ preventScroll: true });
}

function row({ label, meta = "", keys = "", tag = "", onClick = null }) {
  const r = el(onClick ? "button" : "div", "ss-row" + (onClick ? "" : " ss-static"));
  if (onClick) {
    r.type = "button";
    r.addEventListener("click", onClick);
  }
  r.appendChild(el("span", "ss-label", label));
  if (tag) r.appendChild(el("span", "ss-tag", tag));
  r.appendChild(el("span", "ss-meta", meta));
  if (keys) r.appendChild(el("kbd", "ss-keys", keys));
  return r;
}

function section(title, rows) {
  const s = div("ss-section");
  s.appendChild(el("h2", "ss-heading", title));
  for (const r of rows) s.appendChild(r);
  return s;
}

const ACTIONS = {
  terminal: () => api.showPanel("terminal"),
  editor: () => api.showPanel("editor"),
  "quick-open": () => api.quickOpen(),
  "add-project": () => addFolder(),
  connect: () => connectServer(),
  // ⌥⌘T's own path (agentTab.js): the agent's TUI in a new terminal tab.
  agent: () => import("./agentTab.js").then((m) => m.newAgentTab()),
  sessions: () => openSessions(),
};

/// The notch's switch, where there is a notch to switch (the desktop app).
const notchState = () => (hasDesktopShell && window.__TAURI__ ? { on: !!getSetting("notch") } : null);

const openSessions = () => window.dispatchEvent(new CustomEvent("sessions-open"));

/// Shell counts for every host an anchor lives on: the local server, plus
/// each SSH host already probed (shellCounts never probes, so a sleeping
/// host costs nothing here).
async function gatherCounts(anchors) {
  await shellsReady();
  const local = await shellCounts(null);
  const remote = new Map();
  const conns = new Map();
  for (const a of anchors) if (a.connection) conns.set(connKey(a.connection), a.connection);
  await Promise.all(
    [...conns].map(async ([key, conn]) => remote.set(key, await shellCounts(conn))),
  );
  const shellsOf = (a) => {
    const counts = a.connection ? remote.get(connKey(a.connection)) : local;
    const p = projectFor(a);
    return counts && p ? (counts.get(p) ?? 0) : null;
  };
  return { local, shellsOf };
}

async function render() {
  if (!root || !showing()) return;
  const seq = ++renderSeq;
  const anchor = activeAnchor();
  const anchors = allAnchors();
  const key = anchor?.path ?? "";
  const ui = getUiState();
  const base = {
    anchor,
    anchors,
    appShells: workspaceShellCount(),
    projectOf: projectFor,
    recent: recentFiles(ui, key),
    editorHasFile: !!ui.editorFiles?.[key]?.file,
    notch: notchState(),
  };
  // Paint at once with what is known locally, then again with the counts:
  // the screen must never wait on a pane listing (or a remote host) to appear.
  paint(startModel(base));
  const { local, shellsOf } = await gatherCounts(anchors).catch(() => ({ local: null, shellsOf: () => null }));
  if (seq !== renderSeq || !showing()) return;
  paint(startModel({ ...base, localCounts: local, shellsOf }));
}

function paint(model) {
  const hadFocus = root.contains(document.activeElement);
  const focusIdx = hadFocus ? [...root.querySelectorAll(".ss-row")].indexOf(document.activeElement) : -1;
  root.textContent = "";
  const card = div("ss-card");
  card.appendChild(el("h1", "ss-title", model.title));
  if (model.intro.length) {
    for (const line of model.intro) card.appendChild(el("p", "ss-intro", line));
  } else {
    card.appendChild(el("p", "ss-sub", "Nothing open here"));
  }
  card.appendChild(
    section(
      "Start",
      model.actions.map((a) => row({ ...a, onClick: ACTIONS[a.id] })),
    ),
  );
  if (model.recent.length) {
    card.appendChild(
      section(
        "Recent files",
        model.recent.map((f) =>
          row({
            label: f.label,
            onClick: () => {
              openInEditor(f.path);
              api.showPanel("editor");
            },
          }),
        ),
      ),
    );
  }
  if (model.projects.length) {
    card.appendChild(
      section(
        "Projects",
        model.projects.map((p) =>
          row({ label: p.label, meta: p.meta, tag: p.remote ? "ssh" : "", onClick: () => setActiveAnchor(p.id) }),
        ),
      ),
    );
  }
  if (model.strays.length) {
    card.appendChild(section(
      "Other projects' shells",
      // No workspace to switch to; the Shell sessions panel shows them
      // shell by shell, with a Stop.
      model.strays.map((p) => row({ label: p.label, meta: p.meta, onClick: openSessions })),
    ));
  }
  if (model.notch) card.appendChild(notchRow(model.notch.on));
  root.appendChild(card);
  if (hadFocus) {
    const rows = root.querySelectorAll(".ss-row");
    (rows[Math.max(0, Math.min(focusIdx, rows.length - 1))] ?? root).focus({ preventScroll: true });
  }
}

/// The notch, said once where a newcomer reads: what it is, and its switch
/// (Settings, under Notch, holds the same one). Nothing reaches outside
/// the window but it — no OS notifications (noFleetNotify.test.js).
function notchRow(on) {
  const s = div("ss-section");
  s.appendChild(el("h2", "ss-heading", "Out of the window"));
  const r = row({
    label: "Agents in the notch",
    meta: "what they're doing, from any app",
    onClick: () => {
      setSettings({ notch: !getSetting("notch") });
      render();
    },
  });
  r.classList.add("ss-switch-row");
  r.setAttribute("role", "switch");
  r.setAttribute("aria-checked", String(on));
  r.appendChild(el("span", "ss-switch" + (on ? " on" : ""), on ? "On" : "Off"));
  s.appendChild(r);
  return s;
}

/// ↑/↓ walk the rows (buttons only — the informational ones are skipped),
/// Home/End jump to the ends. Tab works too; this is the quicker path.
function onKey(e) {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const rows = [...root.querySelectorAll("button.ss-row")];
  if (!rows.length) return;
  const at = rows.indexOf(document.activeElement);
  let next = null;
  if (e.key === "ArrowDown") next = rows[(at + 1) % rows.length];
  else if (e.key === "ArrowUp") next = rows[(at - 1 + rows.length) % rows.length];
  else if (e.key === "Home") next = rows[0];
  else if (e.key === "End") next = rows[rows.length - 1];
  if (!next) return;
  e.preventDefault();
  next.focus();
}

/// `showPanel(name)` and `quickOpen()` come from main.js, which owns both.
export function initStartScreen(actions) {
  api = actions;
  root = div("");
  root.id = "start-screen";
  root.tabIndex = -1;
  root.setAttribute("role", "region");
  root.setAttribute("aria-label", "Start");
  root.addEventListener("keydown", onKey);
  panes().appendChild(root);
  window.addEventListener("panes-empty", (e) => {
    if (e.detail) render();
  });
  onAnchorChange(() => render());
  // Shells come and go while the screen sits there (one exits, another
  // client opens one); coming back to the window is when that is read again.
  window.addEventListener("focus", () => render());
  render();
}
