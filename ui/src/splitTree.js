// Split-tree model for the terminal pane (pure — no DOM, unit-tested in
// ui/test/splitTree.test.js). A tab's splits form a binary tree: leaves are
// shells (named by their termId), interior nodes are containers with a
// direction and a ratio. "row" lays its children side by side (a left, b
// right — what ⌘D makes), "col" stacks them (a top, b bottom — ⌘⇧D).
//
// Trees are treated as immutable: every operation returns a new root and
// leaves the argument untouched, so callers can hold the old tree across an
// await without it changing underneath them. Interior nodes are addressed by
// path — a string of "a"/"b" steps from the root ("" is the root itself) —
// which is what layout() hands back on each divider so a drag knows which
// ratio it is writing.

const MIN_RATIO = 0.05; // a ratio can't starve a side entirely
const clampRatio = (r) => Math.min(1 - MIN_RATIO, Math.max(MIN_RATIO, r));

/// A lone shell.
export const leaf = (id) => ({ id });

export const isLeaf = (node) => !!node && node.a === undefined;

/// Split the leaf holding `targetId` in `dir`, putting the existing shell on
/// the near side (left / top) and `newId` on the far side. Returns the new
/// root, or null when `targetId` isn't in the tree.
export function splitLeaf(root, targetId, dir, newId, ratio = 0.5) {
  if (!root) return null;
  if (isLeaf(root)) {
    if (root.id !== targetId) return null;
    return { dir, ratio: clampRatio(ratio), a: leaf(root.id), b: leaf(newId) };
  }
  const a = splitLeaf(root.a, targetId, dir, newId, ratio);
  if (a) return { ...root, a };
  const b = splitLeaf(root.b, targetId, dir, newId, ratio);
  if (b) return { ...root, b };
  return null;
}

/// Remove the leaf holding `id`; its sibling takes the parent's place (with
/// whatever sub-ratios it already had). Removing the root leaf returns null —
/// the tree is empty. An id not in the tree returns the root unchanged.
export function removeLeaf(root, id) {
  if (!root) return null;
  if (isLeaf(root)) return root.id === id ? null : root;
  if (isLeaf(root.a) && root.a.id === id) return root.b;
  if (isLeaf(root.b) && root.b.id === id) return root.a;
  const a = removeLeaf(root.a, id);
  if (a !== root.a) return { ...root, a };
  const b = removeLeaf(root.b, id);
  if (b !== root.b) return { ...root, b };
  return root;
}

/// Leaf ids in layout order (left-to-right, top-to-bottom).
export function leafIds(root) {
  if (!root) return [];
  if (isLeaf(root)) return [root.id];
  return [...leafIds(root.a), ...leafIds(root.b)];
}

export const count = (root) => leafIds(root).length;

/// The node at `path` ("" = root), or null when the path walks off the tree.
export function getNode(root, path) {
  let node = root;
  for (const step of path) {
    if (!node || isLeaf(node) || (step !== "a" && step !== "b")) return null;
    node = node[step];
  }
  return node ?? null;
}

/// A new root with the split at `path` re-ratioed (clamped). An invalid path
/// or a leaf at it returns the root unchanged.
export function setRatio(root, path, ratio) {
  const target = getNode(root, path);
  if (!target || isLeaf(target)) return root;
  const rebuild = (node, p) => {
    if (!p.length) return { ...node, ratio: clampRatio(ratio) };
    const step = p[0];
    return { ...node, [step]: rebuild(node[step], p.slice(1)) };
  };
  return rebuild(root, path);
}

/// Compute pixel rects for every pane and divider inside `rect` ({x,y,w,h}).
/// `gap` is the divider thickness, taken out of the split axis between the
/// two children. Each divider carries its split's path (for setRatio) and the
/// region the split occupies (so a drag can turn a pointer position into a
/// ratio without re-walking the tree).
export function layout(root, rect, gap = 0) {
  const panes = [];
  const dividers = [];
  const walk = (node, r, path) => {
    if (!node) return;
    if (isLeaf(node)) {
      panes.push({ id: node.id, x: r.x, y: r.y, w: r.w, h: r.h });
      return;
    }
    if (node.dir === "row") {
      const aw = Math.max(0, (r.w - gap) * node.ratio);
      const bw = Math.max(0, r.w - gap - aw);
      walk(node.a, { x: r.x, y: r.y, w: aw, h: r.h }, path + "a");
      dividers.push({ path, dir: "row", x: r.x + aw, y: r.y, w: gap, h: r.h, region: { ...r } });
      walk(node.b, { x: r.x + aw + gap, y: r.y, w: bw, h: r.h }, path + "b");
    } else {
      const ah = Math.max(0, (r.h - gap) * node.ratio);
      const bh = Math.max(0, r.h - gap - ah);
      walk(node.a, { x: r.x, y: r.y, w: r.w, h: ah }, path + "a");
      dividers.push({ path, dir: "col", x: r.x, y: r.y + ah, w: r.w, h: gap, region: { ...r } });
      walk(node.b, { x: r.x, y: r.y + ah + gap, w: r.w, h: bh }, path + "b");
    }
  };
  walk(root, rect, "");
  return { panes, dividers };
}

/// The neighbouring leaf in `direction` ("left" | "right" | "up" | "down")
/// from the leaf holding `fromId`, or null at the tree's edge. Geometric, not
/// structural: panes are laid out in a unit box and the winner is the nearest
/// pane strictly on that side whose orthogonal span overlaps the source —
/// ties go to the larger overlap, so focus lands where the eye expects.
export function navigate(root, fromId, direction) {
  const { panes } = layout(root, { x: 0, y: 0, w: 1, h: 1 }, 0);
  const from = panes.find((p) => p.id === fromId);
  if (!from) return null;
  const EPS = 1e-9;
  const horizontal = direction === "left" || direction === "right";
  // Signed distance from `from`'s facing edge to the candidate's near edge.
  const ahead = (p) => {
    if (direction === "right") return p.x - (from.x + from.w);
    if (direction === "left") return from.x - (p.x + p.w);
    if (direction === "down") return p.y - (from.y + from.h);
    return from.y - (p.y + p.h);
  };
  const overlap = (p) =>
    horizontal
      ? Math.min(from.y + from.h, p.y + p.h) - Math.max(from.y, p.y)
      : Math.min(from.x + from.w, p.x + p.w) - Math.max(from.x, p.x);
  let best = null;
  for (const p of panes) {
    if (p.id === fromId || ahead(p) < -EPS || overlap(p) <= EPS) continue;
    if (!best || ahead(p) < ahead(best) - EPS ||
        (Math.abs(ahead(p) - ahead(best)) <= EPS && overlap(p) > overlap(best)))
      best = p;
  }
  return best?.id ?? null;
}

/// Structure, ratios, AND leaf identity. A leaf used to serialize to 0 —
/// deliberately, because ids were per-run counters that meant nothing across
/// a restart. They mean something now: a leaf id is a durable pane key
/// (shellKeys.js) naming a shell that can outlive the app, so persisting it
/// is what lets the next launch re-attach this pane to its own shell instead
/// of stranding it.
export function serialize(root) {
  if (!root) return null;
  if (isLeaf(root)) return root.id;
  return { d: root.dir, r: root.ratio, a: serialize(root.a), b: serialize(root.b) };
}

/// Leaf keys of a SERIALIZED tree, without building one.
///
/// Boot reconciliation needs the pane keys of every workspace, not just the
/// one being restored (see shellReconcile.js) — and the others are only ever
/// serialized data, since a parked workspace's tree is not deserialized until
/// you switch to it. Reading them here keeps the storage format's shape known
/// to exactly one module. Malformed nodes contribute nothing rather than
/// throwing: this feeds an orphan sweep, and the safe failure is to under-
/// report (leak a session) rather than over-report.
export function serializedLeafKeys(data, out = []) {
  if (typeof data === "string") {
    if (data) out.push(data);
  } else if (data && typeof data === "object") {
    serializedLeafKeys(data.a, out);
    serializedLeafKeys(data.b, out);
  }
  return out;
}

/// Rebuild a tree from serialize()'s output. Anything malformed — from an old
/// format or hand-edited storage — returns null rather than a half-tree.
///
/// Legacy payloads (leaf === 0) are REJECTED, not migrated. A tree whose
/// leaves carry no keys cannot name its shells, and inventing keys for it
/// would claim panes that have no sessions behind them; the layout is
/// discarded and the workspace opens on a default tab. This is a one-time
/// upgrade cost, and it is the whole reason `0` is not simply tolerated here.
///
/// `seen` rejects duplicate keys. Two leaves sharing a key would collide in
/// the tab's pane Map AND in the backend's session map — one xterm silently
/// losing its shell to another. Pass one Set across every tab of a workspace
/// so the check spans tabs, which is the scope the backend map actually has.
export function deserialize(data, seen = new Set()) {
  if (typeof data === "string") {
    if (!data || seen.has(data)) return null;
    seen.add(data);
    return leaf(data);
  }
  if (!data || typeof data !== "object") return null;
  if (data.d !== "row" && data.d !== "col") return null;
  if (typeof data.r !== "number" || !isFinite(data.r)) return null;
  const a = deserialize(data.a, seen);
  if (!a) return null;
  const b = deserialize(data.b, seen);
  if (!b) return null;
  return { dir: data.d, ratio: clampRatio(data.r), a, b };
}
