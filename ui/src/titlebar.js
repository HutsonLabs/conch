// Titlebar controls, left to right: the server button (where you are — this
// machine, or a server with its glyph, status badge and host) and its menu of
// every location, the project dropdown (the selected location's projects),
// the git branch selector, and the working tree's stats (ahead/behind and
// line churn; a click opens the git view). anchors.js renders the server and
// project menus (#server-menu, #path-menu); we own opening and closing them,
// and the server menu's keyboard.
//
// The path label prefers the active anchor's path; outside any anchor it falls
// back to the shell's cwd polled from the Rust backend (session_info), same as
// the old status readout.
import { invoke, listen } from "./tauri.js";
import {
  activePath, activeConn, allAnchors, connKey, connLabel, onAnchorChange, onLocationChange, selectedPlace, placeLabel,
} from "./anchors.js";
import { remoteStatus, onIncidentsChange } from "./remoteUi.js";
import { onMac } from "./platform.js";
import { isThisMac } from "./thisMac.js";
import { serverMark, localMark, paintMark } from "./serverUi.js";
import { aheadBehind, snapVcs, snapAccess, indexActions, canWrite } from "./gitSnapshot.js";
import { div, el, mkBtn, tildify } from "./dom.js";
import { toast, confirmDialog, choiceDialog } from "./toast.js";
import { showMenu } from "./menu.js";
import { activeTermId, activeOsc7 } from "./terminals.js";
import { initDesktopChrome } from "./desktopChrome.js";
import { projectIcon, iconsReady } from "./icons.js";
import { getSetting } from "./settings.js";
import { landLabel, landerNote, targetRows, workspaceOf } from "./autoLand.js";
import { branchCrumb, branchName, projectName } from "./whereLabel.js";
import { landWorkspace } from "./autoLandUi.js";
import { projectMenuHint } from "./placeHintsUi.js";

const pathBtn = () => document.getElementById("status-path");
const pathText = () => document.getElementById("status-path-text");
const serverBtn = () => document.getElementById("status-server");
const serverHost = () => document.getElementById("status-server-host");
const serverStateEl = () => document.getElementById("status-server-state");
const sessionStatus = () => document.getElementById("session-status");
const gitBtn = () => document.getElementById("status-git");
const statsBtn = () => document.getElementById("status-stats");
const branchEl = () => document.getElementById("status-branch");
const abEl = () => document.getElementById("status-ab");
const diffEl = () => document.getElementById("status-diff");
const pathMenu = () => document.getElementById("path-menu");
const serverMenu = () => document.getElementById("server-menu");
const branchMenu = () => document.getElementById("branch-menu");
const landBtn = () => document.getElementById("status-land");
const landText = () => document.getElementById("status-land-text");
const landMenu = () => document.getElementById("land-menu");

// Last readout, so the branch selector knows what repo/branch it's acting on.
let lastCwd = null;
let lastBranch = null;
// Whether the label names a project, so leaving it for No project can clear
// the name before the shell has answered with its cwd.
let showsProject = false;

function closeMenus() {
  for (const m of [serverMenu(), pathMenu(), branchMenu(), landMenu()]) m?.classList.remove("open");
  for (const b of [serverBtn(), pathBtn(), gitBtn(), landBtn()]) b?.setAttribute("aria-expanded", "false");
}

/// Keep html.fullscreen in step with the real window state: macOS hides the
/// traffic lights in fullscreen, so the closed sidebar's toggle and the crumb
/// capsule move up to the window's edge instead of clearing them (index.html,
/// #sb-lead / #session-status).
///
/// There is no fullscreen event to subscribe to — entering and leaving both
/// resize the window, and the style mask has already flipped by the time the
/// final resize of the transition lands, so re-asking on every resize settles
/// on the right answer. Browser mode has no window controls to begin with
/// (html.web takes the same homes), hence the __TAURI__ guard.
function watchFullscreen() {
  const api = window.__TAURI__?.window;
  const win = api?.getCurrentWindow?.() ?? api?.getCurrent?.();
  if (!win?.isFullscreen) return;
  const sync = () =>
    win
      .isFullscreen()
      .then((on) => document.documentElement.classList.toggle("fullscreen", on))
      .catch(() => {});
  sync();
  win.onResized?.(sync);
}

/// Toggle a titlebar dropdown under its button. Returns true when the menu
/// ended up open.
function toggleMenu(btn, menu) {
  const wasOpen = menu.classList.contains("open");
  closeMenus();
  if (wasOpen) return false;
  menu.classList.add("open");
  // The crumb keeps its hover pill while its menu is open.
  btn.setAttribute("aria-expanded", "true");
  const r = btn.getBoundingClientRect();
  const mr = menu.getBoundingClientRect();
  menu.style.left = Math.max(6, Math.min(r.left, window.innerWidth - mr.width - 6)) + "px";
  menu.style.top = r.bottom + 6 + "px";
  return true;
}

// Pool keys the legacy transport has told us are down (`ssh://state`). A dead
// SSH connection used to be invisible: the terminal stopped echoing, the
// editor stopped saving and the tree stopped listing, all with nothing on
// screen to connect the three — which is what made "reload the app" look like
// the diagnosis. Now the server's badge says it, and its menu offers the
// redial. A workspace conch-server reports on (`remote://state`, remoteUi.js)
// is read from the remote store instead, which also knows "connecting" and
// "reconnecting" and which stage failed.
const downConns = new Set();

/// The server button: where you are. This machine reads as its label beside
/// a laptop glyph; a server as its glyph with the badge (green connected, red
/// disconnected), the host, and — for anything but a quiet connection — the
/// state in words. Painted straight from the anchors state and the remote
/// store (no backend round-trip), so it's right even while the git/cwd
/// readout beside it is still resolving. A disconnected server the project is
/// on dims that readout: those are last-known values until it's back.
function paintConn() {
  const { key, conn: c } = selectedPlace();
  const btn = serverBtn();
  // This Mac in the iPad app wears this machine's laptop, as in the Mac app.
  const away = !!c && !isThisMac(c);
  btn.dataset.location = key;
  btn.querySelector(".srv-mark").hidden = !away;
  btn.querySelector(".loc-mark").hidden = away;
  const path = activePath();
  if (!c) {
    delete btn.dataset.tone;
    serverHost().textContent = placeLabel(null);
    serverStateEl().hidden = true;
    btn.title = `${placeLabel(null)}\nChoose where to work`;
    sessionStatus().classList.remove("offline");
    pathBtn().title = path ? `Project folder\n${path}` : "Project folder";
    return;
  }
  const s = paintMark(btn.querySelector(".srv-mark"), c, downConns.has(connKey(c)));
  btn.dataset.tone = s.tone;
  serverHost().textContent = placeLabel(c);
  const words = s.tone === "ok" || s.tone === "idle" ? "" : s.label;
  serverStateEl().textContent = words;
  serverStateEl().hidden = !words;
  btn.title =
    (away ? `Remote server ${connLabel(c)}` : connLabel(c)) +
    (s.tone === "idle" ? "" : `\n${s.tooltip}`) +
    (s.tone === "bad" || s.tone === "warn" ? "\nClick for details" : "");
  const onIt = activeConn() && connKey(activeConn()) === key;
  sessionStatus().classList.toggle("offline", !!onIt && s.tone === "bad");
  pathBtn().title = path ? `Project folder on ${away ? "remote server " : ""}${connLabel(c)}\n${path}` : "Project folder";
}

/// Open or close the server menu. Opening focuses the checked location, so the
/// keyboard starts from where you are.
function toggleServerMenu() {
  const open = toggleMenu(serverBtn(), serverMenu());
  serverBtn().setAttribute("aria-expanded", String(open));
  if (open) serverMenu().querySelector('[aria-checked="true"]')?.focus();
}

/// The server menu's keyboard, as a menu has it: arrows move between its
/// items (wrapping), Home/End jump, Escape closes and hands focus back to the
/// server button. Enter and Space are the focused button's own click.
function serverMenuKeys(e) {
  const items = [...serverMenu().querySelectorAll('[role^="menuitem"]')];
  const at = items.indexOf(document.activeElement);
  const to = {
    ArrowDown: (at + 1) % items.length,
    ArrowUp: (at - 1 + items.length) % items.length,
    Home: 0,
    End: items.length - 1,
  }[e.key];
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeMenus();
    serverBtn().focus();
  } else if (to !== undefined && items.length) {
    e.preventDefault();
    e.stopPropagation();
    items[to].focus();
  }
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
  diffTitle = n ? `${n} file${n === 1 ? "" : "s"} changed, +${added} −${deleted}` : "";
  if (!n) return;
  if (added) el.appendChild(div("dadd", `+${added}`));
  if (deleted) el.appendChild(div("ddel", `−${deleted}`));
}

// git_status.op → the readout suffix ("main · rebasing"). An op value this
// map doesn't know degrades to no suffix rather than nonsense.
const GIT_OP_LABEL = { merge: "merging", rebase: "rebasing", "cherry-pick": "cherry-picking" };

// Latest git://status snapshot for the active anchor's root, and which root
// it belongs to. The status service (watched from tree.js, one watch per
// active anchor) pushes these only on change — no titlebar poll anymore.
let activeSnap = null;
let activeSnapRoot = null;

// The stats button's tooltip parts, set by the two painters below.
let diffTitle = "";

/// "↑2 ↓1" vs upstream, muted, ahead of the churn. Hidden when there's no
/// upstream or nothing to say.
function paintAheadBehind(snap) {
  const el = abEl();
  const text = aheadBehind(snap);
  el.textContent = text;
  el.hidden = !text;
}

/// The stats button shows while it has something to say: ahead/behind or
/// churn. Clean and in step with upstream draws nothing.
function paintStats() {
  const ab = abEl().textContent;
  statsBtn().hidden = abEl().hidden && diffEl().hidden;
  const sync = syncAction(activeSnap && activeSnapRoot === lastCwd ? activeSnap : null);
  statsBtn().title = [ab && `${ab} vs upstream`, diffTitle].filter(Boolean).join(" · ") +
    (sync ? ` — click ${ab} to ${sync}` : "") +
    (diffTitle || !sync ? " — click for the git view" : "");
}

/// What a click on the ↑/↓ readout does: push when only ahead, pull when
/// only behind. Diverged has no one-click answer (the pull is ff-only and a
/// push would be rejected), so that one still opens the git view.
function syncAction(snap) {
  if (!snap?.upstream || !canWrite(snapAccess(snap))) return null;
  const a = snap.ahead ?? 0;
  const b = snap.behind ?? 0;
  if (a && !b) return "push";
  if (b && !a) return "pull";
  return null;
}

// A push or pull from the readout is in flight; further clicks wait for it.
let syncing = false;

/// Push or pull the active project from the titlebar, the same commands the
/// git view's buttons run, with the outcome as a toast. The status service
/// sees the refs move and repaints the readout.
async function runSync(kind, path) {
  syncing = true;
  statsBtn().classList.add("busy");
  try {
    if (kind === "push") {
      const res = await invoke("git_push", { path, conn: activeConn() });
      toast(res?.fallback ? `Branch protected — pushed to ${res.branch}` : "Pushed to origin", "ok");
    } else {
      const out = await invoke("git_pull", { path, conn: activeConn() });
      toast(String(out).split("\n")[0] || "Pulled", "ok");
    }
  } catch (e) {
    toast(e, "err"); // verbatim: rejected push, non-fast-forward, auth, …
  } finally {
    syncing = false;
    statsBtn().classList.remove("busy");
  }
}

/// Repaint the whole git half of the readout from one snapshot (or a
/// {branch, op} shim from the no-anchor fallback below).
function paintGitReadout(snap) {
  lastBranch = branchName(snap);
  paintProjectIcon(isGitSnap(snap));
  // Mid-rebase the head is often detached (branch null) while op is set, so
  // the op alone still earns the readout: "rebasing" beats a blank chip.
  const opLabel = GIT_OP_LABEL[snap?.op] ?? null;
  const crumb = branchCrumb(snap, activePath() ?? lastCwd, opLabel);
  branchEl().textContent = crumb.text;
  gitBtn().title = crumb.title;
  paintAheadBehind(snap);
  paintDiff(snap?.stats ?? null);
  paintStats();
  gitBtn().style.display = crumb.text ? "flex" : "none";
  const sep = document.getElementById("status-git-sep");
  if (sep) sep.hidden = !crumb.text;
  paintLand(snap);
}

// --- Land onto (autoLand.js): a jj workspace's target bookmark ----------------
//
// A project that is a jj workspace under .worktrees/ gets one more crumb after
// its branch: "→ main", the bookmark its work lands on (hut_core::land, the
// land-target file kit shares). Its menu picks another local bookmark (never
// makes one) and lands now; an agent going idle there lands it on its own
// while the autoLand setting is on (autoLandUi.js).

/// The last jj_land_info answer and the path it was read for.
let landInfo = null;
let landInfoPath = null;

/// Show the land crumb for a jj workspace's snapshot, else hide it. Reads the
/// workspace's info once per path (and after a pick or a land).
function paintLand(snap) {
  const btn = landBtn();
  if (!btn) return;
  const path = activePath();
  const show = !!path && snapVcs(snap) === "jj" && !!workspaceOf(path);
  if (!show) {
    btn.hidden = true;
    return;
  }
  if (landInfoPath !== path) {
    landInfoPath = path;
    landInfo = null;
    readLandInfo(path);
  }
  paintLandCrumb();
}

function paintLandCrumb() {
  const btn = landBtn();
  if (!btn) return;
  const text = landLabel(landInfo);
  btn.hidden = !text;
  landText().textContent = text;
  btn.classList.toggle("missing", !!landInfo?.missing);
  btn.title = landInfo
    ? `${landInfo.workspace} lands on ${landInfo.target}${landInfo.missing ? " — not a local bookmark: pick another" : ""}\n` +
      landerNote(landInfo, getSetting("autoLand") !== false)
    : "";
}

async function readLandInfo(path) {
  const info = await invoke("jj_land_info", { path, conn: activeConn() }).catch(() => null);
  if (landInfoPath !== path) return; // moved on meanwhile
  landInfo = info;
  paintLandCrumb();
  return info;
}

/// The land menu: the bookmarks to land onto (the target checked), Land now,
/// and who lands it automatically.
async function openLandMenu() {
  const menu = landMenu();
  if (menu.classList.contains("open")) {
    closeMenus();
    return;
  }
  const path = activePath();
  if (!path) return;
  const conn = activeConn();
  const info = (await readLandInfo(path)) ?? landInfo;
  menu.textContent = "";
  menu.appendChild(div("lm-head", info ? `Land ${info.workspace} onto` : "Land onto"));
  for (const row of targetRows(info)) {
    const b = el("button", row.checked ? "current" : "");
    b.setAttribute("role", "menuitemradio");
    b.setAttribute("aria-checked", String(row.checked));
    b.append(el("span", "lm-check", row.checked ? "✓" : ""), el("span", "", row.name));
    if (row.integration) b.append(el("span", "lm-tag", "integration"));
    if (row.missing) b.append(el("span", "lm-missing", "not a bookmark"));
    b.disabled = row.missing;
    b.addEventListener("click", async (e) => {
      e.stopPropagation();
      closeMenus();
      if (row.checked && info?.pinned) return;
      try {
        landInfo = await invoke("jj_land_target_set", { path, target: row.name, conn });
        landInfoPath = path;
        paintLandCrumb();
        toast(`${landInfo.workspace} lands on ${row.name}`, "ok");
      } catch (err) {
        toast(String(err), "err");
      }
    });
    menu.appendChild(b);
  }
  if (!info) menu.appendChild(div("lm-note", "Not a jj workspace this host can land."));
  menu.appendChild(div("lm-sep"));
  const now = el("button", "", "Land now");
  now.setAttribute("role", "menuitem");
  now.disabled = !info || info.missing;
  now.addEventListener("click", async (e) => {
    e.stopPropagation();
    closeMenus();
    landBtn().classList.add("busy");
    try {
      await landWorkspace(path, conn);
    } finally {
      landBtn().classList.remove("busy");
      readLandInfo(path);
    }
  });
  menu.appendChild(now);
  if (info) menu.appendChild(div("lm-note", landerNote(info, getSetting("autoLand") !== false)));
  toggleMenu(landBtn(), menu);
}

/// Whether a readout snapshot describes a git repo. The status service sends
/// a snapshot for any watched root, with `error` set when git status failed
/// (not a repo); a repo always has a branch, a detached head or an operation.
/// No snapshot yet (still resolving) reads as not git until one lands.
function isGitSnap(snap) {
  return !!snap && !snap.error && !!(snap.branch || snap.detached || snap.op);
}

// The git-ness last painted on the project crumb, so the icon repaints once
// the vendored icon data lands (iconsReady) and only when it flips after that.
let crumbGit = false;
let crumbPainted = null;

/// The project crumb's icon: catppuccin folder-git for a git project, the
/// plain folder otherwise. Inlined (not an img) so its CSS-var colors follow
/// the theme like the tree's; .crumb-ic keeps the box the old glyph had. Until
/// the icon data loads, the static glyph in index.html stays.
function paintProjectIcon(isGit) {
  crumbGit = isGit;
  const markup = projectIcon(isGit);
  if (!markup || crumbPainted === isGit) return;
  const old = pathBtn()?.querySelector(".crumb-ic");
  if (!old) return;
  const tpl = document.createElement("template");
  tpl.innerHTML = markup.trim();
  const icon = tpl.content.firstElementChild;
  if (!icon) return;
  icon.setAttribute("class", "crumb-ic");
  icon.setAttribute("width", "1em");
  icon.setAttribute("height", "1em");
  icon.setAttribute("aria-hidden", "true");
  icon.dataset.git = String(isGit);
  old.replaceWith(icon);
  crumbPainted = isGit;
}

/// Repaint the path + branch readout. Active anchor first, shell cwd fallback.
/// With an anchor the git half comes straight from the snapshot cache (the
/// git://status listener repaints on every event); the backend is only asked
/// anything on the anchorless path.
async function refresh() {
  let cwd = activePath();
  let branch = null;
  let op = null;
  let error = null;
  paintConn();
  if (cwd) {
    lastCwd = cwd;
    paintPath(cwd);
    paintGitReadout(activeSnapRoot === cwd ? activeSnap : null);
    return;
  }
  if (showsProject) paintPath(null);
  try {
    // No anchor: read the cwd off the shell in the front terminal tab. The
    // shell's own OSC 7 report wins when it has arrived — it follows every
    // cd instantly and it works for remote shells, where lsof on a local
    // pid can see nothing. session_info (lsof) stays as the fallback for
    // shells without integration. This path keeps its one-shot git_status:
    // an anchorless cwd is nobody's watched root, so no event covers it.
    const o7 = activeOsc7();
    if (o7) {
      cwd = o7.path;
      // Local paths still get a branch; a remote path just fails the probe.
      const g7 = await invoke("git_status", { path: cwd, conn: onMac ? selectedPlace().conn : null }).catch(() => null);
      branch = g7?.branch ?? null;
      op = g7?.op ?? null;
      error = g7 ? g7.error ?? null : "no status";
    } else {
      [cwd, branch] = await invoke("session_info", { termId: activeTermId() });
    }
  } catch {
    return; // backend not ready yet; try again on the next repaint trigger
  }
  lastCwd = cwd ?? null;
  paintPath(cwd);
  paintGitReadout({ branch, op, error });
}

/// A project reads as its folder's name (a workspace's as its repo's,
/// whereLabel.js), the way Zed's title bar names it —
/// the server beside it already says where, and the tooltip has the full
/// path. Without a project the shell's cwd is all there is, so it shows whole.
function paintPath(cwd) {
  const t = pathText();
  t.textContent = "";
  showsProject = !!cwd && activePath() === cwd;
  if (cwd) {
    const b = document.createElement("bdi");
    b.textContent = showsProject ? projectName(cwd) : tildify(cwd);
    t.appendChild(b);
  }
  // No cwd to show: the label stays empty. "choose folder" used to sit here,
  // but with "No project" a real destination that copy nags at a choice the
  // user already made — and the only moment nothing is known at all is the
  // half-second before the first shell reports its cwd.
}

/// Branch selector (#64), against git_branches' {local, remote} shape:
/// type-to-filter, the current branch checkmarked, locals with ahead/behind,
/// a remote-branches group (checkout auto-creates a tracking branch), "New
/// branch…", per-local-branch rename/delete via ⋯ (or right-click), and
/// Fetch. Failures land as toasts, never stderr dumped into the menu.
async function openBranchMenu() {
  const menu = branchMenu();
  if (menu.classList.contains("open")) {
    closeMenus();
    return;
  }
  const path = activePath() ?? lastCwd;
  if (!path) return;
  const conn = activeConn();
  let br = { local: [], remote: [] };
  try {
    br = await invoke("git_branches", { path, conn });
  } catch {
    // not a repo / git unavailable — the empty state renders below
  }
  buildBranchMenu(menu, path, conn, br);
  toggleMenu(gitBtn(), menu);
  menu.querySelector(".bm-filter")?.focus();
}

const REMOTE_SHOW_CAP = 100; // a hundred rows is a scroll, a thousand is a wall

function buildBranchMenu(menu, path, conn, br) {
  menu.textContent = "";

  const poke = () => invoke("git_status_poke", { root: path, conn }).catch(() => {});
  const after = () => {
    poke(); // anchored readouts repaint off the snapshot event…
    refresh(); // …and the anchorless fallback refetches
  };

  // A checkout refused for local changes offers stash-and-switch; `retry`
  // reruns the original operation after the stash lands. Not in a jj
  // workspace, which has no stash: there the refusal is just shown.
  const jj = snapVcs(activeSnap) === "jj";
  const canStash = indexActions(snapAccess(activeSnap)).stash;
  // A plain git repo (or a jj one without jj) lists its branches, no more.
  const writable = canWrite(snapAccess(activeSnap));
  const dirtyCheckout = (msg) =>
    canStash && /overwritten by checkout|commit your changes or stash/i.test(msg);
  async function stashAndRetry(label, msg, retry) {
    const pick = await choiceDialog({
      title: `Can't switch to ${label}`,
      body: msg,
      choices: [{ id: "stash", label: "Stash & switch" }],
    });
    if (pick !== "stash") return;
    try {
      await invoke("git_stash_push", {
        path, message: `auto-stash before switching to ${label}`, includeUntracked: true, conn,
      });
      await retry();
      toast(`Stashed changes and switched to ${label}`, "ok");
    } catch (e) {
      toast(e, "err");
    }
  }

  async function checkout(name, isCurrent) {
    closeMenus();
    if (isCurrent || !writable) return;
    try {
      await invoke("git_checkout", { path, branch: name, conn });
      toast(`Switched to ${name}`, "ok");
    } catch (err) {
      const msg = String(err);
      if (dirtyCheckout(msg)) {
        await stashAndRetry(name, msg, () => invoke("git_checkout", { path, branch: name, conn }));
      } else {
        toast(msg, "err");
      }
    }
    after();
  }

  // Swap the menu's content into a single name field (new branch / rename).
  function nameForm(titleText, initial, onSubmit) {
    menu.textContent = "";
    menu.appendChild(div("bm-group", titleText));
    const input = document.createElement("input");
    input.className = "bm-filter";
    input.value = initial ?? "";
    input.placeholder = "branch name";
    input.spellcheck = false;
    menu.appendChild(input);
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        closeMenus();
      } else if (e.key === "Enter") {
        e.preventDefault();
        const name = input.value.trim();
        if (name) onSubmit(name);
      }
    });
    input.focus();
    input.select();
  }

  function newBranchForm() {
    // jj: on top of the one you're on, with the edits not committed yet.
    nameForm(jj ? "New branch" : "New branch off HEAD", "", async (name) => {
      closeMenus();
      try {
        await invoke("git_branch_create", { path, name, checkout: true, conn });
        toast(`Created and switched to ${name}`, "ok");
      } catch (err) {
        const msg = String(err);
        if (dirtyCheckout(msg)) {
          await stashAndRetry(name, msg, () =>
            invoke("git_branch_create", { path, name, checkout: true, conn }));
        } else {
          toast(msg, "err");
        }
      }
      after();
    });
  }

  function renameBranch(b) {
    nameForm(`Rename ${b.name}`, b.name, async (to) => {
      closeMenus();
      if (to === b.name) return;
      try {
        await invoke("git_branch_rename", { path, from: b.name, to, conn });
        toast(`Renamed ${b.name} to ${to}`, "ok");
      } catch (e) {
        toast(e, "err");
      }
      after();
    });
  }

  async function deleteBranch(b) {
    closeMenus();
    const ok = await confirmDialog({
      title: `Delete branch “${b.name}”?`,
      body: "Only the branch pointer goes away; its merged commits stay reachable.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    const del = (force) => invoke("git_branch_delete", { path, name: b.name, force, conn });
    try {
      await del(false);
      toast(`Deleted ${b.name}`, "ok");
    } catch (err) {
      if (/not fully merged/i.test(String(err))) {
        const force = await confirmDialog({
          title: `“${b.name}” isn't fully merged`,
          body: `${err}\n\nForce-deleting discards its unmerged commits.`,
          confirmLabel: "Force delete",
          danger: true,
        });
        if (force) {
          try {
            await del(true);
            toast(`Deleted ${b.name}`, "ok");
          } catch (e2) {
            toast(e2, "err");
          }
        }
      } else {
        toast(err, "err");
      }
    }
    after();
  }

  const branchOps = (b, e) => {
    // menu.js's showMenu — one menu at a time; picking an entry (or clicking
    // anywhere) also dismisses the branch dropdown, which is fine: both ops
    // repaint the world through toasts + the status event.
    e.preventDefault();
    e.stopPropagation();
    if (!writable) return;
    showMenu(e.clientX, e.clientY, [
      { label: "Rename…", run: () => renameBranch(b) },
      { label: "Delete…", danger: true, run: () => deleteBranch(b) },
    ]);
  };

  // --- Static header: filter + actions ---
  const filter = document.createElement("input");
  filter.className = "bm-filter";
  filter.type = "text";
  filter.placeholder = "Filter branches";
  filter.spellcheck = false;
  filter.setAttribute("aria-label", "Filter branches");
  menu.appendChild(filter);

  const actionsRow = div("bm-actions");
  if (writable) actionsRow.appendChild(mkBtn("New branch…", "bm-item", () => newBranchForm()));
  const fetchBtn = mkBtn("Fetch", "bm-item", async () => {
    if (fetchBtn.classList.contains("busy")) return;
    fetchBtn.classList.add("busy");
    fetchBtn.textContent = "Fetching…";
    try {
      await invoke("git_fetch", { path, conn });
    } catch (e) {
      toast(e, "err");
    }
    poke(); // ahead/behind repaints via the status event
    if (!menu.classList.contains("open")) return;
    try {
      br = await invoke("git_branches", { path, conn });
    } catch {
      // keep the stale lists; the fetch error (if any) already toasted
    }
    fetchBtn.classList.remove("busy");
    fetchBtn.textContent = "Fetch";
    renderList(filter.value.trim());
  });
  actionsRow.appendChild(fetchBtn);
  menu.appendChild(actionsRow);

  const list = div("bm-list");
  menu.appendChild(list);

  function localRow(b) {
    const row = div("bm-row");
    // git calls no branch current in a jj workspace: check the one the crumb
    // names. A click there still starts a new change on its tip.
    const current = b.current || (jj && b.name === lastBranch);
    const btn = mkBtn("", "bm-name" + (current ? " current" : ""), () =>
      checkout(b.name, b.current));
    btn.appendChild(el("span", "bm-check", current ? "✓" : ""));
    btn.appendChild(el("span", "bm-label", b.name));
    const ab = [b.ahead ? `↑${b.ahead}` : "", b.behind ? `↓${b.behind}` : ""]
      .filter(Boolean).join(" ");
    if (ab) btn.appendChild(el("span", "bm-ab", ab));
    btn.title = b.upstream ? `${b.name} → ${b.upstream}` : b.name;
    row.appendChild(btn);
    const more = mkBtn("⋯", "bm-more", (e) => branchOps(b, e));
    more.title = "Rename / delete";
    more.setAttribute("aria-label", `Branch actions for ${b.name}`);
    if (writable) row.appendChild(more);
    row.addEventListener("contextmenu", (e) => branchOps(b, e));
    return row;
  }

  function remoteRow(name) {
    const btn = mkBtn("", "bm-name remote", () => checkout(name, false));
    btn.appendChild(el("span", "bm-check", ""));
    btn.appendChild(el("span", "bm-label", name));
    btn.title = writable ? `Check out ${name} as a local tracking branch` : name;
    const row = div("bm-row");
    row.appendChild(btn);
    return row;
  }

  function renderList(q) {
    list.textContent = "";
    const match = (n) => !q || n.toLowerCase().includes(q.toLowerCase());
    const locals = (br.local ?? []).filter((b) => match(b.name));
    const remotes = (br.remote ?? []).filter(match);
    for (const b of locals) list.appendChild(localRow(b));
    if (remotes.length) {
      list.appendChild(div("bm-group", "Remote branches"));
      for (const n of remotes.slice(0, REMOTE_SHOW_CAP)) list.appendChild(remoteRow(n));
      if (remotes.length > REMOTE_SHOW_CAP) {
        list.appendChild(div("title-menu-empty",
          `… ${remotes.length - REMOTE_SHOW_CAP} more — type to filter`));
      }
    }
    if (!locals.length && !remotes.length) {
      list.appendChild(div("title-menu-empty", q ? "no matches" : "no branches"));
    }
  }

  filter.addEventListener("input", () => renderList(filter.value.trim()));
  filter.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      closeMenus();
    } else if (e.key === "Enter") {
      // Check out the top match — type, Enter, done.
      e.preventDefault();
      list.querySelector(".bm-name")?.click();
    }
  });

  renderList("");
}

/// Wire the client-side window controls (#win-controls) shown on the
/// undecorated window we build off macOS — Linux/GNOME and the flatpak, where
/// `titleBarStyle: Overlay` means nothing and a decorated window would put the
/// desktop's own bar above ours.
///
/// index.html adds html.csd before first paint (from the webview's UA), which
/// is what reveals the row; this only attaches behaviour, so it is a no-op on
/// macOS and in the browser where the row stays display:none. The maximize
/// glyph tracks the real window state on every resize, for the same reason
/// watchFullscreen re-asks there: there is no maximize event to listen for.
function initWindowControls() {
  if (!document.documentElement.classList.contains("csd")) return;
  const api = window.__TAURI__?.window;
  const win = api?.getCurrentWindow?.() ?? api?.getCurrent?.();
  if (!win) return;
  const on = (id, fn) =>
    document.getElementById(id)?.addEventListener("click", (e) => {
      e.stopPropagation();
      Promise.resolve(fn()).catch(() => {});
    });
  on("win-min", () => win.minimize());
  on("win-max", () => win.toggleMaximize());
  // close(), not destroy(): it runs the same close path the desktop's own
  // button would, so the window-state plugin still gets to save geometry.
  on("win-close", () => win.close());
  const maxBtn = document.getElementById("win-max");
  const syncMax = () => {
    if (!maxBtn || !win.isMaximized) return;
    win
      .isMaximized()
      .then((maxed) => {
        const label = maxed ? "Restore" : "Maximize";
        maxBtn.title = label;
        maxBtn.setAttribute("aria-label", label);
      })
      .catch(() => {});
  };
  syncMax();
  win.onResized?.(syncMax);
  // Where the buttons go and what clicks on the bar do are the desktop's
  // call (GNOME Tweaks) — Linux only; elsewhere the order above stands.
  if (document.documentElement.classList.contains("round")) initDesktopChrome(win, { invoke, listen });
}

/// The toggle group's two homes are computed in CSS from the group's width
/// (--lead-w) and, off macOS, from the width of any window controls GNOME put
/// on the left (--wcl-w): measured here, and again whenever either changes
/// (a button layout change, fullscreen hiding the controls, UI scale).
/// Settings leaves the right-hand capsule and joins the toggle and the bell
/// (which the markup already puts there) on every desktop shell (macOS,
/// iPad, Linux, the browser) — the real button, so its handler and tooltip
/// come along. The phone has its own chrome.
///
/// The right-hand controls (#win-controls) leave the bar for the body, after
/// it (so ⇥ still reaches them last): they stay where the pinned bar ends
/// them while it fades and slides (index.html; windowControlsKeep), and the
/// bar keeps their width clear (--wcr-w).
function initSidebarLead() {
  const root = document.documentElement;
  const lead = document.getElementById("sb-lead");
  const wcl = document.getElementById("win-controls-left");
  const wcr = document.getElementById("win-controls");
  if (!lead || root.classList.contains("mobile")) return;
  lead.append(document.getElementById("settings-btn"));
  const bar = document.getElementById("titlebar");
  if (wcr && bar) bar.after(wcr);
  const width = (box) => {
    const w = box?.offsetWidth ?? 0;
    return w ? `${w + 4}px` : "0px";
  };
  const measure = () => {
    root.style.setProperty("--lead-w", `${lead.offsetWidth}px`);
    root.style.setProperty("--wcl-w", width(wcl));
    root.style.setProperty("--wcr-w", width(wcr));
  };
  measure();
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(measure);
    ro.observe(lead);
    if (wcl) ro.observe(wcl);
    if (wcr) ro.observe(wcr);
  }
}

/// Open the git view in the file sidebar (showing the sidebar if it's shut).
function openGitView() {
  // The Git tab hidden (Settings ▸ Layout): nothing to open.
  if (document.getElementById("git-toggle")?.hidden) return;
  if (document.body.dataset.files !== "on") document.getElementById("files-toggle")?.click();
  document.getElementById("git-toggle")?.click();
}

export function initTitlebar() {
  watchFullscreen();
  initSidebarLead();
  initWindowControls();

  serverBtn().prepend(localMark());
  serverBtn().prepend(serverMark());
  serverBtn().addEventListener("click", (e) => {
    e.stopPropagation();
    toggleServerMenu();
  });
  serverMenu().addEventListener("keydown", serverMenuKeys);
  // Every item either acts elsewhere (a switch, a dialog, the folder picker)
  // or is the location already selected: the menu's work is done either way.
  serverMenu().addEventListener("click", (e) => {
    if (e.target.closest('[role^="menuitem"]')) closeMenus();
  });
  // A switch, or a location stood on in No project, repaints the button.
  onLocationChange(paintConn);
  // The ↑/↓ half pushes or pulls in one click; the churn half (and a
  // diverged branch) opens the git view.
  statsBtn().addEventListener("click", (e) => {
    e.stopPropagation();
    closeMenus();
    const snap = activeSnap && activeSnapRoot === lastCwd ? activeSnap : null;
    const sync = syncAction(snap);
    if (sync && (e.target.closest("#status-ab") || diffEl().hidden)) {
      if (!syncing) runSync(sync, activeSnapRoot);
      return;
    }
    openGitView();
  });
  pathBtn().addEventListener("click", (e) => {
    e.stopPropagation();
    // Opened: the project menu's hint line, when one is due (hints.js).
    if (toggleMenu(pathBtn(), pathMenu())) projectMenuHint(pathMenu(), allAnchors().length);
  });
  gitBtn().addEventListener("click", (e) => {
    e.stopPropagation();
    openBranchMenu();
  });
  landBtn()?.addEventListener("click", (e) => {
    e.stopPropagation();
    openLandMenu();
  });
  // A land (automatic or by hand) may have written the target file.
  window.addEventListener("jj-landed", (e) => {
    if (landInfoPath && e.detail?.path && workspaceOf(e.detail.path)?.root === workspaceOf(landInfoPath)?.root) {
      readLandInfo(landInfoPath);
    }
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
  // Follow the active anchor: a switch re-points the path/branch readout
  // immediately. The cached snapshot belongs to the previous root, so it's
  // dropped — the new root's watch (tree.js) answers with an immediate
  // snapshot event.
  onAnchorChange(() => {
    closeMenus();
    landInfoPath = null;
    activeSnap = null;
    activeSnapRoot = null;
    refresh();
  });
  // The git half of the readout, pushed by the status service only when
  // something changed. This replaces the old 3s git_status+git_diff_stat poll
  // (1,200 round-trips an hour on a remote anchor).
  listen("git://status", (e) => {
    const { root, snapshot } = e.payload ?? {};
    if (!root || root !== activePath()) return;
    activeSnap = snapshot ?? null;
    activeSnapRoot = root;
    lastCwd = root;
    paintGitReadout(snapshot);
  });
  // Connection liveness from the ssh manager: emitted when a connection is
  // established, when a pooled one is found dead, and when one is dropped for
  // a reconnect. Only repaint for the selected server — a background host's
  // state is not this readout's business.
  listen("ssh://state", (e) => {
    const { key, up } = e.payload ?? {};
    if (!key) return;
    if (up) downConns.delete(key);
    else downConns.add(key);
    if (selectedPlace().key === key) paintConn();
  });
  // The conch-server store: repaint when the selected server moves.
  remoteStatus.subscribe((key) => {
    if (selectedPlace().key === key) paintConn();
  });
  // A server that stops answering (or starts again) moves the chip too.
  onIncidentsChange(paintConn);
  // "Lost connection to … — click for details": the details are this menu.
  window.addEventListener("server-menu-open", () => {
    // After the click that asked has finished bubbling (the window closes
    // menus on any click outside them).
    setTimeout(() => { if (!serverMenu().classList.contains("open")) toggleServerMenu(); }, 0);
  });
  refresh();
  iconsReady.then(() => paintProjectIcon(crumbGit));
  // No poll: anchored readouts are event-driven above. Only the anchorless
  // fallback (shell cwd + one-shot git_status) still needs nudging — a
  // finished command (OSC 133 D, after every prompt) is when the cwd or the
  // repo most plausibly moved, and a re-shown window catches up whatever
  // happened while it was hidden.
  window.addEventListener("shell-integration", (e) => {
    if (e.detail?.kind === "D" && !activePath()) refresh();
  });
  // Two tabs sitting in two directories are two different readouts; without a
  // project the front tab is the one being described.
  window.addEventListener("active-terminal-changed", () => {
    if (!activePath()) refresh();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !activePath()) refresh();
  });
}
