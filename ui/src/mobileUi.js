// The phone layout (docs/mobile.md "iPhone", docs/mockups/mobile): the same
// app, navigated the way iOS is. Two tabs (Servers · Search), a push stack in
// each, a title that says where you are, Back that returns you, and a card
// above the tab bar that takes you to where you were (mobileNav.js).
//
// It is a layer over the desktop app, not a second app: the servers and
// projects are anchors.js's, the connect is the desktop's probe loop, and a
// project's Terminal, Files and Editor are the very panes main.js builds —
// #terminal-pane, #sidebar and #editor-pane — shown one at a time between the
// title bar and the project toolbar. Only html.mobile ever runs this; the
// desktop never imports past main.js's isMobile check.
//
// Every project is remote: there is no "this machine" on a phone.
import { invoke, listen } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { toast, confirmDialog } from "./toast.js";
import { showMenu } from "./menu.js";
import { copyText } from "./clipboard.js";
import {
  anchorsSnapshot, gitReadout, onAnchorChange, onLocationChange, setActiveAnchor, activeAnchor,
  connKey, openFolderOnServer, forgetServer, removeAnchor,
} from "./anchors.js";
import { remoteStatus, mountConnectStages, hostName } from "./remoteUi.js";
import { reconnectServer } from "./serverUi.js";
import { chipModel, retryIfDown } from "./remoteStatus.js";
import { incidentMessage } from "./remoteIncident.js";
import { serverGroups } from "./servers.js";
import { newTab, focusTerminal, scheduleFit, activeTerm, claimSize } from "./terminals.js";
import { newTreeEntry } from "./tree.js";
import {
  initialNav, current, push, pop, popTo, replaceTop, switchTab, openFromSearch, goTo, accessory,
  prune, saveNav, restoreNav, canPop, stackOf, routeKey, edgeStart, swipeDecision, DRAG_SLOP, dragLines,
  releaseVelocity, flingStep, FLING_MIN,
} from "./mobileNav.js";
import { ensureDeviceKey, parsePubkey, fingerprint, shortFingerprint } from "./deviceKey.js";
import { serverAddress } from "./hostForm.js";
import { openServerSheet, shareKey } from "./mobileServerSheet.js";
import { serverNames, loadNav, storeNav, deviceName } from "./mobileStore.js";
import { initTyping } from "./mobileTyping.js";
import { ICONS } from "./mobileIcons.js";

const PANES = [
  { id: "terminal", label: "Terminal", icon: "term" },
  { id: "files", label: "Files", icon: "folder" },
  { id: "editor", label: "Editor", icon: "doc" },
];

// How often the working-agent counts on project rows are re-read, while a
// list that shows them is on screen. Each read is one round trip per
// connected server.
const AGENTS_MS = 15_000;

let nav;
let ui; // the DOM handles
let opts; // main.js's hooks: { soloPanel(name), quickOpen() }
let typing;
let deviceKey = null; // { pubkey, fp } once read
const working = new Map(); // anchor id -> live agents in it
let searchSeq = 0;

/// Build the layer. `hooks.soloPanel(name)` shows exactly one of main.js's
/// panes ("terminal" | "editor" | null); `hooks.quickOpen()` is ⌘P and
/// `hooks.openSettings()` the settings modal.
export function initMobile(hooks) {
  opts = hooks;
  nav = restoreNav(loadNav());
  build();
  onLocationChange(() => {
    const groups = groupsNow();
    const alive = (r) => {
      if (r.view === "project") return anchorsSnapshot().anchors.some((a) => a.id === r.id);
      if (r.view === "server") return groups.some((g) => g.key === r.key);
      return true;
    };
    setNav(prune(nav, alive), { quiet: true });
  });
  window.addEventListener("anchors-git", () => repaintLists());
  // A server coming up is when its agents can first be counted.
  let agentsSoon = null;
  remoteStatus.subscribe((key, entry) => {
    repaintLists();
    if (entry?.state !== "connected") return;
    clearTimeout(agentsSoon);
    agentsSoon = setTimeout(refreshAgents, 300);
  });
  setInterval(() => {
    if (["servers", "server"].includes(current(nav).view)) refreshAgents();
  }, AGENTS_MS);
  // A pane main.js was asked to bring forward (a file opened from the tree,
  // the quick-open palette) is the project's pane now.
  onAnchorChange(() => render());
  // Back from the background (the shell's app://resumed): iOS froze the
  // sockets meanwhile. The native side reconnects each server's session; the
  // terminals whose link died re-attach now rather than at their next
  // backoff (terminals.js nudges lost panes on `online`), and a server whose
  // session gave up is retried.
  listen("app://resumed", () => {
    window.dispatchEvent(new Event("online"));
    for (const g of groupsNow()) retryIfDown(g.conn, { invoke, store: remoteStatus }).catch(() => {});
    refreshAgents();
  });
  render();
  // The connect is only worth starting for the place the accessory offers.
  refreshAgents();
  return { show: (name) => showPane(name === "editor" ? "editor" : name === "files" ? "files" : "terminal") };
}

// --- state ------------------------------------------------------------------

function setNav(next, { quiet = false } = {}) {
  const before = routeKey(current(nav)) + nav.tab;
  nav = next;
  storeNav(saveNav(nav));
  const after = routeKey(current(nav)) + nav.tab;
  if (!quiet || before !== after) render();
  else repaintLists();
}

const groupsNow = () => {
  const s = anchorsSnapshot();
  return serverGroups(s.servers, s.anchors);
};

const groupFor = (key) => groupsNow().find((g) => g.key === key) ?? null;
const anchorFor = (id) => anchorsSnapshot().anchors.find((a) => a.id === id) ?? null;
const baseName = (p) => p.replace(/\/+$/, "").split("/").pop() || p;
/// A server path as a person reads it: its home as ~ (macOS's /Users/<you>,
/// Linux's /home/<you>, root's /root). The server's real home isn't known
/// until it's asked, and this is only for reading.
const shortPath = (p) => p.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)|^\/root(?=\/|$)/, "~");
const serverLabel = (conn) => serverNames()[connKey(conn)] || hostName(conn);
const stateOf = (conn) => chipModel(remoteStatus.get(conn), hostName(conn));

// --- the frame ------------------------------------------------------------------

function build() {
  const app = div("m-app");
  app.id = "m-app";

  const bar = el("header", "m-navbar");
  const back = mkBtn("", "m-ib m-back", () => setNav(pop(nav)));
  back.innerHTML = ICONS.back;
  back.setAttribute("aria-label", "Back");
  holdForStack(back);
  const title = div("m-title");
  const titleMain = el("button", "m-title-main");
  const titleSub = div("m-title-sub");
  title.append(titleMain, titleSub);
  const right = div("m-navbar-right");
  bar.append(back, title, right);

  const screen = div("m-screen");
  screen.id = "m-screen";

  const acc = mkBtn("", "m-accessory", () => {
    const last = accessory(nav);
    const a = last && anchorFor(last.id);
    if (a) openProject(a, { pane: last.pane, jump: true });
  });
  acc.id = "m-accessory";

  const tabbar = el("nav", "m-tabbar");
  tabbar.setAttribute("aria-label", "Tabs");
  const tabServers = mkBtn("", "m-tab", () => setNav(switchTab(nav, "servers")));
  tabServers.innerHTML = `${ICONS.server}<span>Servers</span>`;
  tabServers.dataset.tab = "servers";
  const tabSearch = mkBtn("", "m-tab prom", () => setNav(switchTab(nav, "search")));
  tabSearch.innerHTML = ICONS.search;
  tabSearch.dataset.tab = "search";
  tabSearch.setAttribute("aria-label", "Search");
  const searchField = div("m-sfield");
  searchField.innerHTML = ICONS.search;
  const searchIn = el("input", "m-sinput");
  searchIn.type = "search";
  searchIn.placeholder = "Projects and files";
  searchIn.spellcheck = false;
  searchIn.autocapitalize = "off";
  searchIn.setAttribute("autocorrect", "off");
  searchIn.setAttribute("aria-label", "Search");
  searchIn.addEventListener("input", () => runSearch());
  searchField.appendChild(searchIn);
  const searchX = mkBtn("", "m-ib ghost m-sclose", () => {
    searchIn.value = "";
    setNav(switchTab(nav, "servers"));
  });
  searchX.innerHTML = ICONS.x;
  searchX.setAttribute("aria-label", "Close search");
  tabbar.append(tabServers, searchField, searchX, tabSearch);

  const ptool = el("nav", "m-ptool");
  ptool.setAttribute("aria-label", "Project views");
  const seg = div("m-seg");
  seg.setAttribute("role", "tablist");
  const segs = new Map();
  for (const p of PANES) {
    const b = mkBtn("", "m-seg-item", () => showPane(p.id));
    b.innerHTML = `${ICONS[p.icon]}<span>${p.label}</span>`;
    b.dataset.pane = p.id;
    b.setAttribute("role", "tab");
    seg.appendChild(b);
    segs.set(p.id, b);
  }
  const ctx = mkBtn("", "m-ib m-ctx", () => paneAction());
  ptool.append(seg, ctx);

  const kacc = div("m-kacc");
  kacc.id = "m-kacc";

  app.append(bar, screen, acc, tabbar, ptool, kacc);
  document.body.appendChild(app);
  ui = { app, back, titleMain, titleSub, right, screen, acc, tabbar, tabServers, tabSearch, searchIn, ptool, segs, ctx, kacc };
  // A menu opened from a click must not see that click reach the window:
  // menu.js closes on any click there.
  titleMain.addEventListener("click", (e) => {
    e.stopPropagation();
    titleMenu();
  });
  typing = initTyping(kacc);
  initEdgeSwipe();
  initLongPress();
  initTermScroll();
}

/// Press and hold Back: the whole stack, to jump down it in one go.
function holdForStack(btn) {
  let timer = null;
  const start = () => {
    timer = setTimeout(() => {
      timer = null;
      const stack = stackOf(nav);
      if (stack.length < 3) return;
      const r = btn.getBoundingClientRect();
      btn.dataset.held = "1";
      showMenu(r.left, r.bottom + 6, stack.slice(0, -1).map((route, i) => ({
        label: routeTitle(route).title,
        run: () => setNav(popTo(nav, i)),
      })).reverse());
    }, 450);
  };
  const stop = () => clearTimeout(timer);
  btn.addEventListener("pointerdown", start);
  btn.addEventListener("pointerup", stop);
  btn.addEventListener("pointerleave", stop);
  btn.addEventListener("click", (e) => {
    if (btn.dataset.held) {
      delete btn.dataset.held;
      e.stopImmediatePropagation();
    }
  }, true);
}

/// Drag the terminal through its scrollback. xterm 6 scrolls its viewport on
/// wheel events only, so a finger moved nothing; a vertical drag here becomes
/// scrollLines, row by row, and a flick keeps going and slows the way a
/// scroll view does. A full-screen program (vim, less, Claude Code's
/// fullscreen mode) has no scrollback to move: there each row is a wheel
/// notch on the terminal, which xterm turns into what the program asked for
/// — a mouse wheel report, or ↑/↓. A tap still reaches xterm and focuses it.
function initTermScroll() {
  let g = null;
  let fling = 0; // the running fling's frame, or 0
  const stopFling = () => {
    if (fling) cancelAnimationFrame(fling);
    fling = 0;
  };
  // Spend `travel` pt of finger movement (up positive) on the terminal in
  // front; the part short of a row is carried in g.acc.
  const scrollBy = (s, travel) => {
    const term = activeTerm();
    if (!term) return false;
    const screen = s.host.querySelector(".xterm-screen");
    const { lines, rest } = dragLines(s.acc + travel, (screen?.clientHeight ?? 0) / term.rows);
    s.acc = rest;
    if (!lines) return true;
    if (term.buffer.active.type === "alternate") {
      const r = screen?.getBoundingClientRect();
      const at = { clientX: r ? r.left + r.width / 2 : 0, clientY: r ? r.top + r.height / 2 : 0 };
      for (let i = 0; i < Math.abs(lines); i++) {
        screen?.dispatchEvent(new WheelEvent("wheel", {
          ...at, deltaY: Math.sign(lines), deltaMode: WheelEvent.DOM_DELTA_LINE, bubbles: true, cancelable: true,
        }));
      }
      return true;
    }
    const before = term.buffer.active.viewportY;
    term.scrollLines(lines);
    return term.buffer.active.viewportY !== before; // false: at an end, a fling stops
  };
  document.addEventListener("touchstart", (e) => {
    stopFling();
    const host = e.touches.length === 1 && e.target?.closest?.("#terminal-stack .xterm");
    const t = e.touches[0];
    g = host ? { host, x: t.clientX, y: t.clientY, last: t.clientY, acc: 0, on: false, samples: [] } : null;
  }, { passive: true });
  document.addEventListener("touchmove", (e) => {
    if (!g || !activeTerm()) return;
    const t = e.touches[0];
    if (!g.on) {
      const dx = t.clientX - g.x;
      const dy = t.clientY - g.y;
      if (Math.abs(dy) < DRAG_SLOP || Math.abs(dy) < Math.abs(dx)) return;
      g.on = true;
    }
    e.preventDefault();
    scrollBy(g, g.last - t.clientY);
    g.last = t.clientY;
    g.samples.push({ t: e.timeStamp, y: t.clientY });
    if (g.samples.length > 8) g.samples.shift();
  }, { passive: false });
  const end = (e) => {
    const s = g;
    g = null;
    // A fling only through scrollback: in a full-screen program it would be
    // a burst of keys the program never asked for.
    if (!s?.on || e.type !== "touchend" || activeTerm()?.buffer.active.type !== "normal") return;
    let v = releaseVelocity(s.samples, e.timeStamp);
    if (Math.abs(v) < FLING_MIN) return;
    let then = performance.now();
    const frame = (now) => {
      const step = flingStep(v, Math.min(now - then, 50));
      then = now;
      v = step.v;
      fling = v && scrollBy(s, step.travel) ? requestAnimationFrame(frame) : 0;
    };
    fling = requestAnimationFrame(frame);
  };
  document.addEventListener("touchend", end);
  document.addEventListener("touchcancel", end);
}

/// Swipe from the left edge: Back, following the finger.
function initEdgeSwipe() {
  let g = null;
  const moving = () => [ui.screen, document.getElementById("main")];
  document.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    if (e.touches.length !== 1 || !edgeStart(t.clientX) || !canPop(nav)) return;
    if (document.querySelector(".m-scrim, .modal-overlay")) return;
    g = { x: t.clientX, y: t.clientY, t: e.timeStamp, dx: 0, dy: 0 };
  }, { passive: true });
  document.addEventListener("touchmove", (e) => {
    if (!g) return;
    const t = e.touches[0];
    g.dx = t.clientX - g.x;
    g.dy = t.clientY - g.y;
    if (Math.abs(g.dy) > Math.abs(g.dx) && Math.abs(g.dy) > 12) {
      g = null;
      for (const m of moving()) m.style.transform = "";
      return;
    }
    for (const m of moving()) m.style.transform = `translateX(${Math.max(0, g.dx)}px)`;
  }, { passive: true });
  const end = (e) => {
    if (!g) return;
    const go = swipeDecision({ dx: g.dx, dy: g.dy, dt: e.timeStamp - g.t, width: window.innerWidth });
    g = null;
    for (const m of moving()) m.style.transform = "";
    if (go) setNav(pop(nav));
  };
  document.addEventListener("touchend", end);
  document.addEventListener("touchcancel", end);
}

/// Long-press is a phone's right-click: the tree's, the tab strip's and the
/// terminal's context menus are `contextmenu` listeners, which WKWebView never
/// fires for a touch. Synthesized for those surfaces only. The terminal's is
/// the phone's only way to paste into a shell — its Paste row reads the
/// clipboard, and WebKit confirms with its own Paste bubble.
function initLongPress() {
  let timer = null;
  let at = null;
  document.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    const target = e.target?.closest?.("#sidebar .tree-item, #sidebar [data-path], .pane-tab, .anchor-chip, #terminal-stack .xterm");
    if (!target || e.touches.length !== 1) return;
    at = { x: t.clientX, y: t.clientY, target };
    timer = setTimeout(() => {
      timer = null;
      at.target.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, button: 2,
      }));
      // The finger lifting may still click the row underneath, which would
      // both act on it and dismiss the menu that just opened.
      const swallow = (e) => {
        e.stopPropagation();
        e.preventDefault();
      };
      document.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => document.removeEventListener("click", swallow, { capture: true }), 900);
    }, 500);
  }, { passive: true });
  const cancel = () => clearTimeout(timer);
  document.addEventListener("touchmove", (e) => {
    const t = e.touches[0];
    if (at && Math.hypot(t.clientX - at.x, t.clientY - at.y) > 10) cancel();
  }, { passive: true });
  document.addEventListener("touchend", cancel);
  document.addEventListener("touchcancel", cancel);
}

// --- rendering ------------------------------------------------------------------------

function routeTitle(r) {
  switch (r.view) {
    case "servers":
      return { title: "Servers" };
    case "search":
      return { title: "Search" };
    case "deviceKey":
      return { title: "Device key" };
    case "server": {
      const g = groupFor(r.key);
      return { title: g ? serverLabel(g.conn) : "Server", sub: g ? serverAddress(g.conn) : "" };
    }
    case "project": {
      const a = anchorFor(r.id);
      if (!a) return { title: "Project" };
      const branch = gitReadout(a.id)?.branch;
      return { title: baseName(a.path), sub: [serverLabel(a.connection), branch].filter(Boolean).join(" · ") };
    }
    default:
      return { title: "" };
  }
}

function render() {
  const route = current(nav);
  const body = document.body;
  body.dataset.mtab = nav.tab;
  body.dataset.mview = route.view;
  body.dataset.mpane = route.view === "project" ? route.pane ?? "terminal" : "";

  // Title bar.
  const t = routeTitle(route);
  ui.back.hidden = !canPop(nav);
  ui.titleMain.textContent = t.title;
  ui.titleMain.disabled = route.view !== "project";
  if (route.view === "project") ui.titleMain.insertAdjacentHTML("beforeend", ICONS.down);
  ui.titleSub.replaceChildren();
  if (t.sub) {
    if (route.view === "project" || route.view === "server") {
      const conn = route.view === "project" ? anchorFor(route.id)?.connection : groupFor(route.key)?.conn;
      if (conn) ui.titleSub.appendChild(mark(conn));
    }
    ui.titleSub.appendChild(document.createTextNode(t.sub));
  }
  ui.titleSub.hidden = !t.sub;
  ui.right.replaceChildren(...navButtons(route));

  // Tab bar.
  for (const b of [ui.tabServers, ui.tabSearch]) b.classList.toggle("on", b.dataset.tab === nav.tab);
  ui.tabServers.setAttribute("aria-current", String(nav.tab === "servers"));

  // The screen.
  ui.screen.replaceChildren();
  ui.screen.scrollTop = 0;
  switch (route.view) {
    case "servers":
      renderServers();
      break;
    case "server":
      renderServer(route);
      break;
    case "deviceKey":
      renderDeviceKey();
      break;
    case "search":
      renderSearch();
      break;
    case "project":
      enterProject(route);
      break;
  }
  if (route.view !== "project") opts.soloPanel(null);
  paintAccessory();
  if (route.view === "search") setTimeout(() => ui.searchIn.focus(), 0);
}

function paintAccessory() {
  const last = accessory(nav);
  const a = last && anchorFor(last.id);
  const show = !!a && nav.tab === "servers" && current(nav).view !== "project";
  ui.acc.hidden = !show;
  document.body.toggleAttribute("data-macc", show);
  if (!show) return;
  const pane = PANES.find((p) => p.id === (last.pane ?? "terminal"))?.label ?? "Terminal";
  const st = stateOf(a.connection);
  ui.acc.dataset.tone = st?.tone ?? "idle";
  ui.acc.replaceChildren();
  const tx = div("m-tx");
  tx.appendChild(el("b", null, `${baseName(a.path)} · ${pane}`));
  const n = working.get(a.id) ?? 0;
  tx.appendChild(el("small", null, [serverLabel(a.connection), st?.label, n ? `${n} working` : ""].filter(Boolean).join(" · ")));
  ui.acc.appendChild(tx);
  ui.acc.insertAdjacentHTML("beforeend", ICONS.chev);
  ui.acc.setAttribute("aria-label", `Back to ${baseName(a.path)}, ${pane}`);
}

/// Repaint what shows live state (badges, branches, counts) without
/// rebuilding the screen under the user's thumb — only list screens redraw.
function repaintLists() {
  const v = current(nav).view;
  if (v === "servers" || v === "server") {
    const y = ui.screen.scrollTop;
    render();
    ui.screen.scrollTop = y;
  } else {
    paintAccessory();
    if (v === "project") {
      const t = routeTitle(current(nav));
      ui.titleSub.lastChild && (ui.titleSub.lastChild.textContent = t.sub ?? "");
    }
  }
}

function navButtons(route) {
  const ib = (icon, label, run) => {
    const b = mkBtn("", "m-ib", (e) => {
      e.stopPropagation(); // the menus they open close on a click at the window
      run(e);
    });
    b.innerHTML = ICONS[icon];
    b.setAttribute("aria-label", label);
    return b;
  };
  switch (route.view) {
    case "servers":
      return [ib("plus", "Add server", () => addServer())];
    case "server": {
      const g = groupFor(route.key);
      return g ? [ib("more", "Server actions", (e) => serverMenu(e.currentTarget, g.conn))] : [];
    }
    case "project":
      return [ib("more", "Project actions", (e) => projectMenu(e.currentTarget, route))];
    default:
      return [];
  }
}

// --- common bits ------------------------------------------------------------------------

/// The server glyph with its status badge (serverUi.js's, tinted the same).
function mark(conn) {
  const m = el("span", "srv-mark m-mark");
  m.innerHTML = ICONS.server + '<span class="srv-badge"></span>';
  m.dataset.tone = stateOf(conn)?.tone ?? "idle";
  return m;
}

function section(text, cls = "m-sh") {
  return div(cls, text);
}

function list(...cells) {
  const l = div("m-list");
  l.append(...cells.filter(Boolean));
  return l;
}

/// A row: icon tile, title + subtitle, trailing bits, chevron when it goes
/// somewhere.
function cell({ icon, title, sub, mono = false, trail = [], chev = true, run, tone = null, cls = "" }) {
  const c = mkBtn("", `m-cell ${cls}`.trim(), run);
  if (icon) {
    const i = div("m-ico" + (tone ? ` ${tone}` : ""));
    i.innerHTML = ICONS[icon];
    c.appendChild(i);
  }
  const tx = div("m-tx");
  tx.appendChild(el("span", "m-tx-title", title));
  if (sub) tx.appendChild(el("small", mono ? "mono" : null, sub));
  c.appendChild(tx);
  for (const t of trail) c.appendChild(t);
  if (chev) c.insertAdjacentHTML("beforeend", ICONS.chev);
  return c;
}

function pill(n, tone) {
  const p = el("span", `m-pill ${tone}`, String(n));
  return p;
}

function projectCell(a) {
  const g = gitReadout(a.id);
  const sub = [g?.branch ? g.branch + (g.dirty ? " ●" : "") : null, shortPath(a.path)].filter(Boolean).join(" · ");
  const n = working.get(a.id) ?? 0;
  const c = cell({
    icon: "folder",
    title: baseName(a.path),
    sub,
    mono: true,
    trail: n ? [pill(n, "g")] : [],
    run: () => openProject(a),
  });
  c.dataset.project = a.id;
  if (n) c.setAttribute("aria-description", `${n} agent${n === 1 ? "" : "s"} working`);
  return c;
}

// --- Servers ------------------------------------------------------------------------------

function renderServers() {
  const groups = groupsNow();
  if (!groups.length) return renderWelcome();
  for (const g of groups) {
    const st = stateOf(g.conn);
    const head = mkBtn("", "m-srvh" + (st?.tone === "ok" ? "" : " off"), () => setNav(push(nav, { view: "server", key: g.key })));
    head.dataset.server = g.key;
    head.appendChild(mark(g.conn));
    head.appendChild(el("span", "m-srvh-name", serverLabel(g.conn)));
    head.appendChild(el("span", "m-srvh-state", st ? st.label.toLowerCase().replace(/…$/, "…") : "not connected"));
    head.insertAdjacentHTML("beforeend", ICONS.chev);
    ui.screen.appendChild(head);
    const kids = g.projects;
    if (kids.length) ui.screen.appendChild(list(...kids.map(projectCell)));
    else {
      ui.screen.appendChild(list(cell({
        icon: "plus", title: "Add a project…", sub: `A folder on ${serverLabel(g.conn)}`, tone: "acc",
        run: () => addProject(g.conn),
      })));
    }
  }
  ui.screen.appendChild(section(""));
  ui.screen.appendChild(list(cell({
    icon: "key", title: `${cap(deviceName())}'s key`, sub: "Copy it to a server, or install it with a password",
    run: () => setNav(push(nav, { view: "deviceKey" })),
  }), cell({ icon: "gear", title: "Settings", sub: "Theme, terminal, editor", run: () => opts.openSettings() })));
}

/// No servers yet: the device key first (it's what a server needs), then the
/// way to add one.
function renderWelcome() {
  const hero = div("m-hero");
  const tile = div("m-hero-tile");
  tile.innerHTML = '<span class="m-prompt">&gt;</span><span class="m-cursor">_</span>';
  hero.appendChild(tile);
  hero.appendChild(el("h1", null, `A key for ${deviceName()}`));
  hero.appendChild(el("p", null,
    "term.hut signs in to your servers with a key made on this device. " +
    "Add it to a server's ~/.ssh/authorized_keys, or install it with the server's password once."));
  ui.screen.appendChild(hero);
  ui.screen.appendChild(keyCard());
  ui.screen.appendChild(keyButtons());
  const add = mkBtn("Add a server", "m-btn primary wide", () => addServer());
  ui.screen.appendChild(add);
}

async function addServer() {
  const conn = await openServerSheet();
  if (!conn) return;
  const g = groupsNow().find((x) => connKey(x.conn) === connKey(conn));
  if (g) setNav(push(popTo(nav, 0), { view: "server", key: g.key }));
}

/// The server's folder picker (serverPicker.js — discovered repositories,
/// typed paths with completion), then into the project it opened.
async function addProject(conn) {
  const before = activeAnchor()?.id ?? null;
  await openFolderOnServer(conn);
  const a = activeAnchor();
  if (a && a.id !== before && a.connection && connKey(a.connection) === connKey(conn)) openProject(a);
}

// --- one server --------------------------------------------------------------------------------

function renderServer(route) {
  const g = groupFor(route.key);
  if (!g) return;
  const conn = g.conn;
  const entry = remoteStatus.get(conn);
  const st = stateOf(conn);

  const card = div("m-card m-conn");
  const top = div("m-conn-top");
  top.appendChild(mark(conn));
  const tx = div("m-tx");
  tx.appendChild(el("span", "m-tx-title", st?.label ?? "Not connected"));
  tx.appendChild(el("small", "mono", serverAddress(conn)));
  top.appendChild(tx);
  const connected = entry?.state === "connected";
  const busy = entry?.state === "connecting" || entry?.state === "reconnecting";
  const act = mkBtn(connected ? "Reconnect" : busy ? "Connecting…" : "Connect", "m-btn sm" + (connected ? "" : " primary"), () =>
    connected ? reconnectServer(conn) : connectServer(conn));
  act.disabled = busy;
  top.appendChild(act);
  card.appendChild(top);
  if (entry?.state === "disconnected" && entry.error) {
    const msg = incidentMessage(entry.error, { host: hostName(conn) });
    const n = div("m-note bad");
    n.appendChild(div("m-note-title", msg.headline));
    if (msg.detail) n.appendChild(div("m-note-detail", msg.detail));
    card.appendChild(n);
  }
  if (!connected) {
    const stages = div("m-stages");
    card.appendChild(stages);
    // Live only while this screen is up: render() replaces the node, and the
    // subscription with it on the next store change.
    const unmount = mountConnectStages(stages, conn);
    const gone = new MutationObserver(() => {
      if (!stages.isConnected) {
        unmount();
        gone.disconnect();
      }
    });
    gone.observe(ui.screen, { childList: true });
  }
  ui.screen.appendChild(card);

  ui.screen.appendChild(section("Projects"));
  ui.screen.appendChild(list(
    ...g.projects.map(projectCell),
    cell({ icon: "plus", title: "Add a project…", sub: "Pick a folder, or type its path", tone: "acc", run: () => addProject(conn) }),
  ));

  ui.screen.appendChild(section("Server"));
  ui.screen.appendChild(list(
    cell({ icon: "pencil", title: "Edit server", run: () => editServer(conn) }),
    cell({ icon: "key", title: `${cap(deviceName())}'s key`, sub: "Install it here with a password", run: () => installKeyOn(conn) }),
    cell({ icon: "trash", title: "Forget server", chev: false, cls: "danger", run: () => forgetServer(conn) }),
  ));
}

/// Connect: the sheet's probe loop over the saved server, which stays up
/// through the server connect.
function connectServer(conn) {
  return openServerSheet({ server: conn, check: true });
}

async function editServer(conn) {
  const next = await openServerSheet({ server: conn });
  if (!next) return;
  const g = groupsNow().find((x) => connKey(x.conn) === connKey(next));
  if (g) setNav(push(pop(nav), { view: "server", key: g.key }));
}

function serverMenu(btn, conn) {
  const r = btn.getBoundingClientRect();
  showMenu(r.right - 220, r.bottom + 6, [
    { label: "Add a project…", run: () => addProject(conn) },
    { label: "Connect…", run: () => connectServer(conn) },
    { label: "Reconnect", run: () => reconnectServer(conn) },
    { label: "Edit server", run: () => editServer(conn) },
    "-",
    { label: "Forget server…", danger: true, run: () => forgetServer(conn) },
  ]);
}

// --- the device key -----------------------------------------------------------------------------

async function loadKey(create = true) {
  if (deviceKey) return deviceKey;
  const { pubkey } = await ensureDeviceKey(invoke, { create });
  deviceKey = { pubkey, fp: await fingerprint(pubkey) };
  return deviceKey;
}

function keyCard() {
  const card = div("m-list m-keycard");
  const c = cell({ icon: "key", title: "Reading key…", sub: "", mono: true, chev: false, run: () => {} });
  c.classList.add("static");
  card.appendChild(c);
  loadKey().then((k) => {
    const p = parsePubkey(k.pubkey);
    c.querySelector(".m-tx-title").textContent = p?.label ?? "Key";
    let small = c.querySelector("small");
    if (!small) {
      small = el("small", "mono");
      c.querySelector(".m-tx").appendChild(small);
    }
    small.textContent = [shortFingerprint(k.fp), p?.comment].filter(Boolean).join(" · ");
  }).catch((e) => {
    c.querySelector(".m-tx-title").textContent = "No key";
    const small = el("small", null, String(e));
    c.querySelector(".m-tx").appendChild(small);
  });
  return card;
}

function keyButtons() {
  const row = div("m-btnrow");
  const copy = mkBtn("", "m-btn", async () => {
    try {
      const { pubkey } = await loadKey();
      if (await copyText(pubkey)) toast("Key copied: add it to ~/.ssh/authorized_keys on a server", "ok");
    } catch (e) {
      toast(String(e), "err");
    }
  });
  copy.innerHTML = `${ICONS.copy}<span>Copy</span>`;
  const share = mkBtn("", "m-btn", async () => {
    try {
      await shareKey((await loadKey()).pubkey);
    } catch (e) {
      toast(String(e), "err");
    }
  });
  share.innerHTML = `${ICONS.share}<span>Share</span>`;
  row.append(copy, share);
  return row;
}

function renderDeviceKey() {
  const hero = div("m-hero small");
  hero.appendChild(el("p", null,
    `${cap(deviceName())} signs in with this key. It was made on this device and never leaves it; ` +
    "only the public half below is ever shown or sent."));
  ui.screen.appendChild(hero);
  ui.screen.appendChild(keyCard());
  ui.screen.appendChild(keyButtons());
  const text = el("pre", "m-pubkey");
  text.textContent = "…";
  loadKey().then((k) => (text.textContent = k.pubkey)).catch(() => (text.textContent = ""));
  ui.screen.appendChild(section("Public key"));
  ui.screen.appendChild(text);
  const groups = groupsNow();
  if (groups.length) {
    ui.screen.appendChild(section("Install with a password, once"));
    ui.screen.appendChild(list(...groups.map((g) => cell({
      icon: "server", title: serverLabel(g.conn), sub: serverAddress(g.conn), mono: true,
      run: () => installKeyOn(g.conn),
    }))));
  }
}

/// Install the device key on `conn` with its password, used once.
async function installKeyOn(conn) {
  const password = await passwordSheet(conn);
  if (!password) return;
  try {
    const { pubkey } = await loadKey();
    await invoke("ssh_install_key", { conn, password, pubkey });
    toast(`Key installed on ${serverLabel(conn)}`, "ok");
  } catch (e) {
    toast(`Couldn't install the key: ${e}`, "err");
  }
}

/// One password field in a sheet; resolves the text or null. Never stored:
/// the field is emptied as it's read.
function passwordSheet(conn) {
  return new Promise((resolve) => {
    const overlay = div("m-scrim");
    const sheet = div("m-sheet short");
    sheet.setAttribute("role", "dialog");
    overlay.appendChild(sheet);
    sheet.appendChild(div("m-grab"));
    const bar = div("m-sheet-bar");
    const done = (v) => {
      overlay.remove();
      resolve(v);
    };
    const go = mkBtn("Install", "m-btn sm primary", () => {
      const v = input.value;
      input.value = "";
      if (v) done(v);
    });
    bar.append(mkBtn("Cancel", "m-btn sm", () => done(null)), div("m-sheet-title", "Install key"), go);
    sheet.appendChild(bar);
    const f = div("m-field");
    f.appendChild(el("label", null, `Password for ${serverAddress(conn)}`));
    const input = el("input", "m-inp");
    input.type = "password";
    input.autocomplete = "off";
    input.addEventListener("keydown", (e) => e.key === "Enter" && go.click());
    f.appendChild(input);
    sheet.appendChild(f);
    sheet.appendChild(div("m-hint", "Used once to add this device's key to ~/.ssh/authorized_keys, then forgotten. Never saved."));
    overlay.addEventListener("mousedown", (e) => e.target === overlay && done(null));
    document.body.appendChild(overlay);
    input.focus();
  });
}

// --- a project ----------------------------------------------------------------------------------

/// Open a project: it becomes the active anchor (its terminals, tree and
/// editor follow, main.js), and its page is pushed — or, from the accessory,
/// the stack is rebuilt under it.
function openProject(a, { pane = null, jump = false } = {}) {
  const route = { view: "project", id: a.id, pane: pane ?? (nav.last?.id === a.id ? nav.last.pane : null) ?? "terminal" };
  if (activeAnchor()?.id !== a.id) setActiveAnchor(a.id);
  const serverKey = connKey(a.connection);
  if (jump) setNav(goTo(nav, route, serverKey));
  else if (nav.tab === "search") setNav(openFromSearch(nav, route));
  else setNav(push(nav, route));
}

function enterProject(route) {
  const a = anchorFor(route.id);
  if (!a) return;
  if (activeAnchor()?.id !== a.id) setActiveAnchor(a.id);
  const pane = route.pane ?? "terminal";
  opts.soloPanel(pane === "files" ? null : pane);
  for (const [id, b] of ui.segs) {
    b.classList.toggle("on", id === pane);
    b.setAttribute("aria-selected", String(id === pane));
  }
  const ctx = { terminal: ["kbd", "Keyboard"], files: ["plus", "New file"], editor: ["search", "Go to file"] }[pane];
  ui.ctx.innerHTML = ICONS[ctx[0]];
  ui.ctx.setAttribute("aria-label", ctx[1]);
  if (pane === "terminal") requestAnimationFrame(() => {
    scheduleFit();
    claimSize();
  });
  typing?.refresh();
}

function showPane(pane) {
  if (current(nav).view !== "project") return;
  setNav(replaceTop(nav, { pane }));
}

/// The toolbar's one contextual button.
function paneAction() {
  const pane = current(nav).pane ?? "terminal";
  if (pane === "terminal") {
    typing.wants();
    focusTerminal();
  }
  else if (pane === "files") newTreeEntry(false);
  else opts.quickOpen();
}

/// The title's menu: the server's other projects (the desktop's project
/// menu, for one server), and a way to add one.
function titleMenu() {
  const route = current(nav);
  if (route.view !== "project") return;
  const a = anchorFor(route.id);
  if (!a) return;
  const g = groupsNow().find((x) => connKey(x.conn) === connKey(a.connection));
  const r = ui.titleMain.getBoundingClientRect();
  const others = (g?.projects ?? []).map((p) => ({
    label: baseName(p.path),
    selected: p.id === a.id,
    run: () => p.id !== a.id && setNav(replaceTop(nav, { id: p.id, pane: route.pane })),
  }));
  showMenu(r.left, r.bottom + 6, [
    ...others,
    "-",
    { label: `Add a project on ${serverLabel(a.connection)}…`, run: () => addProject(a.connection) },
  ]);
}

function projectMenu(btn, route) {
  const a = anchorFor(route.id);
  if (!a) return;
  const r = btn.getBoundingClientRect();
  showMenu(r.right - 220, r.bottom + 6, [
    { label: "New terminal tab", run: () => {
      showPane("terminal");
      newTab();
    } },
    { label: "Go to file…", run: () => opts.quickOpen() },
    { label: "Review agent changes", run: () => import("./agentReviewUi.js").then((m) => m.toggleAgentReview()) },
    "-",
    { label: "Reconnect", run: () => reconnectServer(a.connection) },
    { label: "Server", run: () => setNav(push(nav, { view: "server", key: connKey(a.connection) })) },
    { label: "Settings", run: () => opts.openSettings() },
    "-",
    { label: "Remove project…", danger: true, run: async () => {
      const ok = await confirmDialog({
        title: `Remove ${baseName(a.path)}?`,
        body: "It leaves term.hut's list. Nothing on the server is deleted.",
        confirmLabel: "Remove",
        danger: true,
      });
      if (ok) removeAnchor(a.id);
    } },
  ]);
}

// --- Search ---------------------------------------------------------------------------------------

function renderSearch() {
  const results = div("m-results");
  results.id = "m-results";
  ui.screen.appendChild(results);
  runSearch();
}

/// Projects across every server, then files in the current project
/// (fs_search), current project first.
async function runSearch() {
  const results = document.getElementById("m-results");
  if (!results) return;
  const q = ui.searchIn.value.trim();
  const gen = ++searchSeq;
  const ql = q.toLowerCase();
  const { anchors } = anchorsSnapshot();
  const active = activeAnchor();
  const projects = anchors
    .filter((a) => a.connection && !a.parentId)
    .filter((a) => !ql || baseName(a.path).toLowerCase().includes(ql) || a.path.toLowerCase().includes(ql))
    .sort((x, y) => (y.id === active?.id) - (x.id === active?.id) || (y.lastUsed ?? 0) - (x.lastUsed ?? 0))
    .slice(0, 12);
  const frag = [];
  if (projects.length) {
    frag.push(section("Projects"));
    frag.push(list(...projects.map((a) => {
      const c = cell({
        icon: "folder", title: "", sub: `${serverLabel(a.connection)} · ${shortPath(a.path)}`, mono: true, chev: false,
        run: () => openProject(a),
      });
      c.querySelector(".m-tx-title").replaceChildren(highlight(baseName(a.path), q));
      return c;
    })));
  }
  results.replaceChildren(...frag);
  if (!active || !q) {
    if (!projects.length) results.appendChild(div("m-empty", q ? "Nothing matches" : "No projects yet"));
    return;
  }
  let hits = [];
  try {
    hits = await invoke("fs_search", { root: active.path, query: q, conn: active.connection });
  } catch {
    hits = [];
  }
  if (gen !== searchSeq) return;
  if (!Array.isArray(hits) || !hits.length) {
    if (!projects.length) results.appendChild(div("m-empty", "Nothing matches"));
    return;
  }
  results.appendChild(section(`Files in ${baseName(active.path)}`));
  results.appendChild(list(...hits.slice(0, 30).map((rel) => {
    const cut = rel.lastIndexOf("/");
    const c = cell({
      icon: "doc", title: "", sub: cut > 0 ? rel.slice(0, cut) : "", mono: true, chev: false,
      run: () => openFile(active, rel),
    });
    c.querySelector(".m-tx-title").replaceChildren(highlight(rel.slice(cut + 1), q));
    c.classList.add("file");
    return c;
  })));
}

async function openFile(a, rel) {
  openProject(a, { pane: "editor" });
  const { openInEditor } = await import("./editor.js");
  openInEditor(`${a.path.replace(/\/+$/, "")}/${rel}`);
}

/// `text` with the first run of `q` in it marked.
function highlight(text, q) {
  const span = el("span");
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) {
    span.textContent = text;
    return span;
  }
  span.append(text.slice(0, i), el("mark", null, text.slice(i, i + q.length)), text.slice(i + q.length));
  return span;
}

// --- agents ---------------------------------------------------------------------------------------

/// How many agents are working in each project: one agents_list per
/// connected server, matched to projects by working directory.
async function refreshAgents() {
  const groups = groupsNow().filter((g) => remoteStatus.get(g.conn)?.state === "connected" && g.projects.length);
  let changed = false;
  await Promise.all(groups.map(async (g) => {
    let rows;
    try {
      rows = await invoke("agents_list", { conn: g.conn });
    } catch {
      return;
    }
    for (const a of g.projects) {
      const root = a.path.replace(/\/+$/, "");
      const n = (Array.isArray(rows) ? rows : []).filter((r) => {
        const cwd = r?.meta?.cwd;
        return r?.live === true && !!cwd && (cwd === root || cwd.startsWith(root + "/"));
      }).length;
      if ((working.get(a.id) ?? 0) !== n) changed = true;
      working.set(a.id, n);
    }
  }));
  if (changed) repaintLists();
}

function cap(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}
