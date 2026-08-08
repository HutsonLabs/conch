// Titlebar controls: the workspace path dropdown (the anchor switcher —
// anchors.js renders the chips into #path-menu, we own opening/closing it),
// the git branch selector, and the Claude notification bell.
//
// The path label prefers the active anchor's path; outside any anchor it falls
// back to the shell's cwd polled from the Rust backend (session_info), same as
// the old status readout.
import { invoke, listen } from "./tauri.js";
import { activePath, activeConn, connKey, connLabel, onAnchorChange, setActiveAnchor, refreshActiveGit } from "./anchors.js";
import { div, mkBtn, timeAgo, tildify } from "./dom.js";
import { openQuickOpen } from "./quickopen.js";
import { activeTermId, activeOsc7 } from "./terminals.js";
import { asButton } from "./a11y.js";

const pathBtn = () => document.getElementById("status-path");
const pathText = () => document.getElementById("status-path-text");
const connChip = () => document.getElementById("status-conn");
const gitBtn = () => document.getElementById("status-git");
const branchEl = () => document.getElementById("status-branch");
const diffEl = () => document.getElementById("status-diff");
const paletteBtn = () => document.getElementById("palette-btn");
const bellBtn = () => document.getElementById("bell-btn");
const pathMenu = () => document.getElementById("path-menu");
const branchMenu = () => document.getElementById("branch-menu");
const bellMenu = () => document.getElementById("bell-menu");

// Last readout, so the branch selector knows what repo/branch it's acting on.
let lastCwd = null;
let lastBranch = null;

// Bell notifications: newest first, capped. {anchorId, title, body, time}
let notifs = [];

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

/// Mark the path button when the active workspace is remote: an `ssh` chip
/// ahead of the path, with the destination in the button's tooltip. Painted
/// straight from the anchor (no backend round-trip), so it's right even while
/// the git/cwd readout below is still resolving.
// Pool keys the backend has told us are down (`ssh://state`). A dead SSH
// connection used to be invisible: the terminal stopped echoing, the chat
// stopped streaming and the tree stopped listing, all with nothing on screen
// to connect the three — which is what made "reload the app" look like the
// diagnosis. Now the chip says it, and the workspace menu offers the redial.
const downConns = new Set();

function paintConn() {
  const c = activeConn();
  const chip = connChip();
  chip.hidden = !c;
  const down = !!c && downConns.has(connKey(c));
  chip.classList.toggle("lost", down);
  chip.textContent = down ? "offline" : "ssh";
  pathBtn().title = c
    ? down
      ? `Disconnected from ${connLabel(c)} — reconnect from this menu`
      : `Workspace folder — ssh ${connLabel(c)}`
    : "Workspace folder";
}

/// Working-tree line churn beside the branch. A clean tree draws nothing —
/// "+0 −0" would be permanent noise on the readout people glance at most.
function paintDiff(stat) {
  const el = diffEl();
  const n = stat?.files_changed ?? 0;
  const added = stat?.added ?? 0;
  const deleted = stat?.deleted ?? 0;
  el.textContent = "";
  el.hidden = !n;
  gitBtn().title = n
    ? `${n} file${n === 1 ? "" : "s"} changed, +${added} −${deleted} — click to switch branch`
    : "Switch branch";
  if (!n) return;
  if (added) el.appendChild(div("dadd", `+${added}`));
  if (deleted) el.appendChild(div("ddel", `−${deleted}`));
}

// git_status.op → the readout suffix ("main · rebasing"). An op value this
// map doesn't know degrades to no suffix rather than nonsense.
const GIT_OP_LABEL = { merge: "merging", rebase: "rebasing", "cherry-pick": "cherry-picking" };

/// Repaint the path + branch readout. Active anchor first, shell cwd fallback.
async function refresh() {
  let cwd = activePath();
  let branch = null;
  let op = null;
  let stat = null;
  paintConn();
  try {
    if (cwd) {
      // Remote anchors run git over ssh (conn set); local anchors pass null.
      // The two probes are independent, so they share one tick rather than
      // making the 3s poll twice as long. Stats are optional: a failure there
      // must not cost us the branch readout.
      const conn = activeConn();
      const [g, s] = await Promise.all([
        invoke("git_status", { path: cwd, conn }),
        invoke("git_diff_stat", { path: cwd, conn }).catch(() => null),
      ]);
      branch = g?.branch ?? null;
      op = g?.op ?? null;
      stat = s;
    } else {
      // No anchor: read the cwd off the shell in the front terminal tab. The
      // shell's own OSC 7 report wins when it has arrived — it follows every
      // cd instantly and it works for remote shells, where lsof on a local
      // pid can see nothing. The lsof poll (session_info) stays as the
      // fallback for shells without integration.
      const o7 = activeOsc7();
      if (o7) {
        cwd = o7.path;
        // Local paths still get a branch; a remote path just fails the probe.
        const g7 = await invoke("git_status", { path: cwd, conn: null }).catch(() => null);
        branch = g7?.branch ?? null;
        op = g7?.op ?? null;
      } else {
        [cwd, branch] = await invoke("session_info", { termId: activeTermId() });
      }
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
    b.textContent = tildify(cwd);
    t.appendChild(b);
  } else {
    t.textContent = "choose folder";
  }
  // Mid-rebase the head is often detached (branch null) while op is set, so
  // the op alone still earns the readout: "rebasing" beats a blank chip.
  const opLabel = GIT_OP_LABEL[op] ?? null;
  branchEl().textContent = branch
    ? opLabel
      ? `${branch} · ${opLabel}`
      : branch
    : opLabel ?? "";
  paintDiff(stat);
  gitBtn().style.display = branch || opLabel ? "flex" : "none";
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
    branches = await invoke("git_branches", { path, conn: activeConn() });
  } catch {
    // not a repo / git unavailable — show the empty state below
  }
  menu.textContent = "";
  if (!branches.length) menu.appendChild(div("title-menu-empty", "no local branches"));
  for (const b of branches) {
    const btn = mkBtn(b, b === lastBranch ? "current" : "", async () => {
      closeMenus();
      if (b === lastBranch) return;
      try {
        await invoke("git_checkout", { path, branch: b, conn: activeConn() });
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
/// A notice that isn't about a conversation (anchorId null — the missing-font
/// nudge) passes an onClick instead, since jumping to the chat panel would make
/// no sense for it.
export function notifyBell(anchorId, title, body, onClick) {
  notifs.unshift({ anchorId, title, body, onClick, time: Date.now() });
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
  menu.appendChild(mkBtn("clear all", "bell-clear", (e) => {
    e.stopPropagation();
    notifs = [];
    paintBell();
    renderBellMenu();
  }));
  for (const n of notifs) {
    const item = div("bell-item");
    const text = div("btext");
    text.appendChild(div("btitle", n.title));
    text.appendChild(div("bmeta", `${n.body ?? ""} · ${timeAgo((Date.now() - n.time) / 1000)}`));
    item.appendChild(text);
    const x = mkBtn("×", "bell-dismiss", (e) => {
      e.stopPropagation();
      notifs = notifs.filter((v) => v !== n);
      paintBell();
      renderBellMenu();
    });
    x.title = "Dismiss";
    x.setAttribute("aria-label", "Dismiss notification");
    item.appendChild(x);
    item.addEventListener("click", () => {
      closeMenus();
      notifs = notifs.filter((v) => v !== n);
      paintBell();
      if (n.onClick) return n.onClick();
      if (n.anchorId) setActiveAnchor(n.anchorId);
      window.dispatchEvent(new CustomEvent("show-panel", { detail: "claude" }));
    });
    asButton(item, { label: `${n.title} — go to this conversation` });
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
  // Same entry point ⌘P uses (main.js hands initKeys this very function), so
  // the button and the shortcut can't drift apart.
  paletteBtn().addEventListener("click", (e) => {
    e.stopPropagation();
    openQuickOpen();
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
  // Connection liveness from the ssh manager: emitted when a connection is
  // established, when a pooled one is found dead, and when one is dropped for
  // a reconnect. Only repaint for the workspace on screen — a background
  // host's state is not this readout's business.
  listen("ssh://state", (e) => {
    const { key, up } = e.payload ?? {};
    if (!key) return;
    if (up) downConns.delete(key);
    else downConns.add(key);
    const c = activeConn();
    if (c && connKey(c) === key) paintConn();
  });
  paintBell();
  refresh();
  // Each tick is two backend calls, and on a remote anchor both cross the SSH
  // link — 1,200 round-trips an hour into a window that may have been minimized
  // behind a day's other work. An occluded or minimized WKWebView reports
  // hidden, so skip those ticks and catch up the moment the window is looked at
  // again: the readout is never stale when anyone can see it. Notifications are
  // unaffected — the bell and the dock badge are event-driven, not polled.
  setInterval(() => {
    if (!document.hidden) refresh();
  }, 3000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
  });
}
