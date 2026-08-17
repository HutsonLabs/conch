// Conversation registry for the Claude chat panel. One conversation per
// anchored workspace (claude.js binds them to anchors); `current` is the one
// mounted in the visible #chat-log, the rest accumulate off-screen in their own
// logEl. This module owns the conv shape and the append/scroll plumbing every
// other chat module renders through.
import { div } from "./dom.js";
import { turnTarget, refreshFold } from "./focusFold.js";
import { scheduleRail } from "./turnRail.js";
import { getSetting } from "./settings.js";
import { getUiState } from "./uistate.js";
import { savedDraft } from "./composerDraft.js";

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
    logEl: div("chat-conv" + (getSetting("claudeFocusView") ? " focus" : "")),
    // Focus-view turn grouping (focusFold.js): the current turn's container
    // and body, plus the "a user message just landed, open a fold on the next
    // append" latch. Self-healing on log clears — see turnTarget.
    turnEl: null,
    turnBody: null,
    turnPending: false,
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
    // Same hold-the-latest treatment for the auto-answered control subtypes
    // (mcp_message, elicitation, …): answering replayed frames would write
    // duplicate responses into the FIFO, so only one still pending at the
    // sentinel gets answered (claude.js endReplay).
    replayCtl: null,
    replayBusy: false,
    // True while replaying an agent we already know is stopped, so the stream
    // ending reads as "end of recording" rather than "session died".
    expectExit: false,
    projectCwd: cwd ?? null, // for @-file search + welcome/header
    model: null,
    slashCommands: null, // names the CLI advertised in the system init message
    // Command metadata the CLI supplied (initialize handshake, or a future
    // init message carrying objects), keyed by name: {desc, src} — src being
    // the popup badge's provenance (typeahead.commandSource). Custom commands
    // (.claude/commands/*) only ever get their description from here.
    slashDescs: new Map(),
    // Every creation path overwrites this with the user's default / the
    // anchor's stored mode before the conv is used.
    permModeVal: "default",
    // Picker selections, remembered per conversation. "" = let the CLI decide
    // (effort defaults to medium rather than unset).
    modelVal: "",
    effortVal: "medium",
    contextPct: null, // context-window fill, from the last assistant usage report
    // The exact `model · used/limit tokens (pct%)` header of the last /context
    // the user ran, as contextCard.js parsed it. Only ever shown beside the
    // live estimate above (contextDrift.contextLabel) — it is authoritative
    // when fresh and stale the moment the next turn lands.
    contextHead: null,
    // The branch this conversation started on, filled in by the context bar
    // (#9) the first time a git snapshot for its workspace is seen. Null for a
    // conversation whose workspace isn't a repo — which is why "the branch
    // changed" needs both ends before it says anything.
    startBranch: null,
    liveMsg: null, // container div for the in-flight assistant turn
    lastMsgEl: null, // the previous turn's container, for uuid bookkeeping
    liveBlocks: {}, // content_block index -> {el, kind, text}
    toolRuns: new Map(), // tool_use_id -> run element
    // Every Task tool_use id seen anywhere — including inside forwarded
    // subagent content — so a depth-2+ message's parent_tool_use_id resolves
    // to the right chip (stream.js; protocol notes §3).
    taskMeta: new Map(), // task tool_use_id -> {type, desc}
    msgEls: new Map(), // message uuid -> element, for retraction + rewind targets
    initReqId: null, // request_id of the in-flight initialize handshake
    // Client→CLI control requests awaiting their control_response, keyed by
    // request_id (controlProto.settleControlResponse). Survives re-attach —
    // the answer can arrive through the replayed stream.
    pendingCtl: new Map(),
    // User rows rendered but not yet confirmed by their --replay-user-messages
    // echo (which carries the uuid rewind needs). See rewind.js.
    echoPending: [],
    rewindCard: null, // the open rewind confirm card, one per conversation
    running: new Map(), // tool_use_id -> in-flight entry; see running.js
    permCards: new Map(), // request_id -> card element
    lastResume: null, // last resume attempt (for fork-on-conflict retry)
    queue: [], // messages typed while busy: {text, atts, row, tag}
    history: [], // prompts sent (plus replayed transcript prompts), oldest first
    histIdx: -1, // -1 = not browsing history; otherwise index into history
    // The composer's in-progress text for this conversation: stashed on tab/
    // anchor switch, doubling as the pre-browse text while ↑/↓ history browsing
    // (composerDraft.js). Seeded from uistate so it survives a restart.
    draft: savedDraft(getUiState().chatDrafts, key),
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
  // Focus-view turn grouping: user messages land at the root (and close the
  // current turn); everything between two of them shares a per-turn container.
  // The structure is always built — it costs nothing unfolded, and it means
  // the toggle can fold turns that finished long before it flipped.
  const target = turnTarget(conv, el);
  target.appendChild(el);
  if (target !== conv.logEl) refreshFold(conv);
  // The chapter rail gains and relabels markers as turns arrive. Coalesced
  // onto a frame, and a no-op while the rail is closed (turnRail.js), so the
  // default — closed — costs one function call per append.
  scheduleRail(conv);
  if (stick) log.scrollTop = log.scrollHeight;
}

/// Record a sent prompt in the conversation's ↑/↓ history and leave browse mode.
export function pushHistory(conv, text) {
  if (!text) return;
  if (conv.history[conv.history.length - 1] !== text) conv.history.push(text);
  conv.histIdx = -1;
  conv.draft = "";
}
