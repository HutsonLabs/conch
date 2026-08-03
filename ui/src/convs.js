// Conversation registry for the Claude chat panel. One conversation per
// anchored workspace (claude.js binds them to anchors); `current` is the one
// mounted in the visible #chat-log, the rest accumulate off-screen in their own
// logEl. This module owns the conv shape and the append/scroll plumbing every
// other chat module renders through.
import { div } from "./dom.js";

export const GLOBAL_KEY = "__global__";

export const convs = new Map(); // key -> conv
let current = null;

export const getCurrent = () => current;
export const setCurrent = (conv) => {
  current = conv;
};

export const log = document.getElementById("chat-log");

/// A workspace's conversations share the anchor's key: the first is the key
/// itself, the ones opened as extra tabs are "<key>#2", "#3"… Only the first
/// is `primary` — the one whose agent and session id are stored on the anchor
/// and restored at launch.
export const baseKeyOf = (key) => key.split("#")[0];

export function makeConv(key, anchorId, cwd) {
  return {
    key,
    anchorId, // null for the global (anchorless) conversation
    primary: !!anchorId && !key.includes("#"),
    title: key.includes("#") ? `Chat ${key.split("#")[1]}` : "Chat",
    // A name the user typed, which the first-prompt namer must not overwrite.
    // It goes to the CLI's own /rename so it outlives us; `pendingRename` holds
    // one that couldn't be sent yet (no session, or a turn in flight).
    titleUserSet: false,
    pendingRename: null,
    logEl: div("chat-conv"),
    started: false,
    busy: false,
    // True while an agent spawn is in flight (any path: send, resume,
    // background start) — sends arriving during it queue instead of racing a
    // second spawn (sendState.js runSpawn).
    starting: false,
    // Results the stream will emit that belong to superseded turns (failed
    // interrupt, /rename) — swallowed instead of clearing the live turn's
    // busy (sendState.js turn accounting).
    staleResults: 0,
    gen: null, // attach generation, to ignore a replaced stream's stale exit
    sessionId: null,
    // The detached agent this conversation is attached to, and the host it
    // lives on (null = local). See docs/detached-agents.md.
    agentId: null,
    conn: null,
    // Attach replays the agent's whole stream before going live. While that's
    // running we hold back permission prompts (an answered one leaves no trace
    // in out.ndjson, so every historical prompt would render as pending) and
    // keep only the last unanswered one, resolved at the replay sentinel.
    replaying: false,
    replayReq: null,
    replayBusy: false,
    // True while replaying an agent we already know is stopped, so the stream
    // ending reads as "end of recording" rather than "session died".
    expectExit: false,
    projectCwd: cwd ?? null, // for @-file search + welcome/header
    model: null,
    // Every creation path overwrites this with the user's default / the
    // anchor's stored mode before the conv is used.
    permModeVal: "default",
    // Picker selections, remembered per conversation. "" = let the CLI decide
    // (effort defaults to medium rather than unset).
    modelVal: "",
    effortVal: "medium",
    contextPct: null, // context-window fill, from the last assistant usage report
    liveMsg: null, // container div for the in-flight assistant turn
    liveBlocks: {}, // content_block index -> {el, kind, text}
    toolRuns: new Map(), // tool_use_id -> run element
    running: new Map(), // tool_use_id -> in-flight entry; see running.js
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

export const nextReqId = (conv) => `req_${++conv.reqCounter}_${conv.sessionId ?? conv.key}`;

export function scrolledToBottom() {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 40;
}

export function append(conv, el) {
  const stick = conv === current && scrolledToBottom();
  conv.logEl.appendChild(el);
  if (stick) log.scrollTop = log.scrollHeight;
}

/// Record a sent prompt in the conversation's ↑/↓ history and leave browse mode.
export function pushHistory(conv, text) {
  if (!text) return;
  if (conv.history[conv.history.length - 1] !== text) conv.history.push(text);
  conv.histIdx = -1;
  conv.draft = "";
}
