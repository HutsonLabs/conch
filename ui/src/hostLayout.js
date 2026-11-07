// A project's layout as the host keeps it (hut_core::layout, #57;
// docs/hut-server-next.html §6, phase 5 "host layout"), read by the app
// (#58). Pure: no DOM, no invoke. ui/test/hostLayout.test.js pins it.
//
// The document: `{v, project, rev, tabs: [{id, label?, root}], next_tab}`, a
// node being `{pane: holderId}`, `{agent: id}` or `{split: {dir, ratio, a,
// b}}`. A remote workspace's terminal tabs are built from it, and every
// change any client makes is an op the host applies in order, bumps `rev`
// by, and pushes as `layout.changed`. `applyOp` here is a port of
// `Layout::apply`, so the app applies a change exactly as the host did: the
// host's logged op already says what it decided (a new tab's id, its index),
// so replaying the log on the previous document gives the same document.
//
// Leaves are holder ids (`hut_<install>_<paneKey>`, shellKeys.js
// sessionName), not the app's pane keys: a pane another device opened lives
// in that device's holder, and only its full name finds it. The app's split
// tree (splitTree.js) stays keyed by pane key, as everywhere else, with the
// holder of each key beside it (`holders`). Pane keys are minted at random
// per device, so two installs' keys never collide.
//
// What the doc models round-trips losslessly: tabs and their order, each
// split's direction and share, the tab's rename. What it lacks stays the
// app's own: which tab and split has focus, the panels' placement, a
// watched read-only tab (paneLinkUi.js), a broadcast. An agent leaf, or a
// name the app can't read, is not shown (its sibling takes the room) and
// marks its tab not `exact`, so the app never sends a resize by a path that
// would mean another split on the host.

const MIN_RATIO = 0.05;
const MAX_ID_LEN = 256;
export const SCHEMA = 1;

const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

const refuse = (why) => {
  throw new Error(why);
};

function checkId(what, id) {
  // eslint-disable-next-line no-control-regex
  if (typeof id !== "string" || !id || id.length > MAX_ID_LEN || /[\u0000-\u001f\u007f-\u009f]/.test(id)) {
    refuse(`bad ${what} id: ${JSON.stringify(id)}`);
  }
}

function checkRatio(r) {
  if (typeof r !== "number" || !Number.isFinite(r)) refuse(`bad ratio: ${r}`);
  return Math.min(1 - MIN_RATIO, Math.max(MIN_RATIO, r));
}

/// A project nobody has laid out yet.
export function emptyLayout(project) {
  return { v: SCHEMA, project, rev: 0, tabs: [], next_tab: 1 };
}

const isSplit = (n) => !!n && typeof n === "object" && "split" in n;

/// The pane or agent id of a leaf, null for a split.
export function leafId(n) {
  if (!n || typeof n !== "object") return null;
  if (typeof n.pane === "string") return n.pane;
  if (typeof n.agent === "string") return n.agent;
  return null;
}

function leaves(n, out = []) {
  if (isSplit(n)) {
    leaves(n.split.a, out);
    leaves(n.split.b, out);
  } else {
    const id = leafId(n);
    if (id != null) out.push(id);
  }
  return out;
}

/// Every leaf id of a document, tab by tab.
export function leafIdsOf(doc) {
  return (doc?.tabs ?? []).flatMap((t) => leaves(t.root));
}

const contains = (n, id) => (isSplit(n) ? contains(n.split.a, id) || contains(n.split.b, id) : leafId(n) === id);

function splitAt(n, target, dir, ratio, add) {
  if (isSplit(n)) {
    const s = n.split;
    return contains(s.a, target)
      ? { split: { ...s, a: splitAt(s.a, target, dir, ratio, add) } }
      : { split: { ...s, b: splitAt(s.b, target, dir, ratio, add) } };
  }
  return { split: { dir, ratio, a: n, b: add } };
}

/// `n` without leaf `id` (which is in it); null when `n` was that leaf.
function without(n, id) {
  if (!isSplit(n)) return null;
  const s = n.split;
  if (contains(s.a, id)) {
    const a = without(s.a, id);
    return a ? { split: { ...s, a } } : s.b;
  }
  const b = without(s.b, id);
  return b ? { split: { ...s, b } } : s.a;
}

function findLeaf(n, id) {
  if (isSplit(n)) return findLeaf(n.split.a, id) ?? findLeaf(n.split.b, id);
  return leafId(n) === id ? n : null;
}

/// The node at `path` (`a`/`b` steps) when it is a split, rebuilt by `fn`.
function atPath(n, path, fn) {
  if (!isSplit(n)) return null;
  if (!path) return fn(n);
  const step = path[0];
  if (step !== "a" && step !== "b") return null;
  const inner = atPath(n.split[step], path.slice(1), fn);
  return inner && { split: { ...n.split, [step]: inner } };
}

/// Apply `op` to `doc`: `{doc, change}`, the new document (rev bumped) and
/// the op as logged, with what the host chose filled in. Throws, leaving
/// `doc` as it was, for an op the host would refuse. `doc` is never changed.
export function applyOp(doc, op) {
  const d = clone(doc);
  d.tabs ??= [];
  d.next_tab ??= 0;
  const o = clone(op);
  const tabIndex = (id) => {
    const i = d.tabs.findIndex((t) => t.id === id);
    if (i < 0) refuse(`no tab ${id} in the layout`);
    return i;
  };
  const tabOf = (id) => {
    const i = d.tabs.findIndex((t) => contains(t.root, id));
    if (i < 0) refuse(`no ${id} in the layout`);
    return i;
  };
  const mint = (asked) => {
    if (asked != null) {
      checkId("tab", asked);
      if (d.tabs.some((t) => t.id === asked)) refuse(`tab ${asked} is already in the layout`);
      return asked;
    }
    for (;;) {
      const n = Math.max(d.next_tab, 1);
      d.next_tab = n + 1;
      const id = `t${n}`;
      if (!d.tabs.some((t) => t.id === id)) return id;
    }
  };
  const openTab = (asked, index, root) => {
    const id = mint(asked);
    // A replayed op names the tab the host minted; counting it keeps the
    // next minted id the same on every copy.
    const m = /^t\+?(\d+)$/.exec(id);
    if (m) d.next_tab = Math.max(d.next_tab, Number(m[1]) + 1);
    const at = Math.min(index ?? d.tabs.length, d.tabs.length);
    d.tabs.splice(at, 0, { id, root });
    return [id, at];
  };
  const takeLeaf = (t, id) => {
    const tab = d.tabs[t];
    const node = findLeaf(tab.root, id);
    const rest = without(tab.root, id);
    if (rest) tab.root = rest;
    else d.tabs.splice(t, 1);
    return node;
  };
  const dirOf = (v) => (v === undefined ? "row" : v === "row" || v === "col" ? v : refuse(`bad dir: ${v}`));
  switch (o?.op) {
    case "split": {
      const id = leafId(o.leaf);
      if (id == null || isSplit(o.leaf)) refuse("a split adds a pane or an agent, not a split");
      checkId("leaf", id);
      if (d.tabs.some((t) => contains(t.root, id))) refuse(`${id} is already in the layout`);
      o.dir = dirOf(o.dir);
      o.ratio = checkRatio(o.ratio ?? 0.5);
      if (o.target == null) {
        const [tab, index] = openTab(o.tab, o.index, o.leaf);
        o.tab = tab;
        o.index = index;
      } else {
        const t = tabOf(o.target);
        if (o.tab != null && o.tab !== d.tabs[t].id) refuse(`${o.target} is not in tab ${o.tab}`);
        d.tabs[t].root = splitAt(d.tabs[t].root, o.target, o.dir, o.ratio, o.leaf);
        o.tab = d.tabs[t].id;
        delete o.index;
      }
      break;
    }
    case "close": {
      if (o.leaf != null) {
        const t = tabOf(o.leaf);
        if (o.tab != null && o.tab !== d.tabs[t].id) refuse(`${o.leaf} is not in tab ${o.tab}`);
        o.tab = d.tabs[t].id;
        takeLeaf(t, o.leaf);
      } else if (o.tab != null) {
        d.tabs.splice(tabIndex(o.tab), 1);
      } else {
        refuse("a close names a leaf or a tab");
      }
      break;
    }
    case "move": {
      o.ratio = checkRatio(o.ratio ?? 0.5);
      o.dir = dirOf(o.dir);
      if (o.leaf == null) {
        if (o.tab == null || o.index == null) refuse("a move names a leaf, or a tab and an index");
        const from = tabIndex(o.tab);
        const to = Math.min(o.index, d.tabs.length - 1);
        const [moved] = d.tabs.splice(from, 1);
        d.tabs.splice(to, 0, moved);
        o.index = to;
      } else if (o.target != null) {
        if (o.leaf === o.target) refuse(`${o.leaf} can't be split with itself`);
        const from = tabOf(o.leaf);
        tabOf(o.target);
        const node = takeLeaf(from, o.leaf);
        const to = tabOf(o.target);
        d.tabs[to].root = splitAt(d.tabs[to].root, o.target, o.dir, o.ratio, node);
        o.tab = d.tabs[to].id;
        delete o.index;
        delete o.to_tab;
      } else {
        const from = tabOf(o.leaf);
        const node = takeLeaf(from, o.leaf);
        const [tab, index] = openTab(o.to_tab, o.index, node);
        o.to_tab = tab;
        o.index = index;
        delete o.tab;
      }
      break;
    }
    case "rename": {
      const t = tabIndex(o.tab);
      const label = o.label && o.label.text ? o.label : null;
      if (label) {
        checkId("label mode", label.mode);
        if (typeof label.text !== "string" || label.text.length > MAX_ID_LEN) refuse("label too long");
        d.tabs[t].label = { mode: label.mode, text: label.text };
      } else {
        delete d.tabs[t].label;
      }
      o.label = label;
      break;
    }
    case "resize": {
      const t = tabIndex(o.tab);
      o.ratio = checkRatio(o.ratio);
      o.path ??= "";
      const root = atPath(d.tabs[t].root, o.path, (n) => ({ split: { ...n.split, ratio: o.ratio } }));
      if (!root) refuse(`no split at ${JSON.stringify(o.path)} in tab ${o.tab}`);
      d.tabs[t].root = root;
      break;
    }
    default:
      refuse(`unknown op: ${o?.op}`);
  }
  d.rev = (d.rev ?? 0) + 1;
  return { doc: d, change: { rev: d.rev, ...o } };
}

/// `doc` with the host's logged `changes` (`{rev, op, …}`, oldest first)
/// applied: those at or below its rev are already in it. Null when they
/// don't follow on from its rev (some were missed) or one won't apply:
/// the caller asks the host again.
export function applyChanges(doc, changes) {
  let d = doc;
  for (const c of changes ?? []) {
    if (c.rev <= d.rev) continue;
    if (c.rev !== d.rev + 1) return null;
    const { rev: _rev, ...op } = c;
    try {
      d = applyOp(d, op).doc;
    } catch {
      return null;
    }
  }
  return d;
}

const HOLDER_RE = /^hut_(?:([a-z0-9]{4,24})_)?(sh_[a-z0-9]{6,32})$/;

/// `{key, install}` of a holder id (`hut_<install>_<paneKey>`, or a local
/// `hut_<paneKey>` with install null); null for anything else.
export function parseHolder(id) {
  const m = typeof id === "string" ? HOLDER_RE.exec(id) : null;
  return m ? { key: m[2], install: m[1] ?? null } : null;
}

/// A doc node as the app's split tree, its holders by pane key, and whether
/// every leaf could be shown. `seen` keeps a key to one leaf across a doc.
function toTree(n, holders, seen, state) {
  if (isSplit(n)) {
    const { dir, ratio, a, b } = n.split;
    const ta = toTree(a, holders, seen, state);
    const tb = toTree(b, holders, seen, state);
    if (!ta || !tb) return ta ?? tb;
    return { dir: dir === "col" ? "col" : "row", ratio: checkRatioSafe(ratio), a: ta, b: tb };
  }
  const p = typeof n?.pane === "string" ? parseHolder(n.pane) : null;
  if (!p || seen.has(p.key)) {
    state.exact = false;
    return null;
  }
  seen.add(p.key);
  holders[p.key] = n.pane;
  return { id: p.key };
}

const checkRatioSafe = (r) => (typeof r === "number" && Number.isFinite(r) ? Math.min(1 - MIN_RATIO, Math.max(MIN_RATIO, r)) : 0.5);

/// The doc's tabs as the app shows them: `[{id, label, tree, holders,
/// exact}]`, `tree` a splitTree.js tree keyed by pane key and `holders`
/// each key's holder id. A tab with nothing the app can show is left out.
export function docView(doc) {
  const seen = new Set();
  const out = [];
  for (const t of doc?.tabs ?? []) {
    const holders = {};
    const state = { exact: true };
    const tree = toTree(t.root, holders, seen, state);
    if (!tree) continue;
    out.push({ id: t.id, label: t.label ?? null, tree, holders, exact: state.exact });
  }
  return out;
}

/// The app's split tree as a doc node, each key named by `holderOf(key)`.
export function treeNode(tree, holderOf) {
  if (tree.a === undefined) return { pane: holderOf(tree.id) };
  return { split: { dir: tree.dir, ratio: tree.ratio, a: treeNode(tree.a, holderOf), b: treeNode(tree.b, holderOf) } };
}

const firstLeaf = (tree) => (tree.a === undefined ? tree.id : firstLeaf(tree.a));

/// The ops that open the app's `tree` as a new tab `tab` at `index` (the end
/// when none): its first pane in a tab of its own, then each split as the
/// split of its first pane with the first pane of its far side, outside in.
export function buildTabOps(tree, holderOf, { tab, index } = {}) {
  const ops = [{ op: "split", leaf: { pane: holderOf(firstLeaf(tree)) }, tab, ...(index != null ? { index } : {}) }];
  const walk = (n) => {
    if (n.a === undefined) return;
    ops.push({ op: "split", leaf: { pane: holderOf(firstLeaf(n.b)) }, target: holderOf(firstLeaf(n.a)), dir: n.dir, ratio: n.ratio });
    walk(n.a);
    walk(n.b);
  };
  walk(tree);
  return ops;
}

/// Where a `termhut://pane/<key>` link's shell is in the layout: its tab
/// and holder, or null. With `install` (the link's), only that install's
/// holder of the key matches.
export function findPane(doc, key, install = null) {
  for (const t of doc?.tabs ?? []) {
    for (const id of leaves(t.root)) {
      const p = parseHolder(id);
      if (p && p.key === key && (!install || p.install === install)) return { tab: t.id, holder: id };
    }
  }
  return null;
}

/// What makes the app's tabs (`[{tid, hostTab, keys}]`) show `view`
/// (docView's): for each view tab, in order, the app tab that shows it
/// (`tid`, null for a new one) and the panes it gains and loses; and the
/// app tabs nothing in the view wants (`close`). An app tab shows the view
/// tab with its host id, or else (one not yet on the host, or opened before
/// the workspace was) the first view tab it shares a pane with. A pane that
/// moved tabs leaves the old one and joins the new.
export function planReconcile(app, view) {
  const used = new Set();
  const ids = new Set(view.map((v) => v.id));
  const tabs = view.map((v) => {
    const keys = new Set(leafIdsOfTree(v.tree));
    let t = app.find((a) => !used.has(a.tid) && a.hostTab === v.id);
    t ??= app.find((a) => !used.has(a.tid) && !ids.has(a.hostTab) && a.keys.some((k) => keys.has(k)));
    if (t) used.add(t.tid);
    const had = new Set(t?.keys ?? []);
    return {
      tid: t?.tid ?? null,
      view: v,
      add: [...keys].filter((k) => !had.has(k)),
      remove: (t?.keys ?? []).filter((k) => !keys.has(k)),
    };
  });
  return { tabs, close: app.filter((a) => !used.has(a.tid)).map((a) => a.tid) };
}

function leafIdsOfTree(tree) {
  if (!tree) return [];
  if (tree.a === undefined) return [tree.id];
  return [...leafIdsOfTree(tree.a), ...leafIdsOfTree(tree.b)];
}
