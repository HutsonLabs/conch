// Per-workspace Claude trust (docs/claude-2.1.226-protocol-notes.md §1).
//
// Headless Claude sessions in a dir the CLI doesn't trust silently skip
// project hooks, the status line, `permissions.additionalDirectories`, and
// repo-scoped allow rules — nothing errors, features are just inert. The
// backend exposes claude_trust_status / claude_trust_grant (a safe
// read-modify-write of ~/.claude.json on the anchor's host), and this module
// owns the UX around them: a one-time offer when a workspace is anchored,
// a per-(connection|path) memory of "no thanks" in uistate so an anchor never
// nags twice, and the silent parent→worktree grant for background agents.
//
// Everything here is fire-and-forget from the caller's point of view: trust
// is a nicety, and anchoring / spawning never waits on it.
import { invoke } from "./tauri.js";
import { toast, confirmDialog } from "./toast.js";
import { getUiState, saveUiState } from "./uistate.js";

/// Stable uistate key for a workspace: `<user>@<host>:<port>|<path>` for an
/// SSH connection, `local|<path>` otherwise. Only needs to be stable for this
/// store — it deliberately doesn't have to match the backend's pool key.
export function trustKey(conn, path) {
  const c = conn ? `${conn.user ?? ""}@${conn.host}:${conn.port ?? 0}` : "local";
  return `${c}|${path}`;
}

function declinedMap() {
  const m = getUiState().claudeTrustDeclined;
  return m && typeof m === "object" ? m : {};
}

export function isTrustDeclined(conn, path) {
  return !!declinedMap()[trustKey(conn, path)];
}

function rememberTrustDecline(conn, path) {
  saveUiState({ claudeTrustDeclined: { ...declinedMap(), [trustKey(conn, path)]: true } });
}

function forgetTrustDecline(conn, path) {
  const m = { ...declinedMap() };
  delete m[trustKey(conn, path)];
  saveUiState({ claudeTrustDeclined: m });
}

/// Mark the folder trusted in ~/.claude.json on its host. Errors are strings
/// worth reading (a locked or corrupt ~/.claude.json), so they toast verbatim.
/// Clears any remembered decline — the user just changed their mind.
export async function grantTrust(path, conn) {
  try {
    await invoke("claude_trust_grant", { path, conn: conn ?? null });
    forgetTrustDecline(conn, path);
    return true;
  } catch (e) {
    toast(String(e), "err");
    return false;
  }
}

/// The anchor-time affordance: if the folder is untrusted (and this anchor
/// hasn't declined before), ask once. Callers do NOT await this — the anchor
/// is already live; trust only decides whether its Claude sessions get the
/// repo's hooks/settings.
export async function offerTrust(path, conn) {
  if (!path || isTrustDeclined(conn, path)) return;
  let status;
  try {
    status = await invoke("claude_trust_status", { path, conn: conn ?? null });
  } catch {
    return; // old CLI / unreadable ~/.claude.json — nothing to offer, stay quiet
  }
  if (!status || status.trusted) return;
  const ok = await confirmDialog({
    title: "Trust this folder for Claude?",
    body:
      "Until trusted, Claude sessions here skip project hooks, status line, " +
      "extra allowed directories, and repo permission rules.",
    confirmLabel: "Trust folder",
  });
  if (ok) await grantTrust(path, conn);
  else rememberTrustDecline(conn, path);
}

/// Worktree-agent spawn path. A fresh worktree inherits nothing from the
/// parent repo's trust (the CLI keys ~/.claude.json entries by exact cwd), so
/// the worktree dir itself is checked. When the parent repo is trusted —
/// including "just granted a moment ago" via the anchor dialog — the worktree
/// is granted silently, WITHOUT a second dialog: one consent covers the tree
/// it spawned. Only an untrusted parent falls back to the (decline-aware)
/// offer.
export async function ensureWorktreeTrust(repoPath, wtPath, conn) {
  let wt;
  try {
    wt = await invoke("claude_trust_status", { path: wtPath, conn: conn ?? null });
  } catch {
    return; // registry/CLI too old — degrade silently
  }
  if (!wt || wt.trusted) return;
  let parent = null;
  try {
    parent = await invoke("claude_trust_status", { path: repoPath, conn: conn ?? null });
  } catch {
    // fall through to the explicit offer below
  }
  if (parent?.trusted) {
    await grantTrust(wtPath, conn);
    return;
  }
  await offerTrust(wtPath, conn);
}
