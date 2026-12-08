// A project's panel layout as the host keeps it (hut_core::layout, #57;
// docs/hut-server-next.html §6, phase 5 "host layout"), read by the app
// (#58). Pure: no DOM, no invoke. ui/test/hostLayout.test.js pins it, and
// runs the cases hut-core's own tests run
// (src-tauri/crates/hut-core/tests/layout_cases.json) through it, so the
// port can't drift from the host.
//
// The document: `{v: 2, project, rev, root?, next_panel}`, `root` a tree of
// `{split: {dir, ratio, a, b}}` containers whose leaves are panels
// `{panel: {id, tabs}}`, and a tab `{pane: holderId}` or `{agent: id}`, with
// `label` beside it when renamed. It is the panels' arrangement (panels.js):
// where each panel sits and which shells it holds, in order. A terminal tab
// is one shell; files are each device's own and aren't here, nor is which
// tab a panel shows. Every change any client makes is an op the host
// applies in order, bumps `rev` by, and pushes as `layout.changed`.
// `applyOp` here is a port of `Layout::apply`, so the app applies a change
// exactly as the host did: the host's logged op already says what it
// decided (a new panel's id, a tab's index), so replaying the log on the
// previous document gives the same document.
//
// Ops: `open` (a new tab, in a panel or in a new panel beside one), `close`
// (a tab, or a panel and its tabs), `move` (a tab to a panel, or out into a
// new panel beside one; within its panel, a reorder), `rename`, and
// `resize` (the divider just before a panel). A panel left empty goes, its
// sibling taking the room.
//
// Leaves are holder ids (`hut_<install>_<paneKey>`, shellKeys.js
// sessionName), not the app's pane keys: a pane another device opened lives
// in that device's holder, and only its full name finds it. The app's tabs
// stay keyed by pane key, as everywhere else, with the holder beside it.
// Pane keys are minted at random per device, so two installs' keys never
// collide.
//
// Schema 1 (tabs, each a split tree of leaves, from when a terminal tab
// could be split) converts as the host converts it (`fromV1`): every leaf a
// tab of one panel. A copy the app cached at schema 1 opens converted; a
// host that still answers schema 1 is an older daemon, whose ops this build
// doesn't speak (hostLayoutSync.js leaves the workspace's layout its own).

const MIN_RATIO = 0.05;
const MAX_ID_LEN = 256;
export const SCHEMA = 2;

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

const checkIndex = (i) =>
  i == null ? null : Number.isInteger(i) && i >= 0 ? i : refuse(`bad index: ${JSON.stringify(i)}`);

/// A project nobody has laid out yet.
export function emptyLayout(project) {
  return { v: SCHEMA, project, rev: 0, next_panel: 1 };
}

const isSplit = (n) => !!n && typeof n === "object" && "split" in n;

/// The pane or agent id of a tab (or of an op's `leaf`), null for anything
/// else.
export function leafId(t) {
  if (!t || typeof t !== "object") return null;
  if (typeof t.pane === "string") return t.pane;
  if (typeof t.agent === "string") return t.agent;
  return null;
}

/// The panels of a tree, in layout order (left to right, top to bottom).
export function panelsOf(n, out = []) {
  if (isSplit(n)) {
    panelsOf(n.split.a, out);
    panelsOf(n.split.b, out);
  } else if (n?.panel) {
    out.push(n.panel);
  }
  return out;
}

/// Every leaf id of a document, panel by panel, tab by tab.
export function leafIdsOf(doc) {
  return panelsOf(doc?.root).flatMap((p) => p.tabs.map(leafId));
}

/// Every panel id of a document.
export function panelIdsOf(doc) {
  return panelsOf(doc?.root).map((p) => p.id);
}

/// The id of the panel holding the tab `leaf`, or null.
export function panelOfLeaf(doc, leaf) {
  return panelsOf(doc?.root).find((p) => p.tabs.some((t) => leafId(t) === leaf))?.id ?? null;
}

const hasPanel = (n, id) => (isSplit(n) ? hasPanel(n.split.a, id) || hasPanel(n.split.b, id) : n?.panel?.id === id);

/// `n` with `add` beside the panel `id` (which is in it), on the far side.
function splitPanel(n, id, dir, ratio, add) {
  if (isSplit(n)) {
    const s = n.split;
    return hasPanel(s.a, id)
      ? { split: { ...s, a: splitPanel(s.a, id, dir, ratio, add) } }
      : { split: { ...s, b: splitPanel(s.b, id, dir, ratio, add) } };
  }
  return { split: { dir, ratio, a: n, b: add } };
}

/// `n` without the panel `id` (which is in it); null when `n` was that panel.
function withoutPanel(n, id) {
  if (!isSplit(n)) return null;
  const s = n.split;
  if (hasPanel(s.a, id)) {
    const a = withoutPanel(s.a, id);
    return a ? { split: { ...s, a } } : s.b;
  }
  const b = withoutPanel(s.b, id);
  return b ? { split: { ...s, b } } : s.a;
}

/// The `a`/`b` steps from `n` to the panel `id`, or null.
function pathTo(n, id) {
  if (!isSplit(n)) return n?.panel?.id === id ? "" : null;
  const a = pathTo(n.split.a, id);
  if (a != null) return "a" + a;
  const b = pathTo(n.split.b, id);
  return b != null ? "b" + b : null;
}

/// `n` with the split at `path` rebuilt by `fn`.
function atPath(n, path, fn) {
  if (!path) return fn(n);
  const step = path[0];
  return { split: { ...n.split, [step]: atPath(n.split[step], path.slice(1), fn) } };
}

/// Apply `op` to `doc`: `{doc, change}`, the new document (rev bumped) and
/// the op as logged, with what the host chose filled in. Throws, leaving
/// `doc` as it was, for an op the host would refuse. `doc` is never changed.
export function applyOp(doc, op) {
  const d = clone(doc);
  d.next_panel ??= 0;
  const o = clone(op);
  const panels = () => panelsOf(d.root);
  const panel = (id) => panels().find((p) => p.id === id) ?? null;
  const mustPanel = (id) => panel(id) ?? refuse(`no panel ${id} in the layout`);
  const holderOf = (leaf) => panelOfLeaf(d, leaf) ?? refuse(`no ${leaf} in the layout`);
  const mint = (asked) => {
    let id;
    if (asked != null) {
      checkId("panel", asked);
      if (panel(asked)) refuse(`panel ${asked} is already in the layout`);
      id = asked;
    } else {
      for (;;) {
        const n = Math.max(d.next_panel, 1);
        d.next_panel = n + 1;
        id = `p${n}`;
        if (!panel(id)) break;
      }
    }
    // A replayed op names the panel the host minted; counting it keeps the
    // next minted id the same on every copy.
    const m = /^p\+?(\d+)$/.exec(id);
    if (m) d.next_panel = Math.max(d.next_panel, Number(m[1]) + 1);
    return id;
  };
  const takeTab = (leaf) => {
    const from = holderOf(leaf);
    const p = panel(from);
    const at = p.tabs.findIndex((t) => leafId(t) === leaf);
    const [tab] = p.tabs.splice(at, 1);
    if (!p.tabs.length) d.root = withoutPanel(d.root, from) ?? undefined;
    if (d.root === undefined) delete d.root;
    return tab;
  };
  const putTab = (tab, asked, beside, dir, ratio, index) => {
    if (beside != null) {
      mustPanel(beside);
      const id = mint(asked);
      d.root = splitPanel(d.root, beside, dir, ratio, { panel: { id, tabs: [tab] } });
      return [id, 0];
    }
    if (!d.root) {
      const id = mint(asked);
      d.root = { panel: { id, tabs: [tab] } };
      return [id, 0];
    }
    const id = asked ?? panels()[0].id;
    const p = mustPanel(id);
    const at = Math.min(index ?? p.tabs.length, p.tabs.length);
    p.tabs.splice(at, 0, tab);
    return [id, at];
  };
  const dirOf = (v) => (v === undefined ? "row" : v === "row" || v === "col" ? v : refuse(`bad dir: ${v}`));
  const optStr = (v, what) => (v == null ? null : typeof v === "string" ? v : refuse(`bad ${what}: ${JSON.stringify(v)}`));
  switch (o?.op) {
    case "open": {
      const id = leafId(o.leaf);
      if (id == null) refuse("an open adds a pane or an agent");
      checkId("leaf", id);
      if (panelOfLeaf(d, id)) refuse(`${id} is already in the layout`);
      o.leaf = typeof o.leaf.pane === "string" ? { pane: id } : { agent: id };
      o.dir = dirOf(o.dir);
      o.ratio = checkRatio(o.ratio ?? 0.5);
      const index = checkIndex(o.index);
      const [p, at] = putTab({ ...o.leaf }, optStr(o.panel, "panel"), optStr(o.beside, "panel"), o.dir, o.ratio, index);
      o.panel = p;
      o.index = at;
      if (o.beside == null) delete o.beside;
      break;
    }
    case "close": {
      const leaf = optStr(o.leaf, "leaf");
      const asked = optStr(o.panel, "panel");
      if (leaf != null) {
        const from = holderOf(leaf);
        if (asked != null && asked !== from) refuse(`${leaf} is not in panel ${asked}`);
        takeTab(leaf);
        o.panel = from;
      } else if (asked != null) {
        mustPanel(asked);
        d.root = withoutPanel(d.root, asked) ?? undefined;
        if (d.root === undefined) delete d.root;
      } else {
        refuse("a close names a leaf or a panel");
      }
      break;
    }
    case "move": {
      if (typeof o.leaf !== "string") refuse("a move names a leaf");
      o.dir = dirOf(o.dir);
      o.ratio = checkRatio(o.ratio ?? 0.5);
      const index = checkIndex(o.index);
      const beside = optStr(o.beside, "panel");
      const dest = optStr(o.panel, "panel");
      if (beside == null && dest == null) refuse("a move names a panel, or a panel to open one beside");
      if (beside == null) {
        // The destination is checked before the tab leaves, so a move into
        // a panel that isn't there is refused, not lost.
        mustPanel(dest);
        if (holderOf(o.leaf) === dest) {
          // Within its own panel: a reorder.
          const p = panel(dest);
          const at = p.tabs.findIndex((t) => leafId(t) === o.leaf);
          const [tab] = p.tabs.splice(at, 1);
          const to = Math.min(index ?? p.tabs.length, p.tabs.length);
          p.tabs.splice(to, 0, tab);
          o.index = to;
          break;
        }
      }
      const tab = takeTab(o.leaf);
      const [p, at] = putTab(tab, dest, beside, o.dir, o.ratio, index);
      o.panel = p;
      o.index = at;
      if (o.beside == null) delete o.beside;
      break;
    }
    case "rename": {
      if (typeof o.leaf !== "string") refuse("a rename names a leaf");
      const p = panel(holderOf(o.leaf));
      const label = o.label && o.label.text ? o.label : null;
      const tab = p.tabs.find((t) => leafId(t) === o.leaf);
      if (label) {
        checkId("label mode", label.mode);
        if (typeof label.text !== "string" || label.text.length > MAX_ID_LEN) refuse("label too long");
        tab.label = { mode: label.mode, text: label.text };
      } else {
        delete tab.label;
      }
      o.label = label;
      break;
    }
    case "resize": {
      if (typeof o.panel !== "string") refuse("a resize names a panel");
      o.ratio = checkRatio(o.ratio);
      const path = pathTo(d.root, o.panel);
      if (path == null) refuse(`no panel ${o.panel} in the layout`);
      const lastB = path.lastIndexOf("b");
      if (lastB < 0) refuse(`no divider before panel ${o.panel}`);
      d.root = atPath(d.root, path.slice(0, lastB), (n) => ({ split: { ...n.split, ratio: o.ratio } }));
      break;
    }
    default:
      refuse(`unknown op: ${o?.op}`);
  }
  // What the host leaves out of a logged op when it is none.
  for (const k of ["leaf", "panel", "beside", "index"]) if (o[k] == null) delete o[k];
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

/// A schema 1 document as schema 2, exactly as the host converts one
/// (`Layout::from_v1`): every leaf a tab of one panel `p1`, tab by tab in
/// layout order, the old tab's rename on its first leaf, one revision on.
export function fromV1(v1) {
  const walk = (n, out) => {
    if (n?.split) {
      walk(n.split.a, out);
      walk(n.split.b, out);
    } else if (typeof n?.pane === "string") out.push({ pane: n.pane });
    else if (typeof n?.agent === "string") out.push({ agent: n.agent });
    return out;
  };
  const tabs = [];
  for (const t of Array.isArray(v1?.tabs) ? v1.tabs : []) {
    const label = t?.label && typeof t.label.mode === "string" && typeof t.label.text === "string" && t.label.text
      ? { mode: t.label.mode, text: t.label.text } : null;
    let first = true;
    for (const leaf of walk(t?.root, [])) {
      const id = leafId(leaf);
      try {
        checkId("leaf", id);
      } catch {
        continue;
      }
      if (tabs.some((x) => leafId(x) === id)) continue;
      tabs.push(first && label ? { ...leaf, label } : leaf);
      first = false;
    }
  }
  const out = { v: SCHEMA, project: typeof v1?.project === "string" ? v1.project : "", rev: (Number(v1?.rev) || 0) + 1, next_panel: tabs.length ? 2 : 1 };
  if (tabs.length) out.root = { panel: { id: "p1", tabs } };
  return out;
}

const HOLDER_RE = /^hut_(?:([a-z0-9]{4,24})_)?(sh_[a-z0-9]{6,32})$/;

/// `{key, install}` of a holder id (`hut_<install>_<paneKey>`, or a local
/// `hut_<paneKey>` with install null); null for anything else.
export function parseHolder(id) {
  const m = typeof id === "string" ? HOLDER_RE.exec(id) : null;
  return m ? { key: m[2], install: m[1] ?? null } : null;
}

const ratioSafe = (r) => (typeof r === "number" && Number.isFinite(r) ? Math.min(1 - MIN_RATIO, Math.max(MIN_RATIO, r)) : 0.5);

/// The doc as the app shows it: `{tabs, tree, exact}`. `tabs` are the
/// shells, in layout order: `{key, holder, label, panel}` (`key` the pane
/// key, `panel` the host panel's id). `tree` is the panel tree as panels.js
/// takes it, `{panel: {id, keys}}` or `{split: {dir, ratio, a, b}}`, null
/// when nothing shows. An agent tab, or a name the app can't read, is not
/// shown; a panel left with nothing to show is left out (its sibling takes
/// the room) and the view is not `exact`, so the app never names a divider
/// that means another on the host.
export function docView(doc) {
  const seen = new Set();
  const tabs = [];
  const state = { exact: true };
  const walk = (n) => {
    if (isSplit(n)) {
      const { dir, a, b, ratio } = n.split;
      const ta = walk(a);
      const tb = walk(b);
      if (!ta || !tb) return ta ?? tb;
      return { split: { dir: dir === "col" ? "col" : "row", ratio: ratioSafe(ratio), a: ta, b: tb } };
    }
    const p = n?.panel;
    if (!p) return null;
    const keys = [];
    for (const t of p.tabs ?? []) {
      const h = typeof t?.pane === "string" ? parseHolder(t.pane) : null;
      if (!h || seen.has(h.key)) continue;
      seen.add(h.key);
      keys.push(h.key);
      tabs.push({ key: h.key, holder: t.pane, label: t.label ?? null, panel: p.id });
    }
    if (!keys.length) {
      state.exact = false;
      return null;
    }
    return { panel: { id: p.id, keys } };
  };
  const tree = walk(doc?.root);
  return { tabs, tree, exact: state.exact };
}

/// Where a `termhut://pane/<key>` link's shell is in the layout: its panel
/// and holder, or null. With `install` (the link's), only that install's
/// holder of the key matches.
export function findPane(doc, key, install = null) {
  for (const p of panelsOf(doc?.root)) {
    for (const t of p.tabs) {
      const h = parseHolder(t.pane);
      if (h && h.key === key && (!install || h.install === install)) return { panel: p.id, holder: t.pane };
    }
  }
  return null;
}

/// What makes the app's shells (`[{key, hosted}]`, `hosted` once it is in
/// the layout) show `view` (docView's): the view's tabs this device doesn't
/// have yet (`add`), and the hosted shells the view no longer has (`close`:
/// another device closed them). A shell not yet hosted (just opened, its
/// open still on its way) stays.
export function planReconcile(app, view) {
  const keys = new Set(view.tabs.map((t) => t.key));
  const have = new Set(app.map((a) => a.key));
  return {
    add: view.tabs.filter((t) => !have.has(t.key)),
    close: app.filter((a) => a.hosted && !keys.has(a.key)).map((a) => a.key),
  };
}
