// The notch's page (ui/notch.html, src-tauri/src/notch.rs). It draws what the
// main window pushes (`notch://state`, notchSync.js) and answers asks
// itself (`notch_decide`, routed to the asking host by its `conn`).
//
// Collapsed it is a black band the notch's height, a glyph left of the notch
// and a count right of it, up only while something is working, waiting,
// failed or just finished. It opens on a pointer over it or a click, and on
// its own when a permission prompt arrives; it closes when the pointer
// leaves, or a few seconds after the last touch (an inactive app's window
// may never hear the pointer leave), never while an ask is waiting that you
// haven't put away.
//
// Programs that report their status (OSC 7501, programStatus.js) are rows
// beside the agents', marked with the program's name; clicking one brings
// its shell forward. Nothing here answers them.
import { askVerb, askWhere, collapsedWidth, countOf, expandedWidth, glyphOf, programCards, rowParts, shouldShow } from "./notchModel.js";

const T = window.__TAURI__;
const invoke = (cmd, args) => T.core.invoke(cmd, args);

/// How long an opened notch stays open with nothing touching it.
const IDLE_CLOSE_MS = 6000;
/// How long after the pointer leaves it closes: a pass on the way to the
/// menu bar shouldn't flash it.
const LEAVE_CLOSE_MS = 350;

const root = document.getElementById("notch");
const bodyEl = document.getElementById("body");
const glyphEl = document.getElementById("glyph");
const countEl = document.getElementById("count");

let cards = [];
let asks = [];
let geometry = { hasNotch: false, notchWidth: 0, notchHeight: 24 };
let hovered = false;
let pinned = false; // opened by a click
let dismissed = new Set(); // asks put away with Later (still answerable in the terminal)
let answering = new Set();
let closeTimer = 0;
let lastFrame = "";

const openAsks = () => asks.filter((a) => !dismissed.has(a.key));
const expanded = () => hovered || pinned || openAsks().length > 0;

function touch() {
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => {
    hovered = false;
    pinned = false;
    paint();
  }, IDLE_CLOSE_MS);
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function askEl(a) {
  const box = el("div", "ask");
  const head = el("div", "ask-head");
  head.append(el("span", "tool", a.tool || "Claude"), el("span", null, askVerb(a.tool)), el("span", "where", askWhere(a, cards)));
  box.append(head);
  if (a.target) box.append(el("pre", "ask-target", a.target));
  if (a.description && a.description !== a.target) box.append(el("div", "ask-desc", a.description));
  const actions = el("div", "ask-actions");
  const later = el("button", "deny", "Later");
  later.title = "Put it away here; it stays up in the terminal";
  const deny = el("button", "deny", "Deny");
  const allow = el("button", "allow", "Allow");
  const busy = answering.has(a.key);
  for (const b of [deny, allow]) b.disabled = busy;
  later.addEventListener("click", (e) => {
    e.stopPropagation();
    dismissed.add(a.key);
    paint();
  });
  const answer = (ok) => async (e) => {
    e.stopPropagation();
    answering.add(a.key);
    paint();
    try {
      await invoke("notch_decide", a.conn ? { id: a.id, allow: ok, conn: a.conn } : { id: a.id, allow: ok });
    } catch {
      // Settled elsewhere or the host went: notch://gone or the next state
      // push takes it off.
    }
    answering.delete(a.key);
    asks = asks.filter((x) => x.key !== a.key);
    paint();
  };
  deny.addEventListener("click", answer(false));
  allow.addEventListener("click", answer(true));
  actions.append(later, deny, allow);
  box.append(actions);
  return box;
}

function rowEl(c) {
  const p = rowParts(c);
  const row = el("div", p.cls);
  row.append(el("span", p.glyph), el("span", "name", p.name));
  if (p.tag) row.append(el("span", "tag", p.tag));
  row.append(el("span", "host", p.host));
  row.append(el("span", "what", p.what));
  row.addEventListener("click", (e) => {
    e.stopPropagation();
    T.event.emitTo("main", "notch://open", c.program ? { term: c.termId } : { id: c.id });
    pinned = false;
    hovered = false;
    paint();
  });
  return row;
}

function paintBody() {
  bodyEl.textContent = "";
  for (const a of openAsks()) bodyEl.append(askEl(a));
  const live = cards.filter((c) => c.status !== "idle");
  if (!live.length && !openAsks().length) bodyEl.append(el("div", "empty", "Nothing is working."));
  for (const c of live) bodyEl.append(rowEl(c));
  const foot = el("div", "foot");
  const open = el("button", null, "Open term.hut");
  open.addEventListener("click", (e) => {
    e.stopPropagation();
    T.event.emitTo("main", "notch://open", { id: null });
  });
  const tucked = asks.length - openAsks().length;
  foot.append(el("span", null, tucked ? `${tucked} put away · answer in the terminal` : "term.hut"), open);
  bodyEl.append(foot);
}

function paint() {
  const open = expanded();
  root.classList.toggle("expanded", open);
  const glyph = glyphOf(cards, openAsks());
  glyphEl.className = `glyph ${glyph}`;
  const n = countOf(cards, asks);
  countEl.textContent = n ? String(n) : "";
  countEl.className = glyph === "waiting" ? "waiting" : "";
  if (open) paintBody();
  const width = open ? expandedWidth(geometry) : collapsedWidth(geometry);
  root.style.width = `${width}px`;
  const height = Math.ceil(root.getBoundingClientRect().height);
  frame(width, height, shouldShow(cards, asks, open));
}

/// Size the window to the panel and hang it from the notch; Rust answers
/// with where the notch is, which the next paint lays out around.
async function frame(width, height, visible) {
  const key = `${width}x${height}:${visible}`;
  if (key === lastFrame) return;
  lastFrame = key;
  try {
    const g = await invoke("notch_window_frame", { width, height, visible });
    if (g && (g.hasNotch !== geometry.hasNotch || g.notchWidth !== geometry.notchWidth || g.notchHeight !== geometry.notchHeight)) {
      geometry = g;
      document.documentElement.style.setProperty("--notch-w", `${g.hasNotch ? g.notchWidth : 0}px`);
      document.documentElement.style.setProperty("--notch-h", `${Math.max(g.notchHeight, 24)}px`);
      lastFrame = "";
      paint();
    }
  } catch {
    // The window is going (switched off).
  }
}

root.addEventListener("mouseenter", () => {
  hovered = true;
  touch();
  paint();
});
root.addEventListener("mousemove", touch);
root.addEventListener("mouseleave", () => {
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => {
    hovered = false;
    pinned = false;
    paint();
  }, LEAVE_CLOSE_MS);
});
document.getElementById("bar").addEventListener("click", () => {
  pinned = !expanded();
  if (!pinned) {
    hovered = false;
    for (const a of asks) dismissed.add(a.key);
  }
  touch();
  paint();
});

T.event.listen("notch://state", (e) => {
  const p = e.payload ?? {};
  cards = [...(p.cards ?? []), ...programCards(p.programs)];
  const before = new Set(asks.map((a) => a.key));
  asks = (p.asks ?? []).map((a) => ({ ...a, key: `${a.hostKey ?? ""}|${a.id}` }));
  const keys = new Set(asks.map((a) => a.key));
  dismissed = new Set([...dismissed].filter((k) => keys.has(k)));
  if (asks.some((a) => !before.has(a.key))) touch();
  paint();
});

// Re-place now and then: a display plugged in or out moves the notch.
setInterval(() => {
  lastFrame = "";
  paint();
}, 5000);

paint();
T.event.emitTo("main", "notch://ready", {});
