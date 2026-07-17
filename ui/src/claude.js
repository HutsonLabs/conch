// Claude Code chat panel. Renders the CLI's stream-json NDJSON events.
// Protocol reference: `claude -p --input-format stream-json --output-format
// stream-json --include-partial-messages --verbose`.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

const log = document.getElementById("chat-log");
const input = document.getElementById("chat-input");
const sendBtn = document.getElementById("chat-send");
const statusEl = document.getElementById("chat-status");
const permMode = document.getElementById("perm-mode");
const newBtn = document.getElementById("chat-new");

let started = false;
let busy = false;
let sessionId = null;
// Streaming state for the in-flight assistant message.
let liveMsg = null; // container div for the current assistant turn
let liveBlocks = {}; // content_block index -> {el, kind, text}
const toolRuns = new Map(); // tool_use_id -> run element (for result wiring)

function makeToolRun(toolUseId, name) {
  const run = div("tool-run");
  const row = div("trow");
  row.appendChild(div("dot"));
  const tname = document.createElement("span");
  tname.className = "tname";
  tname.textContent = name ?? "tool";
  row.appendChild(tname);
  const summary = document.createElement("span");
  summary.className = "tsummary";
  row.appendChild(summary);
  const result = div("tresult");
  run.appendChild(row);
  run.appendChild(result);
  row.addEventListener("click", () => {
    if (result.textContent) run.classList.toggle("expanded");
  });
  if (toolUseId) toolRuns.set(toolUseId, run);
  return { run, summary, result };
}

function attachToolResult(toolUseId, content, isError) {
  const run = toolRuns.get(toolUseId);
  if (!run) return;
  run.classList.add(isError ? "error" : "done");
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    text = content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
  }
  run.querySelector(".tresult").textContent = text.slice(0, 4000);
}

function setStatus(text, cls = "") {
  statusEl.textContent = text;
  statusEl.className = cls;
}

function setBusy(b) {
  busy = b;
  sendBtn.disabled = b;
  setStatus(b ? "working…" : "ready", b ? "" : "ok");
}

function scrolledToBottom() {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
}

function append(el) {
  const stick = scrolledToBottom();
  log.appendChild(el);
  if (stick) log.scrollTop = log.scrollHeight;
}

function div(cls, text) {
  const d = document.createElement("div");
  d.className = cls;
  if (text != null) d.textContent = text;
  return d;
}

// Safe markdown renderer. All text lands in the DOM via textContent /
// createTextNode, so no HTML injection. Supports fenced code blocks,
// headings, lists, blockquotes, hr, paragraphs, and inline code / bold /
// italic / strikethrough / links.
const INLINE_RE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(\*[^*\n]+\*)|(_[^_\n]+_)|(~~[^~\n]+~~)|(\[[^\]\n]+\]\((?:https?:\/\/|#)[^)\s]*\))/g;

function renderInline(parent, text) {
  // Local regex instance: renderInline recurses for nested emphasis, and a
  // shared global regex's lastIndex would be clobbered by the inner call.
  const re = new RegExp(INLINE_RE.source, "g");
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) {
      parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    }
    const tok = m[0];
    let el;
    if (m[1]) {
      el = document.createElement("code");
      el.textContent = tok.slice(1, -1);
    } else if (m[2] || m[3]) {
      el = document.createElement("strong");
      renderInline(el, tok.slice(2, -2));
    } else if (m[4] || m[5]) {
      el = document.createElement("em");
      renderInline(el, tok.slice(1, -1));
    } else if (m[6]) {
      el = document.createElement("del");
      renderInline(el, tok.slice(2, -2));
    } else {
      el = document.createElement("a");
      const split = tok.lastIndexOf("](");
      el.textContent = tok.slice(1, split);
      el.href = tok.slice(split + 2, -1);
      el.target = "_blank";
      el.rel = "noopener noreferrer";
    }
    parent.appendChild(el);
    last = re.lastIndex;
  }
  if (last < text.length) {
    parent.appendChild(document.createTextNode(text.slice(last)));
  }
}

function renderProse(container, prose) {
  const lines = prose.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      const h = document.createElement("h" + m[1].length);
      renderInline(h, m[2]);
      container.appendChild(h);
      i++;
    } else if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      container.appendChild(document.createElement("hr"));
      i++;
    } else if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const list = document.createElement(ordered ? "ol" : "ul");
      while (i < lines.length && /^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i])) {
        const li = document.createElement("li");
        let item = lines[i].replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "");
        // Continuation lines (indented, not a new bullet) belong to this item.
        while (
          i + 1 < lines.length &&
          /^\s+\S/.test(lines[i + 1]) &&
          !/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i + 1])
        ) {
          item += " " + lines[++i].trim();
        }
        renderInline(li, item);
        list.appendChild(li);
        i++;
      }
      container.appendChild(list);
    } else if (/^\s*>\s?/.test(line)) {
      const bq = document.createElement("blockquote");
      const quoted = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoted.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      renderProse(bq, quoted.join("\n"));
      container.appendChild(bq);
    } else {
      const p = document.createElement("p");
      const para = [line];
      while (
        i + 1 < lines.length &&
        lines[i + 1].trim() &&
        !/^(#{1,6}\s|\s*(?:[-*+]|\d+[.)])\s+|\s*>)/.test(lines[i + 1])
      ) {
        para.push(lines[++i]);
      }
      renderInline(p, para.join("\n"));
      container.appendChild(p);
      i++;
    }
  }
}

function renderMarkdown(container, text) {
  container.textContent = "";
  const parts = text.split(/```(\w*)\n?/);
  // Every fence (open or close) produces one lang capture at odd indices, so
  // even indices alternate prose, code, prose, code, ...
  for (let i = 0; i < parts.length; i += 2) {
    if ((i / 2) % 2 === 1) {
      const pre = document.createElement("pre");
      pre.textContent = parts[i].replace(/\n$/, "");
      container.appendChild(pre);
    } else if (parts[i]) {
      renderProse(container, parts[i]);
    }
  }
}

function toolSummary(name, inp) {
  if (!inp) return name;
  const hint =
    inp.command ?? inp.file_path ?? inp.path ?? inp.pattern ?? inp.url ??
    inp.description ?? "";
  return String(hint).slice(0, 120);
}

function ensureLiveMsg() {
  if (!liveMsg) {
    liveMsg = div("msg assistant");
    append(liveMsg);
  }
  return liveMsg;
}

function handleStreamEvent(ev) {
  // Only main-session token stream (subagent deltas aren't forwarded anyway).
  const e = ev.event;
  if (!e) return;
  if (e.type === "content_block_start") {
    const cb = e.content_block ?? {};
    const parent = ensureLiveMsg();
    if (cb.type === "text") {
      const el = div("text-block");
      parent.appendChild(el);
      liveBlocks[e.index] = { el, kind: "text", text: "" };
    } else if (cb.type === "thinking") {
      const el = div("thinking");
      parent.appendChild(el);
      liveBlocks[e.index] = { el, kind: "thinking", text: "" };
    } else if (cb.type === "tool_use") {
      const { run, summary } = makeToolRun(cb.id, cb.name);
      parent.appendChild(run);
      liveBlocks[e.index] = { el: summary, kind: "tool_use", name: cb.name, json: "" };
    }
  } else if (e.type === "content_block_delta") {
    const b = liveBlocks[e.index];
    if (!b) return;
    const stick = scrolledToBottom();
    if (e.delta?.type === "text_delta" && (b.kind === "text" || b.kind === "thinking")) {
      b.text += e.delta.text;
      if (b.kind === "text") renderMarkdown(b.el, b.text);
      else b.el.textContent = b.text;
    } else if (e.delta?.type === "thinking_delta" && b.kind === "thinking") {
      b.text += e.delta.thinking ?? "";
      b.el.textContent = b.text;
    } else if (e.delta?.type === "input_json_delta" && b.kind === "tool_use") {
      b.json += e.delta.partial_json ?? "";
      try {
        b.el.textContent = toolSummary(b.name, JSON.parse(b.json));
      } catch {
        // JSON still partial; keep placeholder.
      }
    }
    if (stick) log.scrollTop = log.scrollHeight;
  } else if (e.type === "message_stop") {
    liveMsg = null;
    liveBlocks = {};
  }
}

// Fallback renderer for complete messages (subagent turns, or if partial
// streaming missed something). Main-session turns are already rendered from
// stream_events, so only render assistant messages from subagents here.
function handleAssistant(m) {
  if (m.parent_tool_use_id == null) return; // main session: streamed live
  for (const block of m.message?.content ?? []) {
    if (block.type === "tool_use") {
      const el = div("tool-chip");
      const n = document.createElement("span");
      n.className = "tname";
      n.textContent = "↳ " + block.name;
      el.appendChild(n);
      el.appendChild(document.createTextNode(" " + toolSummary(block.name, block.input)));
      append(el);
    }
  }
}

function handleMessage(raw) {
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  switch (m.type) {
    case "system":
      if (m.subtype === "init") {
        sessionId = m.session_id;
        append(div("sys-line",
          `session ${m.session_id?.slice(0, 8)} · ${m.model} · ${m.cwd} · ${m.permissionMode}`));
        setBusy(busy); // refresh status text
      } else if (m.subtype === "compact_boundary") {
        append(div("sys-line", "— history compacted —"));
      }
      break;
    case "stream_event":
      handleStreamEvent(m);
      break;
    case "assistant":
      handleAssistant(m);
      break;
    case "user":
      // Tool results come back as user messages; wire them to their runs.
      for (const block of m.message?.content ?? []) {
        if (block?.type === "tool_result") {
          attachToolResult(block.tool_use_id, block.content, block.is_error === true);
        }
      }
      break;
    case "result": {
      liveMsg = null;
      liveBlocks = {};
      setBusy(false);
      const cost = m.total_cost_usd != null ? ` · $${m.total_cost_usd.toFixed(4)}` : "";
      const secs = (m.duration_ms / 1000).toFixed(1);
      if (m.is_error) {
        append(div("err-line", m.result || m.subtype || "error"));
      }
      append(div("result-line", `${m.subtype} · ${secs}s · ${m.num_turns} turns${cost}`));
      break;
    }
  }
}

async function ensureSession() {
  if (started) return;
  await invoke("claude_start", {
    cwd: null,
    permissionMode: permMode.value,
    resume: null,
  });
  started = true;
  setStatus("starting…");
}

// The last resume attempt, so we can auto-retry with --fork-session when the
// CLI refuses to attach to a session that's still running (background agent).
let lastResume = null;

async function resumeSession(id, cwd, fork = false) {
  await invoke("claude_stop").catch(() => {});
  log.textContent = "";
  liveMsg = null;
  liveBlocks = {};
  lastResume = fork ? null : { id, cwd };
  append(div("sys-line", fork ? `forking ${id.slice(0, 8)}…` : `resuming ${id.slice(0, 8)}…`));
  await invoke("claude_start", {
    cwd: cwd ?? null,
    permissionMode: permMode.value,
    resume: id,
    fork,
  });
  started = true;
  setBusy(false);
  setStatus(fork ? "forked" : "resumed", "ok");
}

// --- Sessions drawer: recent sessions from ~/.claude/projects + other
// running claude processes ---
const drawer = document.getElementById("sessions-drawer");

function age(mtime) {
  const s = Date.now() / 1000 - mtime;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

async function openDrawer() {
  drawer.textContent = "loading…";
  drawer.classList.add("open");
  const [sessions, procs] = await Promise.all([
    invoke("sessions_list").catch(() => []),
    invoke("claude_processes").catch(() => []),
  ]);
  drawer.textContent = "";
  if (procs.length) {
    drawer.appendChild(div("drawer-section", "running claude processes"));
    for (const p of procs) {
      drawer.appendChild(div("proc-item", `${p.pid}  ${p.command}`));
    }
  }
  drawer.appendChild(div("drawer-section", "recent sessions — click to resume"));
  if (!sessions.length) drawer.appendChild(div("proc-item", "none found"));
  for (const s of sessions) {
    const item = div("session-item");
    item.appendChild(div("stitle", s.title));
    item.appendChild(
      div("smeta", `${(s.cwd ?? "").replace(/^\/Users\/[^/]+/, "~")} · ${age(s.mtime)}`)
    );
    item.addEventListener("click", async () => {
      drawer.classList.remove("open");
      try {
        await resumeSession(s.id, s.cwd);
      } catch (err) {
        append(div("err-line", String(err)));
      }
    });
    drawer.appendChild(item);
  }
}

async function send() {
  const text = input.value.trim();
  if (!text || busy) return;
  input.value = "";
  input.style.height = "auto";
  try {
    await ensureSession();
    append(div("msg user", text));
    setBusy(true);
    await invoke("claude_send", { text });
  } catch (err) {
    append(div("err-line", String(err)));
    setStatus("error", "err");
  }
}

export function initClaudePanel() {
  listen("claude://message", (e) => handleMessage(e.payload));
  listen("claude://stderr", (e) => {
    const text = String(e.payload);
    // A session that's still live (e.g. a background agent) can't be
    // attached twice — branch a copy instead, as the CLI suggests.
    if (text.includes("currently running as a background agent") && lastResume) {
      const { id, cwd } = lastResume;
      lastResume = null;
      append(div("sys-line", "session is live elsewhere — branching a copy"));
      resumeSession(id, cwd, true).catch((err) => append(div("err-line", String(err))));
      return;
    }
    // Surface CLI errors (e.g. not logged in) but skip noisy debug lines.
    if (text.trim()) append(div("err-line", text));
  });
  listen("claude://exit", () => {
    started = false;
    setBusy(false);
    setStatus("exited", "err");
  });

  sendBtn.addEventListener("click", send);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  input.addEventListener("input", () => {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 140) + "px";
  });
  document.getElementById("sessions-btn").addEventListener("click", () => {
    if (drawer.classList.contains("open")) drawer.classList.remove("open");
    else openDrawer();
  });
  newBtn.addEventListener("click", async () => {
    drawer.classList.remove("open");
    await invoke("claude_stop").catch(() => {});
    started = false;
    sessionId = null;
    liveMsg = null;
    liveBlocks = {};
    log.textContent = "";
    setBusy(false);
    setStatus("idle");
  });
}
