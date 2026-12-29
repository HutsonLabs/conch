// The Claude button and its card sidebar (design/claude-mods-chrome.html):
// Conch's Claude Code mods drawn in the app's own chrome instead of inside
// Claude Code's TUI. One button in the top bar (#tb-claude-cap), the Claude
// mark with status bridge's state as a dot, opens and closes a column of
// opaque cards right of the panels (#mods-sidebar, also ⌥⌘I): what needs you,
// the session (what it is doing, how full it is, Handoff and Detach), its
// subagents, Ship (kit's Merge, Push and Release), the running processes and
// the files it changed. Each is there only while it has something to act on.
// The button has no count: what waits on you is its card's amber ring.
//
// The cards follow the focused tab: the focused panel's front tab is a
// Claude tab while its pane's mods report (claudeModsModel.js followTab).
// A shell, a file or any other tab closes the sidebar, and the next Claude
// tab opens it again if it was open; meanwhile the button keeps the last
// session's dot, and a click on it (or ⌥⌘I) goes back to that tab.
//
// The person arranges the cards: a header (or its grip) drags, the others
// sliding out of its way; ↑/↓ on the grip or ⌥↑/⌥↓ in a card move it by
// keyboard; the ✕ hides that card (the mod keeps running, and Settings ›
// Claude mods brings it back). The order, the hidden cards and whether the
// first close's hint was shown are uistate's (CARD_KEYS, shared by every
// window). Needs you goes on top until it is placed by hand; while it holds an
// edit it can't be closed, and shows even if hidden.
//
// Nothing here exists unless the focused pane's mods have reported and its
// host has Claude Code (claudeModsModel.js modsView, which also holds the
// channel's notes). The design site's /app/ (design/app/demo.ts) reports
// from its scenes: `claude mods`, `claude mod <n>`, `claude mods live`.
// A tab that shows Claude's list of agents (`claude agents`) says to open one:
// each has cards of its own, which show while its tab has it open.
// Settings › Claude mods' switches take a mod's card away at once
// (settingsModal.js sends claude-mods-state).
//
// The mods draw nothing in the terminal: the cards are all there is of them.
// This page says which ones it draws for each pane (claudeModsSay.js), so
// Claude Code's own lines about them (the status line, the hints, the
// subagents) stay away only while the cards are open to say it instead, and an
// edit the collision guard holds is asked about on its card, shown whether the
// sidebar was open or not and unfolded, and by Claude Code's own dialog where
// no card shows.
//
// A card's button goes back to the mod as claude_mod_action.
import { invoke } from "./tauri.js";
import { el, div } from "./dom.js";
import { confirmDialog, notify, promptDialog, toast } from "./toast.js";
import { announce } from "./a11y.js";
import { getUiState, onSharedChange, saveUiState } from "./uistate.js";
import { placeLabel } from "./anchors.js";
import { remoteKey } from "./remoteStatus.js";
import { activeShellHost, focusShell } from "./terminals.js";
import { focusedKind, showKind } from "./panels.js";
import { forHost } from "./claudeMods.js";
import { keepSaying, sayShown } from "./claudeModsSay.js";
import { chatShown, initClaudeChat, syncChat } from "./claudeChat.js";
import { CHAT } from "./claudeChatModel.js";
import {
  CARD_KEYS, CARD_NAME, agentsView, capAction, capState, editWaits, followTab, modReportsOf, modsView, paneViewOf, placedNow, reorder, shownMods, switchesStale,
} from "./claudeModsModel.js";

const OPEN_KEY = "claudeModsSidebar";
const FOLD_KEY = "claudeModsFolded";

/// Claude's pixel mark, as supplied (fill #d97757).
export const CLAUDE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1.6em" height="1em" viewBox="0 0 256 161" aria-hidden="true">' +
  '<path fill="#d97757" d="M223.979 63.79H256v33.087h-32v32.299h-15.861v31.157H192v-31.157h-15.861v31.157H160v-31.157H96v31.157H79.872v-31.157H64v31.157H47.861v-31.157H32v-32.31H0V63.8h32V.333h191.979zM64 63.79h15.872V33.42H64zm112.107 0H192V33.42h-15.893z"/></svg>';

const sv = (body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICON = {
  chev: sv('<path d="M9 6l6 6l-6 6"/>'),
  file: sv('<path d="M14 3v5h5"/><path d="M6 3h8l5 5v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/>'),
  log: sv('<path d="M4 6h16M4 12h16M4 18h9"/>'),
  open: sv('<path d="M12 6H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/><path d="M11 13l9-9M15 4h5v5"/>'),
  say: sv('<path d="M4 5h16v11H9l-5 4z"/>'),
  review: sv('<path d="M9 11l3 3l8-8"/><path d="M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9"/>'),
  detach: sv('<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>'),
  end: sv('<path d="M14 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2v-2M9 12h11M17 9l3 3l-3 3"/>'),
  use: sv('<path d="M5 12h14M13 6l6 6l-6 6"/>'),
  restart: sv('<path d="M19.95 11a8 8 0 1 0-.5 4m.5 5v-5h-5"/>'),
  stop: sv('<path d="M6 7a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1z"/>'),
  play: sv('<path d="M7 4v16l13-8z"/>'),
  x: sv('<path d="M18 6L6 18M6 6l12 12"/>'),
  handoff: sv('<path d="M4 12h12M12 8l4 4l-4 4"/><path d="M20 5v14"/>'),
  merge: sv('<circle cx="7" cy="5" r="2"/><circle cx="7" cy="19" r="2"/><circle cx="17" cy="14" r="2"/><path d="M7 7v10M7 8a6 6 0 0 0 8 6"/>'),
  push: sv('<path d="M12 19V7M7 12l5-5l5 5M5 4h14"/>'),
  release: sv('<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5l8-4.5M12 12v9"/>'),
  settings: sv('<path d="M4 6h8M16 6h4M4 12h2M10 12h10M4 18h11M19 18h1"/><circle cx="14" cy="6" r="2"/><circle cx="8" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>'),
};

/// Each host's claude_mods_list answer, by host key ("local" or remoteKey):
/// `{ state, at, loading }`.
const hosts = new Map();
const hostKey = (conn) => (conn ? remoteKey(conn) : "local");

let open = true;
let folded = new Set();
// What is opened inside the cards (claudeModsModel.js `lines`), and when
// Release was pressed once (a second press sends it): neither is kept.
const lines = new Set();
let releaseAsked = 0;
const RELEASE_ASK_MS = 6000;
let order = [];
let hidden = new Set();
// The risen cards placed by hand since they rose (not kept).
let placed = new Set();
let pressing = false;
let tick = null;
let staleAt = 0;
let current = null;
// Which session the button follows (claudeModsModel.js followTab).
let follow = { session: null, onClaude: false, last: null };
// What the focus was on at the last draw, so a focus move redraws only
// when it lands on another tab.
let focusSig = "";
// A card being dragged: `{ card, list, id, pid, y0, y, s0, top0, started, settling }`.
let drag = null;
let eatClick = false;

const reduced = () => !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

function loadPrefs() {
  const ui = getUiState();
  order = Array.isArray(ui[CARD_KEYS.order]) ? ui[CARD_KEYS.order] : [];
  hidden = new Set(Array.isArray(ui[CARD_KEYS.hidden]) ? ui[CARD_KEYS.hidden] : []);
}

const $ = (id) => document.getElementById(id);

function loadHost(conn, force = false) {
  const key = hostKey(conn);
  const h = hosts.get(key);
  if (h?.loading || (h && !force)) return;
  hosts.set(key, { state: h?.state ?? null, at: Date.now(), loading: true });
  (conn ? invoke("claude_mods_list", forHost({}, conn)) : invoke("claude_mods_list"))
    .then((state) => hosts.set(key, { state, at: Date.now(), loading: false }))
    .catch(() => hosts.set(key, { state: { claude: { installed: false }, mods: [] }, at: Date.now(), loading: false }))
    .finally(() => {
      render();
      sayShown(shownOf);
    });
}

// Whether the cards are on screen as the person left them: the sidebar, or the
// phone's sheet.
let isOpen = () => open;
// What to do before something else opens in front of the cards (the phone's
// sheet goes).
let leave = async () => {};
let said = () => null;
/// Tell the mods anew which cards are on screen, where that changed.
const sayAgain = () => sayShown(said);

/// The mods whose cards this page draws for a pane, or null while its host's
/// switches aren't known (asked for here: a tab behind another counts too).
function shownOf(termId) {
  const r = modReportsOf(termId);
  if (!r?.mods?.length) return null;
  const h = hosts.get(hostKey(r.conn));
  if (!h) loadHost(r.conn);
  const mods = shownMods(h?.state ?? null, r, { open: isOpen(), hidden, folded });
  // conch-chat has no card: it is shown while its chat is.
  return mods && chatShown(termId) ? [...mods, CHAT] : mods;
}

/// The focused panel's front tab's shell, or null when it shows a file.
function focusNow() {
  if (focusedKind() === "editor") return null;
  return activeShellHost();
}

/// Whether a pane is a Claude session: its mods report, or it shows Claude's
/// agents or one of them, and its host isn't known to lack Claude Code.
function isClaude(termId) {
  const r = modReportsOf(termId) ?? paneViewOf(termId);
  if (!r || (r.mods && !r.mods.length)) return false;
  return hosts.get(hostKey(r.conn))?.state?.claude?.installed !== false;
}

/// A session's view, or null; asks its host about Claude Code the first
/// time that pane has something to show.
function viewOf(at) {
  const reports = at ? modReportsOf(at.termId) : null;
  const pane = at ? paneViewOf(at.termId) : null;
  if (!reports?.mods?.length && !pane) return null;
  const key = hostKey(at.conn);
  const h = hosts.get(key);
  if (!h) {
    loadHost(at.conn);
    return null;
  }
  if (!reports?.mods?.length) {
    const view = agentsView({ state: h.state, view: pane, host: placeLabel(at.conn) });
    return view && { ...view, termId: at.termId, conn: at.conn, state: h.state };
  }
  if (h.state && switchesStale(h.state, reports) && Date.now() - staleAt > 2000) {
    staleAt = Date.now();
    loadHost(at.conn, true);
  }
  const view = modsView({
    state: h.state, reports, now: Date.now() + (reports.skew ?? 0),
    host: placeLabel(at.conn), ui: { folded, lines, order, hidden, placed },
  });
  if (view) placed = placedNow(placed, view.risenIds);
  return view && { ...view, termId: at.termId, conn: at.conn, state: h.state };
}

/* ---- drawing ---- */

const mark = () => {
  const m = el("span", "claude-mark");
  m.innerHTML = CLAUDE_SVG;
  return m;
};
const icon = (name) => {
  const s = el("span", "mods-ic");
  s.innerHTML = ICON[name];
  return s;
};
function btn(label, act, extra = {}, iconName = null) {
  const b = el("button", `mods-btn${extra.primary ? " primary" : ""}`);
  if (iconName) b.appendChild(icon(iconName));
  b.appendChild(document.createTextNode(label));
  b.dataset.act = act;
  for (const [k, v] of Object.entries(extra)) if (k !== "primary" && v != null) b.dataset[k] = v;
  return b;
}
const dot = (state) => el("span", `mods-dot ${state}`);
const empty = (text) => div("mods-empty", text);
function kv(rows) {
  const dl = el("dl", "mods-kv");
  for (const [k, v, mono] of rows) {
    if (v == null || v === "") continue;
    dl.append(el("dt", null, k), el("dd", mono ? "mono" : null, String(v)));
  }
  return dl;
}
/// A box that scrolls by itself; `key` is what keeps its place over a redraw
/// ([keepScroll]). `end`: it starts at, and stays with, its last line.
function scrollBox(tag, cls, key, end = false) {
  const box = el(tag, cls);
  box.dataset.scroll = key;
  if (end) box.dataset.end = "";
  // For the keyboard to scroll it; on the phone it is no button.
  if (draw === renderBar) box.tabIndex = 0;
  return box;
}
/// The places of the scroll boxes under `root`, before a redraw; the function it
/// answers puts them back in what took their place.
function keepScroll(root) {
  const at = new Map([...root.querySelectorAll("[data-scroll]")]
    .map((b) => [b.dataset.scroll, { top: b.scrollTop, atEnd: b.scrollHeight - b.scrollTop - b.clientHeight < 4 }]));
  return () => {
    for (const b of root.querySelectorAll("[data-scroll]")) {
      const was = at.get(b.dataset.scroll);
      if ("end" in b.dataset && (!was || was.atEnd)) b.scrollTop = b.scrollHeight;
      else if (was) b.scrollTop = was.top;
    }
  };
}
/// A line of a card that opens to more of it.
function lineEl(id, label, text, open, tone = null) {
  const b = el("button", "mods-line");
  b.dataset.act = "line";
  b.dataset.target = id;
  b.setAttribute("aria-expanded", String(open));
  const chev = icon("chev");
  chev.classList.add("chev");
  b.append(chev, el("b", null, label), el("span", `v${tone ? ` ${tone}` : ""}`, text));
  return b;
}
const acts = (...buttons) => {
  const box = div("mods-acts");
  box.append(...buttons.filter(Boolean));
  return box;
};
// Session's meters (claudeModsModel.js usageOf): each is role="meter" with
// its values, the text inside it aria-hidden so it's read once.
function ariaMeter(e, label, now, max, text) {
  e.setAttribute("role", "meter");
  e.setAttribute("aria-label", label);
  e.setAttribute("aria-valuemin", "0");
  e.setAttribute("aria-valuemax", String(max));
  e.setAttribute("aria-valuenow", String(now));
  e.setAttribute("aria-valuetext", text);
  return e;
}
const RING_LABEL = { cache: "Prompt cache", ctx: "Context", h5: "5-hour limit", wk: "Weekly limit" };
/// A thin ring: the arc is a dash on a circle of pathLength 100.
function ring(r) {
  const m = ariaMeter(div("mods-ring"), RING_LABEL[r.m] ?? r.cap, r.now, r.max, r.text);
  m.dataset.m = r.m;
  const dial = div("dial");
  const p = Math.max(0, Math.min(100, r.pct));
  dial.innerHTML = `<svg viewBox="0 0 48 48" aria-hidden="true"><circle class="trk" cx="24" cy="24" r="20"/><circle class="arc" cx="24" cy="24" r="20" pathLength="100" stroke-dasharray="${p} 100"/></svg>`;
  const val = el("span", "val", r.val);
  val.setAttribute("aria-hidden", "true");
  dial.appendChild(val);
  const cap = div("cap", r.cap), sub = div("sub", r.sub || "\u00a0");
  cap.setAttribute("aria-hidden", "true");
  sub.setAttribute("aria-hidden", "true");
  if (r.sub) sub.title = r.sub;
  m.append(dial, cap, sub);
  return m;
}
/// A limit window as a bar: its %, and the reset spelled out when known.
function limitBar(l) {
  const m = div("mods-meter");
  m.dataset.m = l.m;
  const row = div("mods-meter-row");
  row.append(el("b", null, l.label), el("span", "v", `${l.pct}%`));
  const bar = ariaMeter(div("mods-bar"), `${l.label} limit`, l.pct, 100, l.text);
  const fill = el("i");
  fill.style.width = `${Math.max(0, Math.min(100, l.pct))}%`;
  bar.appendChild(fill);
  m.append(row, bar);
  if (l.resets || l.in) {
    const note = div("mods-note");
    if (l.resets) note.append("resets ", el("b", null, l.resets), l.in ? ` · in ${l.in}` : "");
    else note.append(`resets in ${l.in}`);
    m.appendChild(note);
  }
  return m;
}

const ACTION_TITLE = {
  now: "Carry this conversation on in a fresh chat, with a handoff Claude writes",
  merge: "Ask Claude to land this session's work in main (kit merge)",
  push: "Push main to origin (kit push)",
  release: "Cut a release (kit release); asks you once more first",
};

/// Session's handoff: whether it runs by itself, the fill against its range, and
/// the steps while one is made.
function handoffEl(h) {
  const box = div("mods-handoff");
  const row = div("mods-meter-row");
  row.append(el("b", null, h.busy ? h.head : `Auto handoff ${h.phase === "off" ? "off" : h.phase === "blocked" ? "unavailable" : "on"}`), el("span", "v", h.used));
  if (h.auto) row.appendChild(btn(h.auto === "on" ? "Turn on" : "Turn off", "act", { mod: "conch-handoff", op: h.auto }));
  box.appendChild(row);
  if (h.used && h.phase !== "off") {
    const range = ariaMeter(div("mods-range"), "Context against the handoff range", h.pct, 100, h.used);
    if (h.band) {
      const band = el("span", "band");
      band.style.left = `${h.band.left}%`;
      band.style.width = `${h.band.width}%`;
      range.appendChild(band);
    }
    const fill = el("i");
    fill.style.width = `${h.pct}%`;
    range.appendChild(fill);
    box.appendChild(range);
  }
  if (h.line) box.appendChild(div("mods-note", h.line));
  if (h.held) box.appendChild(div("mods-note", h.held));
  if (h.steps.length) {
    const ul = el("ul", "mods-tl mods-steps");
    for (const s of h.steps) {
      const li = el("li", s.state);
      li.append(el("span", "d"), el("span", "arg", s.label), el("span", "dur", s.state === "working" ? "now" : ""));
      ul.appendChild(li);
    }
    box.appendChild(ul);
  }
  return box;
}

/// One thing that waits on the person, with its answers (claudeModsModel.js
/// needsCard).
const NEED = {
  edit({ mod, edit: p }) {
    const g = div("mods-guard");
    const gh = div("gh");
    gh.append(el("span", null, `${p.tool ?? "Edit"} waits on you`), el("span", "who", p.stat ?? ""));
    const text = el("p");
    text.append(document.createTextNode(`'${p.by}' changed `), el("code", null, p.path),
      document.createTextNode(` ${p.mins}m ago. This session wants to edit it too.`));
    g.append(gh, text);
    if (Array.isArray(p.diff) && p.diff.length) {
      const pre = scrollBox("pre", "mods-diff", "diff");
      pre.setAttribute("aria-label", "Their change");
      for (const line of p.diff) {
        pre.appendChild(el("span", String(line).startsWith("+") ? "add" : String(line).startsWith("-") ? "del" : null, `${line}\n`));
      }
      g.appendChild(pre);
    }
    g.appendChild(p.inTerminal
      ? empty("Claude Code asks about it in the terminal: answer it there.")
      : acts(btn("Allow", "act", { mod, op: "allow", primary: true }), btn("Deny", "act", { mod, op: "deny" })));
    return g;
  },
  job(i) {
    const g = noteBox("deny", i);
    g.appendChild(acts(btn("Fix with Claude", "act", { mod: i.mod, op: "fix", target: i.id, primary: true }, "use"),
      btn("Dismiss", "act", { mod: i.mod, op: "drop", target: i.id })));
    return g;
  },
  proc(i) {
    const g = noteBox("deny", i);
    g.appendChild(acts(btn("Fix with Claude", "act", { mod: i.mod, op: "fix", target: i.id, primary: true }, "use"),
      btn("Restart", "act", { mod: i.mod, op: "restart", target: i.id }, "restart"),
      btn("Dismiss", "act", { mod: i.mod, op: "forget", target: i.id })));
    return g;
  },
  pin(i) {
    const g = noteBox("", i);
    g.appendChild(acts(btn("Work on this", "act", { mod: i.mod, op: "work", target: i.id, primary: true }, "use"),
      btn("Dismiss", "act", { mod: i.mod, op: "dismiss", target: i.id })));
    return g;
  },
};
function noteBox(tone, i) {
  const g = div(`mods-guard${tone ? ` ${tone}` : ""}`);
  const gh = div("gh");
  gh.append(el("span", null, i.name ? `${i.title} · ${i.name}` : i.title), el("span", "who", i.ago));
  g.appendChild(gh);
  if (i.text) g.appendChild(el("p", null, i.text));
  return g;
}

/// A subagent's row, and what it opens to: its task, its steps, its files,
/// and the buttons that act on it.
function agentEl(a, mod) {
  const box = div("mods-agent");
  box.style.setProperty("--depth", String(a.depth));
  box.dataset.agent = a.id;
  const head = el("button", "mods-agent-h");
  head.dataset.act = "line";
  head.dataset.target = `agent:${a.id}`;
  head.setAttribute("aria-expanded", String(a.open));
  const chev = icon("chev");
  chev.classList.add("chev");
  const name = el("span", "nm", a.name);
  name.title = [a.name, a.type, a.model].filter(Boolean).join(" · ");
  head.append(chev, dot(a.state), name, el("span", "ty", a.type), el("span", "tk", a.took));
  head.setAttribute("aria-label", `${a.name}, ${a.word}, ${a.took}`);
  box.appendChild(head);
  const line = div(`ln${a.live ? "" : " res"}`, a.line);
  line.title = a.line;
  if (a.line && !(a.open && !a.live)) box.appendChild(line);
  for (const f of a.flags) box.appendChild(div(`fl ${f.tone}`, f.text));
  if (!a.open) return box;
  const more = div("more");
  more.appendChild(div("mods-note", `${a.word} · ${a.meta}`));
  if (a.task) more.append(div("lb", "Task"), scrollText(a.task, `task:${a.id}`));
  if (a.answer) more.append(div("lb", a.live ? "Last said" : "Result"), scrollText(a.answer, `answer:${a.id}`));
  if (a.live && a.steps.length) {
    more.appendChild(div("lb", "Latest steps"));
    const ul = el("ul", "mods-tl");
    a.steps.forEach((s, i) => {
      const li = el("li", i === a.steps.length - 1 ? "working" : "done");
      const t = el("span", "arg", s.label);
      t.title = s.label;
      li.append(el("span", "d"), t, el("span", "dur", s.ago));
      ul.appendChild(li);
    });
    more.appendChild(ul);
  }
  if (a.files.length) more.append(div("lb", "Files changed"), scrollText(a.files.join("\n"), `files:${a.id}`));
  more.appendChild(acts(
    btn("Message", "say", { mod, target: a.id }, "say"),
    a.live ? btn("Stop", "stop", { mod, target: a.id }, "stop") : null,
    btn(a.transcript ? "Hide transcript" : "Transcript", "act", { mod, op: "transcript", target: a.id }, "log"),
    a.files.length ? btn("Review", "review", { target: a.id }, "review") : null,
  ));
  if (a.transcript) {
    const log = scrollBox("div", "mods-transcript", `transcript:${a.id}`, true);
    log.setAttribute("aria-label", `Transcript of ${a.name}`);
    log.setAttribute("role", "group");
    for (const r of a.transcript) {
      const row = div(`row ${r.who === "you" ? "you" : "agent"}`);
      if (r.text) row.appendChild(el("p", null, r.text));
      for (const t of Array.isArray(r.tools) ? r.tools : []) row.appendChild(div("tool", t));
      log.appendChild(row);
    }
    if (!a.transcript.length) log.appendChild(empty("Nothing said yet."));
    more.appendChild(log);
  }
  box.appendChild(more);
  return box;
}
const scrollText = (text, key) => {
  const t = scrollBox("div", "mods-text", key);
  t.textContent = text;
  return t;
};

const BODY = {
  needs(c) {
    const box = document.createDocumentFragment();
    for (const i of c.data.items) box.appendChild(NEED[i.kind](i));
    if (c.data.more) box.appendChild(div("mods-note", `${c.data.more} more.`));
    return box;
  },
  claude(c, v) {
    const d = c.data;
    const box = document.createDocumentFragment();
    if (v.allOff) {
      box.append(empty("Every mod is off on this host. Settings › Claude mods turns them on."), acts(btn("Mods…", "settings", {}, "settings")));
      return box;
    }
    if (d.bridge) {
      const pill = div(`mods-pill ${d.state}`);
      pill.append(dot(d.state), el("span", null, d.line));
      box.appendChild(pill);
    }
    const rows = kv([
      ["Prompt", d.title],
      ["Step", d.step, true],
      ["Detail", d.detail],
      d.statusLine ? ["Status", d.statusLine] : ["Model", d.model],
    ]);
    if (rows.childElementCount) box.appendChild(rows);
    if (d.usage) {
      const rings = div("mods-rings");
      for (const r of d.usage.rings) rings.appendChild(ring(r));
      box.appendChild(rings);
      for (const l of d.usage.bars) box.appendChild(limitBar(l));
    }
    if (d.pane) box.appendChild(div("mods-warn", `@pane not attached: ${d.pane}`));
    if (d.shield) {
      box.appendChild(lineEl("shield", "Secrets", d.shield.text, d.shield.open));
      if (d.shield.open) {
        const more = div("mods-line-b");
        for (const e of d.shield.events) {
          const ev = div(`mods-ev${e.kind === "blocked" ? " blk" : ""}`, e.text);
          ev.appendChild(div("meta", e.meta));
          more.appendChild(ev);
        }
        box.appendChild(more);
      }
    }
    const { handoff: h, detach: t } = d;
    const agent = t?.agent;
    const quick = [];
    if (h) {
      const b = btn("Handoff", "act", { mod: "conch-handoff", op: "now", primary: h.due && !agent }, "handoff");
      b.disabled = !h.canStart;
      b.title = ACTION_TITLE.now;
      quick.push(b);
    }
    if (t && !agent) {
      const b = btn(t.isStarting ? "Detaching…" : "Detach", "act", { mod: "conch-detach", op: "detach" }, "detach");
      b.disabled = t.isStarting;
      b.title = "Hand this conversation to a Conch agent that keeps working after you quit";
      quick.push(b);
    }
    if (quick.length) {
      const row = div("mods-quick");
      row.append(...quick);
      box.appendChild(row);
    }
    if (t?.problem) box.appendChild(div("mods-warn", t.problem));
    if (agent) {
      const g = div("mods-guard done allow");
      const gh = div("gh");
      gh.append(el("span", null, `Detached to ${agent.id}`), el("span", "who", agent.status));
      g.append(gh, el("p", null, agent.last || agent.label || ""),
        acts(btn("End this session", "act", { mod: "conch-detach", op: "end", primary: true }, "end"), btn("Open in Sessions", "sessions")));
      g.querySelector('[data-op="end"]').title = "The agent has the work: end it here, so the two don't both do it";
      box.appendChild(g);
    }
    if (h) box.appendChild(handoffEl(h));
    return box;
  },
  agents(c) {
    const d = c.data;
    const box = document.createDocumentFragment();
    if (d.problem) box.appendChild(div("mods-warn", d.problem));
    for (const a of d.rows) box.appendChild(agentEl(a, c.mods[0]));
    if (d.ended) box.appendChild(acts(btn("Clear finished", "act", { mod: c.mods[0], op: "clear" })));
    return box;
  },
  ship(c) {
    const d = c.data;
    const mod = c.mods[0];
    const box = document.createDocumentFragment();
    if (d.todo) box.appendChild(div("mods-note", d.todo));
    if (d.problem) box.appendChild(div("mods-warn", d.problem));
    const quick = div("mods-quick");
    if (d.canReview) quick.appendChild(btn("Review", "review", {}, "review"));
    const asking = Date.now() - releaseAsked < RELEASE_ASK_MS;
    for (const a of d.acts) {
      const ask = a.op === "release" && asking;
      const b = btn(ask ? "Confirm" : a.label, "act", { mod, op: a.op, primary: ask }, a.op);
      b.title = ACTION_TITLE[a.op];
      if (ask) b.setAttribute("aria-label", "Confirm the release");
      quick.appendChild(b);
    }
    if (quick.childElementCount) box.appendChild(quick);
    if (d.jobs.length) {
      const ul = el("ul", "mods-tl");
      for (const j of d.jobs) {
        const li = el("li", j.state);
        const t = el("span", "arg", j.note ? `${j.label} · ${j.note}` : j.label);
        t.title = t.textContent;
        li.append(el("span", "d"), t, el("span", "dur", j.took));
        ul.appendChild(li);
      }
      box.appendChild(ul);
    }
    return box;
  },
  running(c) {
    const mod = c.mods[0];
    const box = document.createDocumentFragment();
    for (const p of c.data.procs) {
      const row = div("mods-proc");
      row.dataset.st = p.status;
      const meta = div("meta");
      meta.append(el("span", "st", `● ${p.word}`));
      for (const t of [p.port, p.status === "ready" && p.pid ? `pid ${p.pid}` : "", p.up]) if (t) meta.appendChild(el("span", null, t));
      const cmd = div("cmd", p.cmd);
      cmd.title = p.cmd;
      const on = (label, op, iconName, primary = false) => btn(label, "act", { mod, op, target: p.id, primary }, iconName);
      const restart = p.live ? on("Restart", "restart", "restart") : null;
      if (restart) restart.disabled = p.status === "starting";
      row.append(cmd, meta, acts(
        p.url ? btn("Open", "url", { target: p.url }, "open") : null,
        p.canFix ? on("Fix with Claude", "fix", "use", true) : null,
        restart, p.live ? on("Stop", "stop", "stop") : on("Start", "start", "play"),
        on(p.log ? "Hide log" : "Log", "log", "log"),
        p.live ? null : on("Dismiss", "forget", null),
      ));
      if (p.log) {
        const log = scrollBox("pre", "mods-diff", `log:${p.id}`, true);
        log.setAttribute("aria-label", `Log of ${p.id}`);
        log.textContent = p.log.length ? p.log.join("\n") : "No output yet.";
        row.appendChild(log);
      }
      box.appendChild(row);
    }
    return box;
  },
  changes(c) {
    const d = c.data;
    const box = document.createDocumentFragment();
    for (const f of d.files) {
      const row = div("mods-touch");
      const open = el("button", "p");
      open.dataset.act = "diff";
      open.dataset.target = f.path ?? "";
      open.dataset.kind = f.kind;
      open.disabled = !f.path;
      const shownAs = `${f.dir}${f.file}`;
      open.title = f.note ? `${shownAs} · ${f.note}` : shownAs;
      open.setAttribute("aria-label", `Show what changed in ${shownAs}`);
      const bdi = el("bdi");
      bdi.append(document.createTextNode(f.dir), el("b", null, f.file));
      open.appendChild(bdi);
      const file = el("button", "mods-x");
      file.appendChild(icon("file"));
      file.dataset.act = "file";
      file.dataset.target = f.path ?? "";
      file.disabled = !f.path;
      file.title = "Open the file";
      file.setAttribute("aria-label", `Open ${shownAs}`);
      const rec = el("span", `rec ${f.kind}`, f.kind);
      rec.title = f.kind === "C" ? "Created" : "Edited";
      row.append(rec, open, el("span", "ago", f.ago), file);
      box.appendChild(row);
    }
    const more = btn(d.all ? "Show fewer" : `Show ${d.more} more`, "line", { target: "changes" });
    box.appendChild(acts(btn("Review all", "review", {}, "review"), d.more || d.all ? more : null));
    return box;
  },
};

function cardEl(c, v) {
  const s = el("section", `mods-card${c.folded ? " folded" : ""}${c.urgent ? " urgent" : ""}`);
  s.dataset.card = c.id;
  s.dataset.mod = c.mods.join(" ");
  s.setAttribute("aria-label", c.name);
  const h = div("mods-card-h");
  const grip = el("button", "mods-grip");
  grip.dataset.act = "grip";
  grip.title = "Drag to move · ↑/↓ or ⌥↑/⌥↓";
  grip.setAttribute("aria-label", `Move ${c.name} (up and down arrows)`);
  grip.innerHTML = GRIP;
  h.appendChild(grip);
  const fold = el("button", "mods-fold");
  fold.dataset.act = "fold";
  fold.dataset.card = c.id;
  fold.setAttribute("aria-expanded", String(!c.folded));
  const chev = icon("chev");
  chev.classList.add("chev");
  fold.appendChild(chev);
  if (c.id === "claude") fold.appendChild(mark());
  fold.appendChild(el("span", "ttl", c.title));
  if (c.count) fold.appendChild(el("span", `mods-count${c.count.tone ? ` ${c.count.tone}` : ""}`, String(c.count.n)));
  fold.appendChild(el("span", "sum", c.sum));
  h.appendChild(fold);
  const x = el("button", "mods-x");
  x.appendChild(icon("x"));
  if (c.closable) {
    x.dataset.act = "close";
    x.title = "Hide this card (the mod keeps running; Settings › Claude mods brings it back)";
    x.setAttribute("aria-label", `Hide ${c.name}`);
  } else {
    x.disabled = true;
    x.title = `${c.name} waits on you: answer it first`;
    x.setAttribute("aria-label", `Hide ${c.name} (waits on you)`);
  }
  h.appendChild(x);
  s.appendChild(h);
  if (!c.folded) {
    const b = div("mods-card-b");
    b.appendChild(BODY[c.id](c, v));
    s.appendChild(b);
  }
  return s;
}

// Six dots, the grip's.
const GRIP = '<svg viewBox="0 0 6 12" fill="currentColor" aria-hidden="true"><circle cx="1.2" cy="1.5" r="1.2"/><circle cx="4.8" cy="1.5" r="1.2"/><circle cx="1.2" cy="6" r="1.2"/><circle cx="4.8" cy="6" r="1.2"/><circle cx="1.2" cy="10.5" r="1.2"/><circle cx="4.8" cy="10.5" r="1.2"/></svg>';

function noneEl() {
  const box = div("mods-none");
  box.append(el("b", null, "Every card is hidden."), document.createElement("br"),
    document.createTextNode("The mods keep running; Settings › Claude mods brings their cards back."));
  const acts = div("mods-acts");
  acts.appendChild(btn("Settings", "settings", {}, "settings"));
  box.appendChild(acts);
  return box;
}

/// In place of the cards: what the tab shows instead (agentsView's note).
function noteEl(note) {
  const box = div("mods-none");
  box.append(el("b", null, note.title), document.createElement("br"), document.createTextNode(note.text));
  return box;
}

function footEl(v) {
  const f = div("mods-foot");
  const by = v.conn ? `conch-server on ${placeLabel(v.conn)}` : "the app";
  const ver = v.state?.claude?.version ? `Claude Code ${v.state.claude.version}` : "Claude Code";
  f.append(el("span", `sync-dot${v.state?.reload ? " stale" : ""}`));
  f.appendChild(el("span", null, v.state?.reload
    ? `${ver} · a switch changed: /reload-plugins to load it`
    : `${ver} · mods kept current by ${by}`));
  return f;
}

// Who draws: the top bar and the sidebar, or the phone's button and sheet
// (mobileMods.js, through initModCards).
let draw = renderBar;
const render = () => draw();

function renderBar() {
  const cap = $("tb-claude-cap");
  const aside = $("mods-sidebar");
  if (!cap || !aside) return;
  const focus = focusNow();
  focusSig = focus ? focus.termId : "";
  syncChat(focus);
  follow = followTab({ focus, isClaude, last: follow.last });
  const v = follow.session ? viewOf(follow.session) : null;
  current = v;
  if (!v) {
    cap.hidden = true;
    aside.hidden = true;
    aside.replaceChildren();
    delete document.body.dataset.mods;
    stopTick();
    return;
  }
  cap.hidden = false;
  const b = $("claude-btn");
  const waits = editWaits(modReportsOf(v.termId));
  const shown = capState(follow, open, waits).on;
  b.dataset.tone = v.tone;
  b.setAttribute("aria-pressed", String(shown));
  cap.dataset.on = String(shown);
  b.title = follow.onClaude
    ? `${v.label}\n${open ? "Hide" : "Show"} Claude's cards (⌥⌘I)`
    : `${v.label}\nBack to that Claude tab (⌥⌘I)`;
  document.body.dataset.mods = shown ? "open" : "closed";
  aside.hidden = !shown;
  if (!shown) {
    aside.replaceChildren();
    // The button's dot still follows the last session.
    if (follow.session) startTick();
    else stopTick();
    return;
  }
  if (pressing || drag) return;
  // Keep the keyboard where it was across a redraw.
  const had = aside.contains(document.activeElement) ? focusKey(document.activeElement) : null;
  const scroll = aside.querySelector(".mods-scroll")?.scrollTop ?? 0;
  const back = keepScroll(aside);
  const list = cardList(v);
  aside.replaceChildren(list, footEl(v));
  list.scrollTop = scroll;
  back();
  if (had) aside.querySelector(had)?.focus();
  startTick();
}

function cardList(v) {
  const list = div("mods-scroll");
  for (const c of v.cards) list.appendChild(cardEl(c, v));
  if (!v.cards.length) list.appendChild(v.note ? noteEl(v.note) : noneEl());
  return list;
}

const focusKey = (e) => {
  const card = e.closest("[data-card]")?.dataset.card;
  const act = e.dataset.act;
  if (!card || !act) return null;
  const extra = ["op", "target", "f"].map((k) => (e.dataset[k] ? `[data-${k}="${CSS.escape(e.dataset[k])}"]` : "")).join("");
  return `[data-card="${card}"] [data-act="${act}"]${extra}`;
};

function startTick() {
  tick ??= setInterval(render, 1000);
}
function stopTick() {
  clearInterval(tick);
  tick = null;
}

/* ---- behaviour ---- */

function setOpen(next) {
  open = next;
  saveUiState({ [OPEN_KEY]: open });
  render();
  sayAgain();
}

/// The button and ⌥⌘I: open or close the cards on a Claude tab, go back to
/// the last Claude tab (cards open) from any other.
function capClick() {
  const a = capAction(follow);
  if (a === "toggle") return setOpen(!open);
  if (a !== "return" || !focusShell(follow.session.termId)) return;
  // A file in front of it in its panel steps aside too.
  showKind("terminal");
  setOpen(true);
}

/* ---- arranging the cards ---- */

const cardsEl = () => [...($("mods-sidebar")?.querySelectorAll(".mods-scroll > .mods-card") ?? [])];
const shownNow = () => cardsEl().map((c) => c.dataset.card);

// FLIP: from where it was to where it is now (instant under reduced motion).
function play(e, dy) {
  if (!dy) return;
  e.style.transition = "none";
  e.style.transform = `translateY(${dy}px)`;
  void e.offsetHeight;
  if (reduced()) {
    e.style.transform = "";
    e.style.transition = "";
    return;
  }
  e.style.transition = "transform 0.22s var(--sb-ease)";
  e.style.transform = "";
  e.addEventListener("transitionend", () => (e.style.transition = ""), { once: true });
}
function flipRender() {
  const before = new Map(cardsEl().map((c) => [c.dataset.card, c.getBoundingClientRect().top]));
  render();
  for (const c of cardsEl()) if (before.has(c.dataset.card)) play(c, before.get(c.dataset.card) - c.getBoundingClientRect().top);
}

/// The cards on screen are now `ids`: keep that as the order, and the
/// waiting ones stay where they were put.
function keepOrder(ids) {
  order = reorder(order, ids);
  placed = placedNow(placed, current?.risenIds ?? [], current?.risenIds ?? []);
  saveUiState({ [CARD_KEYS.order]: order });
}

function moveCard(id, dir) {
  const ids = shownNow();
  const i = ids.indexOf(id);
  const j = i + dir;
  if (i < 0) return;
  if (j < 0 || j >= ids.length) return announce(`${CARD_NAME[id]} is already ${dir < 0 ? "first" : "last"}`);
  [ids[i], ids[j]] = [ids[j], ids[i]];
  keepOrder(ids);
  flipRender();
  $("mods-sidebar")?.querySelector(`[data-card="${id}"] .mods-grip`)?.focus();
  announce(`${CARD_NAME[id]} moved to ${j + 1} of ${ids.length}`);
}

function hideCard(id) {
  const ids = shownNow();
  const next = ids[ids.indexOf(id) + 1] ?? ids[ids.indexOf(id) - 1];
  hidden.add(id);
  saveUiState({ [CARD_KEYS.hidden]: [...hidden] });
  flipRender();
  sayAgain();
  const aside = $("mods-sidebar");
  (aside?.querySelector(`[data-card="${next}"] .mods-grip`) ?? aside?.querySelector('[data-act="settings"]'))?.focus();
  announce(`${CARD_NAME[id]} card hidden`);
  // The first close ever says where the card went; never again.
  if (getUiState()[CARD_KEYS.hint]) return;
  saveUiState({ [CARD_KEYS.hint]: true });
  notify({
    key: "claude-mods-hidden", kind: "info", ms: 8000,
    // One line on screen: the card's name is in the announcement.
    text: "Card hidden · Settings › Claude mods brings it back",
    action: { label: "Settings", run: () => import("./settingsModal.js").then((m) => m.openSettings("claudeMods")) },
  });
}

// Dragging: press on a card's header and move; past 4px the card lifts and
// follows the pointer, whole and solid, the list scrolling at its edges and
// the others sliding out of its way; on release it settles into its slot.
function dragStart(e) {
  if (e.button !== 0 || drag) return;
  const h = e.target.closest(".mods-card-h");
  if (!h || e.target.closest(".mods-x")) return;
  const card = h.parentElement;
  const list = card.parentElement;
  drag = { card, list, id: card.dataset.card, pid: e.pointerId, y0: e.clientY, y: e.clientY, s0: list.scrollTop, top0: card.offsetTop, started: false };
}
function dragPlace() {
  const { card, list } = drag;
  const lr = list.getBoundingClientRect();
  if (drag.y < lr.top + 28) list.scrollTop -= 8;
  else if (drag.y > lr.bottom - 28) list.scrollTop += 8;
  const h = card.offsetHeight;
  const gap = parseFloat(getComputedStyle(list).rowGap) || 8;
  const want = Math.max(0, Math.min(list.scrollHeight - h, drag.top0 + (drag.y - drag.y0) + (list.scrollTop - drag.s0)));
  // Where it would go among the others, laid out as if it weren't there.
  const others = [...list.querySelectorAll(":scope > .mods-card")].filter((c) => c !== card);
  let cur = others.findIndex((c) => card.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING);
  if (cur < 0) cur = others.length;
  const step = h + gap;
  const mid = want + h / 2;
  let idx = 0;
  others.forEach((c, k) => {
    const top = k >= cur ? c.offsetTop - step : c.offsetTop;
    if (top + c.offsetHeight / 2 < mid) idx = k + 1;
  });
  if (idx !== cur) {
    const tops = others.map((c) => c.getBoundingClientRect().top);
    list.insertBefore(card, others[idx] ?? null);
    others.forEach((c, k) => play(c, tops[k] - c.getBoundingClientRect().top));
  }
  card.style.transform = `translateY(${want - card.offsetTop}px)`;
}
let dragRaf = 0;
const dragLoop = () => {
  if (!drag?.started) return;
  dragPlace();
  dragRaf = requestAnimationFrame(dragLoop);
};
function dragMove(e) {
  if (!drag || e.pointerId !== drag.pid || drag.settling) return;
  drag.y = e.clientY;
  if (!drag.started) {
    if (Math.abs(drag.y - drag.y0) < 4) return;
    drag.started = true;
    drag.card.classList.add("dragging");
    drag.card.style.transition = "none";
    document.body.classList.add("mods-card-dragging");
    announce(`Moving ${CARD_NAME[drag.id]}`);
    dragRaf = requestAnimationFrame(dragLoop);
  }
  e.preventDefault();
}
function dragEnd(e) {
  if (!drag || e.pointerId !== drag.pid || drag.settling) return;
  cancelAnimationFrame(dragRaf);
  if (!drag.started) {
    drag = null;
    return;
  }
  const d = drag;
  d.settling = true;
  // The release isn't a click on the fold.
  eatClick = true;
  setTimeout(() => (eatClick = false), 0);
  document.body.classList.remove("mods-card-dragging");
  const { card } = d;
  card.classList.remove("dragging");
  card.classList.add("settling");
  const ids = shownNow();
  keepOrder(ids);
  announce(`${CARD_NAME[d.id]} dropped at ${ids.indexOf(d.id) + 1} of ${ids.length}`);
  const done = () => {
    if (drag !== d) return;
    drag = null;
    card.classList.remove("settling");
    card.style.transition = "";
    card.style.transform = "";
    render();
  };
  if (reduced()) return done();
  card.style.transition = "transform 0.24s var(--sb-ease), box-shadow 0.24s, scale 0.24s";
  card.style.transform = "";
  card.addEventListener("transitionend", (ev) => ev.propertyName === "transform" && done());
  setTimeout(done, 320);
}

async function act(b) {
  const v = current;
  if (!v) return;
  const a = b.dataset.act;
  if (a === "grip") return;
  if (a === "close") return hideCard(b.closest("[data-card]").dataset.card);
  if (a === "fold") {
    const id = b.dataset.card;
    folded.has(id) ? folded.delete(id) : folded.add(id);
    saveUiState({ [FOLD_KEY]: [...folded] });
    sayAgain();
    return render();
  }
  const target = b.dataset.target ?? null;
  if (a === "line") {
    lines.has(target) ? lines.delete(target) : lines.add(target);
    return render();
  }
  if (a === "url") return void import("./portsUi.js").then((m) => m.openTermLink(target, v.conn)).catch((e) => toast(`${e}`, "err"));
  if (a === "review") {
    await leave();
    return void import("./agentReviewUi.js").then((m) => m.toggleAgentReview()).catch((e) => toast(`${e}`, "err"));
  }
  if (a === "file" || a === "diff") {
    await leave();
    return void openChange(target, { diff: a === "diff", created: b.dataset.kind === "C", conn: v.conn }).catch((e) => toast(`${e}`, "err"));
  }
  if (a === "settings") return void import("./settingsModal.js").then((m) => m.openSettings("claudeMods"));
  if (a === "sessions") {
    if (document.body.dataset.files !== "on") $("files-toggle")?.click();
    return void $("sessions-view")?.click();
  }
  const mod = b.dataset.mod;
  if (a === "say") return void sayTo(v, mod, target);
  if (a === "stop") return void stopAgent(v, mod, target);
  const op = b.dataset.op;
  // A release goes out to everyone: the first press only asks.
  if (a === "act" && op === "release") {
    if (Date.now() - releaseAsked >= RELEASE_ASK_MS) {
      releaseAsked = Date.now();
      announce("Press again to confirm the release");
      return render();
    }
    releaseAsked = 0;
    render();
  }
  if (!(await tell(v, mod, op, target))) return;
  if (DONE[op]) toast(DONE[op], "ok");
}
/// What a press did, where the card itself doesn't show it at once.
const DONE = {
  merge: "Asked Claude to run kit merge", push: "Running kit push", release: "Running kit release",
  fix: "Asked Claude to fix it", work: "In Claude's prompt: read it and send it",
};

/// A button's word to its mod; whether it got there.
async function tell(v, mod, action, target = null) {
  try {
    await invoke("claude_mod_action", { termId: v.termId, mod, action, target });
    return true;
  } catch (e) {
    toast(`${mod}: ${e}`, "err");
    return false;
  }
}

// An action's target is one line of this many characters at most (hut_proto
// mods.rs), the agent's id among them.
const MAX_TARGET = 200;
const agentName = (id) => current?.cards.find((c) => c.id === "agents")?.data.rows.find((a) => a.id === id);

async function sayTo(v, mod, id) {
  const a = agentName(id);
  if (!a) return;
  const room = MAX_TARGET - id.length - 1;
  const text = await promptDialog({
    title: `Message ${a.name}`,
    body: a.live ? "It reads this at its next step." : "It has finished: a message starts it again where it left off.",
    placeholder: "What should it know or do?", confirmLabel: "Send",
    validate: (s) => (!s.trim() ? "Write something first" : [...s.trim()].length > room ? `At most ${room} characters` : null),
  });
  if (text === null) return;
  if (await tell(v, mod, "say", `${id} ${text.trim().replace(/\s+/g, " ")}`)) toast(`Sent to ${a.name}`, "ok");
}

async function stopAgent(v, mod, id) {
  const a = agentName(id);
  if (!a) return;
  const yes = await confirmDialog({
    title: `Stop ${a.name}?`, body: "It ends where it is. What it changed so far stays.", confirmLabel: "Stop", danger: true,
  });
  if (yes) await tell(v, mod, "stop", id);
}

/// A file the session changed: its diff (this Mac's and the iPad's), or the
/// file where there is none to show, or on the phone.
async function openChange(path, { diff, created, conn }) {
  const cut = path.lastIndexOf("/");
  const [dir, name] = [path.slice(0, cut) || "/", path.slice(cut + 1)];
  const { openDiffInEditor, openInEditor } = await import("./editor.js");
  if (diff && draw === renderBar) {
    const text = await invoke("git_file_diff", { path: dir, file: name, staged: false, conn: conn ?? null }).catch(() => "");
    // A file git has nothing to say of comes back whole, as if it were new.
    if (text.trim() && (created || !text.includes("--- /dev/null"))) {
      await openDiffInEditor(`${name} — changes`, text);
      window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
      return;
    }
    toast(`${name} has no uncommitted changes`, "info");
  }
  await openInEditor(path);
}

/// What every layout hears: the reports, the tab in front, the switches and
/// the card prefs other windows share. `shows(termId)` is what it draws there.
function follows(shows) {
  said = shows;
  const ui = getUiState();
  folded = new Set(Array.isArray(ui[FOLD_KEY]) ? ui[FOLD_KEY] : []);
  loadPrefs();
  window.addEventListener("claude-mod-reports", render);
  window.addEventListener("active-terminal-changed", render);
  // A switch in Settings › Claude mods.
  window.addEventListener("claude-mods-state", (e) => {
    const { conn, state } = e.detail ?? {};
    if (state) hosts.set(hostKey(conn ?? null), { state, at: Date.now(), loading: false });
    render();
    sayShown(shows);
  });
  onSharedChange((keys) => {
    if (keys.some((k) => Object.values(CARD_KEYS).includes(k))) {
      loadPrefs();
      render();
      sayAgain();
    }
  });
}
const hostState = (conn) => hosts.get(hostKey(conn))?.state ?? null;

/// The phone's cards (mobileMods.js), which draws them itself: `draw()` on
/// every change, `front()` the pane its session screen has in front, or null,
/// `sheetOpen()` whether its sheet of cards is up and `leave()` what puts it
/// away before something opens behind it.
/// Only that pane's cards count as shown (claudeModsSay.js), and only while it is.
/// Returns what it draws with: `view(at)` that pane's cards, every one of them
/// (nothing here hides one, and its Settings has no Show), `list(v)` them as
/// elements, `act(button)` a press on one, `focusKey(el)` what finds a control
/// again after a redraw, and `say()` to tell the mods anew.
export function initModCards({ draw: fn, front, sheetOpen, leave: away }) {
  draw = fn;
  isOpen = sheetOpen;
  leave = away;
  const shows = (termId) => (front() === termId ? shownOf(termId) : null);
  follows(shows);
  hidden = new Set();
  initClaudeChat({ hostState, caret: false });
  keepSaying(shows);
  return {
    view(at) {
      hidden = new Set();
      return (current = at ? viewOf(at) : null);
    },
    list: cardList, act, focusKey, keepScroll,
    say: () => sayShown(shows),
  };
}

/// Wire the button, the sidebar, ⌥⌘I and the events that change them.
/// The Mac's layout only, the iPad's too (main.js).
export function initClaudeModsBar() {
  // An iPad starts with the cards closed: they take a third of its width.
  open = getUiState()[OPEN_KEY] ?? !document.documentElement.classList.contains("ipad");
  follows(shownOf);
  $("claude-btn")?.addEventListener("click", capClick);
  const aside = $("mods-sidebar");
  aside?.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (b && !b.disabled) act(b);
  });
  // A redraw between press and release would swallow the click.
  aside?.addEventListener("pointerdown", (e) => {
    pressing = true;
    dragStart(e);
  });
  window.addEventListener("pointermove", dragMove);
  window.addEventListener("pointerup", dragEnd);
  window.addEventListener("pointercancel", dragEnd);
  document.addEventListener("click", (e) => {
    if (!eatClick) return;
    eatClick = false;
    e.stopPropagation();
    e.preventDefault();
  }, true);
  // Moving a card by keyboard: ↑/↓ on its grip, ⌥↑/⌥↓ anywhere in it.
  aside?.addEventListener("keydown", (e) => {
    const c = e.target.closest?.(".mods-card");
    if (!c || (e.key !== "ArrowUp" && e.key !== "ArrowDown") || e.metaKey || e.ctrlKey || e.shiftKey) return;
    if (!e.altKey && !e.target.classList.contains("mods-grip")) return;
    e.preventDefault();
    e.stopPropagation();
    moveCard(c.dataset.card, e.key === "ArrowUp" ? -1 : 1);
  });
  window.addEventListener("pointerup", () => {
    if (!pressing) return;
    pressing = false;
    setTimeout(render, 0);
  });
  // ⌥⌘I, only while the button is there: otherwise the chord is left alone.
  window.addEventListener("keydown", (e) => {
    if (!current || e.code !== "KeyI" || !e.altKey || e.shiftKey || !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    e.stopPropagation();
    capClick();
  }, true);
  initClaudeChat({ hostState, caret: !document.documentElement.classList.contains("ipad") });
  keepSaying(shownOf);
  // Focus moving to another panel (a file, another shell) moves the tab
  // the cards follow; within the same one it changes nothing.
  // After panels.js's own focusin has moved its focus.
  document.addEventListener("focusin", () => setTimeout(() => {
    const f = focusNow();
    if ((f ? f.termId : "") !== focusSig) render();
  }, 0));
  // Settings › Claude mods' Show, here or in another window.
  window.addEventListener("claude-mods-cards", (e) => {
    loadPrefs();
    if (e.detail?.shown && follow.onClaude && !open) {
      open = true;
      saveUiState({ [OPEN_KEY]: open });
    }
    flipRender();
    sayAgain();
  });
  render();
}
