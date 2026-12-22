// A Claude Code session as a chat, the pure half: what the conch-chat mod
// reports (claude-mods/plugins/conch-chat/hooks/register.tsx has the report
// and its acts) turned into the rows claudeChat.js draws, and what a send, a
// question and a completion need worked out. No DOM, no backend.
//
// Everything in a report is a pane's program's word: text here, and drawn as
// text or through markdown.js, never as markup.

export const CHAT = "conch-chat";

/// Line breaks and tabs travel as these (a report's strings carry no control
/// characters), and long text in pieces.
export const unpack = (t) => (Array.isArray(t) ? t.filter((x) => typeof x === "string") : [])
  .join("").replaceAll("\u2028", "\n").replaceAll("\ue009", "\t");

export const newChat = () => ({ epoch: null, rev: 0, low: 0, total: 0, rows: new Map(), live: null, whole: new Map(), commands: null });

const num = (v, or = 0) => (Number.isFinite(v) ? v : or);
const str = (v) => (typeof v === "string" ? v : "");

function part(p) {
  if (p?.k === "tool") {
    return {
      k: "tool", name: str(p.name), line: str(p.line), st: ["run", "ok", "err"].includes(p.st) ? p.st : "ok",
      out: unpack(p.t), more: num(p.more), diff: Array.isArray(p.d) ? p.d.map((l) => unpack([l])) : [], diffMore: num(p.dm),
    };
  }
  return { k: ["think", "note"].includes(p?.k) ? p.k : "text", text: unpack(p?.t), more: num(p?.more) };
}

/// Take report `r` into chat `s`: the rows that are new or changed, merged by
/// their place. The mod starting the conversation over (its epoch) starts
/// this over. Answers whether anything a view draws changed.
export function mergeReport(s, r) {
  if (!r?.open) return false;
  let changed = false;
  if (r.epoch !== s.epoch) {
    Object.assign(s, { epoch: r.epoch, rev: 0, low: num(r.first), rows: new Map(), whole: new Map(), live: null });
    changed = true;
  }
  for (const x of Array.isArray(r.rows) ? r.rows : []) {
    if (!Number.isInteger(x?.n) || x.n < 0) continue;
    const had = s.rows.get(x.n);
    if (had && had.rev >= num(x.rev)) continue;
    s.rows.set(x.n, {
      n: x.n, rev: num(x.rev), who: ["user", "claude", "note"].includes(x.who) ? x.who : "note",
      parts: (Array.isArray(x.parts) ? x.parts : []).map(part),
    });
    for (const k of [...s.whole.keys()]) if (k.startsWith(`${x.n}:`)) s.whole.delete(k);
    changed = true;
  }
  while (s.low > 0 && s.rows.has(s.low - 1)) s.low--;
  // What another view already had isn't in this one unless it was sent.
  if (num(r.base) <= s.rev && num(r.upto) > s.rev) s.rev = r.upto;
  s.total = num(r.total);
  if (r.whole && Number.isInteger(r.whole.n)) {
    const key = `${r.whole.n}:${r.whole.p}`;
    if (!s.whole.has(key)) {
      s.whole.set(key, unpack(r.whole.t));
      changed = true;
    }
  }
  if (Array.isArray(r.commands)) {
    s.commands = r.commands.filter((c) => Array.isArray(c) && typeof c[0] === "string").map(([name, description]) => ({ name, description: str(description) }));
  }
  const live = mergeLive(s.live, r.live);
  if (live?.id !== s.live?.id || live?.text !== s.live?.text || live?.tool !== s.live?.tool || live?.k !== s.live?.k) changed = true;
  s.live = live;
  return changed;
}

/// The answer as it streams: each report carries its end, from `from` on.
export function mergeLive(was, l) {
  if (!l || typeof l.id !== "string") return null;
  const t = unpack(l.t), from = num(l.from), k = l.k === "think" ? "think" : "text";
  const old = was?.id === l.id && was.k === k ? was.text : "";
  const text = from === 0 ? t : from <= old.length ? old.slice(0, from) + t : `…${t}`;
  return { id: l.id, k, text, tool: str(l.tool) };
}

/// The rows on screen, in order.
export const rowsOf = (s) => [...s.rows.values()].filter((r) => r.n >= s.low).sort((a, b) => a.n - b.n);

/* ---- sending ---- */

/// The mod's boxHash (rows.ts): a text with its blanks aside.
export function boxHash(text) {
  let h = 0x811c9dc5, n = 0;
  for (const ch of String(text)) {
    if (/\s/.test(ch)) continue;
    h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0;
    n++;
  }
  return `${n}.${h.toString(16)}`;
}

/// What may be pasted into a prompt box: line breaks and tabs, and no other
/// control character — an ESC could close the paste and type what follows.
export const cleanPrompt = (text) => String(text ?? "").replace(/\r\n?/g, "\n")
  .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").replace(/\s+$/, "");

/// One paste; the Enter goes separately, once the mod has seen the text land.
export const asPaste = (text) => `\x1b[200~${text}\x1b[201~`;

/// Why a prompt wasn't sent, for the person.
export const WHY = {
  empty: "Write something first.",
  bang: "Commands with ! run from the terminal's own prompt.",
  dialog: "Claude Code has a dialog open in the terminal. Answer or close it first.",
  draft: "There is an unsent draft in the terminal's prompt box. Send or clear it there first.",
  shell: "The terminal's prompt is in shell mode (!). Leave it there first.",
  question: "Claude is waiting on the question above.",
  elsewhere: "Your text didn't reach Claude's prompt box, so nothing was sent. See what the terminal shows.",
  readonly: "This pane is read-only here.",
  gone: "The session didn't answer. See what the terminal shows.",
};

/// Whether the terminal is where to go for `why`.
export const inTerminal = (why) => !["empty", "question", "readonly"].includes(why);

/* ---- what waits on the person ---- */

/// What the session waits on, for the banner over the prompt box: null, or
/// `{ kind, text }`; kind "ask" (the chat's own question), "permission" (an
/// ask the notch's hook holds, `ask`), or "terminal" (only it can answer).
export function waitOf(r, ask, { notch = false } = {}) {
  if (!r) return null;
  if (r.ask) return { kind: "ask" };
  if (r.state !== "waiting") return null;
  if (r.waitingFor === "permission prompt") {
    if (ask) return { kind: "permission", ask };
    return {
      kind: "terminal",
      text: notch ? "Claude Code asks for a permission in the terminal."
        : "Claude Code asks for a permission in the terminal. With the notch and its permission prompts on in Settings, you can answer here.",
    };
  }
  if (r.waitingFor === "input needed") return { kind: "terminal", text: "Claude asks a question in the terminal." };
  return { kind: "terminal", text: "Claude Code has a dialog open in the terminal." };
}

/// The picks as the mod takes them ([[0],[1,2],"own words"]), or null while a
/// question has none. An act is one line of 200 characters at most.
export const OWN_MAX = 100;
export function answerJson(questions, picks) {
  const out = questions.map((q, i) => {
    const p = picks[i] ?? {};
    const own = str(p.own).replace(/\s+/g, " ").trim().slice(0, OWN_MAX);
    return own || [...(p.set ?? [])].sort((a, b) => a - b);
  });
  return out.every((x) => x.length > 0) ? JSON.stringify(out) : null;
}
export const ACT_MAX = 200;

/* ---- completion ---- */

/// What is being completed at `caret`: a slash command at the very start, or
/// an @file anywhere. `{ kind, query, from, to }` or null.
export function completing(text, caret) {
  const before = text.slice(0, caret);
  const slash = /^\/([\w:.-]*)$/.exec(before);
  if (slash) return { kind: "command", query: slash[1], from: 0, to: caret };
  const at = /(^|\s)@([^\s@]*)$/.exec(before);
  if (at && !at[2].startsWith("pane:")) return { kind: "file", query: at[2], from: caret - at[2].length - 1, to: caret };
  return null;
}

/// The commands for a query: names that start with it, then ones that hold it.
export function matchCommands(list, query, max = 8) {
  const q = query.toLowerCase();
  const starts = [], holds = [];
  for (const c of list ?? []) {
    const n = c.name.toLowerCase();
    if (n.startsWith(q)) starts.push(c);
    else if (q && n.includes(q)) holds.push(c);
  }
  return [...starts, ...holds].slice(0, max);
}

/// `text` with the completion `pick` put in place of what was typed.
export function complete(text, c, pick) {
  const word = `${c.kind === "command" ? "/" : "@"}${pick} `;
  return { text: text.slice(0, c.from) + word + text.slice(c.to).replace(/^ /, ""), caret: c.from + word.length };
}

/* ---- words ---- */

export function stateLine(r, now) {
  if (!r) return "Not connected";
  if (r.ask || r.state === "waiting") return "Waiting on you";
  if (r.state === "busy") {
    const s = r.turnAt ? Math.max(0, Math.floor((now - r.turnAt) / 1000)) : 0;
    return s < 1 ? "Working" : `Working · ${s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`}`;
  }
  return "Ready";
}
