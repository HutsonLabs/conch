// The iPhone's Now tab (design/iphone/now.html A, B; accessibility.html A,
// F, H), the DOM over mobileNowModel.js: the large title, the server strip
// (one adjustable for VoiceOver, Q19; a tap on a chip filters to it), and
// every agent on every connected server in Waiting on you · Working · Done
// recently, each a row you tap to open its session (ctx.openSession: a pane
// by its holder, or a new shell running `mobile.agentsCommand` for an agent
// no pane shows). Filter by server is the toolbar's circle; the filter is
// kept on this device (mobileStore `nowServerFilter`). Scrolled, the inline
// title carries the counts (now B). Styles: ui/mobile/now.css.
//
// The data is the app's own: the cards agentStore.js's shared read, the
// servers anchors.js's (serverGroups) with remoteStatus's health, the
// project names the anchors' folders, a branch the agent's own worktree's
// or else its project's (anchors.js gitReadout).
//
// Nothing here approves, stops or deletes an agent: you answer in its TUI.
import { el } from "./dom.js";
import { invoke } from "./tauri.js";
import { toast } from "./toast.js";
import { anchorsSnapshot, gitReadout, connKey, onLocationChange, setActiveAnchor, activeAnchor } from "./anchors.js";
import { remoteStatus, hostName } from "./remoteUi.js";
import { retryIfDown } from "./remoteStatus.js";
import { openServerSheet } from "./mobileServerSheet.js";
import { watchStrips } from "./tabstrip.js";
import { sessionRef } from "./mobileRouter.js";
import { refOf } from "./mobileTabs.js";
import { serverGroups } from "./servers.js";
import { onAgentCards, agentCards, agentDemand, refreshAgentCards } from "./agentStore.js";
import { storeGet, storeSet, STORE_KEYS } from "./mobileStore.js";
import { menu as sheetMenu, sheet as sheetOpen } from "./mobileSheet.js";
import { kitIcon } from "./mobileIcons.js";
import { nowModel, filterMenu, stepStrip, toggleFilter, FIRST_RUN, HOW_IT_CONNECTS } from "./mobileNowModel.js";

const baseName = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || String(p ?? "");

let repaint = null; // the view on screen's repaint, null while it's away
let wired = false;
let cursor = null; // the strip's adjustable value, once VoiceOver moves it
let showFinished = false; // now C's "Show what finished", until Now is left

// The terminal's tabs as last drawn (tabstrip.js), to find the tab Start an
// agent opens.
let termTabs = [];
watchStrips((strip, list) => {
  if (strip.paneId === "terminal-pane") termTabs = list ?? [];
});

/// Is the phone offline? (states E). WKWebView keeps navigator.onLine with
/// the system's path; `online` / `offline` say when it changes.
const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;

function wireOnce() {
  if (wired) return;
  wired = true;
  onLocationChange(() => repaint?.());
  window.addEventListener("online", () => repaint?.());
  window.addEventListener("offline", () => repaint?.());
}

function serversNow() {
  const s = anchorsSnapshot();
  return serverGroups(s.servers, s.anchors).map((g) => ({
    key: connKey(g.conn), conn: g.conn, name: hostName(g.conn), entry: remoteStatus.get(g.conn) ?? null,
  }));
}

function modelNow() {
  const anchors = new Map(anchorsSnapshot().anchors.map((a) => [a.id, a]));
  return nowModel({
    cards: agentCards(),
    servers: serversNow(),
    filter: storeGet(STORE_KEYS.nowServerFilter),
    cursor,
    nowMs: Date.now(),
    offline: isOffline(),
    ax: !!document.documentElement.dataset.ax,
    nameOf: (c) => {
      const a = c.anchorId ? anchors.get(c.anchorId) : null;
      return a ? baseName(a.path) : c.project || baseName(c.cwd) || c.name;
    },
    branchOf: (c) => c.where?.branch ?? (c.anchorId ? gitReadout(c.anchorId)?.branch ?? null : null),
  });
}

function setFilter(key) {
  if (key != null) cursor = null; // the value follows the filter
  storeSet(STORE_KEYS.nowServerFilter, key);
  repaint?.();
}

function openMenu(ctx, anchor, entries, label) {
  try {
    return ctx.menu(anchor, entries, { label });
  } catch {
    return sheetMenu(anchor, entries, { label });
  }
}

/// Open a row's session; an agent with no ref (no project of yours here)
/// opens its project if there is one.
function openRow(ctx, r, card) {
  if (r.ref) return ctx.openSession(r.ref);
  const id = card?.anchorId;
  if (id) {
    if (activeAnchor()?.id !== id) setActiveAnchor(id);
    return ctx.push({ view: "project", id, seg: "sessions" });
  }
  toast("That agent's project isn't one of yours on this phone", "info");
}

/// The projects an agent can start in: every project on a connected server.
function startable() {
  const ok = new Set(serversNow().filter((s) => s.entry?.state === "connected").map((s) => s.key));
  return anchorsSnapshot().anchors
    .filter((a) => a.connection && !a.parentId && ok.has(connKey(a.connection)))
    .sort((x, y) => (y.lastUsed ?? 0) - (x.lastUsed ?? 0));
}

/// Start an agent (now C): which project, as a sheet; then the agent's own
/// TUI in a new shell there (agentTab.js), opened as its session.
function startAgent(ctx) {
  const list = startable();
  if (!list.length) return toast("Add a project first: Projects, then a server's ⋯", "info");
  const h = openSheet(ctx, {
    title: "Start an agent",
    subtitle: "In which project?",
    content: (body) => {
      const box = el("div", "m-now-pick");
      for (const a of list) {
        const b = el("button", "m-now-pick-row");
        b.type = "button";
        const name = baseName(a.path);
        const server = hostName(a.connection);
        const branch = gitReadout(a.id)?.branch ?? null;
        b.setAttribute("aria-label", `${name}, on ${server}${branch ? `, branch ${branch}` : ""}`);
        const tile = el("span", "m-now-tile");
        tile.innerHTML = kitIcon("projects");
        const txt = el("span", "m-now-pick-body");
        txt.append(el("b", null, name), el("small", null, [server, branch].filter(Boolean).join(" · ")));
        b.append(tile, txt);
        b.addEventListener("click", () => {
          h?.close?.();
          launch(ctx, a);
        });
        box.append(b);
      }
      body.append(box);
    },
  });
}

async function launch(ctx, a) {
  if (activeAnchor()?.id !== a.id) setActiveAnchor(a.id);
  const before = new Set(termTabs.map((t) => t.id));
  const started = import("./agentTab.js").then((m) => m.newAgentTab()).catch(() => null);
  const t0 = performance.now();
  let tid = null;
  while (performance.now() - t0 < 4000) {
    tid = termTabs.find((t) => !before.has(t.id))?.id ?? null;
    if (tid != null) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  if (tid != null) ctx.openSession(sessionRef(connKey(a.connection), a.id, refOf("term", tid)));
  else ctx.push({ view: "project", id: a.id, seg: "sessions" });
  await started;
}

function openSheet(ctx, opts) {
  try {
    return ctx.sheet(opts);
  } catch {
    return sheetOpen(opts);
  }
}

/// Reconnect a server that can't be reached: the same check as Projects'
/// (ADD1's sheet, probing first).
const reconnect = (conn) => openServerSheet({ server: conn, check: true });

/// Try again (states E): the terminals re-attach (they listen for `online`),
/// every server whose session gave up is retried, the agents re-read.
function tryAgain() {
  window.dispatchEvent(new Event("online"));
  for (const s of serversNow()) retryIfDown(s.conn, { invoke, store: remoteStatus }).catch(() => {});
  refreshAgentCards();
  repaint?.();
  if (isOffline()) toast("Still offline", "info");
}

// --- drawing ---------------------------------------------------------------------

function glyph(name, cls = "") {
  const g = el("i", `m-glyph ${cls} ${name}`.replace(/\s+/g, " ").trim());
  g.setAttribute("aria-hidden", "true");
  return g;
}

function stripEl(m) {
  const s = m.strip;
  const strip = el("div", "m-now-strip");
  if (s.stale) strip.dataset.stale = "";
  strip.tabIndex = 0;
  strip.setAttribute("role", "slider");
  strip.setAttribute("aria-label", s.label);
  strip.setAttribute("aria-description", s.hint);
  strip.setAttribute("aria-orientation", "vertical");
  strip.setAttribute("aria-valuemin", String(s.min));
  strip.setAttribute("aria-valuemax", String(s.max));
  strip.setAttribute("aria-valuenow", String(s.value));
  strip.setAttribute("aria-valuetext", s.valueText);
  for (const c of s.chips) {
    const chip = el("span", `m-now-chip m-slop ${c.tone}`);
    chip.dataset.server = c.key;
    if (c.selected) chip.dataset.selected = "";
    chip.append(glyph(c.glyph), el("span", null, c.text));
    strip.append(chip);
  }
  // A tap on a chip filters to it (again: every server). VoiceOver's
  // double-tap lands on the strip: the server its value names.
  strip.addEventListener("click", (e) => {
    const chip = e.target.closest(".m-now-chip");
    const key = chip?.dataset.server ?? s.chips[s.value]?.key;
    if (!key) return;
    cursor = Math.max(0, s.chips.findIndex((c) => c.key === key));
    setFilter(toggleFilter(m.filter, key));
  });
  // The adjustable: VoiceOver's swipe up / down arrives as an arrow key.
  strip.addEventListener("keydown", (e) => {
    const dir = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key];
    if (dir) {
      e.preventDefault();
      const next = stepStrip(s.value, dir, s.chips.length);
      // Choosing isn't filtering: that waits for the double-tap.
      cursor = next;
      repaint?.();
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const key = s.chips[s.value]?.key;
      if (key) setFilter(toggleFilter(m.filter, key));
    }
  });
  return strip;
}

function rowEl(ctx, r, card) {
  const b = el("button", "m-now-row");
  b.type = "button";
  b.dataset.id = r.id;
  b.dataset.state = r.state.kind;
  b.setAttribute("aria-label", r.label);
  if (r.description) b.setAttribute("aria-description", r.description);
  const lead = el("span", "m-now-lead");
  lead.append(glyph(r.state.glyph, "lg"));
  // At the accessibility sizes the time moves up beside the glyph, in words.
  if (r.timeAx) lead.append(el("time", "m-now-ax", r.timeAx));
  const body = el("span", "m-now-body");
  body.append(el("span", "m-now-title", r.project));
  if (r.line) body.append(el("span", `m-now-line${r.quote ? " quote" : ""}`, r.line));
  const meta = el("span", "m-now-meta");
  const parts = [el("span", null, r.agent)];
  if (r.branch) parts.push(el("span", "m-now-branch", r.branch));
  if (r.server) parts.push(el("span", null, r.server));
  parts.forEach((p, i) => {
    if (i) meta.append(el("span", "m-now-sep", "·"));
    meta.append(p);
  });
  body.append(meta);
  const trail = el("span", "m-now-trail");
  if (r.trail) trail.append(el("time", null, r.trail));
  b.append(lead, body, trail);
  b.addEventListener("click", () => openRow(ctx, r, card));
  return b;
}

function kit(name, cls = "") {
  const s = el("span", `m-now-ic ${cls}`.trim());
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = kitIcon(name);
  return s;
}

function tintBtn(text, iconName, label, onClick) {
  const b = el("button", "m-now-tinted");
  b.type = "button";
  if (label) b.setAttribute("aria-label", label);
  b.append(kit(iconName), el("span", null, text));
  b.addEventListener("click", onClick);
  return b;
}

/// A server that can't be reached (states D under Q14): its section, the
/// head and the inline error row, no rows.
function downEl(d) {
  const sec = el("section", "m-now-sec m-now-down");
  sec.dataset.server = d.key;
  const head = el("div", "m-now-head");
  const h = el("h2", null, d.title);
  head.append(h);
  const row = el("div", "m-now-err");
  row.setAttribute("role", "alert");
  const lead = el("span", "m-now-lead");
  lead.append(glyph("error", "lg"));
  const body = el("span", "m-now-body");
  body.append(el("span", "m-now-title", d.error.title), el("span", "m-now-why", d.error.why));
  const acts = el("span", "m-now-acts");
  acts.append(tintBtn(d.error.action, "refresh", `${d.error.action} ${d.name}`, () => reconnect(d.conn)));
  if (d.error.hint) acts.append(el("small", null, d.error.hint));
  body.append(acts);
  row.append(lead, body);
  const list = el("div", "m-now-list");
  list.append(row);
  sec.append(head, list);
  return sec;
}

/// Nothing waiting or working (now C): said plainly, across which servers,
/// with one next step and the quiet link to what finished.
function quietEl(ctx, q) {
  const box = el("div", "m-now-empty");
  box.setAttribute("role", "status");
  const mark = el("span", "m-now-mark");
  mark.append(glyph("done"));
  const h = el("h2", null, q.title);
  const p = el("p", null, q.text);
  const go = el("button", "m-now-primary");
  go.type = "button";
  go.append(kit("sparkle"), el("span", null, q.cta));
  go.addEventListener("click", () => startAgent(ctx));
  box.append(mark, h, p, go);
  if (q.more) {
    const more = el("button", "m-now-link");
    more.type = "button";
    more.textContent = showFinished ? "Hide what finished" : q.more;
    more.setAttribute("aria-expanded", String(showFinished));
    more.addEventListener("click", () => {
      showFinished = !showFinished;
      repaint?.(true);
    });
    box.append(more);
  }
  return box;
}

/// The phone offline (states E): one card for one cause, and Try again.
function offlineEl(o) {
  const card = el("div", "m-now-offline");
  card.setAttribute("role", "status");
  const ic = el("span", "m-now-offic");
  ic.setAttribute("aria-hidden", "true");
  ic.innerHTML = kitIcon("globe");
  const body = el("div", "m-now-offbody");
  body.append(el("h2", null, o.title), el("p", null, o.text), tintBtn(o.action, "refresh", null, () => tryAgain()));
  card.append(ic, body);
  return card;
}

function sectionEl(ctx, g, cards) {
  const sec = el("section", "m-now-sec");
  sec.dataset.group = g.id;
  const head = el("div", "m-now-head");
  const h = el("h2", null, g.title);
  h.setAttribute("aria-label", g.label);
  const count = el("span", "m-now-count", String(g.count));
  count.setAttribute("aria-hidden", "true");
  head.append(h, count);
  const list = el("div", "m-now-list");
  for (const r of g.rows) list.append(rowEl(ctx, r, cards.get(r.id)));
  sec.append(head, list);
  return sec;
}

/// The inline title's summary under "Now" (now B), in the router's bar.
function paintSummary(text) {
  if (document.body.dataset.mview !== "now") return;
  const t = document.querySelector(".m-nav .m-ntitle");
  if (!t) return;
  const sub = text ? el("small", "m-now-nsub", text) : null;
  t.replaceChildren(el("span", null, "Now"), ...(sub ? [sub] : []));
}

/// First run (states A): no servers yet. The model in one sentence, a worked
/// example (one picture for VoiceOver), and Add server in the thumb zone.
/// The tab bar stays: it's the app, not a gate.
export function renderFirstRun(screen, ctx) {
  const f = FIRST_RUN;
  const wrap = el("div", "m-now-first");
  const h = el("h1", null, f.title);
  const say = el("p", "m-now-say");
  say.append(document.createTextNode(`${f.say[0]} `), el("b", null, f.say[1]));
  const tree = el("div", "m-now-tree");
  tree.setAttribute("role", "img");
  tree.setAttribute("aria-label", f.label);
  for (const n of f.tree) {
    const row = el("div", `m-now-n l${n.level}`);
    const tile = el("span", "m-now-tile");
    tile.innerHTML = kitIcon(n.icon);
    const txt = el("span", null);
    const sub = el("small", null);
    if (n.branch) sub.append(el("span", "m-now-branch", `⎇ ${n.branch}`), document.createTextNode(` · ${n.sub}`));
    else sub.textContent = n.sub;
    txt.append(el("b", null, n.name), sub);
    row.append(tile, txt);
    tree.append(row);
  }
  const cta = el("div", "m-now-cta");
  const add = el("button", "m-now-primary");
  add.type = "button";
  add.append(kit("plus"), el("span", null, f.cta));
  add.addEventListener("click", () => openServerSheet());
  const help = el("button", "m-now-link");
  help.type = "button";
  help.textContent = f.help;
  help.addEventListener("click", () => openSheet(ctx, {
    title: f.help,
    content: (body) => body.append(...HOW_IT_CONNECTS.map((t) => el("p", "m-now-help", t))),
  }));
  cta.append(add, help);
  wrap.append(h, say, tree, cta);
  screen.append(wrap);
  // A server added: Now becomes the list.
  repaint = () => {
    if (serversNow().length) ctx.setNav(ctx.nav);
  };
  const unStatus = remoteStatus.subscribe(() => repaint?.());
  return () => {
    repaint = null;
    document.body.removeAttribute("data-mfirst");
    unStatus?.();
  };
}

/// The Now view's render (mobileRouter.js): returns its cleanup.
export function renderNow(screen, route, ctx) {
  wireOnce();
  let m = modelNow();
  document.body.toggleAttribute("data-mfirst", m.kind === "firstRun");
  if (m.kind === "firstRun") return renderFirstRun(screen, ctx);

  const title = el("div", "m-ltitle", "Now");
  title.setAttribute("role", "heading");
  title.setAttribute("aria-level", "1");
  const top = el("div", "m-now-top");
  const root = el("div", "m-now");
  screen.append(title, top, root);
  let sig = "";
  const paint = (force = false) => {
    const next = JSON.stringify(m) + showFinished;
    if (next === sig && !force) return;
    sig = next;
    const focused = document.activeElement;
    const keepStrip = top.contains(focused) && focused.classList.contains("m-now-strip");
    const keep = root.contains(focused) ? focused.dataset.id ?? (focused.classList.contains("m-now-link") ? "link" : null) : null;
    const cards = new Map(agentCards().map((c) => [c.id, c]));
    top.replaceChildren(...(m.offline ? [offlineEl(m.offline)] : []), stripEl(m));
    top.dataset.kind = m.kind;
    root.dataset.kind = m.kind;
    const groups = m.groups.filter((g) => g.rows.length);
    const out = [];
    // Waiting on you first; what can't be reached under it, never above a
    // live agent that needs you (states D, note 2); then the rest.
    for (const g of groups.filter((x) => x.id === "waiting")) out.push(sectionEl(ctx, g, cards));
    for (const d of m.down) out.push(downEl(d));
    if (m.kind === "quiet") {
      if (m.quiet) out.push(quietEl(ctx, m.quiet));
      else if (m.pending) out.push(el("p", "m-now-none", m.pending));
      if (m.quiet && showFinished && m.finished.rows.length) out.push(sectionEl(ctx, m.finished, cards));
    } else {
      for (const g of groups.filter((x) => x.id !== "waiting")) out.push(sectionEl(ctx, g, cards));
    }
    root.replaceChildren(...out);
    if (keepStrip) top.querySelector(".m-now-strip")?.focus({ preventScroll: true });
    else if (keep === "link") root.querySelector(".m-now-link")?.focus({ preventScroll: true });
    else if (keep) root.querySelector(`[data-id="${CSS.escape(keep)}"]`)?.focus({ preventScroll: true });
    paintSummary(m.summary);
    document.querySelector(".m-now-filter")?.toggleAttribute("data-on", !!m.filter);
  };
  paint();
  // The router paints its bar after this returns: the summary goes in then.
  queueMicrotask(() => paintSummary(m.summary));
  repaint = (force = false) => {
    m = modelNow();
    // The last server forgotten: the whole screen changes (first run).
    if (m.kind === "firstRun") return ctx.setNav(ctx.nav);
    paint(force);
  };
  agentDemand("mobileNow", true);
  const unStatus = remoteStatus.subscribe(() => repaint?.());
  const unCards = onAgentCards(() => repaint?.());
  const onGit = () => repaint?.();
  window.addEventListener("anchors-git", onGit);
  // Times move once a minute; nothing counts seconds (accessibility F, note 2).
  const tick = setInterval(() => repaint?.(), 60_000);
  return () => {
    repaint = null;
    showFinished = false;
    document.body.removeAttribute("data-mfirst");
    agentDemand("mobileNow", false);
    unStatus?.();
    unCards?.();
    window.removeEventListener("anchors-git", onGit);
    clearInterval(tick);
  };
}

/// The toolbar: Filter by server, a glass circle (now A).
export function nowActions(ctx) {
  // First run: nothing to filter (states A draws no toolbar).
  if (!serversNow().length) return [];
  const b = el("button", "m-gc m-glass m-now-filter");
  b.type = "button";
  b.setAttribute("aria-label", "Filter by server");
  b.setAttribute("aria-haspopup", "menu");
  b.innerHTML = kitIcon("filter");
  b.addEventListener("click", (e) => {
    e.stopPropagation(); // the menu closes on a click at the window
    const servers = serversNow();
    const filter = storeGet(STORE_KEYS.nowServerFilter);
    const entries = filterMenu(servers, servers.some((s) => s.key === filter) ? filter : null)
      .map((x) => (x === "-" ? x : { ...x, onSelect: () => setFilter(x.id) }));
    openMenu(ctx, b, entries, "Filter by server");
  });
  if (storeGet(STORE_KEYS.nowServerFilter)) b.dataset.on = "";
  return [b];
}
