// Pure logic for adopting an authoritative anchors doc from the backend.
//
// The backend owns anchors.json: every mutation (from this client or any
// other — the GUI webview and serve-web browsers share one backend) returns
// and broadcasts the full doc with a monotonically increasing `rev`. This
// module decides how a client folds that doc into its local view; it is DOM-
// free so bun can test it directly.

/// Should `incoming` (a doc carrying `rev` + `epoch`) replace what we have at
/// `local` ({ rev, epoch })? Stale and duplicate echoes — including the
/// broadcast of our own mutation, whose rev we already adopted from the
/// invoke response — say no. But revs only order docs within one backend
/// lifetime: a restarted backend starts over at rev 1 while a reconnected web
/// page still remembers rev 57, so a changed `epoch` means "different life —
/// adopt regardless of rev".
export function shouldAdopt(local, incoming) {
  if (typeof incoming?.rev !== "number") return false;
  if (incoming.epoch != null && incoming.epoch !== local.epoch) return true;
  return incoming.rev > local.rev;
}

/// Fold a backend `aliases` payload ({ mintedId: survivorId, ... }) into the
/// session's alias map. Existing entries pointing at a freshly re-aliased id
/// are flattened, so resolveAlias never has to walk more than one hop and
/// chains (X→Y, later Y→Z) still land on the final survivor.
export function mergeAliases(map, incoming) {
  if (!incoming || typeof incoming !== "object") return map;
  for (const [from, to] of Object.entries(incoming)) {
    if (typeof to !== "string" || from === to) continue;
    map.set(from, map.get(to) ?? to);
    for (const [k, v] of map) {
      if (v === from) map.set(k, map.get(from));
    }
  }
  return map;
}

/// Resolve an anchor id through the alias map: a minted id the backend
/// collapsed away resolves to its survivor; anything else is itself.
export function resolveAlias(map, id) {
  return (id != null && map.get(id)) || id;
}

/// Fold an authoritative doc into local state.
///
/// The anchor list is the backend's, verbatim. The active anchor stays
/// per-client view state: another client switching its workspace must not
/// yank this window over to it, so the local choice survives as long as its
/// anchor still exists, and only a vanished anchor falls back to the doc's
/// active (then the first anchor, then null).
///
/// Returns { state, activeChanged } — activeChanged means the anchor this
/// client is looking at is no longer the same place (different id, path, or
/// connection), so panels need the change broadcast.
export function adoptDoc(local, incoming) {
  const anchors = Array.isArray(incoming.anchors) ? incoming.anchors : [];
  const has = (id) => id != null && anchors.some((a) => a.id === id);
  const activeAnchorId = has(local.activeAnchorId)
    ? local.activeAnchorId
    : has(incoming.activeAnchorId)
      ? incoming.activeAnchorId
      : anchors[0]?.id ?? null;

  const prev = local.anchors.find((a) => a.id === local.activeAnchorId) ?? null;
  const next = anchors.find((a) => a.id === activeAnchorId) ?? null;
  const activeChanged =
    activeAnchorId !== local.activeAnchorId ||
    prev?.path !== next?.path ||
    JSON.stringify(prev?.connection ?? null) !== JSON.stringify(next?.connection ?? null);

  return { state: { anchors, activeAnchorId }, activeChanged };
}
