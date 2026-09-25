// Titlebar controls: the workspace path dropdown (the anchor switcher —
// anchors.js renders the chips into #path-menu, we own opening/closing it),
// the git branch selector, and the agent notification bell.
//
// The path label prefers the active anchor's path; outside any anchor it falls
// back to the shell's cwd polled from the Rust backend (session_info), same as
// the old status readout.
import { invoke, listen } from "./tauri.js";
import { activePath, activeConn, connKey, connLabel, onAnchorChange } from "./anchors.js";
import { remoteStatus, hostName } from "./remoteUi.js";
import { chipModel } from "./remoteStatus.js";
import { aheadBehind } from "./gitSnapshot.js";
import { div, el, mkBtn, timeAgo, tildify } from "./dom.js";
import { toast, confirmDialog, choiceDialog } from "./toast.js";
import { showMenu } from "./menu.js";
import { openQuickOpen } from "./quickopen.js";
import { activeTermId, activeOsc7 } from "./terminals.js";
import { asButton } from "./a11y.js";
import { expEnabled } from "./settings.js";

const pathBtn = () => document.getElementById("status-path");
const pathText = () => document.getElementById("status-path-text");
const connChip = () => document.getElementById("status-conn");
const gitBtn = () => document.getElementById("status-git");
const branchEl = () => document.getElementById("status-branch");
const abEl = () => document.getElementById("status-ab");
const diffEl = () => document.getElementById("status-diff");
const paletteBtn = () => document.getElementById("palette-btn");
const bellBtn = () => document.getElementById("bell-btn");
const pathMenu = () => document.getElementById("path-menu");
const branchMenu = () => document.getElementById("branch-menu");
const bellMenu = () => document.getElementById("bell-menu");

// Last readout, so the branch selector knows what repo/branch it's acting on.
let lastCwd = null;
let lastBranch = null;

// Bell notifications: newest first, capped. {title, body, onClick, row, time}
let notifs = [];

function closeMenus() {
  for (const m of [pathMenu(), branchMenu(), bellMenu()]) m?.classList.remove("open");
}

/// Keep html.fullscreen in step with the real window state, so the titlebar's
/// left pad can collapse: macOS hides the traffic lights in fullscreen, and
/// the 5.375rem strip reserved for them is dead space there (--titlebar-pad-l).
///
/// There is no fullscreen event to subscribe to — entering and leaving both
/// resize the window, and the style mask has already flipped by the time the
/// final resize of the transition lands, so re-asking on every resize settles
/// on the right answer. Browser mode has no window controls to begin with
/// (html.web collapses the same pad), hence the __TAURI__ guard.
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

/// Mark the path button when the active workspace is remote: a chip ahead of
/// the path, with the destination in the button's tooltip. Painted straight
/// from the anchor and the remote store (no backend round-trip), so it's right
/// even while the git/cwd readout below is still resolving.
// Pool keys the legacy transport has told us are down (`ssh://state`). A dead
// SSH connection used to be invisible: the terminal stopped echoing, the
// editor stopped saving and the tree stopped listing, all with nothing on
// screen to connect the three — which is what made "reload the app" look like
// the diagnosis. Now the chip says it, and the workspace menu offers the
// redial. A workspace hut-server reports on (`remote://state`, remoteUi.js)
// is read from the remote store instead, which also knows "connecting" and
// "reconnecting" and which stage failed.
const downConns = new Set();

const CHIP_TONES = ["busy", "ok", "warn", "bad"];

function paintConn() {
  const c = activeConn();
  const chip = connChip();
  chip.hidden = !c;
  // The chip names the transport, not merely "remote": which wire a workspace
  // is on is the distinction the whole peer feature exists to make.
  const transport = c?.kind === "peer" ? "remote" : "ssh";
  const model = c ? chipModel(remoteStatus.get(c), hostName(c)) : null;
  for (const t of CHIP_TONES) chip.classList.toggle(`tone-${t}`, model?.tone === t);
  if (model) {
    chip.classList.remove("lost");
    // Connected is quiet: the transport name, tinted. Anything else says
    // where the workspace stands, and the tooltip says why.
    chip.textContent = model.tone === "ok" ? transport : model.label;
    pathBtn().title = model.tone === "bad" ? `${model.tooltip}\nReconnect from this menu` : model.tooltip;
    return;
  }
  const down = !!c && downConns.has(connKey(c));
  chip.classList.toggle("lost", down);
  chip.textContent = down ? "offline" : transport;
  pathBtn().title = c
    ? down
      ? `Disconnected from ${connLabel(c)} — reconnect from this menu`
      : c.kind === "peer"
        ? `Project folder on ${connLabel(c)}`
        : `Project folder — ssh ${connLabel(c)}`
    : "Project folder";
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

// Latest git://status snapshot for the active anchor's root, and which root
// it belongs to. The status service (watched from tree.js, one watch per
// active anchor) pushes these only on change — no titlebar poll anymore.
let activeSnap = null;
let activeSnapRoot = null;

/// "↑2 ↓1" vs upstream, muted, between the branch and the churn. Hidden when
/// there's no upstream or nothing to say.
function paintAheadBehind(snap) {
  const el = abEl();
  const text = aheadBehind(snap);
  el.textContent = text;
  el.hidden = !text;
}

/// Repaint the whole git half of the readout from one snapshot (or a
/// {branch, op} shim from the no-anchor fallback below).
function paintGitReadout(snap) {
  lastBranch = snap?.branch ?? null;
  // Mid-rebase the head is often detached (branch null) while op is set, so
  // the op alone still earns the readout: "rebasing" beats a blank chip.
  const opLabel = GIT_OP_LABEL[snap?.op] ?? null;
  branchEl().textContent = snap?.branch
    ? opLabel
      ? `${snap.branch} · ${opLabel}`
      : snap.branch
    : opLabel ?? "";
  paintAheadBehind(snap);
  paintDiff(snap?.stats ?? null);
  gitBtn().style.display = snap?.branch || opLabel ? "flex" : "none";
}

/// Repaint the path + branch readout. Active anchor first, shell cwd fallback.
/// With an anchor the git half comes straight from the snapshot cache (the
/// git://status listener repaints on every event); the backend is only asked
/// anything on the anchorless path.
async function refresh() {
  let cwd = activePath();
  let branch = null;
  let op = null;
  paintConn();
  if (cwd) {
    lastCwd = cwd;
    paintPath(cwd);
    paintGitReadout(activeSnapRoot === cwd ? activeSnap : null);
    return;
  }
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
      const g7 = await invoke("git_status", { path: cwd, conn: null }).catch(() => null);
      branch = g7?.branch ?? null;
      op = g7?.op ?? null;
    } else {
      [cwd, branch] = await invoke("session_info", { termId: activeTermId() });
    }
  } catch {
    return; // backend not ready yet; try again on the next repaint trigger
  }
  lastCwd = cwd ?? null;
  paintPath(cwd);
  paintGitReadout({ branch, op });
}

function paintPath(cwd) {
  const t = pathText();
  t.textContent = "";
  if (cwd) {
    const b = document.createElement("bdi");
    b.textContent = tildify(cwd);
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
  // reruns the original operation after the stash lands.
  const dirtyCheckout = (msg) =>
    /overwritten by checkout|commit your changes or stash/i.test(msg);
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
    if (isCurrent) return;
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
    nameForm("New branch off HEAD", "", async (name) => {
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
  actionsRow.appendChild(mkBtn("New branch…", "bm-item", () => newBranchForm()));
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
    const btn = mkBtn("", "bm-name" + (b.current ? " current" : ""), () =>
      checkout(b.name, b.current));
    btn.appendChild(el("span", "bm-check", b.current ? "✓" : ""));
    btn.appendChild(el("span", "bm-label", b.name));
    const ab = [b.ahead ? `↑${b.ahead}` : "", b.behind ? `↓${b.behind}` : ""]
      .filter(Boolean).join(" ");
    if (ab) btn.appendChild(el("span", "bm-ab", ab));
    btn.title = b.upstream ? `${b.name} → ${b.upstream}` : b.name;
    row.appendChild(btn);
    const more = mkBtn("⋯", "bm-more", (e) => branchOps(b, e));
    more.title = "Rename / delete";
    more.setAttribute("aria-label", `Branch actions for ${b.name}`);
    row.appendChild(more);
    row.addEventListener("contextmenu", (e) => branchOps(b, e));
    return row;
  }

  function remoteRow(name) {
    const btn = mkBtn("", "bm-name remote", () => checkout(name, false));
    btn.appendChild(el("span", "bm-check", ""));
    btn.appendChild(el("span", "bm-label", name));
    btn.title = `Check out ${name} as a local tracking branch`;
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

/// Record a notification on the bell. Three callers, none of which owns the
/// bell's meaning:
///   - the fleet poll (dashboard.js fleetBellEvents), via the `fleet-notify`
///     window event below — an agent entering a state that wants a human.
///     This is the bell's main source: every agent on every known host.
///   - notify.js, for the unattended agents' announce feed, alongside their
///     OS banners.
///   - main.js, for the missing-mono-font nudge.
/// `onClick` (optional) is what the row does when clicked — the caller knows
/// where its notice leads; the bell only knows how to hold it. `row`
/// (optional) builds the whole menu row itself — the unattended agents' rich
/// rows (notify.js renderUnattendedRow); the dismiss × and the click behavior
/// are still added here so every entry clears the same way.
export function notifyBell(title, body, onClick, row) {
  // The bell is part of the notifications experiment (Settings ▸ Experiments).
  // With it off the button is hidden, so a row recorded here would be a notice
  // nobody can ever read — and a backlog that appears all at once, timestamped
  // hours ago, the moment someone switches the experiment on.
  if (!expEnabled("Notifications")) return;
  notifs.unshift({ title, body, onClick, row, time: Date.now() });
  if (notifs.length > 50) notifs.length = 50;
  paintBell();
}

// The menu's footer (the unattended agents' acceptEdits note). A builder
// rather than an element so every re-render gets a fresh node.
let bellFooter = null;

/// Install the bell menu's footer builder (notify.js). Rendered on every
/// paint, even when there are no notifications.
export function setBellFooter(builder) {
  bellFooter = builder;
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

/// Bell menu: pending agent notifications. Clicking one runs its own onClick
/// (the fleet's notices open that agent's card) and marks it read. Each row
/// has a dismiss ×, and a "clear all" sits above the list; both repaint the
/// open menu in place.
function renderBellMenu() {
  const menu = bellMenu();
  menu.textContent = "";
  if (!notifs.length) {
    menu.appendChild(div("title-menu-empty", "no notifications"));
    if (bellFooter) menu.appendChild(bellFooter());
    return;
  }
  menu.appendChild(mkBtn("clear all", "bell-clear", (e) => {
    e.stopPropagation();
    notifs = [];
    paintBell();
    renderBellMenu();
  }));
  for (const n of notifs) {
    // A rich entry brings its own row (badge / headline / provenance / open
    // →); the plain ones keep the title · body · age layout.
    const item = n.row ? n.row() : div("bell-item");
    if (!n.row) {
      const text = div("btext");
      text.appendChild(div("btitle", n.title));
      text.appendChild(div("bmeta", `${n.body ?? ""} · ${timeAgo((Date.now() - n.time) / 1000)}`));
      item.appendChild(text);
    }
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
      n.onClick?.();
    });
    asButton(item, { label: n.title });
    menu.appendChild(item);
  }
  if (bellFooter) menu.appendChild(bellFooter());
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
}

export function initTitlebar() {
  watchFullscreen();
  initWindowControls();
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
  // Follow the active anchor: a switch re-points the path/branch readout
  // immediately. The cached snapshot belongs to the previous root, so it's
  // dropped — the new root's watch (tree.js) answers with an immediate
  // snapshot event. Bell entries are not per-workspace: an agent's notice is
  // about the agent, wherever you happen to be standing.
  onAnchorChange(() => {
    closeMenus();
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
  // Agent notices from the fleet poll (dashboard.js). Listened for rather
  // than imported: dashboard.js must keep running under bun's document stub,
  // and this module's graph (terminals, quickopen, menu) would not survive
  // there. The detail carries its own onClick — the fleet knows how to get
  // back to the agent, the bell only knows how to hold the notice.
  window.addEventListener("fleet-notify", (e) => {
    const { title, body, onClick } = e.detail ?? {};
    if (!title) return;
    notifyBell(title, body, onClick);
  });
  // Blocked-agent count from the fleet poll (dashboard.js ringBell): number
  // the bell and the dock icon.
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
  // The hut-server store: repaint when the workspace on screen moves.
  remoteStatus.subscribe((key) => {
    const c = activeConn();
    if (c && connKey(c) === key) paintConn();
  });
  paintBell();
  refresh();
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
