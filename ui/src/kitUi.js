// kit's per-project surfaces (the rules are kit.js's, pure and bun-tested;
// src-tauri/src/kit.rs runs the bundled binary):
//
// * the titlebar's verify dot (#status-kit), after the branch and its
//   stats: main's last `kit verify`, green or red; its menu opens the repo's
//   kit trace URL when it has one, and offers jj for a plain git repo;
// * the project menu's worktree rows: each agent worktree's target, how far
//   behind it is, and whether it is edited or conflicted (anchors.js paints
//   them from kit.js's kitWorktreeBadge, on the kit-status event);
// * "Use jj for this repo", offered once per repo (uistate's kitJjAsked)
//   as a notification with the action; the dot's menu keeps it.
//
// All of it only while kit is on (the kitEnabled setting) or installed some
// other way, and only for local projects: a remote host has no kit.
//
// Polling is gentle: `kit status` runs when the project changes, when the
// window gets focus, and when the git watcher reports a change to the
// project (git://status), debounced (kit.js pollDelay): never on a timer.
import { invoke, listen } from "./tauri.js";
import { activeConn, activePath, onAnchorChange } from "./anchors.js";
import { getSetting, onSettingsChange } from "./settings.js";
import { getUiState, saveUiState } from "./uistate.js";
import { notify, toast } from "./toast.js";
import { showMenuBelow } from "./menu.js";
import { openExternal } from "./links.js";
import { ADOPT_KEY, adoptMessage, adoptOffer, kitActive, pollDelay, rememberView, statusView } from "./kit.js";

let info = null;
/// The view for the open project, or null.
let current = null;
let lastRun = null;
let timer = null;
let due = 0;
let running = false;

const dotBtn = () => document.getElementById("status-kit");

const active = () => kitActive({ info, enabled: getSetting("kitEnabled") });

const asked = () => {
  const m = getUiState()[ADOPT_KEY];
  return m && typeof m === "object" ? m : {};
};
const remember = (root, what) => saveUiState({ [ADOPT_KEY]: { ...asked(), [root]: what } });

/// Run `kit status` for the open project after the debounce.
///
/// `soon`: now (the project changed, or someone asked). A refresh already
/// due sooner than this one would be stays as it is.
function schedule(soon = false) {
  const now = Date.now();
  const at = now + (soon ? 0 : pollDelay({ lastRun, now }));
  if (timer && due <= at) return;
  clearTimeout(timer);
  due = at;
  timer = setTimeout(refresh, at - now);
}

async function refresh() {
  timer = null;
  const path = activePath();
  if (document.hidden) return; // focus asks again
  if (!active() || !path || activeConn()) {
    paint(null);
    return;
  }
  if (running) return schedule();
  running = true;
  lastRun = Date.now();
  try {
    const status = await invoke("kit_status", { path }).catch(() => null);
    if (activePath() !== path) return; // moved on meanwhile
    const view = statusView(status);
    rememberView(view);
    paint(status ? view : null);
    window.dispatchEvent(new Event("kit-status"));
    offerJj(path, status);
  } finally {
    running = false;
  }
}

function paint(view) {
  current = view;
  const btn = dotBtn();
  if (!btn) return;
  btn.hidden = !view;
  if (!view) return;
  btn.dataset.tone = view.dot?.tone ?? "none";
  btn.title = view.dot?.title ?? "kit: main hasn't been verified";
  btn.setAttribute("aria-label", btn.title);
}

/// The one-time offer for a plain git repo: remembered as soon as it is
/// shown, so it never comes back on its own; the dot's menu keeps it.
function offerJj(path, status) {
  const offer = adoptOffer({ active: active(), conn: activeConn(), path, status, asked: asked() });
  if (!offer) return;
  remember(offer.root, "offered");
  notify({
    cat: "info",
    key: `kit-jj:${offer.root}`,
    text: offer.text,
    action: { label: "Use jj", run: () => adopt(offer.root) },
    ms: 30000,
  });
}

/// "Use jj" from the git view's read-only card.
export const useJj = (root) => adopt(root);

async function adopt(root) {
  try {
    const r = await invoke("kit_jj_adopt", { path: root });
    const m = adoptMessage(r);
    toast(m.text, m.tone === "warn" ? "info" : m.tone);
    if (m.remember) remember(root, r.status);
  } catch (e) {
    toast(`kit jj adopt: ${e}`, "err");
  }
  schedule(true);
}

function openMenu(e) {
  const v = current;
  const path = activePath();
  if (!v || !path) return;
  const plainGit = v.jj === false && v.root === path.replace(/\/+$/, "");
  showMenuBelow(e, dotBtn(), [
    { label: v.dot?.title ?? "main hasn't been verified by kit", disabled: true },
    "-",
    ...(v.trace ? [{ label: "Open trace comments", run: () => openExternal(v.trace) }] : []),
    ...(plainGit ? [{ label: "Use jj for this repo…", run: () => adopt(v.root) }] : []),
    { label: "Refresh kit status", run: () => schedule(true) },
    { label: "Repo standards settings…", run: () => import("./settingsModal.js").then((m) => m.openSettings("kit")) },
  ]);
}

export async function initKit() {
  dotBtn()?.addEventListener("click", openMenu);
  info = await invoke("kit_info").catch(() => null);
  onAnchorChange(() => {
    paint(null);
    schedule(true);
  });
  onSettingsChange((changed) => {
    if ("kitEnabled" in changed) schedule(true);
  });
  window.addEventListener("focus", () => schedule());
  // The settings switch ran an install or uninstall (settingsModal.js).
  window.addEventListener("kit-info", (e) => {
    info = e.detail ?? info;
    schedule(true);
  });
  listen("git://status", (e) => {
    const root = e.payload?.root;
    if (root && root === activePath()) schedule();
  });
  schedule(true);
}
