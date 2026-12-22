// A Claude Code session as a chat (the conch-chat mod, off until turned on in
// Settings › Claude mods): a Chat / Terminal switch in the top bar, and over
// the tab's terminal, when the person picks Chat, the conversation with a
// prompt box. The session is the terminal's own and keeps running underneath,
// its size untouched; the terminal is one click away, and is where anything
// this can't do is done (Claude Code's own dialogs, images, shell mode).
//
// The rows come from the mod (claudeChatModel.js; what it reports and takes is
// listed in claude-mods/plugins/conch-chat/hooks/register.tsx) as its report
// on the pane, and this page's word back goes as claude_mod_action.
//
// A prompt is typed into the pane like the person would: the mod says the
// prompt box is empty and nothing is over it, the text goes in as one paste,
// the mod sees that the box holds it, and only then comes the Enter. So a
// draft in the terminal is never touched, and Enter never lands in a dialog.
//
// A permission is answered through the notch's hook (notchSync.js), for this
// session's own ask, and only where that hook is on; a question through the
// mod itself, which asks here only while every view of the pane is a chat.
//
// claudeModsBar.js calls syncChat as the focus and the reports move, and
// counts the mod as shown while its chat is (chatShown).
import { invoke } from "./tauri.js";
import { el, div } from "./dom.js";
import { announce } from "./a11y.js";
import { renderMarkdown } from "./markdown.js";
import { chatHost, focusShell, writeToShell } from "./terminals.js";
import { modReportsOf } from "./claudeModsModel.js";
import { decideAsk, notchAskOf, notchAnswers } from "./notchSync.js";
import {
  ACT_MAX, CHAT, OWN_MAX, WHY, answerJson, asPaste, boxHash, cleanPrompt, complete, completing, inTerminal, matchCommands, mergeReport, newChat,
  rowsOf, stateLine, waitOf,
} from "./claudeChatModel.js";

/// How often a chat on screen says it is there (the mod forgets one in 15 s).
const WATCH_MS = 5000;
/// How long a session may go without a word before a send gives up.
const REPLY_MS = 8000;
/// A chat whose reports stop comes back by itself within this.
const GONE_MS = 30_000;

const viewer = `v${Math.random().toString(36).slice(2, 10)}`;
/// termId → the chat open (or wanted) there.
const chats = new Map();
let stateOf = () => null;
let focus = null;
let styled = false;

const reportOf = (termId) => modReportsOf(termId)?.mods?.find((m) => m.id === CHAT) ?? null;

/// Whether the pane's session has the mod, on and reporting.
function hasChat(termId) {
  const r = modReportsOf(termId);
  if (!r?.mods?.some((m) => m.id === CHAT)) return false;
  const s = stateOf(r.conn);
  return s?.claude?.installed === true && !!s.mods?.some((m) => m.name === CHAT && m.enabled);
}

/// Whether the pane is shown as a chat now: what the mod is told.
export const chatShown = (termId) => !!chats.get(termId)?.box;

function act(chat, action, target = null) {
  return invoke("claude_mod_action", { termId: chat.termId, mod: CHAT, action, target });
}

/// claudeModsBar.js says anew which mods this page shows. After the change,
/// not within it: it calls back into syncChat.
const tellShown = () => queueMicrotask(() => window.dispatchEvent(new CustomEvent("claude-mod-reports")));

/* ---- the switch ---- */

function drawSwitch() {
  const cap = document.getElementById("tb-chat-cap");
  if (!cap) return;
  const has = !!focus && hasChat(focus.termId);
  cap.hidden = !has;
  if (!has) return;
  const on = chatShown(focus.termId);
  for (const b of cap.querySelectorAll("button")) b.setAttribute("aria-pressed", String((b.dataset.view === "chat") === on));
}

/// The focused shell (or null) and the reports as they are now.
export function syncChat(at) {
  focus = at;
  for (const chat of [...chats.values()]) {
    if (!chatHost(chat.termId)) {
      chats.delete(chat.termId);
      shut(chat);
    } else if (hasChat(chat.termId)) {
      chat.goneAt = 0;
      if (!chat.box) mount(chat);
      take(chat);
    } else if (chat.box) {
      // The session ended, or its link did: the terminal has the pane.
      shut(chat);
      chat.goneAt = Date.now();
    } else if (chat.goneAt && Date.now() - chat.goneAt > GONE_MS) chats.delete(chat.termId);
  }
  drawSwitch();
}

export function openChat(termId) {
  if (chatShown(termId) || !hasChat(termId)) return;
  const chat = chats.get(termId) ?? { termId, s: newChat(), text: "", picks: new Map(), opened: new Set(), pending: [], goneAt: 0 };
  chats.set(termId, chat);
  mount(chat);
  chat.input.focus();
  drawSwitch();
  announce("Chat view. The terminal keeps running underneath.");
}

export function openTerminal(termId) {
  const chat = chats.get(termId);
  if (!chat) return;
  chats.delete(termId);
  shut(chat);
  drawSwitch();
  focusShell(termId);
  announce("Terminal view");
}

/* ---- one chat ---- */

function mount(chat) {
  const at = chatHost(chat.termId);
  if (!at) return;
  if (!styled) {
    styled = true;
    const link = el("link");
    link.rel = "stylesheet";
    link.href = "src/claude-chat.css";
    document.head.appendChild(link);
  }
  const box = el("section", "cchat");
  box.setAttribute("aria-label", "Chat with Claude Code");
  const log = div("cchat-log");
  log.tabIndex = 0;
  log.setAttribute("role", "log");
  // Said as a turn ends, not word by word as it streams.
  log.setAttribute("aria-live", "off");
  log.setAttribute("aria-label", "Conversation");
  const older = el("button", "mods-btn cchat-older", "Earlier messages");
  older.addEventListener("click", () => pageBack(chat));
  const rows = div("cchat-rows"), live = div("cchat-live"), pend = div("cchat-pending");
  log.append(older, rows, live, pend);
  log.addEventListener("scroll", () => {
    chat.atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    if (log.scrollTop < 60) pageBack(chat);
  });
  const wait = div("cchat-wait");
  const note = div("cchat-note");
  note.setAttribute("role", "status");
  const list = div("cchat-list");
  list.id = `cchat-list-${chat.termId}`;
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Completions");
  list.hidden = true;
  const input = el("textarea", "cchat-input");
  input.rows = 1;
  input.placeholder = at.readOnly ? "This pane is read-only here" : "Message Claude · / for commands, @ for files";
  input.disabled = !!at.readOnly;
  input.setAttribute("aria-label", "Message Claude");
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");
  input.setAttribute("aria-controls", list.id);
  input.spellcheck = true;
  input.value = chat.text;
  const send = el("button", "mods-btn primary cchat-send", "Send");
  const stop = el("button", "mods-btn cchat-stop", "Stop");
  send.addEventListener("click", () => submit(chat));
  stop.addEventListener("click", () => act(chat, "stop").catch(() => say(chat, "gone")));
  const foot = div("cchat-foot");
  const status = el("span", "cchat-status"), facts = el("span", "cchat-facts");
  const term = el("button", "mods-btn", "Terminal");
  term.title = "Show the terminal: the same session, as Claude Code draws it";
  term.addEventListener("click", () => openTerminal(chat.termId));
  foot.append(status, facts, term, stop, send);
  const compose = div("cchat-compose");
  compose.append(list, input, foot);
  box.append(log, wait, note, compose);
  // The terminal's own listeners sit on elements beside this one; the panels'
  // and the window's still hear a click, for the focus.
  for (const t of ["paste", "wheel"]) box.addEventListener(t, (e) => e.stopPropagation());
  input.addEventListener("input", () => typed(chat));
  input.addEventListener("keydown", (e) => onKey(chat, e));
  input.addEventListener("blur", () => closeList(chat));
  input.addEventListener("paste", (e) => {
    if ([...(e.clipboardData?.files ?? [])].length && !e.clipboardData.getData("text/plain")) {
      e.preventDefault();
      say(chat, null, "Images are pasted in the terminal.", true);
    }
  });
  Object.assign(chat, { box, log, older, rows, live, pend, wait, note, list, input, send, stop, status, facts, atEnd: true, els: new Map(), waitKey: null });
  // The terminal stays laid out at its size, and out of the keyboard's way.
  chat.under = [...at.host.children];
  for (const c of chat.under) c.inert = true;
  at.host.appendChild(box);
  chat.sayAt = setInterval(() => watch(chat), WATCH_MS);
  chat.clock = setInterval(() => drawStatus(chat), 1000);
  chat.s = newChat();
  // The mod learns that its chat is on screen (claudeModsBar.js shownOf).
  tellShown();
  watch(chat);
  take(chat, true);
  grow(chat);
}

function shut(chat) {
  if (!chat.box) return;
  chat.text = chat.input.value;
  clearInterval(chat.sayAt);
  clearInterval(chat.clock);
  clearTimeout(chat.acking);
  for (const c of chat.under) c.inert = false;
  chat.box.remove();
  chat.box = null;
  for (const w of chat.waiters ?? []) w(null);
  act(chat, "leave", viewer).catch(() => {});
  tellShown();
}

const watch = (chat) => chat.box && act(chat, "watch", `${viewer}:${chat.s.epoch ?? 0}:${chat.s.rev}`).catch(() => {});

function pageBack(chat) {
  if (!chat.box || chat.s.low <= 0 || chat.pagingFrom === chat.s.low) return;
  const from = chat.s.low;
  chat.pagingFrom = from;
  act(chat, "page", String(from)).catch(() => {});
  // Asked again if nothing came.
  setTimeout(() => chat.pagingFrom === from && (chat.pagingFrom = null), 3000);
}

/// The pane's latest report, into the chat and onto the screen.
function take(chat, force = false) {
  const r = reportOf(chat.termId);
  if (!chat.box || !r) return;
  if (r === chat.report && !force) return drawWait(chat);
  const before = chat.report;
  chat.report = r;
  const rev = chat.s.rev, epoch = chat.s.epoch, low = chat.s.low;
  const changed = mergeReport(chat.s, r);
  if (epoch !== chat.s.epoch) {
    chat.els.clear();
    chat.rows.replaceChildren();
    chat.pagingFrom = null;
  }
  if (r.open && (chat.s.rev !== rev || chat.s.epoch !== epoch)) {
    clearTimeout(chat.acking);
    chat.acking = setTimeout(() => watch(chat), 100);
  }
  for (const w of [...(chat.waiters ?? [])]) w(r);
  // Nothing waits behind a turn that is over.
  if (before?.state === "busy" && r.state === "idle" && chat.pending.length) {
    chat.pending = [];
    force = true;
  }
  if (changed || force) drawRows(chat, low);
  // The commands came while one is being typed.
  if (chat.wantsCommands && chat.s.commands) {
    chat.wantsCommands = false;
    typed(chat, false);
  }
  drawWait(chat);
  drawStatus(chat);
  if (before?.state === "busy" && r.state === "idle") {
    const said = rowsOf(chat.s).at(-1)?.parts.find((p) => p.k === "text")?.text ?? "";
    announce(said ? `Claude: ${said.slice(0, 300)}` : "Claude finished");
  }
}

/* ---- drawing ---- */

function fold(chat, key, label, cls, body) {
  const d = el("details", cls);
  d.open = chat.opened.has(key);
  d.appendChild(el("summary", null, label));
  const fill = () => {
    if (d.childElementCount === 1) d.appendChild(body());
  };
  if (d.open) fill();
  d.addEventListener("toggle", () => {
    if (d.open) {
      chat.opened.add(key);
      fill();
    } else chat.opened.delete(key);
  });
  return d;
}

/// "Show all", for a part the report cut.
function moreBtn(chat, key, more) {
  const b = el("button", "cchat-more", `Show all (${more.toLocaleString()} more characters)`);
  b.addEventListener("click", () => {
    b.disabled = true;
    act(chat, "whole", key).catch(() => (b.disabled = false));
    setTimeout(() => (b.disabled = false), 4000);
  });
  return b;
}

const ST = { run: ["running", "…"], ok: ["done", "✓"], err: ["failed", "✗"] };

function partEl(chat, row, p, i) {
  const key = `${row.n}:${i}`;
  const whole = chat.s.whole.get(key);
  if (p.k === "tool") {
    const head = el("span", "cchat-tool-head");
    const [word, mark] = ST[p.st];
    const st = el("span", `st ${p.st}`, mark);
    st.setAttribute("aria-label", word);
    head.append(st, el("b", null, p.name), el("span", "line", p.line));
    const out = whole ?? p.out;
    const d = fold(chat, key, "", `cchat-tool ${p.st}`, () => {
      const b = div("cchat-tool-body");
      if (out) b.appendChild(el("pre", "out", out));
      if (p.more && whole == null) b.appendChild(moreBtn(chat, key, p.more));
      if (!out) b.appendChild(div("mods-empty", p.st === "run" ? "Still running." : "No output."));
      return b;
    });
    d.firstChild.appendChild(head);
    if (!p.diff.length) return d;
    const wrap = div("cchat-edit");
    const pre = el("pre", "mods-diff");
    pre.setAttribute("aria-label", `Change to ${p.line}`);
    for (const l of p.diff) pre.appendChild(el("span", l.startsWith("+") ? "add" : "del", `${l}\n`));
    if (p.diffMore) pre.appendChild(el("span", "cut", `… ${p.diffMore} more line${p.diffMore === 1 ? "" : "s"}`));
    wrap.append(d, pre);
    return wrap;
  }
  const text = whole ?? p.text;
  if (p.k === "think") {
    return fold(chat, key, "Thinking", "cchat-think", () => {
      const b = div("cchat-think-body");
      b.textContent = text;
      if (p.more && whole == null) b.appendChild(moreBtn(chat, key, p.more));
      return b;
    });
  }
  if (p.k === "note" && (text.includes("\n") || text.length > 160)) {
    return fold(chat, key, text.trim().split("\n")[0].slice(0, 120), "cchat-notes", () => el("pre", "out", text));
  }
  const b = div(row.who === "claude" ? "cchat-text msg" : "cchat-text");
  // Markdown for Claude's own text, through the renderer that only ever
  // makes text nodes; the person's stays as they wrote it.
  if (row.who === "claude") renderMarkdown(b, text);
  else b.textContent = text;
  if (p.more && whole == null) b.appendChild(moreBtn(chat, key, p.more));
  return b;
}

function rowEl(chat, row) {
  const e = el("article", `cchat-row ${row.who}`);
  e.setAttribute("aria-label", { user: "You", claude: "Claude", note: "Claude Code" }[row.who]);
  row.parts.forEach((p, i) => e.appendChild(partEl(chat, row, p, i)));
  return e;
}

function drawRows(chat, lowWas) {
  const { log, rows, els, s } = chat;
  const list = rowsOf(s);
  const height = log.scrollHeight, top = log.scrollTop;
  let at = null;
  for (const row of list.reverse()) {
    const sig = `${row.rev}:${row.parts.map((_, i) => (s.whole.has(`${row.n}:${i}`) ? 1 : 0)).join("")}`;
    let had = els.get(row.n);
    if (had?.sig !== sig) {
      const e = rowEl(chat, row);
      had?.e.replaceWith(e);
      had = { sig, e };
      els.set(row.n, had);
      const read = row.who === "user" ? chat.pending.indexOf(row.parts[0]?.text) : -1;
      if (read >= 0) chat.pending.splice(read, 1);
    }
    if (had.e.parentNode !== rows || had.e.nextSibling !== at) rows.insertBefore(had.e, at);
    at = had.e;
  }
  const l = s.live;
  chat.live.replaceChildren();
  if (l?.text) {
    if (l.k === "think") {
      const t = div("cchat-think live");
      t.append(el("span", null, "Thinking"), div("cchat-think-body", l.text.slice(-600)));
      chat.live.appendChild(t);
    } else {
      const t = div("cchat-text msg");
      renderMarkdown(t, l.text);
      chat.live.appendChild(t);
    }
  }
  if (l?.tool) chat.live.appendChild(div("cchat-soon", `Calling ${l.tool}…`));
  chat.pend.replaceChildren(...chat.pending.map((p) => {
    const e = el("article", "cchat-row user pending");
    e.setAttribute("aria-label", "You, waiting to be read");
    e.appendChild(div("cchat-text", p));
    return e;
  }));
  const r = chat.report;
  chat.older.hidden = s.low <= 0 && !r?.hasEarlier;
  chat.older.disabled = s.low <= 0;
  chat.older.textContent = s.low > 0 ? "Earlier messages" : "Earlier messages are in the terminal";
  if (!list.length && !l && !chat.pending.length) chat.live.appendChild(div("cchat-hello", "Nothing said yet. This is the same session as in the terminal."));
  if (chat.atEnd) log.scrollTop = log.scrollHeight;
  // Earlier rows came in above: what was on screen stays where it was.
  else if (s.low < lowWas) log.scrollTop = top + (log.scrollHeight - height);
}

function drawStatus(chat) {
  if (!chat.box) return;
  const r = chat.report;
  const now = Date.now() + (modReportsOf(chat.termId)?.skew ?? 0);
  const line = stateLine(r, now);
  if (chat.status.textContent !== line) chat.status.textContent = line;
  chat.status.dataset.state = r?.ask || r?.state === "waiting" ? "waiting" : r?.state ?? "";
  const facts = [r?.model, r?.mode].filter(Boolean).join(" · ");
  if (chat.facts.textContent !== facts) chat.facts.textContent = facts;
  chat.stop.hidden = r?.state !== "busy";
  chat.send.disabled = !!chat.sending || chat.input.disabled;
}

/* ---- what waits on the person ---- */

const toTerminal = (chat, label = "Answer in the terminal") => {
  const b = el("button", "mods-btn", label);
  b.addEventListener("click", () => openTerminal(chat.termId));
  return b;
};

function drawWait(chat) {
  const conn = modReportsOf(chat.termId)?.conn ?? null;
  const w = waitOf(chat.report, notchAskOf(chat.report?.session, conn), { notch: notchAnswers() });
  const key = JSON.stringify(w?.kind === "ask" ? ["ask", chat.report.ask.id] : w?.kind === "permission" ? ["p", w.ask.id] : w);
  if (key === chat.waitKey) return;
  chat.waitKey = key;
  chat.wait.replaceChildren();
  if (!w) return;
  if (w.kind === "ask") chat.wait.appendChild(askEl(chat, chat.report.ask));
  else if (w.kind === "permission") chat.wait.appendChild(permissionEl(chat, w.ask));
  else {
    const g = div("mods-guard");
    g.append(el("p", null, w.text), toTerminal(chat));
    chat.wait.appendChild(g);
  }
  announce(w.kind === "ask" ? "Claude asks a question" : w.kind === "permission" ? `Claude asks to use ${w.ask.tool}` : w.text);
  if (chat.atEnd) chat.log.scrollTop = chat.log.scrollHeight;
}

/// Allow / Deny, for this session's ask that the notch's hook holds.
function permissionEl(chat, ask) {
  const g = div("mods-guard");
  const h = div("gh");
  h.appendChild(el("span", null, `${ask.tool || "A tool"} waits on you`));
  g.appendChild(h);
  if (ask.target) g.appendChild(el("pre", "out", ask.target));
  if (ask.description && ask.description !== ask.target) g.appendChild(el("p", null, ask.description));
  const acts = div("mods-acts");
  const answer = (allow) => async () => {
    for (const b of acts.children) b.disabled = true;
    if (!(await decideAsk(ask, allow).catch(() => false))) say(chat, null, "That was already answered.");
  };
  const yes = el("button", "mods-btn primary", "Allow"), no = el("button", "mods-btn", "Deny");
  yes.addEventListener("click", answer(true));
  no.addEventListener("click", answer(false));
  acts.append(yes, no, toTerminal(chat, "More choices in the terminal"));
  g.appendChild(acts);
  return g;
}

/// Claude's question: its options, or the person's own words.
function askEl(chat, ask) {
  const qs = Array.isArray(ask.qs) ? ask.qs : [];
  const picks = chat.picks.get(ask.id) ?? qs.map(() => ({ set: new Set(), own: "" }));
  chat.picks = new Map([[ask.id, picks]]);
  const form = el("form", "mods-guard cchat-ask");
  const go = el("button", "mods-btn primary", "Answer");
  go.type = "submit";
  const ready = () => {
    const json = answerJson(qs, picks);
    go.disabled = !json;
    return json;
  };
  qs.forEach((q, i) => {
    const f = el("fieldset");
    f.appendChild(el("legend", null, (Array.isArray(q.q) ? q.q.join("") : "").replaceAll("\u2028", "\n")));
    const own = el("input", "cchat-own");
    (Array.isArray(q.opts) ? q.opts : []).forEach((o, k) => {
      const lab = el("label", "cchat-opt");
      const inp = el("input");
      inp.type = q.multi ? "checkbox" : "radio";
      inp.name = `cchat-${ask.id}-${i}`;
      inp.checked = picks[i].set.has(k);
      inp.addEventListener("change", () => {
        if (!q.multi) picks[i].set.clear();
        if (inp.checked) picks[i].set.add(k);
        else picks[i].set.delete(k);
        picks[i].own = own.value = "";
        ready();
      });
      const t = el("span");
      t.append(el("b", null, String(o?.l ?? "")), el("span", "d", String(o?.d ?? "")));
      lab.append(inp, t);
      f.appendChild(lab);
    });
    own.type = "text";
    own.maxLength = OWN_MAX;
    own.placeholder = "Or in your own words";
    own.setAttribute("aria-label", "Your own answer");
    own.value = picks[i].own;
    own.addEventListener("input", () => {
      picks[i].own = own.value;
      if (own.value.trim()) {
        picks[i].set.clear();
        for (const x of f.querySelectorAll(".cchat-opt input")) x.checked = false;
      }
      ready();
    });
    f.appendChild(own);
    form.appendChild(f);
  });
  const acts = div("mods-acts");
  const pass = toTerminal(chat);
  pass.type = "button";
  acts.append(go, pass);
  form.appendChild(acts);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const json = ready();
    if (!json) return;
    const target = `${ask.id}:${json}`;
    if (target.length > ACT_MAX) return say(chat, null, "That answer is too long to send from here. Shorten it, or answer in the terminal.", true);
    go.disabled = true;
    act(chat, "answer", target).catch(() => say(chat, "gone"));
  });
  ready();
  return form;
}

/* ---- the prompt box ---- */

/// A line over the prompt box: why nothing was sent, by name or in words.
function say(chat, why, text = why ? WHY[why] : "", terminal = why ? inTerminal(why) : false) {
  if (!chat.box) return;
  chat.note.replaceChildren();
  if (!text) return;
  chat.note.appendChild(el("span", null, text));
  if (terminal) chat.note.appendChild(toTerminal(chat, "Show the terminal"));
}

/// The first report `pred` holds for, or null after a while.
function until(chat, pred) {
  return new Promise((resolve) => {
    chat.waiters ??= new Set();
    const done = (r) => {
      if (r && !pred(r)) return;
      clearTimeout(timer);
      chat.waiters.delete(done);
      resolve(r);
    };
    const timer = setTimeout(() => done(null), REPLY_MS);
    chat.waiters.add(done);
  });
}

async function askMod(chat, action, tail = "") {
  const nonce = Math.random().toString(36).slice(2, 10);
  const got = until(chat, (r) => r.reply?.nonce === nonce);
  await act(chat, action, `${nonce}${tail}`);
  const r = await got;
  return r ? r.reply : { ok: false, why: "gone" };
}

async function submit(chat) {
  if (chat.sending) return;
  const text = cleanPrompt(chat.input.value);
  if (!text.trim()) return say(chat, "empty");
  if (text.trimStart().startsWith("!")) return say(chat, "bang");
  const at = chatHost(chat.termId);
  if (!at || at.readOnly) return say(chat, "readonly");
  chat.sending = true;
  chat.input.readOnly = true;
  drawStatus(chat);
  say(chat, null);
  try {
    // A program that takes no paste marks isn't Claude's prompt box.
    const ready = at.bracketed ? await askMod(chat, "ready") : { ok: false, why: "elsewhere" };
    if (!ready.ok) return say(chat, ready.why);
    await writeToShell(chat.termId, asPaste(text));
    const there = await askMod(chat, "check", `:${boxHash(text)}`);
    if (!there.ok) return say(chat, there.why);
    await writeToShell(chat.termId, "\r");
    // One that waits behind the running turn shows until Claude reads it.
    if (chat.report?.state === "busy" && !text.startsWith("/")) chat.pending.push(text);
    chat.input.value = chat.text = "";
    chat.atEnd = true;
    drawRows(chat, chat.s.low);
    grow(chat);
  } catch {
    say(chat, "gone");
  } finally {
    chat.sending = false;
    if (chat.box) {
      chat.input.readOnly = false;
      drawStatus(chat);
    }
  }
}

function grow(chat) {
  chat.input.style.height = "auto";
  chat.input.style.height = `${Math.min(chat.input.scrollHeight, 240)}px`;
}

function closeList(chat) {
  chat.list.hidden = true;
  chat.list.replaceChildren();
  chat.input.setAttribute("aria-expanded", "false");
  chat.input.removeAttribute("aria-activedescendant");
  chat.picking = null;
}

async function typed(chat, isTyping = true) {
  if (isTyping) {
    grow(chat);
    say(chat, null);
  }
  const c = completing(chat.input.value, chat.input.selectionStart);
  if (!c) return closeList(chat);
  let hits;
  if (c.kind === "command") {
    if (!chat.s.commands) {
      chat.wantsCommands = true;
      act(chat, "commands").catch(() => {});
      return;
    }
    hits = matchCommands(chat.s.commands, c.query).map((x) => ({ pick: x.name, label: `/${x.name}`, about: x.description }));
  } else {
    const root = chat.report?.cwd;
    if (!root) return closeList(chat);
    const mine = (chat.asking = (chat.asking ?? 0) + 1);
    const conn = modReportsOf(chat.termId)?.conn ?? null;
    const found = await invoke("fs_search", { root, query: c.query, conn }).catch(() => []);
    if (mine !== chat.asking || !chat.box || document.activeElement !== chat.input) return;
    hits = (Array.isArray(found) ? found : []).slice(0, 8).map((p) => ({ pick: p, label: p, about: "" }));
  }
  if (!hits.length) return closeList(chat);
  chat.picking = { c, hits, sel: 0 };
  drawList(chat);
}

function drawList(chat) {
  const { hits, sel } = chat.picking;
  chat.list.replaceChildren(...hits.map((h, i) => {
    const o = div(`cchat-hit${i === sel ? " sel" : ""}`);
    o.id = `${chat.list.id}-${i}`;
    o.setAttribute("role", "option");
    o.setAttribute("aria-selected", String(i === sel));
    o.append(el("b", null, h.label), el("span", null, h.about));
    // Before the prompt box loses the keyboard.
    o.addEventListener("mousedown", (e) => {
      e.preventDefault();
      pick(chat, i);
    });
    return o;
  }));
  chat.list.hidden = false;
  chat.input.setAttribute("aria-expanded", "true");
  chat.input.setAttribute("aria-activedescendant", `${chat.list.id}-${sel}`);
}

function pick(chat, i) {
  const { c, hits } = chat.picking;
  const next = complete(chat.input.value, c, hits[i].pick);
  closeList(chat);
  chat.input.value = next.text;
  chat.input.setSelectionRange(next.caret, next.caret);
  grow(chat);
}

function onKey(chat, e) {
  if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
  const p = chat.picking;
  if (p) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      p.sel = (p.sel + (e.key === "ArrowDown" ? 1 : -1) + p.hits.length) % p.hits.length;
      return drawList(chat);
    }
    // One typed whole is sent by Enter, not completed again.
    const isWhole = p.hits[p.sel].pick === p.c.query;
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !isWhole)) {
      e.preventDefault();
      return pick(chat, p.sel);
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return closeList(chat);
    }
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    submit(chat);
  }
}

/// claudeModsBar.js, once: `hostState(conn)` is a host's claude_mods_list
/// answer, or null while it isn't known.
export function initClaudeChat({ hostState }) {
  stateOf = hostState;
  document.getElementById("tb-chat-cap")?.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b || !focus) return;
    if (b.dataset.view === "chat") openChat(focus.termId);
    else if (chatShown(focus.termId)) openTerminal(focus.termId);
  });
  window.addEventListener("notch-asks", () => {
    for (const chat of chats.values()) if (chat.box) drawWait(chat);
  });
  // A tab brought to the front puts the keyboard in its terminal; under a
  // chat that is out of reach, so the prompt box has it.
  window.addEventListener("active-terminal-changed", () => setTimeout(() => {
    const chat = focus && chats.get(focus.termId);
    const on = document.activeElement;
    if (chat?.box && (!on || on === document.body)) chat.input.focus();
  }, 0));
}
