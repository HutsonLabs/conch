// Settings › a server (design/iphone/settings.html A, note 1: "a tap pushes
// the server"; the page isn't drawn, so it follows settings A/B's grouped
// list), the DOM over mobileSettingsServerModel.js: its state in F3's word,
// the address it signs in as, Reconnect with the cause when it's down, then
// its projects (a tap pushes the project) — none while it's down (Q14, as
// Projects). The server's actions are PRJ1's ⋯ (mobileProjects.js
// serverActions: Add project, Edit server, Install key, Forget server), in
// the top bar. Pushed into Settings: no tab bar (settings B, note 1).
// Styles: ui/mobile/settings.css.
//
// Also the grouped-list pieces the device key page (mobileDeviceKey.js)
// draws with.
//
// Nothing here approves, stops or deletes an agent.
import { el } from "./dom.js";
import { anchorsSnapshot, gitReadout, onLocationChange } from "./anchors.js";
import { remoteStatus, hostName } from "./remoteUi.js";
import { serverGroups } from "./servers.js";
import { serverAddress } from "./hostForm.js";
import { openServerSheet } from "./mobileServerSheet.js";
import { kitIcon } from "./mobileIcons.js";
import { serverActions, openProject } from "./mobileProjects.js";
import { serverPage } from "./mobileSettingsServerModel.js";

// --- the grouped list's pieces (settings A's) ------------------------------------------

export const icon = (name, cls = "") => {
  const s = el("span", `m-si ${cls}`.trim());
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = kitIcon(name);
  return s;
};

/// iOS Settings' colored tile: the glyph on a filled square.
export const tile = (name, color) => {
  const t = el("span", `m-stile c-${color}`);
  t.setAttribute("aria-hidden", "true");
  t.innerHTML = kitIcon(name);
  return t;
};

/// A grouped list: the head, the rows in one inset list, the footer.
export function section({ id, title = null, foot = null }, ...rows) {
  const sec = el("section", "m-sset");
  sec.dataset.group = id;
  if (title) {
    const h = el("h2", "m-sset-head", title);
    h.id = `m-sset-${id}`;
    sec.setAttribute("aria-labelledby", h.id);
    sec.append(h);
  }
  const list = el("div", "m-slist");
  list.append(...rows.filter(Boolean));
  sec.append(list);
  if (foot) sec.append(el("p", "m-sset-foot", foot));
  return sec;
}

/// A row that only shows something: its title and the value on the
/// trailing edge (or under the title, `below`), read as one.
export function infoRow({ id, title, value, label = null, below = false, mono = false }) {
  const r = el("div", `m-srow static flush${below ? " below" : ""}`);
  r.dataset.row = id;
  r.setAttribute("role", "group");
  r.setAttribute("aria-label", label ?? `${title}, ${typeof value === "string" ? value : value.textContent}`);
  const body = el("span", "m-srow-body");
  body.append(el("span", "m-srow-title", title));
  const v = typeof value === "string" ? el("span", `m-sval${mono ? " mono" : ""}`, value) : value;
  v.setAttribute("aria-hidden", "true");
  if (below) {
    body.append(v);
    r.append(body);
  } else {
    const trail = el("span", "m-srow-trail");
    trail.append(v);
    r.append(body, trail);
  }
  return r;
}

/// An action in the tint, as settings A's Add server: the glyph, the word.
export function tintRow({ id, title, glyph, label = null, run }) {
  const b = el("button", "m-srow add");
  b.type = "button";
  b.dataset.row = id;
  if (label) b.setAttribute("aria-label", label);
  const lead = el("span", "m-srow-lead");
  lead.append(icon(glyph, "m-sadd-i"));
  const body = el("span", "m-srow-body");
  body.append(el("span", "m-srow-title", title));
  b.append(lead, body);
  b.addEventListener("click", run);
  return b;
}

/// The large title, as the other Settings pages have it.
export function largeTitle(text) {
  const t = el("div", "m-ltitle", text);
  t.setAttribute("role", "heading");
  t.setAttribute("aria-level", "1");
  return t;
}

// --- the server page --------------------------------------------------------------------

const groupFor = (key) => {
  const s = anchorsSnapshot();
  return serverGroups(s.servers, s.anchors).find((g) => g.key === key) ?? null;
};

function modelFor(key) {
  const g = groupFor(key);
  if (!g) return null;
  return serverPage({
    key: g.key, conn: g.conn, name: hostName(g.conn), address: serverAddress(g.conn),
    entry: remoteStatus.get(g.conn) ?? null,
    projects: g.projects,
    gitOf: (a) => gitReadout(a.id) ?? null,
  });
}

/// The page's title: the server's name on this device.
export function serverTitle(route) {
  const g = groupFor(route.key);
  return g ? hostName(g.conn) : "Server";
}

function stateEl(st) {
  const s = el("span", `m-state ${st.tone}`);
  const g = el("i", `m-glyph ${st.glyph}`);
  g.setAttribute("aria-hidden", "true");
  s.append(g, document.createTextNode(st.word));
  return s;
}

function errorEl(e) {
  const r = el("div", "m-srow static m-sserr");
  r.dataset.row = "error";
  r.setAttribute("role", "group");
  r.setAttribute("aria-label", [e.title, e.why, e.hint].filter(Boolean).join(". "));
  const lead = el("span", "m-srow-lead");
  const g = el("i", "m-glyph lg error");
  lead.setAttribute("aria-hidden", "true");
  lead.append(g);
  const body = el("span", "m-srow-body");
  body.setAttribute("aria-hidden", "true");
  body.append(el("span", "m-srow-title", e.title), el("span", "m-sserr-why", e.why));
  if (e.hint) body.append(el("span", "m-sserr-hint", e.hint));
  r.append(lead, body);
  return r;
}

function projectEl(ctx, p) {
  const b = el("button", "m-srow");
  b.type = "button";
  b.dataset.project = p.id;
  b.setAttribute("aria-label", p.label);
  const lead = el("span", "m-srow-lead");
  lead.append(tile("projects", "blue"));
  const body = el("span", "m-srow-body");
  body.append(el("span", "m-srow-title", p.name));
  if (p.branch) {
    const meta = el("span", "m-srow-meta");
    meta.append(icon("branch", "m-sbranch-i"), el("span", "m-saddr", p.branch));
    body.append(meta);
  }
  const trail = el("span", "m-srow-trail");
  trail.append(icon("chevron-right", "m-chev"));
  b.append(lead, body, trail);
  b.addEventListener("click", () => openProject(ctx, p.id));
  return b;
}

function pageEl(ctx, m) {
  const st = infoRow({ id: "state", title: "Status", value: stateEl(m.state), label: m.state.label });
  // Connecting: the word changes on its own, so the row is a polite status.
  if (m.state.live) st.setAttribute("role", "status");
  return [
    section({ id: "server" },
      st,
      infoRow({ id: "address", title: "Address", value: m.address, mono: true }),
      m.error ? errorEl(m.error) : null,
      m.connect ? tintRow({
        id: "connect", title: m.connect, glyph: "refresh", label: `${m.connect} ${m.name}`,
        run: () => openServerSheet({ server: m.conn, check: true }),
      }) : null,
    ),
    // None (or none while it's down): the head and a sentence, no empty list.
    section({ id: "projects", title: "Projects", foot: m.projectsFoot }, ...m.projects.map((p) => projectEl(ctx, p))),
  ];
}

let repaint = null; // the page on screen's, null when it's away
let wired = false;
function wireOnce() {
  if (wired) return;
  wired = true;
  // A server added, edited or forgotten (anchors.js keeps its listeners).
  onLocationChange(() => repaint?.());
}

/// The page's render (mobileRouter.js): returns its cleanup.
export function renderServerPage(screen, route, ctx) {
  wireOnce();
  const m0 = modelFor(route.key);
  const root = el("div", "m-settings m-sserver");
  screen.append(largeTitle(m0?.name ?? "Server"), root);
  let sig = "";
  let live = true;
  const paint = () => {
    if (!live) return;
    const m = modelFor(route.key);
    // Forgotten (or edited to another address): back to Settings.
    if (!m) {
      live = false;
      return ctx.pop();
    }
    const next = JSON.stringify(m);
    if (next === sig) return;
    sig = next;
    screen.querySelector(".m-ltitle").textContent = m.name;
    // Keep focus on the same control across a repaint (VoiceOver, a keyboard).
    const f = document.activeElement;
    const keep = root.contains(f) ? (f.dataset.project ? `[data-project="${CSS.escape(f.dataset.project)}"]`
      : f.dataset.row ? `[data-row="${CSS.escape(f.dataset.row)}"]` : null) : null;
    root.replaceChildren(...pageEl(ctx, m));
    if (keep) root.querySelector(keep)?.focus({ preventScroll: true });
  };
  if (m0) paint();
  repaint = paint;
  const unStatus = remoteStatus.subscribe(paint);
  const onGit = () => paint();
  window.addEventListener("anchors-git", onGit);
  return () => {
    live = false;
    if (repaint === paint) repaint = null;
    unStatus?.();
    window.removeEventListener("anchors-git", onGit);
  };
}

/// The top bar: the server's ⋯ (PRJ1's menu), a glass circle.
export function serverPageActions(route, ctx) {
  const g = groupFor(route.key);
  if (!g) return [];
  const name = hostName(g.conn);
  const s = { conn: g.conn, name, menuLabel: `${name}: server actions` };
  const b = el("button", "m-gc m-glass m-sserver-more");
  b.type = "button";
  b.setAttribute("aria-label", s.menuLabel);
  b.setAttribute("aria-haspopup", "menu");
  b.innerHTML = kitIcon("ellipsis");
  b.addEventListener("click", (e) => {
    e.stopPropagation(); // the menu closes on a click at the window
    serverActions(ctx, s, b);
  });
  return [b];
}
