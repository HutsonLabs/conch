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

/// Which anchor a client should be standing in, given the anchor list and the
/// id it believes it is on.
///
/// Null is not a missing answer — it is "No project", the terminal-only
/// destination the switcher offers — so it is kept, not filled in. Only an id
/// naming an anchor that no longer exists is dangling, and only that falls
/// back: to the alternatives the caller offers, then the first anchor, then
/// "No project" again because there is nothing left to stand in.
export function healActive(anchors, activeId, ...fallbacks) {
  const has = (id) => id != null && anchors.some((a) => a.id === id);
  if (activeId == null || has(activeId)) return activeId ?? null;
  for (const f of fallbacks) if (has(f)) return f;
  return anchors[0]?.id ?? null;
}

/// Fold an authoritative doc into local state.
///
/// The anchor list is the backend's, verbatim. The active anchor stays
/// per-client view state: another client switching its workspace must not
/// yank this window over to it, so the local choice survives as long as its
/// anchor still exists — "No project" included — and only a vanished anchor
/// falls back to the doc's active (then the first anchor, then "No project").
///
/// Returns { state, activeChanged } — activeChanged means the anchor this
/// client is looking at is no longer the same place (different id, path, or
/// connection), so panels need the change broadcast.
export function adoptDoc(local, incoming) {
  const anchors = Array.isArray(incoming.anchors) ? incoming.anchors : [];
  const activeAnchorId = healActive(anchors, local.activeAnchorId, incoming.activeAnchorId);

  const prev = local.anchors.find((a) => a.id === local.activeAnchorId) ?? null;
  const next = anchors.find((a) => a.id === activeAnchorId) ?? null;
  const activeChanged =
    activeAnchorId !== local.activeAnchorId ||
    prev?.path !== next?.path ||
    JSON.stringify(prev?.connection ?? null) !== JSON.stringify(next?.connection ?? null);

  return { state: { anchors, activeAnchorId }, activeChanged };
}

/// What this device's workspace list must become, given one paired device's
/// workspace document. Pure, so the reconciliation rules can be asserted
/// without a DOM, a backend, or a second machine.
///
/// `mint(path)` builds the anchor body (anchors.js owns id minting and the
/// anchor shape); `origin` is stamped here so the caller cannot forget it —
/// an un-stamped mirror is indistinguishable from a workspace the user opened
/// by hand, and unpairing would then take theirs with it.
///
/// Only the device's LOCAL, top-level folders cross:
///   - its SSH workspaces name hosts this machine may have no route to,
///   - its own mirrors are somebody else's news twice removed,
///   - its worktree children are re-derived here from the repo.
///
/// Identity is the path. Anchor ids are minted per-document and mean nothing
/// in another one.
export function mirrorOps(anchors, peerId, doc, mint) {
  const wanted = (doc?.anchors ?? [])
    .filter((a) => !a.connection && !a.parentId && typeof a.path === "string" && a.path)
    .map((a) => a.path);
  const unique = [...new Set(wanted)];
  const mine = anchors.filter((a) => a.origin === peerId);
  const keep = new Set(unique);

  const removed = mine.filter((a) => !keep.has(a.path));
  const have = new Set(mine.filter((a) => keep.has(a.path)).map((a) => a.path));
  const added = unique
    .filter((p) => !have.has(p))
    .map((path) => ({ ...mint(path), origin: peerId }));

  const ops = [
    ...removed.map((a) => ({ op: "remove", id: a.id })),
    ...added.map((anchor) => ({ op: "upsert", anchor })),
  ];
  const next = anchors.filter((a) => !removed.includes(a)).concat(added);
  return { ops, anchors: next, removed, added };
}
