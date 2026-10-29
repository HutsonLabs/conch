// A Claude Code session log drawn as a conversation: preview.js's
// "transcript" view (the header's toggle flips it to the raw JSON, read-only
// too). The reading is claudeLog.js's (pure, bun-tested); this is the DOM.
//
// Read-only: the pane draws what the log says and offers nothing that writes
// it or reaches the session it records. The header's actions are the caller's.
import { div, el } from "./dom.js";
import { renderMarkdown } from "./markdown.js";
import { parseClaudeLog } from "./claudeLog.js";

/// Turns drawn before the first paint; the rest follow in slices of this
/// size, so a long session opens at once and fills in behind.
const SLICE = 60;

const WHO = { user: "you", assistant: "claude", note: "" };
const STATUS = { ok: "✓", error: "✗" };

/// "14:02" today, "Sep 30 14:02" before, or "".
function when(at, now = new Date()) {
  const d = at ? new Date(at) : null;
  if (!d || Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return time;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

function turnEl(turn) {
  const box = div(`clog-turn clog-${turn.role}`);
  box.dataset.n = String(turn.n);
  if (turn.role === "note") {
    box.textContent = turn.blocks[0]?.text ?? "";
    return box;
  }
  const head = div("clog-who");
  head.append(el("span", "clog-name", WHO[turn.role]), el("span", "clog-when", when(turn.at)));
  box.appendChild(head);
  for (const b of turn.blocks) {
    if (b.kind === "tool") {
      // One line per call: its name, what it was about, how it came out.
      const row = div(`clog-tool${b.status === "error" ? " clog-tool-err" : ""}`);
      row.append(el("span", "clog-tool-name", b.name), el("span", "clog-tool-line", b.line));
      if (b.status) row.appendChild(el("span", "clog-tool-status", STATUS[b.status]));
      row.title = `${b.name} ${b.line}`.trim();
      box.appendChild(row);
    } else {
      // The same (XSS-safe) renderer the markdown preview and notebooks use.
      const text = div("clog-text msg");
      renderMarkdown(text, b.text);
      box.appendChild(text);
    }
  }
  return box;
}

/// Draw `text` (a log's contents) into `host`. `turn` scrolls to that turn
/// once it is drawn; `truncated` says the read stopped short of the end.
/// `onReady({ reveal })` hands back a way to move to another turn later (a
/// second search hit in the same log). Returns a teardown.
export function renderClaudeLog(host, text, { turn = null, truncated = null, onReady } = {}) {
  const log = parseClaudeLog(text);
  const doc = div("clog");
  const head = div("clog-head");
  head.appendChild(el("div", "clog-title", log.title ?? "Claude session"));
  const facts = [`${log.turns.length} turn${log.turns.length === 1 ? "" : "s"}`];
  if (log.cwd) facts.push(log.cwd);
  if (log.skipped) facts.push(`${log.skipped} unreadable line${log.skipped === 1 ? "" : "s"} skipped`);
  head.appendChild(el("div", "clog-facts", facts.join(" · ")));
  if (truncated) head.appendChild(div("preview-note", truncated));
  doc.appendChild(head);
  if (!log.turns.length) doc.appendChild(div("preview-note", "Nothing was said in this session."));
  host.appendChild(doc);

  let drawn = 0;
  let timer = null;
  const drawTo = (n) => {
    const frag = document.createDocumentFragment();
    for (; drawn < Math.min(n, log.turns.length); drawn++) frag.appendChild(turnEl(log.turns[drawn]));
    doc.appendChild(frag);
  };
  const reveal = (n) => {
    if (n == null || n < 0 || n >= log.turns.length) return;
    drawTo(n + 1);
    const t = doc.querySelector(`.clog-turn[data-n="${n}"]`);
    if (!t) return;
    for (const old of doc.querySelectorAll(".clog-hit")) old.classList.remove("clog-hit");
    t.classList.add("clog-hit");
    t.scrollIntoView({ block: "start" });
  };
  const more = () => {
    timer = null;
    drawTo(drawn + SLICE);
    if (drawn < log.turns.length) timer = setTimeout(more, 0);
  };
  drawTo(Math.max(SLICE, (turn ?? -1) + 1));
  // After layout, or the scroll lands on a half-built page.
  if (turn != null) requestAnimationFrame(() => reveal(turn));
  if (drawn < log.turns.length) timer = setTimeout(more, 0);
  onReady?.({ reveal, log });
  return () => {
    clearTimeout(timer);
    doc.remove();
  };
}
