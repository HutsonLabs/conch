// The Claude button and its card sidebar (design/claude-mods-chrome.html):
// Conch's Claude Code mods drawn in the app's own chrome instead of inside
// Claude Code's TUI. One button in the top bar (#tb-claude-cap), the Claude
// mark with status bridge's state as a dot, opens and closes a column of
// opaque cards right of the panels (#mods-sidebar, also ⌥⌘I): Claude Code's
// session, whatever waits on you, the turn, the secret shield, usage, Quick
// Actions, Activity (what kit guard, pins, processes, touched files and pane
// mentions have to say) and detach. The button
// has no count: what waits on you is its card's amber ring.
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
// window). A card that waits on you can't be closed until it's answered,
// shows while it waits even if hidden, and rises under Claude's until it
// is placed by hand.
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
// This page says which ones it draws for each pane (claudeModsSay.js), so an
// edit the collision guard holds is asked about on its card, shown whether the
// sidebar was open or not and unfolded, and by Claude Code's own dialog where
// no card shows.
//
// A card's button goes back to the mod as claude_mod_action.
import { invoke } from "./tauri.js";
import { el, div } from "./dom.js";
import { notify, toast } from "./toast.js";
import { announce } from "./a11y.js";
import { copyText } from "./clipboard.js";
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
  copy: sv('<path d="M8 10a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2z"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>'),
  use: sv('<path d="M5 12h14M13 6l6 6l-6 6"/>'),
  restart: sv('<path d="M19.95 11a8 8 0 1 0-.5 4m.5 5v-5h-5"/>'),
  stop: sv('<path d="M6 7a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1z"/>'),
  play: sv('<path d="M7 4v16l13-8z"/>'),
  jump: sv('<path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/><path d="M9 10l3 2l-3 2M13 15h3"/>'),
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
let touchFilter = "all";
// Activity's open lines, and when Release was pressed once (a second press
// sends it): neither is kept.
const activity = new Set();
let releaseAsked = 0;
const RELEASE_ASK_MS = 6000;
let order = [];
let hidden = new Set();
// The waiting cards placed by hand since they started waiting (not kept).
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

/// The mods whose cards this page draws for a pane, or null while its host's
/// switches aren't known (asked for here: a tab behind another counts too).
function shownOf(termId) {
  const r = modReportsOf(termId);
  if (!r?.mods?.length) return null;
  const h = hosts.get(hostKey(r.conn));
  if (!h) loadHost(r.conn);
  const mods = shownMods(h?.state ?? null, r);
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
    host: placeLabel(at.conn), ui: { folded, activity, touchFilter, order, hidden, placed },
  });
  if (view) placed = placedNow(placed, view.urgentIds);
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
function cmdBox(cmd) {
  const box = div("mods-cmd");
  box.append(el("code", null, cmd), btn("Use", "use", { cmd }, "use"), btn("Copy", "copy", { cmd }, "copy"));
  return box;
}
// Usage's meters (claudeModsModel.js usageCard): each is role="meter" with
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
  push: "Ask Claude to push main to origin (kit push)",
  release: "Ask Claude to cut a release (kit release); asks you once more first",
};

/// Quick Actions' foot: the automatic handoff, its fill against its range, and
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
  if (h.file) {
    const f = div("mods-file");
    const p = el("span", "p", h.file);
    p.title = h.file;
    f.append(p, el("span", "ago", h.keepDays ? `${h.keepDays} days` : ""));
    box.appendChild(f);
  }
  return box;
}

/// What each of Activity's lines opens to.
const LINE = {
  guard(d, mod) {
    const g = div("mods-guard deny");
    const gh = div("gh");
    gh.append(el("span", null, `Denied ${d.what}`), el("span", "who", d.ago));
    const p = el("p");
    p.append(document.createTextNode("Claude ran "), el("code", "was", d.command), document.createTextNode(d.jj ? ". The jj way:" : ` In a jj repo: ${d.instead ?? "use jj"}.`));
    g.append(gh, p);
    if (d.jj) g.appendChild(cmdBox(d.jj));
    const acts = div("mods-acts");
    acts.appendChild(btn("Dismiss", "act", { mod, op: "dismiss" }));
    g.appendChild(acts);
    return g;
  },
  pins(d, mod) {
    const box = document.createDocumentFragment();
    for (const p of d.pins) {
      const g = div(`mods-guard${p.isNew ? "" : " done"}`);
      const gh = div("gh");
      gh.append(el("span", null, p.where), el("span", "who", p.ago));
      const acts = div("mods-acts");
      acts.appendChild(btn("Work on this", "act", { mod, op: "work", target: p.id, primary: p.isNew }, "use"));
      if (p.isNew) acts.appendChild(btn("Dismiss", "act", { mod, op: "dismiss", target: p.id }));
      g.append(gh, el("p", null, p.text), acts);
      box.appendChild(g);
    }
    if (d.more) box.appendChild(div("mods-note", `${d.more} more open.`));
    return box;
  },
  procs(d, mod) {
    const box = document.createDocumentFragment();
    for (const p of d.procs) {
      const row = div("mods-proc");
      row.dataset.st = p.status;
      const info = div("info");
      const meta = div("meta");
      meta.append(el("span", "st", `● ${p.word}`));
      for (const t of [p.port, p.status === "ready" && p.pid ? `pid ${p.pid}` : "", p.up]) if (t) meta.appendChild(el("span", null, t));
      info.append(div("cmd", p.cmd), meta);
      const acts = div("acts");
      if (p.status === "ready" || p.status === "starting") {
        const r = btn("Restart", "act", { mod, op: "restart", target: p.id }, "restart");
        r.disabled = p.status === "starting";
        acts.append(r, btn("Stop", "act", { mod, op: "stop", target: p.id }, "stop"));
      } else acts.appendChild(btn("Start", "act", { mod, op: "start", target: p.id }, "play"));
      row.append(info, acts);
      box.appendChild(row);
    }
    return box;
  },
  files(d) {
    const box = document.createDocumentFragment();
    const chips = div("mods-chips");
    for (const [k, label] of d.chips) {
      const b = el("button", "mods-chip", label);
      b.dataset.act = "touch";
      b.dataset.f = k;
      b.setAttribute("aria-pressed", String(d.filter === k));
      chips.appendChild(b);
    }
    box.appendChild(chips);
    if (!d.files.length) box.appendChild(empty("None of that kind."));
    for (const f of d.files) {
      const row = div("mods-touch");
      const p = el("span", "p");
      p.title = f.note ? `${f.dir}${f.file} · ${f.note}` : `${f.dir}${f.file}`;
      const bdi = el("bdi");
      bdi.append(document.createTextNode(f.dir), el("b", null, f.file));
      p.appendChild(bdi);
      row.append(el("span", `rec ${f.kind}`, f.kind), p, el("span", "ago", f.ago));
      box.appendChild(row);
    }
    return box;
  },
  panes(d) {
    if (d.draft) return empty(`@pane:${d.draft} is in the prompt: its screen goes along when it's sent.`);
    const box = document.createDocumentFragment();
    if (d.problem) box.appendChild(empty(d.problem));
    for (const a of d.attached) {
      const row = div("mods-touch");
      row.append(el("span", "rec C", "@"), el("span", "p", `pane:${a.pane} · ${a.desc ?? ""}`), el("span", "ago", `${a.lines} lines`));
      box.appendChild(row);
    }
    return box;
  },
};

const BODY = {
  claude(c, v) {
    const d = c.data;
    const box = document.createDocumentFragment();
    if (!d.bridge) {
      box.appendChild(empty("Status bridge is off: no turn state to show. Turn it on in Settings › Claude mods."));
    } else {
      const pill = div(`mods-pill ${d.state}`);
      pill.append(dot(d.state), el("span", null, d.line));
      box.appendChild(pill);
      box.appendChild(kv([
        [d.state === "done" ? "Last tool" : "Tool", d.tool, true],
        ["Detail", d.detail],
        ["Turns", d.turns ? `${d.turns} this session` : "none yet"],
        ["Session", d.session ? `${d.session} · ${d.host}` : d.host, true],
        ["Model", d.model && d.version ? `${d.model} · Claude Code ${d.version}` : d.model],
      ]));
    }
    const acts = div("mods-acts");
    acts.append(btn("Jump to pane", "jump", {}, "jump"), btn("Mods…", "settings", {}, "settings"));
    box.appendChild(acts);
    if (v.allOff) box.appendChild(empty("Every mod is off on this host. Settings › Claude mods turns them on."));
    return box;
  },
  turn(c) {
    const d = c.data;
    const ul = el("ul", "mods-tl");
    const head = el("li", "prompt");
    head.append(el("span", "d"), el("span", "t", d.title || "—"));
    ul.appendChild(head);
    if (!d.rows.length) ul.appendChild(el("li", "quiet", "Waiting for a prompt."));
    for (const r of d.rows) {
      const li = el("li", r.state);
      li.append(el("span", "d"), el("span", "arg", r.label), el("span", "dur", r.at));
      ul.appendChild(li);
    }
    return ul;
  },
  collision(c) {
    const d = c.data;
    if (d.pending) {
      const g = div("mods-guard");
      const gh = div("gh");
      gh.append(el("span", null, `${d.pending.tool ?? "Edit"} waits on you`), el("span", "who", d.pending.stat ?? ""));
      const p = el("p");
      p.append(document.createTextNode(`'${d.pending.by}' changed `), el("code", null, d.pending.path),
        document.createTextNode(` ${d.pending.mins}m ago. This session wants to edit it too.`));
      g.append(gh, p);
      if (Array.isArray(d.pending.diff) && d.pending.diff.length) {
        const pre = el("pre", "mods-diff");
        pre.setAttribute("aria-label", "Their change");
        for (const line of d.pending.diff) {
          pre.appendChild(el("span", String(line).startsWith("+") ? "add" : String(line).startsWith("-") ? "del" : null, `${line}\n`));
        }
        g.appendChild(pre);
      }
      if (d.pending.inTerminal) {
        g.appendChild(div("mods-empty", "Claude Code asks about it in the terminal: answer it there."));
        return g;
      }
      const acts = div("mods-acts");
      acts.append(btn("Allow", "act", { mod: c.mod, op: "allow", primary: true }), btn("Deny", "act", { mod: c.mod, op: "deny" }));
      g.appendChild(acts);
      return g;
    }
    if (d.last) {
      const g = div(`mods-guard done ${d.last.verdict}`);
      const gh = div("gh");
      gh.append(el("span", null, d.last.verdict === "deny" ? "Denied" : d.last.verdict === "paused" ? "Paused once" : "Allowed"), el("span", "who", d.last.ago));
      const p = el("p");
      if (d.last.verdict === "paused") {
        p.append(el("code", null, d.last.path), document.createTextNode(` was changed by '${d.last.by}'; the retry goes through.`));
        g.append(gh, p);
        return g;
      }
      p.append(document.createTextNode(d.last.verdict === "deny" ? "Left " : "Edited "), el("code", null, d.last.path),
        document.createTextNode(d.last.verdict === "deny" ? ` to '${d.last.by}'.` : ` over '${d.last.by}''s change.`));
      g.append(gh, p);
      return g;
    }
    return empty("Nothing waiting. An edit to a file another agent changed minutes ago pauses here.");
  },
  shield(c) {
    const d = c.data;
    const box = document.createDocumentFragment();
    const tiles = div("mods-tiles");
    for (const [n, label, tone] of [[d.blocked, "blocked", "r"], [d.masked, "masked", "a"]]) {
      const t = div("mods-tile");
      t.append(div(`n${n ? ` ${tone}` : ""}`, String(n)), div("lb", label));
      tiles.appendChild(t);
    }
    box.appendChild(tiles);
    if (!d.events.length) box.appendChild(empty("Nothing caught this session."));
    for (const e of d.events) {
      const ev = div(`mods-ev${e.kind === "blocked" ? " blk" : ""}`, e.text);
      ev.appendChild(div("meta", e.meta));
      box.appendChild(ev);
    }
    return box;
  },
  usage(c) {
    const d = c.data;
    const box = document.createDocumentFragment();
    const rings = div("mods-rings");
    for (const r of d.rings) rings.appendChild(ring(r));
    box.appendChild(rings);
    for (const l of d.bars) box.appendChild(limitBar(l));
    return box;
  },
  actions(c) {
    const d = c.data;
    const box = document.createDocumentFragment();
    if (d.acts.length) {
      const acts = div("mods-quick");
      const asking = Date.now() - releaseAsked < RELEASE_ASK_MS;
      for (const a of d.acts) {
        const ask = a.op === "release" && asking;
        const b = btn(ask ? "Confirm" : a.label, "act", { mod: a.mod, op: a.op, primary: ask }, a.op === "now" ? "handoff" : a.op);
        b.disabled = a.disabled;
        b.title = ACTION_TITLE[a.op];
        if (ask) b.setAttribute("aria-label", "Confirm the release");
        acts.appendChild(b);
      }
      box.appendChild(acts);
    }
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
    if (d.handoff) box.appendChild(handoffEl(d.handoff));
    return box;
  },
  activity(c) {
    const { rows } = c.data;
    if (!rows.length) return empty("Nothing to show. Running processes, changed files, page pins and denied commands turn up here.");
    const box = document.createDocumentFragment();
    for (const r of rows) {
      const line = el("button", "mods-line");
      line.dataset.act = "line";
      line.dataset.target = r.id;
      line.setAttribute("aria-expanded", String(r.open));
      const chev = icon("chev");
      chev.classList.add("chev");
      line.append(chev, el("b", null, r.label), el("span", `v${r.tone ? ` ${r.tone}` : ""}`, r.text));
      box.appendChild(line);
      if (!r.open) continue;
      const more = div("mods-line-b");
      more.appendChild(LINE[r.id](r.data, r.mod));
      box.appendChild(more);
    }
    return box;
  },
  detach(c) {
    const a = c.data.agent;
    if (!a) return empty("/detach hands this conversation to a Conch agent that keeps working after you quit.");
    const box = document.createDocumentFragment();
    box.appendChild(kv([["Agent", a.id, true], ["Task", a.label], ["Status", a.status], ["Last", a.last]]));
    const acts = div("mods-acts");
    acts.appendChild(btn("Open in Sessions", "sessions"));
    box.appendChild(acts);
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
  const list = cardList(v);
  aside.replaceChildren(list, footEl(v));
  list.scrollTop = scroll;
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
  placed = placedNow(placed, current?.urgentIds ?? [], current?.urgentIds ?? []);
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
    return render();
  }
  if (a === "touch") {
    touchFilter = b.dataset.f;
    return render();
  }
  if (a === "line") {
    const id = b.dataset.target;
    activity.has(id) ? activity.delete(id) : activity.add(id);
    return render();
  }
  if (a === "jump") return void focusShell(v.termId);
  if (a === "settings") return void import("./settingsModal.js").then((m) => m.openSettings("claudeMods"));
  if (a === "sessions") {
    if (document.body.dataset.files !== "on") $("files-toggle")?.click();
    return void $("sessions-view")?.click();
  }
  if (a === "copy") {
    await copyText(b.dataset.cmd);
    return toast("Copied the jj command", "ok");
  }
  const mod = a === "use" ? "conch-kit-guard" : b.dataset.mod;
  const op = a === "use" ? "use" : b.dataset.op;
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
  try {
    await invoke("claude_mod_action", { termId: v.termId, mod, action: op, target: b.dataset.target ?? null });
    if (["merge", "push", "release"].includes(op)) toast(`Asked Claude to run kit ${op}`, "ok");
    if (a === "use") toast(`Sent to Claude: ${b.dataset.cmd}`, "ok");
  } catch (e) {
    toast(`${mod}: ${e}`, "err");
  }
}

/// What every layout hears: the reports, the tab in front, the switches and
/// the card prefs other windows share. `shows(termId)` is what it draws there.
function follows(shows) {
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
    }
  });
}
const hostState = (conn) => hosts.get(hostKey(conn))?.state ?? null;

/// The phone's cards (mobileMods.js), which draws them itself: `draw()` on
/// every change, `front()` the pane its session screen has in front, or null.
/// Only that pane's cards count as shown (claudeModsSay.js), and only while it is.
/// Returns what it draws with: `view(at)` that pane's cards, every one of them
/// (nothing here hides one, and its Settings has no Show), `list(v)` them as
/// elements, `act(button)` a press on one, `focusKey(el)` what finds a control
/// again after a redraw, and `say()` to tell the mods anew.
export function initModCards({ draw: fn, front }) {
  draw = fn;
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
    list: cardList, act, focusKey,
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
  });
  render();
}
