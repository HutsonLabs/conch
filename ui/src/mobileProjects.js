// The iPhone's Projects tab (design/iphone/projects.html A, B, C), the DOM
// over mobileProjectsModel.js: one section per server, its health inline as
// shape + word with the server's ⋯ beside it; each project a row with its
// branch, ↑/↓, and how many of its agents wait on you or work; a tap pushes
// the project. A server that can't be reached keeps its head and an inline
// error row with Reconnect, and lists no projects (Q14). Add server is the
// toolbar's + (projects A, note 1); Add project lives in the server's ⋯
// (Q15). Styles: ui/mobile/projects.css.
//
// The data is the app's own: the servers and projects are anchors.js's
// (serverGroups), the health remoteStatus's, the branch anchors.js
// gitReadout's (with ahead/behind from the status service's `git://status`
// snapshots where a project is watched), the counts the shared agent read's
// (agentStore.js agentCards → agentModel.js projectCounts).
//
// Nothing here approves, stops or deletes an agent.
import { invoke, listen } from "./tauri.js";
import { el } from "./dom.js";
import { toast } from "./toast.js";
import {
  anchorsSnapshot, gitReadout, onLocationChange, setActiveAnchor, activeAnchor, connKey,
  openFolderOnServer, forgetServer,
} from "./anchors.js";
import { remoteStatus, hostName } from "./remoteUi.js";
import { serverGroups } from "./servers.js";
import { onAgentCards, agentCards } from "./agentStore.js";
import { projectCounts } from "./agentModel.js";
import { openServerSheet } from "./mobileServerSheet.js";
import { ensureDeviceKey } from "./deviceKey.js";
import { menu as sheetMenu, sheet as sheetOpen } from "./mobileSheet.js";
import { ICONS, kitIcon } from "./mobileIcons.js";
import { projectsModel, serverMenu } from "./mobileProjectsModel.js";
import { renderFirstRun } from "./mobileNow.js";

// Ahead/behind per repo root, from the status service's snapshots (the
// project being worked on is watched); anchors.js keeps only branch + dirty.
const upstream = new Map(); // root -> { branch, ahead, behind }
let repaint = null; // the view on screen's repaint, null when it's away
let wired = false;

function wireOnce() {
  if (wired) return;
  wired = true;
  listen("git://status", (e) => {
    const { root, snapshot } = e.payload ?? {};
    if (!root || !snapshot) return;
    upstream.set(root, { branch: snapshot.branch ?? null, ahead: snapshot.ahead ?? 0, behind: snapshot.behind ?? 0 });
    repaint?.();
  });
  // A server added, edited or forgotten.
  onLocationChange(() => repaint?.());
}

/// A project's branch with its ahead/behind, when the snapshot is for the
/// branch the readout names.
function gitOf(a) {
  const g = gitReadout(a.id);
  const u = upstream.get(a.path);
  const branch = g?.branch ?? u?.branch ?? null;
  if (!branch) return null;
  return u && u.branch === branch ? { branch, ahead: u.ahead, behind: u.behind } : { branch };
}

function modelNow() {
  const s = anchorsSnapshot();
  const counts = projectCounts(agentCards(), s.anchors, connKey);
  return projectsModel({
    groups: serverGroups(s.servers, s.anchors),
    nameOf: (conn) => hostName(conn),
    entryOf: (conn) => remoteStatus.get(conn) ?? null,
    gitOf,
    countsOf: (a) => counts.get(a.id) ?? null,
  });
}

const icon = (name, cls = "") => {
  const s = el("span", `m-pi ${cls}`.trim());
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = kitIcon(name);
  return s;
};

/// The menu from a control: the router's (ctx.menu) once it's wired,
/// mobileSheet.js's pull-down until then — the same menu.
function openMenu(ctx, anchor, entries, label) {
  try {
    return ctx.menu(anchor, entries, { label });
  } catch {
    return sheetMenu(anchor, entries, { label });
  }
}

function openSheet(ctx, opts) {
  try {
    return ctx.sheet(opts);
  } catch {
    return sheetOpen(opts);
  }
}

// --- the actions ------------------------------------------------------------------

function openProject(ctx, id) {
  if (activeAnchor()?.id !== id) setActiveAnchor(id);
  ctx.push({ view: "project", id, seg: "sessions" });
}

/// The server's folder picker, then into the project it opened.
async function addProject(ctx, conn) {
  const before = activeAnchor()?.id ?? null;
  await openFolderOnServer(conn);
  const a = activeAnchor();
  if (a && a.id !== before && a.connection && connKey(a.connection) === connKey(conn)) openProject(ctx, a.id);
}

/// Install this device's key on `conn` with its password, used once and
/// never kept (the field is emptied as it's read).
function installKey(ctx, conn, name) {
  let input = null;
  openSheet(ctx, {
    title: "Install key",
    subtitle: name,
    toolbar: "done-cancel",
    doneLabel: "Install",
    content: (body) => {
      const f = el("label", "m-pkey");
      f.append(el("span", null, "Password"));
      input = el("input", "m-pkey-in");
      input.type = "password";
      input.autocomplete = "off";
      input.setAttribute("aria-label", `Password for ${name}`);
      f.append(input);
      body.append(f, el("p", "m-pkey-hint", "Used once to add this device's key to ~/.ssh/authorized_keys, then forgotten. Never saved."));
    },
    onDone: () => {
      const password = input?.value ?? "";
      if (input) input.value = "";
      if (!password) return false;
      (async () => {
        try {
          const { pubkey } = await ensureDeviceKey(invoke, { create: true });
          await invoke("ssh_install_key", { conn, password, pubkey });
          toast(`Key installed on ${name}`, "ok");
        } catch (e) {
          toast(`Couldn't install the key: ${e}`, "err");
        }
      })();
      return true;
    },
  });
}

function serverActions(ctx, s, btn) {
  const run = {
    addProject: () => addProject(ctx, s.conn),
    edit: () => openServerSheet({ server: s.conn }),
    installKey: () => installKey(ctx, s.conn, s.name),
    forget: () => forgetServer(s.conn),
  };
  const entries = serverMenu(s).map((e) => (e === "-" ? e : { ...e, onSelect: () => run[e.id]() }));
  return openMenu(ctx, btn, entries, s.menuLabel);
}

// --- drawing ------------------------------------------------------------------------

function healthEl(h) {
  const span = el("span", `m-health ${h.tone}`);
  const g = el("i", `m-glyph ${h.glyph}`);
  g.setAttribute("aria-hidden", "true");
  span.append(g);
  if (h.word) span.append(document.createTextNode(h.word));
  else span.setAttribute("aria-label", h.label);
  if (h.live) span.setAttribute("role", "status");
  return span;
}

function errorEl(ctx, s) {
  const e = s.error;
  const row = el("div", "m-perr");
  row.setAttribute("role", "alert");
  const lead = el("span", "m-perr-lead");
  lead.append(el("i", "m-glyph lg error"));
  lead.setAttribute("aria-hidden", "true");
  const body = el("span", "m-perr-body");
  body.append(el("span", "m-perr-title", e.title), el("span", "m-perr-why", e.why));
  const acts = el("span", "m-perr-acts");
  const btn = el("button", "m-perr-btn");
  btn.type = "button";
  btn.setAttribute("aria-label", `${e.action} ${s.name}`);
  btn.append(icon("refresh"), el("span", null, e.action));
  btn.addEventListener("click", () => openServerSheet({ server: s.conn, check: true }));
  acts.append(btn);
  if (e.hint) acts.append(el("small", null, e.hint));
  body.append(acts);
  row.append(lead, body);
  return row;
}

function rowEl(ctx, r) {
  const b = el("button", "m-prow");
  b.type = "button";
  b.dataset.project = r.id;
  b.setAttribute("aria-label", r.label);
  if (r.description) b.setAttribute("aria-description", r.description);
  const lead = el("span", "m-prow-lead");
  const tile = el("span", "m-ptile");
  tile.innerHTML = kitIcon("projects");
  lead.append(tile);
  const body = el("span", "m-prow-body");
  body.append(el("span", "m-prow-title", r.name));
  if (r.branch) {
    const meta = el("span", "m-prow-meta");
    meta.append(icon("branch"), el("span", "m-branch", r.branch));
    if (r.aheadText) meta.append(el("span", "m-ahead", r.aheadText));
    body.append(meta);
  }
  const trail = el("span", "m-prow-trail");
  if (r.waiting || r.working) {
    const counts = el("span", "m-counts");
    if (r.waiting) {
      const w = el("span", "m-state waiting pill");
      w.dataset.count = "waiting";
      w.append(el("i", "m-glyph waiting"), document.createTextNode(String(r.waiting)));
      counts.append(w);
    }
    if (r.working) {
      const w = el("span", "m-state working");
      w.dataset.count = "working";
      w.append(el("i", "m-glyph working"), document.createTextNode(String(r.working)));
      counts.append(w);
    }
    trail.append(counts);
  }
  trail.append(icon("chevron-right", "m-chev"));
  b.append(lead, body, trail);
  b.addEventListener("click", () => openProject(ctx, r.id));
  return b;
}

function sectionEl(ctx, s, i) {
  const sec = el("section", "m-psec");
  sec.dataset.server = s.key;
  if (s.collapsed) sec.dataset.collapsed = "";
  const head = el("div", "m-psec-head");
  const h = el("h2", null, s.name);
  h.id = `m-psec-${i}`;
  sec.setAttribute("aria-labelledby", h.id);
  const more = el("button", "m-psec-more m-slop");
  more.type = "button";
  more.setAttribute("aria-label", s.menuLabel);
  more.setAttribute("aria-haspopup", "menu");
  more.innerHTML = kitIcon("ellipsis");
  more.addEventListener("click", (e) => {
    e.stopPropagation(); // the menu closes on a click at the window
    serverActions(ctx, s, more);
  });
  head.append(h, healthEl(s.health), more);
  sec.append(head);
  const list = el("div", "m-plist");
  if (s.error) list.append(errorEl(ctx, s));
  for (const r of s.rows) list.append(rowEl(ctx, r));
  sec.append(list);
  if (s.foot) sec.append(el("p", "m-psec-foot", s.foot));
  return sec;
}

/// The Projects view's render (mobileRouter.js): returns its cleanup.
export function renderProjects(screen, route, ctx) {
  wireOnce();
  let m = modelNow();
  // No servers yet: Now's first run (states A), the same screen on either
  // tab; a server added, the list.
  if (m.empty) {
    const undo = renderFirstRun(screen, ctx);
    repaint = () => {
      if (!modelNow().empty) ctx.setNav(ctx.nav);
    };
    return () => {
      repaint = null;
      undo?.();
    };
  }

  const title = el("div", "m-ltitle", "Projects");
  title.setAttribute("role", "heading");
  title.setAttribute("aria-level", "1");
  const root = el("div", "m-projects");
  screen.append(title, root);
  let sig = "";
  const paint = () => {
    const next = JSON.stringify(m);
    if (next === sig) return;
    sig = next;
    // Keep focus on the same control across a repaint (VoiceOver, a keyboard).
    const focused = document.activeElement;
    const keep = root.contains(focused)
      ? focused.dataset.project ?? focused.closest("[data-server]")?.dataset.server ?? null
      : null;
    root.replaceChildren(...m.sections.map((s, i) => sectionEl(ctx, s, i)));
    if (keep) {
      const back = root.querySelector(`[data-project="${CSS.escape(keep)}"]`) ??
        root.querySelector(`[data-server="${CSS.escape(keep)}"] .m-psec-more`);
      back?.focus({ preventScroll: true });
    }
  };
  paint();
  repaint = () => {
    m = modelNow();
    // The last server forgotten: the whole screen changes.
    if (m.empty) return ctx.setNav(ctx.nav);
    paint();
  };
  const unStatus = remoteStatus.subscribe(() => repaint?.());
  const unCards = onAgentCards(() => repaint?.());
  const onGit = () => repaint?.();
  window.addEventListener("anchors-git", onGit);
  return () => {
    repaint = null;
    unStatus?.();
    unCards?.();
    window.removeEventListener("anchors-git", onGit);
  };
}

/// The toolbar: Add server, a glass circle (projects A, note 1).
export function projectsActions() {
  const b = el("button", "m-gc m-glass m-padd");
  b.type = "button";
  b.setAttribute("aria-label", "Add server");
  b.innerHTML = ICONS.plus;
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    openServerSheet();
  });
  return [b];
}

// Settings › a server (mobileSettingsServer.js) and its device key page reuse these.
export { serverActions, openProject, installKey };
