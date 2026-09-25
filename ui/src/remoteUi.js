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
import { activeConn, allAnchors, connLabel, onAnchorChange, setActiveAnchor } from "./anchors.js";
import { toast, toastCard } from "./toast.js";
import { announce } from "./a11y.js";
import { copyText } from "./clipboard.js";
import { div, el, mkBtn } from "./dom.js";
import { createRemoteStatus, bindRemoteEvents, hydrate, remoteKey, savesDeferred } from "./remoteStatus.js";
import { createIncidentLog, incidentMessage, restartNote, runRemedy, REMEDY_LABELS } from "./remoteIncident.js";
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

const incidents = createIncidentLog();
const cards = new Map(); // key -> drop() of the incident card on screen
const lastState = new Map(); // key -> the state before the latest event
const stagesSeen = new Map(); // key -> connect statuses reported, in order
const reconnectSubs = new Set();

/// The descriptor behind a store key: the workspace's own when one is open on
/// it (it carries what the backend needs verbatim), else rebuilt from the key.
export function connFromKey(key) {
  const anchored = allAnchors().find((a) => a.connection && remoteKey(a.connection) === key);
  if (anchored) return anchored.connection;
  if (key.startsWith("peer:")) return { kind: "peer", id: key.slice(5) };
  const m = /^(.*)@(.*):(\d+)$/.exec(key);
  if (!m) return { host: key };
  const port = Number(m[3]);
  return { host: m[2], ...(m[1] ? { user: m[1] } : {}), ...(port ? { port } : {}) };
}

/// How a message names the host: the bare host name for SSH (the headline
/// reads "…on build-box", not "…on dev@build-box:22"), the device name for a
/// paired machine.
export function hostName(conn) {
  return conn.kind === "peer" ? connLabel(conn) : conn.host;
}

/// Run `fn()` whenever a workspace comes back (reconnecting / disconnected →
/// connected): the editor re-checks its unsaved buffers against the host.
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
export function mountConnectStages(host, conn) {
  const key = remoteKey(conn);
  const paint = () => {
    const progress = connectProgress(conn);
    host.replaceChildren();
    if (!progress.seen.length && !progress.error && !progress.done) return;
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
    if (k === key) paint();
  });
}

/// Past this many line pairs the save-conflict diff stops aligning lines and
/// shows the two versions whole: the LCS table is rows × columns.
const DIFF_CELLS = 4_000_000;

/// A unified-style diff from `from` to `to` (whole files, one hunk), for the
/// save-conflict dialog's "Show diff". Rendered by diff.js like any diff tab.
export function conflictDiffText(from, to) {
  const a = from.split("\n");
  const b = to.split("\n");
  const out = ["@@ the host's version → yours @@"];
  if (a.length * b.length > DIFF_CELLS) {
    for (const l of a) out.push("-" + l);
    for (const l of b) out.push("+" + l);
    return out.join("\n");
  }
  // lcs[i][j]: common lines between a[i..] and b[j..], filled back to front.
  const w = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i * w + j] = a[i] === b[j]
        ? lcs[(i + 1) * w + j + 1] + 1
        : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(" " + a[i++]);
      j++;
    } else if (i < a.length && (j === b.length || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) {
      out.push("-" + a[i++]); // removals first, as git prints them
    } else {
      out.push("+" + b[j++]);
    }
  }
  return out.join("\n");
}

/// The remedy runner's effects, bound to this page.
function remedyFx(opts) {
  return {
    invoke,
    copy: copyText,
    openSettings: opts.openSettings,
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
  const msg = incidentMessage(incidents.current(key), { host: hostName(conn), ssh: conn.kind !== "peer" });
  const card = div("remote-incident");
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", msg.headline);
  const head = div("ri-head");
  head.appendChild(div("ri-headline", msg.headline));
  const close = mkBtn("×", "ri-close", () => {
    cards.get(key)?.();
    cards.delete(key); // the incident stays open: no new card until it heals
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

/// One store change → the incident card and the reconnect hook. While a
/// workspace is connecting or reconnecting its failures are still being
/// retried (requests queue behind the flush), so they earn no card yet.
function onChange(key, entry, fx) {
  const prev = lastState.get(key);
  lastState.set(key, entry.state);
  if (entry.state === "connecting") {
    const seen = prev === "connecting" ? stagesSeen.get(key) ?? [] : [];
    if (entry.status) seen.push(entry.status);
    stagesSeen.set(key, seen);
  }
  if (entry.state === "connected") {
    incidents.resolve(key);
    cards.get(key)?.();
    cards.delete(key);
    if (prev === "reconnecting" || prev === "disconnected") {
      const conn = connFromKey(key);
      for (const fn of reconnectSubs) fn(conn);
    }
    return;
  }
  if (!entry.error || entry.state === "connecting" || entry.state === "reconnecting") return;
  const before = incidents.current(key);
  const { isNew } = incidents.report(key, entry.error);
  // Redraw only when there is something new to show; a dismissed card stays
  // dismissed for the rest of its incident.
  if (isNew || (cards.has(key) && incidents.current(key) !== before)) paintIncident(key, fx, isNew);
}

/// Wire the store to the backend and the incident card to the store.
/// `opts`: `{ openTerminal(), openSettings(pane) }`.
export function initRemoteUi(opts) {
  const fx = remedyFx(opts);
  remoteStatus.subscribe((key, entry) => onChange(key, entry, fx));
  remoteStatus.onRestarted((key, rehydrated) => {
    toast(restartNote(hostName(connFromKey(key)), rehydrated), "info");
  });
  bindRemoteEvents(listen, remoteStatus).catch(() => {});
  // A page that loads (or a workspace that comes forward) after the events it
  // would have heard asks where the workspace stands.
  onAnchorChange(() => {
    const conn = activeConn();
    if (conn) hydrate(invoke, remoteStatus, conn);
  });
}
