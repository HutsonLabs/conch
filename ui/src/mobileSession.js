// The session screen (design/iphone/session.html A; design/plans/
// iphone-redesign.md §3 "Session", SES1): the terminal full bleed, and over
// it, as glass, just enough chrome — Back, the title capsule (the session ·
// its project, and its state as a shape and a word), ⋯ — and at the bottom
// the session bar: the project's sessions in order, the current one by name
// and the next peeking in, swiped sideways to move between them (Q9), read by
// VoiceOver as an adjustable (a slider with value text), with the keyboard
// button beside it.
//
// The terminal is main.js's own #terminal-pane, mounted by the legacy panel
// (mobileUi.js `ctx.legacy.panel`): it brings the route's tab to the front,
// fits it and claims the pty's size (terminals.js scheduleFit, claimFront).
// This module only draws over it; body[data-mview="session"] (session.css)
// lays the pane out full bleed and hides the old panel's chrome.
//
// Hooks for the slices that build on this screen:
//   collapseTop(reason, on)   the top folds into a 30pt capsule while any
//                             reason holds (SES3: typing; DP2: the pad on)
//   setSessionMenu(fn)        ⋯'s handler, fn(button, session) (SES2); until
//                             one is set, ⋯ opens ctx.menu once it's wired,
//                             else a stopgap menu
//   .m-ses-keys               the bar's group: DP4's D-pad switch goes first
//   attachSession(fn)         fn({ layer, route, session, ctx }) on every
//                             session screen drawn, may return a cleanup;
//                             `layer` is an overlay above the terminal and
//                             under the chrome (SES4's states, DP2's pad),
//                             `session()` the bar's model now
//
// Gestures, one owner each (§9 "Gestures colliding"): the left edge is Back's
// (mobileNav.js edgeStart; a touch that starts there is never the bar's), a
// drag on the terminal is the terminal's (termScroll.js), and a sideways
// swipe on the bar is the bar's (sessionBar.js swipe). The terminal never
// takes the focus by itself: the keyboard comes up on a tap in it, or on the
// keyboard button. Nothing here answers, stops or removes an agent.
import { el, mkBtn } from "./dom.js";
import { showMenu } from "./menu.js";
import { anchorsSnapshot, activeAnchor, gitReadout, connKey } from "./anchors.js";
import { remoteStatus, hostName } from "./remoteUi.js";
import { tabStates, scheduleFit, claimFront, newTab, runInNewTab, activeTermId, persistentPanes, tabsRestoring } from "./terminals.js";
import { toast } from "./toast.js";
import { showKeyboard, keepFocus } from "./mobileTyping.js";
import { watchStrips } from "./tabstrip.js";
import { tabLook } from "./panels.js";
import { mergeTabs, tabDot, refOf } from "./mobileTabs.js";
import { tabNames } from "./mobileStore.js";
import { replaceTop, stackOf, edgeStart } from "./mobileNav.js";
import { sessionOf, sessionRef, sessionRoute, tabTarget } from "./mobileRouter.js";
import { agentCards, onAgentCards } from "./agentStore.js";
import { ICONS, KIT_ICONS } from "./mobileIcons.js";
import { barModel, swipe, step, increment, decrement, valueText, stateLine, dots } from "./sessionBar.js";

// How often the state (a tab's dot, the server's link) is read again while
// the screen is up: an agent's title animates, a command starts and ends.
const PAINT_MS = 1_200;
// A session whose tab hasn't shown this long after the screen opened is
// gone: the screen follows the terminal in front.
const NEVER_MS = 4_000;
// How long a project may stand without a tab before its session screen goes back.
const EMPTY_MS = 1_000;

// The terminal's strip as last rendered (tabstrip.js watchStrips): heard
// from import, so the list is there when the screen first draws.
let term = { strip: null, list: [], active: null };
const stripSubs = new Set();
watchStrips((strip, list, active) => {
  if (strip.paneId !== "terminal-pane") return;
  term = { strip, list: list ?? [], active: active ?? null };
  for (const fn of stripSubs) fn();
});

// --- hooks ---------------------------------------------------------------------

const collapse = new Set();
/// Fold the top into the 30pt capsule while `reason` holds (typing, the
/// D-pad); it unfolds when no reason is left.
export function collapseTop(reason, on = true) {
  if (on) collapse.add(reason);
  else collapse.delete(reason);
  paintCollapse();
}
/// Whether the top is folded now.
export const topCollapsed = () => collapse.size > 0;
function paintCollapse() {
  if (typeof document === "undefined") return;
  document.body.toggleAttribute("data-mses-mini", collapse.size > 0);
}

let menuHandler = null;
/// ⋯'s handler: `fn(button, session)`, `session` the bar's current entry
/// with its `ref` (the full session ref) and `tab` ("term:<id>"). Null puts
/// the stopgap back.
export function setSessionMenu(fn) {
  menuHandler = typeof fn === "function" ? fn : null;
}

const attached = new Set();
/// Run `fn({ layer, route, session, ctx })` whenever a session screen is
/// drawn; what it returns, if a function, runs when the screen goes.
/// Returns the unsubscribe.
export function attachSession(fn) {
  attached.add(fn);
  return () => attached.delete(fn);
}

let shown = null; // the screen up now: { model, route, ref }
let drawn = 0; // how many times a session screen was drawn: the last one is live
let liveCleanup = null;
/// The session screen's bar model, or null when it isn't up.
export const currentSession = () => shown?.model ?? null;

// --- the model -----------------------------------------------------------------

const baseName = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || p;
/// A tab's look, as the phone's strip reads it (mobileUi.js `look`): a shell
/// titled by Claude Code is Claude Code.
const look = (owner, it) =>
  tabLook(owner, owner === "term" && !it.agent && /^claude( code)?\b/i.test(it.title ?? "") ? { ...it, agent: "claude" } : it);

/// An agent's tab goes by the agent's name ("claude"), as the mockups write
/// it, while its title is only the product's ("Claude Code"); a task title
/// or a rename stays.
const agentName = (title, agent) => (agent && /^claude( code)?$/i.test(String(title ?? "").trim()) ? agent : title);

/// The bar's model for the session at `ref` (mobileRouter.js sessionRef):
/// the project's terminal tabs in the strip's order.
function modelFor(ref) {
  const s = sessionOf(ref);
  const a = s && anchorsSnapshot().anchors.find((x) => x.id === s.project);
  if (!a) return null;
  const merged = mergeTabs({ term, order: [], names: tabNames(), look });
  const states = tabStates();
  const conn = a.connection ?? null;
  const serverState = conn ? remoteStatus.get(conn) ?? null : null;
  const branch = gitReadout(a.id)?.branch ?? "";
  const server = conn ? hostName(conn) : "";
  // The current one's agent card, when the shared read knows it: its state
  // ("Ended · 21:27"), how long it has been waiting, and the agent's name.
  const card = cardOf(s);
  const sessions = merged.tabs.map((t) => {
    const st = states.get(t.id) ?? null;
    const mine = card && term.active === t.id && t.ref === s.tab ? card : null;
    const agent = mine?.agent ?? t.agent ?? st?.agent ?? null;
    return {
      ref: t.ref,
      // A rename stays; else the card's agent ("claude", not the tab's
      // "Shared · Shell 2"), else the tab's own title.
      title: t.renamed ? t.title : mine?.agent || agentName(t.title, agent),
      agent,
      dot: tabDot(t, st),
      branch,
      server,
      serverState,
      card: mine,
    };
  });
  const model = barModel({ sessions, current: s.tab, project: baseName(a.path) });
  return { ...model, anchor: a, conn, full: (tab) => sessionRef(s.conn, a.id, tab) };
}

/// The agent card behind the session in front: the card whose tab is the
/// pane, or whose holder the pane shows (a card read before the tab opened
/// has no tab of its own yet), or the holder the route was opened by.
export function cardOf(s) {
  if (!s) return null;
  const pane = activeTermId();
  let held = null;
  if (pane != null) for (const [id, p] of persistentPanes()) if (p.termId === pane) held = id;
  const target = tabTarget(s.tab);
  return agentCards().find((c) => (pane != null && (c.tab?.termId === pane || (held != null && c.id === held)))
    || (target?.kind === "holder" && c.session === target.id && c.hostKey === s.conn)) ?? null;
}

// --- the view -------------------------------------------------------------------

/// Draw the session at `route` into `screen` (mobileRouter.js registerView).
export function renderSession(screen, route, ctx) {
  const me = ++drawn;
  ctx.legacy.panel(route);
  // Bringing the project forward can redraw the screen from inside this call
  // (a location change), and the router keeps only the cleanup this call
  // returns: that inner draw is the screen, and its cleanup is handed back.
  if (me !== drawn) return () => liveCleanup?.();
  document.body.dataset.mview = "session";
  paintCollapse();

  const root = el("div", "m-ses");
  const layer = el("div", "m-ses-layer");
  const edgeT = el("div", "m-ses-edge");
  const edgeB = el("div", "m-ses-edge bottom");

  // The top: Back, the title capsule, ⋯.
  const top = el("div", "m-ses-top");
  const back = glassBtn("chevron-left", "Back", () => ctx.pop());
  back.classList.add("m-ses-back");
  const title = el("div", "m-ses-title m-glass");
  title.setAttribute("role", "heading");
  title.setAttribute("aria-level", "1");
  const tName = el("b", "m-ses-name");
  const tState = el("span", "m-state m-ses-state");
  title.append(tName, tState);
  const more = glassBtn("ellipsis", "Session menu", () => openMenu(more));
  more.classList.add("m-ses-more");
  top.append(back, title, more);

  // Folded (typing, the D-pad): one small capsule under the island. A tap
  // on it (VoiceOver: a double-tap, its hint says so) brings the full top
  // back while you go on typing: it doesn't take the keyboard's focus.
  const mini = el("div", "m-ses-mini m-glass m-slop");
  mini.setAttribute("role", "button");
  mini.setAttribute("aria-description", "Double-tap for the toolbar");
  keepFocus(mini);
  mini.addEventListener("click", (e) => {
    e.stopPropagation();
    collapseTop("typing", false);
  });

  // The bar: the sessions, and the keyboard.
  const bar = el("div", "m-ses-bar");
  const pages = el("div", "m-ses-pages m-glass");
  pages.tabIndex = 0;
  pages.setAttribute("role", "slider");
  pages.setAttribute("aria-label", "Sessions");
  pages.setAttribute("aria-orientation", "horizontal");
  const dotsEl = el("span", "m-ses-dots");
  dotsEl.setAttribute("aria-hidden", "true");
  const now = el("span", "m-ses-now");
  now.setAttribute("aria-hidden", "true");
  const nowName = el("b");
  const nowSub = el("small");
  now.append(nowName, nowSub);
  const peek = el("span", "m-ses-peek");
  peek.setAttribute("aria-hidden", "true");
  const track = el("span", "m-ses-track");
  track.append(dotsEl, now, peek);
  pages.append(track);
  const kbd = glassBtn("keyboard", "Show keyboard", () => showKeyboard());
  kbd.classList.add("m-ses-kbd");
  // The two ways to send keys share one glass group (session L note 1):
  // the D-pad's switch (mobileDpad.js puts it first), then the keyboard.
  const keys = el("div", "m-ses-keys m-glass");
  keys.append(kbd);
  bar.append(pages, keys);

  root.append(edgeT, edgeB, layer, top, mini, bar);
  screen.append(root);

  let model = null;
  const paint = () => {
    if (me !== drawn) return;
    model = modelFor(route.ref);
    shown = { model, route, ref: route.ref };
    if (!model) return;
    const cur = model.current;
    const name = cur?.title ?? "Session";
    tName.replaceChildren(name, el("span", "lo", model.project ? ` · ${model.project}` : ""));
    const st = cur?.state ?? null;
    tState.className = `m-state m-ses-state ${st?.tone ?? ""}`;
    tState.replaceChildren(...(st ? [glyph(st), stateLine(cur)] : []));
    tState.hidden = !st;
    const label = [cur ? `${cur.title} in ${model.project}` : name, st?.label].filter(Boolean).join(", ");
    title.setAttribute("aria-label", label);
    mini.replaceChildren(...(st ? [glyph(st)] : []), cur?.title ?? "", el("span", "lo", model.project ? ` · ${model.project}` : ""));
    mini.setAttribute("aria-label", label);
    back.setAttribute("aria-label", `Back to ${backTitle(ctx)}`);

    dotsEl.replaceChildren(...dots(model).map((on) => el("i", on ? "on" : "")));
    nowName.textContent = cur?.title ?? "";
    nowSub.textContent = cur?.sub ?? "";
    if (model.peek) {
      peek.hidden = false;
      peek.dataset.dir = model.peek.dir;
      const chev = el("span", "m-ses-chev");
      chev.innerHTML = KIT_ICONS[model.peek.dir === "next" ? "chevron-right" : "chevron-left"];
      peek.replaceChildren(...(model.peek.dir === "next" ? [model.peek.title, chev] : [chev, model.peek.title]));
    } else {
      peek.hidden = true;
      peek.replaceChildren();
    }
    pages.setAttribute("aria-valuemin", "1");
    pages.setAttribute("aria-valuemax", String(Math.max(1, model.count)));
    pages.setAttribute("aria-valuenow", String(Math.max(1, model.index + 1)));
    pages.setAttribute("aria-valuetext", valueText(model));
    pages.toggleAttribute("aria-disabled", model.count < 2);
  };

  /// Move to the session `tab` ("term:<id>"): the same place in the stack,
  /// another session (the router redraws, the legacy panel brings its tab
  /// forward and claims its size).
  const go = (tab) => {
    if (!tab || !model || me !== drawn) return false;
    const r = sessionRoute(model.full(tab));
    if (!r) return false;
    ctx.setNav(replaceTop(ctx.nav, r));
    return true;
  };

  // Keep the route's tab in front. Follow the terminal instead when a tab
  // born after it comes to the front (⋯ New terminal), when the route's tab
  // closes, or when it never shows (a session gone while the app was away).
  // With no tab left to follow, go back to the project.
  const mounted = performance.now();
  let emptyAt = null; // since when the project has had no tab at all
  const born = new Map(term.list.map((t) => [refOf("term", t.id), 0]));
  const follow = () => {
    const s = sessionOf(route.ref);
    if (!s || me !== drawn) return;
    const refs = term.list.map((t) => refOf("term", t.id));
    for (const r of refs) if (!born.has(r)) born.set(r, performance.now());
    const active = term.active != null ? refOf("term", term.active) : null;
    const here = refs.includes(s.tab);
    const fresh = !!active && born.has(s.tab) && (born.get(active) ?? 0) > born.get(s.tab);
    const gone = born.has(s.tab) ? !here : performance.now() - mounted > NEVER_MS;
    if (active && active !== s.tab && refs.length && (fresh || gone)) {
      go(active);
      return;
    }
    if (refs.length || !gone || tabsRestoring() || activeAnchor()?.id !== s.project) emptyAt = null;
    else if (emptyAt == null) emptyAt = performance.now();
    else if (performance.now() - emptyAt > EMPTY_MS) {
      toast("That session is gone", "info");
      ctx.pop();
      return;
    }
    if (here && active !== s.tab) {
      const real = term.list.find((t) => refOf("term", t.id) === s.tab)?.id;
      if (real != null) {
        term.strip?.onSelect?.(real);
        requestAnimationFrame(() => {
          scheduleFit();
          claimFront();
        });
      }
    }
    paint();
  };
  stripSubs.add(follow);
  const offCards = onAgentCards(() => paint());
  const timer = setInterval(() => (term.list.some((t) => refOf("term", t.id) === sessionOf(route.ref)?.tab) ? paint() : follow()), PAINT_MS);

  // The swipe, on the bar only. A touch that starts on the left edge is
  // Back's (mobileNav.js edgeStart), never the bar's.
  let g = null;
  const onStart = (e) => {
    const t = e.touches[0];
    if (e.touches.length !== 1 || edgeStart(t.clientX)) {
      g = null;
      return;
    }
    g = { x: t.clientX, y: t.clientY, t: e.timeStamp, lx: t.clientX, lt: e.timeStamp, v: 0, dx: 0, dy: 0 };
  };
  const onMove = (e) => {
    if (!g) return;
    const t = e.touches[0];
    const dt = Math.max(1, e.timeStamp - g.lt);
    g.v = (t.clientX - g.lx) / dt;
    g.lx = t.clientX;
    g.lt = e.timeStamp;
    g.dx = t.clientX - g.x;
    g.dy = t.clientY - g.y;
    // The label follows the finger, a little, and only where there's
    // somewhere to go.
    const room = g.dx < 0 ? !!model?.next : !!model?.prev;
    track.style.transform = `translateX(${room ? g.dx * 0.5 : g.dx * 0.15}px)`;
  };
  const onEnd = () => {
    if (!g) return;
    const { dx, dy, v } = g;
    g = null;
    track.style.transform = "";
    const to = step(model, swipe(dx, v, { dy }));
    if (to) go(to);
  };
  pages.addEventListener("touchstart", onStart, { passive: true });
  pages.addEventListener("touchmove", onMove, { passive: true });
  pages.addEventListener("touchend", onEnd);
  pages.addEventListener("touchcancel", () => {
    g = null;
    track.style.transform = "";
  });
  // The adjustable: VoiceOver's swipe up / down (WebKit sends them to a
  // slider as arrow keys), and a hardware keyboard's arrows.
  pages.addEventListener("keydown", (e) => {
    const up = e.key === "ArrowUp" || e.key === "ArrowRight";
    const down = e.key === "ArrowDown" || e.key === "ArrowLeft";
    if (!up && !down) return;
    e.preventDefault();
    go(up ? increment(model) : decrement(model));
  });

  const openMenu = (btn) => {
    const cur = model?.current ? { ...model.current, tab: model.current.ref, ref: model.full(model.current.ref) } : null;
    if (menuHandler) return menuHandler(btn, cur);
    try {
      return ctx.menu(btn, stopgapEntries());
    } catch {
      const r = btn.getBoundingClientRect();
      showMenu(Math.max(8, r.right - 240), r.bottom + 6, stopgapEntries());
    }
  };

  paint();
  follow();

  const cleanups = [];
  for (const fn of attached) {
    try {
      const out = fn({ layer, route, session: currentSession, ctx });
      if (typeof out === "function") cleanups.push(out);
    } catch (e) {
      console.error(e);
    }
  }

  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    stripSubs.delete(follow);
    offCards?.();
    clearInterval(timer);
    if (me === drawn) shown = null;
    if (liveCleanup === cleanup) liveCleanup = null;
    for (const fn of cleanups) {
      try {
        fn();
      } catch (e) {
        console.error(e);
      }
    }
  };
  liveCleanup = cleanup;
  return cleanup;
}

/// ⋯ with no handler set (SES2's, mobileSessionMenu.js, registers at
/// import): the keyboard, and a new session. `onSelect` for F6's menu, `run`
/// for the old one.
function stopgapEntries() {
  const row = (label, fn) => ({ label, onSelect: fn, run: fn });
  return [
    row("Show keyboard", () => showKeyboard()),
    row("New terminal", () => newTab()),
    row("New Claude session", () => runInNewTab("claude")),
  ];
}

/// Where Back goes, by name: the project under the session, or the tab.
function backTitle(ctx) {
  const nav = ctx.nav;
  const stack = stackOf(nav);
  const top = stack.at(-1);
  if (top?.from && top.from !== nav.tab) return cap(top.from);
  const under = stack.length > 1 ? stack.at(-2) : { view: nav.tab };
  if (under.view === "project") {
    const a = anchorsSnapshot().anchors.find((x) => x.id === under.id);
    return a ? baseName(a.path) : "Project";
  }
  return cap(under.view);
}
const cap = (s) => String(s ?? "").charAt(0).toUpperCase() + String(s ?? "").slice(1);

function glyph(st) {
  return el("i", `m-glyph ${st.glyph}`);
}

function glassBtn(icon, label, run) {
  const b = mkBtn("", "m-gc m-glass", (e) => {
    e.stopPropagation(); // the menus they open close on a click at the window
    run(e);
  });
  b.innerHTML = KIT_ICONS[icon] ?? ICONS[icon] ?? "";
  b.setAttribute("aria-label", label);
  return b;
}

