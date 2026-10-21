// Remote ports, the drawing half: notice a port opening on an SSH host,
// forward it, say so, and list every forward in a Ports panel. The rules are
// ports.js's (pure, bun-tested); the scan and the forward are ports.rs's.
//
// Where the signals come from (terminals.js feeds the first two):
//
//   output   a remote shell's bytes, scanned for localhost URLs (printed or
//            OSC 8) — "vite says it's on :5173". A hint forwards that port
//            once the host's listener table confirms it (or at once, on a
//            host with no ss/lsof/netstat to confirm with).
//   Return   typed into a remote shell: something may be starting, so the
//            host's listeners are read every SCAN_MS for LINGER_MS after.
//   busy     a remote shell OSC 133 (or its title) says is running a
//            program keeps the reads going for as long as it runs.
//
// No shell busy, nothing typed lately: no reads at all. A local workspace
// never reads or forwards anything — its ports are already this machine's.
//
// Forwards are the daemon's (ports.rs), shared by every window; this module
// keeps each host's last listener table, which ports existed on the first
// look (the host's furniture, listed but never auto-forwarded) and which the
// user said not to forward. The card's "Ignore" is kept across restarts and
// windows (uistate "portsIgnored", per host): by process name, so a daemon
// that keeps rebinding fresh ports is silenced once, not once per port.
import { invoke, listen } from "./tauri.js";
import { connKey } from "./anchors.js";
import { connLabel } from "./hostPaths.js";
import { openExternal } from "./links.js";
import { toast, toastCard } from "./toast.js";
import { div, el, mkBtn } from "./dom.js";
import { asDialog } from "./a11y.js";
import { getUiState, saveUiState } from "./uistate.js";
import { remoteShells } from "./terminals.js";
import {
  SCAN_MS, parseScan, freshUrlPorts, diffPorts, autoForward, paneBusy, dueHosts,
  localPortOf, rewriteLink, targetHost, portRows, portsSummary, ago,
  ignoreEntry, isIgnored, browserUrl,
} from "./ports.js";

/// How long the "X is listening" card stays up untouched.
const CARD_MS = 15_000;
/// Output kept per shell so a URL split across two frames is still seen.
const TAIL = 160;
/// A hint already acted on isn't acted on again for this long (a dev
/// server reprints its banner on every restart).
const HINT_MS = 10_000;

let forwards = []; // ports_list, kept current by ports://changed
const hosts = new Map(); // hostKey → host state (hostState)
const kicks = new Map(); // hostKey → ms of the last Return / hint
const inFlight = new Set();
const tails = new Map(); // termId → the last TAIL chars of its output
const decoder = new TextDecoder();
let started = false;

function hostState(conn) {
  const key = connKey(conn);
  let h = hosts.get(key);
  if (!h) {
    h = {
      key, conn, label: connLabel(conn), address: null,
      scanned: false, tool: null, listeners: [],
      baseline: new Set(), hinted: new Map(), dismissed: new Set(), stopped: new Set(), closedAt: new Map(),
    };
    hosts.set(key, h);
  }
  return h;
}

const forwardsOf = (key) => forwards.filter((f) => connKey(f.conn) === key);

// --- ignored ---------------------------------------------------------------------

function ignoredMap() {
  const m = getUiState().portsIgnored;
  return m && typeof m === "object" ? m : {};
}

const ignoredOf = (key) => ignoredMap()[key] ?? [];

function setIgnored(key, list) {
  const m = { ...ignoredMap() };
  if (list.length) m[key] = list;
  else delete m[key];
  saveUiState({ portsIgnored: m });
}

/// The card's "Ignore": that process (or port) on that host never forwards
/// or announces itself again. Forwarding it by hand lifts it (unignore).
function ignore(h, l) {
  const entry = ignoreEntry(l);
  const list = ignoredOf(h.key);
  if (!list.includes(entry)) setIgnored(h.key, [...list, entry]);
}

function unignore(h, l) {
  const list = ignoredOf(h.key);
  const next = list.filter((x) => x !== ignoreEntry(l) && x !== `:${l.port}`);
  if (next.length !== list.length) setIgnored(h.key, next);
}

// --- signals in ----------------------------------------------------------------

/// A remote shell printed something. Cheap when it says nothing about
/// localhost: one includes() per frame on the joined tail.
export function noteOutput(termId, conn, bytes) {
  if (!conn) return;
  const tail = tails.get(termId) ?? "";
  const text = tail + decoder.decode(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  tails.set(termId, text.slice(-TAIL));
  if (!/localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]/.test(text)) return;
  // Only URLs this frame completes: one still sitting whole in the tail was
  // acted on (or deliberately not) when it arrived.
  const ports = freshUrlPorts(tail, text.slice(tail.length));
  if (!ports.length) return;
  const h = hostState(conn);
  const now = Date.now();
  let fresh = false;
  for (const port of ports) {
    if (now - (h.hinted.get(port) ?? -Infinity) < HINT_MS) continue;
    h.hinted.set(port, now);
    fresh = true;
  }
  if (!fresh) return;
  kicks.set(h.key, now);
  // No tool to confirm with: the printed URL is all there is to go on.
  if (h.scanned && h.tool === "none") {
    for (const port of ports) maybeForward(h, { port, addr: null, pid: null, process: null, startedBy: null });
  } else {
    scan(h);
  }
}

/// Return in a remote shell: start (or extend) the reads.
export function noteEnter(conn) {
  if (conn) kicks.set(hostState(conn).key, Date.now());
}

/// A shell is gone: drop its output tail.
export function forgetShell(termId) {
  tails.delete(termId);
}

// --- reads -----------------------------------------------------------------------

function tick() {
  const byHost = new Map();
  for (const s of remoteShells()) {
    const key = connKey(s.conn);
    const prev = byHost.get(key);
    const busy = paneBusy(s);
    byHost.set(key, { key, conn: s.conn, busy: (prev?.busy ?? false) || busy });
  }
  for (const h of dueHosts([...byHost.values()], kicks, Date.now(), { inFlight })) scan(hostState(h.conn));
}

async function scan(h) {
  if (inFlight.has(h.key)) return;
  inFlight.add(h.key);
  try {
    applyScan(h, parseScan(await invoke("ports_scan", { conn: h.conn })));
  } catch {
    // The link is down or the host refused the exec; the next tick tries again.
  } finally {
    inFlight.delete(h.key);
  }
}

function applyScan(h, { tool, listeners }) {
  const now = Date.now();
  const first = !h.scanned;
  const { opened } = diffPorts(first ? [] : h.listeners, listeners);
  h.tool = tool;
  h.listeners = listeners;
  h.scanned = true;
  if (first) h.baseline = new Set(listeners.map((l) => l.port));
  const live = new Set(listeners.map((l) => l.port));
  // A forward stopped with ⌫ stays stopped while its listener runs; once
  // the listener is gone, the next one on that port is a new server.
  for (const p of h.stopped) if (!live.has(p)) h.stopped.delete(p);
  for (const f of forwardsOf(h.key)) {
    if (live.has(f.remotePort)) h.closedAt.delete(f.remotePort);
    else if (!h.closedAt.has(f.remotePort)) h.closedAt.set(f.remotePort, now);
  }
  // Hints count while fresh; a listener that showed up for one is acted on
  // below whether it is new to this scan or was already in the baseline.
  const hinted = new Set([...h.hinted].filter(([, t]) => now - t < 60_000).map(([p]) => p));
  const candidates = first ? listeners : [...opened, ...listeners.filter((l) => hinted.has(l.port))];
  for (const l of new Set(candidates)) {
    maybeForward(h, l, hinted);
  }
  renderPanel();
}

function maybeForward(h, l, hinted = new Set([l.port])) {
  const forwarded = new Set(forwardsOf(h.key).map((f) => f.remotePort));
  const dismissed = new Set([...h.dismissed, ...h.stopped]);
  if (!autoForward(l, { baseline: h.baseline, hinted, dismissed, forwarded, ignored: ignoredOf(h.key) })) return;
  h.hinted.delete(l.port); // acted on
  forward(h, l, { announce: true }).catch(() => {});
}

// --- forwarding ------------------------------------------------------------------

/// Forward `l` (a listener, or `{ port }`) on host `h`. With `announce`, a
/// forward this call created puts up the "X is listening" card. Without it
/// the user asked (the panel, a link), which lifts any "don't forward".
async function forward(h, l, { announce = false } = {}) {
  if (!announce) {
    h.dismissed.delete(l.port);
    h.stopped.delete(l.port);
    unignore(h, h.listeners.find((x) => x.port === l.port) ?? l);
  }
  const known = new Set(forwards.map((f) => f.id));
  const f = await invoke("ports_forward", {
    conn: h.conn, remoteHost: targetHost(l.addr), remotePort: l.port, localPort: null,
  });
  if (!forwards.some((x) => x.id === f.id)) forwards = [...forwards, f];
  h.closedAt.delete(l.port);
  renderPanel();
  if (announce && !known.has(f.id)) announceForward(h, l, f);
  return f;
}

/// `dismiss`: never auto-forward that port again this session (the card's
/// "Ignore", next to its lasting entry); `stop`: not while its listener
/// lasts (⌫ in the panel).
async function unforward(f, { dismiss = false, stop = false } = {}) {
  if (dismiss) hostState(f.conn).dismissed.add(f.remotePort);
  if (stop) hostState(f.conn).stopped.add(f.remotePort);
  forwards = forwards.filter((x) => x.id !== f.id);
  renderPanel();
  await invoke("ports_unforward", { id: f.id }).catch(() => {});
}

const localUrl = (f) => `http://localhost:${f.localPort}/`;

/// The host's address (ports_address), looked up once per host.
async function addressOf(h) {
  if (!h.address) h.address = invoke("ports_address", { conn: h.conn }).catch(() => null);
  return h.address;
}

/// "Open": the server at the host's own address when it listens on the
/// network, else the forward on localhost (browserUrl).
async function openInBrowser(f) {
  const h = hostState(f.conn);
  const l = h.listeners.find((x) => x.port === f.remotePort) ?? null;
  openExternal(browserUrl(f, l, await addressOf(h)));
}

/// A link clicked in a terminal. In a remote shell, one at the host's own
/// localhost goes to its forward — made on the spot if there isn't one yet,
/// since the click is the user asking for it. Everything else opens as is.
export async function openTermLink(uri, conn) {
  const port = conn ? localPortOf(uri) : null;
  if (port == null) return openExternal(uri);
  const h = hostState(conn);
  let fw = forwardsOf(h.key);
  if (!fw.some((f) => f.remotePort === port)) {
    try {
      const l = h.listeners.find((x) => x.port === port) ?? { port, addr: null };
      fw = [...fw, await forward(h, l)];
    } catch (e) {
      toast(`Couldn't forward ${h.label}:${port} — ${e}`, "err");
      return;
    }
  }
  openExternal(rewriteLink(uri, fw));
}

// --- the card ----------------------------------------------------------------------

function announceForward(h, l, f) {
  const card = div("ports-card");
  const who = l.process ?? "Something";
  card.appendChild(div("pc-head", `${who} is listening on ${h.label}:${l.port}`));
  const by = l.startedBy;
  const lines = [];
  if (by) lines.push(by.kind === "agent" ? `Started by agent “${by.name}”.` : `Started in ${by.name}.`);
  lines.push(`Forwarded to localhost:${f.localPort}.`);
  card.appendChild(div("pc-body", lines.join(" ")));
  addressOf(h); // so Open doesn't wait on the lookup
  const actions = div("pc-actions");
  let drop = null;
  const done = () => {
    clearTimeout(timer);
    drop?.();
  };
  actions.append(
    mkBtn("Open", "pc-btn primary", () => { done(); openInBrowser(f); }),
    mkBtn("Preview", "pc-btn", () => { done(); openPreview(f, h.label); }),
    mkBtn("Ignore", "pc-btn", () => {
      done();
      ignore(h, l);
      unforward(f, { dismiss: true });
    }),
  );
  card.appendChild(actions);
  ensureStyles();
  drop = toastCard(card);
  const timer = setTimeout(done, CARD_MS);
}

// --- preview -------------------------------------------------------------------------

let closePreview = null;

/// The forwarded page in a frame over the app: a quick look without leaving
/// for the browser. Esc or the backdrop closes it.
export function openPreview(f, label = connLabel(f.conn)) {
  closePreview?.();
  ensureStyles();
  const overlay = div("modal-overlay ports-preview-overlay");
  const panel = div("ports-preview");
  const bar = div("pp-bar");
  const url = localUrl(f);
  bar.append(
    el("span", "pp-title", `${label}:${f.remotePort}`),
    el("span", "pp-url", `→ ${url}`),
    mkBtn("Reload", "pc-btn", () => { frame.src = url; }),
    mkBtn("Open in browser", "pc-btn", () => openInBrowser(f)),
    mkBtn("×", "pp-close", () => closePreview()),
  );
  const frame = document.createElement("iframe");
  frame.className = "pp-frame";
  frame.src = url;
  panel.append(bar, frame);
  overlay.appendChild(panel);
  const onKey = (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    closePreview();
  };
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) closePreview(); });
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(overlay);
  const release = asDialog(overlay, panel);
  closePreview = () => {
    document.removeEventListener("keydown", onKey, true);
    release?.();
    overlay.remove();
    closePreview = null;
  };
}

// --- the panel ---------------------------------------------------------------------------

let panelEl = null; // the overlay, while open
let listEl, footEl;
let rows = [];
let sel = 0;

export const portsPanelOpen = () => !!panelEl;

export function closePortsPanel() {
  if (!panelEl) return;
  document.removeEventListener("keydown", onPanelKey, true);
  panelEl.release?.();
  panelEl.remove();
  panelEl = null;
}

/// Open the Ports panel (or re-focus it). Keyboard: ↑↓ pick a row, ⏎ opens
/// a forward or forwards a listener, ⌫ stops / forgets a forward, ⎋ closes.
export function openPortsPanel() {
  ensureStyles();
  if (panelEl) {
    panelEl.querySelector(".ports-panel").focus();
    return;
  }
  const overlay = div("modal-overlay qopen-overlay ports-overlay");
  const panel = div("qopen ports-panel");
  panel.tabIndex = -1;
  panel.setAttribute("aria-label", "Ports");
  const head = div("ports-head");
  head.append(el("span", "ports-title", "Ports"),
    el("span", "ports-sub", "remote servers' listeners, forwarded over the connection each already has"));
  const cols = div("ports-row ports-cols");
  for (const c of ["Remote", "Local", "Process", "Started by", "Host", ""]) cols.appendChild(el("span", null, c));
  listEl = div("ports-list");
  listEl.setAttribute("role", "listbox");
  footEl = div("qopen-foot");
  panel.append(head, cols, listEl, footEl);
  overlay.appendChild(panel);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) closePortsPanel(); });
  document.addEventListener("keydown", onPanelKey, true);
  document.body.appendChild(overlay);
  overlay.release = asDialog(overlay, panel);
  panelEl = overlay;
  sel = 0;
  renderPanel();
  panel.focus();
  // Fresh on open: every host a shell is on, read now rather than at the
  // next busy tick.
  for (const s of remoteShells()) scan(hostState(s.conn));
}

function onPanelKey(e) {
  if (!panelEl) return;
  const r = rows[sel];
  if (e.key === "Escape") closePortsPanel();
  else if (e.key === "ArrowDown") sel = Math.min(rows.length - 1, sel + 1);
  else if (e.key === "ArrowUp") sel = Math.max(0, sel - 1);
  else if (e.key === "Enter" && r) primary(r);
  else if ((e.key === "Backspace" || e.key === "Delete") && r?.forward) unforward(r.forward, { stop: true });
  else return;
  e.preventDefault();
  e.stopPropagation();
  renderPanel();
}

function primary(r) {
  if (r.state === "available") {
    forward(hostState(hostOf(r)), r.listener).catch((e) => toast(`Couldn't forward ${r.host}:${r.remotePort} — ${e}`, "err"));
  } else if (r.state === "forwarded") {
    openInBrowser(r.forward);
  } else {
    unforward(r.forward);
  }
}

const hostOf = (r) => hosts.get(r.hostKey).conn;

function renderPanel() {
  if (!panelEl) return;
  const now = Date.now();
  rows = portRows(forwards, hosts, connKey, now);
  sel = Math.max(0, Math.min(sel, rows.length - 1));
  listEl.textContent = "";
  if (!rows.length) {
    listEl.appendChild(div("qopen-empty",
      "Nothing yet. While a command runs in a shell on a remote server, its new listeners show up here, forwarded to this machine."));
  }
  rows.forEach((r, i) => {
    const row = div(`ports-row ports-item${i === sel ? " sel" : ""}${r.state === "closed" ? " closed" : ""}`);
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(i === sel));
    const local = r.state === "available"
      ? el("span", "pr-dim", isIgnored(r.listener, ignoredOf(r.hostKey)) ? "ignored" : "not forwarded")
      : r.state === "closed" ? el("span", "pr-dim", `closed ${ago(r.since, now)}`)
      : el("span", "pr-local", `localhost:${r.localPort}`);
    const proc = el("span", "pr-proc");
    if (r.process) proc.append(r.process);
    if (r.pid != null) proc.appendChild(el("span", "pr-dim", ` pid ${r.pid}`));
    const label = r.state === "available" ? "Forward" : r.state === "closed" ? "Forget" : "Open";
    const btn = mkBtn(label, `pc-btn${r.state === "forwarded" ? " primary" : ""}`, (e) => {
      e.stopPropagation();
      primary(r);
    });
    row.append(el("span", "pr-remote", `:${r.remotePort}`), local, proc,
      el("span", r.owner?.startsWith("agent") ? "pr-agent" : "pr-dim", r.owner ?? "—"),
      el("span", "pr-host", r.host), btn);
    row.addEventListener("mousedown", (e) => {
      if (e.target === btn) return;
      sel = i;
      renderPanel();
    });
    listEl.appendChild(row);
  });
  footEl.textContent = "";
  for (const [k, label] of [["↑↓", "pick"], ["⏎", "open / forward"], ["⌫", "stop forwarding"], ["esc", "close"]]) {
    const s = el("span");
    s.appendChild(el("b", null, k));
    s.append(` ${label}`);
    footEl.appendChild(s);
  }
  footEl.appendChild(el("span", "qf-note", portsSummary(rows)));
}

// --- boot ---------------------------------------------------------------------------------

export function initPorts() {
  if (started) return;
  started = true;
  window.addEventListener("ports-open", () => openPortsPanel());
  listen("ports://changed", (e) => {
    forwards = e.payload?.forwards ?? [];
    renderPanel();
  });
  invoke("ports_list").then((list) => {
    forwards = list ?? [];
    renderPanel();
  }).catch(() => {});
  setInterval(tick, SCAN_MS);
}

// --- styles --------------------------------------------------------------------------------
// Module-owned, like newAgent.js's (index.html is coordinator-owned):
// the card, the panel's six-column grid, and the preview frame. Everything
// .qopen already provides (the panel shell, the footer) is reused.
const CSS = `
.ports-card{border-left-color:var(--ctp-teal);min-width:17.5rem;max-width:24rem}
.ports-card .pc-head{color:var(--text);font-size:0.75rem;font-weight:600}
.ports-card .pc-body{margin-top:0.1875rem;color:var(--subtext)}
.ports-card .pc-actions{display:flex;flex-wrap:wrap;gap:0.375rem;margin-top:0.5rem}
.pc-btn{border:0;cursor:pointer;font:0.6875rem var(--font-ui);padding:0.1875rem 0.5rem;
  border-radius:0.3125rem;background:var(--bg-alt);color:var(--text-alt)}
.pc-btn:hover{color:var(--accent)}
.pc-btn.primary{background:var(--accent);color:var(--bg)}
.pc-btn.primary:hover{color:var(--bg);filter:brightness(1.08)}
.ports-panel{width:min(52rem,92vw)}
.ports-panel:focus{outline:none}
.ports-head{display:flex;align-items:baseline;gap:0.625rem;padding:0.625rem 0.875rem 0.375rem}
.ports-title{font-size:0.8125rem;font-weight:600;color:var(--text)}
.ports-sub{font-size:0.625rem;color:var(--subtext)}
.ports-row{display:grid;grid-template-columns:4.5rem 8.5rem minmax(0,1fr) 8.5rem 7.5rem 4.5rem;
  gap:0.625rem;align-items:center;padding:0.3125rem 0.875rem;font-size:0.6875rem}
.ports-row>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ports-cols{font-size:0.5625rem;letter-spacing:0.04em;text-transform:uppercase;
  color:var(--ctp-overlay2);border-bottom:1px solid var(--border)}
.ports-list{max-height:46vh;overflow-y:auto;padding:0.25rem 0}
.ports-item{cursor:default;color:var(--text-alt)}
.ports-item.sel{background:var(--surface)}
.ports-item:hover{background:var(--bg)}
.ports-item.closed{opacity:0.6}
.ports-item .pr-remote{font-family:var(--font-mono);color:var(--ctp-peach)}
.ports-item .pr-local{font-family:var(--font-mono);color:var(--ctp-green)}
.ports-item .pr-agent{color:var(--ctp-mauve)}
.ports-item .pr-dim{color:var(--subtext)}
.ports-item .pr-host{color:var(--subtext)}
.ports-item .pc-btn{justify-self:end}
.ports-preview-overlay{align-items:stretch;padding:4vh 4vw}
.ports-preview{flex:1;display:flex;flex-direction:column;background:var(--bg-alt);
  border:1px solid var(--border);border-radius:0.625rem;overflow:hidden}
html:not(.mobile):not([data-glass="solid"]) .ports-preview{background:var(--glass-menu-bg);
  -webkit-backdrop-filter:var(--glass-filter-menu);backdrop-filter:var(--glass-filter-menu)}
.pp-bar{display:flex;align-items:center;gap:0.5rem;padding:0.375rem 0.625rem;
  border-bottom:1px solid var(--border);font-size:0.6875rem}
.pp-title{color:var(--text);font-weight:600}
.pp-url{flex:1;min-width:0;color:var(--subtext);font-family:var(--font-mono);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pp-close{border:0;background:none;cursor:pointer;color:var(--subtext);font-size:0.875rem}
.pp-close:hover{color:var(--text)}
.pp-frame{flex:1;border:0;background:var(--ctp-base)}
`;

/// Exported for the Shell sessions panel (shellSessionsUi.js), which wears
/// the same header, list and buttons.
export function ensurePortsStyles() {
  ensureStyles();
}

function ensureStyles() {
  if (document.getElementById("ports-style")) return;
  const s = document.createElement("style");
  s.id = "ports-style";
  s.textContent = CSS;
  document.head.appendChild(s);
}
