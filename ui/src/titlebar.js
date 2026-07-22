// Titlebar controls: the workspace path dropdown (the anchor switcher —
// anchors.js renders the chips into #path-menu, we own opening/closing it),
// the git branch selector, and the Claude notification bell.
//
// The path label prefers the active anchor's path; outside any anchor it falls
// back to the shell's cwd polled from the Rust backend (session_info), same as
// the old status readout.
import { invoke } from "./tauri.js";
import { activePath, onAnchorChange, setActiveAnchor, refreshActiveGit } from "./anchors.js";

const pathBtn = () => document.getElementById("status-path");
const pathText = () => document.getElementById("status-path-text");
const gitBtn = () => document.getElementById("status-git");
const branchEl = () => document.getElementById("status-branch");
const bellBtn = () => document.getElementById("bell-btn");
const pathMenu = () => document.getElementById("path-menu");
const branchMenu = () => document.getElementById("branch-menu");
const bellMenu = () => document.getElementById("bell-menu");

// Last readout, so the branch selector knows what repo/branch it's acting on.
let lastCwd = null;
let lastBranch = null;

// Bell notifications: newest first, capped. {anchorId, title, body, time}
let notifs = [];

function div(cls, text) {
  const d = document.createElement("div");
  d.className = cls;
  if (text != null) d.textContent = text;
  return d;
}

function closeMenus() {
  for (const m of [pathMenu(), branchMenu(), bellMenu()]) m?.classList.remove("open");
}

/// Toggle a titlebar dropdown under its button (right-aligned for the bell).
/// Returns true when the menu ended up open.
function toggleMenu(btn, menu, align = "left") {
  const wasOpen = menu.classList.contains("open");
  closeMenus();
  if (wasOpen) return false;
  menu.classList.add("open");
  const r = btn.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  const left = align === "right" ? r.right - mr.width : r.left;
  menu.style.left = Math.max(6, Math.min(left, window.innerWidth - mr.width - 6)) + "px";
  menu.style.top = r.bottom + 6 + "px";
  return true;
}

/// Repaint the path + branch readout. Active anchor first, shell cwd fallback.
async function refresh() {
  let cwd = activePath();
  let branch = null;
  try {
    if (cwd) {
      const g = await invoke("git_status", { path: cwd });
      branch = g?.branch ?? null;
    } else {
      [cwd, branch] = await invoke("session_info");
    }
  } catch {
    return; // backend not ready yet; try again next tick
  }
  lastCwd = cwd ?? null;
  lastBranch = branch ?? null;
  const t = pathText();
  t.textContent = "";
  if (cwd) {
    const b = document.createElement("bdi");
    b.textContent = cwd.replace(/^\/Users\/[^/]+/, "~");
    t.appendChild(b);
  } else {
    t.textContent = "choose folder";
  }
  branchEl().textContent = branch ?? "";
  gitBtn().style.display = branch ? "flex" : "none";
}

/// Branch selector: list local branches for the current repo; clicking one
/// checks it out and refreshes the readouts.
async function openBranchMenu() {
  const menu = branchMenu();
  if (menu.classList.contains("open")) {
    closeMenus();
    return;
  }
  const path = activePath() ?? lastCwd;
  if (!path) return;
  let branches = [];
  try {
    branches = await invoke("git_branches", { path });
  } catch {
    // not a repo / git unavailable — show the empty state below
  }
  menu.textContent = "";
  if (!branches.length) menu.appendChild(div("title-menu-empty", "no local branches"));
  for (const b of branches) {
    const btn = document.createElement("button");
    btn.textContent = b;
    if (b === lastBranch) btn.classList.add("current");
    btn.addEventListener("click", async () => {
      closeMenus();
      if (b === lastBranch) return;
      try {
        await invoke("git_checkout", { path, branch: b });
        refreshActiveGit(); // keep the anchor chips' branch labels in step
        refresh();
      } catch (err) {
        menu.textContent = "";
        menu.appendChild(div("title-menu-error", String(err)));
        toggleMenu(gitBtn(), menu);
      }
    });
    menu.appendChild(btn);
  }
  toggleMenu(gitBtn(), menu);
}

// Tabler bell (quiet) / bell-ringing (notifications pending), sized via CSS.
const BELL_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon icon-tabler icons-tabler-outline icon-tabler-bell">' +
  '<path stroke="none" d="M0 0h24v24H0z" fill="none" />' +
  '<path d="M10 5a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3a4 4 0 0 0 2 3h-16a4 4 0 0 0 2 -3v-3a7 7 0 0 1 4 -6" />' +
  '<path d="M9 17v1a3 3 0 0 0 6 0v-1" />' +
  "</svg>";
const BELL_RINGING_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon icon-tabler icons-tabler-outline icon-tabler-bell-ringing">' +
  '<path stroke="none" d="M0 0h24v24H0z" fill="none" />' +
  '<path d="M10 5a2 2 0 0 1 4 0a7 7 0 0 1 4 6v3a4 4 0 0 0 2 3h-16a4 4 0 0 0 2 -3v-3a7 7 0 0 1 4 -6" />' +
  '<path d="M9 17v1a3 3 0 0 0 6 0v-1" />' +
  '<path d="M21 6.727a11.05 11.05 0 0 0 -2.794 -3.727" />' +
  '<path d="M3 6.727a11.05 11.05 0 0 1 2.792 -3.727" />' +
  "</svg>";

/// Record a Claude notification on the bell. Called by claude.js alongside its
/// OS notifications (turn finished / errored / needs input while unwatched).
export function notifyBell(anchorId, title, body) {
  notifs.unshift({ anchorId, title, body, time: Date.now() });
  if (notifs.length > 50) notifs.length = 50;
  paintBell();
}

// Sessions currently blocked on user input (from the agent strip's broadcast).
// This — not the raw notification count — is what earns a visible number: it's
// the "you need to act" signal. Mirrored onto the dock badge.
let blockedCount = 0;

function paintBell() {
  const btn = bellBtn();
  if (!btn) return;
  const loud = notifs.length > 0 || blockedCount > 0;
  btn.classList.toggle("ringing", loud);
  btn.innerHTML = loud ? BELL_RINGING_SVG : BELL_SVG;
  if (blockedCount > 0) btn.appendChild(div("bell-count", String(blockedCount)));
  btn.title = blockedCount
    ? `${blockedCount} session${blockedCount === 1 ? "" : "s"} need${blockedCount === 1 ? "s" : ""} your input`
    : notifs.length
      ? `${notifs.length} notification${notifs.length === 1 ? "" : "s"}`
      : "No notifications";
}

function ago(time) {
  const s = (Date.now() - time) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/// Bell menu: pending Claude notifications. Clicking one jumps to that chat
/// session (activates the anchor + brings the Claude panel forward) and marks
/// it read. Each row has a dismiss ×, and a "clear all" sits above the list;
/// both repaint the open menu in place.
function renderBellMenu() {
  const menu = bellMenu();
  menu.textContent = "";
  if (!notifs.length) {
    menu.appendChild(div("title-menu-empty", "no notifications"));
    return;
  }
  const clear = document.createElement("button");
  clear.className = "bell-clear";
  clear.textContent = "clear all";
  clear.addEventListener("click", (e) => {
    e.stopPropagation();
    notifs = [];
    paintBell();
    renderBellMenu();
  });
  menu.appendChild(clear);
  for (const n of notifs) {
    const item = div("bell-item");
    const text = div("btext");
    text.appendChild(div("btitle", n.title));
    text.appendChild(div("bmeta", `${n.body ?? ""} · ${ago(n.time)}`));
    item.appendChild(text);
    const x = document.createElement("button");
    x.className = "bell-dismiss";
    x.title = "Dismiss";
    x.setAttribute("aria-label", "Dismiss notification");
    x.textContent = "×";
    x.addEventListener("click", (e) => {
      e.stopPropagation();
      notifs = notifs.filter((v) => v !== n);
      paintBell();
      renderBellMenu();
    });
    item.appendChild(x);
    item.addEventListener("click", () => {
      closeMenus();
      notifs = notifs.filter((v) => v !== n);
      paintBell();
      if (n.anchorId) setActiveAnchor(n.anchorId);
      window.dispatchEvent(new CustomEvent("show-panel", { detail: "claude" }));
    });
    menu.appendChild(item);
  }
}

function openBellMenu() {
  const menu = bellMenu();
  if (menu.classList.contains("open")) {
    closeMenus();
    return;
  }
  renderBellMenu();
  toggleMenu(bellBtn(), menu, "right");
}

export function initTitlebar() {
  pathBtn().addEventListener("click", (e) => {
    e.stopPropagation();
    toggleMenu(pathBtn(), pathMenu());
  });
  gitBtn().addEventListener("click", (e) => {
    e.stopPropagation();
    openBranchMenu();
  });
  bellBtn().addEventListener("click", (e) => {
    e.stopPropagation();
    openBellMenu();
  });
  // "+ Add folder" opens the OS picker; get the menu out of its way. Chip
  // clicks close via the anchor-change listener below (delete buttons
  // stopPropagation, so pruning several anchors keeps the menu open).
  pathMenu().addEventListener("click", (e) => {
    if (e.target.closest(".anchor-add")) closeMenus();
  });
  window.addEventListener("click", (e) => {
    if (!e.target.closest(".title-menu")) closeMenus();
  });
  // Follow the active anchor: viewing a workspace reads its bell entries, and
  // a switch re-points the path/branch readout immediately.
  onAnchorChange((a) => {
    closeMenus();
    if (a) {
      notifs = notifs.filter((n) => n.anchorId !== a.id);
      paintBell();
    }
    refresh();
  });
  // Blocked-session count from anchors.js: number the bell and the dock icon.
  window.addEventListener("agents-blocked", (e) => {
    const n = Number(e.detail) || 0;
    if (n === blockedCount) return;
    blockedCount = n;
    paintBell();
    invoke("set_dock_badge", { count: n }).catch(() => {});
  });
  paintBell();
  refresh();
  setInterval(refresh, 3000);
}
