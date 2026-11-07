// One remote project's copy of the host's layout (#58; the document and its
// ops are hostLayout.js's, the host's side hut_core::layout). terminals.js
// builds the workspace's tabs from `view()` and hears every change through
// `onView`; this keeps the copy right.
//
// The rules:
// - The host is the truth while connected. `sync()` asks `layout.get` with
//   the rev the copy has (`since_rev`), and applies the ops it missed or
//   takes the whole document; `changed()` applies a `layout.changed` push
//   (and a mutation's reply, which is the same) when it follows on from the
//   copy's rev, and asks again when it doesn't. Pushes reach only the
//   clients of the daemon that made the change, so the app syncs on every
//   connect, not only at open (another app version's daemon shares the
//   layout file and its edits arrive no other way).
// - A local edit is optimistic: the app has already made it on screen, and
//   `send(op)` queues it. `view()` is the host's document with the queued
//   ops applied on top (one that no longer applies is skipped), so the
//   screen never flickers back while the op is on its way. Ops go out one
//   at a time, in order; each is dropped from the queue when the host
//   answers, its change applied as the host logged it. Reconciling by rev
//   this way, the host's order wins whenever two clients edit at once.
// - A mutation is never resent blindly (hut_proto::caps): only one the
//   session says did not run (`hut-server unavailable`, i.e. disconnected,
//   or `not done:`) stays queued. Anything else (refused, timed out,
//   unverified) is dropped, and the copy asks the host what is true.
// - Offline: queued ops wait, applied to the cached document, and the copy
//   is saved with them, so a restart while offline opens what the user
//   left. On reconnect the copy syncs, then replays them against the
//   host's document: a split whose target another client closed opens its
//   pane in a tab of its own instead (the shell is alive, so it stays on
//   screen); an op that no longer means anything (a close of what is gone,
//   a resize or rename of a tab that is gone) is dropped; whatever the host
//   still refuses is dropped too.
// - A daemon without the `layout` cap (an older hut-server) answers
//   "unknown command": the copy goes `unsupported` and the workspace keeps
//   its own local layout, as before #58.
//
// `request(cmd, args)` runs a `layout.*` request on the workspace's
// session (rejecting with the session's error string); `store` loads and
// saves `{doc, offline}`.
import { applyOp, applyChanges, leafIdsOf, SCHEMA } from "./hostLayout.js";

const notRun = (e) => /^(hut-server unavailable|not done:)/.test(String(e));
const unsupported = (e) => /unknown command|newer than this build/.test(String(e));

export function createLayoutSync({ project, request, store, onView = () => {} }) {
  const saved = store?.load?.() ?? null;
  let doc = saved?.doc && saved.doc.v <= SCHEMA ? saved.doc : null;
  // Local ops not yet answered, oldest first: `{op, sent}`.
  let local = doc ? (saved.offline ?? []).map((op) => ({ op, sent: false })) : [];
  // "local": no copy yet; "cached": the saved copy, not yet synced;
  // "synced"; "offline": the host could not be reached; "unsupported".
  let state = doc ? "cached" : "local";
  let syncing = null;
  let again = false;
  let pumping = false;

  const save = () => store?.save?.({ doc, offline: local.map((l) => l.op) });

  /// Take `entry` off the queue, answering whoever is waiting on it.
  const drop = (entry) => {
    local = local.filter((l) => l !== entry);
    entry.done?.();
  };
  /// Answer everyone waiting on an op that stays queued for later.
  const keep = () => {
    for (const l of local) l.done?.();
  };

  const view = () => {
    if (!doc) return null;
    let d = doc;
    for (const { op } of local) {
      try {
        d = applyOp(d, op).doc;
      } catch {
        // Already in (its push beat its answer) or no longer applies.
      }
    }
    return d;
  };

  const emit = () => {
    const v = view();
    if (v) onView(v);
  };

  function changed(payload) {
    if (!doc || !payload || typeof payload.rev !== "number") return;
    if (payload.rev <= doc.rev) return;
    const next = applyChanges(doc, payload.ops);
    if (!next || next.rev !== payload.rev) {
      sync();
      return;
    }
    doc = next;
    save();
    emit();
  }

  async function fetch() {
    const since = doc ? doc.rev : null;
    let got = await request("layout.get", since == null ? { project } : { project, since_rev: since });
    if (got?.ops && doc) {
      const next = applyChanges(doc, got.ops);
      if (next && next.rev === got.rev) return next;
      got = await request("layout.get", { project });
    }
    if (!got?.doc) throw new Error("layout.get answered no document");
    if (got.doc.v > SCHEMA) throw new Error(`the layout is schema v${got.doc.v}, newer than this build`);
    return got.doc;
  }

  /// Bring the copy up to the host's. Calls that come while one runs make
  /// it run once more after.
  function sync() {
    if (syncing) {
      again = true;
      return syncing;
    }
    syncing = (async () => {
      do {
        again = false;
        try {
          doc = await fetch();
          state = "synced";
        } catch (e) {
          state = unsupported(e) ? "unsupported" : doc ? "offline" : "local";
          break;
        }
      } while (again);
      save();
      emit();
      syncing = null;
      if (state === "synced") await pump();
    })();
    return syncing;
  }

  /// `op` as it can still go to the host's current document, or null when
  /// it no longer means anything there.
  function rebase(op) {
    const leaves = new Set(leafIdsOf(doc));
    const tabs = new Set((doc.tabs ?? []).map((t) => t.id));
    switch (op.op) {
      case "split":
        if (op.target != null && !leaves.has(op.target)) {
          const { target: _t, dir: _d, ratio: _r, tab: _tab, ...rest } = op;
          return rest;
        }
        return op;
      case "close":
        if (op.leaf != null) return leaves.has(op.leaf) ? op : null;
        return tabs.has(op.tab) ? op : null;
      case "rename":
      case "resize":
        return tabs.has(op.tab) ? op : null;
      case "move":
        return (op.leaf == null || leaves.has(op.leaf)) && (op.tab == null || op.leaf != null || tabs.has(op.tab)) ? op : null;
      default:
        return null;
    }
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (state === "synced") {
        const entry = local.find((l) => !l.sent);
        if (!entry) break;
        const op = rebase(entry.op);
        if (!op) {
          drop(entry);
          save();
          emit();
          continue;
        }
        entry.op = op;
        entry.sent = true;
        const { op: name, ...fields } = op;
        let reply;
        try {
          reply = await request(`layout.${name}`, { project, ...fields });
        } catch (e) {
          if (notRun(e)) {
            entry.sent = false;
            state = "offline";
            save();
            keep();
            break;
          }
          drop(entry);
          save();
          // Refused, timed out or unverified: what the host has is the answer.
          await sync();
          continue;
        }
        changed(reply);
        drop(entry);
        save();
        emit();
      }
    } finally {
      pumping = false;
      // Whatever is still queued waits for the next connect.
      if (state !== "synced") keep();
    }
  }

  return {
    get state() {
      return state;
    },
    /// Whether the workspace's tabs follow this copy: there is a copy, and
    /// the host hasn't said it has no layout to give.
    managed: () => !!doc && state !== "unsupported",
    view,
    sync,
    changed,
    /// Queue a local edit (already on screen) for the host. Resolves once
    /// it is answered, or kept for later.
    send(op) {
      if (!doc) return Promise.resolve();
      const entry = { op, sent: false };
      const answered = new Promise((resolve) => (entry.done = resolve));
      local.push(entry);
      save();
      emit();
      if (state !== "synced") return Promise.resolve();
      pump();
      return answered;
    },
    // Tests swap the transport mid-run.
    _setRequest(fn) {
      request = fn;
    },
  };
}
