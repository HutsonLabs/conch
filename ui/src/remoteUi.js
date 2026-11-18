// Remote workspace UI: the DOM side of the pure remote modules
// (remoteStatus / remoteIncident / connectStages / remoteBackup / remoteSave;
// docs/plans/remote-server.md "Failure handling and forgiveness", T5.7, T8.2).
//
// One store per page holds where every remote workspace stands; the titlebar
// chip, the incident card, the editor's save policy and the connection
// dialog's stage list all read it, so they can never disagree about a host.
// This module owns the singletons (store, backup store, saver), feeds the
// store from the backend's remote:// events, and paints the incident card —
// one per workspace per incident, in the toast corner, staying until the
// workspace recovers or the user closes it.
//
// Settings and the terminal are injected by initRemoteUi (main.js): both of
// those modules import half the app, and the editor imports this one.
import { invoke, listen } from "./tauri.js";
import { activeConn, allAnchors, onAnchorChange, setActiveAnchor, placeLabel } from "./anchors.js";
import { toast, toastCard } from "./toast.js";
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
const cards = new Map(); // key -> drop() of the incident card on screen
const wedgedCards = new Map(); // key -> drop() of the "server isn't answering" card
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

/// Draw (or redraw in place) the incident card for `key`.
function paintIncident(key, fx, isNew) {
  const conn = connFromKey(key);
  const msg = incidentMessage(incidents.current(key), { host: hostName(conn) });
  const card = div("remote-incident");
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", msg.headline);
  const head = div("ri-head");
  head.appendChild(div("ri-headline", msg.headline));
  const close = mkBtn("×", "ri-close", () => {
    cards.get(key)?.();
    cards.delete(key);
    incidents.dismiss(key); // the incident stays open: no new card until it heals
  });
  close.setAttribute("aria-label", "Dismiss");
  head.appendChild(close);
  card.appendChild(head);
  if (msg.detail) card.appendChild(div("ri-detail", msg.detail));
  if (msg.tried) {
    const tried = el("details", "ri-tried");
    tried.open = !msg.tried.collapsed;
    tried.appendChild(el("summary", null, msg.tried.summary));
    const list = el("ol");
    for (const item of msg.tried.items) list.appendChild(el("li", null, item));
    tried.appendChild(list);
    card.appendChild(tried);
  }
  const actions = div("ri-actions");
  const buttons = msg.actions.map(({ remedy, label }, i) =>
    mkBtn(label, i === 0 ? "ri-btn primary" : "ri-btn", async () => {
      for (const b of buttons) b.disabled = true;
      try {
        await runRemedy(fx, conn, remedy);
        if (remedy === "copy_diagnostics" || remedy === "copy_install_command") {
          toast(remedy === "copy_diagnostics" ? "Diagnostics copied" : "Install command copied", "ok");
        }
      } catch (e) {
        toast(`${REMEDY_LABELS[remedy]} didn't work: ${e}`, "err");
      } finally {
        for (const b of buttons) b.disabled = false;
      }
    }),
  );
  actions.append(...buttons);
  card.appendChild(actions);
  cards.get(key)?.();
  cards.set(key, toastCard(card));
  if (isNew) announce(msg.headline, true);
}

/// A request to `key`'s server timed out (`remote://timeout`). The first of
/// a run is a toast naming the request; the run reaching WEDGED_TIMEOUTS is
/// a card offering Restart server, since the link looks fine (no incident
/// card would ever come up for it) and Retry would resume the same stuck
/// daemon. The card goes when the workspace's state next changes (the
/// restart under way) or is dismissed.
function onTimeout(key, p, fx) {
  const conn = connFromKey(key);
  const notice = timeoutNotice(p, hostName(conn));
  if (!notice) return;
  if (!notice.wedged) {
    toast(notice.text, "err");
    return;
  }
  wedgedCards.get(key)?.();
  const card = div("remote-incident");
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", notice.text);
  const head = div("ri-head");
  head.appendChild(div("ri-headline", `term.hut's server on ${hostName(conn)} isn't answering`));
  const drop = () => {
    wedgedCards.get(key)?.();
    wedgedCards.delete(key);
  };
  const close = mkBtn("×", "ri-close", drop);
  close.setAttribute("aria-label", "Dismiss");
  head.appendChild(close);
  card.appendChild(head);
  card.appendChild(div("ri-detail", notice.text));
  const actions = div("ri-actions");
  const buttons = [
    ["restart_server", "ri-btn primary"],
    ["show_server_log", "ri-btn"],
    ["copy_diagnostics", "ri-btn"],
  ].map(([remedy, cls]) =>
    mkBtn(REMEDY_LABELS[remedy], cls, async () => {
      for (const b of buttons) b.disabled = true;
      try {
        await runRemedy(fx, conn, remedy);
        if (remedy === "copy_diagnostics") toast("Diagnostics copied", "ok");
        if (remedy === "restart_server") drop();
      } catch (e) {
        toast(`${REMEDY_LABELS[remedy]} didn't work: ${e}`, "err");
      } finally {
        for (const b of buttons) b.disabled = false;
      }
    }),
  );
  actions.append(...buttons);
  card.appendChild(actions);
  wedgedCards.set(key, toastCard(card));
  announce(notice.text, true);
}

/// One store change → the connect stages, the incident card and the
/// reconnect hook (remoteIncident.js createIncidentBoard decides the card).
function onChange(key, entry, fx) {
  const prev = lastState.get(key);
  lastState.set(key, entry.state);
  if (prev !== entry.state && wedgedCards.has(key)) {
    wedgedCards.get(key)();
    wedgedCards.delete(key);
  }
  if (entry.state === "connecting") {
    const seen = prev === "connecting" ? stagesSeen.get(key) ?? [] : [];
    if (entry.status) seen.push(entry.status);
    stagesSeen.set(key, seen);
  }
  const { card, reconnected } = incidents.change(key, entry);
  if (card === "close") {
    cards.get(key)?.();
    cards.delete(key);
  } else if (card) {
    paintIncident(key, fx, card === "new");
  }
  if (reconnected) {
    const conn = connFromKey(key);
    for (const fn of reconnectSubs) fn(conn);
  }
}

/// Wire the store to the backend and the incident card to the store.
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
  const fx = remedyFx(opts);
  remoteStatus.subscribe((key, entry) => onChange(key, entry, fx));
  remoteStatus.onTimeout((key, p) => onTimeout(key, p, fx));
  remoteStatus.onRestarted((key, rehydrated) => {
    toast(restartNote(hostName(connFromKey(key)), rehydrated), "info");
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
