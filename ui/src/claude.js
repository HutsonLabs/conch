// Claude Code chat panel. Renders the CLI's stream-json NDJSON events.
// Protocol reference: `claude -p --input-format stream-json --output-format
// stream-json --include-partial-messages --verbose`.
//
// The panel is bound to the active anchor: each anchored workspace has its own
// conversation (session, log DOM, busy/streaming state), kept alive when you
// switch away. Backend events are tagged with an anchor id and routed to the
// matching conversation; the active one is mounted in the visible log, the rest
// accumulate off-screen. Sessions without an anchor use the "__global__" key.
//
// This module is the orchestrator: pickers, composer, session lifecycle, and
// event routing. The pieces live in their own modules — convs.js (registry),
// stream.js (event rendering), permCard.js (approvals), chatStatus.js (status
// bar / busy), notify.js (badges + OS notifications), attachments.js (images,
// PDFs, and text files).
import { invoke, listen } from "./tauri.js";
import { setSessionUsage } from "./usage.js";
import {
  activePath,
  activeConn,
  activeAnchor,
  allAnchors,
  connLabel,
  onAnchorChange,
  updateAnchor,
  anchorName,
  activeRepoAnchor,
  addChildAnchor,
} from "./anchors.js";
import { showMenu, showMenuBelow } from "./menu.js";
import { getUiState, saveUiState } from "./uistate.js";
import { getSetting, setSettings } from "./settings.js";
import { div, el, mkBtn, sectionHeader, timeAgo, tildify, blockInComposer } from "./dom.js";
import { toast, confirmDialog } from "./toast.js";
import { explainResultError, resultErrorText } from "./resultErrors.js";
import {
  GLOBAL_KEY, convs, getCurrent, setCurrent, log, append, makeConv,
  nextReqId, pushHistory, baseKeyOf,
} from "./convs.js";
import { TabStrip } from "./tabstrip.js";
import { initNotifications, isBackground, notify, badge } from "./notify.js";
import { applyStatusBar, setStatus, refreshSendButton, setBusy } from "./chatStatus.js";
import {
  runSend,
  deliverTurn,
  runSpawn,
  supersedeTurn,
  resultArrived,
  resetTurns,
  removeQueued,
  SENT,
} from "./sendState.js";
import { clearRuns, runCount, tickRunningPop, taskEvent } from "./running.js";
import {
  autoControlResponse, declineNotice, versionOlder, addPendingControl, settleControlResponse,
  rejectPendingControl, failPendingControls,
} from "./controlProto.js";
import {
  handleStreamEvent, handleAssistant, trackContextUsage, attachToolResult,
  finalizeLive, userText, parseLocalOutput, slashResultCard, renderHistory,
  renderReplayUser, peerMessageCard,
} from "./stream.js";
import { parsePeerMessage } from "./peerMsg.js";
import { contextFromUsage, renderContextCard } from "./contextCard.js";
import { renderMarkdown } from "./markdown.js";
import { initRewind, noteUserBubble, bindUserEcho } from "./rewind.js";
import { truncateIndex, messageExcerpt } from "./rewindProto.js";
import {
  initSideQuestion, openSideQuestions, clearSideQuestions, refreshSideQuestions,
} from "./sideQuestion.js";
import { handleControlRequest } from "./permCard.js";
import { announce, ensureTurnHeading } from "./a11y.js";
import { renderElicitCard, renderDialogCard } from "./elicitCard.js";
import { SUPPORTED_DIALOG_KINDS } from "./elicitProto.js";
import {
  refreshFold, refreshAllFolds, setAllFolds, moveFoldFocus, toggleFocusedFold, clearFoldState,
} from "./focusFold.js";
// Docked chat chrome: the todo strip (#8) and the chapter rail (#5). Both are
// threshold-gated and off by default; their per-session open state lives in
// chatChrome.js, wiped at launch the same way the folds are.
import { initTodoStrip, refreshTodoStrip, resetTodos } from "./todoStrip.js";
import { initTurnRail, refreshRail } from "./turnRail.js";
// The shared context bar (#9): workspace / branch / editor / shell / context
// fill for the conversation on screen, and what to do when they disagree.
import { initContextBar, refreshContextBar } from "./contextBar.js";
import { clearChromeState } from "./chatChrome.js";
import {
  initDiffInbox,
  refreshDiffInbox,
  resetSessionEdits,
  clearInboxReview,
} from "./diffInboxPanel.js";
import {
  addAttachmentFile, handlePaste, buildContent, getPendingAttachments, clearPendingAttachments,
} from "./attachments.js";
import { FILE_ACCEPT } from "./attachKinds.js";
import { stashDraft, restoreDraft, withDraft } from "./composerDraft.js";
import {
  mintAgentId, listAgents, patchAgentMeta, stopAgent, forgetAgent, renderAgents,
  stopAllAgents, clearAllAgents, renderExternalSessions,
} from "./agents.js";
import { asButton } from "./a11y.js";
import { renderShells, filterShells } from "./shellsView.js";
import { listShellSessions, killSessions } from "./shellPersist.js";
import { openPaneKeys, terminalSelection, lastFailedCommand } from "./terminals.js";
// Selection → chat (#6): the composer's own doors onto the same three
// handoffs the editor's and the terminal's menus offer, so the gesture is
// reachable from whichever pane the user happens to be looking at.
import { mentionOpenFile, canMentionOpenFile, editorSelectionSpan, openInEditor } from "./editor.js";
import { terminalSelectionBlock, failedCommandBlock } from "./handoff.js";
import { initChatLinks } from "./chatLinks.js";
import { ensureWorktreeTrust } from "./claudeTrust.js";
import {
  matchesFilter, filterSessions, filterAgents, groupSessions, moveHighlight,
  externalSessions, filterExternal,
} from "./sessionsList.js";
import { runReattachPass, makeReattachScheduler, markUnsent, isReattachTarget } from "./reattach.js";
import { routeEvent, beginAttach, settleAttach, adoptState, resetReplayState } from "./genGate.js";
import { slashQuery, makeDebouncedSearch, normalizeCommands } from "./typeahead.js";
// The "/" popup's testable half (#63): badges, footer, key dispatch, ⌘↵.
import { srcBadge, slashFooter, popKeyAction, openSkillDoc } from "./slashPop.js";
import { homeOf } from "./pathDetect.js";
import { fileExists } from "./termLinks.js";

const input = document.getElementById("chat-input");
const sendBtn = document.getElementById("chat-send");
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
  const v = getSetting("claudePermMode");
  return [...permMode.options].some((o) => o.value === v) ? v : "default";
}
permMode.value = permDefault();
syncPermTint();

// The permission select is hidden; this icon button opens its options as a
// popup menu (same pattern as the model chip). The selected mode is the
// highlighted row; the ✓ on the right marks (and sets) the default.
const permBtn = document.getElementById("perm-btn");
permBtn.addEventListener("click", (ev) => {
  showMenuBelow(ev, permBtn, [...permMode.options].map((o) => ({
    label: o.textContent,
    selected: o.value === permMode.value,
    check: {
      on: o.value === permDefault(),
      title: "Set as default for new conversations",
      run: () => setSettings({ claudePermMode: o.value }),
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
  showMenuBelow(ev, effortBtn, [...effortPick.options].map((o) => ({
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
// The picker's filter comes from the classifier's own tables (attachKinds.js),
// so what it offers and what attaches can't drift apart.
fileInput.setAttribute("accept", FILE_ACCEPT);
fileInput.addEventListener("change", () => {
  for (const f of fileInput.files) addAttachmentFile(f);
  fileInput.value = "";
  input.focus();
});
plusBtn.addEventListener("click", (ev) => {
  // Read once, at open time: each of the three handoffs appears only when it
  // would carry something, so the menu never offers a row that quietly inserts
  // nothing (the same rule the terminal's own menu follows).
  const editorSpan = editorSelectionSpan();
  const termSel = terminalSelection();
  const failed = lastFailedCommand();
  const failedBlock = failed ? failedCommandBlock(failed) : "";
  showMenuBelow(ev, plusBtn, [
    { label: "Upload from computer…", run: () => fileInput.click() },
    {
      label: "Add file context (@)",
      run: () => {
        const at = input.selectionStart ?? input.value.length;
        insertAt(at, at, (input.value && !/\s$|^$/.test(input.value.slice(0, at)) ? " @" : "@"));
        updatePop();
      },
    },
    ...(canMentionOpenFile()
      ? [{
          // The line numbers are in the label because the mention is about to
          // put them in the message: "lines 12–40" is checkable at a glance,
          // `@src/x.js#L12-40` after the fact is not.
          label: editorSpan
            ? `Mention editor selection (lines ${editorSpan.start}–${editorSpan.end})`
            : "Mention the open file",
          run: () => mentionOpenFile(),
        }]
      : []),
    ...(termSel
      ? [{
          label: "Add terminal selection",
          run: () => blockInComposer(terminalSelectionBlock(termSel)),
        }]
      : []),
    ...(failedBlock
      ? [{
          label: `Add last failed command (exit ${failed.exit})`,
          run: () => blockInComposer(failedBlock),
        }]
      : []),
    "-",
    {
      label: (composerExpanded ? "✓ " : "  ") + "Expand composer",
      run: toggleComposerExpand,
    },
    {
      label: (getSetting("claudeFocusView") ? "✓ " : "  ") + "Focus view",
      run: toggleFocusView,
    },
    // The fold-wide actions only exist while there are folds to act on, so
    // they appear with the view rather than sitting there inert. Same pair of
    // calls the ⌥-click gesture on a fold row makes.
    ...(getSetting("claudeFocusView")
      ? [
          { label: "  Expand all turns", run: () => foldAll(true) },
          { label: "  Collapse all turns", run: () => foldAll(false) },
        ]
      : []),
  ]);
});

// --- Focus view (protocol notes §1) ----------------------------------------
// A global toggle: show only the user's prompts and Claude's final responses,
// with each turn's intermediate activity behind a fold row (focusFold.js). The
// CLI is told too, via apply_flag_settings — on toggle for live sessions, and
// after the initialize handshake / re-attach while enabled.

function sendViewMode(conv, enabled) {
  return invoke("agent_control", {
    anchorId: conv.key,
    msg: {
      type: "control_request",
      request_id: nextReqId(conv),
      request: {
        subtype: "apply_flag_settings",
        settings: { viewMode: enabled ? "focus" : null },
      },
    },
  });
}

/// Flip Focus view everywhere. One function behind every entry point — the
/// "+"-menu row above and the ⌃⌥F chord (keys.js) — so they cannot drift.
export function toggleFocusView() {
  const enabled = !getSetting("claudeFocusView");
  setSettings({ claudeFocusView: enabled });
  for (const conv of convs.values()) {
    conv.logEl.classList.toggle("focus", enabled);
    // Folding is CSS-driven, so turns completed before the flip only need
    // their summaries computed, not a rebuild.
    if (enabled) refreshAllFolds(conv);
    if (conv.started) sendViewMode(conv, enabled).catch(() => {});
  }
  if (getCurrent()) log.scrollTop = log.scrollHeight;
}

// --- Fold controls ---------------------------------------------------------
// Three entry points onto the same three focusFold operations: the "+"-menu
// rows above, the ⌥-click gesture on a fold row (focusFold.js owns that one,
// since the row is its element), and the ⌃⌥ chords in keys.js. All of them act
// on the conversation on screen — a background conversation renders into a
// detached log the user isn't looking at.
//
// The keyboard pair report whether they did anything, so keys.js can decline
// the chord and leave it untouched when there are no folds (Focus view off, or
// a conversation that hasn't run a turn yet).

/// Expand or collapse every turn of the visible conversation.
export function foldAll(open) {
  const conv = getCurrent();
  if (conv) setAllFolds(conv, open);
}

/// ⌃⌥↑ / ⌃⌥↓ — move focus between fold rows.
export function foldNav(dir) {
  const conv = getCurrent();
  return !!conv && moveFoldFocus(conv, dir);
}

/// ⌃⌥⏎ — expand/collapse the focused fold (the last one when focus is elsewhere).
export function foldToggle() {
  const conv = getCurrent();
  return !!conv && toggleFocusedFold(conv);
}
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
// The "[1m]" suffix is the CLI's 1M-context variant; only opus and sonnet
// have one, so fable/haiku appear once.
// Exported so the settings modal's "Model" picker offers exactly this list.
export const MODELS = ["", "opus", "opus[1m]", "sonnet", "sonnet[1m]", "haiku", "fable"];

// The model the *next* conversation starts on. Seeded from the preference; a
// workspace that remembered its own model overrides it in switchTo.
function modelDefault() {
  const v = getSetting("claudeModel");
  return MODELS.includes(v) ? v : "";
}
let modelVal = modelDefault();

function pickModel(v) {
  modelVal = v;
  const current = getCurrent();
  if (current) {
    current.modelVal = v;
    renderHeader(current);
  }
}

modelEl.addEventListener("click", (ev) => {
  showMenuBelow(ev, modelEl, MODELS.map((m) => ({
    label: (m === modelVal ? "✓ " : "  ") + (m || "default"),
    run: () => pickModel(m),
  })));
});

// --- Client→CLI control requests with correlated responses -----------------
// The panel's own control_requests that expect an answer (rewind_files — notes
// §5) register in conv.pendingCtl before the write; the control_response case
// of the router settles them (controlProto.settleControlResponse). Fire-and-
// forget requests (interrupt, set_permission_mode, apply_flag_settings) keep
// their bare invoke, and initialize keeps its bespoke initReqId path.

const CONTROL_TIMEOUT_MS = 20_000;

function sendControlRequestWithId(conv, request, timeoutMs = CONTROL_TIMEOUT_MS) {
  const reqId = nextReqId(conv);
  const promise = new Promise((resolve, reject) => {
    addPendingControl(conv.pendingCtl, reqId, resolve, reject);
  });
  // The timeout owns no timer bookkeeping: rejecting an already-settled
  // request is a no-op, so a late timer just fizzles.
  setTimeout(
    () => rejectPendingControl(conv.pendingCtl, reqId, "control request timed out"),
    timeoutMs,
  );
  invoke("agent_control", {
    anchorId: conv.key,
    msg: { type: "control_request", request_id: reqId, request },
  }).catch((err) => rejectPendingControl(conv.pendingCtl, reqId, err));
  return { reqId, promise };
}

function sendControlRequest(conv, request, timeoutMs = CONTROL_TIMEOUT_MS) {
  return sendControlRequestWithId(conv, request, timeoutMs).promise;
}

/// Withdraw a request we sent: settle it locally as cancelled and tell the CLI
/// to stop working on it. `control_cancel_request` is a real client→CLI frame
/// — the same one the SDK writes when its caller aborts — so a side question
/// nobody will read doesn't keep burning a model call.
function cancelControlRequest(conv, reqId) {
  if (!reqId) return;
  rejectPendingControl(conv.pendingCtl, reqId, "cancelled");
  invoke("agent_control", {
    anchorId: conv.key,
    msg: { type: "control_cancel_request", request_id: reqId },
  }).catch(() => {});
}

// Interrupt the in-flight turn via the stream-json control protocol.
async function interrupt(conv) {
  if (!conv.started) return;
  setStatus(conv, "interrupting…");
  try {
    await invoke("agent_control", {
      anchorId: conv.key,
      msg: {
        type: "control_request",
        request_id: nextReqId(conv),
        request: { subtype: "interrupt" },
      },
    });
  } catch (err) {
    // The interrupt write goes through the same (possibly wedged) writer as
    // sends. If it can't be delivered, clear busy so the primary button
    // recovers from Stop — but the orphaned turn may still be running, and if
    // it ever finishes, its result must not clear busy for whatever the user
    // sends next (supersedeTurn; see sendState.js turn accounting).
    append(conv, div("err-line", String(err)));
    if (conv.busy) {
      supersedeTurn(conv);
      setBusy(conv, false);
    }
    setStatus(conv, "interrupt failed — agent may be stuck; restart it if it doesn't respond", "err");
  }
}

// The reconnect re-attach scheduler (created in init once the listeners
// exist); scheduleResync and the attach failure paths heal through it.
let reattacher = null;

/// Heal ONE conversation that fell behind the anchor's current attach, by way
/// of the shared re-attach scheduler.
///
/// Only for conversations that are actually re-attach targets. A pass only
/// touches `started && agentId` conversations, so triggering one for a conv
/// that isn't a target does nothing FOR it — its gen never moves, the next
/// event of the foreign stream classifies as resync again, and that repeats
/// for as long as the other agent keeps talking. Each of those is a global
/// pass: every other conversation's log cleared and rebuilt from a full
/// transcript replay, broadcast to all clients, on the rate limit's cadence —
/// the exact resync herd reattach.js exists to prevent. A non-target conv is
/// not claiming to hold a stream anyway; drop the event and let the next
/// replay head adopt it (that's what adoption is for).
///
/// Deferred out of the synchronous call stack, and this is load-bearing:
/// trigger() runs synchronously up to its first await, and so do
/// runReattachPass and attachAgent — so a resync verdict reached during
/// settleAttach's buffer drain would synchronously run resetForReplay +
/// beginAttach for a NEW attach inside the OLD attach's drain. The outer
/// settleAttach then returns false and attachAgent's catch calls endReplay on
/// a conversation that is now in a fresh replay: conv.replaying flips false,
/// so every replayed control_request renders as a live permission card for an
/// already-answered prompt, every replayed result re-fires notifications and
/// badges, and the held "not sent" rows land above the replay instead of
/// below. The microtask hop guarantees the drain, its settleAttach return, and
/// the caller's endReplay all complete first. Do not "simplify" it away.
///
/// "lag", not "reopen": the reason rate-limits healing passes, so a stream of
/// mid-join lines (or a persistently failing attach) cannot drive the
/// single-flight scheduler in a hot loop.
function scheduleResync(conv) {
  if (!isReattachTarget(conv)) return;
  queueMicrotask(() => reattacher?.trigger("lag"));
}

// The hooks genGate's router acts through. All claude:// events pass through
// routeEvent with these: superseded-gen events are dropped, events for a
// newer attach this client didn't start either adopt it from its head
// (adoptAttach: rebuild-as-replay, rebinding to that stream's agent) or
// schedule this client's own re-attach (resync — never adopt a stream joined
// mid-way), and events arriving while our own agent_attach is in flight are
// buffered until settleAttach re-routes them against coherent state.
const genHooks = {
  process: (conv, ev) => {
    if (ev.kind === "message") processMessage(conv, ev.m);
    else if (ev.kind === "stderr") processStderr(conv, ev.data);
    else processExit(conv);
  },
  adopt: (conv, gen, ev) => adoptAttach(conv, gen, ev?.agentId ?? null),
  resync: scheduleResync,
};

function handleMessage(p) {
  const conv = convs.get(p.anchorId);
  if (!conv) return; // event for a stopped/unknown session
  let m;
  try {
    m = JSON.parse(p.data);
  } catch {
    return;
  }
  routeEvent(
    conv,
    {
      kind: "message",
      gen: p.gen,
      // Carried so adoption can rebind to the agent the anchor now reads from:
      // the head of a foreign replay is the only place this client learns that
      // the anchor moved to a different agent.
      agentId: p.agentId ?? null,
      head: m.type === "hut_replay_begin",
      m,
    },
    genHooks,
  );
}

function processMessage(conv, m) {
  // The replay-head marker exists for the gen gate (it is the only point a
  // foreign attach may be adopted from); it renders nothing.
  if (m.type === "hut_replay_begin") return;
  // Anything arriving after a replayed permission prompt means the stream moved
  // on, so that prompt was already answered — drop it.
  if (conv.replaying && m.type !== "control_request" && m.type !== "hut_replay_end") {
    conv.replayReq = null;
    conv.replayCtl = null;
  }
  switch (m.type) {
    // Sentinel the attach script writes between the replayed history and the
    // live tail (see docs/detached-agents.md).
    case "hut_replay_end":
      endReplay(conv);
      return;
    case "system":
      if (m.subtype === "init") {
        conv.sessionId = m.session_id;
        // Record it on the agent too, so the agents view and a later resume
        // can name the session without re-reading the transcript.
        if (conv.agentId) patchAgentMeta(conv.agentId, { session_id: m.session_id }, conv.conn);
        conv.projectCwd = m.cwd ?? conv.projectCwd;
        conv.model = m.model ?? conv.model;
        // The CLI reports every slash command it supports here; the composer's
        // "/" popup lists them alongside the panel-local commands. Today the
        // entries are bare names (descriptions arrive via the initialize
        // handshake, mergeCommandDescs below); objects are tolerated too.
        if (Array.isArray(m.slash_commands)) {
          const cmds = normalizeCommands(m.slash_commands);
          conv.slashCommands = cmds.map((c) => c.name);
          mergeCommandDescs(conv, cmds);
        }
        // Remember the live session id on the anchor for lazy resume.
        if (conv.primary && m.session_id) {
          updateAnchor(conv.anchorId, { lastSessionId: m.session_id });
        }
        if (conv === getCurrent()) renderHeader(conv);
        const line = div("session-line");
        line.appendChild(div("spill sid", `session ${m.session_id?.slice(0, 8) ?? "?"}`));
        if (m.model) line.appendChild(div("spill", m.model));
        if (m.permissionMode) line.appendChild(div("spill", m.permissionMode));
        if (m.cwd) line.appendChild(div("scwd", tildify(m.cwd)));
        append(conv, line);
        // Failed MCP servers are silently absent from mcp_servers[]; say why
        // (notes §7). The other new init fields are tolerated by ignoring them.
        const mcpErr = mcpErrorLine(m.mcp_server_errors);
        if (mcpErr) append(conv, mcpErr);
      } else if (m.subtype === "compact_boundary") {
        append(conv, div("compact-divider", "context compacted"));
        // The window just shrank; the next assistant turn reports the new fill.
        conv.contextPct = null;
        if (conv === getCurrent()) setSessionUsage(null);
      } else if (TASK_SUBTYPES.has(m.subtype)) {
        // Background-task lifecycle (notes §4): the running popover tracks the
        // live set; completions leave a permanent line so a background
        // /code-review doesn't look like the turn simply ended. A completion
        // that carries a full report (a subagent's multi-KB markdown final
        // message) renders it as markdown under the status line — jammed into
        // the line's textContent it showed as one run of unformatted text.
        const line = taskEvent(conv, m);
        if (line) {
          append(conv, div(line.cls, line.text));
          if (line.body) {
            const report = div("msg assistant task-report");
            const t = div("text-block");
            renderMarkdown(t, line.body);
            report.appendChild(t);
            append(conv, report);
          }
        }
      } else if (m.subtype === "model_refusal_fallback") {
        retractMessages(conv, m.retracted_message_uuids);
      }
      break;
    case "control_request":
      // Replayed prompts are indistinguishable from pending ones (our answers
      // go to the FIFO, never to out.ndjson). Hold the latest; the sentinel
      // decides whether it was the one the agent is still blocked on. The
      // auto-answered subtypes get the same treatment — answering every
      // replayed frame would write duplicate responses.
      if (conv.replaying) {
        if (m.request?.subtype === "can_use_tool") conv.replayReq = m;
        else conv.replayCtl = m;
        break;
      }
      if (m.request?.subtype !== "can_use_tool") {
        handleProtocolRequest(conv, m);
        break;
      }
      handleControlRequest(conv, m);
      // A tool-permission prompt the user isn't watching: queue it (the card is
      // already in that conversation's log), badge, and notify. Never auto-answer.
      if (isBackground(conv)) {
        badge(conv, "needs-input");
        notify(conv, `${anchorName(conv.anchorId)} needs input`, m.request?.tool_name ?? "tool permission");
      }
      break;
    case "control_cancel_request":
      // The CLI withdrew a pending request: resolve its card, and make sure no
      // late click answers it — a cancelled request must get no response.
      cancelControl(conv, m.request_id);
      break;
    case "control_response":
      // initialize keeps its bespoke path — its answer needs router-side
      // processing (pending_* arrays for re-attach, notes §6); every other
      // client→CLI request resolves through the pending map (rewind_files).
      if (m.response?.request_id && m.response.request_id === conv.initReqId) {
        conv.initReqId = null;
        if (m.response.subtype === "success") handleInitResult(conv, m.response.response ?? {});
        break;
      }
      settleControlResponse(conv.pendingCtl, m);
      break;
    case "keep_alive":
      break; // heartbeat; ignore silently
    case "stream_event":
      handleStreamEvent(conv, m);
      break;
    case "assistant":
      trackContextUsage(conv, m.message?.usage);
      // The context bar carries the same fill the ring does, so it follows the
      // same report — a few times a turn, and a no-op for a conversation that
      // isn't the one on screen.
      refreshContextBar(conv);
      handleAssistant(conv, m);
      break;
    case "user": {
      for (const block of m.message?.content ?? []) {
        if (block?.type === "tool_result") {
          attachToolResult(conv, block.tool_use_id, block.content, block.is_error === true);
        }
      }
      // A replayed user turn with no `result` after it means the agent was
      // still working when we attached; endReplay restores that busy state.
      if (conv.replaying && m.parent_tool_use_id == null) conv.replayBusy = true;
      // Slash-command output comes back as a user message wrapping the text in
      // <local-command-stdout>/<local-command-stderr>. Render it as a card.
      // (Command echoes and plain text echoes are skipped — the composer
      // already rendered the user's bubble on send.)
      if (m.parent_tool_use_id == null) {
        const txt = userText(m.message?.content);
        // A cross-session peer message (2.1.224 notes §1): another session's
        // SendMessage, wrapped in <cross-session-message> tags. No composer
        // bubble exists for it — nobody here typed it — so unlike the echoes
        // below it renders in the LIVE path too, attributed to the sender.
        // (The replay-busy flag above already covered it, correctly: a
        // delivered peer message starts a turn like any other; a held one
        // never reaches out.ndjson at all.)
        const peer = txt && parsePeerMessage(txt);
        if (peer) {
          append(conv, peerMessageCard(peer));
          break;
        }
        const out = txt && parseLocalOutput(txt);
        if (out?.result) append(conv, slashResultCard(out.result, out.isError, conv));
        else if (txt && m.uuid) {
          // A --replay-user-messages echo: the uuid the CLI filed this user
          // turn under, i.e. the rewind target (notes §5). Live, the composer
          // already rendered the bubble — just pin the uuid on it; in replay
          // that bubble left with the log clear, so render the user's side.
          if (conv.replaying) renderReplayUser(conv, m.uuid, txt);
          else bindUserEcho(conv, m.uuid, txt);
        }
      }
      break;
    }
    case "result": {
      // A turn that ends without a message_stop (error, interrupt) would
      // otherwise keep the streaming holdback forever.
      finalizeLive(conv);
      const cost = getSetting("claudeShowCost") && m.total_cost_usd != null
        ? ` · $${m.total_cost_usd.toFixed(4)}`
        : "";
      const secs = (m.duration_ms / 1000).toFixed(1);
      if (m.is_error) {
        const raw = resultErrorText(m);
        const friendly = explainResultError(raw);
        append(conv, div("err-line", friendly?.text ?? (raw || m.subtype || "error")));
        if (friendly?.hint) append(conv, div("err-hint", friendly.hint));
      }
      append(conv, div("result-line", `${m.subtype} · ${secs}s · ${m.num_turns} turns${cost}`));
      // A result settling a superseded turn — one orphaned by a failed
      // interrupt, or a /rename bookkeeping send — is rendered above but must
      // not clear busy for the turn the user is actually watching. If the
      // composer is idle, though, it still drains the queue: after a failed
      // interrupt this orphan is the only result the parked rows will ever
      // see (sendState.js turn accounting).
      if (!resultArrived(conv, { flushQueue: () => flushQueue(conv) })) break;
      setBusy(conv, false);
      conv.replayBusy = false;
      // A rename typed mid-turn (or before the session existed) goes out now
      // that the CLI is free to take it.
      flushRename(conv);
      // A replayed turn already happened — re-notifying for it on every attach
      // would be noise.
      if (conv.replaying) break;
      // Turn finished while the user wasn't watching → alert badge + notification
      // (covers background anchors *and* the active one when the window is
      // unfocused). Watching it live just clears the badge.
      if (!isBackground(conv)) {
        badge(conv, "idle");
        // Screen-reader parity with the VS Code transcript (its 2.1.236
        // pass): the watched conversation's turn end is spoken. Background
        // conversations already speak through their toasts (toast.js).
        announce(m.is_error ? "Claude errored" : "Claude replied");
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

// The system subtypes of the background-task lifecycle, all routed to
// running.js's registry (protocol notes §4).
const TASK_SUBTYPES = new Set([
  "task_started",
  "task_progress",
  "task_updated",
  "task_notification",
  "task_summary",
  "background_tasks_changed",
]);

// system model_refusal_fallback: the model retracted messages it had already
// streamed. Dim the ones we can still find and leave a trace either way.
function retractMessages(conv, uuids) {
  if (!Array.isArray(uuids) || !uuids.length) return;
  for (const id of uuids) conv.msgEls.get(id)?.classList.add("retracted");
  append(conv, div("sys-line", `model fallback — ${uuids.length} message${uuids.length === 1 ? "" : "s"} retracted`));
}

// Record CLI-supplied command metadata (normalizeCommands output) on the
// conversation: {desc, src} per name, for the "/" popup's rows and their
// source badges. Merged half-by-half — the init message's bare names carry
// neither, the handshake's objects carry both — so a later message missing
// one half must not blank out what an earlier one provided.
function mergeCommandDescs(conv, cmds) {
  for (const c of cmds) {
    const prev = conv.slashDescs.get(c.name);
    const desc = c.desc || prev?.desc || "";
    const src = c.src ?? prev?.src ?? null;
    if (desc || src) conv.slashDescs.set(c.name, { desc, src });
  }
}

// Warning line for init's mcp_server_errors (notes §7), shared by the system
// init message and the initialize handshake's response.
function mcpErrorLine(errors) {
  if (!Array.isArray(errors) || !errors.length) return null;
  const bits = errors.map((e) => `${e.name}: ${e.message ?? e.type ?? "failed"}`);
  return div("warn-line", `MCP server error${errors.length === 1 ? "" : "s"} — ${bits.join(" · ")}`);
}

// CLI→client control requests other than can_use_tool (notes §6 — all 7
// subtypes must be answered or the session stalls forever). Elicitation and
// the advertised request_user_dialog kinds get real cards (elicitCard.js);
// everything else gets its safe default from controlProto.js; an unknown
// subtype still gets an error envelope rather than silence.
// A card needing input landed in a conversation the user isn't watching:
// badge + OS notification, exactly like a background permission prompt.
// Never auto-answered — the card waits.
function notifyNeedsInput(conv, what) {
  if (!isBackground(conv)) return;
  badge(conv, "needs-input");
  notify(conv, `${anchorName(conv.anchorId)} needs input`, what);
}

function handleProtocolRequest(conv, m) {
  const req = m.request ?? {};
  // MCP elicitation → interactive card (form or url mode). Rendering can
  // refuse — a schema shape we can't collect — and then the safe decline below
  // still answers, with a visible trace so the user knows it happened.
  if (req.subtype === "elicitation" && renderElicitCard(conv, m.request_id, req)) {
    notifyNeedsInput(conv, req.mcp_server_name ?? "MCP input");
    return;
  }
  // request_user_dialog for a kind we advertise in supportedDialogKinds →
  // card; any other kind keeps the mandated {behavior:"cancelled"} fallback.
  if (req.subtype === "request_user_dialog" && renderDialogCard(conv, m.request_id, req)) {
    notifyNeedsInput(conv, req.dialog_kind ?? "dialog");
    return;
  }
  // A request answered on the user's behalf leaves a visible trace: a small
  // muted card naming what was asked and why it was declined / cancelled /
  // unsupported (controlProto.declineNotice) — never an invisible refusal.
  const notice = declineNotice(req);
  if (notice) {
    const card = div("msg declined-card");
    card.appendChild(div("dc-kind", notice.kind));
    card.appendChild(div("dc-why", notice.why));
    append(conv, card);
  }
  const payload = autoControlResponse(req);
  const response = payload
    ? { subtype: "success", request_id: m.request_id, response: payload }
    : { subtype: "error", request_id: m.request_id, error: `unsupported control request: ${req.subtype}` };
  invoke("agent_control", {
    anchorId: conv.key,
    msg: { type: "control_response", response },
  }).catch(() => {});
}

// control_cancel_request: the referenced request is void. Its card (permission,
// question, elicitation, or dialog — all live in conv.permCards) resolves as
// cancelled with its controls dead, so a late click can't answer a request the
// CLI already withdrew; a held replay frame with that id is dropped the same way.
function cancelControl(conv, requestId) {
  if (conv.replayReq?.request_id === requestId) conv.replayReq = null;
  if (conv.replayCtl?.request_id === requestId) conv.replayCtl = null;
  const card = conv.permCards.get(requestId);
  if (!card) return;
  conv.permCards.delete(requestId);
  card.classList.add("resolved");
  for (const b of card.querySelectorAll("button, input, select")) b.disabled = true;
  card.appendChild(div("perm-verdict", "— cancelled"));
  refreshFold(conv); // the fold's "Waiting for permission…" label is stale now
}

// The initialize handshake's answer. Requests the CLI was already blocked on
// when we initialized replay through the normal router, so their cards render
// exactly like live ones — that's how a re-attach unblocks a stalled agent.
function handleInitResult(conv, init) {
  const mcpErr = mcpErrorLine(init.mcp_server_errors);
  if (mcpErr) append(conv, mcpErr);
  // The handshake's command list carries what the init message's name list
  // lacks: descriptions (including for custom .claude/commands/ entries).
  // Merge them for the "/" popup — names still come from the init message.
  mergeCommandDescs(conv, normalizeCommands(init.commands));
  const pending = [
    ...(init.pending_permission_requests ?? []),
    ...(init.pending_user_dialog_requests ?? []),
  ];
  for (const frame of pending) {
    if (frame?.type === "control_request") processMessage(conv, frame);
  }
}

function processStderr(conv, data) {
  const text = String(data);
  // A session that's still live (e.g. a background agent) can't be attached
  // twice — branch a copy instead, as the CLI suggests. Never off a replayed
  // line: attach re-emits the tail of err.log, and that complaint may be old.
  if (
    !conv.replaying &&
    text.includes("currently running as a background agent") &&
    conv.lastResume
  ) {
    const { id, cwd } = conv.lastResume;
    conv.lastResume = null;
    append(conv, div("sys-line", "session is live elsewhere — branching a copy"));
    resumeSession(conv, id, cwd, true).catch((err) => append(conv, div("err-line", String(err))));
    return;
  }
  if (text.trim()) append(conv, div("err-line", text));
}

// The current attach's stream ended (the gen gate has already dropped stale
// exits and deferred ones racing our own attach invoke).
function processExit(conv) {
  conv.started = false;
  resetTurns(conv); // outstanding results died with the session
  failPendingControls(conv.pendingCtl, "session exited"); // no responses coming
  setBusy(conv, false);
  // Replaying an already-stopped agent: the stream ending is the expected
  // end of the recording, not a session dying.
  if (conv.expectExit) {
    conv.expectExit = false;
    setStatus(conv, "stopped agent — history only");
    return;
  }
  abandonQueue(conv, "not sent — session exited");
  setStatus(conv, "exited", "err");
  if (isBackground(conv)) {
    badge(conv, "error");
    notify(conv, `${anchorName(conv.anchorId)} exited`, "session ended");
  }
}

// The stream-json control handshake. The CLI routes tool-permission prompts
// (can_use_tool) over the control channel only once the client has initialized,
// so we send this immediately after every spawn, before the first user turn.
// Re-attaching skips it: the agent's CLI was initialized when it was spawned
// and has been running ever since.
async function sendInitialize(conv) {
  // Remembered so the CLI's control_response can be matched: the initialize
  // answer carries pending_permission_requests / pending_user_dialog_requests
  // to replay, plus mcp_server_errors (processMessage's control_response case).
  const reqId = nextReqId(conv);
  conv.initReqId = reqId;
  try {
    await invoke("agent_control", {
      anchorId: conv.key,
      msg: {
        type: "control_request",
        request_id: reqId,
        // forwardSubagentText mirrors the --forward-subagent-text spawn arg
        // (agents.rs): belt and braces, and it covers agents spawned by an
        // older term.hut build that lacked the flag. supportedDialogKinds is
        // exactly the set elicitCard.js renders (notes §9.1) — the CLI only
        // sends kinds declared here and fails closed for the rest.
        request: {
          subtype: "initialize",
          forwardSubagentText: true,
          supportedDialogKinds: SUPPORTED_DIALOG_KINDS,
        },
      },
    });
  } catch {
    // Non-fatal: interrupt still works; permission prompts may not route.
  }
  // Focus view rides along after the handshake (notes §1: also sent at launch).
  if (getSetting("claudeFocusView")) await sendViewMode(conv, true).catch(() => {});
}

// --- Agent lifecycle -------------------------------------------------------
// A conversation is an *attachment* to a detached agent, not an owner of a
// child process. Spawning creates one; attaching replays its stream and then
// follows it; detaching just lets go. See docs/detached-agents.md.

// Replay bookkeeping is opened by resetForReplay (genGate.resetReplayState)
// and held until the hut_replay_end sentinel arrives (or the stream ends
// without one), when endReplay settles it.
function endReplay(conv) {
  if (!conv.replaying) return;
  conv.replaying = false;
  // Messages that were queued when this attach began: their rows left the DOM
  // with the log clear; put them back (marked "not sent" by attachAgent) after
  // the replayed transcript, where they sit in delivery order.
  for (const row of conv.pendingUnsent ?? []) append(conv, row);
  conv.pendingUnsent = null;
  // A non-permission control request still pending at the sentinel gets its
  // answer now — one response, for the frame the agent is actually blocked on,
  // instead of one per replayed frame. An elicitation/dialog frame renders its
  // live card here (that's how a re-attach unblocks a server waiting on input);
  // everything else auto-answers.
  const heldCtl = conv.replayCtl;
  conv.replayCtl = null;
  if (heldCtl) handleProtocolRequest(conv, heldCtl);
  // The one prompt still unanswered when we attached, if any, becomes a live
  // permission card — that's how you unblock an agent that stalled while the
  // app was closed.
  const held = conv.replayReq;
  conv.replayReq = null;
  if (held) {
    handleControlRequest(conv, held);
    badge(conv, "needs-input");
  }
  setBusy(conv, !!conv.replayBusy);
  if (!conv.replayBusy && !held) setStatus(conv, "attached", "ok");
  if (conv === getCurrent()) log.scrollTop = log.scrollHeight;
}

// Clear the transcript state so it can be rebuilt from a replay: an attach
// this client is starting (attachAgent) or one it is adopting (adoptAttach).
function resetForReplay(conv) {
  // Data half (genGate.resetReplayState): queued-rows carry ("not sent" —
  // endReplay re-appends them after the rebuilt transcript, so user-typed
  // content never silently vanishes; accumulated across consecutive attaches
  // by carryUnsent), live-render voiding, replay bookkeeping. DOM half here.
  resetReplayState(conv, "not sent — stream re-attached");
  conv.replayCtl = null;
  conv.echoPending = []; // rebuilt bubbles get uuids from the replayed echoes
  conv.rewindCard = null;
  conv.logEl.textContent = "";
  conv.permCards.clear();
  conv.toolRuns.clear();
  conv.taskMeta.clear();
  conv.msgEls.clear();
  conv.lastMsgEl = null;
  clearRuns(conv);
  if (conv === getCurrent()) setSessionUsage(null);
  // Attach rebuilds from the agent's own stream: whatever stale-result debt
  // the old view carried is void, and replayed results must all count.
  resetTurns(conv);
  setStatus(conv, "attaching…");
}

// Another client re-attached this conversation's anchor: the backend reader
// was displaced by one with a newer generation, and its full replay is
// streaming at every client (routeEvent only adopts from the replay HEAD —
// a mid-stream join resyncs via our own re-attach instead). Take its gen as
// current and rebuild the transcript in replay mode, exactly as if this
// client had re-attached itself: every viewer converges on the agent's own
// stream (no duplicated history, no re-fired notifications or permission
// prompts — replay mode suppresses those), and adopting the gen means the
// new attach's sentinel and eventual claude://exit land here instead of
// being filtered forever.
//
// The adopted stream's agent id comes with it (adoptState rebinds when one is
// supplied): adoption makes this conversation a re-attach target again, and a
// target re-attaches conv.agentId — so an adoption that kept the old id would
// have the next resync pass re-attach an agent the anchor has moved off,
// stealing the slot back from the live one for every client.
function adoptAttach(conv, gen, agentId) {
  const prev = conv.agentId;
  adoptState(conv, gen, agentId);
  // Persist the correction the same way attachAgent does, but only on a real
  // change: adopting a stream we were already on must not churn anchor state
  // (and its sync broadcast) on every foreign re-attach.
  if (conv.primary && conv.agentId !== prev) updateAnchor(conv.anchorId, { agentId: conv.agentId });
  resetForReplay(conv);
}

// agent_attach resolves to { gen, superseded }. A bare number is a
// pre-{gen,superseded} backend — both ends ship in one binary, so this is only
// a cross-version transient, and gen is all the old one could tell us anyway.
function attachGen(res) {
  if (typeof res === "number") return res;
  return res?.gen ?? null;
}

/// Attach to an existing agent, replaying everything it has said so far. The
/// log is rebuilt from the agent's own stream, so this is also how "resume
/// where I left off" actually shows you where you left off.
async function attachAgent(conv, agentId, { expectDead = false } = {}) {
  resetForReplay(conv);
  // Own-attach window: our new gen is unknown until the invoke returns, so
  // genGate buffers every newer-gen event and drops the old reader's tail —
  // a concurrent foreign attach can neither interleave into the cleared log
  // nor flip classification mid-stream when our gen resolves.
  beginAttach(conv);
  let res;
  try {
    res = await invoke("agent_attach", {
      anchorId: conv.key,
      agentId,
      conn: conv.conn ?? null,
    });
  } catch (err) {
    // The window's buffered events still get their normal treatment: a
    // complete foreign stream heals this view (adopt). Otherwise leave
    // replay mode cleanly — endReplay restores the held "not sent" rows —
    // and let the scheduler retry with a full re-attach ("lag" so retries
    // are rate-limited), instead of a cleared log stuck "attaching…".
    if (!settleAttach(conv, null, genHooks)) {
      endReplay(conv);
      scheduleResync(conv);
    }
    throw err;
  }
  // Lost the race to a newer attach: the backend closed this reader the moment
  // it was installed, so its gen will never carry a single event — not even an
  // exit. Following it wedges the view forever, so treat it exactly like a
  // failed attach. Do NOT re-attach conv.agentId to "fix" it: that is how a
  // client hijacks the anchor back onto a stale agent (the winner may be a
  // DIFFERENT agent — a Resume spawns one under the same anchor).
  //
  // Adoption gets us there instead, and the ordering is structural rather than
  // hopeful: the window opened at beginAttach ABOVE, before the invoke minted
  // our gen, so a winner holding a higher gen minted later still — and emits
  // its replay head later still. That head therefore cannot predate the
  // window. It either lands inside it (buffered, adopted on settle below) or
  // after it (adopted live: settling on null leaves conv.gen under the
  // winner's, so its head classifies as "adopt"). The scheduleResync backstop
  // covers only the case where that head is LOST in transit — a WS gap — which
  // is also the one case where re-attaching ourselves is the right answer.
  if (res?.superseded) {
    if (!settleAttach(conv, null, genHooks)) {
      endReplay(conv);
      setStatus(conv, "re-attached elsewhere — resyncing");
      scheduleResync(conv);
    }
    return;
  }
  const gen = attachGen(res);
  conv.agentId = agentId;
  conv.started = true;
  // Replaying a stopped agent ends with the stream closing, which is normal
  // here — don't let that fire the "session exited" alarm. State must be
  // coherent BEFORE the window's buffer drains, so a buffered exit lands on
  // the attach it belongs to.
  conv.expectExit = expectDead;
  settleAttach(conv, gen, genHooks);
  if (conv.primary) updateAnchor(conv.anchorId, { agentId });
  // Re-attach skips the initialize handshake, so Focus view's flag settings
  // are sent here for an already-running agent (notes §1).
  if (getSetting("claudeFocusView")) sendViewMode(conv, true).catch(() => {});
}

/// Re-attach the current conversation to its own agent: drop the stream we're
/// on and take it again from the top. The agent is a detached process that has
/// been running the whole time, and attaching replays everything it has said,
/// so this costs nothing but a redraw and is the fix for a stream that stopped
/// arriving — a dead SSH channel, an attach reader that lost its footing.
/// Distinct from "New session", which deliberately *ends* the agent.
export async function restartChatStream() {
  const conv = getCurrent();
  if (!conv?.started || !conv.agentId) return;
  try {
    await attachAgent(conv, conv.agentId);
  } catch (e) {
    setStatus(conv, `re-attach failed: ${e}`, "err");
  }
}

// Spawn a fresh agent for a conversation and attach to it, then do the shared
// bookkeeping: remember the knobs on the conv, persist them on its anchor, and
// run the control handshake. conv.modelVal / conv.effortVal must be set first.
async function startSession(conv, { cwd = null, permissionMode = permMode.value, resume = null, fork = false } = {}) {
  // Every spawn path (send, resume card, background start) runs under the
  // `starting` flag: a send arriving mid-spawn queues instead of minting a
  // second agent, and a re-entrant spawn is refused (sendState.runSpawn).
  return runSpawn(conv, async () => {
    // A fresh agent owes nothing: surviving stale-result debt from the old
    // stream must not eat this session's first result.
    resetTurns(conv);
    const agentId = mintAgentId();
    const dir = cwd ?? conv.projectCwd ?? null;
    await invoke("agent_spawn", {
      agentId,
      cwd: dir,
      permissionMode,
      model: conv.modelVal || null,
      effort: conv.effortVal || null,
      resume,
      fork,
      label: dir ? dir.replace(/\/+$/, "").split("/").pop() : null,
      // Cross-session inbound policy (2.1.224 notes §2–3): held peer messages
      // have no wire surface here and expire unseen, so the user's explicit
      // choice rides every spawn. null = the CLI's mode-parity default.
      crossSessionInbound: getSetting("claudeCrossSessionInbound") || null,
      conn: conv.conn ?? null,
    });
    beginAttach(conv);
    let res;
    try {
      res = await invoke("agent_attach", {
        anchorId: conv.key,
        agentId,
        conn: conv.conn ?? null,
      });
    } catch (err) {
      // No replay mode to unwind (fresh spawn, log untouched); buffered
      // events still get their normal treatment.
      settleAttach(conv, null, genHooks);
      throw err;
    }
    // Another client's attach won the anchor's slot while ours was in flight:
    // our reader was closed on arrival and will never emit. Binding the
    // conversation to this agent anyway would leave it following a dead gen
    // AND pointing the anchor at an agent nobody is reading — so leave
    // gen/started/agentId alone and converge by adopting the winner's replay
    // head instead (never a blind re-attach of our own agent: that is how a
    // client steals the slot back onto an agent the anchor moved off).
    // Unlike attachAgent, this one throws: no session got bound, the handshake
    // never ran, and the caller's contract is that a returned startSession
    // means there is something to send to — so surface it and leave the
    // conversation idle and retryable, with the turn marked "not sent".
    // The agent spawned just above keeps running with nobody reading it. That
    // is deliberate: it is a live session with real history, it is listed by
    // agents_list (so the drawer offers it for attach or stop), and killing a
    // just-spawned agent on a race this narrow risks reaping the wrong one.
    if (res?.superseded) {
      if (!settleAttach(conv, null, genHooks)) {
        endReplay(conv);
        scheduleResync(conv);
      }
      throw new Error("another client re-attached this workspace — try again");
    }
    const gen = attachGen(res);
    conv.agentId = agentId;
    conv.started = true;
    conv.permModeVal = permissionMode;
    // A fresh agent has nothing to replay, but it still emits the sentinels —
    // so don't hold prompts back waiting for hut_replay_end. Settle AFTER
    // state is coherent: the window's buffered events (this agent's own
    // first lines racing the invoke's return) process against it.
    conv.replaying = false;
    settleAttach(conv, gen, genHooks);
    // Only the workspace's primary conversation owns the anchor's stored
    // agent — a second chat tab in the same workspace must not redirect a
    // relaunch to its own agent.
    if (conv.primary) {
      updateAnchor(conv.anchorId, {
        agentId,
        permMode: permissionMode,
        model: conv.modelVal,
        effort: conv.effortVal,
      });
    }
    await sendInitialize(conv);
  });
}

async function ensureSession(conv) {
  if (conv.started) return;
  conv.modelVal = modelVal;
  conv.effortVal = effortPick.value;
  await startSession(conv);
  setStatus(conv, "starting…");
}

/// Resume a prior CLI session id in a brand-new agent. The CLI restores the
/// context server-side but never re-emits it, so the transcript is read from
/// the anchor's host first — including over SSH, where it lives in the *remote*
/// ~/.claude/projects. A transcript we can't read is reported, not swallowed.
async function resumeSession(conv, id, cwd, fork = false, opts = {}) {
  await invoke("agent_detach", { anchorId: conv.key }).catch(() => {});
  conv.logEl.textContent = "";
  conv.liveMsg = null;
  conv.liveBlocks = {};
  conv.permCards.clear();
  conv.toolRuns.clear();
  conv.taskMeta.clear();
  conv.msgEls.clear();
  conv.lastMsgEl = null;
  conv.echoPending = [];
  conv.rewindCard = null;
  clearRuns(conv);
  conv.queue = []; // rows just left the DOM with the log
  // A different session's transcript is about to render: the outgoing one's
  // todo list is not this conversation's any more. (A re-attach — resetForReplay
  // — deliberately keeps them: same session, same list, and blanking the strip
  // for the length of a replay would just make it flicker.)
  resetTodos(conv);
  // The diff inbox is per SESSION too: another session's edits are not what
  // the transcript about to render did.
  resetSessionEdits(conv);
  conv.lastResume = fork ? null : { id, cwd };
  conv.contextPct = null;
  if (conv === getCurrent()) setSessionUsage(null);
  let rendered = 0;
  let histErr = null;
  // Fork-and-rewind (notes §5): conversation truncation is client-side. The
  // rewound-to user message is being undone, so the forked view stops just
  // before it; the messages after it exist in the resumed context but are not
  // displayed. cutNote reports the cut (or that the tail cap lost the target).
  let cutNote = null;
  try {
    let history = (await invoke("session_transcript", { id, conn: conv.conn ?? null })) ?? [];
    if (opts.truncateAtUuid) {
      const at = truncateIndex(history, opts.truncateAtUuid);
      if (at >= 0) {
        cutNote = `rewound past ${history.length - at} message${history.length - at === 1 ? "" : "s"} — hidden from this fork`;
        history = history.slice(0, at);
      } else {
        cutNote = "rewind point not in the replayed transcript — showing full history";
      }
    }
    if (history.length) {
      await renderHistory(conv, history);
      rendered = history.length;
    }
  } catch (err) {
    histErr = String(err);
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
  if (cutNote) append(conv, div("sys-line", cutNote));
  // Losing the history is worth saying out loud — silently showing a bare
  // "resuming…" line with no conversation above it is the bug this replaces.
  if (histErr) append(conv, div("err-line", `history unavailable: ${histErr}`));
  if (conv === getCurrent()) log.scrollTop = log.scrollHeight;
  conv.modelVal = modelVal;
  conv.effortVal = effortPick.value;
  await startSession(conv, { cwd, resume: id, fork });
  setBusy(conv, false);
  setStatus(conv, fork ? "forked" : "resumed", "ok");
  // Messages typed while the resume spawn was in flight queued (the starting
  // guard); no result event is pending to drain them, so do it here.
  flushQueue(conv);
}

/// "Fork and rewind" (rewind.js, notes §5): the files are already rewound —
/// branch the conversation from this session via the existing fork machinery
/// (--resume <id> --fork-session), with the transcript cut at the rewind
/// point. The undone user message's text lands back in the composer, ready to
/// edit and resend — that is what rewinding to a message is *for*.
async function forkAtMessage(conv, uuid, promptText) {
  const sid = conv.sessionId;
  if (!sid) {
    append(conv, div("err-line", "cannot fork — no session id for this conversation"));
    return;
  }
  try {
    await resumeSession(conv, sid, conv.projectCwd, true, { truncateAtUuid: uuid });
    append(conv, div("sys-line", `Rewound files to "${messageExcerpt(promptText)}"`));
    if (conv === getCurrent() && promptText && !input.value) {
      input.value = promptText;
      sizeInput();
      input.focus();
    }
  } catch (err) {
    append(conv, div("err-line", `fork and rewind failed: ${err}`));
  }
}

// --- Resume card -----------------------------------------------------------
// Landing on an anchor whose agent is gone used to silently auto-resume and
// print a one-line indicator. Now it offers the choice, with enough context to
// know which choice you want.

function resumeCard(conv, { sessionId, agentId, mtime, label }) {
  const card = div("resume-card");
  card.appendChild(div("rc-title", "Pick up where you left off"));
  const bits = [];
  if (label) bits.push(label);
  if (mtime) bits.push(`last active ${timeAgo(Date.now() / 1000 - mtime)}`);
  if (sessionId) bits.push(`session ${sessionId.slice(0, 8)}`);
  card.appendChild(div("rc-meta", bits.join(" · ")));

  const row = div("rc-actions");
  const act = async (fn) => {
    card.remove();
    try {
      await fn();
    } catch (err) {
      append(conv, div("err-line", String(err)));
    }
  };
  if (sessionId) {
    const resume = mkBtn("Resume", "rc-btn primary", () =>
      act(() => resumeSession(conv, sessionId, conv.projectCwd, false))
    );
    resume.title = "Restore this session's context in a new agent";
    row.appendChild(resume);
    const fork = mkBtn("Fork", "rc-btn", () =>
      act(() => resumeSession(conv, sessionId, conv.projectCwd, true))
    );
    fork.title = "Branch a copy, leaving the original untouched";
    row.appendChild(fork);
  }
  if (agentId) {
    const hist = mkBtn("View history", "rc-btn", () =>
      act(() => attachAgent(conv, agentId, { expectDead: true }))
    );
    hist.title = "Replay the stopped agent's output without restarting it";
    row.appendChild(hist);
  }
  row.appendChild(
    mkBtn("New session", "rc-btn", () => {
      card.remove();
      showWelcome(conv);
    })
  );
  card.appendChild(row);
  return card;
}

/// Decide what a freshly-mounted conversation should show: attach to a live
/// agent, offer a resume card for a dead one, or fall back to the welcome.
async function restoreConv(conv, anchor) {
  const agentId = anchor?.agentId ?? null;
  const sessionId = anchor?.lastSessionId ?? null;
  if (!agentId && !sessionId) {
    showWelcome(conv);
    return;
  }
  let entry = null;
  if (agentId) {
    entry = (await listAgents(conv.conn)).find((a) => a.id === agentId) ?? null;
  }
  if (entry?.live) {
    await attachAgent(conv, agentId);
    return;
  }
  showWelcome(conv);
  append(
    conv,
    resumeCard(conv, {
      sessionId: sessionId ?? entry?.meta?.session_id ?? null,
      agentId: entry ? agentId : null,
      mtime: entry?.mtime ?? 0,
      label: tildify(conv.projectCwd ?? anchor?.path ?? ""),
    })
  );
}

// --- Sessions drawer: agents on this host, plus recent sessions from
// ~/.claude/projects and other running claude processes ---
const drawer = document.getElementById("sessions-drawer");

/// A bulk stop/clear kills agents this app may be streaming, and the stop path
/// is deliberately quiet on the backend, so every conversation bound to one of
/// `ids` has to be told here. `forgotten` also drops the binding (its directory
/// is gone). Conversations on other agents are left alone.
function markAgentsGone(ids, reason, forgotten) {
  for (const conv of convs.values()) {
    if (!conv.agentId || !ids.includes(conv.agentId)) continue;
    conv.started = false;
    resetTurns(conv);
    setBusy(conv, false);
    setStatus(conv, reason, "err");
    if (forgotten) {
      conv.agentId = null;
      if (conv.primary) updateAnchor(conv.anchorId, { agentId: null });
    }
  }
}

// Drawer view state. The filter resets on a fresh open (a re-render after a
// stop/forget keeps it); collapse state lives for the app's lifetime only.
let drawerFilter = "";
const drawerCollapsed = new Set();

async function openDrawer() {
  if (!drawer.classList.contains("open")) drawerFilter = "";
  drawer.textContent = "loading…";
  drawer.classList.add("open");
  const conv = getCurrent();
  const conn = conv?.conn ?? activeConn();
  const [sessions, procs, agents, registry, shells] = await Promise.all([
    invoke("sessions_list", { conn: conn ?? null }).catch(() => []),
    invoke("claude_processes").catch(() => []),
    listAgents(conn),
    // The CLI's own agents registry (claude agents --json): every running
    // claude on this host, including ones term.hut never spawned. Err (CLI
    // predates the registry, 2.1.224) degrades to "no group", never an error.
    invoke("claude_agents_registry", { conn: conn ?? null }).catch(() => null),
    // Persistent shells are a LOCAL-host notion: their sessions live in this
    // machine's zmx socket dir, and a remote anchor's shells come from
    // ssh::spawn_pty, which never runs one. Empty list, empty group.
    conn ? [] : listShellSessions(),
  ]);
  // Sessions term.hut already owns, in any form: detached agents whose meta
  // recorded a session id, plus live conversations — registry rows matching
  // any of these (or an agent's pid) are ours, not "other".
  const external = externalSessions(registry, {
    sessionIds: [
      ...agents.map((a) => a.meta?.session_id),
      ...[...convs.values()].map((c) => c.sessionId),
    ],
    pids: agents.map((a) => a.pid),
  });
  drawer.textContent = "";

  // Filter bar: a stable element above the re-rendered list body, so typing
  // survives every render. Matches title, cwd, and id across all sections.
  const bar = div("drawer-filter");
  const filterInput = el("input");
  filterInput.type = "text";
  filterInput.placeholder = "filter sessions…";
  filterInput.value = drawerFilter;
  filterInput.setAttribute("aria-label", "Filter sessions");
  const countEl = el("span", "drawer-count");
  bar.append(filterInput, countEl);
  const body = div("drawer-body");
  drawer.append(bar, body);

  // Keyboard highlight: an index into the visible actionable rows, read off
  // the DOM so collapsed groups and filtered-out rows drop out for free.
  let sel = -1;
  // External rows are read-only (no click action), so the keyboard highlight
  // skips them — Enter must always do something on the highlighted row.
  const rows = () => [...body.querySelectorAll(".agent-item:not(.external), .session-item")];
  const applySel = () => {
    const list = rows();
    list.forEach((r, i) => r.classList.toggle("kb-sel", i === sel));
    if (sel >= 0) list[sel]?.scrollIntoView({ block: "nearest" });
  };

  function sessionRow(s) {
    const item = div("session-item grouped");
    const sbody = div("sbody");
    sbody.appendChild(div("stitle", s.title));
    sbody.appendChild(
      div("smeta", `${tildify(s.cwd)} · ${timeAgo(Date.now() / 1000 - s.mtime)}`)
    );
    item.appendChild(sbody);

    // Per-row delete, confirmed inline (click → "delete? ✓ ✗") rather than a
    // modal: it's one transcript, and the armed state can't outlive the row.
    const acts = div("sess-acts");
    item.appendChild(acts);
    const arm = () => {
      acts.classList.add("armed");
      acts.textContent = "";
      const yes = mkBtn("✓", "agent-act sess-yes", async (e) => {
        e.stopPropagation();
        const ok = await invoke("session_delete", { id: s.id, conn: conn ?? null }).then(
          () => true,
          (err) => {
            toast(String(err), "err");
            return false;
          }
        );
        if (!ok) {
          disarm();
          return;
        }
        // Drop it locally rather than refetching: cheaper, and the filter and
        // collapse state visibly hold still while the row leaves.
        const i = sessions.indexOf(s);
        if (i >= 0) sessions.splice(i, 1);
        toast("session deleted", "ok");
        render();
      });
      yes.title = "Delete this transcript (claude --resume loses it too)";
      const no = mkBtn("✗", "agent-act", (e) => {
        e.stopPropagation();
        disarm();
      });
      no.title = "Keep it";
      acts.append(el("span", "sess-confirm", "delete?"), yes, no);
    };
    const disarm = () => {
      acts.classList.remove("armed");
      acts.textContent = "";
      const del = mkBtn("×", "agent-act", (e) => {
        e.stopPropagation();
        arm();
      });
      del.title = "Delete this transcript";
      acts.appendChild(del);
    };
    disarm();

    item.addEventListener("click", async () => {
      drawer.classList.remove("open");
      if (!conv) return;
      try {
        await resumeSession(conv, s.id, s.cwd);
        if (conv.primary) updateAnchor(conv.anchorId, { lastSessionId: s.id });
      } catch (err) {
        append(conv, div("err-line", String(err)));
      }
    });
    asButton(item, { label: `Resume session ${s.title}` });
    return item;
  }

  async function render() {
    body.textContent = "";
    sel = -1;
    const q = drawerFilter;
    const filtering = !!q.trim();
    const va = filterAgents(agents, q);
    const vp = procs.filter((p) => matchesFilter(q, [String(p.pid), p.command]));
    const vs = filterSessions(sessions, q);
    const ve = filterExternal(external, q);
    const vsh = filterShells(shells, q);
    const total =
      agents.length + procs.length + sessions.length + external.length + shells.length;
    const visible = va.length + vp.length + vs.length + ve.length + vsh.length;
    countEl.textContent = filtering ? `${visible} of ${total}` : "";

    // Agents first: these are the ones you can actually rejoin, from this
    // device or any other that can reach the host. Under a filter the bulk
    // actions only see the agents shown — they can't reach hidden ones.
    await renderAgents(body, {
      agents: va,
      conn,
      attached: conv?.agentId ?? null,
      onAttach: async (a) => {
        drawer.classList.remove("open");
        if (!conv) return;
        try {
          await attachAgent(conv, a.id);
        } catch (err) {
          append(conv, div("err-line", String(err)));
        }
      },
      onStop: async (a) => {
        await stopAgent(conv?.key ?? "", a.id, conn).catch(() => {});
        // Stopping detaches on the backend without emitting an exit (that path
        // is deliberately quiet), so the conversation has to be told itself.
        if (conv?.agentId === a.id) {
          conv.started = false;
          resetTurns(conv);
          setBusy(conv, false);
          setStatus(conv, "agent stopped", "err");
        }
        openDrawer();
      },
      onForget: async (a) => {
        await forgetAgent(a.id, conn).catch(() => {});
        if (conv?.agentId === a.id) {
          conv.agentId = null;
          if (conv.primary) updateAnchor(conv.anchorId, { agentId: null });
        }
        openDrawer();
      },
      onStopAll: async (ids) => {
        const ok = await stopAllAgents(ids, conn).then(
          () => true,
          (err) => {
            toast(String(err), "err");
            return false;
          }
        );
        if (!ok) return;
        markAgentsGone(ids, "agent stopped", false);
        toast(`stopped ${ids.length} agent${ids.length === 1 ? "" : "s"}`, "ok");
        openDrawer();
      },
      onClearAll: async (ids) => {
        const ok = await confirmDialog({
          title: "Clear all agents?",
          body:
            "Kills every agent on this host and deletes its directory, including " +
            "the recorded output you would otherwise be able to re-attach to. " +
            "This cannot be undone.",
          confirmLabel: "Clear all",
          danger: true,
        });
        if (!ok) return;
        const done = await clearAllAgents(ids, conn).then(
          () => true,
          (err) => {
            toast(String(err), "err");
            return false;
          }
        );
        if (!done) return;
        markAgentsGone(ids, "agent cleared", true);
        toast(`cleared ${ids.length} agent${ids.length === 1 ? "" : "s"}`, "ok");
        openDrawer();
      },
    });

    // Persistent shells, beside the agents: the other class of thing running
    // on this host that outlives the window. Same rendering, and the same
    // bulk-action discipline — `vsh` is the filtered list, so "kill all" can
    // only reach what is actually on screen.
    renderShells(body, {
      sessions: vsh,
      mine: openPaneKeys(),
      onKill: async (s) => {
        await killSessions([s.name]);
        toast(`ended ${tildify(s.cwd ?? "") || s.name}`, "ok");
        openDrawer();
      },
      onKillAll: async (names) => {
        const ok = await confirmDialog({
          title: `End ${names.length} persistent shell${names.length === 1 ? "" : "s"}?`,
          body:
            "Kills each shell and everything running in it, including jobs in " +
            "workspaces that aren't open. Panes still on screen will reopen on " +
            "an empty shell with their saved scrollback replayed above it.",
          confirmLabel: "Kill all",
          danger: true,
        });
        if (!ok) return;
        await killSessions(names);
        toast(`ended ${names.length} shell${names.length === 1 ? "" : "s"}`, "ok");
        openDrawer();
      },
    });

    // Sessions the registry sees but term.hut doesn't own — visibility only.
    renderExternalSessions(body, ve);

    if (vp.length) {
      body.appendChild(div("drawer-section", "other running claude processes"));
      for (const p of vp) {
        body.appendChild(div("proc-item", `${p.pid}  ${p.command}`));
      }
    }
    // Deleting transcripts reaches outside the app: these are the CLI's own
    // ~/.claude/projects files, so `claude --resume` loses them too. Hence the
    // dialog spelling that out rather than a bare "clear". "delete all" always
    // means all of them — it doesn't narrow with the filter.
    body.appendChild(
      sectionHeader(
        "recent sessions — click to resume",
        sessions.length
          ? [
              {
                label: "delete all",
                title: "Delete every Claude Code transcript on this host",
                danger: true,
                onClick: async () => {
                  const ok = await confirmDialog({
                    title: "Delete all past sessions?",
                    body:
                      "Deletes every transcript under ~/.claude/projects on this host. " +
                      "These belong to the Claude Code CLI, so `claude --resume` loses " +
                      "them as well. This cannot be undone.",
                    confirmLabel: "Delete all",
                    danger: true,
                  });
                  if (!ok) return;
                  const n = await invoke("sessions_clear", { conn: conn ?? null }).catch(
                    (err) => {
                      toast(String(err), "err");
                      return 0;
                    }
                  );
                  toast(`deleted ${n} session${n === 1 ? "" : "s"}`, "ok");
                  openDrawer();
                },
              },
            ]
          : []
      )
    );
    if (!vs.length) {
      body.appendChild(div("proc-item", filtering ? "no matches" : "none found"));
    }
    // Grouped by project, most-recent group first. A filter shows every
    // matching row even inside a collapsed group — hiding hits behind a fold
    // would make the count lie — so collapse only applies unfiltered.
    for (const g of groupSessions(vs)) {
      const collapsed = !filtering && drawerCollapsed.has(g.cwd);
      const head = div("sgroup-head");
      head.append(
        el("span", "sgroup-arrow", collapsed ? "▸" : "▾"),
        el("span", "sgroup-name", g.name),
        el("span", "sgroup-count", String(g.sessions.length))
      );
      head.title = tildify(g.cwd) || g.name;
      head.addEventListener("click", () => {
        if (drawerCollapsed.has(g.cwd)) drawerCollapsed.delete(g.cwd);
        else drawerCollapsed.add(g.cwd);
        render();
      });
      asButton(head, {
        label: `${collapsed ? "Expand" : "Collapse"} project ${g.name}`,
        expanded: !collapsed,
      });
      body.appendChild(head);
      if (collapsed) continue;
      for (const s of g.sessions) body.appendChild(sessionRow(s));
    }
  }

  filterInput.addEventListener("input", () => {
    drawerFilter = filterInput.value;
    render();
  });
  // One handler for the whole drawer (property assignment, so a re-open
  // replaces rather than stacks it). ↑/↓ walk the visible rows, Enter
  // activates the highlighted one, Esc clears the filter before closing.
  // A focused row's own Enter/Space handling (asButton) stops propagation,
  // so click behaviors on the rows themselves are untouched.
  drawer.onkeydown = (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      sel = moveHighlight(sel, e.key === "ArrowDown" ? 1 : -1, rows().length);
      applySel();
    } else if (e.key === "Enter") {
      if (sel < 0) return;
      e.preventDefault();
      rows()[sel]?.click();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (drawerFilter.trim()) {
        drawerFilter = "";
        filterInput.value = "";
        render();
      } else {
        drawer.classList.remove("open");
      }
    }
  };

  await render();
  filterInput.focus();
}

// --- Context header + welcome/empty state ---

// Full ids like "claude-fable-5" or "claude-opus-4-8[1m]" → one-word family name.
function shortModelName(m) {
  const match = /(opus|sonnet|haiku|fable|mythos)/i.exec(m);
  if (!match) return m;
  return match[1].toLowerCase() + (/\[1m\]/i.test(m) ? "[1m]" : "");
}

// Claude Code CLI version for the context row, fetched once per launch.
// CLI_BASELINE is the newest CLI whose behaviour this panel leans on — an
// older CLI still works, but the context row nudges — quietly — toward
// updating it. 2.1.233 because that release withdrew the todo/task tools the
// strip renders (spawns re-enable them, agents.rs) and its registry line
// starts the status fields the fleet surfaces read
// (docs/claude-2.1.237-protocol-notes.md).
const CLI_BASELINE = "2.1.233";
// The newest CLI build verified against this panel (docs/claude-<ver>-
// protocol-notes.md is the audit trail; earlier notes live at git e4df9d8^).
// Unlike the baseline nudge above, this one is a hard floor: chat will not
// open on an older CLI — a session started there could hit protocol surfaces
// we know changed since. Left at 2.1.226 through the 2.1.237 audit: no
// surface the panel touches has broken since.
const CLI_VERIFIED = "2.1.226";
let cliVersion = null;
invoke("claude_version")
  .then((v) => {
    cliVersion = v;
    const current = getCurrent();
    if (current) renderHeader(current);
    applyCliGate();
  })
  .catch(() => {});

/// True while chat must stay closed: the CLI answered --version and is older
/// than the verified build. An unknown version (no CLI, exec failure) is not
/// gated here — the existing spawn error path already explains that state.
function cliGated() {
  return !!cliVersion && versionOlder(cliVersion, CLI_VERIFIED);
}

function applyCliGate() {
  const gate = document.getElementById("chat-gate");
  const body = document.getElementById("chat-body");
  if (!gate || !body) return;
  const blocked = cliGated();
  gate.style.display = blocked ? "" : "none";
  body.classList.toggle("cli-gated", blocked);
  if (!blocked) return;
  gate.textContent = "";
  const card = div("chat-gate-card");
  card.appendChild(div("chat-gate-title", "Claude Code update required"));
  card.appendChild(div("chat-gate-msg",
    `Installed CLI is v${cliVersion}; chat requires the last verified build, ` +
    `v${CLI_VERIFIED} or newer. Update with your usual channel (e.g. ` +
    `“claude update” or brew), then recheck.`));
  const btn = document.createElement("button");
  btn.className = "chat-gate-recheck";
  btn.textContent = "Recheck";
  btn.addEventListener("click", () => {
    btn.disabled = true;
    invoke("claude_version")
      .then((v) => { cliVersion = v; })
      .catch(() => {})
      .finally(() => {
        btn.disabled = false;
        const current = getCurrent();
        if (current) renderHeader(current);
        applyCliGate();
      });
  });
  card.appendChild(btn);
  gate.appendChild(card);
}

function renderHeader(conv) {
  modelEl.textContent = conv.model ? shortModelName(conv.model) : (conv.modelVal || "default");
  const outdated = !!cliVersion && versionOlder(cliVersion, CLI_BASELINE);
  cwdEl.classList.toggle("outdated", outdated);
  cwdEl.textContent = cliVersion
    ? `Claude Code v${cliVersion}${outdated ? " — update available" : ""}`
    : "";
  cwdEl.title = outdated
    ? `This app was built against Claude Code ${CLI_BASELINE}; some chat features may be missing on v${cliVersion}. Update the CLI when convenient.`
    : "Claude Code version";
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
  w.appendChild(div("wpath", tildify(conv.projectCwd ?? activePath())));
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

// --- Composer sizing --------------------------------------------------------
// Auto-grows with content up to ~40% of the panel, so a long prompt is
// readable without scrolling inside a slot. The explicit expand toggle (in
// the "+" menu) pins the composer open at that cap regardless of content —
// for drafting something long before it's long.

const chatBody = document.getElementById("chat-body");
let composerExpanded = false;

function composerCap() {
  // Fresh layout / hidden panel reports 0 — fall back to the old fixed cap.
  return Math.max(140, Math.floor((chatBody?.clientHeight || 0) * 0.4));
}

function sizeInput() {
  input.style.height = "auto";
  const cap = composerCap();
  input.style.height = (composerExpanded ? cap : Math.min(input.scrollHeight, cap)) + "px";
}

function toggleComposerExpand() {
  composerExpanded = !composerExpanded;
  sizeInput();
  input.focus();
}

// --- Composer autocomplete: @-file typeahead + slash commands ---

const pop = document.getElementById("composer-pop");
let popItems = [];
let popSel = 0;
let popSlash = false; // "/" mode: rows carry source badges, the hint footer shows

// Local commands act on the panel; `send: true` entries pass through to the
// CLI, which executes them and reflects the output as <local-command-stdout>.
const SLASH = [
  { cmd: "/new", desc: "Start a new session" },
  { cmd: "/clear", desc: "Clear the conversation" },
  // Same name the CLI's own TUI uses. Listing it here also takes the CLI's
  // `/btw` out of the popup's slash group (slashList dedupes against SLASH) —
  // which is right: sent as a turn it would answer into the transcript.
  { cmd: "/btw", desc: "Ask a side question — doesn't interrupt the turn" },
  { cmd: "/ask", desc: "Ask before tools (default mode)" },
  { cmd: "/plan", desc: "Plan mode (read-only)" },
  { cmd: "/accept", desc: "Accept-edits mode" },
  { cmd: "/bypass", desc: "Bypass permissions" },
];

// Fallback descriptions for CLI commands. The CLI's own metadata (the
// initialize handshake's commands array, merged into conv.slashDescs) is the
// source of truth; this table only covers entries it leaves undescribed.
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
  const conv = getCurrent();
  const cli = (conv?.slashCommands ?? ["compact", "context", "cost", "status", "usage", "todos"])
    .map((name) => {
      const meta = conv?.slashDescs.get(name);
      return {
        cmd: "/" + name,
        desc: meta?.desc || CLI_DESC[name] || "",
        src: meta?.src ?? null,
        send: true,
        group: "Slash Commands",
      };
    });
  const seen = new Set(SLASH.map((s) => s.cmd));
  return [
    ...SLASH.map((s) => ({ ...s, src: "panel", group: "Panel" })),
    ...cli.filter((s) => !seen.has(s.cmd)),
  ];
}

function closePop() {
  pop.classList.remove("open");
  pop.textContent = "";
  popItems = [];
  popSlash = false;
}

function renderPop() {
  pop.textContent = "";
  let lastGroup = null;
  popItems.forEach((it, i) => {
    if (it.group && it.group !== lastGroup) {
      pop.appendChild(div("pop-group", it.group));
      lastGroup = it.group;
    }
    const item = div("pop-item" + (i === popSel ? " sel" : ""), it.label);
    if (it.desc) item.appendChild(el("span", "pdesc", it.desc));
    // Source badge (mockup 03-skills): where the command comes from, when the
    // CLI's description marker (or the panel's own list) said so.
    const badge = srcBadge(it.src);
    if (badge) item.appendChild(badge);
    item.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      it.apply();
    });
    pop.appendChild(item);
    if (i === popSel) item.scrollIntoView({ block: "nearest" });
  });
  // The "/" popup carries the mockup's hint footer (↹ / ↵ / ⌘↵ / esc, plus
  // the provenance note); the @-file popup does not.
  if (popSlash && popItems.length) pop.appendChild(slashFooter());
  pop.classList.toggle("open", popItems.length > 0);
}

// The @-typeahead's fs_search, debounced so it fires once per typing pause
// (not per keystroke) with stale responses dropped (typeahead.js).
const fileSearch = makeDebouncedSearch(async (q) => {
  // @-mentions resolve against the active anchor, falling back to the
  // session cwd when no anchor is set.
  const searchRoot = activePath() ?? getCurrent()?.projectCwd;
  if (!searchRoot) return [];
  return invoke("fs_search", { root: searchRoot, query: q, conn: activeConn() }).catch(() => []);
});

function updatePop() {
  const val = input.value;
  const caret = input.selectionStart ?? val.length;
  const before = val.slice(0, caret);
  const slashM = slashQuery(val, caret);
  const atM = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (slashM) {
    fileSearch.cancel();
    popSel = 0;
    popSlash = true;
    const q = slashM.query.toLowerCase();
    popItems = slashList().filter((s) => s.cmd.slice(1).startsWith(q)).map((s) => ({
      label: s.cmd,
      desc: s.desc,
      src: s.src,
      name: s.cmd.slice(1),
      group: s.group,
      apply: () => {
        closePop();
        if (!slashM.whole) {
          // Completed on one line of a larger draft: splice the command into
          // that line and let the user keep composing.
          insertAt(slashM.lineStart, slashM.lineEnd, s.cmd);
        } else if (s.send) {
          input.value = s.cmd;
          send();
        } else {
          runSlash(s.cmd);
        }
      },
      // ↹: complete the token in place, never dispatch (mockup: ↹ complete ·
      // ↵ run). The popup re-derives from the completed text, so ↵ can still
      // run it — the TUI's own tab-then-enter rhythm.
      complete: () => {
        insertAt(slashM.lineStart, slashM.lineEnd, s.cmd);
        updatePop();
      },
    }));
    renderPop();
  } else if (atM) {
    const q = atM[1];
    const atStart = before.lastIndexOf("@");
    fileSearch(q, (files) => {
      popSel = 0;
      popSlash = false;
      popItems = files.map((f) => ({
        label: f,
        apply: () => {
          insertAt(atStart, caret, "@" + f + " ");
          closePop();
        },
      }));
      renderPop();
    });
  } else {
    fileSearch.cancel();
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

// ⌘↵ with the popup open: open the selected command's SKILL.md in the editor
// pane. Resolution is slashPop.openSkillDoc (skillDocTarget's candidates,
// then the plugin-cache fs_search); existence probe and open go to the
// workspace's own filesystem, same destination as the transcript's file
// links (chatLinks.js). No resolvable target → no-op.
function openSelectedSkillDoc() {
  const it = popItems[popSel];
  if (!it?.name) return;
  const conn = activeConn();
  const cwd = activePath() ?? getCurrent()?.projectCwd;
  openSkillDoc(
    { name: it.name, src: it.src },
    {
      cwd,
      home: homeOf(cwd ?? ""),
      exists: (p) => fileExists(p, conn),
      open: async (p) => {
        closePop();
        window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
        await openInEditor(p);
      },
      search: ({ root, query }) =>
        invoke("fs_search", { root, query, conn }).catch(() => []),
    },
  ).catch(() => {});
}

/// Switch a conversation's permission mode: conv state, anchor persistence,
/// the picker + composer tint when it's the one on screen, and the CLI's
/// set_permission_mode. Exported for the plan-approval card, whose accepting
/// buttons switch modes as a side effect (planCard.js, notes §2). Throws when
/// the control write fails, so callers can decide whether to proceed.
export async function applyPermMode(conv, mode) {
  conv.permModeVal = mode;
  if (conv.primary) updateAnchor(conv.anchorId, { permMode: mode });
  if (conv === getCurrent()) {
    permMode.value = mode;
    syncPermTint();
  }
  append(conv, div("sys-line", `permission mode → ${mode}`));
  if (conv.started) {
    await invoke("agent_control", {
      anchorId: conv.key,
      msg: {
        type: "control_request",
        request_id: nextReqId(conv),
        request: { subtype: "set_permission_mode", mode },
      },
    });
  }
}

async function setPermMode(mode) {
  permMode.value = mode;
  syncPermTint();
  const conv = getCurrent();
  if (!conv) return;
  await applyPermMode(conv, mode).catch((err) => append(conv, div("err-line", String(err))));
}

function runSlash(cmd) {
  input.value = "";
  sizeInput();
  if (cmd === "/new" || cmd === "/clear") {
    resetSession();
    return;
  }
  if (cmd === "/btw") {
    openSideQuestions();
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
  const conv = getCurrent();
  if (!conv) return;
  // "New session" is the one place we deliberately end an agent: the user has
  // said they're done with it. Everywhere else we detach and leave it running.
  if (conv.agentId) {
    await invoke("agent_stop", {
      anchorId: conv.key,
      agentId: conv.agentId,
      conn: conv.conn ?? null,
    }).catch(() => {});
  } else {
    await invoke("agent_detach", { anchorId: conv.key }).catch(() => {});
  }
  conv.started = false;
  conv.sessionId = null;
  conv.agentId = null;
  conv.replaying = false;
  conv.replayReq = null;
  conv.replayCtl = null;
  conv.initReqId = null;
  failPendingControls(conv.pendingCtl, "session reset");
  // The side thread answered against a session that no longer exists — its
  // context is gone, so replaying it as history would misinform the new one.
  clearSideQuestions(conv);
  conv.echoPending = [];
  conv.rewindCard = null;
  conv.liveMsg = null;
  conv.liveBlocks = {};
  conv.permCards.clear();
  conv.toolRuns.clear();
  conv.taskMeta.clear();
  conv.msgEls.clear();
  conv.lastMsgEl = null;
  clearRuns(conv);
  conv.queue = [];
  conv.resumeAttempted = true; // don't auto-resume the old session again
  conv.logEl.textContent = "";
  conv.contextPct = null;
  setSessionUsage(null);
  if (conv.primary) updateAnchor(conv.anchorId, { lastSessionId: null, agentId: null });
  resetTurns(conv);
  // A brand-new session inherits no plan: strip and rail both start empty
  // (the rail follows the emptied log on its next refresh).
  resetTodos(conv);
  resetSessionEdits(conv); // a brand-new session has edited nothing yet
  refreshRail(conv);
  setBusy(conv, false);
  setStatus(conv, "idle");
  showWelcome(conv);
}

// The user bubble for a sent (or queued) message.
function userBubble(text, atts) {
  // A typed slash command reads as a command pill, not a prose bubble.
  const bubble = div("msg user" + (text.startsWith("/") ? " cmd" : ""));
  ensureTurnHeading(bubble, "You"); // queued/unsent rows are turns too
  for (const a of atts) {
    if (a.kind === "image") {
      const thumb = document.createElement("img");
      thumb.className = "sent-image";
      thumb.src = a.url;
      bubble.appendChild(thumb);
    } else {
      // Filename lands via textContent (dom.js) — it's user input.
      bubble.appendChild(div("sent-file", `${a.kind === "pdf" ? "PDF" : "file"} · ${a.name}`));
    }
  }
  if (text) bubble.appendChild(document.createTextNode(text));
  return bubble;
}

// --- Message queue: typing while a turn is in flight ---
// A message sent while busy lands in the log immediately as a dashed "queued"
// row (with a cancel ×) and is dispatched when the current turn's result
// arrives. Rows dispatch in order, one per completed turn.

function enqueueMessage(conv, text, atts) {
  const row = userBubble(text, atts);
  row.classList.add("queued");
  const tag = div("queue-tag");
  tag.appendChild(document.createTextNode("queued"));
  const item = { text, atts, row, tag };
  const cancel = mkBtn("×", "queue-cancel", () => {
    removeQueued(conv.queue, item);
    row.remove();
  });
  cancel.title = "Cancel queued message";
  tag.appendChild(cancel);
  row.appendChild(tag);
  conv.queue.push(item);
  append(conv, row);
  // Queued rows deliver FIFO, so echo order still matches render order; a
  // cancelled row leaves the DOM and the echo matcher skips it.
  noteUserBubble(conv, row, text);
}

async function flushQueue(conv) {
  if (conv.busy || !conv.started || !conv.queue.length) return;
  // The head row keeps its queued tag until the write is accepted: a failed
  // delivery abandons the whole queue — this row included, so a message never
  // renders as plainly sent when the agent never took it.
  const item = conv.queue[0];
  const r = await deliverTurn(
    conv,
    sendEffects(conv, () =>
      invoke("agent_send", {
        anchorId: conv.key,
        text: item.text,
        content: buildContent(item.text, item.atts),
      })
    )
  );
  if (r !== SENT) return; // deliverTurn marked the queue (incl. this row) unsent
  // By identity, not shift(): the row's × can splice the queue during the
  // await above, and a positional pop would evict the wrong message.
  removeQueued(conv.queue, item);
  item.row.classList.remove("queued");
  item.tag.remove();
}

// A session that died (or was reset) can't receive its queued messages; mark
// the rows unsent rather than dropping them silently.
function abandonQueue(conv, reason) {
  markUnsent(conv.queue, reason);
  conv.queue = [];
}

// --- Per-conversation drafts ------------------------------------------------
// The stash/restore semantics (including their interplay with ↑/↓ history
// browsing) are the pure half in composerDraft.js; this is the persistence
// wiring: drafts mirror into uistate.js ("chatDrafts", keyed by conv.key —
// anchor ids, which survive restarts) so unfinished text outlives the app.
// Saves debounce while typing and flush immediately on stash/send/close; the
// shared timer is safe because every flush clears it first.

let draftTimer = 0;

function saveDraftNow(key, text) {
  clearTimeout(draftTimer);
  saveUiState({ chatDrafts: withDraft(getUiState().chatDrafts, key, text) });
}

function scheduleDraftSave(key, text) {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => saveDraftNow(key, text), 300);
}

// --- Composer prompt history (↑/↓) ---
// Per-conversation: ↑ on the first line recalls the previous prompt, further ↑
// walks back, ↓ walks forward and finally restores the in-progress draft.

function setComposer(text) {
  input.value = text;
  input.setSelectionRange(text.length, text.length);
  sizeInput();
  closePop(); // recalled "/foo" must not pop the command list mid-browse
}

// Returns true when the keydown was consumed as history navigation.
function historyNav(e) {
  const conv = getCurrent();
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
  if (cliGated()) {
    toast(`Chat requires Claude Code v${CLI_VERIFIED}+ (installed: v${cliVersion})`);
    return;
  }
  const text = input.value.trim();
  const atts = getPendingAttachments();
  const conv = getCurrent();
  if ((!text && !atts.length) || !conv) return;
  // `/btw <question>` is a side question, not a turn: it goes out on the
  // control channel and answers into its own panel, leaving the transcript —
  // and a turn in flight — untouched (sideQuestion.js). Attachments have
  // nowhere to go in that request, so a composer holding one falls through to
  // the normal send rather than silently dropping it.
  const btw = /^\/btw(?:\s+([\s\S]+))?$/.exec(text);
  if (btw && !atts.length) {
    input.value = "";
    saveDraftNow(conv.key, "");
    sizeInput();
    closePop();
    openSideQuestions(btw[1] ?? "");
    return;
  }
  // `/context` prefers the structured `get_context_usage` control request
  // over sending the slash command as a turn: same channel the side questions
  // ride, so it answers even mid-turn, and the response carries what the
  // rendered legend can't — rawMaxTokens (the window actually measured
  // against) and overLimit's hard_limit/compaction_window distinction
  // (claude-2.1.237-protocol-notes.md §4). Any failure — older CLI, dead
  // agent, unusable payload — falls through to the text path below, whose
  // card slashResultCard still parses. No echo will come for the bubble, so
  // it is never noted as a rewind target.
  if (text === "/context" && !atts.length && conv.started && !conv.replaying) {
    const resp = await sendControlRequest(conv, { subtype: "get_context_usage" }, 6_000).catch(
      () => null
    );
    const parsed = resp && contextFromUsage(resp, conv.model ?? "");
    if (parsed) {
      pushHistory(conv, text);
      saveDraftNow(conv.key, "");
      input.value = "";
      sizeInput();
      closePop();
      clearWelcome(conv);
      append(conv, userBubble(text, []));
      conv.contextHead = parsed.head; // the context bar reads this (contextBar.js)
      append(conv, renderContextCard(parsed));
      return;
    }
  }
  // `/rename` typed straight into the composer is the same rename the tab's
  // menu performs — and it's the only way to reach one when a lone chat keeps
  // the strip hidden. Take the name here so the tab agrees with the CLI.
  const renamed = /^\/(?:rename|name)\s+(.+)$/.exec(text);
  if (renamed) {
    conv.title = renamed[1].trim();
    conv.titleUserSet = true;
    renderChatTabs();
  }
  // The first prompt names the tab — "Chat 2" says nothing once there are
  // three of them. A name the user typed outranks it.
  if (!conv.history.length && text && !conv.titleUserSet) {
    conv.title = text.length > 24 ? `${text.slice(0, 24).trimEnd()}…` : text;
    renderChatTabs();
  }
  pushHistory(conv, text); // also clears conv.draft
  saveDraftNow(conv.key, "");
  input.value = "";
  clearPendingAttachments();
  sizeInput();
  closePop();
  // The busy/queue rules — including clearing busy on every delivery failure
  // so the Send button can't wedge as Stop — live in sendState.js, where
  // they're unit-tested.
  await runSend(conv, {
    enqueue: () => enqueueMessage(conv, text, atts),
    ensureSession: () => ensureSession(conv),
    present: () => {
      clearWelcome(conv);
      const bubble = userBubble(text, atts);
      append(conv, bubble);
      // Remembered until its --replay-user-messages echo delivers the uuid
      // that makes the bubble a rewind target (rewind.js).
      noteUserBubble(conv, bubble, text);
    },
    ...sendEffects(conv, () =>
      invoke("agent_send", { anchorId: conv.key, text, content: buildContent(text, atts) })
    ),
  });
}

// The effects deliverTurn needs, shared by every path that writes a user turn.
function sendEffects(conv, deliver) {
  return {
    setBusy: (b) => setBusy(conv, b),
    deliver,
    renderError: (msg) => append(conv, div("err-line", msg)),
    setStatus: (text, cls) => setStatus(conv, text, cls),
    // A failed send/spawn voids the queue: the result event those rows wait
    // for is never coming, and the next Enter must not overtake them.
    abandonQueue: (why) => abandonQueue(conv, `not sent — ${why}`),
  };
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
  // A background agent inherits whatever the composer is set to — the user
  // picked those knobs for the prompt they just typed.
  conv.modelVal = modelVal;
  conv.effortVal = effortPick.value;
  await startSession(conv, { cwd, permissionMode });
  clearWelcome(conv);
  const bubble = div("msg user", task);
  append(conv, bubble);
  noteUserBubble(conv, bubble, task);
  // deliverTurn (not a bare invoke) so a failed write leaves the background
  // conversation idle with a visible error instead of wedged busy.
  await deliverTurn(conv, sendEffects(conv, () => invoke("agent_send", { anchorId, text: task })));
}

async function runInBackground() {
  const text = input.value.trim();
  if (!text) return;
  const current = getCurrent();
  const repo = activeRepoAnchor();
  if (!repo?.path) {
    if (current) append(current, div("err-line", "Anchor a folder first to run a background agent."));
    return;
  }
  // Worktrees are local-filesystem specific; remote anchors can't create them.
  if (repo.connection) {
    if (current) append(current, div("err-line", "Background agents (git worktrees) aren't supported on remote workspaces."));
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
    // Fire-and-forget: a fresh worktree inherits nothing from the repo's
    // Claude trust, so check the worktree dir itself. A trusted parent (even
    // one granted moments ago) is silently extended to the worktree — one
    // consent covers the tree it spawned — and the spawn never waits on any
    // of it. Local only, like worktrees themselves (repo.connection ⇒ bailed
    // above).
    ensureWorktreeTrust(repo.path, wt.path, null);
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
  // Which messages are reachable just changed wholesale — the outgoing
  // conversation's log is detached now. The editor's "Claude edited this"
  // chip is keyed on its target still being on screen (editLinks.js), so it
  // has to re-decide here or it would keep offering a jump into a log the user
  // has switched away from.
  window.dispatchEvent(new Event("chat-edits-changed"));
}

/// Put `conv` in the pane: mount its log and re-point every control at it.
/// Shared by the anchor switch below and the tab strip, which selects among
/// the conversations of the workspace already on screen.
function showConv(conv) {
  const prev = getCurrent();
  if (prev === conv) return;
  if (prev) {
    prev.scrollTop = log.scrollTop;
    // In-progress text follows its conversation, not the pane: stash it on
    // the one being left (draft semantics in composerDraft.js) and persist,
    // then restore the incoming conversation's own draft below.
    saveDraftNow(prev.key, stashDraft(prev, input.value));
  }
  setCurrent(conv);
  mountConv(conv);
  refreshSideQuestions(); // the side thread belongs to the conversation, not the pane
  input.value = restoreDraft(conv);
  sizeInput();
  closePop(); // a restored "/…" or "@…" draft must not pop mid-switch
  permMode.value = conv.permModeVal ?? permDefault();
  syncPermTint();
  modelVal = conv.modelVal ?? "";
  effortPick.value = conv.effortVal || "medium";
  syncEffortIcon();
  setSessionUsage(conv.contextPct);
  renderHeader(conv);
  applyStatusBar();
  refreshSendButton();
  // The docked chrome belongs to the conversation, not the pane: the incoming
  // one's todos and turns replace the outgoing one's outright (both widgets
  // no-op for any conversation whose log isn't mounted, so this is the only
  // place a switch can be observed).
  refreshTodoStrip(conv);
  refreshRail(conv);
  // Same rule for the diff inbox's toggle: the edits it counts belong to the
  // incoming conversation, not the pane.
  refreshDiffInbox(conv);
  // Same rule for the context bar: what is anchored, checked out and open is
  // read fresh for the incoming conversation (and its own branch baseline).
  refreshContextBar(conv);
  // Looking at a conversation clears its pending alert (done / needs-input /
  // error).
  badge(conv, conv.busy ? "working" : "idle");
  renderChatTabs();
  applyCliGate();
}

function switchTo(anchor) {
  const key = anchor?.id ?? GLOBAL_KEY;
  // Compared against the workspace, not the visible conversation: a re-emit
  // for the anchor we're already on must not yank the user off a second tab
  // back to the primary one.
  if (baseKey === key) return;
  baseKey = key;

  let conv = convs.get(key);
  const fresh = !conv;
  if (!conv) {
    conv = makeConv(key, anchor?.id ?? null, anchor?.path ?? null);
    // Bound at creation rather than read from activeAnchor() at call time, so
    // a background conversation still talks to its own host after a switch.
    conv.conn = anchor?.connection ?? null;
    conv.permModeVal = anchor?.permMode ?? permDefault();
    conv.modelVal = anchor?.model ?? modelDefault();
    // "" would leave the effort select (and its icon) valueless — see
    // syncEffortIcon; anchors that never stored an effort mean "medium".
    conv.effortVal = anchor?.effort || "medium";
    convs.set(key, conv);
  }
  showConv(conv);

  // First time we land on this anchor: attach to its live agent, or offer the
  // resume card. Both are async (they ask the host what's actually running),
  // so failures land in the log rather than the console.
  if (fresh && !conv.resumeAttempted) {
    conv.resumeAttempted = true;
    restoreConv(conv, anchor).catch((err) => {
      showWelcome(conv);
      append(conv, div("err-line", String(err)));
    });
  }
}

// --- Conversation tabs -----------------------------------------------------
// A workspace can hold several conversations at once. They share its cwd, host
// and knobs; each gets its own agent, its own log and its own tab. Only the
// first is bound to the anchor (see conv.primary) — the extras are per-session
// and are detached, never killed, when their tab is closed.

let baseKey = null; // the workspace whose conversations the strip is showing
let chatStrip = null;

/// This workspace's conversations, in creation order (the base first).
function chatTabs() {
  return [...convs.values()].filter((c) => baseKeyOf(c.key) === baseKey);
}

function renderChatTabs() {
  const list = chatTabs();
  chatStrip?.render(
    list.map((c) => ({
      id: c.key,
      title: c.title,
      // A working conversation says so from the tab, even when it isn't the
      // one on screen.
      subtitle: c.busy ? `${c.title} — working` : c.title,
      dirty: c.busy,
      closable: !c.primary && list.length > 1,
    })),
    getCurrent()?.key,
  );
}

/// Open another conversation in the current workspace. It starts its agent
/// lazily, on the first prompt, like any other new session.
export function newChatTab() {
  if (!baseKey) return;
  const base = convs.get(baseKey);
  let n = 2;
  while (convs.has(`${baseKey}#${n}`)) n++;
  const conv = makeConv(`${baseKey}#${n}`, base?.anchorId ?? null, base?.projectCwd ?? null);
  conv.conn = base?.conn ?? null;
  conv.permModeVal = base?.permModeVal ?? permDefault();
  conv.modelVal = base?.modelVal ?? modelDefault();
  conv.effortVal = base?.effortVal || "medium";
  conv.resumeAttempted = true; // brand new — there is nothing to resume
  convs.set(conv.key, conv);
  showConv(conv);
  showWelcome(conv);
  document.getElementById("chat-input")?.focus();
}

/// Close a conversation tab. The agent is detached, not killed — the same rule
/// removing a workspace follows. The primary conversation has no close button.
export function closeChatTab(key) {
  const conv = convs.get(key);
  if (!conv || conv.primary) return;
  invoke("agent_detach", { anchorId: key }).catch(() => {});
  convs.delete(key);
  saveDraftNow(key, ""); // a closed tab's persisted draft would otherwise leak forever
  if (getCurrent() === conv) showConv(convs.get(baseKey) ?? chatTabs()[0]);
  else renderChatTabs();
}

export function closeActiveChatTab() {
  const conv = getCurrent();
  if (conv) closeChatTab(conv.key);
}

// --- Renaming a conversation ---------------------------------------------
// Only chat tabs can be renamed, and it's the one tab type where that makes
// sense: a terminal's title belongs to the shell (OSC 0/2 rewrites it every
// command) and an editor's is the filename, but a chat's is a guess — the
// first 24 characters of the opening prompt.
//
// The name goes to the CLI's own `/rename`, which appends a `custom-title`
// record to the session transcript. So it outlives the app, and `claude
// --resume` and the session drawer show it too — a title we only held in
// memory would vanish on restart. `/rename` with no argument has the CLI name
// the conversation from its own context.

/// Hand a rename to the CLI, if there's a session able to take it right now.
/// If not, it waits on the conv and goes out when the turn ends (see the
/// `result` case in the stream handler).
function flushRename(conv) {
  const name = conv.pendingRename;
  if (name == null || !conv.started || conv.busy) return;
  conv.pendingRename = null;
  // Fire-and-forget: the CLI echoes its own confirmation into the log, and the
  // tab already shows the new name. The write is bookkeeping, not a user turn:
  // once accepted, its upcoming result is marked stale so it can't clear busy
  // for a real turn the user starts in the meantime. (On a failed write no
  // result is coming, so nothing is marked.)
  invoke("agent_send", { anchorId: conv.key, text: `/rename ${name}`.trim() })
    .then(() => supersedeTurn(conv))
    .catch((err) => append(conv, div("err-line", `rename failed: ${err}`)));
}

/// Rename `conv` to `name`, or ask the CLI to pick one when `name` is null.
function renameChat(conv, name) {
  if (!conv) return;
  if (name) {
    conv.title = name;
    conv.titleUserSet = true;
    renderChatTabs();
  }
  conv.pendingRename = name ?? "";
  flushRename(conv);
}

function chatTabMenu(key, ev) {
  const conv = convs.get(key);
  if (!conv) return;
  showMenu(ev.clientX, ev.clientY, [
    { label: "Rename…", run: () => chatStrip?.beginRename(key, (name) => renameChat(conv, name)) },
    // Only for a conversation with an agent to re-attach *to*. Distinct from
    // "New session" in the drawer, which ends the agent rather than rejoining
    // it: this is the one that gets a stalled stream back without losing work.
    ...(conv.started && conv.agentId
      ? [{ label: "Re-attach stream", run: () => { showConv(conv); restartChatStream(); } }]
      : []),
    // The CLI needs something to name *from*, so this only earns its slot once
    // the conversation has actually said something.
    ...(conv.started && conv.history.length
      ? [{ label: "Name from conversation", run: () => renameChat(conv, null) }]
      : []),
    ...(conv.primary ? [] : ["-", { label: "Close tab", danger: true, run: () => closeChatTab(key) }]),
  ]);
}

export function cycleChatTab(dir) {
  const list = chatTabs();
  if (list.length < 2) return;
  const i = list.indexOf(getCurrent());
  showConv(list[(i + dir + list.length) % list.length]);
}

export function selectChatTabIndex(n) {
  const list = chatTabs();
  if (list.length) showConv(list[Math.min(n, list.length - 1)]);
}

// Drop a conversation when its anchor is removed. The agent is *detached*, not
// killed — removing a workspace shouldn't destroy work in flight, and the
// agents view still lists it by host.
function stopConv(key) {
  const conv = convs.get(key);
  if (!conv) return;
  invoke("agent_detach", { anchorId: key }).catch(() => {});
  convs.delete(key);
}

/// Attach to every other anchor's live agent at launch, so background work
/// keeps badging and notifying without the user visiting each workspace first.
async function attachBackgroundAgents(anchors) {
  const activeId = activeAnchor()?.id ?? null;
  const pending = anchors.filter((a) => a.agentId && a.id !== activeId);
  if (!pending.length) return;
  // One list per host, not one per anchor.
  const byHost = new Map();
  for (const a of pending) {
    const key = a.connection ? connLabel(a.connection) : "";
    if (!byHost.has(key)) byHost.set(key, { conn: a.connection ?? null, anchors: [] });
    byHost.get(key).anchors.push(a);
  }
  for (const { conn, anchors: group } of byHost.values()) {
    const live = new Set((await listAgents(conn)).filter((x) => x.live).map((x) => x.id));
    for (const a of group) {
      if (!live.has(a.agentId)) continue;
      let conv = convs.get(a.id);
      if (!conv) {
        conv = makeConv(a.id, a.id, a.path);
        conv.conn = a.connection ?? null;
        conv.permModeVal = a.permMode ?? permDefault();
        conv.modelVal = a.model ?? modelDefault();
        conv.effortVal = a.effort || "medium";
        conv.resumeAttempted = true;
        convs.set(a.id, conv);
      }
      if (conv.started) continue;
      await attachAgent(conv, a.agentId).catch(() => {});
    }
  }
}

export function initClaudePanel() {
  // Fold expansions are session-scoped (focusFold.js), the same deal editor.js
  // gives its open-tab set: a re-attach or resume inside the running app puts
  // the user's opened turns back, a restart starts folded.
  clearFoldState();
  // Same deal for the two docked widgets: a restart starts with the window as
  // uncluttered as a fresh install, a re-attach inside the running app puts
  // back whatever the user docked.
  clearChromeState();
  // …and for the diff inbox's per-hunk sign-off (#10): the marks refer to
  // hunks of a transcript that a restart has already thrown away.
  clearInboxReview();
  initTodoStrip();
  initTurnRail();
  initContextBar();
  initDiffInbox();
  initChatLinks(); // file paths in the transcript open the editor (#7)
  // The backend collapsed an anchor id this client minted onto a surviving
  // anchor (same path + connection registered first by another client).
  // Conversations remember which workspace they belong to via conv.anchorId;
  // follow the rename so lastSessionId/agentId patches keep landing on the
  // real anchor. conv.key stays put — it names the agent session, which was
  // spawned under the minted id and is still valid.
  window.addEventListener("anchor-aliased", (e) => {
    const { from, to } = e.detail;
    for (const conv of convs.values()) {
      if (conv.anchorId === from) conv.anchorId = to;
    }
  });
  // The bell's `attach →` on an unattended agent (notify.js, E7). Already
  // streaming somewhere? Just show that conversation. Otherwise attach into
  // the current workspace — an idle conversation is reused, a busy or
  // already-attached one gets a fresh tab (the sessions drawer's onAttach
  // precedent, minus clobbering live work).
  window.addEventListener("unattended-attach", async (e) => {
    const agentId = e.detail?.agentId;
    if (!agentId) return;
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "claude" }));
    let conv = [...convs.values()].find((c) => c.agentId === agentId && c.started);
    if (conv) {
      showConv(conv);
      return;
    }
    conv = getCurrent();
    if (conv && (conv.busy || conv.started)) {
      newChatTab();
      conv = getCurrent();
    }
    if (!conv) return;
    // announce.rs watches this machine's agents dir; the agent is local.
    conv.conn = null;
    try {
      await attachAgent(conv, agentId);
    } catch (err) {
      append(conv, div("err-line", String(err)));
    }
  });
  // Rewind's two capabilities that live here (import cycle otherwise): the
  // correlated control_request writer and the fork flow (notes §5).
  initRewind({
    sendControl: (conv, request) => sendControlRequest(conv, request),
    forkAt: (conv, uuid, text) => forkAtMessage(conv, uuid, text),
  });
  // Side questions need the request id back (to withdraw one), so they get the
  // with-id writer rather than the promise-only wrapper (notes §8).
  initSideQuestion({
    sendControl: (conv, request, timeoutMs) =>
      sendControlRequestWithId(conv, request, timeoutMs),
    cancelControl: (conv, reqId) => cancelControlRequest(conv, reqId),
  });

  listen("claude://message", (e) => handleMessage(e.payload));
  // Both routed through the gen gate: a superseded reader's buffered stderr
  // must not surface as fresh errors, a stale exit must not end the current
  // view, a buffered one waits for the own-attach window to settle, and a
  // newer-gen event (stderr never carries a replay head) resyncs via our own
  // re-attach rather than being trusted mid-stream.
  listen("claude://stderr", (e) => {
    const conv = convs.get(e.payload.anchorId);
    if (!conv) return;
    routeEvent(
      conv,
      { kind: "stderr", gen: e.payload.gen, agentId: e.payload.agentId ?? null, data: e.payload.data },
      genHooks,
    );
  });
  listen("claude://exit", (e) => {
    const conv = convs.get(e.payload.anchorId);
    if (!conv) return;
    routeEvent(conv, { kind: "exit", gen: e.payload.gen, agentId: e.payload.agentId ?? null }, genHooks);
  });

  // Browser bridge only (the webview transport never emits ws://resync): a WS
  // gap dropped every claude:// event broadcast meanwhile, and a gap longer
  // than the server's disconnect grace also dropped this client's anchor
  // claims — leaving the still-flowing streams fair game for the next GUI
  // reload's reap. Re-attach every agent-bound conversation: attachAgent goes
  // through the full resetForReplay path (log cleared and rebuilt from the
  // replayed stream, conv.gen advanced), so the catch-up can't double-render,
  // and the re-attach re-claims the anchor via the dispatch bridge.
  //
  // Guarded by the scheduler (see reattach.js): the server emits resync on
  // every pump lag and a pass broadcasts full transcripts to every client, so
  // unthrottled it is a feedback loop — single-flight with one coalesced
  // follow-up, and lag-triggered passes rate-limited; socket reopens (real
  // gaps, already throttled by the reconnect backoff) always pass.
  reattacher = makeReattachScheduler(() =>
    runReattachPass(
      convs,
      (conv) => attachAgent(conv, conv.agentId),
      (conv, e) => setStatus(conv, `re-attach failed: ${e}`, "err"),
    ),
  );
  listen("ws://resync", (e) => {
    reattacher.trigger(e?.payload?.reason === "lag" ? "lag" : "reopen");
  });

  initNotifications();

  // Conversation tabs: the strip under the pane header, its + button, and the
  // repaint chatStatus.js asks for when any conversation starts or stops work.
  chatStrip = new TabStrip("claude-pane", {
    onSelect: (key) => {
      const conv = convs.get(key);
      if (conv) showConv(conv);
    },
    onClose: closeChatTab,
    onMenu: chatTabMenu,
    onRename: (key) => {
      const conv = convs.get(key);
      if (conv) chatStrip.beginRename(key, (name) => renameChat(conv, name));
    },
  });
  document.getElementById("chat-new-tab").addEventListener("click", newChatTab);
  window.addEventListener("chat-tabs-changed", renderChatTabs);

  bgBtn?.addEventListener("click", runInBackground);

  window.addEventListener("anchors-loaded", () => {
    attachBackgroundAgents(allAnchors()).catch((e) =>
      console.error("background agent attach failed", e)
    );
  });

  // Follow the active anchor; swap conversations on switch.
  onAnchorChange(switchTo);
  window.addEventListener("anchor-removed", (e) => stopConv(e.detail));

  // ⌘⇧A fleet palette hand-off. The palette activates a covering anchor
  // itself; this finishes the two cases switchTo can't: re-attaching when the
  // workspace's conversation already exists (restore only attaches on first
  // land), and an agent with no covering anchor, which gets its own tab bound
  // to the agent's host and cwd rather than borrowing the workspace's — a
  // conversation that silently talked to a different host would be exactly
  // the context drift the anchor model exists to prevent.
  window.addEventListener("fleet-attach", async (e) => {
    const d = e.detail ?? {};
    if (!d.agentId) return;
    await Promise.resolve(); // the palette's setActiveAnchor already ran; settle its microtasks
    let conv = getCurrent();
    if (conv?.agentId === d.agentId) return; // restore already attached this one
    if (d.anchorId) {
      if (!conv || conv.anchorId !== d.anchorId) return; // switch didn't land — don't hijack
    } else {
      if (!baseKey) return;
      let n = 2;
      while (convs.has(`${baseKey}#${n}`)) n++;
      conv = makeConv(`${baseKey}#${n}`, null, d.cwd ?? null);
      conv.conn = d.conn ?? null;
      conv.permModeVal = permDefault();
      conv.modelVal = modelDefault();
      conv.effortVal = "medium";
      conv.resumeAttempted = true; // attaching below — nothing to resume
      if (d.label) conv.title = d.label;
      convs.set(conv.key, conv);
      showConv(conv);
    }
    try {
      await attachAgent(conv, d.agentId);
    } catch (err) {
      append(conv, div("err-line", String(err)));
    }
  });

  // Single ticker keeps the visible "working" elapsed counter live — and the
  // running list's per-item ages, which outlast the turn when shells are alive.
  setInterval(() => {
    const conv = getCurrent();
    if (!conv) return;
    if (conv.busy || runCount(conv)) applyStatusBar();
    tickRunningPop();
  }, 1000);

  // Primary button doubles as Stop while a turn is in flight.
  sendBtn.addEventListener("click", () => {
    const conv = getCurrent();
    conv?.busy ? interrupt(conv) : send();
  });

  input.addEventListener("keydown", (e) => {
    if (pop.classList.contains("open") && popItems.length) {
      // keydown → action is slashPop.popKeyAction (pinned): ↹ completes the
      // token without running, ↵ runs, ⌘↵ opens the command's SKILL.md in
      // the editor, esc dismisses. Unowned keys fall through to the composer.
      const act = popKeyAction(e);
      if (act) {
        e.preventDefault();
        const it = popItems[popSel];
        if (act === "next") {
          popSel = (popSel + 1) % popItems.length;
          renderPop();
        } else if (act === "prev") {
          popSel = (popSel - 1 + popItems.length) % popItems.length;
          renderPop();
        } else if (act === "dismiss") {
          closePop();
        } else if (act === "complete") {
          // The @-file popup has no complete/run split — inserting the
          // mention is its only apply, on either key.
          (it.complete ?? it.apply)();
        } else if (act === "open-doc") {
          openSelectedSkillDoc();
        } else {
          it.apply();
        }
        return;
      }
    }
    if (historyNav(e)) {
      e.preventDefault();
      return;
    }
    if (e.key === "Escape" && getCurrent()?.busy) {
      e.preventDefault();
      interrupt(getCurrent());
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
    // draft (↑ from here stashes it and walks back again). The draft also
    // mirrors to the conversation live (debounce-persisted), so a tab switch
    // or restart can't lose more than the last keystrokes of typing.
    const conv = getCurrent();
    if (conv) {
      conv.histIdx = -1;
      conv.draft = input.value;
      scheduleDraftSave(conv.key, input.value);
    }
    sizeInput();
    updatePop();
  });
  // The composer's 40%-of-panel cap tracks the panel.
  window.addEventListener("resize", sizeInput);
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
