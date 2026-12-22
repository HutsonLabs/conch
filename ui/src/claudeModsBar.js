// The Claude button and its card sidebar (design/claude-mods-chrome.html):
// Conch's Claude Code mods drawn in the app's own chrome instead of inside
// Claude Code's TUI. One button in the top bar (#tb-claude-cap), the Claude
// mark with status bridge's state as a dot, opens and closes a column of
// opaque cards right of the panels (#mods-sidebar, also ⌥⌘I): Claude Code's
// session, whatever waits on you, the turn, kit guard, the secret shield,
// usage, processes, touched files, pane mentions and detach.
//
// Nothing here exists unless the focused pane's mods have reported and its
// host has Claude Code (claudeModsModel.js modsView, which also holds the
// channel's notes): the real backend reports nothing yet, so the real app
// is unchanged until it does. The design site's /app/ (design/app/demo.ts)
// reports from its scenes: `claude mods`, `claude mod <n>`, `claude mods live`.
// Settings › Claude mods' switches take a mod's card away at once
// (settingsModal.js sends claude-mods-state).
//
// A card's button goes back to the mod as claude_mod_action (demo backend
// only: how a button talks back to a mod is the open question).
import { invoke } from "./tauri.js";
import { el, div } from "./dom.js";
import { toast } from "./toast.js";
import { copyText } from "./clipboard.js";
import { getUiState, saveUiState } from "./uistate.js";
import { placeLabel } from "./anchors.js";
import { remoteKey } from "./remoteStatus.js";
import { activeShellHost, focusShell } from "./terminals.js";
import { forHost } from "./claudeMods.js";
import { modReportsOf, modsView, switchesStale } from "./claudeModsModel.js";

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
  settings: sv('<path d="M4 6h8M16 6h4M4 12h2M10 12h10M4 18h11M19 18h1"/><circle cx="14" cy="6" r="2"/><circle cx="8" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>'),
};

/// Each host's claude_mods_list answer, by host key ("local" or remoteKey):
/// `{ state, at, loading }`.
const hosts = new Map();
const hostKey = (conn) => (conn ? remoteKey(conn) : "local");

let open = true;
let folded = new Set();
let touchFilter = "all";
let pressing = false;
let tick = null;
let staleAt = 0;
let current = null;

const $ = (id) => document.getElementById(id);

function loadHost(conn, force = false) {
  const key = hostKey(conn);
  const h = hosts.get(key);
  if (h?.loading || (h && !force)) return;
  hosts.set(key, { state: h?.state ?? null, at: Date.now(), loading: true });
  (conn ? invoke("claude_mods_list", forHost({}, conn)) : invoke("claude_mods_list"))
    .then((state) => hosts.set(key, { state, at: Date.now(), loading: false }))
    .catch(() => hosts.set(key, { state: { claude: { installed: false }, mods: [] }, at: Date.now(), loading: false }))
    .finally(render);
}

/// The focused pane's view, or null; asks its host about Claude Code the
/// first time that pane has something to show.
function viewNow() {
  const at = activeShellHost();
  const reports = at ? modReportsOf(at.termId) : null;
  if (!at || !reports?.mods?.length) return null;
  const key = hostKey(at.conn);
  const h = hosts.get(key);
  if (!h) {
    loadHost(at.conn);
    return null;
  }
  if (h.state && switchesStale(h.state, reports) && Date.now() - staleAt > 2000) {
    staleAt = Date.now();
    loadHost(at.conn, true);
  }
  const view = modsView({
    state: h.state, reports, now: Date.now() + (reports.skew ?? 0),
    host: placeLabel(at.conn), ui: { folded, touchFilter },
  });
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
function meter(label, value, pct, tone, note) {
  const m = div("mods-meter");
  const row = div("mods-meter-row");
  row.append(el("b", null, label), el("span", "v", value));
  const bar = div("mods-bar");
  const fill = el("i", tone ? `t-${tone}` : null);
  fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  bar.appendChild(fill);
  m.append(row, bar);
  if (note) m.appendChild(div("mods-note", note));
  return m;
}
const pctTone = (p) => (p >= 85 ? "h" : p >= 60 ? "w" : null);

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
      const acts = div("mods-acts");
      acts.append(btn("Allow", "act", { mod: c.mod, op: "allow", primary: true }), btn("Deny", "act", { mod: c.mod, op: "deny" }));
      g.append(gh, p, acts);
      return g;
    }
    if (d.last) {
      const g = div(`mods-guard done ${d.last.verdict}`);
      const gh = div("gh");
      gh.append(el("span", null, d.last.verdict === "deny" ? "Denied" : "Allowed"), el("span", "who", d.last.ago));
      const p = el("p");
      p.append(document.createTextNode(d.last.verdict === "deny" ? "Left " : "Edited "), el("code", null, d.last.path),
        document.createTextNode(d.last.verdict === "deny" ? ` to '${d.last.by}'.` : ` over '${d.last.by}''s change.`));
      g.append(gh, p);
      return g;
    }
    return empty("Nothing waiting. An edit to a file another agent changed minutes ago pauses here.");
  },
  kit(c) {
    const d = c.data;
    const box = document.createDocumentFragment();
    box.appendChild(kv([
      ["Repo", d.path ? `${d.repo} · ${d.path}` : d.repo],
      ["jj change", d.change, true],
      ["Lands on", "main via kit merge"],
    ]));
    if (d.last) {
      const g = div(`mods-guard ${d.fresh ? "deny" : "done"}`);
      const gh = div("gh");
      gh.append(el("span", null, d.fresh ? "Denied a git write" : "Last deny"), el("span", "who", d.last.ago));
      const p = el("p");
      p.append(document.createTextNode("Claude ran "), el("code", "was", d.last.command), document.createTextNode(". The jj way:"));
      g.append(gh, p, cmdBox(d.last.jj));
      if (d.fresh) {
        const acts = div("mods-acts");
        acts.appendChild(btn("Dismiss", "act", { mod: c.mod, op: "dismiss" }));
        g.appendChild(acts);
      }
      box.appendChild(g);
    } else box.appendChild(empty("No git write denied yet."));
    return box;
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
    box.appendChild(meter("Context", d.ctx.label, d.ctx.pct, pctTone(d.ctx.pct)));
    for (const l of d.limits) box.appendChild(meter(l.label, `${l.pct}%`, l.pct, pctTone(l.pct), l.note));
    if (d.cache) box.appendChild(meter("Prompt cache", `${d.cache.left} left`, d.cache.pct, d.cache.word === "warm" ? "c" : "w", `${d.cache.word} · cache keeper pings it before it goes cold`));
    else box.appendChild(meter("Prompt cache", "cold", 0, null, "no request yet"));
    return box;
  },
  procs(c) {
    const d = c.data;
    if (!d.procs.length) return empty("Nothing docked. A `cmd &` Claude starts becomes a managed process here.");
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
        const r = btn("Restart", "act", { mod: c.mod, op: "restart", target: p.id }, "restart");
        r.disabled = p.status === "starting";
        acts.append(r, btn("Stop", "act", { mod: c.mod, op: "stop", target: p.id }, "stop"));
      } else acts.appendChild(btn("Start", "act", { mod: c.mod, op: "start", target: p.id }, "play"));
      row.append(info, acts);
      box.appendChild(row);
    }
    return box;
  },
  touched(c) {
    const d = c.data;
    if (!d.total) return empty("No file read, edited or created yet.");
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
  mentions(c) {
    const d = c.data;
    if (d.draft) return empty(`@pane:${d.draft} is in the prompt: its screen goes along when it's sent.`);
    if (!d.attached.length) return empty("Type @pane:<name> in Claude's prompt to attach another pane's screen.");
    const box = document.createDocumentFragment();
    for (const a of d.attached) {
      const row = div("mods-touch");
      row.append(el("span", "rec C", "@"), el("span", "p", `pane:${a.pane} · ${a.desc ?? ""}`), el("span", "ago", `${a.lines} lines`));
      box.appendChild(row);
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
  s.dataset.mod = c.mod;
  const h = div("mods-card-h");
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
  s.appendChild(h);
  if (!c.folded) {
    const b = div("mods-card-b");
    b.appendChild(BODY[c.id](c, v));
    s.appendChild(b);
  }
  return s;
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

function render() {
  const cap = $("tb-claude-cap");
  const aside = $("mods-sidebar");
  if (!cap || !aside) return;
  const v = viewNow();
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
  b.dataset.tone = v.tone;
  b.setAttribute("aria-pressed", String(open));
  b.title = `${v.label}\n${open ? "Hide" : "Show"} Claude's cards (⌥⌘I)`;
  $("claude-badge").hidden = !v.needs;
  $("claude-badge").textContent = String(v.needs || "");
  document.body.dataset.mods = open ? "open" : "closed";
  aside.hidden = !open;
  if (!open) {
    aside.replaceChildren();
    stopTick();
    return;
  }
  if (pressing) return;
  // Keep the keyboard where it was across a redraw.
  const had = aside.contains(document.activeElement) ? focusKey(document.activeElement) : null;
  const scroll = aside.querySelector(".mods-scroll")?.scrollTop ?? 0;
  const list = div("mods-scroll");
  for (const c of v.cards) list.appendChild(cardEl(c, v));
  aside.replaceChildren(list, footEl(v));
  list.scrollTop = scroll;
  if (had) aside.querySelector(had)?.focus();
  startTick();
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

async function act(b) {
  const v = current;
  if (!v) return;
  const a = b.dataset.act;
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
  try {
    await invoke("claude_mod_action", { termId: v.termId, mod, action: op, target: b.dataset.target ?? null });
    if (a === "use") toast(`Sent to Claude: ${b.dataset.cmd}`, "ok");
  } catch (e) {
    toast(`${mod}: ${e}`, "err");
  }
}

/// Wire the button, the sidebar, ⌥⌘I and the events that change them.
/// Desktop layouts only (main.js).
export function initClaudeModsBar() {
  const ui = getUiState();
  open = ui[OPEN_KEY] !== false;
  folded = new Set(Array.isArray(ui[FOLD_KEY]) ? ui[FOLD_KEY] : []);
  $("claude-btn")?.addEventListener("click", () => setOpen(!open));
  const aside = $("mods-sidebar");
  aside?.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (b && !b.disabled) act(b);
  });
  // A redraw between press and release would swallow the click.
  aside?.addEventListener("pointerdown", () => (pressing = true));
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
    setOpen(!open);
  }, true);
  window.addEventListener("claude-mod-reports", render);
  window.addEventListener("active-terminal-changed", render);
  window.addEventListener("claude-mods-state", (e) => {
    const { conn, state } = e.detail ?? {};
    if (state) hosts.set(hostKey(conn ?? null), { state, at: Date.now(), loading: false });
    render();
  });
  render();
}
