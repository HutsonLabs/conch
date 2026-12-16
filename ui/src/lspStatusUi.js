// The language-server chip in the status bar (#status-lsp, after the git
// readout), and the one-click install behind it. The rules are lspStatus.js
// — what the chip says for each state, how the backend's events fold into
// one, which shell steps install a server; this file is the DOM, the event
// wiring, and the terminal.
//
// What the chip is for: with nothing on screen, a completion that never comes
// looks the same whether no server is installed, one is still coming up, or
// it crashed a minute ago. The chip is the word that separates those, and its
// click is the fix for each — install, restart, or read the command.
//
// How it learns which file is in front: lsp.js's updateLspHint / hideLspHint
// are the editor's calls on every open, switch and close, and they dispatch
// an `lsp-file` window event on the way. Following that costs editor.js
// nothing. State per launch key (command@root) is kept here across tab
// switches, seeded by `lsp_status` the first time a key is seen and driven by
// `lsp://status` events after; an install in flight is kept per server,
// since a missing server has no launch key yet.
//
// Servers are started on open, not on the first request: that is what lets
// the chip show one coming up as the file appears (and makes the first
// completion find it warm). A server that failed is not restarted on the next
// open — its record says so, and the chip offers Restart instead — so a
// server that can't start doesn't respawn per tab switch.
//
// A remote (ssh) workspace's server runs on the host — lsp.rs spawns it over
// the connection — so the chip follows a remote file exactly as a local one:
// the probes ask the host, the key carries the host (launchKey), the events
// arrive under that key, and the tooltip says which machine. The one thing
// the chip does differently for it is nothing.
//
// The install runs where the user can watch it, on the file's own host: a
// new terminal tab there, or the focused shell on that host when a new tab
// can't be had. Then the probe is polled every 3s for up to 10 minutes; when
// the binary appears the file is re-followed, which starts the server and
// hides the hint bar. Nothing about the install is persisted beyond the hint
// bar's own dismissal record.
//
// Since the auto-installer (lspAutoInstallUi.js) this click path is the
// fallback, not the flow: a workspace's missing servers are installed on
// open, with the progress in the titlebar. The menu keeps "Install <server>"
// for one server by hand and adds "Install all for this workspace", which
// runs the auto-installer's queue (an `lsp-install-all` window event, so the
// dependency runs one way).
import { invoke, listen } from "./tauri.js";
import { getSetting, setSettings, onSettingsChange } from "./settings.js";
import { activePath, activeConn, connLabel } from "./anchors.js";
import { showMenuBelow } from "./menu.js";
import { announce } from "./a11y.js";
import { toast } from "./toast.js";
import { activeShells, runCommandInShell, runInNewTab } from "./terminals.js";
import { terminalForFile } from "./editorTerminal.js";
import { editorContext, focusEditor } from "./editor.js";
import { toggleLintPanel } from "./lspLint.js";
import { probe, probeFresh, clearFailure, showLspHint, updateLspHint } from "./lsp.js";
import {
  SERVERS, IDLE, extOf, serverForExt, rootFor, launchFor, launchKey, runnable,
  statusFor, nextState, spinnerDue, installPlan, installCommand, pollUntil, statusMenu,
} from "./lspStatus.js";

const POLL_EVERY_MS = 3000;
const POLL_MAX_MS = 10 * 60 * 1000;

const chip = () => document.getElementById("status-lsp");
const textEl = () => document.getElementById("status-lsp-text");
const spinEl = () => document.getElementById("status-lsp-spin");

const states = new Map(); // launch key -> reducer state
const installs = new Map(); // server id -> reducer state while an install runs
let current = null; // the file in front: { path, ext, server, root, cmd, key, probe, plan }
let lastPath = null; // the path the last lsp-file named (current is null while resolving)
let seq = 0; // bumps per lsp-file; a slow resolve for a file no longer in front is dropped
let status = null; // the last statusFor result painted
let paintedKey = null; // the key `status` was about, so a tab switch isn't announced as a transition
let kindSince = 0; // when the painted kind began, for the 1s spinner rule
let spinTimer = null;

const showTerminal = () =>
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));

/// The reducer state to paint for the file in front: an install in flight
/// outranks the launch key's own state (there may not be a key yet).
function serverStateFor(ctx) {
  if (!ctx?.server) return null;
  const inst = installs.get(ctx.server.id);
  if (inst?.phase === "installing") return inst;
  return ctx.key ? (states.get(ctx.key) ?? IDLE) : (inst ?? null);
}

function paint() {
  const el = chip();
  if (!el) return;
  const enabled = getSetting("lspEnabled");
  const next = statusFor({
    path: current?.path ?? null,
    probe: current?.probe,
    serverState: serverStateFor(current),
    enabled,
    remote: current?.conn?.host ? connLabel(current.conn) : null,
  });
  const key = current?.key ?? current?.server?.id ?? null;
  if (next.kind !== status?.kind || key !== paintedKey) {
    kindSince = Date.now();
    // A real transition of the same server is worth saying out loud; the same
    // words after a tab switch are not.
    if (key === paintedKey && (next.kind === "ready" || next.kind === "failed")) {
      announce(next.label);
    }
  }
  status = next;
  paintedKey = key;
  el.hidden = next.kind === "none";
  el.dataset.kind = next.kind;
  el.title = next.title;
  el.setAttribute("aria-label", `Language server: ${next.label || "none"}`);
  textEl().textContent = next.label;
  paintSpinner(next.kind);
}

/// The spinner is for waits the user can feel. It appears a second into a
/// start or install, not at once: most starts are done well inside that, and
/// a glyph that flashes on every tab switch would be noise, not status.
function paintSpinner(kind) {
  if (spinTimer) clearTimeout(spinTimer);
  spinTimer = null;
  const spin = spinEl();
  const due = spinnerDue(kind, Date.now() - kindSince);
  spin.hidden = !due;
  if (!due && spinnerDue(kind, 1000)) {
    spinTimer = setTimeout(() => {
      spinTimer = null;
      if (status?.kind === kind) spin.hidden = false;
    }, 1000 - (Date.now() - kindSince));
  }
}

/// Follow the file the editor just put in front: resolve its server, launch
/// command and key, seed the key's state from the backend, paint — and start
/// the server if it has never been started.
async function follow(path) {
  const token = ++seq;
  lastPath = path;
  if (!path) {
    current = null;
    paint();
    return;
  }
  const ext = extOf(path);
  const server = serverForExt(ext);
  const enabled = getSetting("lspEnabled");
  // The file's host: where its server runs, what the probes ask, and part
  // of its key. null is this machine.
  const conn = activeConn();
  let probed = {};
  let cmd = null;
  let key = null;
  let plan = [];
  const root = rootFor(path, activePath());
  if (server && enabled) {
    const [hasBin, hasBun, hasBrew, mac] = await probe([server.bin, "bun", "brew", "os:macos"], conn);
    if (token !== seq) return;
    probed = { [server.bin]: hasBin, bun: hasBun };
    cmd = launchFor(server, ext, { hasBin, hasBun });
    plan = installPlan(server, { hasBrew, hasBun, mac });
    if (cmd) {
      key = launchKey(cmd, root, conn);
      if (!states.has(key)) {
        const rec = await invoke("lsp_status", { root, cmd, conn }).catch(() => null);
        if (token !== seq) return;
        states.set(key, nextState(null, rec ? { type: "status", ...rec } : null));
      }
    }
  }
  current = { path, ext, server, root, cmd, key, conn, plan, probe: (n) => probed[n] };
  paint();
  const st = key ? states.get(key) : null;
  const installing = installs.get(server?.id)?.phase === "installing";
  if (cmd && (st.phase === "idle" || st.phase === "exited") && !installing) start(current);
}

/// Spawn + handshake, ahead of any request. The transitions arrive as
/// events; the invoke's own error is the same story told twice.
function start(ctx) {
  invoke("lsp_start", { root: ctx.root, cmd: ctx.cmd, conn: ctx.conn }).catch(() => {});
}

async function restart(ctx) {
  if (!ctx?.cmd) return;
  clearFailure(ctx.key); // requests should reach the new server at once
  states.set(ctx.key, nextState(states.get(ctx.key), { type: "restart" }));
  paint();
  await invoke("lsp_restart", { root: ctx.root, cmd: ctx.cmd, conn: ctx.conn }).catch(() => {});
}

/// Run the install plan in a terminal, then wait for the binary. `server`
/// is the table entry; `path` the file that wanted it (re-followed on
/// success so its server starts).
async function install(server, path) {
  if (!server || installs.get(server.id)?.phase === "installing") return;
  // The file's host is where the server has to land, so the plan is drawn
  // from — and run on, and polled on — that host.
  const conn = activeConn();
  const [hasBrew, hasBun, mac] = await probeFresh(["brew", "bun", "os:macos"], conn);
  const plan = installPlan(server, { hasBrew, hasBun, mac });
  if (!plan.length) {
    // Nothing to run means either bun already runs it, or there is no
    // install this app can do on that host (sourcekit-lsp off a Mac comes
    // only with a Swift toolchain).
    return server.bunLaunch && hasBun
      ? toast(`${server.name} needs nothing installed — bun runs it`, "info")
      : toast(`${server.name} can't be installed automatically on this host — ${
        server.id === "swift" ? "it comes with the Swift toolchain (swift.org/install)" : "install it with the system's package manager"}`, "info");
  }
  const cmd = installCommand(plan);

  // A tab of its own (on the active workspace, which is the file's host), so
  // the output has a place and the user's own shell stays theirs; the
  // focused shell on that host when a new tab can't be had (the shell cap).
  let ran = await runInNewTab(cmd, { quiet: true });
  if (!ran) {
    const shell = terminalForFile(conn, activeShells());
    if (shell) {
      showTerminal();
      await runCommandInShell(shell.termId, cmd);
      ran = true;
    }
  }
  if (!ran) return toast("No terminal on this workspace's host to install in", "err");

  installs.set(server.id, nextState(IDLE, { type: "install" }));
  paint();
  const found = await pollUntil(async () => {
    const [hasBin, hasBunNow] = await probeFresh([server.bin, "bun"], conn);
    const ok = runnable(server, { hasBin, hasBun: hasBunNow });
    installs.set(server.id, nextState(installs.get(server.id), { type: "probe", found: ok }));
    return ok;
  }, { every: POLL_EVERY_MS, max: POLL_MAX_MS });
  if (!found) {
    installs.set(server.id, nextState(installs.get(server.id), { type: "install-timeout" }));
    paint();
    toast(`${server.name} hasn't appeared after 10 minutes — the chip's menu can try again`, "info");
    return;
  }
  installs.delete(server.id);
  toast(`${server.name} installed`, "ok");
  // Re-follow the file in front: its command now resolves, the warm-up
  // starts the server, and the hint bar sees the binary and goes away.
  if (lastPath && extOf(lastPath) && serverForExt(extOf(lastPath))?.id === server.id) {
    updateLspHint(lastPath);
  } else if (path) {
    // The user moved on; still worth waking the server for when they return.
    follow(path);
  }
}

function openProblems() {
  const view = editorContext()?.view;
  if (!view) return toast("Open a text file first — Problems lists its diagnostics", "info");
  focusEditor();
  toggleLintPanel(view);
}

function onChipClick(ev) {
  const enabled = getSetting("lspEnabled");
  const installable = !!current?.plan?.length && installs.get(current.server?.id)?.phase !== "installing";
  const rows = statusMenu(status, { enabled, installable, workspace: !!activePath() });
  const run = {
    install: () => install(current?.server, current?.path),
    // The auto-installer's queue, by hand (lspAutoInstallUi.js listens).
    "install-all": () => window.dispatchEvent(new CustomEvent("lsp-install-all")),
    restart: () => restart(current),
    "show-command": () => { if (lastPath) showLspHint(lastPath); },
    toggle: () => setSettings({ lspEnabled: !enabled }),
    problems: openProblems,
  };
  showMenuBelow(ev, chip(), rows.map((r) => ({ label: r.label, run: run[r.id] })));
}

export function initLspStatus() {
  const el = chip();
  if (!el) return;
  el.addEventListener("click", onChipClick);

  window.addEventListener("lsp-file", (e) => follow(e.detail?.path ?? null));
  window.addEventListener("lsp-install", (e) => {
    const server = SERVERS.find((s) => s.id === e.detail?.serverId);
    install(server, e.detail?.path ?? lastPath);
  });

  // The backend's word on every transition, for every key — the one in front
  // repaints, the rest wait in the map for their tab to come forward.
  listen("lsp://status", (ev) => {
    const { key, state, detail } = ev.payload ?? {};
    if (!key) return;
    states.set(key, nextState(states.get(key), { type: "status", state, detail }));
    if (current?.key === key) paint();
  });

  // Toggling servers re-resolves the file in front: enabling should probe and
  // start, disabling should say "servers off" — and the hint bar follows.
  onSettingsChange((changed) => {
    if ("lspEnabled" in changed) {
      if (lastPath) updateLspHint(lastPath);
      else paint();
    }
  });
}
