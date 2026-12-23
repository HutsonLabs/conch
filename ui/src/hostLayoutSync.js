// One remote project's copy of the host's panel layout (#58; the document
// and its ops are hostLayout.js's, the host's side hut_core::layout).
// terminals.js builds the workspace's shells and panels from `view()` and
// hears every change through `onView`; this keeps the copy right.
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
//   session says did not run (`conch-server unavailable`, or `conch-server unavailable` from an app before 27.1, i.e. disconnected,
//   or `not done:`) stays queued. Anything else (refused, timed out,
//   unverified) is dropped, and the copy asks the host what is true. A
//   tab's close is the exception: a holder's id is never used again, so
//   closing it twice is closing it once. It stays queued (the tab stays off
//   the screen) until the host's document lacks the tab, sent at most
//   CLOSE_TRIES times.
// - Offline: queued ops wait, applied to the cached document, and the copy
//   is saved with them, so a restart while offline opens what the user
//   left. On reconnect the copy syncs, then replays them against the
//   host's document: an open beside (or into) a panel another client
//   closed opens its shell in the first panel instead (the shell is alive,
//   so it stays on screen); an op that no longer means anything (a close
//   of what is gone, a move into a panel that is gone, a rename of a tab
//   or a resize beside a panel that is gone) is dropped; whatever the host
//   still refuses is dropped too.
// - A daemon without the `layout` cap (an older conch-server) answers
//   "unknown command": the copy goes `unsupported` and the workspace keeps
//   its own local layout, as before #58. So does one that answers a schema
//   1 document (tabs of split trees): it is a daemon from before panels
//   were the layout, which doesn't know this build's ops. A daemon newer
//   than this build refuses with "newer than this build", the same way.
// - A copy cached at schema 1 (by a build from before panels) opens
//   converted, as the host converts it (hostLayout.js fromV1); its queued
//   offline ops were split ops, and are dropped.
//
// `request(cmd, args)` runs a `layout.*` request on the workspace's
// session (rejecting with the session's error string); `store` loads and
// saves `{doc, offline}`.
import { applyOp, applyChanges, fromV1, leafIdsOf, panelIdsOf, SCHEMA } from "./hostLayout.js";

const CLOSE_TRIES = 3;
const notRun = (e) => /^((conch|hut)-server unavailable|not done:)/.test(String(e));
const unsupported = (e) => /unknown command|newer than this build|older than this build/.test(String(e));

export function createLayoutSync({ project, request, store, onView = () => {} }) {
  const saved = store?.load?.() ?? null;
  const cachedV1 = saved?.doc?.v === 1;
  let doc = cachedV1 ? fromV1(saved.doc) : saved?.doc && saved.doc.v === SCHEMA ? saved.doc : null;
  // Local ops not yet answered, oldest first: `{op, sent}`.
  let local = doc && !cachedV1 ? (saved.offline ?? []).map((op) => ({ op, sent: false })) : [];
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
    if (got.doc.v < SCHEMA) throw new Error(`the layout is schema v${got.doc.v}, older than this build`);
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
    const panels = new Set(panelIdsOf(doc));
    const leafOf = (o) => (typeof o.leaf === "string" ? o.leaf : o.leaf?.pane ?? o.leaf?.agent);
    switch (op.op) {
      case "open": {
        if (leaves.has(leafOf(op))) return null;
        const out = { ...op };
        const into = out.beside ?? out.panel;
        if (into != null && !panels.has(into) && panels.size) {
          // Its panel is gone: the first panel takes the shell.
          for (const k of ["beside", "panel", "dir", "ratio", "index"]) delete out[k];
        } else if (out.beside != null && out.panel != null && panels.has(out.panel)) {
          delete out.panel; // the new panel's asked id is taken: the host mints one
        }
        return out;
      }
      case "close": {
        if (op.leaf != null) {
          if (!leaves.has(op.leaf)) return null;
          const { panel: _p, ...rest } = op; // it may have moved since
          return rest;
        }
        return panels.has(op.panel) ? op : null;
      }
      case "move": {
        if (!leaves.has(op.leaf)) return null;
        if (op.beside != null) {
          if (!panels.has(op.beside)) return null;
          if (op.panel != null && panels.has(op.panel)) {
            const { panel: _p, ...rest } = op;
            return rest;
          }
          return op;
        }
        return panels.has(op.panel) ? op : null;
      }
      case "rename":
        return leaves.has(op.leaf) ? op : null;
      case "resize":
        return panels.has(op.panel) ? op : null;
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
          entry.tries = (entry.tries ?? 0) + 1;
          if (name === "close" && op.leaf != null && entry.tries < CLOSE_TRIES) entry.sent = false;
          else drop(entry);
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
