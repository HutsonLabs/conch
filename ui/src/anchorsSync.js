// Pure logic for adopting an authoritative anchors doc from the backend.
//
// The backend owns anchors.json: every mutation (from this client or any
// other — the GUI webview and serve-web browsers share one backend) returns
// and broadcasts the full doc with a monotonically increasing `rev`. This
// module decides how a client folds that doc into its local view; it is DOM-
// free so bun can test it directly.
import { namesPlace, landing, locationKey } from "./locations.js";
import { LOCAL_HOST, hostKey } from "./hostPaths.js";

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
/// anchor still exists — "No project" included. A vanished anchor lands where
/// removing it here would (locations.js landing): the doc's active if it is
/// at the same location, else the most recent project left there, else No
/// project there — or on this machine once that location is gone. The
/// selected location is the same kind of state, kept while it names a place,
/// else the doc's, else local.
///
/// Returns { state, activeChanged } — activeChanged means the anchor this
/// client is looking at is no longer the same place (different id, path, or
/// connection), so panels need the change broadcast.
export function adoptDoc(local, incoming) {
  const anchors = Array.isArray(incoming.anchors) ? incoming.anchors : [];
  // Saved servers (anchors.rs upsertServer / removeServer) are shared state
  // like the anchor list, so they are the backend's verbatim too.
  const servers = Array.isArray(incoming.servers) ? incoming.servers : [];
  // And the Spaces forges Open in term.hut may open from (trustForge).
  const trustedForges = Array.isArray(incoming.trustedForges) ? incoming.trustedForges : [];
  // And this device's names for its places (nameServer).
  const serverNames = serverNamesOf(incoming);

  const prev = local.anchors.find((a) => a.id === local.activeAnchorId) ?? null;
  let activeAnchorId = local.activeAnchorId ?? null;
  let location = [local.location, incoming.location].find((l) => namesPlace({ anchors, servers }, l)) ?? LOCAL_HOST;
  if (activeAnchorId != null && !anchors.some((a) => a.id === activeAnchorId)) {
    const from = prev ? locationKey(prev.connection) : location;
    ({ id: activeAnchorId, location } = landing({ anchors, servers }, from, incoming.activeAnchorId));
  }

  const next = anchors.find((a) => a.id === activeAnchorId) ?? null;
  const activeChanged =
    activeAnchorId !== local.activeAnchorId ||
    prev?.path !== next?.path ||
    JSON.stringify(prev?.connection ?? null) !== JSON.stringify(next?.connection ?? null);

  return { state: { anchors, activeAnchorId, servers, location, trustedForges, serverNames }, activeChanged };
}

/// Which names the phone sheet once kept in localStorage (`old`, connKey →
/// name) move into the doc: those of a server `snap` (anchorsSnapshot) still
/// knows — saved, or named by a project — that has no name there yet. A
/// name for a server since forgotten stays behind. `[conn, name]` pairs.
export function namesToMigrate(old, snap) {
  if (!old || typeof old !== "object" || Array.isArray(old)) return [];
  const known = new Map();
  for (const c of [...(snap.servers ?? []), ...(snap.anchors ?? []).map((a) => a.connection).filter(Boolean)]) {
    known.set(hostKey(c), c);
  }
  const named = serverNamesOf(snap);
  return Object.entries(old)
    .filter(([k, name]) => typeof name === "string" && name.trim() && known.has(k) && !named[k])
    .map(([k, name]) => [known.get(k), name.trim()]);
}

/// A doc's `serverNames` (hostKey → name), or none for a doc from before
/// names or a malformed one.
export function serverNamesOf(doc) {
  const n = doc?.serverNames;
  return n && typeof n === "object" && !Array.isArray(n) ? n : {};
}
