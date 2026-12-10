// Remote workspace UI: the DOM side of the pure remote modules
// (remoteStatus / remoteIncident / connectStages / remoteBackup / remoteSave;
// docs/plans/remote-server.md "Failure handling and forgiveness", T5.7, T8.2).
//
// One store per page holds where every remote workspace stands; the titlebar
// chip, the incident details, the editor's save policy and the connection
// dialog's stage list all read it, so they can never disagree about a host.
// This module owns the singletons (store, backup store, saver), feeds the
// store from the backend's remote:// events, and draws the incident details
// into the titlebar's server menu (incidentSections) — opened from the
// server chip, which already says the workspace is down. The toast corner
// gets one line per outage, and only once reconnecting gives up.
//
// Settings and the terminal are injected by initRemoteUi (main.js): both of
// those modules import half the app, and the editor imports this one.
import { invoke, listen } from "./tauri.js";
import { activeConn, allAnchors, onAnchorChange, setActiveAnchor, placeLabel } from "./anchors.js";
import { notify, setNotifyCovered } from "./toast.js";
import { announce } from "./a11y.js";
import { copyText } from "./clipboard.js";
import { div, el, mkBtn } from "./dom.js";
import {
  createRemoteStatus,
  bindRemoteEvents,
  hydrate,
  refreshWorkspace,
  remoteKey,
  savesDeferred,
  timeoutNotice,
} from "./remoteStatus.js";
import {
  createIncidentBoard,
  incidentMessage,
  restartNote,
  runRemedy,
  syncServerDir,
  REMEDY_LABELS,
} from "./remoteIncident.js";
import { stageRows } from "./connectStages.js";
import { createBackupStore } from "./remoteBackup.js";
import { createRemoteSaver } from "./remoteSave.js";

/// Where every remote workspace stands (remoteStatus.js).
export const remoteStatus = createRemoteStatus();

/// Unsaved remote buffers, kept in localStorage so an app restart finds them.
export const remoteBackups = createBackupStore(window.localStorage);

/// The editor's remote save flow: base-hash saves, conflicts, offline saves.
export const remoteSaver = createRemoteSaver({
  invoke,
  backups: remoteBackups,
  isOffline: (conn) => savesDeferred(remoteStatus.get(conn)),
});

const incidents = createIncidentBoard();
const wedged = new Map(); // key -> the "server isn't answering" notice
const incidentSubs = new Set();
let remedies = null; // remedyFx, once initRemoteUi has run
const lastState = new Map(); // key -> the state before the latest event
const stagesSeen = new Map(); // key -> connect statuses reported, in order
const reconnectSubs = new Set();

/// The descriptor behind a store key: the workspace's own when one is open on
/// it (it carries what the backend needs verbatim), else rebuilt from the key.
export function connFromKey(key) {
  const anchored = allAnchors().find((a) => a.connection && remoteKey(a.connection) === key);
  if (anchored) return anchored.connection;
  const m = /^(.*)@(.*):(\d+)$/.exec(key);
  if (!m) return { host: key };
  const port = Number(m[3]);
  return { host: m[2], ...(m[1] ? { user: m[1] } : {}), ...(port ? { port } : {}) };
}

/// How a message names the host: the name this device gave it, else the
/// bare host name (the headline reads "…on Build box" or "…on build-box",
/// not "…on dev@build-box:22"). anchors.js placeLabel.
export function hostName(conn) {
  return placeLabel(conn);
}

/// Run `fn()` whenever a workspace comes back (connected after being
/// reconnecting or disconnected, however many connect stages it walked on
/// the way up): the editor re-checks its unsaved buffers against the host.
export function onRemoteReconnected(fn) {
  reconnectSubs.add(fn);
  return () => reconnectSubs.delete(fn);
}

/// What the connection dialog's stage list is drawn from: the statuses the
/// latest connect reported, its error, and whether it finished.
export function connectProgress(conn) {
  const key = remoteKey(conn);
  const entry = remoteStatus.get(conn);
  return {
    seen: stagesSeen.get(key) ?? [],
    error: entry?.state === "disconnected" ? entry.error : null,
    done: entry?.state === "connected",
  };
}

/// Paint the stage list for `conn` into `host` and keep it live until the
/// returned function is called. Nothing is drawn for a workspace the backend
/// never reported a connect for (a legacy path, or a page loaded after it).
///
/// `alt`, when given, is another spelling of the same host whose connect is
/// shown while `conn` has none: the connect dialog's fields as typed (an
/// ~/.ssh/config alias, no port) key a different entry than the host the
/// probe resolved them to, and an earlier workspace may be on either.
export function mountConnectStages(host, conn, alt = null) {
  const keys = new Set([remoteKey(conn), alt && remoteKey(alt)].filter(Boolean));
  const reported = (p) => p.seen.length || p.error || p.done;
  const paint = () => {
    let progress = connectProgress(conn);
    if (!reported(progress) && alt) progress = connectProgress(alt);
    host.replaceChildren();
    if (!reported(progress)) return;
    const list = el("ol", "connect-stages");
    list.setAttribute("aria-label", "Connection stages");
    for (const row of stageRows(progress.seen, progress)) {
      const item = el("li", `connect-stage ${row.state}`, row.label);
      item.dataset.state = row.state;
      list.appendChild(item);
    }
    host.appendChild(list);
  };
  paint();
  return remoteStatus.subscribe((k) => {
    if (keys.has(k)) paint();
  });
}

/// The remedy runner's effects, bound to this page.
function remedyFx(opts) {
  return {
    invoke,
    copy: copyText,
    openSettings: opts.openSettings,
    // The daemon's log opens as a read-only-in-spirit editor tab (a scratch
    // file), where it can be searched and copied: the panic text a Bug
    // incident points at.
    showLog: (text, conn) => opts.showText(`hut-server log ${hostName(conn)}`, "log", text),
    serverDir: opts.serverDir,
    // The terminal opens in the workspace the incident is about: switch to it
    // first when it isn't the one on screen.
    openTerminal: async (conn) => {
      const key = remoteKey(conn);
      const anchor = allAnchors().find((a) => a.connection && remoteKey(a.connection) === key);
      if (anchor && remoteKey(activeConn()) !== key) {
        setActiveAnchor(anchor.id);
        await new Promise((r) => setTimeout(r, 0)); // let the switch land
      }
      opts.openTerminal();
    },
  };
}

/// Run `fn()` whenever the incident details change (one opens, updates or
/// heals, or a server stops answering): anchors.js redraws the server menu.
export function onIncidentsChange(fn) {
  incidentSubs.add(fn);
  return () => incidentSubs.delete(fn);
}

const incidentsChanged = () => { for (const fn of incidentSubs) fn(); };

/// Whether `conn`'s server is up but not answering (WEDGED_TIMEOUTS requests
/// in a row timed out), until its state next changes or it's restarted: the
/// chip says "Not answering" (serverUi.js serverState).
export const isWedged = (conn) => wedged.has(remoteKey(conn));

/// What the server menu shows for `key`: `{ headline, detail, tried,
/// actions }` (remoteIncident.js incidentMessage), or null when nothing is
/// wrong there.
export function incidentFor(key) {
  const conn = connFromKey(key);
  const error = incidents.current(key);
  if (error) return incidentMessage(error, { host: hostName(conn) });
  if (!wedged.has(key)) return null;
  return {
    headline: `term.hut's server on ${hostName(conn)} isn't answering`,
    detail: wedged.get(key),
    tried: null,
    actions: ["restart_server", "show_server_log", "copy_diagnostics"].map((remedy) => ({ remedy, label: REMEDY_LABELS[remedy] })),
  };
}

/// The detail is the backend's own words (a path, an exit status, stderr):
/// past three lines it's folded, with a toggle to read the rest.
const DETAIL_FOLD = 3;

/// The incident details for the server menu, one block per workspace with
/// something wrong — the selected server's first: the headline, the detail
/// (folded past three lines), what was tried (collapsed) and the remedies.
/// The remedy buttons are menu items: a click runs it and the menu closes.
export function incidentSections(selectedKey) {
  const keys = new Set([...lastState.keys(), ...wedged.keys()]);
  const order = [...keys].filter((k) => incidentFor(k))
    .sort((a, b) => (b === selectedKey) - (a === selectedKey));
  return order.map((key) => incidentSection(key));
}

function incidentSection(key) {
  const conn = connFromKey(key);
  const msg = incidentFor(key);
  const box = div("srv-incident");
  box.dataset.location = key;
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", msg.headline);
  box.appendChild(div("si-headline", msg.headline));
  if (msg.detail) {
    const detail = div("si-detail folded", msg.detail);
    box.appendChild(detail);
    if (msg.detail.split("\n").length > DETAIL_FOLD || msg.detail.length > 160) {
      const more = mkBtn("Show more", "si-more", (e) => {
        e.stopPropagation();
        const folded = detail.classList.toggle("folded");
        more.textContent = folded ? "Show more" : "Show less";
        more.setAttribute("aria-expanded", String(!folded));
      });
      more.setAttribute("aria-expanded", "false");
      box.appendChild(more);
    }
  }
  if (msg.tried) {
    const tried = el("details", "si-tried");
    tried.open = !msg.tried.collapsed;
    tried.appendChild(el("summary", null, msg.tried.summary));
    const list = el("ol");
    for (const item of msg.tried.items) list.appendChild(el("li", null, item));
    tried.appendChild(list);
    box.appendChild(tried);
  }
  const actions = div("si-actions");
  for (const [i, { remedy, label }] of msg.actions.entries()) {
    const b = mkBtn(label, i === 0 ? "si-btn primary" : "si-btn", () => runIncidentRemedy(conn, remedy));
    b.setAttribute("role", "menuitem");
    b.tabIndex = -1;
    actions.appendChild(b);
  }
  box.appendChild(actions);
  return box;
}

/// A remedy from the server menu. What it says back is keyed per workspace
/// ("remote:" keys are never held back by covers below: they *are* the
/// incident's own news).
async function runIncidentRemedy(conn, remedy) {
  const key = remoteKey(conn);
  try {
    await runRemedy(remedies, conn, remedy);
    if (remedy === "copy_diagnostics" || remedy === "copy_install_command") {
      notify({ cat: "done", key: `remote:copied:${key}`,
        text: remedy === "copy_diagnostics" ? "Diagnostics copied" : "Install command copied" });
    }
    if (remedy === "restart_server" && wedged.delete(key)) incidentsChanged();
  } catch (e) {
    notify({ cat: "error", key: `remote:remedy:${key}`, text: `${REMEDY_LABELS[remedy]} didn't work: ${e}` });
  }
}

/// Open the titlebar's server menu, where the details are (titlebar.js).
const showDetails = () => window.dispatchEvent(new CustomEvent("server-menu-open"));

/// A request to `key`'s server timed out (`remote://timeout`). The first of
/// a run is a connection note naming the request (it may still finish — the
/// bell keeps it; it pops up only with Settings ▸ Notifications ▸
/// Connection on); the run reaching WEDGED_TIMEOUTS puts "Not answering" on
/// the chip and Restart server in its menu, since the link looks fine (no
/// incident would ever come up for it) and Retry would resume the same stuck
/// daemon — with one line saying so. It clears when the workspace's state
/// next changes (the restart under way) or Restart server is run.
function onTimeout(key, p) {
  const conn = connFromKey(key);
  const notice = timeoutNotice(p, hostName(conn));
  if (!notice) return;
  if (!notice.wedged) {
    notify({ cat: "connection", key: `remote:timeout:${key}`, kind: "info", text: notice.text });
    return;
  }
  wedged.set(key, notice.text);
  incidentsChanged();
  // onScreen: "Not answering" is on the chip (Minimal notifications drops it).
  notify({ cat: "error", key: `remote:wedged:${key}`, ms: 4000, action: showDetails, onScreen: true,
    text: `term.hut's server on ${hostName(conn)} isn't answering — click for details` });
}

/// One store change → the connect stages, the incident details and the
/// reconnect hook (remoteIncident.js createIncidentBoard decides).
function onChange(key, entry) {
  const prev = lastState.get(key);
  lastState.set(key, entry.state);
  let changed = prev !== entry.state && wedged.delete(key);
  if (entry.state === "connecting") {
    const seen = prev === "connecting" ? stagesSeen.get(key) ?? [] : [];
    if (entry.status) seen.push(entry.status);
    stagesSeen.set(key, seen);
  }
  const { card, reconnected } = incidents.change(key, entry);
  if (card) changed = true;
  // Reconnecting gave up: one line per outage, pointing at the details.
  if (card === "new") {
    const host = hostName(connFromKey(key));
    announce(incidentFor(key)?.headline ?? `Lost connection to ${host}`, true);
    // onScreen: the chip shows the outage (Minimal notifications drops it).
    notify({ cat: "error", key: `remote:lost:${key}`, ms: 4000, action: showDetails, onScreen: true,
      text: `Lost connection to ${host} — click for details` });
  }
  if (changed) incidentsChanged();
  if (reconnected) {
    const conn = connFromKey(key);
    for (const fn of reconnectSubs) fn(conn);
  }
}

/// Wire the store to the backend and the incident details to the store.
/// `opts`: `{ openTerminal(), openSettings(pane), showText(title, ext, text),
/// serverDir(),
/// onServerDirChange(fn), relistTree(), gitWatches() }` — `serverDir` and
/// `onServerDirChange` read and follow the `remote.server_dir` setting, which
/// the backend is kept told of for every install (syncServerDir) and every
/// remedy carries; the last two are what a `remote://refresh` re-reads (the
/// file tree's listed directories, relisted in place so the selection, a
/// pending cut or copy and the filter survive, and the git status watches as
/// `[{root, conn}]`).
export function initRemoteUi(opts) {
  syncServerDir({ invoke, serverDir: opts.serverDir, onChange: opts.onServerDirChange });
  remedies = remedyFx(opts);
  remoteStatus.subscribe(onChange);
  remoteStatus.onTimeout(onTimeout);
  remoteStatus.onRestarted((key, rehydrated) => {
    notify({ cat: "connection", key: `remote:restarted:${key}`, text: restartNote(hostName(connFromKey(key)), rehydrated) });
  });
  // While a workspace is down (or its incident is open), the failures of the
  // requests it can't answer are its symptoms: they go to the bell, not up
  // as popups of their own. The workspace is the one a notify names, else
  // the one on screen.
  setNotifyCovered((n) => {
    if (n.cat !== "error" || String(n.key ?? "").startsWith("remote:")) return false;
    const key = n.ws ?? (activeConn() ? remoteKey(activeConn()) : null);
    return !!key && incidents.covers(key);
  });
  // Events from the host were lost (dropped while the link was down, or
  // gone with a daemon that died): re-read what they would have said.
  // Quietly and in place — nothing failed, and the user's tree state stays.
  remoteStatus.onRefresh((key) => {
    refreshWorkspace(key, { activeConn, refreshTree: opts.relistTree, gitWatches: opts.gitWatches, invoke });
  });
  bindRemoteEvents(listen, remoteStatus).catch(() => {});
  // A page that loads (or a workspace that comes forward) after the events it
  // would have heard asks where the workspace stands.
  onAnchorChange(() => {
    const conn = activeConn();
    if (conn) hydrate(invoke, remoteStatus, conn);
  });
}
