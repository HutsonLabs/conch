// Claude Code chat panel. Renders the CLI's stream-json NDJSON events.
// Protocol reference: `claude -p --input-format stream-json --output-format
// stream-json --include-partial-messages --verbose`.
//
// The panel is bound to the active anchor: each anchored workspace has its own
// conversation (session, log DOM, busy/streaming state), kept alive when you
// switch away. Backend events are tagged with an anchor id and routed to the
// matching conversation; the active one is mounted in the visible log, the rest
// accumulate off-screen. Sessions without an anchor use the "__global__" key.
import { invoke, listen } from "./tauri.js";
import { renderDiff, isEditTool } from "./diff.js";
import { claudeEdited } from "./editor.js";
import { setSessionUsage } from "./usage.js";
import {
  activePath,
  onAnchorChange,
  updateAnchor,
  setAnchorBadge,
  setAnchorActivity,
  anchorName,
  activeRepoAnchor,
  addChildAnchor,
} from "./anchors.js";
import { notifyBell } from "./titlebar.js";
import { showMenu } from "./menu.js";
import { getUiState, saveUiState } from "./uistate.js";

const log = document.getElementById("chat-log");
const input = document.getElementById("chat-input");
const attachEl = document.getElementById("chat-attachments");
const sendBtn = document.getElementById("chat-send");
const statusEl = document.getElementById("chat-status");
const permMode = document.getElementById("perm-mode");
const inputBox = document.getElementById("chat-input-box");

// The composer border tints to match the selected permission mode
// (see the #chat-input-box[data-perm] rules in index.html).
function syncPermTint() {
  inputBox.dataset.perm = permMode.value;
}
permMode.addEventListener("change", syncPermTint);

// The user's default permission mode for new conversations, set via the ✓
// button in the permission menu. Note "default" is itself a mode name (ask).
function permDefault() {
  const v = getUiState().permDefault;
  return [...permMode.options].some((o) => o.value === v) ? v : "default";
}
permMode.value = permDefault();
syncPermTint();

// The permission select is hidden; this icon button opens its options as a
// popup menu (same pattern as the model chip). The selected mode is the
// highlighted row; the ✓ on the right marks (and sets) the default.
const permBtn = document.getElementById("perm-btn");
permBtn.addEventListener("click", (ev) => {
  ev.stopPropagation();
  const r = permBtn.getBoundingClientRect();
  showMenu(r.left, r.bottom + 4, [...permMode.options].map((o) => ({
    label: o.textContent,
    selected: o.value === permMode.value,
    check: {
      on: o.value === permDefault(),
      title: "Set as default for new conversations",
      run: () => saveUiState({ permDefault: o.value }),
    },
    run: () => {
      permMode.value = o.value;
      syncPermTint();
    },
  })));
});
const effortPick = document.getElementById("effort-pick");

// The effort select is hidden; this icon button (antenna bars) opens its
// options as a popup menu and mirrors the selected level.
const effortBtn = document.getElementById("effort-btn");
function syncEffortIcon() {
  // An unknown/empty value would match no option (and no icon rule), leaving
  // the button invisible — snap back to the default level instead.
  if (!effortPick.value) effortPick.value = "medium";
  effortBtn.dataset.effort = effortPick.value;
  effortBtn.title = `Reasoning effort: ${effortPick.value} (applies to next session)`;
}
syncEffortIcon();
effortBtn.addEventListener("click", (ev) => {
  ev.stopPropagation();
  const r = effortBtn.getBoundingClientRect();
  showMenu(r.left, r.bottom + 4, [...effortPick.options].map((o) => ({
    label: (o.value === effortPick.value ? "✓ " : "  ") + o.textContent,
    run: () => {
      effortPick.value = o.value;
      syncEffortIcon();
    },
  })));
});
// "+" opens the add-content menu (upload / file context); "/" pops the full
// command list — the same pair of composer buttons as the VS extension. (The
// extension's "Browse the web" entry needs its Chrome MCP bridge, so it's
// omitted here.)
const plusBtn = document.getElementById("chat-plus");
const slashBtn = document.getElementById("chat-slash");
const fileInput = document.getElementById("chat-file-input");
fileInput.addEventListener("change", () => {
  for (const f of fileInput.files) addImageFile(f);
  fileInput.value = "";
  input.focus();
});
plusBtn.addEventListener("click", (ev) => {
  ev.stopPropagation();
  const r = plusBtn.getBoundingClientRect();
  showMenu(r.left, r.bottom + 4, [
    { label: "Upload from computer…", run: () => fileInput.click() },
    {
      label: "Add file context (@)",
      run: () => {
        const at = input.selectionStart ?? input.value.length;
        insertAt(at, at, (input.value && !/\s$|^$/.test(input.value.slice(0, at)) ? " @" : "@"));
        updatePop();
      },
    },
  ]);
});
slashBtn.addEventListener("click", (ev) => {
  ev.stopPropagation();
  input.value = "/";
  input.focus();
  input.setSelectionRange(1, 1);
  sizeInput();
  updatePop();
});
const newBtn = document.getElementById("chat-new");
const bgBtn = document.getElementById("chat-bg");
const modelEl = document.getElementById("chat-model");
const cwdEl = document.getElementById("chat-cwd");

// Model picker lives on the #chat-model chip (the footer dropdown is gone).
// "" = let the CLI decide, mirrored per conversation via conv.modelVal.
const MODELS = ["", "opus", "sonnet", "haiku", "fable"];
let modelVal = "";

function pickModel(v) {
  modelVal = v;
  if (current) {
    current.modelVal = v;
    renderHeader(current);
  }
}

modelEl.addEventListener("click", (ev) => {
  // Don't let this click bubble to the window listener that closes menus.
  ev.stopPropagation();
  const r = modelEl.getBoundingClientRect();
  showMenu(r.left, r.bottom + 4, MODELS.map((m) => ({
    label: (m === modelVal ? "✓ " : "  ") + (m || "default"),
    run: () => pickModel(m),
  })));
});

const GLOBAL_KEY = "__global__";

// One conversation per anchor. `current` is the one bound to the active anchor
// and mounted in #chat-log.
const convs = new Map(); // key -> conv
let current = null;

function makeConv(key, anchorId, cwd) {
  return {
    key,
    anchorId, // null for the global (anchorless) conversation
    logEl: div("chat-conv"),
    started: false,
    busy: false,
    gen: null, // spawn generation, to ignore a replaced session's stale exit
    sessionId: null,
    projectCwd: cwd ?? null, // for @-file search + welcome/header
    model: null,
    permModeVal: permDefault(),
    // Picker selections, remembered per conversation. "" = let the CLI decide
    // (effort defaults to medium rather than unset).
    modelVal: "",
    effortVal: "medium",
    contextPct: null, // context-window fill, from the last assistant usage report
    liveMsg: null, // container div for the in-flight assistant turn
    liveBlocks: {}, // content_block index -> {el, kind, text}
    toolRuns: new Map(), // tool_use_id -> run element
    permCards: new Map(), // request_id -> card element
    lastResume: null, // last resume attempt (for fork-on-conflict retry)
    queue: [], // messages typed while busy: {text, images, row, tag}
    history: [], // prompts sent (plus replayed transcript prompts), oldest first
    histIdx: -1, // -1 = not browsing history; otherwise index into history
    draft: "", // composer text stashed when history browsing starts
    reqCounter: 0,
    busyStart: 0,
    currentAction: "",
    resumeAttempted: false,
    scrollTop: 0,
    status: { text: "idle", cls: "" },
  };
}

const nextReqId = (conv) => `req_${++conv.reqCounter}_${conv.sessionId ?? conv.key}`;

// --- Per-anchor alert badges + OS notifications ---
// Badge states are surfaced on the anchor chip; needs-input / done / error also
// fire an OS notification whenever the user isn't actually looking at that
// conversation — either it's a background anchor, or it's the active one but the
// app window is unfocused (they alt-tabbed away). Anchorless (__global__)
// conversations have no chip.

let notifyGranted = false;
// Whether the app window currently has focus. When it doesn't, even the active
// conversation's completions are "background" for notification purposes.
let appFocused = typeof document !== "undefined" ? document.hasFocus() : true;

// True when the user isn't watching this conversation right now, so its
// completion / permission prompt warrants an OS notification.
function isBackground(conv) {
  return conv !== current || !appFocused;
}

async function initNotifications() {
  const n = window.__TAURI__?.notification;
  if (!n) return;
  try {
    notifyGranted = await n.isPermissionGranted();
    if (!notifyGranted) notifyGranted = (await n.requestPermission()) === "granted";
  } catch {
    // notifications unavailable; badges still work
  }
}

function osNotify(title, body) {
  if (!notifyGranted) return;
  try {
    window.__TAURI__.notification.sendNotification({ title, body });
  } catch {
    // best-effort
  }
}

// Every OS notification also lands on the titlebar bell, where it stays until
// the user clicks it (or views that anchor's conversation).
function notify(conv, title, body) {
  osNotify(title, body);
  notifyBell(conv.anchorId, title, body);
}

function badge(conv, state) {
  if (conv.anchorId) setAnchorBadge(conv.anchorId, state);
}

// Live-activity label on the anchor chip (the running tool/action), so a
// background agent's current step is visible without switching to it.
function activityLabel(conv, text) {
  if (conv.anchorId) setAnchorActivity(conv.anchorId, text);
}

// --- Small DOM helpers (stateless) ---

function div(cls, text) {
  const d = document.createElement("div");
  d.className = cls;
  if (text != null) d.textContent = text;
  return d;
}

function scrolledToBottom() {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
}

function append(conv, el) {
  const stick = conv === current && scrolledToBottom();
  conv.logEl.appendChild(el);
  if (stick) log.scrollTop = log.scrollHeight;
}

function makeToolRun(conv, toolUseId, name) {
  const run = div("tool-run running");
  const row = div("trow");
  row.appendChild(div("dot"));
  const tname = document.createElement("span");
  tname.className = "tname";
  tname.textContent = name ?? "tool";
  row.appendChild(tname);
  const summary = document.createElement("span");
  summary.className = "tsummary";
  row.appendChild(summary);
  row.appendChild(div("tcaret", "▸"));
  const result = div("tresult");
  run.appendChild(row);
  run.appendChild(result);
  row.addEventListener("click", () => {
    if (result.textContent || result.childElementCount) run.classList.toggle("expanded");
  });
  if (toolUseId) conv.toolRuns.set(toolUseId, run);
  return { run, summary, result };
}

// First non-empty line of the text an edit tool wrote — enough for the editor
// to locate the changed region after it reloads the file.
function editHint(name, inp) {
  const s =
    name === "Write" ? inp.content
    : name === "NotebookEdit" ? inp.new_source
    : name === "MultiEdit" ? inp.edits?.[0]?.new_string
    : inp.new_string;
  const line = String(s ?? "").split("\n").find((l) => l.trim());
  return line ? line.slice(0, 200) : "";
}

function attachToolResult(conv, toolUseId, content, isError) {
  const run = conv.toolRuns.get(toolUseId);
  if (!run) return;
  run.classList.remove("running");
  run.classList.add(isError ? "error" : "done");
  // The edit is on disk now — refresh/follow it in the editor pane. Only the
  // watched conversation may switch the open file; others just refresh.
  if (!isError && run.dataset.path) {
    claudeEdited(run.dataset.path, run.dataset.hint || null, conv === current)
      .catch(() => {});
  }
  // Keep rich renderings (diffs, todo checklists) on success; only overwrite
  // them with the raw result text on error.
  if ((run.dataset.diff || run.dataset.rich) && !isError) return;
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

// --- Status bar + activity indicator (reflects `current` only) ---

function applyStatusBar() {
  const st = current?.status;
  if (!st) {
    statusEl.className = "";
    statusEl.textContent = "idle";
    return;
  }
  if (st.working) {
    const secs = Math.max(0, Math.round((Date.now() - current.busyStart) / 1000));
    statusEl.className = "working";
    statusEl.textContent = "";
    statusEl.appendChild(div("spinner"));
    statusEl.appendChild(
      document.createTextNode(`${current.currentAction || "working"} · ${secs}s`)
    );
    statusEl.appendChild(div("hint", "esc to stop"));
  } else {
    statusEl.className = st.cls || "";
    statusEl.textContent = st.text ?? "";
  }
}

function setStatus(conv, text, cls = "") {
  conv.status = { text, cls, working: false };
  if (conv === current) applyStatusBar();
}

function refreshSendButton() {
  if (current?.busy) {
    sendBtn.textContent = "Stop";
    sendBtn.classList.add("stop");
  } else {
    sendBtn.textContent = "Send";
    sendBtn.classList.remove("stop");
  }
  sendBtn.disabled = false;
}

function setBusy(conv, b) {
  conv.busy = b;
  if (b) {
    conv.busyStart = Date.now();
    conv.status = { working: true };
    badge(conv, "working");
    activityLabel(conv, conv.currentAction || "working");
  } else {
    conv.currentAction = "";
    conv.status = { text: "ready", cls: "ok" };
    activityLabel(conv, null);
  }
  if (conv === current) {
    applyStatusBar();
    refreshSendButton();
  }
}

// Interrupt the in-flight turn via the stream-json control protocol.
async function interrupt(conv) {
  if (!conv.started) return;
  setStatus(conv, "interrupting…");
  try {
    await invoke("claude_control", {
      anchorId: conv.key,
      msg: {
        type: "control_request",
        request_id: nextReqId(conv),
        request: { subtype: "interrupt" },
      },
    });
  } catch (err) {
    append(conv, div("err-line", String(err)));
  }
}

// --- Safe markdown renderer (stateless) ---
// All text lands in the DOM via textContent / createTextNode, so no HTML
// injection. Supports fenced code blocks, headings, lists, blockquotes, hr,
// paragraphs, and inline code / bold / italic / strikethrough / links.
const INLINE_RE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(\*[^*\n]+\*)|(_[^_\n]+_)|(~~[^~\n]+~~)|(\[[^\]\n]+\]\((?:https?:\/\/|#)[^)\s]*\))/g;

function renderInline(parent, text) {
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

// Split one GFM table row into trimmed cells, honoring escaped \| and dropping
// the empty cells produced by surrounding pipes.
function splitTableRow(line) {
  const cells = [];
  let cur = "";
  for (let k = 0; k < line.length; k++) {
    const c = line[k];
    if (c === "\\" && line[k + 1] === "|") {
      cur += "|";
      k++;
    } else if (c === "|") {
      cells.push(cur);
      cur = "";
    } else {
      cur += c;
    }
  }
  cells.push(cur);
  if (cells.length && cells[0].trim() === "") cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

// A GFM delimiter row: every cell is dashes with optional leading/trailing colon
// (e.g. `|---|:--:|`). This is what distinguishes a table from a stray `|` line.
function isTableDelimiter(line) {
  if (!line || !line.includes("|")) return false;
  const cells = splitTableRow(line.trim());
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

function renderProse(container, prose) {
  const lines = prose.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      isTableDelimiter(lines[i + 1])
    ) {
      const header = splitTableRow(line.trim());
      const aligns = splitTableRow(lines[i + 1].trim()).map((c) => {
        const l = c.startsWith(":");
        const r = c.endsWith(":");
        return l && r ? "center" : r ? "right" : l ? "left" : "";
      });
      i += 2;
      // Collect the body first so the column count can account for ragged rows
      // (GFM truncates to the header width; a row that's *wider* than the header
      // would silently lose cells, so widen the table instead and pad the header).
      const rows = [];
      // Body rows run until a blank line or a line with no pipe.
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i].trim()));
        i++;
      }
      const cols = Math.max(header.length, ...rows.map((r) => r.length));

      const table = document.createElement("table");
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      for (let ci = 0; ci < cols; ci++) {
        const th = document.createElement("th");
        if (aligns[ci]) th.style.textAlign = aligns[ci];
        renderInline(th, header[ci] ?? "");
        htr.appendChild(th);
      }
      thead.appendChild(htr);
      table.appendChild(thead);
      const tbody = document.createElement("tbody");
      for (const cells of rows) {
        const tr = document.createElement("tr");
        for (let ci = 0; ci < cols; ci++) {
          const td = document.createElement("td");
          if (aligns[ci]) td.style.textAlign = aligns[ci];
          renderInline(td, cells[ci] ?? "");
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      // The wrapper owns the border/scroll so the table can size its own columns.
      const wrap = document.createElement("div");
      wrap.className = "table-wrap";
      wrap.appendChild(table);
      container.appendChild(wrap);
    } else if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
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

// A streaming message re-renders from scratch on every delta, so a table
// arriving line by line first parses as a paragraph (header row alone), then
// flips to a table once the delimiter row lands — a visible shape change
// mid-stream, and a half-drawn table while rows trickle in. Hold back the
// trailing pipe-lines until they're confirmed as a table, and drop the
// in-flight partial line. Only used while streaming; the final render sees
// the whole text.
// Distinguishes a table row from a sentence that merely contains a pipe. Only
// leading-pipe or multi-pipe lines count, so ordinary prose ("use A | B") is
// never withheld mid-stream.
function looksLikeTableRow(line) {
  const t = line.trim();
  if (!t) return false;
  return t.startsWith("|") || (t.match(/\|/g) ?? []).length >= 2;
}

function trimStreamingTail(text) {
  const lines = text.split("\n");
  let cut = lines.length;
  if (text.endsWith("\n")) {
    // split() leaves an empty element past the terminating newline; it would
    // otherwise stop the walk-back below before it reaches the table.
    cut--;
  } else if (looksLikeTableRow(lines[cut - 1])) {
    // An unterminated final line would render as a half-formed row.
    cut--;
  }
  // Walk back over the trailing run of table-ish lines.
  let start = cut;
  while (start > 0 && looksLikeTableRow(lines[start - 1])) start--;
  // No delimiter row in that run yet → it isn't a table (yet). Withhold it
  // rather than flashing it as prose.
  if (start < cut && !lines.slice(start, cut).some(isTableDelimiter)) cut = start;
  return lines.slice(0, cut).join("\n");
}

function renderMarkdown(container, text, streaming = false) {
  container.textContent = "";
  if (streaming) text = trimStreamingTail(text);
  const parts = text.split(/```(\w*)\n?/);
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

// TodoWrite renders as a live checklist (the VS Code extension's todo card),
// re-drawn from the full todos array on every parseable input delta.
function renderTodos(container, todos) {
  container.textContent = "";
  const list = div("todo-list");
  for (const t of todos) {
    const item = div("todo-item " + (t.status ?? "pending"));
    const mark = div("todo-mark");
    if (t.status === "completed") mark.innerHTML = CHECK_SVG;
    item.appendChild(mark);
    item.appendChild(
      div("todo-text", t.status === "in_progress" ? t.activeForm || t.content : t.content)
    );
    list.appendChild(item);
  }
  container.appendChild(list);
}

function toolSummary(name, inp) {
  if (!inp) return name;
  const hint =
    inp.command ?? inp.file_path ?? inp.path ?? inp.pattern ?? inp.url ??
    inp.description ?? "";
  return String(hint).slice(0, 120);
}

function ensureLiveMsg(conv) {
  if (!conv.liveMsg) {
    conv.liveMsg = div("msg assistant");
    append(conv, conv.liveMsg);
  }
  return conv.liveMsg;
}

// A collapsible "thinking" block. Returns { run, body }; the caller fills `body`
// (live via deltas, or all-at-once from a transcript).
function makeThinkingRun() {
  const run = div("thinking-run");
  const head = div("thinking-head");
  const caret = div("caret", "▸");
  head.appendChild(caret);
  head.appendChild(document.createTextNode("thinking"));
  const body = div("thinking-body");
  run.appendChild(head);
  run.appendChild(body);
  head.addEventListener("click", () => {
    run.classList.toggle("expanded");
    caret.textContent = run.classList.contains("expanded") ? "▾" : "▸";
  });
  return { run, body };
}

function handleStreamEvent(conv, ev) {
  const e = ev.event;
  if (!e) return;
  if (e.type === "content_block_start") {
    const cb = e.content_block ?? {};
    const parent = ensureLiveMsg(conv);
    if (cb.type === "text") {
      const el = div("text-block");
      parent.appendChild(el);
      conv.liveBlocks[e.index] = { el, kind: "text", text: "" };
    } else if (cb.type === "thinking") {
      const { run, body } = makeThinkingRun();
      parent.appendChild(run);
      conv.liveBlocks[e.index] = { el: body, kind: "thinking", text: "" };
    } else if (cb.type === "tool_use") {
      const { run, summary, result } = makeToolRun(conv, cb.id, cb.name);
      parent.appendChild(run);
      conv.currentAction = cb.name;
      activityLabel(conv, cb.name);
      if (conv.busy && conv === current) applyStatusBar();
      conv.liveBlocks[e.index] = {
        el: summary,
        kind: "tool_use",
        name: cb.name,
        json: "",
        run,
        result,
        diffed: false,
      };
    }
  } else if (e.type === "content_block_delta") {
    const b = conv.liveBlocks[e.index];
    if (!b) return;
    const stick = conv === current && scrolledToBottom();
    if (e.delta?.type === "text_delta" && (b.kind === "text" || b.kind === "thinking")) {
      b.text += e.delta.text;
      if (b.kind === "text") renderMarkdown(b.el, b.text, true);
      else b.el.textContent = b.text;
    } else if (e.delta?.type === "thinking_delta" && b.kind === "thinking") {
      b.text += e.delta.thinking ?? "";
      b.el.textContent = b.text;
    } else if (e.delta?.type === "input_json_delta" && b.kind === "tool_use") {
      b.json += e.delta.partial_json ?? "";
      try {
        const parsed = JSON.parse(b.json);
        b.el.textContent = toolSummary(b.name, parsed);
        if (b.name === "TodoWrite" && Array.isArray(parsed.todos) && b.result) {
          renderTodos(b.result, parsed.todos);
          const done = parsed.todos.filter((t) => t.status === "completed").length;
          b.el.textContent = `${done}/${parsed.todos.length} done`;
          b.run.classList.add("expanded");
          b.run.dataset.rich = "1";
        }
        if (!b.diffed && isEditTool(b.name) && b.result) {
          renderDiff(b.result, b.name, parsed);
          b.run.classList.add("expanded");
          b.run.dataset.diff = "1";
          b.diffed = true;
        }
        // Remember what's being edited so the editor can follow once the
        // tool result confirms the change landed on disk.
        if (b.diffed && parsed.file_path) {
          b.run.dataset.path = parsed.file_path;
          b.run.dataset.hint = editHint(b.name, parsed);
        }
      } catch {
        // JSON still partial; keep placeholder.
      }
    }
    if (stick) log.scrollTop = log.scrollHeight;
  } else if (e.type === "content_block_stop") {
    // Final pass without the streaming holdback, so anything withheld above
    // (a trailing table, a partial last line) lands in the finished message.
    const b = conv.liveBlocks[e.index];
    if (b?.kind === "text") renderMarkdown(b.el, b.text);
  } else if (e.type === "message_stop") {
    // Belt and braces: a stream cut short never emits content_block_stop.
    for (const b of Object.values(conv.liveBlocks)) {
      if (b?.kind === "text") renderMarkdown(b.el, b.text);
    }
    conv.liveMsg = null;
    conv.liveBlocks = {};
  }
}

// --- Slash-command wire tags ---
// The CLI executes slash commands server-side and reflects them back inside
// user messages as pseudo-XML: the invocation as <command-name>/<command-args>,
// the output as <local-command-stdout>/<local-command-stderr>. Same contract
// (and regexes) as the VS Code extension's webview.

function parseCommandEcho(text) {
  const name = text.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (!name) return null;
  const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/);
  return `${name[1].trim()} ${args ? args[1].trim() : ""}`.trim();
}

function parseLocalOutput(text) {
  const err = text.match(/<local-command-stderr>([\s\S]*?)<\/local-command-stderr>/);
  if (err) return { result: err[1].trim(), isError: true };
  const out = text.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
  if (out) return { result: out[1].trim(), isError: false };
  return null;
}

function slashResultCard(result, isError) {
  if (!isError) {
    const ctx = parseContextOutput(result);
    if (ctx) return renderContextCard(ctx);
  }
  const card = div("slash-result" + (isError ? " error" : ""));
  const clean = result.replace(ANSI_RE, "").slice(0, 8000);
  if (isError) card.textContent = clean;
  else renderMarkdown(card, clean);
  return card;
}

// --- /context breakdown card ---
// The CLI prints /context as a block-glyph grid plus a legend of
// "⛁ Category: 3.0k tokens (1.5%)" lines. Parse the legend (and the
// "model · used/limit tokens (pct%)" header) and render it the way the
// VS Code extension does: a stacked fill bar and a swatch table. The glyph
// grid itself is dropped — the bar carries the same information.

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function parseContextOutput(text) {
  const clean = text.replace(ANSI_RE, "");
  if (!/free space/i.test(clean)) return null;
  let head = null;
  const cats = [];
  // The legend sits to the RIGHT of the block-glyph grid, so lines look like
  // "⛁ ⛁ ⛀ ⛶   ⛁ System prompt: 3.0k tokens (1.5%)". Match line tails, not
  // line starts, and let the glyph columns fall away on their own.
  // Newer CLIs emit /context as markdown: a "**Model:** X" / "**Tokens:** a / b (p%)"
  // header plus a "| Category | Tokens | Percentage |" table.
  let model = null;
  for (const raw of clean.split("\n")) {
    const line = raw.trim();
    let m = line.match(
      /(\S+)\s*[·•]\s*([\d.,]+[km]?)\s*\/\s*([\d.,]+[km]?)\s*tokens\s*\((\d+(?:\.\d+)?)%\)\s*$/i
    );
    if (m && !head) {
      head = { model: m[1], used: m[2], limit: m[3], pct: parseFloat(m[4]) };
      continue;
    }
    m = line.match(/^\*\*Model:\*\*\s*(\S+)/);
    if (m) { model = m[1]; continue; }
    m = line.match(/^\*\*Tokens:\*\*\s*([\d.,]+[km]?)\s*\/\s*([\d.,]+[km]?)\s*\((\d+(?:\.\d+)?)%\)/i);
    if (m && !head) {
      head = { model: model ?? "", used: m[1], limit: m[2], pct: parseFloat(m[3]) };
      continue;
    }
    // "| System prompt | 2.5k | 0.2% |" — other tables (MCP tools, skills)
    // have no %-column, so they fall through.
    m = line.match(/^\|\s*([A-Za-z][\w /()-]*?)\s*\|\s*([\d.,]+[km]?)\s*\|\s*(\d+(?:\.\d+)?)%\s*\|$/);
    if (m) { cats.push({ name: m[1].trim(), tokens: m[2], pct: parseFloat(m[3]) }); continue; }
    // "⛁ System prompt: 3.0k tokens (1.5%)" / "⛶ Free space: 182.7k (91.4%)"
    m = line.match(
      /([A-Za-z][\w /()-]*?):\s*([\d.,]+[km]?)\s*(?:tokens\s*)?\((\d+(?:\.\d+)?)%\)\s*$/
    );
    if (m) cats.push({ name: m[1].trim(), tokens: m[2], pct: parseFloat(m[3]) });
  }
  return cats.length ? { head, cats } : null;
}

const CTX_COLORS = [
  "var(--accent)",
  "var(--blue)",
  "var(--yellow)",
  "var(--green)",
  "var(--red)",
];

function renderContextCard(parsed) {
  const card = div("ctx-card");
  if (parsed.head) {
    const h = div("ctx-head");
    h.appendChild(div("ctx-model", parsed.head.model));
    h.appendChild(
      div("ctx-usage", `${parsed.head.used} / ${parsed.head.limit} tokens (${parsed.head.pct}%)`)
    );
    card.appendChild(h);
  }
  const bar = div("ctx-bar");
  const rows = div("ctx-rows");
  let ci = 0;
  for (const c of parsed.cats) {
    const free = /^free space/i.test(c.name);
    const color = free ? null : CTX_COLORS[ci++ % CTX_COLORS.length];
    if (color && c.pct > 0) {
      const seg = div("ctx-seg");
      seg.style.width = c.pct + "%";
      seg.style.background = color;
      seg.title = `${c.name} · ${c.pct}%`;
      bar.appendChild(seg);
    }
    const row = div("ctx-row" + (free ? " free" : ""));
    const sw = div("ctx-swatch");
    if (color) sw.style.background = color;
    row.appendChild(sw);
    row.appendChild(div("ctx-name", c.name));
    row.appendChild(div("ctx-tok", c.tokens));
    row.appendChild(div("ctx-pct", c.pct + "%"));
    rows.appendChild(row);
  }
  card.appendChild(bar);
  card.appendChild(rows);
  return card;
}

// Fallback renderer for complete messages (subagent turns). Main-session turns
// are already rendered from stream_events.
// --- Context-window tracking (the "session" usage ring) ---
// Every assistant message reports the tokens that went into it. Their sum is
// how full the context window was for that turn — cached tokens included, since
// they still occupy the window. The CLI doesn't tell us the window size, so
// infer it: the 1M-context variants tag themselves in the model id, and the
// Fable/Mythos models have a 1M window natively.
function contextLimit(conv) {
  return /\[1m\]|-1m\b|fable|mythos/i.test(conv.model ?? "") ? 1_000_000 : 200_000;
}

function trackContextUsage(conv, usage) {
  if (!usage) return;
  const used =
    (usage.input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.output_tokens ?? 0);
  if (!used) return;
  conv.contextPct = Math.min(100, (used / contextLimit(conv)) * 100);
  if (conv === current) setSessionUsage(conv.contextPct);
}

function handleAssistant(conv, m) {
  if (m.parent_tool_use_id == null) {
    // Slash-command output (/context, /usage, …) arrives as a synthetic
    // assistant message with no stream events; real turns stream live.
    if (m.message?.model === "<synthetic>") {
      const txt = userText(m.message?.content);
      if (txt) append(conv, slashResultCard(txt, false));
    }
    return;
  }
  for (const block of m.message?.content ?? []) {
    if (block.type === "tool_use") {
      const el = div("tool-chip");
      const n = document.createElement("span");
      n.className = "tname";
      n.textContent = "↳ " + block.name;
      el.appendChild(n);
      el.appendChild(document.createTextNode(" " + toolSummary(block.name, block.input)));
      append(conv, el);
    }
  }
}

// --- Transcript replay (resume) ---
// Render a prior session's turns (from session_transcript) into a conversation's
// log, so resume shows where we left off. "Light" fidelity: user prompts,
// assistant text + thinking, and tool calls as collapsed one-line chips — no
// tool output (that's scrollback noise on a long session).

function userText(content) {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n")
      .trim();
  }
  return "";
}

function renderAssistantHistory(conv, content) {
  if (!Array.isArray(content)) return;
  const msg = div("msg assistant");
  let has = false;
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && b.text) {
      const el = div("text-block");
      renderMarkdown(el, b.text);
      msg.appendChild(el);
      has = true;
    } else if (b.type === "thinking" && b.thinking) {
      const { run, body } = makeThinkingRun();
      body.textContent = b.thinking;
      msg.appendChild(run);
      has = true;
    } else if (b.type === "tool_use") {
      const chip = div("tool-chip");
      const n = document.createElement("span");
      n.className = "tname";
      n.textContent = "↳ " + b.name;
      chip.appendChild(n);
      chip.appendChild(document.createTextNode(" " + toolSummary(b.name, b.input)));
      msg.appendChild(chip);
      has = true;
    }
  }
  if (has) append(conv, msg);
}

function renderHistory(conv, records) {
  for (const rec of records) {
    if (rec.role === "user") {
      const text = userText(rec.content);
      if (!text) continue;
      const cmd = parseCommandEcho(text);
      const out = cmd ? null : parseLocalOutput(text);
      if (cmd) append(conv, div("msg user cmd", cmd));
      else if (out) { if (out.result) append(conv, slashResultCard(out.result, out.isError)); }
      else {
        append(conv, div("msg user", text));
        pushHistory(conv, text); // resumed prompts are reachable via ↑ too
      }
    } else if (rec.role === "assistant") {
      renderAssistantHistory(conv, rec.content);
    }
  }
}

function handleMessage(key, raw) {
  const conv = convs.get(key);
  if (!conv) return; // event for a stopped/unknown session
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return;
  }
  switch (m.type) {
    case "system":
      if (m.subtype === "init") {
        conv.sessionId = m.session_id;
        conv.projectCwd = m.cwd ?? conv.projectCwd;
        conv.model = m.model ?? conv.model;
        // The CLI reports every slash command it supports here; the composer's
        // "/" popup lists them alongside the panel-local commands.
        if (Array.isArray(m.slash_commands)) conv.slashCommands = m.slash_commands;
        // Remember the live session id on the anchor for lazy resume.
        if (conv.anchorId && m.session_id) {
          updateAnchor(conv.anchorId, { lastSessionId: m.session_id });
        }
        if (conv === current) renderHeader(conv);
        const line = div("session-line");
        line.appendChild(div("spill sid", `session ${m.session_id?.slice(0, 8) ?? "?"}`));
        if (m.model) line.appendChild(div("spill", m.model));
        if (m.permissionMode) line.appendChild(div("spill", m.permissionMode));
        if (m.cwd) line.appendChild(div("scwd", shortCwd(m.cwd)));
        append(conv, line);
      } else if (m.subtype === "compact_boundary") {
        append(conv, div("compact-divider", "context compacted"));
        // The window just shrank; the next assistant turn reports the new fill.
        conv.contextPct = null;
        if (conv === current) setSessionUsage(null);
      }
      break;
    case "control_request":
      handleControlRequest(conv, m);
      // A tool-permission prompt the user isn't watching: queue it (the card is
      // already in that conversation's log), badge, and notify. Never auto-answer.
      if (m.request?.subtype === "can_use_tool" && isBackground(conv)) {
        badge(conv, "needs-input");
        notify(conv, `${anchorName(conv.anchorId)} needs input`, m.request?.tool_name ?? "tool permission");
      }
      break;
    case "stream_event":
      handleStreamEvent(conv, m);
      break;
    case "assistant":
      trackContextUsage(conv, m.message?.usage);
      handleAssistant(conv, m);
      break;
    case "user": {
      for (const block of m.message?.content ?? []) {
        if (block?.type === "tool_result") {
          attachToolResult(conv, block.tool_use_id, block.content, block.is_error === true);
        }
      }
      // Slash-command output comes back as a user message wrapping the text in
      // <local-command-stdout>/<local-command-stderr>. Render it as a card.
      // (Command echoes and plain text echoes are skipped — the composer
      // already rendered the user's bubble on send.)
      if (m.parent_tool_use_id == null) {
        const txt = userText(m.message?.content);
        const out = txt && parseLocalOutput(txt);
        if (out?.result) append(conv, slashResultCard(out.result, out.isError));
      }
      break;
    }
    case "result": {
      // Same finalize as message_stop — a turn that ends without one (error,
      // interrupt) would otherwise keep the streaming holdback forever.
      for (const b of Object.values(conv.liveBlocks)) {
        if (b?.kind === "text") renderMarkdown(b.el, b.text);
      }
      conv.liveMsg = null;
      conv.liveBlocks = {};
      setBusy(conv, false);
      const cost = m.total_cost_usd != null ? ` · $${m.total_cost_usd.toFixed(4)}` : "";
      const secs = (m.duration_ms / 1000).toFixed(1);
      if (m.is_error) {
        append(conv, div("err-line", m.result || m.subtype || "error"));
      }
      append(conv, div("result-line", `${m.subtype} · ${secs}s · ${m.num_turns} turns${cost}`));
      // Turn finished while the user wasn't watching → alert badge + notification
      // (covers background anchors *and* the active one when the window is
      // unfocused). Watching it live just clears the badge.
      if (!isBackground(conv)) {
        badge(conv, "idle");
      } else if (m.is_error) {
        badge(conv, "error");
        notify(conv, `${anchorName(conv.anchorId)} errored`, m.result || m.subtype || "error");
      } else {
        badge(conv, "done");
        notify(conv, `${anchorName(conv.anchorId)} finished`, `${m.num_turns} turns · ${secs}s`);
      }
      flushQueue(conv);
      break;
    }
  }
}

// The stream-json control handshake. The CLI routes tool-permission prompts
// (can_use_tool) over the control channel only once the client has initialized,
// so we send this immediately after every spawn, before the first user turn.
async function sendInitialize(conv) {
  try {
    await invoke("claude_control", {
      anchorId: conv.key,
      msg: {
        type: "control_request",
        request_id: nextReqId(conv),
        request: { subtype: "initialize" },
      },
    });
  } catch {
    // Non-fatal: interrupt still works; permission prompts may not route.
  }
}

async function ensureSession(conv) {
  if (conv.started) return;
  conv.gen = await invoke("claude_start", {
    anchorId: conv.key,
    cwd: conv.projectCwd ?? null,
    permissionMode: permMode.value,
    model: modelVal || null,
    effort: effortPick.value || null,
    resume: null,
  });
  conv.started = true;
  conv.permModeVal = permMode.value;
  conv.modelVal = modelVal;
  conv.effortVal = effortPick.value;
  if (conv.anchorId) {
    updateAnchor(conv.anchorId, {
      permMode: permMode.value,
      model: conv.modelVal,
      effort: conv.effortVal,
    });
  }
  await sendInitialize(conv);
  setStatus(conv, "starting…");
}

async function resumeSession(conv, id, cwd, fork = false) {
  await invoke("claude_stop", { anchorId: conv.key }).catch(() => {});
  conv.logEl.textContent = "";
  conv.liveMsg = null;
  conv.liveBlocks = {};
  conv.queue = []; // rows just left the DOM with the log
  conv.lastResume = fork ? null : { id, cwd };
  conv.contextPct = null;
  if (conv === current) setSessionUsage(null);
  // Replay the prior transcript so resume/fork shows the conversation so far.
  // (The CLI restores context server-side but never re-emits it to stdout.)
  let rendered = 0;
  try {
    const history = await invoke("session_transcript", { id });
    if (history?.length) {
      renderHistory(conv, history);
      rendered = history.length;
    }
  } catch {
    // Transcript unavailable (e.g. never flushed yet) — proceed without it.
  }
  append(
    conv,
    div(
      "sys-line",
      rendered
        ? `— ${fork ? "forked" : "resumed"} ${id.slice(0, 8)} · ${rendered} messages —`
        : `${fork ? "forking" : "resuming"} ${id.slice(0, 8)}…`
    )
  );
  if (conv === current) log.scrollTop = log.scrollHeight;
  conv.gen = await invoke("claude_start", {
    anchorId: conv.key,
    cwd: cwd ?? conv.projectCwd ?? null,
    permissionMode: permMode.value,
    model: modelVal || null,
    effort: effortPick.value || null,
    resume: id,
    fork,
  });
  conv.modelVal = modelVal;
  conv.effortVal = effortPick.value;
  conv.started = true;
  await sendInitialize(conv);
  setBusy(conv, false);
  setStatus(conv, fork ? "forked" : "resumed", "ok");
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
      const conv = current;
      try {
        await resumeSession(conv, s.id, s.cwd);
        if (conv.anchorId) updateAnchor(conv.anchorId, { lastSessionId: s.id });
      } catch (err) {
        append(conv, div("err-line", String(err)));
      }
    });
    drawer.appendChild(item);
  }
}

// --- Context header + welcome/empty state ---

function shortCwd(p) {
  return p ? p.replace(/^\/Users\/[^/]+/, "~") : "";
}

// Full ids like "claude-fable-5" or "claude-opus-4-8[1m]" → one-word family name.
function shortModelName(m) {
  const match = /(opus|sonnet|haiku|fable|mythos)/i.exec(m);
  return match ? match[1].toLowerCase() : m;
}

function renderHeader(conv) {
  modelEl.textContent = conv.model ? shortModelName(conv.model) : (conv.modelVal || "default");
  const short = shortCwd(conv.projectCwd ?? activePath());
  cwdEl.textContent = "";
  if (short) {
    const b = document.createElement("bdi");
    b.textContent = short;
    cwdEl.appendChild(b);
  }
}

const SUGGESTIONS = [
  "Explain this project's structure",
  "What changed in the most recent commit?",
  "Find and fix a bug in this code",
  "Add tests for the file I'm working on",
];

function showWelcome(conv) {
  if (conv.logEl.childElementCount) return;
  const w = div("");
  w.id = "welcome";
  const h = document.createElement("h2");
  h.textContent = "Claude Code";
  w.appendChild(h);
  w.appendChild(div("wpath", shortCwd(conv.projectCwd ?? activePath())));
  for (const s of SUGGESTIONS) {
    const b = document.createElement("button");
    b.className = "suggestion";
    b.textContent = s;
    b.addEventListener("click", () => {
      input.value = s;
      input.focus();
      sizeInput();
    });
    w.appendChild(b);
  }
  conv.logEl.appendChild(w);
}

function clearWelcome(conv) {
  conv.logEl.querySelector("#welcome")?.remove();
}

function sizeInput() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 140) + "px";
}

// --- Tool-permission approval ---
// The CLI sends a can_use_tool control_request; we render Allow / Allow-always /
// Reject and answer with a control_response (doubly-nested payload, echoing the
// request_id and tool_use_id).

function handleControlRequest(conv, m) {
  const req = m.request ?? {};
  if (req.subtype !== "can_use_tool") return;
  // AskUserQuestion is a tool like any other on the wire, but answering it means
  // *filling in* its input, not just allowing it — render the interactive
  // picker instead of the yes/no card. Falls back to the generic card if the
  // payload isn't the shape we expect.
  if (req.tool_name === "AskUserQuestion" && Array.isArray(req.input?.questions)
      && req.input.questions.length) {
    renderQuestionCard(conv, m.request_id, req);
  } else {
    renderPermCard(conv, m.request_id, req);
  }
}

function permDetail(req) {
  const inp = req.input ?? {};
  const hint = inp.command ?? inp.file_path ?? inp.path ?? inp.url ?? inp.pattern;
  if (hint != null) return String(hint);
  return Object.keys(inp).length ? JSON.stringify(inp, null, 2) : "";
}

function mkBtn(label, cls, onClick) {
  const b = document.createElement("button");
  b.className = cls;
  b.textContent = label;
  b.addEventListener("click", onClick);
  return b;
}

function renderPermCard(conv, requestId, req) {
  const card = div("perm-card");
  const title = div("ptitle");
  title.appendChild(document.createTextNode("Allow "));
  const t = document.createElement("span");
  t.className = "ptool";
  t.textContent = req.tool_name ?? "tool";
  title.appendChild(t);
  title.appendChild(document.createTextNode("?"));
  card.appendChild(title);
  const detail = permDetail(req);
  if (detail) {
    const d = div("pdetail");
    d.textContent = detail.slice(0, 2000);
    card.appendChild(d);
  }
  const actions = div("perm-actions");
  actions.append(
    mkBtn("Allow", "pallow", () => respondPermission(conv, requestId, req, "allow")),
    mkBtn("Allow always", "palways", () => respondPermission(conv, requestId, req, "always")),
    mkBtn("Reject", "pdeny", () => respondPermission(conv, requestId, req, "deny"))
  );
  card.appendChild(actions);
  conv.permCards.set(requestId, card);
  append(conv, card);
}

// --- AskUserQuestion picker ---
// One card, one tab per question; single-select uses radios and auto-advances,
// multi-select uses checkboxes. "Other" reveals a free-text field. Submitting
// answers the tool by allowing it with an `answers` map added to its input —
// `answers[questionText] = "Label1, Label2"`, with "Other" swapped for the
// typed text. Mirrors the CLI/VS Code contract.
const CHECK_SVG =
  '<svg width="12" height="12" viewBox="0 0 12 12" fill="none">' +
  '<path d="M2 6L5 9L10 3" stroke="currentColor" stroke-width="2" ' +
  'stroke-linecap="round" stroke-linejoin="round"/></svg>';

function renderQuestionCard(conv, requestId, req) {
  const questions = req.input.questions;
  // Per-question selection state. Preserve any answers already on the input
  // (e.g. a re-render), splitting the stored "a, b" form back into a set.
  const selected = questions.map((q) => {
    const prior = req.input.answers?.[q.question];
    return new Set(prior ? prior.split(", ") : []);
  });
  const otherText = questions.map(() => "");
  let active = 0;

  const card = div("perm-card q-card");
  const nav = div("q-nav");
  const container = div("q-container");
  const footer = div("q-footer");
  const hint = div("q-hint", "↑↓ choose · ←→ questions · enter to pick");
  const submit = mkBtn("Submit", "q-submit", () => finish());
  footer.append(hint, submit);

  const answeredCount = () => selected.filter((s) => s.size > 0).length;
  const refreshSubmit = () => {
    submit.disabled = answeredCount() === 0;
    submit.textContent =
      answeredCount() >= questions.length ? "Submit" : `Submit (${answeredCount()}/${questions.length})`;
  };

  function renderNav() {
    nav.textContent = "";
    questions.forEach((q, i) => {
      const tab = mkBtn(q.header || `Q${i + 1}`, "q-tab", () => { active = i; render(); });
      tab.classList.toggle("active", i === active);
      tab.classList.toggle("answered", selected[i].size > 0);
      nav.appendChild(tab);
    });
  }

  // Toggle a label for the active question. Radios clear siblings and, when this
  // completes an unanswered question, auto-advance to the next one.
  function pick(optEl, label) {
    const q = questions[active];
    const set = selected[active];
    const wasEmpty = set.size === 0;
    if (q.multiSelect) {
      set.has(label) ? set.delete(label) : set.add(label);
    } else {
      set.clear();
      set.add(label);
    }
    if (label === "Other" && set.has("Other")) {
      setTimeout(() => card.querySelector(".q-other-input")?.focus(), 0);
    }
    renderNav();
    refreshSubmit();
    if (!q.multiSelect && wasEmpty && active < questions.length - 1 && label !== "Other") {
      optEl.classList.add("confirming");
      setTimeout(() => { active += 1; render(); }, 300);
    } else {
      render();
    }
  }

  function option(q, label, desc) {
    const isSel = selected[active].has(label);
    const opt = div("q-option" + (isSel ? " sel" : ""));
    opt.tabIndex = 0;
    opt.setAttribute("role", q.multiSelect ? "checkbox" : "radio");
    opt.setAttribute("aria-checked", String(isSel));
    const mark = div("q-mark " + (q.multiSelect ? "checkbox" : "radio"));
    if (isSel) mark.innerHTML = q.multiSelect ? CHECK_SVG : '<span class="dot"></span>';
    const body = div("q-body");
    body.appendChild(div("q-label", label));
    if (desc) body.appendChild(div("q-desc", desc));
    opt.append(mark, body);
    const act = () => pick(opt, label);
    opt.addEventListener("click", act);
    opt.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); act(); }
    });
    return opt;
  }

  function render() {
    renderNav();
    container.textContent = "";
    const q = questions[active];
    container.appendChild(div("q-text", q.question));
    const opts = div("q-options");
    for (const o of q.options ?? []) opts.appendChild(option(q, o.label, o.description));
    // The always-available "Other" free-text choice.
    const otherOpt = option(q, "Other", "Provide a different answer");
    opts.appendChild(otherOpt);
    if (selected[active].has("Other")) {
      const field = document.createElement("input");
      field.className = "q-other-input";
      field.placeholder = "Type your answer…";
      field.value = otherText[active];
      field.addEventListener("input", () => { otherText[active] = field.value; });
      field.addEventListener("keydown", (ev) => ev.stopPropagation());
      otherOpt.appendChild(field);
    }
    container.appendChild(opts);
    // Focus the first option so keyboard nav works without a mouse hop.
    setTimeout(() => opts.querySelector('[role="radio"],[role="checkbox"]')?.focus(), 0);
  }

  // Arrow keys move between options (up/down) and questions (left/right).
  card.addEventListener("keydown", (ev) => {
    if (card.classList.contains("resolved")) return;
    if (ev.key === "ArrowLeft" && active > 0) { active -= 1; render(); ev.stopPropagation(); }
    else if (ev.key === "ArrowRight" && active < questions.length - 1) { active += 1; render(); ev.stopPropagation(); }
    else if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
      const opts = [...card.querySelectorAll('.q-option')];
      if (!opts.length) return;
      const cur = opts.indexOf(document.activeElement);
      const next = ev.key === "ArrowUp"
        ? (cur <= 0 ? opts.length - 1 : cur - 1)
        : (cur >= opts.length - 1 ? 0 : cur + 1);
      opts[next]?.focus();
      ev.preventDefault();
      ev.stopPropagation();
    }
  });

  function answers() {
    const out = {};
    questions.forEach((q, i) => {
      if (!selected[i].size) return;
      const labels = [...selected[i]].map((l) =>
        l === "Other" ? (otherText[i].trim() || "Other") : l);
      out[q.question] = labels.join(", ");
    });
    return out;
  }

  async function finish() {
    const built = answers();
    // Own the resolved-state UI ourselves (summary line, not a bare "allowed"),
    // so drop the card from the map before responding to no-op its generic tail.
    conv.permCards.delete(requestId);
    await respondPermission(conv, requestId, req, "allow", { ...req.input, answers: built });
    card.classList.add("resolved");
    const summary = questions
      .map((q) => built[q.question])
      .filter(Boolean)
      .join(" · ");
    card.appendChild(div("perm-verdict", summary ? `— ${summary}` : "— submitted"));
  }

  card.append(nav, container, footer);
  render();
  refreshSubmit();
  conv.permCards.set(requestId, card);
  append(conv, card);
}

async function respondPermission(conv, requestId, req, decision, updatedInput) {
  let payload;
  if (decision === "deny") {
    payload = { behavior: "deny", message: "User rejected this tool call." };
  } else {
    payload = { behavior: "allow", updatedInput: updatedInput ?? req.input ?? {} };
    if (decision === "always" && Array.isArray(req.permission_suggestions)) {
      payload.updatedPermissions = req.permission_suggestions;
    }
  }
  payload.toolUseID = req.tool_use_id;
  try {
    await invoke("claude_control", {
      anchorId: conv.key,
      msg: {
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response: payload },
      },
    });
  } catch (err) {
    append(conv, div("err-line", String(err)));
    return;
  }
  const card = conv.permCards.get(requestId);
  if (card) {
    card.classList.add("resolved");
    const verdict =
      decision === "deny" ? "rejected" : decision === "always" ? "allowed (always)" : "allowed";
    card.appendChild(div("perm-verdict", `— ${verdict}`));
    conv.permCards.delete(requestId);
  }
}

// --- Composer autocomplete: @-file typeahead + slash commands ---

const pop = document.getElementById("composer-pop");
let popItems = [];
let popSel = 0;

// Local commands act on the panel; `send: true` entries pass through to the
// CLI, which executes them and reflects the output as <local-command-stdout>.
const SLASH = [
  { cmd: "/new", desc: "Start a new session" },
  { cmd: "/clear", desc: "Clear the conversation" },
  { cmd: "/ask", desc: "Ask before tools (default mode)" },
  { cmd: "/plan", desc: "Plan mode (read-only)" },
  { cmd: "/accept", desc: "Accept-edits mode" },
  { cmd: "/bypass", desc: "Bypass permissions" },
];

// Descriptions for CLI commands the init message lists by name only.
const CLI_DESC = {
  compact: "Compact conversation history",
  context: "Show context-window breakdown",
  cost: "Show session cost",
  status: "Show session status",
  usage: "Show plan usage limits",
  todos: "List current todo items",
  review: "Review a pull request",
  "security-review": "Security review of pending changes",
  init: "Create a CLAUDE.md for this repo",
  "pr-comments": "Show PR comments",
  "release-notes": "Show release notes",
};

// The full "/" command list: panel commands, then everything the CLI
// advertised at session init (deduped, sent through to the CLI to execute).
function slashList() {
  const cli = (current?.slashCommands ?? ["compact", "context", "cost", "status", "usage", "todos"])
    .map((name) => ({ cmd: "/" + name, desc: CLI_DESC[name] ?? "", send: true, group: "Slash Commands" }));
  const seen = new Set(SLASH.map((s) => s.cmd));
  return [
    ...SLASH.map((s) => ({ ...s, group: "Panel" })),
    ...cli.filter((s) => !seen.has(s.cmd)),
  ];
}

function closePop() {
  pop.classList.remove("open");
  pop.textContent = "";
  popItems = [];
}

function renderPop() {
  pop.textContent = "";
  let lastGroup = null;
  popItems.forEach((it, i) => {
    if (it.group && it.group !== lastGroup) {
      pop.appendChild(div("pop-group", it.group));
      lastGroup = it.group;
    }
    const el = div("pop-item" + (i === popSel ? " sel" : ""));
    el.textContent = it.label;
    if (it.desc) {
      const d = document.createElement("span");
      d.className = "pdesc";
      d.textContent = it.desc;
      el.appendChild(d);
    }
    el.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      it.apply();
    });
    pop.appendChild(el);
    if (i === popSel) el.scrollIntoView({ block: "nearest" });
  });
  pop.classList.toggle("open", popItems.length > 0);
}

async function updatePop() {
  const val = input.value;
  const caret = input.selectionStart ?? val.length;
  const before = val.slice(0, caret);
  const slashM = /^\/([\w:-]*)$/.exec(val.trim());
  const atM = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (slashM) {
    popSel = 0;
    const q = slashM[1].toLowerCase();
    popItems = slashList().filter((s) => s.cmd.slice(1).startsWith(q)).map((s) => ({
      label: s.cmd,
      desc: s.desc,
      group: s.group,
      apply: () => {
        closePop();
        if (s.send) {
          input.value = s.cmd;
          send();
        } else {
          runSlash(s.cmd);
        }
      },
    }));
    renderPop();
  } else if (atM) {
    popSel = 0;
    const q = atM[1];
    const atStart = before.lastIndexOf("@");
    let files = [];
    // @-mentions resolve against the active anchor, falling back to the
    // session cwd when no anchor is set.
    const searchRoot = activePath() ?? current?.projectCwd;
    if (searchRoot) {
      files = await invoke("fs_search", { root: searchRoot, query: q }).catch(() => []);
    }
    popItems = files.map((f) => ({
      label: f,
      apply: () => {
        insertAt(atStart, caret, "@" + f + " ");
        closePop();
      },
    }));
    renderPop();
  } else {
    closePop();
  }
}

function insertAt(start, end, text) {
  const v = input.value;
  input.value = v.slice(0, start) + text + v.slice(end);
  const pos = start + text.length;
  input.setSelectionRange(pos, pos);
  input.focus();
  sizeInput();
}

async function setPermMode(mode) {
  permMode.value = mode;
  syncPermTint();
  const conv = current;
  if (!conv) return;
  conv.permModeVal = mode;
  if (conv.anchorId) updateAnchor(conv.anchorId, { permMode: mode });
  append(conv, div("sys-line", `permission mode → ${mode}`));
  if (conv.started) {
    await invoke("claude_control", {
      anchorId: conv.key,
      msg: {
        type: "control_request",
        request_id: nextReqId(conv),
        request: { subtype: "set_permission_mode", mode },
      },
    }).catch((err) => append(conv, div("err-line", String(err))));
  }
}

function runSlash(cmd) {
  input.value = "";
  sizeInput();
  if (cmd === "/new" || cmd === "/clear") {
    resetSession();
    return;
  }
  const mode = {
    "/ask": "default",
    "/plan": "plan",
    "/accept": "acceptEdits",
    "/bypass": "bypassPermissions",
  }[cmd];
  if (mode) setPermMode(mode);
}

// Reset the *current* conversation to a fresh session.
async function resetSession() {
  drawer.classList.remove("open");
  const conv = current;
  if (!conv) return;
  await invoke("claude_stop", { anchorId: conv.key }).catch(() => {});
  conv.started = false;
  conv.sessionId = null;
  conv.liveMsg = null;
  conv.liveBlocks = {};
  conv.permCards.clear();
  conv.toolRuns.clear();
  conv.queue = [];
  conv.resumeAttempted = true; // don't auto-resume the old session again
  conv.logEl.textContent = "";
  conv.contextPct = null;
  setSessionUsage(null);
  if (conv.anchorId) updateAnchor(conv.anchorId, { lastSessionId: null });
  setBusy(conv, false);
  setStatus(conv, "idle");
  showWelcome(conv);
}

// --- Pasted-image attachments ---
// Images pasted into the composer wait here as base64 until the next send,
// shown as removable thumbnails above the textarea. On send they become
// `{type:"image", source:{type:"base64", …}}` content blocks ahead of the
// text, which is how the CLI's stream-json input format accepts images.
const IMAGE_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

let pendingImages = []; // {mediaType, data (raw base64), url (data URL, for thumbs)}

function renderAttachments() {
  attachEl.textContent = "";
  pendingImages.forEach((im, i) => {
    const chip = div("attach-chip");
    const img = document.createElement("img");
    img.src = im.url;
    img.alt = "pasted image";
    chip.appendChild(img);
    const del = mkBtn("×", "attach-del", () => {
      pendingImages.splice(i, 1);
      renderAttachments();
    });
    del.title = "Remove image";
    chip.appendChild(del);
    attachEl.appendChild(chip);
  });
  attachEl.classList.toggle("has-items", pendingImages.length > 0);
}

function pushImage(url, mediaType) {
  pendingImages.push({ mediaType, data: url.slice(url.indexOf(",") + 1), url });
  renderAttachments();
}

// Read a pasted image file into a data URL; anything outside the API's
// supported media types (e.g. TIFF off the macOS clipboard) is re-encoded
// to PNG through a canvas.
function addImageFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    const url = reader.result;
    const type = file.type || "image/png";
    if (IMAGE_MEDIA_TYPES.has(type)) {
      pushImage(url, type);
      return;
    }
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext("2d").drawImage(img, 0, 0);
      pushImage(canvas.toDataURL("image/png"), "image/png");
    };
    img.src = url;
  };
  reader.readAsDataURL(file);
}

function handlePaste(e) {
  const items = e.clipboardData?.items;
  if (!items) return;
  let grabbed = false;
  for (const it of items) {
    if (it.kind === "file" && it.type.startsWith("image/")) {
      const f = it.getAsFile();
      if (f) {
        addImageFile(f);
        grabbed = true;
      }
    }
  }
  // Swallow the paste when we captured an image, so a text/html fallback on
  // the same clipboard (copy-image-from-browser) doesn't also dump a URL
  // into the textarea.
  if (grabbed) e.preventDefault();
}

// Build the stream-json content blocks for a message with pasted images
// (null for plain text — claude_send takes the bare string then).
function buildContent(text, images) {
  if (!images.length) return null;
  return [
    ...images.map((im) => ({
      type: "image",
      source: { type: "base64", media_type: im.mediaType, data: im.data },
    })),
    ...(text ? [{ type: "text", text }] : []),
  ];
}

// The user bubble for a sent (or queued) message.
function userBubble(text, images) {
  // A typed slash command reads as a command pill, not a prose bubble.
  const bubble = div("msg user" + (text.startsWith("/") ? " cmd" : ""));
  for (const im of images) {
    const thumb = document.createElement("img");
    thumb.className = "sent-image";
    thumb.src = im.url;
    bubble.appendChild(thumb);
  }
  if (text) bubble.appendChild(document.createTextNode(text));
  return bubble;
}

// --- Message queue: typing while a turn is in flight ---
// A message sent while busy lands in the log immediately as a dashed "queued"
// row (with a cancel ×) and is dispatched when the current turn's result
// arrives. Rows dispatch in order, one per completed turn.

function enqueueMessage(conv, text, images) {
  const row = userBubble(text, images);
  row.classList.add("queued");
  const tag = div("queue-tag");
  tag.appendChild(document.createTextNode("queued"));
  const item = { text, images, row, tag };
  const cancel = mkBtn("×", "queue-cancel", () => {
    const i = conv.queue.indexOf(item);
    if (i >= 0) conv.queue.splice(i, 1);
    row.remove();
  });
  cancel.title = "Cancel queued message";
  tag.appendChild(cancel);
  row.appendChild(tag);
  conv.queue.push(item);
  append(conv, row);
}

async function flushQueue(conv) {
  if (conv.busy || !conv.started || !conv.queue.length) return;
  const item = conv.queue.shift();
  item.row.classList.remove("queued");
  item.tag.remove();
  setBusy(conv, true);
  try {
    await invoke("claude_send", {
      anchorId: conv.key,
      text: item.text,
      content: buildContent(item.text, item.images),
    });
  } catch (err) {
    append(conv, div("err-line", String(err)));
    setBusy(conv, false);
  }
}

// A session that died (or was reset) can't receive its queued messages; mark
// the rows unsent rather than dropping them silently.
function abandonQueue(conv, reason) {
  for (const it of conv.queue) {
    it.tag.textContent = reason;
    it.tag.classList.add("unsent");
  }
  conv.queue = [];
}

// --- Composer prompt history (↑/↓) ---
// Per-conversation: ↑ on the first line recalls the previous prompt, further ↑
// walks back, ↓ walks forward and finally restores the in-progress draft.

function pushHistory(conv, text) {
  if (!text) return;
  if (conv.history[conv.history.length - 1] !== text) conv.history.push(text);
  conv.histIdx = -1;
  conv.draft = "";
}

function setComposer(text) {
  input.value = text;
  input.setSelectionRange(text.length, text.length);
  sizeInput();
  closePop(); // recalled "/foo" must not pop the command list mid-browse
}

// Returns true when the keydown was consumed as history navigation.
function historyNav(e) {
  const conv = current;
  if (!conv) return false;
  if (e.key === "ArrowUp") {
    // Only from the first line, so ↑ still moves the caret in multi-line text.
    if (input.value.slice(0, input.selectionStart ?? 0).includes("\n")) return false;
    if (!conv.history.length) return false;
    if (conv.histIdx === -1) {
      conv.draft = input.value;
      conv.histIdx = conv.history.length - 1;
    } else if (conv.histIdx > 0) {
      conv.histIdx--;
    } else {
      return true; // already at the oldest; swallow the key
    }
    setComposer(conv.history[conv.histIdx]);
    return true;
  }
  if (e.key === "ArrowDown") {
    if (conv.histIdx === -1) return false;
    // Only from the last line (mirror of the ↑ guard).
    if (input.value.slice(input.selectionEnd ?? input.value.length).includes("\n")) return false;
    if (conv.histIdx < conv.history.length - 1) {
      conv.histIdx++;
      setComposer(conv.history[conv.histIdx]);
    } else {
      conv.histIdx = -1;
      setComposer(conv.draft);
      conv.draft = "";
    }
    return true;
  }
  return false;
}

async function send() {
  const text = input.value.trim();
  const images = pendingImages;
  const conv = current;
  if ((!text && !images.length) || !conv) return;
  pushHistory(conv, text);
  input.value = "";
  pendingImages = [];
  renderAttachments();
  sizeInput();
  closePop();
  if (conv.busy) {
    enqueueMessage(conv, text, images);
    return;
  }
  try {
    await ensureSession(conv);
    clearWelcome(conv);
    append(conv, userBubble(text, images));
    setBusy(conv, true);
    await invoke("claude_send", { anchorId: conv.key, text, content: buildContent(text, images) });
  } catch (err) {
    append(conv, div("err-line", String(err)));
    setStatus(conv, "error", "err");
  }
}

// --- Autonomous background agent (fresh worktree) ---
// Spin the composer's text off as a self-driving task: create an isolated git
// worktree, register it as a child anchor, and start a session there in
// accept-edits mode *without switching to it*. It runs in the background,
// surfacing progress on its chip and notifying on completion — exactly the
// background-anchor machinery, just app-initiated.

// Start a session on a not-currently-visible conversation and hand it a task.
// Mirrors ensureSession + send, but for an off-screen anchor with an explicit
// permission mode.
async function startBackgroundConv(anchorId, cwd, task, permissionMode) {
  let conv = convs.get(anchorId);
  if (!conv) {
    conv = makeConv(anchorId, anchorId, cwd);
    convs.set(anchorId, conv);
  }
  conv.permModeVal = permissionMode;
  // A background agent inherits whatever the composer is set to — the user
  // picked those knobs for the prompt they just typed.
  conv.modelVal = modelVal;
  conv.effortVal = effortPick.value;
  conv.gen = await invoke("claude_start", {
    anchorId,
    cwd,
    permissionMode,
    model: conv.modelVal || null,
    effort: conv.effortVal || null,
    resume: null,
  });
  conv.started = true;
  updateAnchor(anchorId, {
    permMode: permissionMode,
    model: conv.modelVal,
    effort: conv.effortVal,
  });
  await sendInitialize(conv);
  clearWelcome(conv);
  append(conv, div("msg user", task));
  setBusy(conv, true);
  await invoke("claude_send", { anchorId, text: task });
}

async function runInBackground() {
  const text = input.value.trim();
  if (!text) return;
  const repo = activeRepoAnchor();
  if (!repo?.path) {
    if (current) append(current, div("err-line", "Anchor a folder first to run a background agent."));
    return;
  }
  input.value = "";
  sizeInput();
  closePop();
  bgBtn.disabled = true;
  try {
    const wt = await invoke("create_worktree", { repoPath: repo.path, name: text });
    const childId = addChildAnchor(repo.id, wt.path, { permMode: "acceptEdits" });
    if (!childId) throw new Error("could not register worktree anchor");
    if (current) {
      append(current, div("sys-line", `↗ background agent started in worktree ${wt.name} (${wt.branch})`));
    }
    await startBackgroundConv(childId, wt.path, text, "acceptEdits");
  } catch (err) {
    if (current) append(current, div("err-line", `background agent failed: ${err}`));
  } finally {
    bgBtn.disabled = false;
  }
}

// --- Anchor binding: swap the whole conversation on switch ---

function mountConv(conv) {
  log.textContent = "";
  log.appendChild(conv.logEl);
  log.scrollTop = conv.scrollTop || log.scrollHeight;
}

function switchTo(anchor) {
  const key = anchor?.id ?? GLOBAL_KEY;
  if (current && current.key === key) return;
  if (current) current.scrollTop = log.scrollTop;

  let conv = convs.get(key);
  const fresh = !conv;
  if (!conv) {
    conv = makeConv(key, anchor?.id ?? null, anchor?.path ?? null);
    conv.permModeVal = anchor?.permMode ?? permDefault();
    conv.modelVal = anchor?.model ?? "";
    // "" would leave the effort select (and its icon) valueless — see
    // syncEffortIcon; anchors that never stored an effort mean "medium".
    conv.effortVal = anchor?.effort || "medium";
    convs.set(key, conv);
  }
  current = conv;
  mountConv(conv);
  permMode.value = conv.permModeVal ?? permDefault();
  syncPermTint();
  modelVal = conv.modelVal ?? "";
  effortPick.value = conv.effortVal || "medium";
  syncEffortIcon();
  setSessionUsage(conv.contextPct);
  renderHeader(conv);
  applyStatusBar();
  refreshSendButton();
  // Looking at an anchor clears its pending alert (done / needs-input / error).
  badge(conv, conv.busy ? "working" : "idle");

  if (fresh) {
    showWelcome(conv);
    // Lazy resume: first time we land on an anchor with a stored session,
    // reattach it (concurrent-per-anchor agents).
    if (anchor?.lastSessionId && !conv.resumeAttempted) {
      conv.resumeAttempted = true;
      resumeSession(conv, anchor.lastSessionId, anchor.path, false).catch((err) =>
        append(conv, div("err-line", String(err)))
      );
    }
  }
}

// Stop and drop a conversation when its anchor is removed.
function stopConv(key) {
  const conv = convs.get(key);
  if (!conv) return;
  invoke("claude_stop", { anchorId: key }).catch(() => {});
  convs.delete(key);
}

export function initClaudePanel() {
  listen("claude://message", (e) => handleMessage(e.payload.anchorId, e.payload.data));
  listen("claude://stderr", (e) => {
    const key = e.payload.anchorId;
    const conv = convs.get(key);
    if (!conv) return;
    const text = String(e.payload.data);
    // A session that's still live (e.g. a background agent) can't be attached
    // twice — branch a copy instead, as the CLI suggests.
    if (text.includes("currently running as a background agent") && conv.lastResume) {
      const { id, cwd } = conv.lastResume;
      conv.lastResume = null;
      append(conv, div("sys-line", "session is live elsewhere — branching a copy"));
      resumeSession(conv, id, cwd, true).catch((err) => append(conv, div("err-line", String(err))));
      return;
    }
    if (text.trim()) append(conv, div("err-line", text));
  });
  listen("claude://exit", (e) => {
    const conv = convs.get(e.payload.anchorId);
    if (!conv) return;
    // Ignore the exit from a session we already replaced (resume/restart).
    if (conv.gen != null && e.payload.gen !== conv.gen) return;
    conv.started = false;
    setBusy(conv, false);
    abandonQueue(conv, "not sent — session exited");
    setStatus(conv, "exited", "err");
    if (isBackground(conv)) {
      badge(conv, "error");
      notify(conv, `${anchorName(conv.anchorId)} exited`, "session ended");
    }
  });

  initNotifications();

  // Track window focus so completions while the user is away still notify. On
  // regaining focus, clear the active conversation's stale alert badge (they're
  // looking at it now).
  window.addEventListener("focus", () => {
    appFocused = true;
    if (current && !current.busy) badge(current, "idle");
  });
  window.addEventListener("blur", () => {
    appFocused = false;
  });

  bgBtn?.addEventListener("click", runInBackground);

  // Follow the active anchor; swap conversations on switch.
  onAnchorChange(switchTo);
  window.addEventListener("anchor-removed", (e) => stopConv(e.detail));

  // Single ticker keeps the visible "working" elapsed counter live.
  setInterval(() => {
    if (current?.busy) applyStatusBar();
  }, 1000);

  // Primary button doubles as Stop while a turn is in flight.
  sendBtn.addEventListener("click", () => (current?.busy ? interrupt(current) : send()));

  input.addEventListener("keydown", (e) => {
    if (pop.classList.contains("open") && popItems.length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        popSel = (popSel + 1) % popItems.length;
        renderPop();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        popSel = (popSel - 1 + popItems.length) % popItems.length;
        renderPop();
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        popItems[popSel].apply();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closePop();
        return;
      }
    }
    if (historyNav(e)) {
      e.preventDefault();
      return;
    }
    if (e.key === "Escape" && current?.busy) {
      e.preventDefault();
      interrupt(current);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  input.addEventListener("paste", handlePaste);
  input.addEventListener("input", () => {
    // Editing a recalled prompt exits browse mode; the edited text is the new
    // draft (↑ from here stashes it and walks back again).
    if (current) current.histIdx = -1;
    sizeInput();
    updatePop();
  });
  // Deferred so a click on a pop item lands first; skipped when focus came
  // straight back (e.g. the "/" button refocuses the input as it opens the pop).
  input.addEventListener("blur", () => setTimeout(() => {
    if (document.activeElement !== input) closePop();
  }, 120));

  document.getElementById("sessions-btn").addEventListener("click", () => {
    if (drawer.classList.contains("open")) drawer.classList.remove("open");
    else openDrawer();
  });
  newBtn.addEventListener("click", resetSession);
}
