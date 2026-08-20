// Rendering for the CLI's stream-json events: live assistant turns (text /
// thinking / tool_use blocks), tool results, slash-command output cards,
// context-window tracking, and "light" transcript replay on resume. claude.js
// routes each NDJSON message here; everything renders into the owning
// conversation via convs.append.
import { renderDiff, isEditTool } from "./diff.js";
import { claudeEdited } from "./editor.js";
import { setSessionUsage } from "./usage.js";
import { div, el, CHECK_SVG } from "./dom.js";
import { renderMarkdown } from "./markdown.js";
import { ANSI_RE, parseContextOutput, renderContextCard } from "./contextCard.js";
import { getCurrent, log, append, scrolledToBottom, pushHistory } from "./convs.js";
import { applyStatusBar } from "./chatStatus.js";
import { activityLabel } from "./notify.js";
import { startRun, updateRun, endRun } from "./running.js";
import { refreshFold } from "./focusFold.js";
import { decorateUserBubble } from "./rewind.js";
import { parseCommandEcho } from "./rewindProto.js";
import { parsePeerMessage } from "./peerMsg.js";
import { asButton, ensureTurnHeading } from "./a11y.js";
import { copyButton } from "./codeBlocks.js";
import {
  placeShellRun,
  placeShellChip,
  noteShellCommand,
  refreshShellBlock,
  shellBlockOf,
} from "./shellBlock.js";
import { toolResultParts, resultImage, TOOL_RESULT_CLIP } from "./clip.js";
import { renderToolResult } from "./resultFold.js";
import { noteTodos } from "./todoStrip.js";
import { scheduleRail } from "./turnRail.js";
import { linkifyPaths, openChatPath } from "./chatLinks.js";
import { toolRunRef } from "./chatRefs.js";
import { noteChatEdit } from "./editLinks.js";
import { noteSessionEdit } from "./diffInboxPanel.js";

// Hover copy affordance on an assistant message: copies the message's raw
// markdown (renderMarkdown stashes each text block's source on the element,
// so this reads the accumulated truth at click time — mid-stream included).
// Added once, when the message gains its first text block; a tool-only
// message has nothing to copy and gets no button.
function ensureMsgCopy(msg) {
  if (msg.querySelector(":scope > .msg-copy")) return;
  msg.appendChild(
    copyButton("msg-copy", "Copy message as markdown", () =>
      [...msg.querySelectorAll(":scope > .text-block")]
        .map((el) => el.__mdSource ?? el.textContent)
        .join("\n\n")
    )
  );
}

// --- Coalesced text rendering ---
// markdown.js is stateless: every render clears the block and rebuilds it from
// the whole text so far. That is what makes it safe (nothing reaches the DOM
// except through textContent), and it is worth keeping — but text deltas arrive
// per token, so rendering on each one is quadratic. Measured against the real
// renderer: a 6.5k-character reply — an ordinary length for this CLI — builds
// ~359,000 DOM nodes to display a few hundred, and every one of them lands in a
// live, styled, laid-out tree while the user watches it. Doubling the reply
// quadruples the work.
//
// Deltas are collected instead and drained once per animation frame, which puts
// the cost on frames rather than on tokens: the same reply renders ~14 times.
// Nothing is dropped — `b.text` is the accumulated truth and every drain
// renders all of it, so a frame that coalesces 80 deltas shows exactly what 80
// separate renders would have.
const pendingBlocks = new Set();
let renderFrame = 0;

function drainBlocks() {
  renderFrame = 0;
  // The block can finish between the frame being booked and it firing, in
  // which case renderBlockFinal already drew the final text. Leaving early
  // skips a forced layout read at exactly the moment a turn ends.
  if (!pendingBlocks.size) return;
  // Sampled before the mutations below, so "was the user pinned to the bottom"
  // is answered against the layout as they last saw it — and once per frame
  // rather than once per token. Reading it per delta and then writing scrollTop
  // in the same breath was a forced reflow on every token.
  const stick = scrolledToBottom();
  let visible = false;
  const touched = new Set();
  for (const b of pendingBlocks) {
    renderMarkdown(b.el, b.text, true);
    touched.add(b.conv);
    // A background conversation renders into its own detached logEl (convs.js),
    // so it can never move the visible log's scroll.
    if (b.conv === getCurrent()) visible = true;
  }
  pendingBlocks.clear();
  // Streaming text can promote a message to the turn's kept-visible final one
  // (focusFold.js; no-op unless Focus view is on).
  for (const c of touched) refreshFold(c);
  if (visible && stick) log.scrollTop = log.scrollHeight;
}

function scheduleBlock(conv, b) {
  b.conv = conv;
  pendingBlocks.add(b);
  // rAF is throttled to nothing while the window is occluded or hidden, which
  // is the right answer and not a hazard: `b.text` keeps accumulating, the
  // first frame after the window comes back renders all of it, and the
  // end-of-block pass below is synchronous either way. Today a backgrounded
  // window pays for every one of those renders and shows none of them.
  if (!renderFrame) renderFrame = requestAnimationFrame(drainBlocks);
}

/// Render a text block immediately and completely — no streaming holdback, no
/// queued frame left to overwrite it. Every path that ends a block goes through
/// here, so the finished message is always the full-text render.
function renderBlockFinal(b) {
  pendingBlocks.delete(b);
  renderMarkdown(b.el, b.text);
  // File paths in the finished text become editor links (#7). Only here, never
  // per streaming frame: the text is stable now, so a half-arrived path can't
  // be linkified to the wrong file, and the walk is paid once per message
  // instead of once per animation frame.
  linkifyPaths(b.el);
}

function makeToolRun(conv, toolUseId, name) {
  const run = div("tool-run running");
  // The turn summary reads what a fold's rows *were* off these two datasets
  // (focusFold.js turnCalls): the tool name here, its most descriptive input
  // field once the streamed JSON parses. Kept as data rather than re-parsed
  // from the rendered row, which is clipped, localised by TodoWrite, and
  // decorated by shellBlock.
  run.dataset.tool = name ?? "tool";
  const row = div("trow");
  row.appendChild(div("dot"));
  row.appendChild(el("span", "tname", name ?? "tool"));
  const summary = el("span", "tsummary");
  row.appendChild(summary);
  row.appendChild(div("tcaret", "▸"));
  const result = div("tresult");
  run.appendChild(row);
  run.appendChild(result);
  // A disclosure, so it says so: expanded state is the whole point of the row,
  // and the caret alone only communicates to the eye. It stays unfocusable and
  // silent until a result actually lands (the caret is `visibility: hidden`
  // until then) — a row you cannot expand shouldn't be a tab stop in a log
  // that holds hundreds of them.
  row.addEventListener("click", (ev) => {
    // ⌘-click opens what this call touched in the editor (#7) — the app's
    // "jump to" modifier everywhere else (the tree, the terminal's path links,
    // go-to-definition), spending the datasets the row already carries rather
    // than recording anything new. It never falls through to the disclosure:
    // a ⌘-click that both jumped AND toggled would be two actions from one
    // gesture.
    if (ev.metaKey) {
      const ref = toolRunRef({
        tool: run.dataset.tool,
        path: run.dataset.path,
        hint: run.dataset.thint,
      });
      if (ref) {
        ev.preventDefault();
        openChatPath(ref);
        return;
      }
    }
    // A Task run with forwarded subagent prose (.sub-body) is expandable even
    // before its own result lands.
    const sub = run.querySelector(":scope > .sub-body");
    if (!(result.textContent || result.childElementCount || sub?.childElementCount)) return;
    run.classList.toggle("expanded");
    row.setAttribute("aria-expanded", String(run.classList.contains("expanded")));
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

export function attachToolResult(conv, toolUseId, content, isError) {
  // Text and image blocks both render (clip.js); nothing is silently dropped.
  const { text, images } = toolResultParts(content);
  // Ahead of the early return: a subagent's tools are tracked but have no
  // block of their own to decorate.
  endRun(conv, toolUseId, text, isError);
  // A finished Task's disclosure stops pulsing — the subagent is done talking.
  conv.taskMeta?.get(toolUseId)?.chipEl?.classList.remove("sub-live");

  const run = conv.toolRuns.get(toolUseId);
  if (!run) return;
  run.classList.remove("running", "sub-live");
  run.classList.add(isError ? "error" : "done");
  // There is something to expand now, so the row joins the keyboard order —
  // matching the caret, which becomes visible on exactly these two classes.
  // A diff or a todo checklist already expanded itself while the tool was
  // still running, so read the state rather than assuming it's collapsed.
  asButton(run.querySelector(".trow"), {
    expanded: run.classList.contains("expanded"),
  });
  // A command settling changes its block's header ("· 1 failed") and can be
  // the one that finishes it off, so the block folds itself away.
  refreshShellBlock(shellBlockOf(run));
  // The edit is on disk now — refresh/follow it in the editor pane. Only the
  // watched conversation may switch the open file; others just refresh.
  if (!isError && run.dataset.path) {
    claudeEdited(run.dataset.path, run.dataset.hint || null, conv === getCurrent())
      .catch(() => {});
    // …and file the return trip (#7): the editor's chip for this file jumps
    // back to this row. Same event, same condition — one decision that an edit
    // landed, two directions off it.
    noteChatEdit(run.dataset.path, run, run.dataset.tool, conv?.key);
    // …and the third thing filed off this one decision: the session diff inbox
    // (#10), which aggregates every edit of this conversation into one review
    // surface. Same event, same condition — never a second observation point.
    noteSessionEdit(conv, run.dataset.path, run.dataset.tool);
  }
  // The fold's dot/"Running…" label tracks tool completion (focusFold.js),
  // and the rail's marker for this turn is labelled off the same calls.
  refreshFold(conv);
  scheduleRail(conv);
  // Keep rich renderings (diffs, todo checklists) on success; only overwrite
  // them with the raw result text on error.
  if ((run.dataset.diff || run.dataset.rich) && !isError) return;
  // The result renders under whatever folding its own content asks for —
  // hunks, failures-first, per-file match groups, a JSON tree (resultFold.js).
  // Anything unrecognised falls back to exactly the old behaviour: the clipped
  // head now, the rest behind a visible "show more" expander instead of
  // vanishing. Images append after the text either way (the rich renderer owns
  // only what it appends, and the expander only ever swaps its own text node).
  const result = run.querySelector(".tresult");
  renderToolResult(result, text, TOOL_RESULT_CLIP);
  for (const im of images) result.appendChild(resultImage(im));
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

// One-line "↳ ToolName <summary>" chip, used for subagent turns and transcript
// replay (where tool runs render collapsed, without output). `via` names the
// subagent whose turn this is (its type, with the task description as the
// hover), so nested-agent activity attributes to the right worker.
function toolChip(name, input, via = null, viaDesc = null) {
  const chip = div("tool-chip");
  // Same contract as a live tool run (makeToolRun): the fold's turn summary
  // reads these, so a replayed transcript summarizes exactly like a live turn.
  chip.dataset.tool = name ?? "tool";
  chip.dataset.thint = input ? toolSummary(name, input) : "";
  if (via) {
    const tag = el("span", "tvia", via);
    if (viaDesc) tag.title = viaDesc;
    chip.appendChild(tag);
  }
  chip.appendChild(el("span", "tname", "↳ " + name));
  chip.appendChild(document.createTextNode(" " + toolSummary(name, input)));
  return chip;
}

// Record a Task's tool_use id the moment we see it — wherever we see it. A
// depth-2+ subagent message's parent_tool_use_id points at a Task that only
// ever appeared inside forwarded depth-1 content (protocol notes §3), so the
// chain resolves only if every Task id joins the map, not just top-level ones.
// A re-noted id (input deltas parse repeatedly) must keep the meta object: the
// subagent transcript below hangs its elements off it.
function noteTask(conv, name, id, input) {
  if (name !== "Task" || !id) return;
  const map = (conv.taskMeta ??= new Map());
  const meta = map.get(id) ?? {};
  meta.type = input?.subagent_type ?? meta.type ?? null;
  meta.desc = input?.description ?? meta.desc ?? null;
  map.set(id, meta);
}

// --- Forwarded subagent transcripts (protocol notes §3) ---------------------
// With forwardSubagentText on, a subagent's assistant messages arrive complete,
// tagged with parent_tool_use_id = the Task that spawned it. Each Task becomes
// a disclosure: its forwarded text/thinking (and its own tools — nested Task
// chips included, which disclose recursively) collect in a collapsed .sub-body
// under the Task's row, live and on attach-replay alike. A top-level Task's
// holder is its tool-run (the run's expansion reveals the body); a nested
// Task's is the .sub-run wrapper around its chip.

// Retained blocks per subagent, so an hours-long worker can't grow the DOM
// unbounded — the freshest tail is the part worth reading anyway.
const SUB_CAP = 50;

function capSubBody(body) {
  while (body.childElementCount > SUB_CAP) body.firstElementChild.remove();
}

// Wrap a Task chip in its disclosure shell. The caret stays hidden (and the
// chip unfocusable) until forwarded content actually lands — same rule as a
// tool-run's row.
function subChipWrap(conv, chip, id) {
  const wrap = div("sub-run");
  chip.insertBefore(el("span", "scaret", "▸"), chip.firstChild);
  chip.appendChild(el("span", "sdot"));
  wrap.appendChild(chip);
  chip.addEventListener("click", () => {
    if (!wrap.querySelector(":scope > .sub-body")?.childElementCount) return;
    const open = wrap.classList.toggle("expanded");
    chip.setAttribute("aria-expanded", String(open));
  });
  const meta = conv.taskMeta?.get(id);
  if (meta) meta.chipEl = wrap;
  return wrap;
}

// The collapsible body holding a subagent's forwarded prose, created on first
// use under the Task that spawned it. Null when that Task never rendered here
// (mid-stream attach without its replay) — the caller falls back to the
// flat via-tagged chips.
function subagentBody(conv, pid) {
  const meta = conv.taskMeta?.get(pid);
  if (!meta) return null;
  if (meta.subBody?.isConnected) return meta.subBody;
  const run = conv.toolRuns.get(pid);
  const holder = run?.isConnected ? run : meta.chipEl?.isConnected ? meta.chipEl : null;
  if (!holder) return null;
  const body = div("sub-body");
  holder.appendChild(body);
  holder.classList.add("has-sub");
  // There is something to disclose now, so the header joins the keyboard
  // order (a run may still be awaiting its result; the chip starts inert).
  asButton(holder.querySelector(":scope > .trow, :scope > .tool-chip"), {
    expanded: holder.classList.contains("expanded"),
  });
  meta.subBody = body;
  return body;
}

// The chip-side activity hint: a live subagent's Task pulses while its
// forwarded messages keep arriving (a top-level run's own running dot already
// says so); the Task's tool_result settles it (attachToolResult).
function markSubLive(conv, pid) {
  const meta = conv.taskMeta?.get(pid);
  const holder = conv.toolRuns.get(pid) ?? meta?.chipEl;
  holder?.classList.add("sub-live");
}

// The most descriptive single field of a tool's input, for one-line summaries.
export function toolHint(inp) {
  return inp.command ?? inp.file_path ?? inp.path ?? inp.pattern ?? inp.url ??
    inp.description;
}

function toolSummary(name, inp) {
  if (!inp) return name;
  return String(toolHint(inp) ?? "").slice(0, 120);
}

// Final render pass over the in-flight assistant turn, without the streaming
// holdback — anything withheld (a trailing table, a partial last line) lands.
// Needed wherever a turn can end: message_stop, and result (error/interrupt).
export function finalizeLive(conv) {
  for (const b of Object.values(conv.liveBlocks)) {
    if (b?.kind === "text") renderBlockFinal(b);
    else if (b?.kind === "thinking") b.settle?.(); // stream cut short mid-think
  }
  // The complete `assistant` frame (which carries the uuid) arrives after the
  // stream's message_stop has already finalized the live container — keep a
  // handle so handleAssistant can still map uuid → element for retraction.
  if (conv.liveMsg) conv.lastMsgEl = conv.liveMsg;
  conv.liveMsg = null;
  conv.liveBlocks = {};
  refreshFold(conv); // settle the fold's summary/dot for the finished turn
  scheduleRail(conv); // …and the rail's marker for it
}

function ensureLiveMsg(conv) {
  if (!conv.liveMsg) {
    conv.liveMsg = div("msg assistant");
    ensureTurnHeading(conv.liveMsg, "Claude");
    append(conv, conv.liveMsg);
  }
  return conv.liveMsg;
}

// Two 10-unit squares trading corners (SMIL). Animated while the block is
// still streaming, frozen at rest once it settles. Ids are suffixed per
// instance — SMIL `begin` references resolve document-wide, so duplicated ids
// would chain every icon to the first one's timeline.
let thinkIconN = 0;
function thinkIconSvg(animated) {
  const p = `tk${++thinkIconN}`;
  if (!animated) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
      <rect x="1" y="1" width="10" height="10"/>
      <rect x="1" y="13" width="10" height="10"/></svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
    <rect x="1" y="1" width="10" height="10">
      <animate id="${p}a" fill="freeze" attributeName="x" begin="0;${p}h.end" dur="0.2s" values="1;13"/>
      <animate id="${p}b" fill="freeze" attributeName="y" begin="${p}e.end" dur="0.2s" values="1;13"/>
      <animate id="${p}c" fill="freeze" attributeName="x" begin="${p}f.end" dur="0.2s" values="13;1"/>
      <animate id="${p}d" fill="freeze" attributeName="y" begin="${p}g.end" dur="0.2s" values="13;1"/>
    </rect>
    <rect x="1" y="13" width="10" height="10">
      <animate id="${p}e" fill="freeze" attributeName="y" begin="${p}a.end" dur="0.2s" values="13;1"/>
      <animate id="${p}f" fill="freeze" attributeName="x" begin="${p}b.end" dur="0.2s" values="1;13"/>
      <animate id="${p}g" fill="freeze" attributeName="y" begin="${p}c.end" dur="0.2s" values="1;13"/>
      <animate id="${p}h" fill="freeze" attributeName="x" begin="${p}d.end" dur="0.2s" values="13;1"/>
    </rect></svg>`;
}

// A collapsible "thinking" block. Returns { run, body, settle }; the caller
// fills `body` (live via deltas, or all-at-once from a transcript). `live`
// renders the animated icon; settle() freezes it once the block finishes.
function makeThinkingRun(live = false) {
  const run = div("thinking-run");
  const head = div("thinking-head");
  const icon = div("think-icon");
  icon.innerHTML = thinkIconSvg(live);
  head.appendChild(icon);
  head.appendChild(document.createTextNode("thinking"));
  const body = div("thinking-body");
  run.appendChild(head);
  run.appendChild(body);
  head.addEventListener("click", () => {
    run.classList.toggle("expanded");
    head.setAttribute("aria-expanded", String(run.classList.contains("expanded")));
  });
  asButton(head, { expanded: false });
  const settle = () => { icon.innerHTML = thinkIconSvg(false); };
  return { run, body, settle };
}

export function handleStreamEvent(conv, ev) {
  const e = ev.event;
  if (!e) return;
  if (e.type === "content_block_start") {
    const cb = e.content_block ?? {};
    const parent = ensureLiveMsg(conv);
    if (cb.type === "text") {
      const el = div("text-block");
      parent.appendChild(el);
      ensureMsgCopy(parent);
      conv.liveBlocks[e.index] = { el, kind: "text", text: "" };
    } else if (cb.type === "thinking") {
      const { run, body, settle } = makeThinkingRun(true);
      parent.appendChild(run);
      conv.liveBlocks[e.index] = { el: body, kind: "thinking", text: "", settle };
    } else if (cb.type === "tool_use") {
      const { run, summary, result } = makeToolRun(conv, cb.id, cb.name);
      // Adjacent shell calls coalesce into one block (shellBlock.js); anything
      // else — and a lone Bash — appends exactly as it always did.
      placeShellRun(parent, run, cb.name);
      startRun(conv, cb.id, cb.name, "");
      conv.currentAction = cb.name;
      activityLabel(conv, cb.name);
      if (conv.busy && conv === getCurrent()) applyStatusBar();
      // Tool runs append inside liveMsg, not via convs.append — tell the fold
      // ("Running ${tool}…", tool-call count) directly.
      refreshFold(conv);
      conv.liveBlocks[e.index] = {
        el: summary,
        kind: "tool_use",
        id: cb.id,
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
    // Text blocks stick the scroll from inside the frame drain; the branches
    // below are one cheap write each and settle it for themselves.
    const stick = b.kind !== "text" && conv === getCurrent() && scrolledToBottom();
    if (e.delta?.type === "text_delta" && (b.kind === "text" || b.kind === "thinking")) {
      b.text += e.delta.text;
      if (b.kind === "text") scheduleBlock(conv, b);
      else b.el.textContent = b.text;
    } else if (e.delta?.type === "thinking_delta" && b.kind === "thinking") {
      b.text += e.delta.thinking ?? "";
      b.el.textContent = b.text;
    } else if (e.delta?.type === "input_json_delta" && b.kind === "tool_use") {
      b.json += e.delta.partial_json ?? "";
      try {
        const parsed = JSON.parse(b.json);
        b.el.textContent = toolSummary(b.name, parsed);
        // Before the TodoWrite branch below rewrites the visible summary —
        // the fold wants the tool's own hint, not "3/5 done".
        b.run.dataset.thint = b.el.textContent;
        updateRun(conv, b.id, b.el.textContent, parsed);
        noteTask(conv, b.name, b.id, parsed);
        // The verbatim command, for the block's "run it yourself" button — the
        // visible summary above is clipped and would run a truncated line.
        noteShellCommand(b.run, parsed);
        if (b.name === "TodoWrite" && Array.isArray(parsed.todos) && b.result) {
          renderTodos(b.result, parsed.todos);
          // Same delta, same data: the docked strip (todoStrip.js) can never
          // disagree with the inline card because they are drawn from one
          // parse. The run is the click-through anchor for every item this
          // update started work on.
          noteTodos(conv, parsed.todos, b.run);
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
        // tool result confirms the change landed on disk. Only a string is a
        // path: a model can emit a non-string `file_path` (the crash Claude
        // Code 2.1.229 fixed on its own side), and `dataset` stringifies
        // whatever it's given — so an object would send claudeEdited off to
        // open "[object Object]".
        if (b.diffed && typeof parsed.file_path === "string" && parsed.file_path) {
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
    if (b?.kind === "text") renderBlockFinal(b);
    else if (b?.kind === "thinking") b.settle?.();
  } else if (e.type === "message_stop") {
    // Belt and braces: a stream cut short never emits content_block_stop.
    finalizeLive(conv);
  }
}

// --- Slash-command wire tags ---
// The CLI executes slash commands server-side and reflects them back inside
// user messages as pseudo-XML: the invocation as <command-name>/<command-args>
// (parseCommandEcho, rewindProto.js — shared with the echo→pill uuid binding),
// the output as <local-command-stdout>/<local-command-stderr>. Same contract
// (and regexes) as the VS Code extension's webview.

export function parseLocalOutput(text) {
  const err = text.match(/<local-command-stderr>([\s\S]*?)<\/local-command-stderr>/);
  if (err) return { result: err[1].trim(), isError: true };
  const out = text.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
  if (out) return { result: out[1].trim(), isError: false };
  return null;
}

/// A --replay-user-messages echo arriving during attach-replay: the composer
/// bubble it once confirmed left with the log clear, so this render IS the
/// user's side of the replayed conversation. Slash invocations keep their
/// command-pill shape, the CLI's interrupt marker reads as a sys-line, and a
/// plain prompt becomes a rewind-target bubble (the echo carries the uuid).
export function renderReplayUser(conv, uuid, text) {
  const cmd = parseCommandEcho(text);
  if (cmd) {
    // The echo carries the uuid for pills too — a command turn is as valid a
    // rewind point as a prose prompt.
    const pill = div("msg user cmd", cmd);
    decorateUserBubble(conv, pill, uuid, cmd);
    append(conv, pill);
    return;
  }
  if (/^\[Request interrupted/.test(text)) {
    append(conv, div("sys-line", "request interrupted by user"));
    return;
  }
  const bubble = div("msg user", text);
  decorateUserBubble(conv, bubble, uuid, text);
  append(conv, bubble);
}

/// A cross-session peer message (peerMsg.js): another Claude session's
/// SendMessage, injected over the recipient's messaging socket. Rendered as an
/// attributed card — never as the local user's bubble, and never a rewind
/// target (the user didn't write it, rewinding "their" turn away would be
/// surprising). The body is plain text on purpose: peer content is another
/// model's output and gets no markup privileges beyond what any user bubble has.
export function peerMessageCard(peer) {
  const card = div("msg peer-msg");
  card.appendChild(div("peer-from", `⇄ from ${peer.label}`));
  if (peer.body) card.appendChild(div("peer-body", peer.body));
  return card;
}

/// `conv` is optional and exists only so the /context header this already
/// parses can be remembered for the context bar (#9) — the exact used/limit
/// figures, recorded rather than re-parsed or re-requested later.
export function slashResultCard(result, isError, conv = null) {
  if (!isError) {
    const ctx = parseContextOutput(result);
    if (ctx) {
      if (conv && ctx.head) conv.contextHead = ctx.head;
      return renderContextCard(ctx);
    }
  }
  const card = div("slash-result" + (isError ? " error" : ""));
  const clean = result.replace(ANSI_RE, "").slice(0, 8000);
  if (isError) card.textContent = clean;
  else renderMarkdown(card, clean);
  return card;
}

// --- Context-window tracking (the "session" usage ring) ---
// Every assistant message reports the tokens that went into it. Their sum is
// how full the context window was for that turn — cached tokens included, since
// they still occupy the window. The CLI doesn't tell us the window size, so
// infer it: the 1M-context variants tag themselves in the model id, and the
// Fable/Mythos models have a 1M window natively.
function contextLimit(conv) {
  return /\[1m\]|-1m\b|fable|mythos/i.test(conv.model ?? "") ? 1_000_000 : 200_000;
}

export function trackContextUsage(conv, usage) {
  if (!usage) return;
  const used =
    (usage.input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.output_tokens ?? 0);
  if (!used) return;
  conv.contextPct = Math.min(100, (used / contextLimit(conv)) * 100);
  if (conv === getCurrent()) setSessionUsage(conv.contextPct);
}

// Fallback renderer for complete messages (subagent turns). Main-session turns
// are already rendered from stream_events.
export function handleAssistant(conv, m) {
  if (m.parent_tool_use_id == null) {
    // Which element did this uuid render as? Kept so a later system
    // model_refusal_fallback can retract it.
    const rendered = conv.liveMsg ?? conv.lastMsgEl;
    if (m.uuid && rendered) (conv.msgEls ??= new Map()).set(m.uuid, rendered);
    // Slash-command output (/context, /usage, …) arrives as a synthetic
    // assistant message with no stream events; real turns stream live.
    if (m.message?.model === "<synthetic>") {
      const txt = userText(m.message?.content);
      if (txt) append(conv, slashResultCard(txt, false, conv));
    }
    return;
  }
  // Attribution resolves through conv.taskMeta — every Task id seen so far,
  // including ones inside forwarded subagent content — so a depth-2+ message
  // still labels with the subagent that sent it. The message's own
  // subagent_type / task_description (2.1.219) win when present.
  const pid = m.parent_tool_use_id;
  const meta = conv.taskMeta?.get(pid);
  const via = m.subagent_type ?? meta?.type ?? null;
  const viaDesc = m.task_description ?? meta?.desc ?? null;
  // Everything the subagent said collects under its Task's disclosure — text
  // as transcript markdown, thinking styled like top-level thinking, tools as
  // chips (nested Tasks disclosing recursively). Only when the spawning Task
  // never rendered here does the flat via-tagged chip fallback apply, and then
  // prose has nowhere sensible to land, so it is skipped as before.
  const body = subagentBody(conv, pid);
  for (const block of m.message?.content ?? []) {
    if (block.type === "tool_use") {
      noteTask(conv, block.name, block.id, block.input);
      const chip = toolChip(block.name, block.input, body ? null : via, body ? null : viaDesc);
      // A Task chip always gets its disclosure shell — even on the flat
      // fallback path, so a depth-2 message can still find its parent's
      // chipEl and nest under it.
      const elm = block.name === "Task" ? subChipWrap(conv, chip, block.id) : chip;
      if (body) body.appendChild(elm);
      else append(conv, elm);
      // Track it under the Task that spawned it, so the running list shows
      // which subagent is doing what. Replay must not resurrect long-finished
      // calls.
      if (!conv.replaying) {
        startRun(conv, block.id, block.name, toolSummary(block.name, block.input), pid);
        updateRun(conv, block.id, toolSummary(block.name, block.input), block.input);
      }
    } else if (body && block.type === "text" && block.text) {
      const t = div("text-block");
      renderMarkdown(t, block.text);
      linkifyPaths(t);
      body.appendChild(t);
    } else if (body && block.type === "thinking" && block.thinking) {
      const { run, body: tb } = makeThinkingRun();
      tb.textContent = block.thinking;
      body.appendChild(run);
    }
  }
  if (body) {
    capSubBody(body);
    if (!conv.replaying) markSubLive(conv, pid);
  }
}

// --- Transcript replay (resume) ---
// Render a prior session's turns (from session_transcript) into a conversation's
// log, so resume shows where we left off. "Light" fidelity: user prompts,
// assistant text + thinking, and tool calls as collapsed one-line chips — no
// tool output (that's scrollback noise on a long session).

export function userText(content) {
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
  ensureTurnHeading(msg, "Claude");
  let has = false;
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && b.text) {
      const el = div("text-block");
      renderMarkdown(el, b.text);
      linkifyPaths(el); // a replayed turn's paths link like a live one's (#7)
      msg.appendChild(el);
      ensureMsgCopy(msg);
      has = true;
    } else if (b.type === "thinking" && b.thinking) {
      const { run, body } = makeThinkingRun();
      body.textContent = b.thinking;
      msg.appendChild(run);
      has = true;
    } else if (b.type === "tool_use") {
      // A resumed session that ran twenty commands in a turn folds them the
      // same way the live path does — settled, so the block opens closed.
      const chip = toolChip(b.name, b.input);
      placeShellChip(msg, chip, b.name);
      // A resumed session's todo list is the list it left off with: replaying
      // the transcript's TodoWrite calls in order rebuilds both the strip and
      // its click-through anchors (the chip stands in for the live tool run).
      if (b.name === "TodoWrite" && Array.isArray(b.input?.todos)) {
        noteTodos(conv, b.input.todos, chip);
      }
      has = true;
    }
  }
  if (has) append(conv, msg);
}

// How many transcript records render per frame. Markdown + DOM for a full
// 400-turn resume in one go stalls the webview for seconds on big sessions;
// chunking yields to the compositor between batches so the window stays alive.
const HISTORY_CHUNK = 40;

export async function renderHistory(conv, records) {
  // A resume that starts while a previous render is still chunking must win:
  // each render bumps the conversation's generation and stale ones bail at the
  // next chunk boundary (the log was already cleared out from under them).
  const gen = (conv.histGen = (conv.histGen ?? 0) + 1);
  for (let i = 0; i < records.length; i++) {
    if (i > 0 && i % HISTORY_CHUNK === 0) {
      await new Promise((r) => requestAnimationFrame(() => r()));
      if (conv.histGen !== gen) return;
    }
    const rec = records[i];
    if (rec.role === "user") {
      const text = userText(rec.content);
      if (!text) continue;
      // Peer-injected turns (cross-session SendMessage) keep their attribution
      // in resumed transcripts too — and stay out of the prompt history and the
      // rewind targets, exactly like the live path in claude.js.
      const peer = parsePeerMessage(text);
      if (peer) {
        append(conv, peerMessageCard(peer));
        continue;
      }
      const cmd = parseCommandEcho(text);
      const out = cmd ? null : parseLocalOutput(text);
      if (cmd) {
        const pill = div("msg user cmd", cmd);
        if (rec.uuid) decorateUserBubble(conv, pill, rec.uuid, cmd);
        append(conv, pill);
      }
      else if (out) { if (out.result) append(conv, slashResultCard(out.result, out.isError, conv)); }
      else {
        const bubble = div("msg user", text);
        // Transcript records carry their uuid (session_transcript), so
        // resumed prompts are rewind targets exactly like live ones.
        if (rec.uuid) decorateUserBubble(conv, bubble, rec.uuid, text);
        append(conv, bubble);
        pushHistory(conv, text); // resumed prompts are reachable via ↑ too
      }
    } else if (rec.role === "assistant") {
      renderAssistantHistory(conv, rec.content);
    }
  }
}
