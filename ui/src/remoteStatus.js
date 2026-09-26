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

/// The store key for a connection: a key string passes through unchanged; a
/// peer descriptor is `peer:<id>`; an SSH descriptor is `user@host:port`
/// with the defaults spelled out (anchors.js connKey / SshConn::key()).
/// null for a local workspace.
///
/// A copy of anchors.js's connKey rather than an import: anchors.js reaches
/// Tauri and the DOM, and this module stays loadable under bun.
export function remoteKey(conn) {
  if (conn == null) return null;
  if (typeof conn === "string") return conn;
  if (conn.kind === "peer") return `peer:${conn.id}`;
  return `${conn.user ?? ""}@${conn.host}:${conn.port ?? 0}`;
}

/// A fresh store. Entries are `{ state, status, error }` per connection key.
/// `state(payload)`, `incident(payload)` and `restarted(payload)` take the
/// three events' payloads; `get(conn)`, `subscribe(fn(key, entry))` and
/// `onRestarted(fn(key, rehydrated))` read them back.
///
/// Entries are replaced, never mutated, so a reader holding one (hydrate's
/// staleness check, a subscriber) sees a snapshot.
export function createRemoteStatus() {
  const entries = new Map();
  const subs = new Set();
  const restartSubs = new Set();
  const refreshSubs = new Set();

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
  };
}

/// Wire the four backend events into `store` through the injected `listen`.
/// Resolves once all four are subscribed, to a function that unsubscribes.
export async function bindRemoteEvents(listen, store) {
  const offs = await Promise.all([
    listen("remote://state", (e) => store.state(e?.payload)),
    listen("remote://incident", (e) => store.incident(e?.payload)),
    listen("remote://restarted", (e) => store.restarted(e?.payload)),
    listen("remote://refresh", (e) => store.refresh(e?.payload)),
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

/// Whether saves to this workspace must be deferred (kept locally) rather
/// than sent: true only once the workspace has reached `disconnected`.
/// While reconnecting a save still goes to the backend, which queues it
/// behind the reconnect's flush.
export function savesDeferred(entry) {
  return entry?.state === "disconnected";
}

/// Settled states: a Retry has finished one way or the other.
const SETTLED = ["connected", "disconnected"];

/// ⌘⇧R / "Reconnect project" on a remote workspace: drop the SSH pool (its
/// terminals ride it; a paired device has none) and run the session's Retry,
/// which is a first connect again when none ever succeeded, else a new round
/// of reconnect attempts. Resolves once the store says how it went, or after
/// `wait` ms, to `{ state, error }`: the caller says "reconnected" only for
/// `connected`.
export async function reconnectSession(conn, { invoke, store, wait = 15000 }) {
  if (conn?.kind !== "peer") await invoke("ssh_disconnect", { conn }).catch(() => {});
  let unsubscribe = () => {};
  let started = false;
  const settled = new Promise((resolve) => {
    const key = remoteKey(conn);
    unsubscribe = store.subscribe((k, entry) => {
      if (k !== key) return;
      // The Retry's own first state change starts it; anything settled after
      // that is its outcome.
      if (!SETTLED.includes(entry.state)) started = true;
      else if (started) resolve(entry);
    });
    setTimeout(() => resolve(store.get(conn)), wait);
  });
  let failed = null;
  await invoke("remote_remedy", { conn, remedy: "retry" }).catch((e) => {
    failed = e;
  });
  // A Retry on a healthy workspace changes nothing: it is settled already.
  if (failed == null && store.get(conn)?.state === "connected" && !started) {
    unsubscribe();
    return { state: "connected", error: null };
  }
  const entry = failed != null ? null : await settled;
  unsubscribe();
  if (failed != null) return { state: store.get(conn)?.state ?? "disconnected", error: failed };
  return { state: entry?.state ?? "connecting", error: entry?.error ?? null };
}

/// The connection dialog checked `conn` and got in: if its workspace is down
/// (a failed first connect waits for a Retry), retry it now.
export async function retryIfDown(conn, { invoke, store }) {
  if (store.get(conn)?.state !== "disconnected") return;
  await invoke("remote_remedy", { conn, remedy: "retry" }).catch(() => {});
}

/// Whether a server restart for workspace `key` takes terminals of the
/// workspace `conn` with it: only a paired device's, whose terminals run on
/// its hut-server (an SSH host's run over the SSH pool, which a hut-server
/// restart doesn't touch).
export function reattachesTerminals(key, conn) {
  return conn?.kind === "peer" && key != null && remoteKey(conn) === key;
}
