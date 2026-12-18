// Per-workspace Claude trust (docs/claude-2.1.226-protocol-notes.md §1).
//
// Headless Claude sessions in a dir the CLI doesn't trust silently skip
// project hooks, the status line, `permissions.additionalDirectories`, and
// repo-scoped allow rules — nothing errors, features are just inert. The
// backend exposes claude_trust_status / claude_trust_grant (a safe
// read-modify-write of ~/.claude.json on the anchor's host), and this module
// owns the UX around them: a one-time offer where trust is actually needed,
// and a per-(connection|path) memory of "no thanks" in uistate so a folder
// never nags twice.
//
// Where it is needed: an unattended agent — the new-agent dialog (⌘⇧N) and
// `conch agent run` behind it — runs headless, where an untrusted folder's
// hooks and settings silently don't apply. An interactive `claude` in a
// terminal tab asks for trust itself, in its own TUI, and ghost text runs in
// a temp dir; so opening a project asks nothing (it once did, on every
// untrusted folder). The project menu's "Trust folder for Claude" is the
// manual way, and the way back from a "not now".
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
/// `ask` is the invoke to use (newAgent.js passes its test seam).
export async function grantTrust(path, conn, { ask = invoke } = {}) {
  try {
    await ask("claude_trust_grant", { path, conn: conn ?? null });
    forgetTrustDecline(conn, path);
    return true;
  } catch (e) {
    toast(String(e), "err");
    return false;
  }
}

/// The background agent's affordance (newAgent.js, before it launches): if
/// the folder is untrusted (and hasn't been declined before), ask once.
/// Resolves when answered — the launch waits, since trust granted after the
/// agent starts would be too late for it — and never throws: a question it
/// can't ask (an old CLI, an unreadable ~/.claude.json) is no question.
export async function offerTrust(path, conn, { ask = invoke, confirm = confirmDialog } = {}) {
  if (!path || isTrustDeclined(conn, path)) return;
  let status;
  try {
    status = await ask("claude_trust_status", { path, conn: conn ?? null });
  } catch {
    return; // old CLI / unreadable ~/.claude.json — nothing to offer, stay quiet
  }
  if (!status || status.trusted) return;
  const ok = await confirm({
    title: "Trust this folder for Claude?",
    body:
      "An agent started from here runs unattended, and in an untrusted folder it skips " +
      "the project's hooks, status line, extra allowed directories, and permission rules.",
    confirmLabel: "Trust folder",
  });
  if (ok) await grantTrust(path, conn, { ask });
  else rememberTrustDecline(conn, path);
}
