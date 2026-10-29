// A Claude Code session log read as a transcript, and the full-text search
// over a project's logs — the pure half, pinned by ui/test/claudeLog.test.js.
// claudeLogView.js draws a transcript in the editor's preview pane
// (preview.js routes the files here); claudeLogSearch.js is the palette's
// "Search Claude Sessions" overlay.
//
// The CLI keeps one log per session at ~/.claude/projects/<slug>/<id>.jsonl,
// <slug> being the project's directory with every character but a letter or
// a digit turned into a dash. One JSON record per line: the user's prompts
// and the tool results (both `type: "user"`), the assistant's message
// streamed as one line per content block (`type: "assistant"`), and records
// of the CLI's own (titles, modes, snapshots, timings) between them.
//
// Read-only, and only ever read: the app opens these files with the plain
// file reads every other file uses (fs_read_text, fs_read_head, fs_list).
// Nothing here resumes, answers, stops or deletes a session
// (noAgentControl.test.js); a branch (#29) starts a new process of its own.

/// A log: a .jsonl anywhere under ~/.claude/projects (a subagent's log sits
/// in its session's directory).
export const isClaudeLog = (path) => /\/\.claude\/projects\/.+\.jsonl$/.test(String(path ?? ""));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/// The session's id, when the file is named after one (a subagent's log is
/// not, and is not a session `claude --resume` knows).
export function sessionIdOf(path) {
  const base = String(path ?? "").split("/").pop().replace(/\.jsonl$/, "");
  return UUID.test(base) ? base : null;
}

/// The directory under ~/.claude/projects the CLI files `cwd`'s sessions in.
export const projectSlug = (cwd) => String(cwd ?? "").replace(/[^A-Za-z0-9]/g, "-");

/// One line, at most `max` characters (an ellipsis past it).
const oneLine = (s, max) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/// What a tool call is about, as one line: the command it runs (its first
/// line, "…" when there is more), else the file, pattern, URL or query it
/// names, else its first string argument.
const TOOL_KEYS = ["command", "file_path", "notebook_path", "pattern", "url", "query", "path", "description", "prompt"];
export function toolLine(name, input) {
  const args = input && typeof input === "object" ? input : {};
  const key = TOOL_KEYS.find((k) => typeof args[k] === "string" && args[k].trim());
  let s = key ? args[key] : Object.values(args).find((v) => typeof v === "string" && v.trim()) ?? "";
  if (key === "command") {
    const lines = s.trim().split("\n");
    s = lines.length > 1 ? `${lines[0]} …` : lines[0];
  }
  return oneLine(s, 121);
}

/// What a user record's text says, as the user typed it — or null for text
/// the CLI wrote itself: a slash command's output and caveat, an IDE's
/// <system-reminder>. A slash command reads as "/name args".
function userText(raw) {
  let s = String(raw ?? "");
  if (/^\s*<local-command-/.test(s)) return null;
  const cmd = /<command-name>([\s\S]*?)<\/command-name>/.exec(s);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(s)?.[1]?.trim();
    return [cmd[1].trim(), args].filter(Boolean).join(" ");
  }
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  return s || null;
}

const INTERRUPTED = /^\[(Request interrupted[^\]]*)\]$/;

const resultError = (block) => block.is_error === true;

/// Parse a log's text into `{ sessionId, cwd, title, turns, skipped }`.
///
///   turns    `[{ n, role, at, blocks }]`, role "user" | "assistant" | "note"
///            (an interruption); blocks `{ kind: "text", text }` or
///            `{ kind: "tool", id, name, line, status }`, status "ok",
///            "error", or null while its result hasn't come
///   skipped  lines that are not JSON (a record cut off by a crash, say)
///
/// An assistant turn runs from the user's prompt to the next one: every
/// message the assistant streamed in between, its tool calls collapsed to a
/// line each and their results folded into the call (the results are user
/// records, but nobody typed them). Thinking, meta records, side chains (a
/// subagent's own thread) and the CLI's bookkeeping are left out.
export function parseClaudeLog(text) {
  const turns = [];
  const calls = new Map(); // tool_use id -> its block
  let skipped = 0;
  let sessionId = null;
  let cwd = null;
  let custom = null;
  let ai = null;
  const last = () => turns[turns.length - 1];
  const open = (role, at) => {
    const t = { n: turns.length, role, at: at ?? null, blocks: [] };
    turns.push(t);
    return t;
  };

  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (!r || typeof r !== "object" || Array.isArray(r)) continue;
    sessionId ??= typeof r.sessionId === "string" ? r.sessionId : null;
    if (r.type === "custom-title" && r.customTitle) custom = String(r.customTitle);
    if (r.type === "ai-title" && r.aiTitle) ai = String(r.aiTitle);
    if (r.type !== "user" && r.type !== "assistant") continue;
    if (r.isMeta || r.isSidechain) continue;
    cwd ??= typeof r.cwd === "string" ? r.cwd : null;
    const content = r.message?.content;

    if (r.type === "user") {
      const texts = [];
      if (typeof content === "string") texts.push(content);
      else if (Array.isArray(content)) {
        for (const b of content) {
          if (b?.type === "text") texts.push(b.text);
          else if (b?.type === "image") texts.push("[image]");
          else if (b?.type === "tool_result") {
            const call = calls.get(b.tool_use_id);
            if (call) call.status = resultError(b) ? "error" : "ok";
          }
        }
      }
      const said = texts.map(userText).filter(Boolean);
      if (!said.length) continue;
      const stop = said.length === 1 && INTERRUPTED.exec(said[0]);
      if (stop) {
        open("note", r.timestamp).blocks.push({ kind: "text", text: stop[1] });
        continue;
      }
      open("user", r.timestamp).blocks.push({ kind: "text", text: said.join("\n\n") });
      continue;
    }

    if (!Array.isArray(content)) continue;
    let turn = last()?.role === "assistant" ? last() : null;
    for (const b of content) {
      let block = null;
      if (b?.type === "text" && String(b.text ?? "").trim()) block = { kind: "text", text: String(b.text).trim() };
      else if (b?.type === "tool_use") {
        block = { kind: "tool", id: b.id ?? null, name: String(b.name ?? "tool"), line: toolLine(b.name, b.input), status: null };
        if (b.id) calls.set(b.id, block);
      }
      if (!block) continue;
      turn ??= open("assistant", r.timestamp);
      turn.blocks.push(block);
    }
  }

  const firstPrompt = turns.find((t) => t.role === "user");
  const title = custom ?? ai ?? (firstPrompt ? oneLine(turnText(firstPrompt), 80) : null);
  return { sessionId, cwd, title, turns, skipped };
}

/// A turn's prose: its text blocks, a blank line apart. Tool calls are not
/// part of it.
export const turnText = (turn) =>
  (turn?.blocks ?? []).filter((b) => b.kind === "text").map((b) => b.text).join("\n\n");

// --- search -------------------------------------------------------------------

/// The query's words, lowercased.
export const queryWords = (q) => String(q ?? "").toLowerCase().split(/\s+/).filter(Boolean);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/// A window of about `width` characters around the first match of any of
/// `words` in `text` (whitespace collapsed), "…" where it was cut, and
/// `marks`: `[start, end)` of every word inside it, in order.
export function snippetOf(text, words, width = 160) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  const re = words.length ? new RegExp(words.map(escapeRe).join("|"), "gi") : null;
  const first = re ? flat.search(re) : -1;
  let start = 0;
  let end = flat.length;
  if (flat.length > width) {
    start = Math.max(0, (first < 0 ? 0 : first) - Math.floor(width / 4));
    end = Math.min(flat.length, start + width);
    start = Math.max(0, end - width);
  }
  const head = start > 0 ? "…" : "";
  const out = head + flat.slice(start, end) + (end < flat.length ? "…" : "");
  const marks = [];
  if (re) {
    const body = flat.slice(start, end);
    for (const m of body.matchAll(re)) {
      if (m[0]) marks.push([m.index + head.length, m.index + head.length + m[0].length]);
    }
  }
  return { text: out, marks };
}

const lastAt = (log) => {
  for (let i = log.turns.length - 1; i >= 0; i--) if (log.turns[i].at) return log.turns[i].at;
  return "";
};

/// Every turn of `logs` (`[{ path, log }]`, log a parseClaudeLog result)
/// whose prose holds every word of `query`, in any order and any case. The
/// most recently active session first, its turns in order; at most `limit`.
/// Each hit: `{ path, sessionId, title, n, role, at, snippet }`.
export function searchLogs(logs, query, { limit = 200 } = {}) {
  const words = queryWords(query);
  if (!words.length) return [];
  const order = [...(logs ?? [])].sort((a, b) => lastAt(b.log).localeCompare(lastAt(a.log)));
  const hits = [];
  for (const { path, log } of order) {
    for (const turn of log.turns) {
      if (turn.role !== "user" && turn.role !== "assistant") continue;
      const text = turnText(turn);
      const lower = text.toLowerCase();
      if (!words.every((w) => lower.includes(w))) continue;
      hits.push({
        path,
        sessionId: sessionIdOf(path) ?? log.sessionId,
        title: log.title,
        n: turn.n,
        role: turn.role,
        at: turn.at,
        snippet: snippetOf(text, words),
      });
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}
