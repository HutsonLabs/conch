// The phone layout (design/iphone, the iPhone redesign): the same app,
// navigated the way iOS is. A router (mobileRouter.js): the tabs Now ·
// Projects · Settings and the Search circle (mobileTabBar.js), a push stack
// in each (mobileNav.js), and every place a registered view
// (mobileView<Name>.js, imported below) that render() looks up and calls.
// Pushed screens (a project, a session, a review) hide the tab bar and the
// accessory (Q2, Q10); ‹ or an edge swipe goes back.
//
// Until each screen's slice replaces its view, the views are stubs over
// today's screens, kept here as `legacy` (design/plans/iphone-redesign.md
// Q32): the Servers list, a server's Projects, Settings, the device key,
// Search, and a project's panel — one solid panel whose tabs (terminals,
// Claude sessions and files alike) sit in a thin glass strip at the bottom,
// + beside them; the top bar holds only ‹, the project's name (which opens
// the Files / Changes drawer) and ⋯ for the tab in front.
//
// It is a layer over the desktop app, not a second app: the servers and
// projects are anchors.js's, the connect is the desktop's probe loop, the
// panel shows main.js's own #terminal-pane and #editor-pane one at a time,
// the tabs are the engines' own (tabstrip.js watchStrips), the drawer is the
// desktop's #sidebar, its name capsule the titlebar's #status-path and its
// branch capsule #status-git (opening #branch-menu). Only html.mobile ever
// runs this; the desktop never imports past main.js's isPhone check.
//
// Every project is remote: there is no "this machine" on a phone.
import { invoke, listen } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { toast, promptDialog } from "./toast.js";
import { showMenu } from "./menu.js";
import { copyText } from "./clipboard.js";
import {
  anchorsSnapshot, gitReadout, onAnchorChange, onLocationChange, setActiveAnchor, activeAnchor,
  connKey, openFolderOnServer, forgetServer, confirmRemoveAnchor,
} from "./anchors.js";
import { remoteStatus, mountConnectStages, hostName } from "./remoteUi.js";
import { reconnectServer } from "./serverUi.js";
import { chipModel, retryIfDown } from "./remoteStatus.js";
import { incidentMessage } from "./remoteIncident.js";
import { serverGroups } from "./servers.js";
import {
  newTab, runInNewTab, scheduleFit, claimFront, tabStates, clearActiveTerm, activeOsc7, focusTerminal,
  linkedPane, watchShell,
} from "./terminals.js";
import {
  current, push, pop, popTo, replaceTop, switchTab, openFromSearch, goTo, accessory,
  prune, saveNav, restoreNav, canPop, stackOf, routeKey, edgeStart, swipeDecision,
} from "./mobileNav.js";
import { viewFor, chromeFor, scrollChrome, sessionRef, sessionOf, sessionRoute, tabTarget } from "./mobileRouter.js";
import { sheet as openSheet, menu as openMenu } from "./mobileSheet.js";
import { parseHolder } from "./hostLayout.js";
import { getSetting } from "./settings.js";
import { createTabBar } from "./mobileTabBar.js";
// Every view registers itself with the router at import. A screen's slice
// rewrites its own module; this list doesn't change.
import "./mobileViewNow.js";
import "./mobileViewProjects.js";
import "./mobileViewSettings.js";
import "./mobileViewSettingsAppearance.js";
import "./mobileViewSettingsKeyboard.js";
import "./mobileViewSettingsServer.js";
import "./mobileViewDeviceKey.js";
import "./mobileViewSearch.js";
import "./mobileViewProject.js";
import "./mobileViewSession.js";
import "./mobileViewReview.js";
import { initTermScroll } from "./termScroll.js";
import { mergeTabs, frontRef, tabDot, moveRef, idOf, ownerOf, scrollToShow } from "./mobileTabs.js";
import { watchStrips } from "./tabstrip.js";
import { tabLook } from "./panels.js";
import { fileIcon } from "./icons.js";
import { ensureDeviceKey, parsePubkey, fingerprint, shortFingerprint } from "./deviceKey.js";
import { serverAddress } from "./hostForm.js";
import { openServerSheet, shareKey, setServerSheetNav } from "./mobileServerSheet.js";
import { loadNav, storeNav, deviceName, tabNames, setTabName } from "./mobileStore.js";
import { initTyping, compose as composeLine } from "./mobileTyping.js";
import { openKeyEditor } from "./mobileKeyEditor.js";
import { ICONS } from "./mobileIcons.js";
import { onAgentCards, refreshAgentCards } from "./agentStore.js";
import { projectCounts } from "./agentModel.js";

// How often the tab strip's dots (waiting, working) are re-read while a
// project is on screen: a tab's title animates, its command starts and ends.
const DOTS_MS = 1_200;

let nav;
let ui; // the DOM handles
let opts; // main.js's hooks: { soloPanel(name), quickOpen(), openSettings() }
let typing;
let deviceKey = null; // { pubkey, fp } once read
// Anchor id -> { waiting, working }: every agent at work in it — a session
// in one of its terminals or a detached agent — from the shared read
// (agentStore.js), on every server and project, not just the open one.
let counts = new Map();
const countOf = (id) => counts.get(id) ?? { waiting: 0, working: 0 };
let searchSeq = 0;
// The engines' strips as last rendered (tabstrip.js watchStrips), the strip
// order per project, and what the strip shows now.
const strips = { term: { strip: null, list: [], active: null }, editor: { strip: null, list: [], active: null } };
const orders = new Map(); // anchor id -> [ref]
let tabs = { order: [], tabs: [] };
let front = null; // the ref in front
let tabsSoon = 0;
let stripCount = 0; // how many tabs the strip last drew
let ahead = 0; // commits waiting to go up, as the project's last status said
// The legacy panel (a project's, also a session's until its slice lands):
// the anchor it shows, null when it isn't up.
let panelId = null;
let leave = null; // the view on screen's cleanup, from its render
let chrome = { tabBar: false, accessory: false, largeTitle: false };
let scrolled = { y: 0, min: false, inline: false };
let lastTab = "now"; // the tab the Search bar's folded circle returns to
let relist = false; // the screen is one of today's lists, redrawn as live state changes

/// Build the layer. `hooks.soloPanel(name)` shows exactly one of main.js's
/// panes ("terminal" | "editor" | null); `hooks.quickOpen()` is ⌘P and
/// `hooks.openSettings()` the settings modal.
export function initMobile(hooks) {
  opts = hooks;
  nav = restoreNav(loadNav());
  // Add server's Ready opens what it found through the router.
  setServerSheetNav(ctx);
  build();
  watchStrips((strip, list, active) => {
    const owner = strip.paneId === "terminal-pane" ? "term" : strip.paneId === "editor-pane" ? "editor" : null;
    if (!owner) return;
    const had = strips[owner].list.length;
    strips[owner] = { strip, list: list ?? [], active: active ?? null };
    // The last file closed: the panel goes back to the terminal.
    if (owner === "editor" && had && !strips.editor.list.length && panelId &&
      current(nav).pane === "editor") setNav(replaceTop(nav, { pane: "terminal" }));
    if (!tabsSoon) tabsSoon = requestAnimationFrame(() => {
      tabsSoon = 0;
      paintTabs();
    });
  });
  onLocationChange(() => {
    const groups = groupsNow();
    const anchorAlive = (id) => anchorsSnapshot().anchors.some((a) => a.id === id);
    const alive = (r) => {
      if (r.view === "project") return anchorAlive(r.id);
      if (r.view === "session") return anchorAlive(sessionOf(r.ref)?.project);
      if (r.view === "settingsServer") return groups.some((g) => g.key === r.key);
      return true;
    };
    setNav(prune(nav, alive), { quiet: true });
  });
  window.addEventListener("anchors-git", () => repaintLists());
  // Offline (states E): the bar drops its badge and accessory, and gets
  // them back by itself.
  window.addEventListener("online", () => paintBar());
  window.addEventListener("offline", () => paintBar());
  // A server coming up is when its agents can first be counted.
  let agentsSoon = null;
  remoteStatus.subscribe((key, entry) => {
    repaintLists();
    if (entry?.state !== "connected") return;
    clearTimeout(agentsSoon);
    agentsSoon = setTimeout(refreshAgentCards, 300);
  });
  onAgentCards(agentsChanged);
  setInterval(() => {
    if (document.hidden) return;
    if (panelId) paintTabs();
    else if (!ui.bar.acc.hidden) paintBar();
  }, DOTS_MS);
  // A pane main.js was asked to bring forward (a file opened from the tree,
  // the quick-open palette) is the project's pane now.
  onAnchorChange(() => render());
  // The commit card's push button says how many commits are waiting to go up.
  listen("git://status", (e) => {
    const { root, snapshot } = e.payload ?? {};
    if (root && root === activeAnchor()?.path) paintAhead((ahead = snapshot?.ahead ?? 0));
  });
  // Back from the background (the shell's app://resumed): iOS froze the
  // sockets meanwhile. The native side reconnects each server's session; the
  // terminals whose link died re-attach now rather than at their next
  // backoff (terminals.js nudges lost panes on `online`), and a server whose
  // session gave up is retried.
  listen("app://resumed", () => {
    window.dispatchEvent(new Event("online"));
    for (const g of groupsNow()) retryIfDown(g.conn, { invoke, store: remoteStatus }).catch(() => {});
    refreshAgentCards();
  });
  render();
  return {
    show: (name) => (name === "files" ? openDrawer("files") : showPane(name === "editor" ? "editor" : "terminal")),
  };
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
/// The name this device gave a server, else its host (anchors.js placeLabel).
const serverLabel = (conn) => hostName(conn);
const stateOf = (conn) => chipModel(remoteStatus.get(conn), hostName(conn));
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
/// A tab's look: panels.js's, as on the desktop. Without a listing to name the
/// foreground program, a shell titled by Claude Code is Claude Code too (the
/// same reading termTitle.js isAgentPane makes).
const look = (owner, it) =>
  tabLook(owner, owner === "term" && !it.agent && /^claude( code)?\b/i.test(it.title ?? "") ? { ...it, agent: "claude" } : it);

// --- the frame ------------------------------------------------------------------

function circle(icon, label, run, cls = "m-glass") {
  const b = mkBtn("", `m-gc ${cls}`, (e) => {
    e.stopPropagation(); // the menus they open close on a click at the window
    run(e);
  });
  b.innerHTML = ICONS[icon];
  b.setAttribute("aria-label", label);
  return b;
}

function build() {
  const app = div("m-app");
  app.id = "m-app";

  // The top bar: ‹ wherever there's somewhere to go back to, the project's
  // name (or the large title, collapsed inline), the view's actions.
  const bar = el("header", "m-nav");
  const lead = mkBtn("", "m-gc m-glass m-back", () => canPop(nav) && setNav(pop(nav)));
  holdForStack(lead);
  const name = document.getElementById("status-path");
  if (!name.querySelector(".mi")) name.insertAdjacentHTML("beforeend", ICONS.down);
  name.classList.add("m-glass");
  name.removeAttribute("title");
  name.setAttribute("aria-label", "Files and changes");
  // The titlebar's own handler opens its folder menu; here the name opens
  // the drawer instead, so the click is taken before it reaches the button.
  bar.addEventListener("click", (e) => {
    if (!e.target.closest("#status-path")) return;
    e.stopPropagation();
    e.preventDefault();
    openDrawer();
  }, true);
  const right = div("m-nav-right");
  const ntitle = div("m-ntitle");
  ntitle.setAttribute("aria-hidden", "true"); // the large title is the heading
  bar.append(lead, name, ntitle, el("span", "sp"), right);

  const screen = div("m-screen");
  screen.id = "m-screen";

  // The tab bar, the Search circle and the accessory (mobileTabBar.js).
  const tabbar = createTabBar({
    tab: (t) => {
      if (t !== "search") lastTab = t;
      setNav(switchTab(nav, t));
    },
    expand: () => {
      scrolled = { ...scrolled, min: false };
      paintBar();
    },
    accessory: () => {
      const last = accessory(nav);
      if (last) openSession(last.ref);
    },
    fold: () => {
      tabbar.input.value = "";
      tabbar.input.blur();
      setNav(switchTab(nav, lastTab));
    },
    search: () => runSearch(),
  });
  // A project's tabs, and + beside them.
  const ptabs = el("nav", "m-ptabs m-glass");
  ptabs.id = "m-ptabs";
  ptabs.setAttribute("role", "tablist");
  ptabs.setAttribute("aria-label", "Tabs");
  ptabs.addEventListener("contextmenu", (e) => {
    const t = e.target.closest(".m-pt");
    if (!t) return;
    e.preventDefault();
    tabMenu(t.dataset.ref, e.clientX, e.clientY);
  });
  const newtab = circle("plus", "New tab", (e) => newTabMenu(e.currentTarget));
  newtab.classList.add("m-newtab");
  newtab.classList.remove("m-gc");

  const kacc = div("m-kacc");
  kacc.id = "m-kacc";

  const dscrim = div("m-dscrim");
  dscrim.addEventListener("click", () => closeDrawer());

  // A file's panel: its path and its language server on one quiet line —
  // the titlebar's own LSP chip, moved into the editor's header.
  const lsp = document.getElementById("status-lsp");
  const edHead = document.getElementById("editor-header");
  if (lsp && edHead) edHead.appendChild(lsp);

  app.append(screen, div("m-edge-t"), div("m-edge-b"), bar, tabbar.el, ptabs, newtab, kacc, dscrim);
  document.body.appendChild(app);
  ui = { app, lead, name, ntitle, right, screen, bar: tabbar, searchIn: tabbar.input, ptabs, newtab, kacc };
  // The chrome steps back as a list scrolls (now B): the tab bar minimizes,
  // the large title goes inline.
  screen.addEventListener("scroll", () => {
    const t = screen.querySelector(".m-ltitle");
    const next = scrollChrome(scrolled, screen.scrollTop, { titleH: t ? t.offsetHeight : undefined, largeTitle: chrome.largeTitle && !!t });
    if (next.min === scrolled.min && next.inline === scrolled.inline) {
      scrolled = next;
      return;
    }
    scrolled = next;
    paintScrolled();
  }, { passive: true });
  typing = initTyping(kacc, { customize: (kind) => openKeyEditor(kind) });
  initEdgeSwipe();
  initLongPress();
  initTermScroll();
}

/// Press and hold ‹: the whole stack, to jump down it in one go.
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
        label: routeTitle(route),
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

/// Swipe from the left edge: ‹, following the finger.
function initEdgeSwipe() {
  let g = null;
  const moving = () => [ui.screen, document.getElementById("main")];
  document.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    if (e.touches.length !== 1 || !edgeStart(t.clientX) || !canPop(nav)) return;
    if (document.querySelector(".m-scrim, .modal-overlay") || document.body.dataset.mdrawer) return;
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
    const target = e.target?.closest?.("#sidebar .tree-item, #sidebar [data-path], .m-pt, .anchor-chip, #terminal-stack .xterm");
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

const TITLES = {
  now: "Now", projects: "Projects", settings: "Settings", search: "Search", review: "Review",
  settingsAppearance: "Appearance", settingsKeyboard: "Keyboard",
};

/// A place's name: Back's label, the inline title. The view's own, else
/// today's.
function routeTitle(r) {
  const own = viewFor(r)?.title?.(r);
  if (own) return own;
  switch (r.view) {
    case "deviceKey":
      return `${cap(deviceName())}'s key`;
    case "settingsServer": {
      const g = groupFor(r.key);
      return g ? serverLabel(g.conn) : "Server";
    }
    case "project":
    case "session": {
      const a = anchorFor(r.view === "project" ? r.id : sessionOf(r.ref)?.project);
      return a ? baseName(a.path) : "Project";
    }
    default:
      return TITLES[r.view] ?? "";
  }
}

/// What a view gets to act with (mobileRouter.js).
const ctx = {
  get nav() {
    return nav;
  },
  setNav: (next) => setNav(next),
  push: (route) => setNav(push(nav, route)),
  pop: () => setNav(pop(nav)),
  openSession: (ref) => openSession(ref),
  openReview: (target) => setNav(nav.tab === "search" ? openFromSearch(nav, { view: "review", target }) : push(nav, { view: "review", target })),
  // SES3's compose line over the terminal in front, `prefill` in it
  // (mobileTyping.js compose): nothing is sent until Return.
  compose: (prefill = "") => composeLine(prefill),
  // F6's sheet and pull-down menu (mobileSheet.js); a menu's icons are
  // ICONS or kit names (mobileIcons.js KIT_ICONS).
  sheet: (opts) => openSheet(opts),
  menu: (anchor, entries, o) => openMenu(anchor, entries, o),
  // Today's screens, for the stubs until each screen's slice lands. Goes
  // with the last stub (X1).
  legacy: {
    servers: () => ((relist = true), renderServers()),
    projects: () => ((relist = true), renderProjects()),
    settings: () => renderSettings(),
    settingsPage: (route) => renderSettingsPage(route),
    server: (route) => ((relist = true), renderServer(route)),
    deviceKey: () => renderDeviceKey(),
    search: () => renderSearch(),
    panel: (route) => enterPanel(route),
    review: (route) => renderReview(route),
  },
};

function render() {
  let route = current(nav);
  let view = viewFor(route);
  if (!view) {
    // A place no view draws (shouldn't happen): Now.
    nav = switchTab(nav, "now");
    route = current(nav);
    view = viewFor(route);
  }
  const body = document.body;
  body.dataset.mtab = nav.tab;
  body.dataset.mview = route.view;
  body.dataset.mpane = "";
  if (nav.tab !== "search") lastTab = nav.tab;

  const was = leave;
  leave = null;
  panelId = null;
  relist = false;
  try {
    was?.();
  } catch (e) {
    console.error(e);
  }
  chrome = chromeFor(route, view);
  scrolled = { y: 0, min: false, inline: false };
  ui.screen.replaceChildren();
  ui.screen.scrollTop = 0;
  const out = view.render(ui.screen, route, ctx);
  if (typeof out === "function") leave = out;
  // The legacy panel is main.js's own panes: away from it, they hide.
  if (!panelId) {
    opts.soloPanel(null);
    closeDrawer();
  }
  paintNav(route);
  paintBar();
  paintScrolled();
  if (route.view === "search") setTimeout(() => ui.searchIn.focus(), 0);
}

/// The top bar for `route`: ‹ wherever there is somewhere to go back to,
/// and the view's actions.
function paintNav(route) {
  const back = canPop(nav);
  ui.lead.innerHTML = ICONS.back;
  ui.lead.hidden = !back;
  if (back) ui.lead.setAttribute("aria-label", `Back to ${routeTitle(top2())}`);
  const view = viewFor(route);
  const right = view?.actions ? view.actions(route, ctx) ?? [] : legacyActions(route);
  ui.right.replaceChildren(...right);
  ui.ntitle.textContent = chrome.largeTitle ? routeTitle(route) : "";
}

/// Where Back goes: the route under the top, or Search for one opened from it.
function top2() {
  const stack = stackOf(nav);
  const from = current(nav)?.from;
  if (from && from !== nav.tab) return { view: from };
  return stack.length > 1 ? stack.at(-2) : { view: nav.tab };
}

/// Today's actions, for the stubs: + on the Servers list and a server, ⋯ on
/// a project's panel.
function legacyActions(route) {
  switch (route.view) {
    case "now":
      return [tint(circle("plus", "Add a server", () => addServer()))];
    case "settingsServer": {
      const g = groupFor(route.key);
      return g ? [tint(circle("plus", "Add a project", () => addProject(g.conn)))] : [];
    }
    case "project":
    case "session":
      return [circle("more", "Tab options", (e) => tabOptions(e.currentTarget))];
    default:
      return [];
  }
}

const tint = (b) => {
  b.classList.add("tint");
  return b;
};

/// The minimized bar and the inline title, as the list last scrolled.
function paintScrolled() {
  ui.bar.el.dataset.min = scrolled.min && nav.tab !== "search" ? "1" : "";
  document.body.toggleAttribute("data-mtitle", chrome.largeTitle && scrolled.inline);
}

/// The tab bar: which tab, Now's badge (every agent waiting on you), and
/// the accessory — the last live session, on tab roots (Q10). Offline
/// (states E) neither: nothing it would count or return to can be reached.
function paintBar() {
  const offline = navigator.onLine === false;
  const waiting = offline ? 0 : [...counts.values()].reduce((t, c) => t + c.waiting, 0);
  ui.bar.paint({
    tab: nav.tab, show: chrome.tabBar, min: scrolled.min, waiting, back: lastTab,
    accessory: chrome.accessory && !offline ? accessoryCard() : null,
  });
  document.body.toggleAttribute("data-macc", !ui.bar.acc.hidden);
}

/// The accessory's card for the last session: what's in it and whether it
/// waits on you, from its tab (when its project is the open one) or the
/// shared read.
function accessoryCard() {
  const last = accessory(nav);
  const s = last && sessionOf(last.ref);
  const a = s && anchorFor(s.project);
  if (!a) return null;
  const here = activeAnchor()?.id === a.id;
  const model = here ? mergeTabs({ term: strips.term, editor: strips.editor, order: orders.get(a.id) ?? [], names: tabNames(), look }) : null;
  const t = model?.tabs.find((x) => x.ref === s.tab) ?? null;
  const dot = t ? tabDot(t, tabStates().get(t.id)) : "";
  const st = stateOf(a.connection);
  const n = countOf(a.id);
  const busy = dot === "wait" || dot === "run" ? dot : !t && n.waiting ? "wait" : !t && n.working ? "run" : "";
  const what = t?.title ?? "Terminal";
  const why = busy === "wait" ? "Waiting on you" : busy === "run" ? "Working" : st?.tone === "ok" ? "" : st?.label;
  const server = serverLabel(a.connection);
  const state = busy === "wait" ? "waiting" : busy === "run" ? "working" : st && st.tone !== "ok" && st.tone !== "idle" ? "error" : "pending";
  const title = `${what} · ${baseName(a.path)}`;
  return {
    title, state, sub: [why, server].filter(Boolean).join(" · "),
    label: `Back to ${what} in ${baseName(a.path)}${why ? `, ${why.toLowerCase()}` : ""}`,
  };
}

/// Repaint what shows live state (badges, branches, counts) without
/// rebuilding the screen under the user's thumb — only list screens redraw.
function repaintLists() {
  if (relist) {
    const y = ui.screen.scrollTop;
    const keep = scrolled;
    render();
    ui.screen.scrollTop = y;
    scrolled = keep;
    paintScrolled();
  } else {
    paintBar();
  }
}

// --- common bits ------------------------------------------------------------------------

function section(text, cls = "m-sh") {
  return div(cls, text);
}

function list(...cells) {
  const l = div("m-list");
  l.append(...cells.filter(Boolean));
  return l;
}

function largeTitle(text, sub = null) {
  const t = div("m-ltitle" + (sub ? " with-sub" : ""), text);
  t.setAttribute("role", "heading");
  t.setAttribute("aria-level", "1");
  return sub ? [t, sub] : [t];
}

/// A row: icon tile, title + subtitle, trailing bits, chevron when it goes
/// somewhere.
function cell({ icon, iconHtml = null, title, sub, mono = false, trail = [], chev = true, run, tone = null, cls = "", st = null }) {
  const c = mkBtn("", `m-cell ${cls}`.trim(), run);
  if (icon || iconHtml) {
    const i = div("m-ico" + (tone ? ` ${tone}` : ""));
    i.innerHTML = iconHtml ?? ICONS[icon];
    if (st) {
      const s = el("i", "m-st");
      s.dataset.tone = st;
      i.appendChild(s);
    }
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

function pill(n, tone, what) {
  const p = el("span", `m-pill ${tone}`, String(n));
  p.setAttribute("aria-label", `${n} ${what}`);
  return p;
}

/// The agents waiting on you in a project: the shared read's, every
/// project; the open project's own tabs may know sooner (a BEL, a title).
function waitingIn(a) {
  const read = countOf(a.id).waiting;
  if (activeAnchor()?.id !== a.id) return read;
  const states = tabStates();
  const m = mergeTabs({ term: strips.term, editor: strips.editor, look });
  return Math.max(read, m.tabs.filter((t) => t.owner === "term" && tabDot(t, states.get(t.id)) === "wait").length);
}

function agentPills(projects) {
  const wait = projects.reduce((s, a) => s + waitingIn(a), 0);
  const run = projects.reduce((s, a) => s + countOf(a.id).working, 0);
  return [wait ? pill(wait, "w", "waiting on you") : null, run ? pill(run, "g", "working") : null].filter(Boolean);
}

function projectCell(a, { recent = false } = {}) {
  const g = gitReadout(a.id);
  const branch = g?.branch ? g.branch + (g.dirty ? " ●" : "") : null;
  const sub = recent
    ? [serverLabel(a.connection), branch].filter(Boolean).join(" · ")
    : [branch, shortPath(a.path)].filter(Boolean).join(" · ");
  const c = cell({
    icon: "folder",
    tone: activeAnchor()?.id === a.id ? "acc" : null,
    title: baseName(a.path),
    sub,
    mono: true,
    trail: agentPills([a]),
    run: () => openProject(a, { jump: recent }),
  });
  c.dataset.project = a.id;
  const n = countOf(a.id).working;
  if (n) c.setAttribute("aria-description", `${n} agent${n === 1 ? "" : "s"} working`);
  return c;
}

// --- Servers ------------------------------------------------------------------------------

/// Now's stub: today's Servers list and recent projects.
function renderServers() {
  const groups = groupsNow();
  if (!groups.length) return renderWelcome();
  ui.screen.append(...largeTitle("Now"));
  ui.screen.appendChild(section("Servers"));
  ui.screen.appendChild(list(...groups.map((g) => {
    const st = stateOf(g.conn);
    const n = g.projects.length;
    const sub = st?.tone === "ok" ? plural(n, "project") : `${(st?.label ?? "not connected").toLowerCase()} · ${plural(n, "project")}`;
    const c = cell({
      icon: "server", st: st?.tone ?? "idle", title: serverLabel(g.conn), sub,
      trail: agentPills(g.projects),
      run: () => setNav(push(nav, { view: "settingsServer", key: g.key })),
    });
    c.dataset.server = g.key;
    c.classList.add("m-srv");
    return c;
  })));
  // Recent projects skip the Projects step.
  const recent = anchorsSnapshot().anchors
    .filter((a) => a.connection && !a.parentId)
    .sort((x, y) => (y.lastUsed ?? 0) - (x.lastUsed ?? 0))
    .slice(0, 5);
  if (recent.length) {
    ui.screen.appendChild(section("Recent projects"));
    ui.screen.appendChild(list(...recent.map((a) => projectCell(a, { recent: true }))));
  }
}

/// Projects' stub: each server's Projects list, under its name and state.
function renderProjects() {
  const groups = groupsNow();
  if (!groups.length) return renderWelcome();
  ui.screen.append(...largeTitle("Projects"));
  for (const g of groups) {
    const st = stateOf(g.conn);
    const head = section(`${serverLabel(g.conn)} · ${(st?.label ?? "not connected").toLowerCase()}`);
    head.dataset.server = g.key;
    ui.screen.appendChild(head);
    ui.screen.appendChild(list(
      ...g.projects.map((a) => projectCell(a)),
      cell({ icon: "server", title: `${serverLabel(g.conn)} settings`, sub: "Connect, edit, install the key",
        run: () => setNav(push(nav, { view: "settingsServer", key: g.key })) }),
    ));
  }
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
    "Conch signs in to your servers with a key made on this device. " +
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
  if (g) setNav(push(popTo(nav, 0), { view: "settingsServer", key: g.key }));
}

/// The server's folder picker (serverPicker.js — discovered repositories,
/// typed paths with completion), then into the project it opened.
async function addProject(conn) {
  const before = activeAnchor()?.id ?? null;
  await openFolderOnServer(conn);
  const a = activeAnchor();
  if (a && a.id !== before && a.connection && connKey(a.connection) === connKey(conn)) openProject(a);
}

// --- one server: its Projects ----------------------------------------------------------

function renderServer(route) {
  const g = groupFor(route.key);
  if (!g) return;
  const conn = g.conn;
  const entry = remoteStatus.get(conn);
  const st = stateOf(conn);
  const connected = entry?.state === "connected";
  const busy = entry?.state === "connecting" || entry?.state === "reconnecting";

  const sub = div("m-lsub");
  const dot = el("i", "m-dot");
  dot.dataset.tone = st?.tone ?? "idle";
  sub.append(dot, el("span", null, (st?.label ?? "Not connected").toLowerCase()), el("span", null, "·"), el("span", "mono", serverAddress(conn)));
  ui.screen.append(...largeTitle(serverLabel(conn), sub));

  if (!connected) {
    const card = div("m-card m-conn");
    const top = div("m-conn-top");
    const tx = div("m-tx");
    tx.appendChild(el("span", "m-tx-title", busy ? "Connecting…" : "Not connected"));
    tx.appendChild(el("small", null, `Its projects open once ${serverLabel(conn)} is up`));
    top.appendChild(tx);
    const act = mkBtn(busy ? "Connecting…" : "Connect", "m-btn sm primary", () => connectServer(conn));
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
    ui.screen.appendChild(card);
  }

  ui.screen.appendChild(section("Projects"));
  ui.screen.appendChild(list(
    ...g.projects.map((a) => projectCell(a)),
    cell({ icon: "plus", title: "Add a project…", sub: "Pick a folder, or type its path", tone: "acc", cls: "acc", run: () => addProject(conn) }),
  ));

  ui.screen.appendChild(section("Server"));
  ui.screen.appendChild(list(
    connected ? cell({ icon: "server", title: "Reconnect", chev: false, run: () => reconnectServer(conn) }) : null,
    cell({ icon: "pencil", title: "Edit server", run: () => editServer(conn) }),
    cell({ icon: "key", title: `${cap(deviceName())}'s key`, sub: "Install it here with a password", run: () => installKeyOn(conn) }),
    cell({ icon: "trash", title: "Forget server", chev: false, cls: "danger", run: () => forgetServer(conn) }),
  ));
}

/// Connect: the drawer's probe loop over the saved server, which stays up
/// through the server connect.
function connectServer(conn) {
  return openServerSheet({ server: conn, check: true });
}

async function editServer(conn) {
  const next = await openServerSheet({ server: conn });
  if (!next) return;
  const g = groupsNow().find((x) => connKey(x.conn) === connKey(next));
  if (g) setNav(push(pop(nav), { view: "settingsServer", key: g.key }));
}

// --- Settings -------------------------------------------------------------------------------

/// The Settings circle's list: the device key lives here, then the key rows,
/// then everything else (the settings sheet).
function renderSettings() {
  ui.screen.append(...largeTitle("Settings"));
  ui.screen.appendChild(list(
    cell({ icon: "key", title: `${cap(deviceName())}'s key`, sub: "Copy it to a server, or install it with a password",
      run: () => setNav(push(nav, { view: "deviceKey" })) }),
    cell({ icon: "kbd", title: "Key rows", sub: "The keys above the keyboard, for terminals and files",
      run: () => openKeyEditor("terminal") }),
    cell({ icon: "gear", title: "All settings", sub: "Theme, terminal, editor", run: () => opts.openSettings() }),
  ));
  const groups = groupsNow();
  if (groups.length) {
    ui.screen.appendChild(section("Servers"));
    ui.screen.appendChild(list(...groups.map((g) => cell({
      icon: "server", title: serverLabel(g.conn), sub: serverAddress(g.conn), mono: true,
      run: () => setNav(push(nav, { view: "settingsServer", key: g.key })),
    }))));
  }
}

/// Settings' Appearance and Keyboard pages, until their slice: the way to
/// today's settings sheet and key row editor.
function renderSettingsPage(route) {
  const keyboard = route.view === "settingsKeyboard";
  ui.screen.append(...largeTitle(keyboard ? "Keyboard" : "Appearance"));
  ui.screen.appendChild(list(keyboard
    ? cell({ icon: "kbd", title: "Key rows", sub: "The keys above the keyboard, for terminals and files",
      run: () => openKeyEditor("terminal") })
    : cell({ icon: "gear", title: "All settings", sub: "Theme, terminal, editor", run: () => opts.openSettings() })));
}

/// Review's stub: nothing to show yet (today's review opens from a
/// project's ⋯).
function renderReview() {
  ui.screen.append(...largeTitle("Review"));
  ui.screen.appendChild(div("m-empty", "Review opens from a project's ⋯ menu for now"));
}

// --- the device key -----------------------------------------------------------------------------

let keyRead = null; // the read in flight, shared so two callers make one key

async function loadKey(create = true) {
  if (deviceKey) return deviceKey;
  keyRead ??= (async () => {
    const { pubkey } = await ensureDeviceKey(invoke, { create });
    deviceKey = { pubkey, fp: await fingerprint(pubkey) };
    return deviceKey;
  })().finally(() => (keyRead = null));
  return keyRead;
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
  ui.screen.append(...largeTitle(`${cap(deviceName())}'s key`));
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

/// One password field in a drawer; resolves the text or null. Never stored:
/// the field is emptied as it's read.
function passwordSheet(conn) {
  return new Promise((resolve) => {
    const overlay = div("m-scrim");
    const sheet = div("m-drawer short");
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-label", "Install key");
    overlay.appendChild(sheet);
    sheet.appendChild(div("m-grab"));
    const bar = div("m-shbar");
    const done = (v) => {
      overlay.remove();
      resolve(v);
    };
    const go = circle("check", "Install", () => {
      const v = input.value;
      input.value = "";
      if (v) done(v);
    }, "soft tint");
    bar.append(circle("x", "Cancel", () => done(null), "soft"), div("m-sht", "Install key"), go);
    sheet.appendChild(bar);
    const body = div("m-dbody");
    const f = div("m-fcell");
    f.appendChild(el("label", null, "Password"));
    const input = el("input", "m-inp");
    input.type = "password";
    input.autocomplete = "off";
    input.setAttribute("aria-label", `Password for ${serverAddress(conn)}`);
    input.placeholder = serverAddress(conn);
    input.addEventListener("keydown", (e) => e.key === "Enter" && go.click());
    f.appendChild(input);
    body.appendChild(list(f));
    body.appendChild(div("m-hint", "Used once to add this device's key to ~/.ssh/authorized_keys, then forgotten. Never saved."));
    sheet.appendChild(body);
    overlay.addEventListener("mousedown", (e) => e.target === overlay && done(null));
    document.body.appendChild(overlay);
    input.focus();
  });
}

// --- a project ----------------------------------------------------------------------------------

const panes = new Map(); // anchor id -> the pane its panel was last on

/// Open a project: it becomes the active anchor (its terminals, tree and
/// editor follow, main.js), and its screen is pushed — from Search onto
/// Projects with Back to Search; from a recent project on Now, onto
/// Projects over its root (goTo).
function openProject(a, { pane = null, jump = false } = {}) {
  const route = { view: "project", id: a.id, seg: "sessions", pane: pane ?? panes.get(a.id) ?? "terminal" };
  if (activeAnchor()?.id !== a.id) setActiveAnchor(a.id);
  if (nav.tab === "search") setNav(openFromSearch(nav, route));
  else if (jump) setNav(goTo(nav, route));
  else setNav(push(nav, route));
}

/// Open a session by its ref (mobileRouter.js sessionRef): pushed onto
/// Projects under its project — what the accessory and ctx.openSession do.
/// A pane on the server (`holder:<name>`) lands on its tab, attached first
/// if no tab here shows it; a paneless agent (`agent:<id>`) on a new shell
/// running `mobile.agentsCommand`. Either way the route ends on the tab.
function openSession(ref) {
  const s = sessionOf(ref);
  const a = s && anchorFor(s.project);
  const route = a && sessionRoute(ref);
  if (!route) return toast("That session is gone", "info");
  const target = tabTarget(s.tab);
  if (target?.kind === "holder") return openHolder(s, a, target.id);
  if (target?.kind === "agent") return openAgent(s, a);
  if (activeAnchor()?.id !== a.id) setActiveAnchor(a.id);
  if (nav.tab === "search") setNav(openFromSearch(nav, route));
  else setNav(goTo(nav, route, { view: "project", id: a.id, seg: "sessions" }));
}

/// The project's workspace up: its own tabs restored, and its host layout
/// read, which shows every device's panes in it (terminals.js linkedPane).
/// Bounded: a layout that never answers still leaves the rest to go on.
function workspaceUp(a, pane = null, install = null) {
  if (activeAnchor()?.id !== a.id) setActiveAnchor(a.id);
  const read = linkedPane({ pane, install }).catch(() => null);
  return Promise.race([read, new Promise((r) => setTimeout(() => r(null), 4000))]);
}

/// A pane on the server by its holder's name (agentSessions.js cardRef):
/// its tab if one shows it (this phone's, or the host layout's), else
/// attached the way terminals.js watchShell attaches another device's shell
/// — read-write, so a waiting agent is answered right there (no "Allow
/// typing" step on the phone; the desktop's watch stays read-only).
async function openHolder(s, a, name) {
  const h = parseHolder(name);
  if (!h) return toast("That session is gone", "info");
  await workspaceUp(a, h.key, h.install);
  const shown = strips.term.list.find((t) => t.key === h.key);
  let tid = shown && shown.watch !== "ro" ? shown.id : null;
  if (tid == null) {
    const tab = await watchShell({ pane: h.key, install: h.install, mode: "rw" });
    if (!tab) return toast("No room for another terminal — close one and open it again.", "err", 6000);
    tid = tab.tid;
  }
  openSession(sessionRef(s.conn, a.id, `term:${tid}`));
}

/// An agent no pane shows (a background Claude session, a `conch agent run`
/// agent): a new shell in its project on its server, running the agent
/// CLI's own agents view (`mobile.agentsCommand`; blank: just the shell).
async function openAgent(s, a) {
  await workspaceUp(a);
  const command = String(getSetting("mobile.agentsCommand") ?? "").trim();
  const ok = command ? await runInNewTab(command) : !!(await newTab());
  const tid = strips.term.active;
  if (!ok || tid == null) return;
  openSession(sessionRef(s.conn, a.id, `term:${tid}`));
}

/// Today's project panel, for a project's route or a session's (its tab
/// brought to the front).
function enterPanel(route) {
  const s = route.view === "session" ? sessionOf(route.ref) : null;
  const a = anchorFor(s ? s.project : route.id);
  if (!a) return;
  panelId = a.id;
  // The panel's own CSS (mobile.css) keys on the project view.
  document.body.dataset.mview = "project";
  if (activeAnchor()?.id !== a.id) setActiveAnchor(a.id);
  let pane = route.pane === "editor" ? "editor" : "terminal";
  document.body.dataset.mpane = pane;
  panes.set(a.id, pane);
  if (s && pane === "terminal") {
    const strip = strips.term;
    const real = strip.list.find((t) => `term:${t.id}` === s.tab)?.id;
    if (real != null && strip.active !== real) strip.strip?.onSelect?.(real);
  }
  opts.soloPanel(pane);
  if (pane === "terminal") requestAnimationFrame(() => {
    scheduleFit();
    claimFront();
  });
  paintTabs();
  typing?.refresh();
}

function showPane(pane) {
  if (!panelId) return;
  closeDrawer();
  if ((current(nav).pane ?? "terminal") === pane) return paintTabs();
  setNav(replaceTop(nav, { pane }));
}

// --- the tab strip ----------------------------------------------------------------------------

/// Paint the strip from the engines' lists: every tab of the project in the
/// user's order, the one in front lit, a dot for what each is up to.
function paintTabs() {
  if (!panelId) return;
  const route = current(nav);
  const shown = route.pane === "editor" ? "editor" : "term";
  tabs = mergeTabs({ term: strips.term, editor: strips.editor, order: orders.get(panelId) ?? [], names: tabNames(), look });
  orders.set(panelId, tabs.order);
  const was = front;
  front = frontRef(shown, { term: strips.term.active, editor: strips.editor.active });
  rememberSession();
  let grew = false;
  // Was the tab in front in view? If its neighbours grow (a title, a dot) it
  // is kept there.
  const seen = inView(front);
  const states = tabStates();
  const have = new Map([...ui.ptabs.querySelectorAll(".m-pt")].map((b) => [b.dataset.ref, b]));
  const want = [];
  for (const t of tabs.tabs) {
    let b = have.get(t.ref);
    if (!b) {
      b = mkBtn("", "m-pt", () => selectTab(b.dataset.ref));
      b.dataset.ref = t.ref;
      b.setAttribute("role", "tab");
      b.append(el("span", "m-pt-ic"), el("span", "m-pt-name"), el("i", "m-pt-dot"));
    }
    have.delete(t.ref);
    const ic = b.firstChild;
    if (ic.dataset.icon !== t.icon) {
      ic.dataset.icon = t.icon;
      ic.innerHTML = t.icon || (t.owner === "editor" ? ICONS.doc : ICONS.shell);
    }
    ic.classList.toggle("file", t.owner === "editor");
    // A shell wears the text color here, as in the mockup; an agent its own.
    ic.style.color = t.agent ? t.iconColor : "";
    if (b.children[1].textContent !== t.title) {
      b.children[1].textContent = t.title;
      if (t.ref === front) grew = true; // the tab in front changed width
    }
    const dot = tabDot(t, t.owner === "term" ? states.get(t.id) : null);
    if (b.dataset.dot !== dot) b.dataset.dot = dot;
    const on = t.ref === front;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
    b.title = t.path ?? t.title;
    b.setAttribute("aria-label", [t.title, dot === "wait" ? "waiting on you" : dot === "run" ? "working" : dot === "dirty" ? "unsaved" : ""].filter(Boolean).join(", "));
    want.push(b);
  }
  for (const b of have.values()) b.remove();
  want.forEach((b, i) => {
    if (ui.ptabs.children[i] !== b) ui.ptabs.insertBefore(b, ui.ptabs.children[i] ?? null);
  });
  // A new tab in front, or a tab come or gone: bring the front one into view.
  if (front !== was || grew || want.length !== stripCount || (seen && !inView(front))) requestAnimationFrame(() => revealTab(front));
  stripCount = want.length;
}

/// The terminal in front is the session the accessory offers to return to
/// (a file is not a session).
function rememberSession() {
  const a = anchorFor(panelId);
  if (!a?.connection || !front || ownerOf(front) !== "term") return;
  const ref = sessionRef(connKey(a.connection), a.id, front);
  if (nav.last?.ref === ref) return;
  nav = { ...nav, last: sessionRoute(ref) };
  storeNav(saveNav(nav));
}

/// Scroll the strip so the tab in front is in view.
function frontBtn(ref) {
  return ref ? ui.ptabs.querySelector(`.m-pt[data-ref="${CSS.escape(ref)}"]`) : null;
}

function inView(ref) {
  const b = frontBtn(ref);
  const s = ui.ptabs;
  return !!b && b.offsetLeft >= s.scrollLeft - 1 && b.offsetLeft + b.offsetWidth <= s.scrollLeft + s.clientWidth + 1;
}

function revealTab(ref) {
  const b = ref && ui.ptabs.querySelector(`.m-pt[data-ref="${CSS.escape(ref)}"]`);
  if (!b) return;
  ui.ptabs.scrollLeft = scrollToShow({
    left: b.offsetLeft, width: b.offsetWidth, scroll: ui.ptabs.scrollLeft, view: ui.ptabs.clientWidth,
  });
}

function selectTab(ref) {
  const owner = ownerOf(ref);
  const id = idOf(ref);
  const s = strips[owner];
  if (!s?.strip) return;
  const real = s.list.find((t) => String(t.id) === id)?.id ?? id;
  if (owner === "term") {
    showPane("terminal");
    s.strip.onSelect?.(real);
  } else {
    s.strip.onSelect?.(real);
    showPane("editor");
  }
  paintTabs();
}

/// Press and hold a tab: rename, reorder, close.
function tabMenu(ref, x, y) {
  const t = tabs.tabs.find((q) => q.ref === ref);
  if (!t) return;
  const i = tabs.order.indexOf(ref);
  const aid = panelId;
  const move = (dir) => {
    orders.set(aid, moveRef(tabs.order, ref, dir));
    paintTabs();
  };
  showMenu(x, Math.max(80, y - 220), [
    { label: "Rename…", run: () => renameTab(t) },
    { label: "Move left", disabled: i <= 0, run: () => move(-1) },
    { label: "Move right", disabled: i < 0 || i >= tabs.order.length - 1, run: () => move(1) },
    "-",
    { label: "Close tab", danger: true, run: () => closeTabRef(ref) },
  ]);
}

async function renameTab(t) {
  const name = await promptDialog({ title: "Rename tab", value: t.renamed ? t.title : t.title, confirmLabel: "Rename" });
  if (name === null || name === undefined) return;
  setTabName(t.key, String(name).trim());
  paintTabs();
}

function closeTabRef(ref) {
  const s = strips[ownerOf(ref)];
  const id = idOf(ref);
  const real = s?.list.find((t) => String(t.id) === id)?.id ?? id;
  s?.strip?.onClose?.(real);
}

/// + : a new terminal, a new Claude session, or a file.
function newTabMenu(btn) {
  menuAbove(btn, [
    { label: "New terminal", run: () => {
      showPane("terminal");
      newTab();
    } },
    { label: "New Claude session", run: () => {
      showPane("terminal");
      runInNewTab("claude");
    } },
    { label: "Open file…", run: () => opts.quickOpen() },
  ]);
}

/// A menu opened from a button at the bottom of the screen opens upward.
function menuAbove(btn, entries) {
  const r = btn.getBoundingClientRect();
  showMenu(r.left, r.top, entries);
  const m = [...document.querySelectorAll("body > .tree-menu")].at(-1);
  if (!m) return;
  const mr = m.getBoundingClientRect();
  m.style.top = `${Math.max(8, r.top - mr.height - 8)}px`;
  m.style.left = `${Math.max(8, Math.min(r.right - mr.width, window.innerWidth - mr.width - 8))}px`;
}

/// ⋯ (top right) follows the tab in front: a file's actions, or a
/// terminal's; then the project's.
function tabOptions(btn) {
  const route = current(nav);
  const a = anchorFor(panelId);
  if (!a) return;
  const r = btn.getBoundingClientRect();
  const file = (route.pane ?? "terminal") === "editor" && strips.editor.list.length;
  const tabActions = file ? fileActions() : terminalActions(a);
  showMenu(r.right - 240, r.bottom + 6, [
    ...tabActions,
    "-",
    { label: "Files and changes", run: () => openDrawer() },
    { label: "Review agent changes", run: () => import("./agentReviewUi.js").then((m) => m.toggleAgentReview()) },
    { label: `Server: ${serverLabel(a.connection)}`, run: () => setNav(goTo(nav, { view: "settingsServer", key: connKey(a.connection) })) },
    "-",
    { label: "Remove project…", danger: true, run: () => confirmRemoveAnchor(a.id) },
  ]);
}

function terminalActions(a) {
  return [
    { label: "Keyboard", run: () => {
      typing.wants();
      focusTerminal();
    } },
    { label: "Copy path", run: async () => {
      const cwd = activeOsc7()?.path ?? a.path;
      if (await copyText(cwd)) toast("Path copied", "ok");
    } },
    { label: "Clear", run: () => clearActiveTerm() },
    { label: "Reconnect", run: () => reconnectServer(a.connection) },
    { label: "Fit to this screen", run: () => {
      claimFront();
      scheduleFit();
    } },
    { label: "Close tab", run: () => front && closeTabRef(front) },
  ];
}

function fileActions() {
  const ed = () => import("./editor.js");
  const key = async (init) => {
    const v = (await ed()).activeEditorView();
    if (!v) return;
    const { runScopeHandlers } = await import("../vendor/codemirror/codemirror.js");
    runScopeHandlers(v, new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }), "editor");
  };
  return [
    { label: "Find", run: async () => {
      const v = (await ed()).activeEditorView();
      if (v) (await import("./editorFindUi.js")).openFindReplace(v);
    } },
    { label: "Go to line", run: async () => {
      const v = (await ed()).activeEditorView();
      if (v) (await import("../vendor/codemirror/codemirror.js")).gotoLine(v);
    } },
    { label: "Format", run: () => key({ key: "F", code: "KeyF", keyCode: 70, shiftKey: true, altKey: true }) },
    { label: "Save", run: async () => (await ed()).saveActiveFile() },
    { label: "Local history", run: async () => (await import("./localHistoryUi.js")).openFileHistory() },
    { label: "Reveal in Files", run: async () => {
      const path = tabs.tabs.find((t) => t.ref === front)?.path;
      openDrawer("files");
      if (path) (await import("./tree.js")).revealFile(path);
    } },
    { label: "Close tab", run: () => front && closeTabRef(front) },
  ];
}

// --- Files / Changes: the drawer ---------------------------------------------------------------

let drawerBuilt = false;

/// The desktop sidebar, made the phone's full-screen solid drawer: the name
/// and the branch capsule over the Files / Changes control, the tree or the
/// commit card and changes, Filter / New / ⋯ at the bottom. Swipe it down to
/// close.
function buildDrawer() {
  if (drawerBuilt) return;
  drawerBuilt = true;
  const sb = document.getElementById("sidebar");
  const head = div("m-dhead");
  head.appendChild(div("m-grab"));
  const bar = div("m-shbar");
  const x = circle("x", "Close", () => closeDrawer(), "soft");
  const title = div("m-sht l m-dtitle");
  const branch = document.getElementById("status-git");
  if (!branch.querySelector(".mi")) branch.insertAdjacentHTML("beforeend", ICONS.down);
  branch.removeAttribute("title");
  branch.setAttribute("aria-label", "Branches and worktrees");
  bar.append(x, title, branch);
  head.appendChild(bar);
  sb.prepend(head);
  // The phone's old one-row toolbar (index.html) moved these; the drawer
  // puts them back in the Mac's bar — which here runs along the bottom —
  // and stash beside push.
  const foot = document.getElementById("sb-foot");
  if (foot) sb.appendChild(foot);
  const filter = document.getElementById("tree-filter");
  if (foot && filter) foot.prepend(filter);
  const more = document.getElementById("tree-more-btn");
  if (foot && more) foot.appendChild(more);
  const row = document.getElementById("git-commit-row");
  const stash = document.getElementById("git-stash");
  if (row && stash) row.appendChild(stash);
  const push = document.getElementById("git-push-btn");
  if (push && !push.querySelector(".m-ahead")) {
    const n = el("span", "m-ahead");
    n.hidden = true;
    push.appendChild(n);
  }
  initDrawerSwipe(sb, head);
  initSwipeToStage(document.getElementById("git-root"));
}

function openDrawer(view = null) {
  if (!panelId) return;
  buildDrawer();
  const sb = document.getElementById("sidebar");
  const a = anchorFor(panelId);
  sb.querySelector(".m-dtitle").textContent = a ? baseName(a.path) : "";
  const isGit = sb.dataset.view === "git";
  if (view === "git" && !isGit) document.getElementById("git-toggle")?.click();
  if (view === "files" && isGit) document.getElementById("files-view")?.click();
  document.activeElement?.blur?.();
  document.body.dataset.mdrawer = "1";
  sb.setAttribute("role", "dialog");
  paintAhead(ahead);
}

function closeDrawer() {
  if (!document.body.dataset.mdrawer) return;
  delete document.body.dataset.mdrawer;
  const sb = document.getElementById("sidebar");
  sb.style.transform = "";
  for (const r of sb.querySelectorAll(".gitem.m-swiped")) resetSwipe(r);
}

function paintAhead(n) {
  const b = document.querySelector("#git-push-btn .m-ahead");
  if (!b || n === null) return;
  b.textContent = n ? String(n) : "";
  b.hidden = !n;
  b.parentElement.setAttribute("aria-label", n ? `Push ${plural(n, "commit")} to origin` : "Push to origin");
}

/// Pull the drawer down by its head to close it.
function initDrawerSwipe(sb, head) {
  let g = null;
  head.addEventListener("touchstart", (e) => {
    if (e.target.closest("button")) return;
    const t = e.touches[0];
    g = { y: t.clientY, t: e.timeStamp, dy: 0 };
    sb.classList.add("m-dragging");
  }, { passive: true });
  head.addEventListener("touchmove", (e) => {
    if (!g) return;
    g.dy = Math.max(0, e.touches[0].clientY - g.y);
    sb.style.transform = `translateY(${g.dy}px)`;
  }, { passive: true });
  const end = (e) => {
    if (!g) return;
    const { dy, t } = g;
    g = null;
    sb.classList.remove("m-dragging");
    sb.style.transform = "";
    if (dy > 120 || (dy > 40 && dy / Math.max(1, e.timeStamp - t) > 0.5)) closeDrawer();
  };
  head.addEventListener("touchend", end);
  head.addEventListener("touchcancel", end);
}

/// Changes: hover-to-stage becomes a swipe. Left reveals the row's own
/// Stage and Discard (or Unstage); a full swipe stages the file.
function initSwipeToStage(root) {
  if (!root) return;
  let g = null;
  const labels = (row) => {
    row.querySelectorAll(".git-act").forEach((b, i) => {
      b.dataset.label = b.title.replace(/ changes$/, "");
      b.classList.add(`m-act-${i + 1}`);
    });
  };
  root.addEventListener("touchstart", (e) => {
    const row = e.target.closest(".gitem");
    for (const r of root.querySelectorAll(".gitem.m-swiped")) if (r !== row) resetSwipe(r);
    if (!row || !row.querySelector(".git-act") || e.target.closest(".git-act")) return (g = null);
    const t = e.touches[0];
    g = { row, x: t.clientX, y: t.clientY, dx: 0, on: false, base: row.classList.contains("m-swiped") ? -170 : 0 };
  }, { passive: true });
  root.addEventListener("touchmove", (e) => {
    if (!g) return;
    const t = e.touches[0];
    const dx = t.clientX - g.x;
    const dy = t.clientY - g.y;
    if (!g.on) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) return (g = null);
      if (Math.abs(dx) < 10) return;
      g.on = true;
      labels(g.row);
      g.row.classList.add("m-swiping");
    }
    e.preventDefault();
    g.dx = Math.max(-280, Math.min(0, g.base + dx));
    g.row.style.transform = `translateX(${g.dx}px)`;
  }, { passive: false });
  const end = () => {
    if (!g?.on) return (g = null);
    const { row, dx } = g;
    g = null;
    row.classList.remove("m-swiping");
    if (dx < -250) {
      resetSwipe(row);
      // A full swipe: the row's first action — Stage (or Unstage).
      row.querySelector(".git-act:not(.danger)")?.click();
    } else if (dx < -60) {
      row.classList.add("m-swiped");
      row.style.transform = `translateX(-${row.querySelectorAll(".git-act").length > 1 ? 170 : 90}px)`;
    } else {
      resetSwipe(row);
    }
  };
  root.addEventListener("touchend", end);
  root.addEventListener("touchcancel", end);
  // A tap on a swiped row puts it back rather than opening its diff.
  root.addEventListener("click", (e) => {
    const row = e.target.closest(".gitem.m-swiped");
    if (!row || e.target.closest(".git-act")) return;
    e.stopPropagation();
    resetSwipe(row);
  }, true);
}

function resetSwipe(row) {
  row.classList.remove("m-swiped", "m-swiping");
  row.style.transform = "";
}

// --- Search ---------------------------------------------------------------------------------------

function renderSearch() {
  ui.screen.append(...largeTitle("Search"));
  const results = div("m-results");
  results.id = "m-results";
  ui.screen.appendChild(results);
  runSearch();
}

/// What a search can do besides open: a few of the phone's own commands.
function commands() {
  const a = activeAnchor();
  const inProject = (fn) => () => {
    if (!a) return toast("Open a project first", "info");
    openProject(a, { pane: "terminal", jump: true });
    fn();
  };
  return [
    { label: "New terminal", icon: "shell", run: inProject(() => newTab()) },
    { label: "New Claude session", icon: "claude", run: inProject(() => runInNewTab("claude")) },
    { label: "Key rows", icon: "kbd", run: () => openKeyEditor("terminal") },
    { label: "Add a server", icon: "plus", run: () => addServer() },
    { label: "Settings", icon: "gear", run: () => opts.openSettings() },
  ];
}

/// Projects across every server, then files in the current project
/// (fs_search), then commands.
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
  const cmds = q ? commands().filter((c) => c.label.toLowerCase().includes(ql)) : [];
  const frag = [];
  if (projects.length) {
    frag.push(section("Projects"));
    frag.push(list(...projects.map((a) => {
      const c = cell({
        icon: "folder", tone: a.id === active?.id ? "acc" : null, title: "",
        sub: `${serverLabel(a.connection)} · ${gitReadout(a.id)?.branch ?? shortPath(a.path)}`, mono: true,
        run: () => openProject(a),
      });
      c.querySelector(".m-tx-title").replaceChildren(highlight(baseName(a.path), q));
      c.dataset.project = a.id;
      return c;
    })));
  }
  const paintCommands = () => {
    if (!cmds.length) return;
    results.appendChild(section("Commands"));
    results.appendChild(list(...cmds.map((c) => {
      const row = cell({ icon: c.icon, title: "", chev: false, run: c.run, cls: "m-cmd" });
      row.querySelector(".m-tx-title").replaceChildren(highlight(c.label, q));
      return row;
    })));
  };
  results.replaceChildren(...frag);
  if (!active || !q) {
    paintCommands();
    if (!projects.length && !cmds.length) results.appendChild(div("m-empty", q ? "Nothing matches" : "No projects yet"));
    return;
  }
  let hits = [];
  try {
    hits = await invoke("fs_search", { root: active.path, query: q, conn: active.connection });
  } catch {
    hits = [];
  }
  if (gen !== searchSeq) return;
  if (Array.isArray(hits) && hits.length) {
    results.appendChild(section(`Files in ${baseName(active.path)}`));
    results.appendChild(list(...hits.slice(0, 30).map((rel) => {
      const cut = rel.lastIndexOf("/");
      const name = rel.slice(cut + 1);
      const c = cell({
        iconHtml: fileIcon(name) || ICONS.doc, title: "", sub: cut > 0 ? rel.slice(0, cut) : "", mono: true, chev: false,
        run: () => openFile(active, rel),
      });
      c.querySelector(".m-tx-title").replaceChildren(highlight(name, q));
      c.classList.add("file");
      return c;
    })));
  }
  paintCommands();
  if (!projects.length && !cmds.length && !(Array.isArray(hits) && hits.length)) results.appendChild(div("m-empty", "Nothing matches"));
}

/// Opening a file closes search and lands in the panel, with the file as a tab.
async function openFile(a, rel) {
  ui.searchIn.value = "";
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

/// A pass of the shared read (agentStore.js): the counts per project, and
/// a repaint where they show.
function agentsChanged(cards) {
  const next = projectCounts(cards, anchorsSnapshot().anchors, connKey);
  const same = next.size === counts.size &&
    [...next].every(([id, c]) => counts.get(id)?.waiting === c.waiting && counts.get(id)?.working === c.working);
  counts = next;
  if (!same) repaintLists();
}

function cap(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}
