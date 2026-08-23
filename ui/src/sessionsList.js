// Pure logic for the sessions the fleet only watches: which rows of the CLI's
// own registry term.hut does not already own, and how one of them reads. No
// DOM — everything here is exercised by ui/test/sessionsList.test.js.

/// Registry rows (`claude agents --json` via claude_agents_registry) that
/// term.hut does not already own, i.e. running sessions started outside the
/// app. Rows are { pid, cwd, kind, startedAt (epoch millis), sessionId,
/// name }. Ownership is decided by sessionId against every agent dir term.hut
/// tracks, with a pid belt for its own agents whose meta hasn't recorded a
/// session id yet. Rows without a
/// sessionId are unmatchable, so they're kept — better a duplicate than a
/// hidden session. Not-an-array (old CLI, Err) → empty; newest first.
///
/// Rows the backend probed and found dead (`live: false`, stamped from the
/// pid by claude_agents_registry) are dropped. The registry keeps a row for
/// any session that didn't shut down cleanly, and these rows are watch-only —
/// no agent dir, no verbs, nothing to clear them with — so a crashed session
/// otherwise sat in the fleet reading `working` forever. Only an explicit
/// `false` prunes: a CLI too old to report a pid stamps nothing, and silence
/// is not evidence of death.
export function externalSessions(registry, { sessionIds = [], pids = [] } = {}) {
  if (!Array.isArray(registry)) return [];
  const sids = new Set(sessionIds.filter(Boolean));
  const known = new Set(pids.filter((p) => p != null));
  return registry
    .filter((r) => r && typeof r === "object")
    .filter((r) => r.live !== false)
    .filter((r) => !(r.sessionId && sids.has(r.sessionId)) && !known.has(r.pid))
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

/// Badge + status word for one registry row. CLI 2.1.233→2.1.237 grew the
/// rows optional `status` ("busy" while a turn runs, "idle" between turns),
/// `state`, `kind` ("background" for headless jobs) and a short `id`
/// (claude-2.1.237-protocol-notes.md §3). Pre-237 registries carry none of
/// them, so absence keeps the old rendering: a green dot and no word — the
/// row said only "this process exists", and for an old CLI that is still all
/// we know. `state` refines a busy row's word when present ("working"), but
/// never invents activity for a row whose status is missing.
export function externalStateMeta(row) {
  const status = typeof row?.status === "string" ? row.status : "";
  const state = typeof row?.state === "string" ? row.state : "";
  if (status === "idle") return { cls: "abadge-idle", word: "idle" };
  if (status === "busy") return { cls: "abadge-working", word: state || "busy" };
  return { cls: "abadge-working", word: "" };
}
