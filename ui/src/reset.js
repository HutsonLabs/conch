// Scoped resets — the alternative to reloading the webview.
//
// Reloading is the blunt instrument people reach for when one surface stops
// responding, and it costs far more than it fixes: every workspace's shells
// die, every scrollback is lost, and the backend is left holding the previous
// page's terminal sessions (reap_orphans cleans those up on the way back in).
// Nothing about a stale open file needs every shell respawned.
//
// Each surface already knows how to restart itself, because each one already
// does it during normal operation: a terminal tab respawns on every anchor
// switch, the tree re-lists on every change, the editor reloads a file that
// changed on disk.
// These are those same paths, aimed by hand.
//
// The one thing no pane can fix for itself is the connection underneath it. On
// a remote workspace all of them ride the same pooled SSH handle, so when that
// handle is the problem they fail together and restarting them one at a time
// just re-runs each failure. reconnectWorkspace drops the handle first — the
// next call dials fresh — and only then restarts what was riding on it.
import { invoke } from "./tauri.js";
import { activeConn, connLabel } from "./anchors.js";
import { restartActiveTab, restartAllTabs, veilWorkspace } from "./terminals.js";
import { refreshTree } from "./tree.js";
import { reloadActiveFile } from "./editor.js";
import { toast, notify } from "./toast.js";
import { remoteStatus } from "./remoteUi.js";
import { reconnectSession } from "./remoteStatus.js";
import { forgetHost } from "./shellPersist.js";

// One entry per surface a reset can target. `files` isn't a pane — it's the
// sidebar — but it's the surface people most often want rebuilt, so it earns
// its own target rather than being reachable only via a full reconnect.
const TARGETS = {
  terminal: { label: "Shell restarted", run: restartActiveTab },
  editor: { label: "File reloaded", run: reloadActiveFile },
  files: { label: "Files reloaded", run: refreshTree },
};

/// Reset one surface, reporting what happened. Quiet on success would be
/// wrong here: several of these are indistinguishable from a no-op when the
/// surface was fine, and an unacknowledged shortcut invites the second press
/// that people currently satisfy with a reload.
export async function resetTarget(name) {
  const target = TARGETS[name];
  if (!target) return;
  try {
    await target.run();
    toast(target.label);
  } catch (e) {
    toast(String(e), "err");
  }
}

/// Drop the active workspace's SSH connection and restart everything on it.
/// On a local workspace there's no connection to drop, so this is just "reset
/// every surface" — still the right answer to "something here is stale", and
/// it keeps one shortcut from meaning two different things per workspace.
export async function reconnectWorkspace() {
  const conn = activeConn();
  // The progress bar over every shell until they're all back: the session
  // redial and the restarts below repaint each screen several times over.
  const release = conn ? veilWorkspace(`Reconnecting to ${connLabel(conn)}`) : () => {};
  try {
    await reconnectAll(conn);
  } finally {
    release();
  }
}

async function reconnectAll(conn) {
  let session = null;
  if (conn) {
    // Unconditional by design: a half-open link our keepalives haven't timed
    // out yet still looks open from here, and asking for a reconnect is the
    // user telling us what we can't yet tell ourselves. The SSH pool (the
    // terminals') is dropped, and the workspace's conch-server session runs
    // its Retry: after a failed first connect nothing else would dial again.
    // When the server is wedged (its requests time out) or this is the
    // second ⌘⇧R in a row, it restarts the server instead.
    session = await reconnectSession(conn, { invoke, store: remoteStatus, forgetHost });
  }
  // Each step is independent — a tree that won't list must not cost you the
  // terminals that would have come back fine.
  const failed = [];
  for (const [what, run] of [
    ["terminals", restartAllTabs],
    ["files", refreshTree],
  ]) {
    try {
      await run();
    } catch {
      failed.push(what);
    }
  }
  if (session && session.state !== "connected") {
    // The chip and its menu carry the why; this only says the reconnect
    // didn't land (yet). A "remote:" key: the answer to ⌘⇧R, not one of the
    // outage's symptoms the bell keeps quietly (remoteUi.js covers).
    // onScreen: the chip shows it already, so Minimal notifications drops it.
    if (session.state === "disconnected") {
      notify({ cat: "error", key: `remote:reconnect:${connLabel(conn)}`, onScreen: true, text: `Couldn't reconnect — ${connLabel(conn)}` });
    }
    else toast(`${session.restarted ? "Restarting server" : "Reconnecting"} — ${connLabel(conn)}…`);
  } else if (failed.length) toast(`Reconnect incomplete — ${failed.join(", ")}`, "err");
  // Nothing was reconnected: saying so would be the lie that sends people
  // to quit the app when ⌘⇧R "worked" and nothing changed.
  else if (session?.unchanged) toast(`Terminals restarted — ${connLabel(conn)} was already connected`);
  else if (session?.restarted) toast(`Server restarted — ${connLabel(conn)}`);
  else toast(conn ? `Reconnected — ${connLabel(conn)}` : "Project reset");
}
