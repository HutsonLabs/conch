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
import { toast } from "./toast.js";
import { anchorsSnapshot, gitReadout, connKey, onLocationChange, setActiveAnchor, activeAnchor } from "./anchors.js";
import { remoteStatus, hostName } from "./remoteUi.js";
import { serverGroups } from "./servers.js";
import { onAgentCards, agentCards, agentDemand } from "./agentStore.js";
import { storeGet, storeSet, STORE_KEYS } from "./mobileStore.js";
import { menu as sheetMenu } from "./mobileSheet.js";
import { kitIcon } from "./mobileIcons.js";
import { nowModel, filterMenu, stepStrip, toggleFilter } from "./mobileNowModel.js";

const baseName = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || String(p ?? "");

let repaint = null; // the view on screen's repaint, null while it's away
let wired = false;
let cursor = null; // the strip's adjustable value, once VoiceOver moves it

function wireOnce() {
  if (wired) return;
  wired = true;
  onLocationChange(() => repaint?.());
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

// --- drawing ---------------------------------------------------------------------

function glyph(name, cls = "") {
  const g = el("i", `m-glyph ${cls} ${name}`.replace(/\s+/g, " ").trim());
  g.setAttribute("aria-hidden", "true");
  return g;
}

function stripEl(m) {
  const s = m.strip;
  const strip = el("div", "m-now-strip");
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

/// The Now view's render (mobileRouter.js): returns its cleanup.
export function renderNow(screen, route, ctx) {
  wireOnce();
  let m = modelNow();
  // No servers yet: today's welcome (the device key, Add a server) until
  // the states slice draws first run (states A).
  if (m.noServers) return ctx.legacy.servers();

  const title = el("div", "m-ltitle", "Now");
  title.setAttribute("role", "heading");
  title.setAttribute("aria-level", "1");
  const top = el("div", "m-now-top");
  const root = el("div", "m-now");
  screen.append(title, top, root);
  let sig = "";
  const paint = () => {
    const next = JSON.stringify(m);
    if (next === sig) return;
    sig = next;
    const focused = document.activeElement;
    const keepStrip = top.contains(focused);
    const keep = root.contains(focused) ? focused.dataset.id ?? null : null;
    const cards = new Map(agentCards().map((c) => [c.id, c]));
    top.replaceChildren(stripEl(m));
    const secs = m.groups.filter((g) => g.rows.length).map((g) => sectionEl(ctx, g, cards));
    // Nothing to list (NOW2 draws the designed empty state, now C).
    root.replaceChildren(...(secs.length ? secs : [el("p", "m-now-none", "Nothing needs you right now.")]));
    if (keepStrip) top.querySelector(".m-now-strip")?.focus({ preventScroll: true });
    else if (keep) root.querySelector(`[data-id="${CSS.escape(keep)}"]`)?.focus({ preventScroll: true });
    paintSummary(m.summary);
    document.querySelector(".m-now-filter")?.toggleAttribute("data-on", !!m.filter);
  };
  paint();
  // The router paints its bar after this returns: the summary goes in then.
  queueMicrotask(() => paintSummary(m.summary));
  repaint = () => {
    m = modelNow();
    if (m.noServers) return ctx.setNav(ctx.nav);
    paint();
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
    agentDemand("mobileNow", false);
    unStatus?.();
    unCards?.();
    window.removeEventListener("anchors-git", onGit);
    clearInterval(tick);
  };
}

/// The toolbar: Filter by server, a glass circle (now A).
export function nowActions(ctx) {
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
