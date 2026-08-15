// The shared context bar (#9), DOM half: one strip above the composer that
// says what the agent and the human are each pointed at — and, the part worth
// the pixels, flags when those have come apart and offers the one-click fix.
//
// What it shows for the CURRENT conversation (never a background one — the
// same rule the todo strip and the rail live by, enforced the same way, on
// `conv.logEl.isConnected`):
//
//   workspace  the active anchor (anchors.js)
//   branch     the last git://status snapshot for that root — the event the
//              titlebar already repaints from, not a poll of our own
//   editor     the file in front, with the conn its tab was opened under
//   shell      the front shell's OSC 7 cwd, which arrives with every prompt
//   context    conv.contextPct, the very number usage.js paints in the ring,
//              plus the exact header contextCard.js parsed at the last
//              /context. Nothing here is recomputed and nothing is refetched.
//
// Resting appearance: NOTHING. The strip is hidden, and the only trace of the
// feature is one quiet icon button among the toggles already in the context
// row. It opens itself only when something has actually diverged, and even
// then only for the two divergences that are about a *place* — the branch note
// waits for you to look. That asymmetry is deliberate: a bar that appears over
// the composer had better be about something you can act on right now.
//
// Cost: no timer. Every input is an event that already fires — anchor change,
// git://status, the editor's tab repaint, and OSC 133's prompt marks (the same
// signal titlebar.js refreshes its anchorless readout from, and the one that
// accompanies every OSC 7 cwd report).
//
// The detection rules, the path arithmetic and every label are pure and live
// in contextDrift.js (pinned by ui/test/contextDrift.test.js); this file is
// the wiring, the paint, and the three reconcile actions.
import { listen } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { activeAnchor, allAnchors, activePath, setActiveAnchor, onAnchorChange } from "./anchors.js";
import { focusedShellInfo, runInFocusedShell } from "./terminals.js";
import { openFileInfo } from "./editor.js";
import { homeOf } from "./pathDetect.js";
import { toast } from "./toast.js";
import { setPressed } from "./a11y.js";
import { isChromeOpen, setChromeOpen } from "./chatChrome.js";
import {
  detectDrift,
  driftSummary,
  shouldAutoShow,
  displayPath,
  contextLabel,
  cdCommand,
  normDir,
  isUnder,
  hostKey,
} from "./contextDrift.js";

// Elements are looked up lazily (the pure half is imported by ui/test, where
// there is no document — and this module is only ever reached through the
// chat panel's init anyway).
let barEl = null;
let btnEl = null;
const bar = () => (barEl ??= document.getElementById("context-bar"));
const btn = () => (btnEl ??= document.getElementById("chat-ctx-btn"));

// The conversation the bar is painting, so the event listeners below can
// repaint without reaching into convs.js (which would make this module part of
// an import cycle for nothing) — same trick todoStrip.js uses.
let shown = null;

// Branch per watched root, folded in from the status service's snapshots. The
// active anchor's root is always watched (tree.js), so this tracks checkouts
// with no round trip of its own — exactly what the titlebar does with the same
// event.
const branchByRoot = new Map();

// The host each workspace's shells report over OSC 7 while they are still
// inside that workspace. Learned, never configured: it is what lets an `ssh`
// typed INTO a shell read as "another machine" instead of as drift. Keyed by
// the workspace's connection key, so a local and a remote workspace can't
// teach each other the wrong baseline.
const shellHostBaseline = new Map();

// Conversations that have seen this exact set of divergences and said "not
// now": key → the drift signature that was muted. A different divergence has a
// different signature, so muting is never a permanent gag.
const muted = new Map();

// A workspace switch invalidates both of the "where is the human" readings for
// a moment: the editor still holds the leaving workspace's file until its
// flush-and-restore finishes (editor.js followWorkspace), and the front shell
// still reports the old cwd until its respawned shell draws a prompt. Reading
// either of those against the NEW anchor is a guaranteed false positive — one
// that would flash a warning bar over the composer on every switch.
//
// So each is marked stale on the switch and stays out of the comparison until
// its own source speaks again: the editor's tab-strip repaint, and the shell's
// next OSC 133 prompt mark. No timer, and no guessing how long a switch takes.
// A shell with no integration at all never clears — which is the same answer
// the reconcile gives (see runInFocusedShell): if we can't tell what state
// that shell is in, we don't get to have opinions about it.
let staleShell = false;
let staleEditor = false;

const sigOf = (items) => items.map((i) => `${i.kind}:${i.detail}`).join("|");

/// Everything the bar knows, assembled from the modules that already own each
/// piece. Pure data — detectDrift does the thinking.
function gather(conv) {
  const anchor = activeAnchor();
  const editor = staleEditor ? null : openFileInfo();
  const home = homeOf(anchor?.path ?? "") ?? homeOf(editor?.path ?? "");
  const shell = staleShell ? null : focusedShellInfo();
  // Learn the baseline while the shell is demonstrably still in the workspace.
  if (anchor && shell?.host && shell.path && isUnder(shell.path, anchor.path, home)) {
    shellHostBaseline.set(hostKey(anchor.connection ?? null), shell.host);
  }
  const branch = anchor ? (branchByRoot.get(anchor.path) ?? null) : null;
  // The conversation's branch baseline: whatever the repo was on the first
  // time this conversation was looked at with a branch known. Recorded here
  // rather than at conversation creation because that is where the branch is
  // first knowable — the snapshot arrives after the conv object exists.
  //
  // Guarded on the conversation actually belonging to this workspace: a
  // repaint can land in the gap between an anchor switch and the conversation
  // swap that follows it, and baselining a conversation against another
  // workspace's branch would invent a change that never happened.
  if (conv && branch && !conv.startBranch && conv.anchorId === anchor?.id) {
    conv.startBranch = branch;
  }
  return {
    anchor: anchor ? { path: anchor.path, connection: anchor.connection ?? null } : null,
    anchors: allAnchors(),
    shell: shell && {
      ...shell,
      baselineHost: shellHostBaseline.get(hostKey(anchor?.connection ?? null)) ?? "",
    },
    editor,
    git: { branch, startBranch: conv?.startBranch ?? null },
    home,
  };
}

// --- Reconcile actions ------------------------------------------------------
// Every one of these runs from a click and only from a click. Nothing in this
// module reconciles anything on its own — the bar's job is to notice.

/// Put the front shell back in the workspace. This is the primary offer for a
/// wandered shell (rather than re-anchoring to the cwd) because it is the
/// SMALLER change of the two: a `cd` moves one shell, is undone by `cd -`, and
/// leaves what the agent is rooted at, what the tree lists, what the editor
/// saves against and which session resumes exactly as they were. Re-anchoring
/// moves all of those at once — so it is offered second, and only when it
/// costs nothing but a pointer move (an anchor for that directory already
/// exists; see detectDrift).
///
/// Safety is delegated to terminals.js's runInFocusedShell, which refuses
/// unless OSC 133 says the shell is sitting at a prompt — the same "is it
/// actually listening" question runInNewTab waits on, answered strictly here
/// because this shell is not a fresh one and may be inside vim or a build.
async function cdToWorkspace() {
  const path = activePath();
  if (!path) return;
  const why = await runInFocusedShell(cdCommand(normDir(path, homeOf(path)))).catch((e) => String(e));
  if (why) toast(`Didn't cd: ${why}`, "err");
}

function runAction(action) {
  if (action.id === "cd-anchor") return cdToWorkspace();
  if (action.id === "switch-anchor") {
    // A plain pointer move: the anchor already exists, and every panel follows
    // an anchor change already.
    setActiveAnchor(action.anchorId);
    return;
  }
  if (action.id === "accept-branch" && shown) {
    // Re-baseline rather than hide: the note is about a change since a moment
    // in time, so acknowledging it moves that moment to now — and the NEXT
    // checkout is reported again.
    shown.startBranch = branchByRoot.get(activePath()) ?? shown.startBranch;
    refreshContextBar(shown);
  }
}

// --- Paint ------------------------------------------------------------------

/// One "label value" chip in the resting readout. Values that are missing are
/// dropped by the caller rather than rendered as "—": a row of dashes is the
/// noise this bar exists to avoid.
function chip(label, value, title) {
  const c = div("cbar-chip");
  c.appendChild(el("span", "cb-key", label));
  c.appendChild(el("span", "cb-val", value));
  if (title) c.title = title;
  return c;
}

function readoutRow(ctx, conv) {
  const row = div("cbar-readout");
  const { anchor, home } = ctx;
  if (anchor) {
    row.appendChild(
      chip("workspace", displayPath(anchor.path, { home }), anchor.connection
        ? `${anchor.path} — on ${anchor.connection.host}`
        : anchor.path)
    );
  }
  if (ctx.git.branch) row.appendChild(chip("branch", ctx.git.branch));
  if (ctx.editor?.path) {
    row.appendChild(
      chip("editor", displayPath(ctx.editor.path, { root: anchor?.path, home }), ctx.editor.path)
    );
  }
  if (ctx.shell?.path) {
    const inside = anchor && isUnder(ctx.shell.path, anchor.path, home);
    row.appendChild(
      chip(
        "shell",
        // Inside the workspace the absolute path is noise — what the reader
        // wants to know is that it agrees.
        inside ? displayPath(ctx.shell.path, { root: anchor.path, home }) : displayPath(ctx.shell.path, { home }),
        ctx.shell.path
      )
    );
  }
  const cl = contextLabel({ pct: conv?.contextPct ?? null, head: conv?.contextHead ?? null });
  if (cl) row.appendChild(chip("context", cl, "Context window used by this conversation"));
  if (!row.children.length) row.appendChild(el("span", "cb-key", "nothing anchored"));
  return row;
}

function driftRow(item) {
  const row = div("cbar-row " + item.severity);
  row.appendChild(el("span", "cb-dot"));
  const text = div("cb-text");
  text.appendChild(el("span", "cb-what", item.text));
  if (item.detail) text.appendChild(el("span", "cb-detail", item.detail));
  row.appendChild(text);
  for (const a of item.actions) {
    const b = mkBtn(a.label, "cb-act" + (a.primary ? " primary" : ""), () => runAction(a));
    if (a.title) b.title = a.title;
    row.appendChild(b);
  }
  return row;
}

/// Repaint the bar for `conv`. A no-op for any conversation that isn't the one
/// mounted in #chat-log: a background agent's workspace is not what is on
/// screen, and its context is not what this bar is about.
export function refreshContextBar(conv) {
  const el0 = bar();
  const b = btn();
  if (!el0 || !b) return;
  if (!conv || !conv.logEl?.isConnected) return;
  shown = conv;
  const ctx = gather(conv);
  const items = ctx.anchor ? detectDrift(ctx) : [];
  const sig = sigOf(items);
  // A new/changed divergence un-mutes: "not now" was about what was on screen.
  if (muted.get(conv.key) !== sig) muted.delete(conv.key);
  const auto = shouldAutoShow(items) && !muted.has(conv.key);
  const open = auto || isChromeOpen(conv, "ctx");

  // The button is the whole resting footprint: hidden with no workspace (there
  // is nothing to report), otherwise one quiet icon among its peers, wearing a
  // dot only when something has diverged.
  b.hidden = !ctx.anchor;
  b.classList.toggle("drift", items.length > 0);
  b.classList.toggle("warn", shouldAutoShow(items));
  setPressed(b, open);
  const summary = driftSummary(items);
  b.title = summary || (open ? "Hide session context" : "Show session context");
  b.setAttribute("aria-label", b.title);

  el0.hidden = !open;
  if (!open) {
    el0.textContent = "";
    return;
  }
  el0.textContent = "";
  for (const item of items) el0.appendChild(driftRow(item));
  el0.appendChild(readoutRow(ctx, conv));
}

/// Wire the toggle and every event the bar follows. Called once from
/// initClaudePanel.
export function initContextBar() {
  const b = btn();
  b?.addEventListener("click", () => {
    if (!shown) return;
    const items = detectDrift(gather(shown));
    // Closing an auto-opened bar is a "not now" about THIS divergence, not a
    // stored preference — the stored flag stays off, so the bar goes back to
    // being absent as soon as the divergence is resolved.
    if (shouldAutoShow(items) && !muted.has(shown.key) && !isChromeOpen(shown, "ctx")) {
      muted.set(shown.key, sigOf(items));
    } else {
      muted.delete(shown.key);
      setChromeOpen(shown, "ctx", !isChromeOpen(shown, "ctx"));
    }
    refreshContextBar(shown);
  });

  const repaint = () => refreshContextBar(shown);

  // The workspace itself moved (a switch, or a '~' anchor healed to its real
  // path). claude.js swaps the conversation on the same signal and repaints
  // through showConv; this covers the case where the conversation does not
  // change but the workspace under it does.
  onAnchorChange(() => {
    staleShell = true;
    staleEditor = true;
    repaint();
  });

  // Branch, from the status service's push (no poll of ours). Kept for every
  // root it reports, so switching back to a workspace has its branch already.
  listen("git://status", (e) => {
    const { root, snapshot } = e.payload ?? {};
    if (!root) return;
    branchByRoot.set(root, snapshot?.branch ?? null);
    if (root === activePath()) repaint();
  });
  // The shell's cwd rides in on OSC 7, which its integration snippet emits
  // immediately before the OSC 133 prompt mark — so a prompt mark is exactly
  // when a new cwd has just landed. "D" (a command finished) catches the cd
  // itself; "A" catches a fresh shell's first prompt.
  window.addEventListener("shell-integration", (e) => {
    const k = e.detail?.kind;
    if (k !== "A" && k !== "D") return;
    staleShell = false; // this shell has spoken since the last workspace switch
    repaint();
  });
  // The file in front changed (editor.js broadcasts on every open/close/switch).
  window.addEventListener("editor-file-changed", () => {
    staleEditor = false;
    repaint();
  });
  // Coming back to the window is the other moment the world may have moved
  // under a bar nobody was watching (a checkout made in another app, a shell
  // driven from elsewhere). Free, and only when the window is actually shown.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) repaint();
  });
}
