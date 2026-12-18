// A project's Files segment on the iPhone (design/iphone/project.html B;
// design/plans/iphone-redesign.md §3 "Project B", PJ2). The project screen
// (mobileProject.js) imports this the first time Files shows and calls
// renderSegment(body, env) with env `{ route, anchor, ctx, setSeg }`.
//
// What's drawn and said is mobileFilesModel.js's; this module reads the
// folder (fs_list on the project's server), each folder's count (fs_list
// again, one per folder), the git letters (the git://status snapshot), and
// the language server's state (lsp_status, then lsp://status events), and
// draws:
//   - the field: finds files across the project by name (fs_search), with
//     the language server's short label and its state at its end;
//   - breadcrumbs: the project, then each folder down to where you are,
//     each a 44pt target; Back still leaves the project (the mockup's note);
//   - the rows: folders first (a tap goes in: the route's `path`), then
//     files (a tap opens the file in today's editor, the old panel's, as
//     the phone opens a file from Search; Back comes back here).
// `openFile(ctx, anchor, path)` is that last step, for other screens
// (Review's ⋯ › Open the file).
// Nothing here approves, stops or deletes an agent.
import { el, mkBtn } from "./dom.js";
import { invoke, listen } from "./tauri.js";
import { activeAnchor, setActiveAnchor } from "./anchors.js";
import { replaceTop, push, current, stackOf } from "./mobileNav.js";
import { kitIcon } from "./mobileIcons.js";
import { launchFor, launchKey, nextState } from "./lspStatus.js";
import {
  normPath, childPath, absPath, crumbs, marksFor, fileRows, rowLabel, searchRows, lspServerFor, lspLabel,
} from "./mobileFilesModel.js";

const SEARCH_MS = 180;
// Folder counts asked for at once, at most: one fs_list each, over ssh.
const COUNT_MAX = 48;

const baseName = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || p;

// --- what the segment reads, heard from import --------------------------------------------

// The last status snapshot per repo root (git://status).
const snaps = new Map();
// Language servers' states by launch key (lsp://status; lspStatusUi.js's
// reducer, kept here too since that chip only follows the editor's file).
const lspStates = new Map();
const subs = new Set();
const poke = (what) => {
  for (const fn of subs) fn(what);
};
listen("git://status", (e) => {
  const { root, snapshot } = e.payload ?? {};
  if (!root) return;
  snaps.set(root, snapshot ?? null);
  poke("git");
});
listen("lsp://status", (e) => {
  const { key, state, detail } = e.payload ?? {};
  if (!key) return;
  lspStates.set(key, nextState(lspStates.get(key), { type: "status", state, detail }));
  poke("lsp");
});

// What was last seen per project and folder, so coming back draws at once
// (then reads again): the listing, each folder's count, the server.
const listings = new Map(); // `${id}|${path}` -> entries
const counts = new Map(); // `${id}|${path}` -> { n, capped }
const lastServer = new Map(); // project id -> server

// --- opening a file ------------------------------------------------------------------------

/// Open `path` (from the project's root, or absolute) in the project's
/// editor: today's, the old panel's (PJ1's `legacy` route), pushed over
/// where you are so Back comes back. From the project's own screen it goes
/// over the folder you're in; from anywhere else (Review) over that.
export async function openFile(ctx, anchor, path) {
  if (!anchor) return;
  if (activeAnchor()?.id !== anchor.id) setActiveAnchor(anchor.id);
  const top = current(ctx.nav);
  const here = top?.view === "project" && top.id === anchor.id;
  const route = {
    view: "project", id: anchor.id, seg: here ? top.seg ?? "files" : "files",
    ...(here && top.path ? { path: top.path } : {}),
    legacy: true, pane: "editor",
  };
  if (here && (top.legacy || top.pane === "editor")) ctx.setNav(replaceTop(ctx.nav, { legacy: true, pane: "editor" }));
  else if (here) {
    // The same place to mobileNav (routeKey), so push would replace it:
    // the editor goes on top of the list by hand.
    const nav = ctx.nav;
    ctx.setNav({ ...nav, stacks: { ...nav.stacks, [nav.tab]: [...stackOf(nav), route] } });
  } else ctx.setNav(push(ctx.nav, route));
  const { openInEditor } = await import("./editor.js");
  await openInEditor(absPath(anchor.path, path));
}

// --- drawing ---------------------------------------------------------------------------------

const icon = (name, cls = "m-fl-ic") => {
  const s = el("span", cls);
  s.innerHTML = kitIcon(name);
  s.setAttribute("aria-hidden", "true");
  return s;
};

/// Draw the Files segment into `body` (mobileProject.js registerSegment).
export function renderSegment(body, env) {
  const { anchor: a, ctx } = env;
  const root = a.path;
  const conn = a.connection ?? null;
  const name = baseName(root);
  const path = normPath(env.route?.path);
  const key = `${a.id}|${path}`;
  let alive = true;

  const wrap = el("div", "m-fl");

  // The field, with the language server at its end.
  const field = el("div", "m-fl-field");
  field.setAttribute("role", "search");
  const input = el("input", "m-fl-q");
  input.type = "search";
  input.placeholder = "Find a file";
  input.setAttribute("aria-label", `Find a file in ${name}`);
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("autocapitalize", "off");
  input.setAttribute("autocorrect", "off");
  input.enterKeyHint = "search";
  const lsp = el("span", "m-fl-lsp");
  lsp.setAttribute("role", "img");
  lsp.hidden = true;
  field.append(icon("search", "m-fl-sic"), input, lsp);

  // Where you are.
  const nav = el("nav", "m-fl-crumbs");
  nav.setAttribute("aria-label", "Folder path");
  crumbs(name, path).forEach((c, i) => {
    if (i) nav.append(icon("chevron-right", "m-fl-csep"));
    const b = mkBtn(c.name, `m-fl-crumb m-slop${c.here ? " here" : ""}`, () => {
      if (!c.here) go(c.path);
    });
    b.setAttribute("aria-label", c.here ? c.name : `${c.name}, up`);
    if (c.here) b.setAttribute("aria-current", "page");
    nav.append(b);
  });

  const list = el("div", "m-fl-list");
  const note = el("div", "m-fl-note");
  note.setAttribute("role", "status");
  note.hidden = true;
  wrap.append(field, nav, list, note);
  body.append(wrap);

  function go(p) {
    ctx.setNav(replaceTop(ctx.nav, { path: normPath(p) || undefined }));
  }

  // --- the rows ------------------------------------------------------------------------
  let entries = listings.get(key) ?? null;
  let error = null;
  let query = "";
  let hits = null;
  const have = new Map();

  const paintRow = (b, r) => {
    const sig = JSON.stringify([r.name, r.meta, r.mark]);
    b.setAttribute("aria-label", r.label ?? rowLabel(r));
    b.dataset.kind = r.kind;
    b.dataset.path = r.path;
    if (b.dataset.sig === sig) return;
    b.dataset.sig = sig;
    const lead = el("span", "m-fl-lead");
    lead.append(icon(r.icon, `m-fl-ic ${r.kind}`));
    const rb = el("span", "m-fl-rb");
    const meta = el("span", "m-fl-meta");
    r.meta.forEach((m, i) => {
      if (i) meta.append(el("span", "m-fl-sep", "·"));
      meta.append(el("span", "", m));
    });
    rb.append(el("span", "m-fl-rt", r.name), meta);
    const trail = el("span", "m-fl-trail");
    if (r.mark) trail.append(el("span", `m-fl-gs ${r.mark.tone}`, r.mark.letter));
    if (r.kind === "folder") trail.append(icon("chevron-right", "m-fl-chev"));
    for (const x of [lead, rb, trail]) x.setAttribute("aria-hidden", "true");
    b.replaceChildren(lead, rb, trail);
  };

  const paintList = (rows) => {
    const want = [];
    for (const r of rows) {
      const k = `${r.kind}:${r.path}`;
      let b = have.get(k);
      if (!b) {
        b = mkBtn("", "m-fl-row", () => {
          const row = b._row;
          if (row.kind === "folder") go(row.path);
          else openFile(ctx, a, row.path);
        });
        have.set(k, b);
      }
      b._row = r;
      paintRow(b, r);
      want.push(b);
    }
    const keep = new Set(want);
    for (const [k, b] of have) if (!keep.has(b)) {
      b.remove();
      have.delete(k);
    }
    want.forEach((b, i) => {
      if (list.children[i] !== b) list.insertBefore(b, list.children[i] ?? null);
    });
    list.hidden = !rows.length;
  };

  const say = (text, retry = null) => {
    note.hidden = !text;
    note.replaceChildren(...(text ? [el("p", "", text)] : []));
    if (retry) note.append(mkBtn("Try again", "m-fl-retry", retry));
  };

  const paint = () => {
    if (!alive) return;
    const marks = marksFor(snaps.get(root) ?? null);
    const searching = !!query;
    nav.hidden = searching;
    if (searching) {
      const rows = searchRows(hits ?? [], { marks, project: name });
      paintList(rows);
      say(hits == null ? "" : rows.length ? "" : `No files match “${query}”.`);
    } else {
      const countMap = new Map();
      for (const e of entries ?? []) if (e.isDir) {
        const c = counts.get(`${a.id}|${childPath(path, e.name)}`);
        if (c) countMap.set(childPath(path, e.name), c);
      }
      paintList(fileRows(entries ?? [], { path, marks, counts: countMap, nowMs: Date.now() }));
      if (error) say(`Couldn't open ${path || name}: ${error}`, load);
      else say(entries && !entries.length ? "This folder is empty." : "");
    }
    paintLsp();
  };

  async function load() {
    error = null;
    if (!entries) say("Loading…");
    try {
      const res = await invoke("fs_list", { path: absPath(root, path), conn });
      if (!alive) return;
      entries = res?.entries ?? [];
      listings.set(key, entries);
    } catch (e) {
      if (!alive) return;
      error = String(e?.message ?? e);
    }
    paint();
    if (entries) {
      readLsp();
      countFolders();
    }
  }

  // Each folder's count: its own listing's total.
  function countFolders() {
    const dirs = (entries ?? []).filter((e) => e.isDir).slice(0, COUNT_MAX);
    for (const d of dirs) {
      const rel = childPath(path, d.name);
      invoke("fs_list", { path: absPath(root, rel), conn })
        .then((res) => {
          const n = res?.total ?? res?.entries?.length ?? null;
          if (n == null) return;
          counts.set(`${a.id}|${rel}`, { n, capped: !!res?.capped });
          if (alive) paint();
        })
        .catch(() => {});
    }
  }

  // --- the language server ----------------------------------------------------------------
  let server = lastServer.get(a.id) ?? null;
  let lspSig = "";
  // The keys the server can run under (its own binary, or through bun):
  // which one this host uses is the editor's probe; whichever reports is it.
  const keysOf = (s) => {
    const ext = s.exts[0];
    return [launchFor(s, ext, { hasBin: true }), launchFor(s, ext, { hasBin: false, hasBun: true })]
      .filter(Boolean)
      .map((cmd) => ({ cmd, key: launchKey(cmd, root, conn) }));
  };
  const RANK = { ready: 4, starting: 3, installing: 3, failed: 2, exited: 1, idle: 0 };
  const stateOf = (s) => {
    let best = null;
    for (const { key: k } of keysOf(s)) {
      const st = lspStates.get(k);
      if (st && (!best || (RANK[st.phase] ?? 0) > (RANK[best.phase] ?? 0))) best = st;
    }
    return best;
  };
  function readLsp() {
    const files = (entries ?? []).filter((e) => !e.isDir).map((e) => e.name);
    const s = lspServerFor(files) ?? server;
    if (!s) return paintLsp();
    server = s;
    lastServer.set(a.id, s);
    // Ask once per key what the backend knows (a server the editor started).
    for (const { cmd, key: k } of keysOf(s)) {
      if (lspStates.has(k)) continue;
      invoke("lsp_status", { root, cmd, conn })
        .then((rec) => {
          if (!rec || lspStates.has(k)) return;
          lspStates.set(k, nextState(null, { type: "status", ...rec }));
          poke("lsp");
        })
        .catch(() => {});
    }
    paintLsp();
  }
  function paintLsp() {
    const l = lspLabel(server, server ? stateOf(server) : null);
    const sig = JSON.stringify(l);
    if (sig === lspSig) return;
    lspSig = sig;
    lsp.hidden = !l;
    if (!l) return lsp.replaceChildren();
    const dot = el("i", `m-fl-dot ${l.glyph}`);
    dot.setAttribute("aria-hidden", "true");
    const t = el("span", "", l.short);
    t.setAttribute("aria-hidden", "true");
    lsp.replaceChildren(dot, t);
    lsp.dataset.kind = l.kind;
    lsp.setAttribute("aria-label", l.label);
  }

  // --- search -------------------------------------------------------------------------------
  let timer = 0;
  let seq = 0;
  let openFirst = false; // Return pressed before the answer came
  const openFirstHit = () => {
    const first = searchRows(hits ?? [])[0];
    if (!first) return;
    input.blur();
    openFile(ctx, a, first.path);
  };
  input.addEventListener("input", () => {
    clearTimeout(timer);
    const q = input.value.trim();
    openFirst = false;
    // Another query's hits aren't this one's: none until it answers.
    if (q !== query) hits = null;
    query = q;
    seq++;
    paint();
    if (!query) return;
    timer = setTimeout(async () => {
      const mine = ++seq;
      let got = [];
      try {
        got = await invoke("fs_search", { root, query: q, conn });
      } catch {
        got = [];
      }
      if (!alive || mine !== seq) return;
      hits = Array.isArray(got) ? got : [];
      paint();
      if (openFirst) {
        openFirst = false;
        openFirstHit();
      }
    }, SEARCH_MS);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && input.value) {
      input.value = "";
      input.dispatchEvent(new Event("input"));
    } else if (e.key === "Enter" && query) {
      // Return opens the first file found (as Search does, Q24).
      e.preventDefault();
      if (hits) openFirstHit();
      else openFirst = true;
    }
  });

  const onPoke = () => paint();
  subs.add(onPoke);
  // The status service sends a snapshot of the project's repo on a poke.
  invoke("git_status_poke", { root, conn }).catch(() => {});
  paint();
  if (entries) readLsp();
  load();

  return () => {
    alive = false;
    clearTimeout(timer);
    subs.delete(onPoke);
  };
}

