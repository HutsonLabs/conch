// The iPhone's Search tab (design/iphone/search.html A, B, C), the DOM over
// mobileSearchModel.js. One field, at the bottom where the tab bar was —
// the tab bar's own search field (mobileTabBar.js), standing on the keyboard
// while you type — finds sessions, projects, commands and files across every
// connected server. Opening the tab leaves the keyboard down (search A): the
// field is not focused until you tap it. Under the title: the scopes with
// their counts, then recents (A), the grouped results (B) or, with nothing
// found, what was searched and why (C). Return opens the first result
// (Q24), through the router's openFromSearch, so Back comes back here.
// Styles: ui/mobile/search.css.
//
// The data is the app's own: the agents are the shared read's
// (agentStore.js agentCards: every agent on every server, each with the ref
// the phone opens it by), the servers and projects anchors.js's with their
// health from remoteStatus, the files fs_search's (per project, on each
// connected server), the commands the phone's own (below). Recents live on
// this device only (mobileStore searchRecents, and "searchOpened").
//
// Nothing here approves, stops or deletes an agent.
import { invoke } from "./tauri.js";
import { el, mkBtn } from "./dom.js";
import { toast } from "./toast.js";
import { copyText } from "./clipboard.js";
import { anchorsSnapshot, gitReadout, setActiveAnchor, activeAnchor, onLocationChange } from "./anchors.js";
import { remoteStatus, hostName } from "./remoteUi.js";
import { serverGroups } from "./servers.js";
import { onAgentCards, agentCards, agentDemand } from "./agentStore.js";
import { openFromSearch } from "./mobileNav.js";
import { openServerSheet } from "./mobileServerSheet.js";
import { openKeyEditor } from "./mobileKeyEditor.js";
import { ensureDeviceKey } from "./deviceKey.js";
import { storeGet, storeSet, STORE_KEYS, deviceName } from "./mobileStore.js";
import { kitIcon } from "./mobileIcons.js";
import { searchModel, addRecent, addOpened, openedRows } from "./mobileSearchModel.js";

/// Places opened from Search (mobileStore, device-only).
const OPENED = "searchOpened";
/// How long typing rests before the servers are asked for files (ms).
const FILES_WAIT = 160;

let scope = "all"; // kept across visits, as the field's text is
let repaint = null; // the view on screen's refresh, null when it's away
let wired = false;

function wireOnce() {
  if (wired) return;
  wired = true;
  // A server added, edited or forgotten.
  onLocationChange(() => repaint?.());
}

const baseName = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || p;

// --- the data -----------------------------------------------------------------------

/// Every server with its state and projects, in Projects' order.
function serversNow() {
  const s = anchorsSnapshot();
  return serverGroups(s.servers, s.anchors).map((g) => ({
    key: g.key,
    conn: g.conn,
    name: hostName(g.conn),
    state: remoteStatus.get(g.conn)?.state ?? null,
    anchors: g.projects,
    projects: g.projects.length,
  }));
}

function dataNow(ctx) {
  const servers = serversNow();
  const up = servers.filter((s) => s.state === "connected");
  const projects = up.flatMap((s) => s.anchors.map((a) => ({
    id: a.id, name: baseName(a.path), server: s.name, branch: gitReadout(a.id)?.branch ?? null, anchor: a,
  })));
  const byId = new Map(projects.map((p) => [p.id, p]));
  const sessions = (agentCards() ?? [])
    .filter((c) => c.ref && byId.has(c.anchorId))
    .map((c) => ({ ref: c.ref, agent: c.agent ?? "agent", project: byId.get(c.anchorId).name, server: byId.get(c.anchorId).server, card: c }));
  return { servers, projects, sessions, commands: commandsNow(ctx, servers, projects) };
}

/// The phone's commands (B, note 4): its own (key rows, the device key,
/// servers, settings) and each project's (New agent); a server that's down
/// can be reconnected. What ⌘⇧P is on the Mac.
function commandsNow(ctx, servers, projects) {
  const me = deviceName().replace(/^this /, "");
  const go = (route) => () => ctx.setNav(openFromSearch(ctx.nav, route));
  return [
    { id: "keys", label: "Customize key rows", kind: "Settings", run: () => openKeyEditor("terminal") },
    { id: "copyKey", label: `Copy this ${me}'s key`, kind: "Settings", sub: "to paste into authorized_keys", run: copyKey },
    { id: "addServer", label: "Add server", kind: "Settings", run: () => openServerSheet() },
    { id: "appearance", label: "Appearance", kind: "Settings", run: go({ view: "settingsAppearance" }) },
    { id: "keyboard", label: "Keyboard", kind: "Settings", run: go({ view: "settingsKeyboard" }) },
    ...projects.map((p) => ({
      id: `agent:${p.id}`, label: `New agent in ${p.name}`, kind: "Command", sub: p.server,
      run: () => newAgent(ctx, p),
    })),
    ...servers.filter((s) => s.state !== "connected").map((s) => ({
      id: `reconnect:${s.key}`, label: `Reconnect ${s.name}`, kind: "Command", sub: "server",
      run: () => openServerSheet({ server: s.conn, check: true }),
    })),
  ];
}

async function copyKey() {
  try {
    const { pubkey } = await ensureDeviceKey(invoke, { create: true });
    if (await copyText(pubkey)) toast("Key copied: add it to ~/.ssh/authorized_keys on the server", "ok");
  } catch (e) {
    toast(`Couldn't read the key: ${e}`, "err");
  }
}

/// New agent in a project: the project pushed from Search (Back comes
/// here), then the agent's TUI in a new shell there (agentTab.js, what the
/// project's own New agent runs).
function newAgent(ctx, p) {
  openProject(ctx, p.id);
  import("./agentTab.js").then((m) => m.newAgentTab()).catch((e) => toast(`Couldn't start the agent: ${e}`, "err"));
}

function openProject(ctx, id) {
  if (activeAnchor()?.id !== id) setActiveAnchor(id);
  ctx.setNav(openFromSearch(ctx.nav, { view: "project", id, seg: "sessions" }));
}

/// A file: its project's editor, pushed from Search (mobileProject.js draws
/// a file opened from Search in the old panel's editor).
async function openFile(ctx, projectId, path) {
  const a = anchorsSnapshot().anchors.find((x) => x.id === projectId);
  if (!a) return toast("That project is gone", "info");
  if (activeAnchor()?.id !== a.id) setActiveAnchor(a.id);
  ctx.setNav(openFromSearch(ctx.nav, { view: "project", id: a.id, seg: "sessions", pane: "editor" }));
  const { openInEditor } = await import("./editor.js");
  openInEditor(`${a.path.replace(/\/+$/, "")}/${path}`);
}

// --- drawing ------------------------------------------------------------------------

const icon = (name, cls = "") => {
  const s = el("span", `m-si ${cls}`.trim());
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = kitIcon(name);
  return s;
};

/// Parts → text with <mark>s.
function partsEl(cls, parts) {
  const span = el("span", cls);
  for (const p of parts) span.append(p.m ? el("mark", null, p.t) : document.createTextNode(p.t));
  return span;
}

const TILE = { session: ["terminal", "t-session"], project: ["projects", ""], file: ["doc", ""], command: ["bolt", "t-cmd"] };

function stateEl(st) {
  const s = el("span", `m-state ${st.tone}`);
  const g = el("i", `m-glyph ${st.glyph}`);
  g.setAttribute("aria-hidden", "true");
  s.append(g, document.createTextNode(st.word));
  return s;
}

/// One row: a button whose label is the whole sentence (accessibility H),
/// its parts hidden from VoiceOver.
function rowEl(r, open) {
  const b = el("button", "m-srow");
  b.type = "button";
  b.dataset.kind = r.kind;
  b.dataset.key = r.key;
  b.setAttribute("aria-label", r.label);
  const [ic, tcls] = TILE[r.kind];
  const lead = el("span", "m-srow-lead");
  const tile = el("span", `m-stile ${tcls}`.trim());
  if (r.kind === "session" && r.state) tile.dataset.state = r.state.kind;
  tile.innerHTML = kitIcon(ic);
  lead.append(tile);
  const body = el("span", "m-srow-body");
  const title = partsEl("m-srow-title", r.title);
  if (r.muted) title.append(el("span", "m-srow-muted", ` · ${r.muted}`));
  body.append(title);
  const meta = el("span", "m-srow-meta");
  const sep = () => el("span", "m-sep", "·");
  if (r.state) meta.append(stateEl(r.state));
  if (r.quote?.length) meta.append(partsEl("m-srow-q", r.quote));
  (r.meta ?? []).forEach((m, i) => {
    if (meta.childNodes.length) meta.append(sep());
    const kindWord = i === 0 && ["Project", "File", "Command", "Settings"].includes(m);
    const path = r.kind === "file" ? m === r.dir : r.kind === "project" && i === 2;
    meta.append(el("span", kindWord ? "m-kind" : path ? "m-branch" : null, m));
  });
  if (meta.childNodes.length) body.append(meta);
  const trail = el("span", "m-srow-trail");
  if (r.time) trail.append(el("time", null, r.time));
  else trail.append(icon("chevron-right", "m-chev"));
  b.append(lead, body, trail);
  for (const c of b.children) c.setAttribute("aria-hidden", "true");
  b.addEventListener("click", () => open(r));
  return b;
}

function sectionEl(title, rows, open, { count = null, more = null, cls = "" } = {}) {
  const sec = el("section", `m-ssec ${cls}`.trim());
  const head = el("div", "m-ssec-head");
  const h = el("h2", null, title);
  head.append(h);
  if (count != null) head.append(el("span", "m-ssec-count", String(count)));
  if (more) {
    const b = mkBtn(more.label, "m-ssec-more m-slop", more.run);
    if (more.aria) b.setAttribute("aria-label", more.aria);
    head.append(b);
  }
  sec.append(head);
  const list = el("div", "m-slist");
  for (const r of rows) list.append(typeof r === "function" ? r() : rowEl(r, open));
  sec.append(list);
  return sec;
}

function recentRow(q, run) {
  const b = el("button", "m-srow m-srecent");
  b.type = "button";
  b.dataset.kind = "recent";
  b.setAttribute("aria-label", `Search again: ${q}`);
  const lead = el("span", "m-srow-lead");
  lead.append(icon("clock", "m-sclock"));
  const body = el("span", "m-srow-body");
  body.append(el("span", "m-srow-title", q));
  const trail = el("span", "m-srow-trail");
  trail.append(icon("chevron-right", "m-chev"));
  b.append(lead, body, trail);
  for (const c of b.children) c.setAttribute("aria-hidden", "true");
  b.addEventListener("click", () => run(q));
  return b;
}

function emptyEl(e, reconnect) {
  const box = el("div", "m-sempty");
  box.setAttribute("role", "status");
  const big = el("span", "m-sempty-mark");
  big.setAttribute("aria-hidden", "true");
  big.innerHTML = kitIcon("search");
  const h = el("h2", null, e.title);
  box.append(big, h, el("p", "m-sempty-searched", e.searched));
  if (e.why) {
    const why = el("div", "m-sempty-why");
    const g = el("i", "m-glyph error");
    g.setAttribute("aria-hidden", "true");
    const t = el("span");
    t.append(el("b", null, e.why.lead), document.createTextNode(e.why.rest));
    why.append(g, t);
    box.append(why);
  }
  if (e.action) {
    const b = el("button", "m-sempty-btn");
    b.type = "button";
    b.append(icon("refresh"), el("span", null, e.action.label));
    b.addEventListener("click", () => reconnect(e.action.server));
    box.append(b);
  }
  return box;
}

// --- the view -----------------------------------------------------------------------

/// The Search view's render (mobileRouter.js): returns its cleanup.
export function renderSearch(screen, route, ctx) {
  const bar = document.getElementById("m-tabbar");
  const input = bar?.querySelector(".m-sinput");
  const field = bar?.querySelector(".m-tsfield");
  if (!input || !field) return undefined;

  // Search A: the keyboard stays down. The router focuses the field after
  // every draw of this view; for that moment the field can't take focus.
  // (Its timer is queued after this one, so the field comes back in the
  // turn after; a draw that has already left never releases the next's.)
  let alive = true;
  let release = 0;
  field.inert = true;
  release = setTimeout(() => {
    release = setTimeout(() => {
      if (alive) field.inert = false;
    }, 0);
  }, 0);

  const root = el("div", "m-srch");
  const title = el("h1", "m-ltitle", "Search");
  const scopesEl = el("div", "m-sscopes");
  scopesEl.setAttribute("role", "group");
  scopesEl.setAttribute("aria-label", "Scope");
  const body = el("div", "m-sbody");
  root.append(title, scopesEl, body);
  screen.append(root);

  // The field's own controls: Clear inside it, and — while you type — Close
  // beside it, where the folded tabs were (search B).
  const clear = mkBtn("", "m-sclear", () => {
    input.value = "";
    input.focus();
    changed();
  });
  clear.setAttribute("aria-label", "Clear");
  clear.innerHTML = kitIcon("clear");
  const close = mkBtn("", "m-sclose m-glass", () => {
    input.value = "";
    input.blur();
    changed();
  });
  close.setAttribute("aria-label", "Close search");
  close.innerHTML = kitIcon("xmark");
  // A press on either keeps the field focused until its click.
  for (const b of [clear, close]) b.addEventListener("mousedown", (e) => e.preventDefault());
  field.append(clear);
  bar.append(close);
  input.setAttribute("enterkeyhint", "search");

  let data = dataNow(ctx);
  let files = { q: "", hits: [], pending: false };
  let filesTimer = 0;
  let filesSeq = 0;
  let openWhenReady = false;
  let model = null;
  let sig = "";

  const q = () => input.value.trim();

  // A press on the screen's controls (a scope, Show all, Clear recents)
  // leaves the keyboard as it was: blurring would move the title back in
  // under the finger. A row opens its place and puts the keyboard down.
  root.addEventListener("mousedown", (e) => {
    if (e.target.closest("button")) e.preventDefault();
  });

  const open = (r) => {
    const query = q();
    if (query) storeSet(STORE_KEYS.searchRecents, addRecent(storeGet(STORE_KEYS.searchRecents), query));
    storeSet(OPENED, addOpened(storeGet(OPENED), { kind: r.kind, key: r.key }, Date.now()));
    input.blur();
    if (r.kind === "session") return ctx.openSession(r.ref);
    if (r.kind === "project") return openProject(ctx, r.id);
    if (r.kind === "file") return openFile(ctx, r.project, r.path);
    if (r.kind === "command") {
      const c = data.commands.find((x) => x.id === r.id);
      return c?.run();
    }
  };

  const reconnect = (name) => {
    const s = data.servers.find((x) => x.name === name);
    if (s) openServerSheet({ server: s.conn, check: true });
  };

  const runRecent = (query) => {
    input.value = query;
    changed();
  };

  function paintScopes() {
    const focused = document.activeElement?.dataset?.scope ?? null;
    scopesEl.replaceChildren(...model.scopes.map((s) => {
      const b = el("button", "m-sscope m-slop");
      b.type = "button";
      b.dataset.scope = s.id;
      b.setAttribute("aria-pressed", String(s.on));
      b.setAttribute("aria-label", s.label);
      if (s.on) b.classList.add("on");
      if (s.dim) b.classList.add("none");
      b.append(document.createTextNode(s.name));
      if (s.count != null && !s.dim) b.append(el("small", null, String(s.count)));
      b.addEventListener("click", () => {
        scope = s.id;
        paint(true);
      });
      return b;
    }));
    if (focused) scopesEl.querySelector(`[data-scope="${focused}"]`)?.focus({ preventScroll: true });
  }

  function paintBody() {
    if (!model.query) {
      const parts = [];
      const recents = storeGet(STORE_KEYS.searchRecents) ?? [];
      if (recents.length) {
        parts.push(sectionEl("Recent searches", recents.map((r) => () => recentRow(r, runRecent)), open, {
          cls: "m-srecents",
          more: {
            label: "Clear", aria: "Clear recent searches",
            run: () => {
              storeSet(STORE_KEYS.searchRecents, []);
              paint(true);
            },
          },
        }));
      }
      const opened = openedRows(storeGet(OPENED), { ...data, nowMs: Date.now() });
      if (opened.length) parts.push(sectionEl("Recently opened", opened, open, { cls: "m-sopened" }));
      if (!parts.length) parts.push(el("p", "m-shint", "Find sessions, projects, files and commands on every connected server."));
      body.replaceChildren(...parts);
      return;
    }
    if (model.empty) {
      body.replaceChildren(emptyEl(model.empty, reconnect));
      return;
    }
    body.replaceChildren(...model.groups.map((g) => sectionEl(g.title, g.rows, open, {
      count: g.more ? g.count : null,
      more: g.more ? {
        label: "Show all", aria: `Show all ${g.count} ${g.title.toLowerCase()}`,
        run: () => {
          scope = g.id;
          paint(true);
          screen.scrollTop = 0;
        },
      } : null,
    })));
  }

  /// Draw what's changed. `force`: the recents or the scope moved.
  function paint(force = false) {
    const query = q();
    model = searchModel({
      query, scope, ...data,
      files: files.q === query ? files.hits : [],
      pending: !!query && (files.q !== query || files.pending),
      nowMs: Date.now(),
    });
    root.dataset.state = !model.query ? "recents" : model.empty ? "empty" : "results";
    clear.hidden = !input.value;
    const next = JSON.stringify([model, force ? Math.random() : 0]);
    if (next === sig) return;
    sig = next;
    paintScopes();
    paintBody();
  }

  /// Ask every connected project for file names matching `query`.
  function searchFiles(query) {
    const seq = ++filesSeq;
    if (!query) {
      files = { q: "", hits: [], pending: false };
      return;
    }
    files = { q: query, hits: [], pending: true };
    const asks = data.projects.map((p) =>
      invoke("fs_search", { root: p.anchor.path, query, conn: p.anchor.connection })
        .then((hits) => (Array.isArray(hits) ? hits : []).map((path) => ({ project: { id: p.id, name: p.name, server: p.server }, path })))
        .catch(() => []));
    Promise.all(asks).then((all) => {
      if (seq !== filesSeq) return;
      files = { q: query, hits: all.flat(), pending: false };
      paint();
      if (openWhenReady) {
        openWhenReady = false;
        if (model.first) open(model.first);
      }
    });
  }

  function changed() {
    openWhenReady = false;
    clearTimeout(filesTimer);
    const query = q();
    if (!query) searchFiles("");
    else filesTimer = setTimeout(() => searchFiles(query), FILES_WAIT);
    paint();
  }

  const onInput = () => changed();
  const onKey = (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    const query = q();
    if (query) storeSet(STORE_KEYS.searchRecents, addRecent(storeGet(STORE_KEYS.searchRecents), query));
    // Return reads "search": the first result opens (Q24). Files still on
    // their way: it opens once they're in.
    if (model.first) return open(model.first);
    input.blur(); // the keyboard goes down, so the whole state shows (C)
    if (query && (files.q !== query || files.pending)) {
      openWhenReady = true;
      clearTimeout(filesTimer);
      if (files.q !== query) searchFiles(query);
    }
    paint(true);
  };
  input.addEventListener("input", onInput);
  input.addEventListener("keydown", onKey);

  const refresh = () => {
    data = dataNow(ctx);
    paint();
  };
  agentDemand("mobileSearch", true);
  const unCards = onAgentCards(refresh);
  const unStatus = remoteStatus.subscribe(refresh);
  wireOnce();
  repaint = refresh;
  const onGit = () => refresh();
  window.addEventListener("anchors-git", onGit);

  paint(true);
  if (q()) searchFiles(q());

  return () => {
    alive = false;
    clearTimeout(release);
    clearTimeout(filesTimer);
    filesSeq++;
    field.inert = false;
    input.removeEventListener("input", onInput);
    input.removeEventListener("keydown", onKey);
    clear.remove();
    close.remove();
    agentDemand("mobileSearch", false);
    unCards?.();
    unStatus?.();
    repaint = null;
    window.removeEventListener("anchors-git", onGit);
  };
}
