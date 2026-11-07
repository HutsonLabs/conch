// Remote workspace liveness, pure: the per-connection store the backend's
// `remote://state` / `remote://incident` / `remote://restarted` /
// `remote://refresh` events fold into, and the view model of the workspace
// chip that reads it (docs/plans/remote-server.md, T8.2 → G8.2, "Tell the
// user once", and Phase 6).
//
// Why a store rather than the titlebar's old `downConns` set: with hut-server
// required, "up or down" is no longer the whole story. A workspace is
// connecting (and which Zed status stage it is on), connected, reconnecting
// (requests are queued, nothing is failing yet) or disconnected (and which
// stage failed, and why). The chip, the incident message, the editor's save
// policy and the connect dialog all read the same entry, so they can never
// disagree about a host.
//
// No DOM and no Tauri: the transport is injected (`bindRemoteEvents(listen,
// …)`, `hydrate(invoke, …)`) so bun pins every rule here.

import { headline, severity } from "./remoteIncident.js";
import { CONNECT_STAGES, stageLabel } from "./connectStages.js";

/// The four workspace states, in the backend's spelling.
export const STATES = ["connecting", "connected", "reconnecting", "disconnected"];

/// The store key for a connection: a key string passes through unchanged; an
/// SSH descriptor is `user@host:port`
/// with the defaults spelled out (anchors.js connKey / SshConn::key()).
/// null for a local workspace.
///
/// A copy of anchors.js's connKey rather than an import: anchors.js reaches
/// Tauri and the DOM, and this module stays loadable under bun.
export function remoteKey(conn) {
  if (conn == null) return null;
  if (typeof conn === "string") return conn;
  return `${conn.user ?? ""}@${conn.host}:${conn.port ?? 0}`;
}

/// Request timeouts in a row that mean the host's server is wedged: its
/// heartbeat is fine but its handlers are stuck, and only Restart server
/// frees them (the backend's WEDGED_TIMEOUTS; its `remote://timeout` says
/// `wedged` too).
export const WEDGED_TIMEOUTS = 3;

/// A second ⌘⇧R on the same workspace within this long means the first
/// one's Retry didn't help: the second restarts the server instead.
export const RETRY_AGAIN_MS = 2 * 60 * 1000;

/// A fresh store. Entries are `{ state, status, error }` per connection key.
/// `state(payload)`, `incident(payload)`, `restarted(payload)` and
/// `timedOut(payload)` take the events' payloads; `get(conn)`,
/// `subscribe(fn(key, entry))`, `onRestarted(fn(key, rehydrated))` and
/// `onTimeout(fn(key, payload))` read them back. `timeouts(conn)` is the
/// run of request timeouts since the workspace's state last changed, and
/// `noteReconnect(conn, at)` / `lastReconnect(conn)` remember the last ⌘⇧R.
///
/// Entries are replaced, never mutated, so a reader holding one (hydrate's
/// staleness check, a subscriber) sees a snapshot.
export function createRemoteStatus() {
  const entries = new Map();
  const subs = new Set();
  const restartSubs = new Set();
  const refreshSubs = new Set();
  const timeoutSubs = new Set();
  const timeoutRuns = new Map(); // key -> consecutive request timeouts
  const reconnects = new Map(); // key -> when ⌘⇧R last ran on it

  const set = (key, entry) => {
    entries.set(key, entry);
    for (const fn of subs) fn(key, entry);
  };

  return {
    state(p) {
      const key = remoteKey(p?.conn);
      if (!key || !STATES.includes(p.state)) return;
      const prev = entries.get(key);
      const connected = p.state === "connected";
      // A new link (or none) is a new run: the old one's timeouts were the
      // wedged daemon's, or the link's that just went.
      if (prev?.state !== p.state) timeoutRuns.delete(key);
      set(key, {
        state: p.state,
        // The Zed stage is only news while a connect is walking them.
        status: connected ? null : (p.status ?? null),
        // Connected heals: the old failure must not reappear on the chip, nor
        // resurface with the next outage that brings no error of its own.
        error: connected ? null : (p.error ?? prev?.error ?? null),
      });
    },
    incident(p) {
      const key = remoteKey(p?.conn);
      if (!key || !p.error) return;
      const prev = entries.get(key);
      // A failure on a healthy link (one request refused) is finished news:
      // recorded, it would be inherited as the cause of the next outage that
      // brings no error of its own, and would outrank that outage's real one.
      if (prev?.state === "connected") return;
      // The failure is recorded; whether the workspace is down is the state
      // event's to say, not this one's. A milder error doesn't displace the
      // cause already on record: the per-command failures that follow a
      // failed spawn are its symptoms.
      const keep = prev?.error && severity(p.error) < severity(prev.error);
      set(key, { state: prev?.state ?? null, status: prev?.status ?? null, error: keep ? prev.error : p.error });
    },
    restarted(p) {
      const key = remoteKey(p?.conn);
      if (!key) return;
      for (const fn of restartSubs) fn(key, p.rehydrated);
    },
    get(conn) {
      const key = remoteKey(conn);
      return (key && entries.get(key)) || null;
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    onRestarted(fn) {
      restartSubs.add(fn);
      return () => restartSubs.delete(fn);
    },
    /// `remote://refresh {conn}`: the server dropped events the window
    /// never heard, so what they would have said must be re-read.
    /// Where the workspace stands is unchanged: its events were lost, not
    /// its link.
    refresh(p) {
      const key = remoteKey(p?.conn);
      if (!key) return;
      for (const fn of refreshSubs) fn(key);
    },
    /// Run `fn(key)` for every `remote://refresh`; returns the unsubscribe.
    onRefresh(fn) {
      refreshSubs.add(fn);
      return () => refreshSubs.delete(fn);
    },
    /// `remote://timeout {conn, cmd, afterMs, consecutive, wedged}`: a
    /// request went unanswered on a link that is otherwise fine. Where the
    /// workspace stands is unchanged; the run is kept for ⌘⇧R.
    timedOut(p) {
      const key = remoteKey(p?.conn);
      if (!key || typeof p.consecutive !== "number") return;
      timeoutRuns.set(key, p.consecutive);
      for (const fn of timeoutSubs) fn(key, p);
    },
    /// Run `fn(key, payload)` for every `remote://timeout`; returns the
    /// unsubscribe.
    onTimeout(fn) {
      timeoutSubs.add(fn);
      return () => timeoutSubs.delete(fn);
    },
    timeouts(conn) {
      return timeoutRuns.get(remoteKey(conn)) ?? 0;
    },
    noteReconnect(conn, at) {
      const key = remoteKey(conn);
      if (key) reconnects.set(key, at);
    },
    lastReconnect(conn) {
      return reconnects.get(remoteKey(conn)) ?? null;
    },
  };
}

/// Wire the five backend events into `store` through the injected `listen`.
/// Resolves once all five are subscribed, to a function that unsubscribes.
export async function bindRemoteEvents(listen, store) {
  const offs = await Promise.all([
    listen("remote://state", (e) => store.state(e?.payload)),
    listen("remote://incident", (e) => store.incident(e?.payload)),
    listen("remote://restarted", (e) => store.restarted(e?.payload)),
    listen("remote://refresh", (e) => store.refresh(e?.payload)),
    listen("remote://timeout", (e) => store.timedOut(e?.payload)),
  ]);
  return () => offs.forEach((off) => off?.());
}

/// Re-read what a workspace's lost events would have told the window
/// (`remote://refresh` for store key `key`): relist the file tree when the
/// active anchor is on that host, and poke every git status watch on it so
/// the service sends a fresh snapshot. `deps`: `{ activeConn(), refreshTree(),
/// gitWatches() → [{root, conn}], invoke }`.
///
/// Nothing else can be re-read: lost diagnostics come back with the
/// document's next edit (the server's LSP sync sends nothing for an
/// unchanged buffer), and the window doesn't watch a remote anchor's
/// worktrees yet.
///
/// Best effort, like every poke: one that fails (the link dropped again)
/// doesn't keep the rest from going out.
export async function refreshWorkspace(key, { activeConn, refreshTree, gitWatches, invoke }) {
  const pokes = gitWatches()
    .filter((w) => remoteKey(w.conn) === key)
    .map((w) => invoke("git_status_poke", { root: w.root, conn: w.conn }).catch(() => {}));
  const tree = remoteKey(activeConn()) === key ? Promise.resolve().then(refreshTree).catch(() => {}) : null;
  await Promise.all([...pokes, tree]);
}

/// Ask the backend (`remote_state {conn}`) where a workspace stands, for a
/// page that loads after the events it would have heard.
///
/// Best effort: a backend without the command (or with nothing to say) leaves
/// the store alone, and an answer that arrives after a fresher event for the
/// same workspace is dropped — the event is newer than the snapshot.
export async function hydrate(invoke, store, conn) {
  if (!remoteKey(conn)) return;
  const before = store.get(conn);
  let answer;
  try {
    answer = await invoke("remote_state", { conn });
  } catch {
    return;
  }
  if (!answer || store.get(conn) !== before) return;
  store.state({ ...answer, conn });
}

/// The workspace chip for one entry: `{ label, tone, tooltip }`, or null
/// when there is nothing remote to report.
///
/// Tones: `busy` while connecting, `ok` connected, `warn` reconnecting
/// (requests are queued, nothing has failed), `bad` disconnected. The tooltip
/// never shows a raw stage id: an unknown status is left out rather than
/// printed.
export function chipModel(entry, host) {
  if (!entry || !STATES.includes(entry.state)) return null;
  switch (entry.state) {
    case "connecting": {
      const known = CONNECT_STAGES.some((s) => s.id === entry.status);
      return {
        label: "Connecting…",
        tone: "busy",
        tooltip: known ? `Connecting to ${host} — ${stageLabel(entry.status)}` : `Connecting to ${host}`,
      };
    }
    case "connected":
      return { label: "Connected", tone: "ok", tooltip: `Connected to ${host}` };
    case "reconnecting":
      return {
        label: "Reconnecting…",
        tone: "warn",
        tooltip: `Reconnecting to ${host} — changes are queued and go through once it's back`,
      };
    default: {
      const e = entry.error;
      if (!e) return { label: "Disconnected", tone: "bad", tooltip: `Disconnected from ${host}` };
      const reason = e.detail || (e.tried?.length ? e.tried[e.tried.length - 1] : "");
      return {
        label: "Disconnected",
        tone: "bad",
        tooltip: reason ? `${headline(e, host)}\n${reason}` : headline(e, host),
      };
    }
  }
}

/// What a `remote://timeout` earns on screen for `host`: `{ text, wedged }`,
/// or null when it earns nothing. The first timeout of a run says which
/// request went unanswered (it may still finish); the run reaching
/// WEDGED_TIMEOUTS says the server is stuck and offers Restart server. The
/// ones in between are the same news again and say nothing.
export function timeoutNotice(p, host) {
  const n = p?.consecutive;
  if (typeof n !== "number") return null;
  const secs = Math.round((p.afterMs ?? 0) / 1000);
  const cmd = p.cmd ? `${p.cmd}` : "a request";
  if (n === WEDGED_TIMEOUTS) {
    return {
      text: `term.hut's server on ${host} isn't answering — ${n} requests in a row timed out. Restart it to recover.`,
      wedged: true,
    };
  }
  if (n === 1) {
    return { text: `${host} didn't answer ${cmd}${secs ? ` in ${secs} s` : ""} — it may still finish`, wedged: false };
  }
  return null;
}

/// Whether saves to this workspace must be deferred (kept locally) rather
/// than sent: true only once the workspace has reached `disconnected`.
/// While reconnecting a save still goes to the backend, which queues it
/// behind the reconnect's flush.
export function savesDeferred(entry) {
  return entry?.state === "disconnected";
}

/// Settled states: a Retry has finished one way or the other.
const SETTLED = ["connected", "disconnected"];

/// ⌘⇧R / the server menu's "Reconnect" on a remote workspace: drop the SSH
/// pool (its terminals ride it), forget that the host couldn't hold panes (so its
/// shells are probed afresh), and run the session's Retry: a first connect
/// again when none ever succeeded (replacing one that is stuck), else a new
/// round of reconnect attempts, which drops even a link that looks healthy
/// and resumes it on a new one.
///
/// It escalates to Restart server (a fresh daemon, what an app restart
/// does) when Retry can't be enough: the workspace's requests have been
/// timing out (WEDGED_TIMEOUTS in a row: the heartbeat is fine but the
/// server's handlers are stuck, which a resume keeps), or ⌘⇧R already ran
/// on it within RETRY_AGAIN_MS (the user is pressing again because the
/// Retry didn't help).
///
/// Resolves once the store says how it went, or after `wait` ms, to
/// `{ state, error, restarted, unchanged }`: the caller says "reconnected"
/// only for `connected`, and not at all when `unchanged` (nothing was
/// reconnected: the backend started nothing, or the wait ran out with the
/// workspace connected throughout).
///
/// `deps`: `{ invoke, store, wait?, now?, forgetHost? }`.
export async function reconnectSession(conn, { invoke, store, wait = 15000, now = Date.now, forgetHost }) {
  const at = now();
  const last = store.lastReconnect(conn);
  const restarted = store.timeouts(conn) >= WEDGED_TIMEOUTS || (last != null && at - last < RETRY_AGAIN_MS);
  store.noteReconnect(conn, at);
  await invoke("ssh_disconnect", { conn }).catch(() => {});
  try {
    forgetHost?.(conn);
  } catch {
    // Best effort: the shells re-probe on their own next time anyway.
  }
  let unsubscribe = () => {};
  let started = false;
  const before = store.get(conn)?.state ?? null;
  const settled = new Promise((resolve) => {
    const key = remoteKey(conn);
    unsubscribe = store.subscribe((k, entry) => {
      if (k !== key) return;
      // The Retry's own first state change starts it; anything settled after
      // that (or a settled state other than the one it started from) is its
      // outcome.
      if (!SETTLED.includes(entry.state)) started = true;
      else if (started || entry.state !== before) resolve(entry);
    });
    setTimeout(() => resolve(store.get(conn)), wait);
  });
  let failed = null;
  const out = await invoke("remote_remedy", { conn, remedy: restarted ? "restart_server" : "retry" }).catch((e) => {
    failed = e;
  });
  if (failed != null) {
    unsubscribe();
    return { state: store.get(conn)?.state ?? "disconnected", error: failed, restarted, unchanged: false };
  }
  // A backend that says it started nothing changed nothing.
  if (out?.action === "none") {
    unsubscribe();
    const entry = store.get(conn);
    return { state: entry?.state ?? "connected", error: entry?.error ?? null, restarted, unchanged: true };
  }
  const entry = await settled;
  unsubscribe();
  const state = entry?.state ?? "connecting";
  const unchanged = !started && state === "connected" && before === "connected";
  return { state, error: entry?.error ?? null, restarted, unchanged };
}

/// The connection dialog checked `conn` and got in: if its workspace is down
/// (a failed first connect waits for a Retry), retry it now.
export async function retryIfDown(conn, { invoke, store }) {
  if (store.get(conn)?.state !== "disconnected") return;
  await invoke("remote_remedy", { conn, remedy: "retry" }).catch(() => {});
}
