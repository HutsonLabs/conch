// The automatic language-server installer's DOM side: when a workspace
// opens, scan it, work out which servers its files need, install the
// missing ones one after another, and show the progress in the titlebar
// (#lsp-progress, between the workspace readout and the right-hand
// cluster). The rules — which servers, which of them need a plan, the
// queue reducer, the words on the bar, the memo and the failed/declined
// record — are lspAutoInstall.js (pure, tested); this file is the invokes,
// the events and the paint.
//
// What it replaces: the click-per-file-type install. That path stays as the
// fallback — the chip's "Install <server>" (lspStatusUi.js) and the hint
// bar's buttons (lsp.js) — but with this on (the lspAutoInstall setting, on
// by default) nobody should need it: open a repo, and by the time you've
// found the file you wanted, pyright is on its way.
//
// No prompt, one veto: the × on the bar cancels the running install and
// skips the rest, and every server it touched is recorded as declined so
// the next workspace open doesn't start it over. A failure is recorded for
// the session (retried on the next launch) and surfaces once in the hint
// bar with its last line. A workspace is scanned once per session; the
// chip's "Install all for this workspace" (an `lsp-install-all` window
// event) forces a fresh scan.
//
// Where it runs: on the workspace's host. A remote anchor's scan, probe and
// install all go through `conn` to that host's conch-server, which runs the
// same hut_core code the app runs here — so a Linux box over ssh gets the
// same servers, by the same no-sudo recipes, found by the same search, as
// a Linux laptop would. The servers land where the remote LSP client
// (lsp.js, over the same `conn`) launches them.
//
// Sequencing: the backend runs one install at a time per host (it refuses a
// second), and this file queues them anyway — the loop awaits each step's
// final `lsp://install` event before invoking the next. A workspace that
// opens while a queue is running is parked in `pending` and scanned when
// the queue ends; the memo already marks it, so it won't be picked up twice.
import { invoke, listen } from "./tauri.js";
import { getSetting } from "./settings.js";
import { getUiState, saveUiState } from "./uistate.js";
import { activeAnchor, onAnchorChange } from "./anchors.js";
import { toast } from "./toast.js";
import { announce } from "./a11y.js";
import { probeFresh, updateLspHint } from "./lsp.js";
import { runnable } from "./lspStatus.js";
import {
  SESSION, serversForWorkspace, planInstalls, EMPTY, nextQueue, currentStep, progressLabel,
  summaryToast, workspaceKey, createMemo, skipSet, recordOutcomes, markHandling, clearHandling,
} from "./lspAutoInstall.js";

// How long the finished bar ("Installs finished") stays before it folds away.
const LINGER_MS = 2500;

const memo = createMemo();
let state = EMPTY;
let runSeq = 0;
let lastPath = null; // the file in front (lsp-file events), re-followed at the end
let pending = null; // { anchor, force } — a workspace that opened mid-queue
const waiters = new Map(); // step id -> resolve(final event)
let lingerTimer = null;

const box = () => document.getElementById("lsp-progress");
const textEl = () => document.getElementById("lsp-progress-text");
const barEl = () => document.getElementById("lsp-progress-bar");
const fillEl = () => document.getElementById("lsp-progress-fill");
const cancelBtn = () => document.getElementById("lsp-progress-cancel");

const record = () => getUiState().lspAutoInstall;

function paint() {
  const el = box();
  if (!el) return;
  const p = progressLabel(state);
  el.hidden = p.hidden;
  if (p.hidden) return;
  textEl().textContent = p.text;
  // The full last line as the tooltip: the label clips it.
  el.title = state.line ?? p.text;
  const pct = Math.round(p.fraction * 100);
  barEl().classList.toggle("indeterminate", p.indeterminate);
  barEl().setAttribute("aria-valuenow", String(pct));
  fillEl().style.width = `${pct}%`;
  cancelBtn().hidden = state.phase !== "running";
}

/// Is `server` runnable on the host now — asked afresh, since an install
/// just ran. Locally through probeFresh so lsp.js's cache learns it too.
async function probeServer(server, conn) {
  const names = [server.bin, "bun"];
  let got;
  try {
    got = conn ? await invoke("lsp_install_probe", { names, conn }) : await probeFresh(names);
  } catch {
    return false; // a probe that can't answer is a binary we can't vouch for
  }
  return runnable(server, { hasBin: !!got?.[0], hasBun: !!got?.[1] });
}

/// The queue for `anchor`: tally its files, resolve the servers, probe them
/// where they'd run, and keep the ones missing with a plan and no veto.
async function scan(anchor) {
  const conn = anchor.connection ?? null;
  let langs;
  try {
    langs = await invoke("lsp_workspace_langs", { root: anchor.path, conn });
  } catch {
    return []; // a host that can't be reached has no servers to install
  }
  const needed = serversForWorkspace(langs?.exts);
  if (!needed.length) return [];
  const names = [...new Set([...needed.map((s) => s.bin), "bun", "brew", "os:macos"])];
  let got;
  try {
    got = conn ? await invoke("lsp_install_probe", { names, conn }) : await probeFresh(names);
  } catch {
    return []; // can't tell what's there, so nothing to plan
  }
  const probed = Object.fromEntries(names.map((n, i) => [n, !!got?.[i]]));
  const skip = skipSet(record(), SESSION, getUiState().lspHintDismissed);
  return planInstalls(needed, (n) => probed[n],
    { hasBrew: probed.brew, hasBun: probed.bun, mac: probed["os:macos"] }, { skip });
}

/// Run `items` in order on the host `conn` names, painting as events come.
async function runQueue(items, conn) {
  const run = `${SESSION}-${++runSeq}`;
  if (lingerTimer) clearTimeout(lingerTimer);
  lingerTimer = null;
  state = nextQueue(EMPTY, { type: "start", items, run });
  saveUiState({ lspAutoInstall: markHandling(record(), items.map((i) => i.server.id), SESSION) });
  announce(`Installing ${items.map((i) => i.server.name).join(", ")}`);
  paint();
  while (state.phase === "running") {
    const step = currentStep(state);
    const ended = new Promise((resolve) => waiters.set(step.id, resolve));
    try {
      await invoke("lsp_install_start", { id: step.id, server: step.server.id, command: step.command, conn });
    } catch (e) {
      waiters.delete(step.id);
      state = nextQueue(state, { type: "failed", id: step.id, code: null, detail: String(e?.message ?? e) });
      paint();
      continue;
    }
    const ev = await ended;
    // A cancel mid-step has already moved the state on; the event is history.
    if (currentStep(state)?.id !== step.id) continue;
    if (ev.state === "done") {
      const found = await probeServer(step.server, conn);
      state = nextQueue(state, { type: "done", id: step.id, found });
    } else {
      state = nextQueue(state, { type: "failed", id: step.id, code: ev.code ?? null, detail: ev.detail ?? null });
    }
    paint();
  }
  finish();
}

function finish() {
  const ids = state.items.map((i) => i.server.id);
  const rec = recordOutcomes(record(), state, { session: SESSION });
  saveUiState({ lspAutoInstall: clearHandling(rec, ids) });
  const t = summaryToast(state);
  toast(t.message, t.kind);
  announce(t.message);
  paint();
  lingerTimer = setTimeout(() => {
    lingerTimer = null;
    if (state.phase === "finished") {
      state = EMPTY;
      paint();
    }
  }, LINGER_MS);
  // The file in front, re-followed: the chip re-probes (the cache is fresh),
  // the warm-up starts its server, and the hint bar sees the binary and goes.
  if (lastPath) updateLspHint(lastPath);
  if (pending) {
    const p = pending;
    pending = null;
    kick(p.anchor, { force: p.force });
  }
}

/// runFor, fire-and-forget: whatever slips past its own catches must not
/// surface as an unhandled rejection from an anchor switch.
function kick(anchor, opts) {
  runFor(anchor, opts).catch((e) => console.error("lsp auto-install failed", e));
}

/// The × : stop the running step, skip the rest. The backend's own "failed"
/// for the killed step arrives later and finds nothing waiting for it.
function cancel() {
  const step = currentStep(state);
  if (!step) return;
  invoke("lsp_install_cancel", { id: step.id }).catch(() => {});
  state = nextQueue(state, { type: "cancel" });
  const resolve = waiters.get(step.id);
  waiters.delete(step.id);
  resolve?.({ state: "failed", code: null, detail: "cancelled" });
  paint();
}

/// Scan `anchor` and run what it needs. `force` (the chip's "Install all")
/// ignores the memo and the setting, not the vetoes.
async function runFor(anchor, { force = false } = {}) {
  if (!anchor?.path) return;
  if (!getSetting("lspEnabled")) return;
  if (!force && !getSetting("lspAutoInstall")) return;
  const key = workspaceKey(anchor);
  if (!force && memo.seen(key)) return;
  memo.mark(key);
  if (state.phase === "running") {
    pending = { anchor, force };
    return;
  }
  const items = await scan(anchor);
  if (state.phase === "running") {
    // Another scan got there first while this one was probing.
    pending = { anchor, force };
    return;
  }
  if (!items.length) {
    if (force) toast("Every language server this workspace needs is installed", "info");
    return;
  }
  await runQueue(items, anchor.connection ?? null);
}

export function initLspAutoInstall() {
  const el = box();
  if (!el) return;
  cancelBtn().addEventListener("click", (e) => {
    e.stopPropagation();
    cancel();
  });
  window.addEventListener("lsp-file", (e) => { lastPath = e.detail?.path ?? null; });
  // The chip menu's "Install all for this workspace".
  window.addEventListener("lsp-install-all", () => kick(activeAnchor(), { force: true }));
  // Every switch, add and remove — and the restore at launch, which is the
  // first emit — lands here; the memo makes it once per workspace.
  onAnchorChange((a) => { kick(a); });
  listen("lsp://install", (ev) => {
    const p = ev.payload ?? {};
    if (!p.id) return;
    if (p.state === "running") {
      state = nextQueue(state, { type: "line", id: p.id, line: p.line ?? null });
      paint();
      return;
    }
    const resolve = waiters.get(p.id);
    waiters.delete(p.id);
    resolve?.(p);
  });
}
