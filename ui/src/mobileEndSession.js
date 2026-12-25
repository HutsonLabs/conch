// Ending sessions on the phone: the session's ⋯ › Close session, the ✕ on a
// project's Sessions rows, and the project's ⋯ › Close all sessions. One
// question (sessionMenuModel.js closePrompt / closeAllPrompt), then the
// holders end through shellPersist.stopSessions, as the desktop's Sessions
// view ends one, and their tabs close here and in the host's layout, so on
// every device. A failure says so and leaves the tabs.
//
// A target: `{ session, tid, title, agent, status, other }`: the shell's
// host-side name (null: a plain shell, which ends with its tab), its tab
// here (null: none shows it), and whether another device started it.
import { stopSessions } from "./shellPersist.js";
import { closeTabQuietly } from "./terminals.js";
import { refreshAgentCards } from "./agentStore.js";
import { toast, confirmDialog } from "./toast.js";
import { closePrompt, closeAllPrompt } from "./sessionMenuModel.js";

/// End `targets` on `conn`'s host after asking once. `onEnded` runs before
/// the tabs go (the session screen pops first). Whether they ended.
export async function endSessions(targets, { conn = null, project = "", onEnded = null } = {}) {
  if (!targets.length) return false;
  const ask = targets.length === 1 ? closePrompt({ ...targets[0], project }) : closeAllPrompt(targets, project);
  if (!(await confirmDialog({ ...ask, danger: true }))) return false;
  const names = targets.map((t) => t.session).filter(Boolean);
  try {
    await stopSessions(names, conn);
  } catch (e) {
    toast(`Couldn't close ${targets.length === 1 ? "the session" : "those sessions"} — ${e}`, "err");
    return false;
  }
  onEnded?.();
  for (const t of targets) if (t.tid != null) closeTabQuietly(t.tid);
  refreshAgentCards();
  return true;
}
