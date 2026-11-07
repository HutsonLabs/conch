// Terminal tabs and splits. The terminal pane holds a strip of tabs; each tab
// owns a binary split tree (splitTree.js) whose leaves are shells — one xterm
// and one PTY apiece — so ⌘D/⌘⇧D carve the focused shell's space in two and
// the new half gets its own shell. A lone-leaf tab is exactly the old single
// terminal. Shells are named by a `termId` the backend keys its session map
// on, and each shell's bytes arrive on its own event (`pty://output/<id>`),
// so a background shell's output can never land in the visible xterm.
//
// Budget: tabs and splits draw on one pool of MAX_SHELLS shells, so the cap
// stays meaningful however the shells are arranged; the + button and the
// split affordances dim together at it.
//
// Lifetime: tabs belong to a workspace, and a workspace switch PARKS them
// rather than killing them — the outgoing anchor's whole tab set (split trees,
// xterms and their live shells) is hidden and retained, keyed by anchor, so
// returning restores the same tabs with scrollback and running jobs intact. A
// small LRU (settings.termRetainAnchors, beyond the active anchor) bounds how
// many parked workspaces stay alive; evicting one hangs its shells up exactly
// like the old kill-on-switch did (pty_kill → HangupControl, SIGHUP the pgid —
// no orphans). The LRU rules live in anchorRetain.js where they're unit-tested.
// A workspace with nothing parked rebuilds from its persisted split geometry
// (structure + ratios only) with fresh shells in its cwd.
//
// WebGL: xterm's WebGL renderer is fast but every instance holds a live GL
// context, and browsers cap those (~16) — exceeding it silently kills the
// oldest. Only the focused split of the active tab gets the addon; a tab
// switch or a split-focus change moves it. Everything else — parked
// workspaces included — keeps rendering into the DOM renderer, which is what
// a hidden xterm would use anyway.
//
// Images: every pane carries @xterm/addon-image (sixel and iTerm2's OSC 1337)
// unless Settings ▸ Terminal ▸ Inline images is off, with the memory caps in
// termImages.js. It draws on its own canvas over whichever renderer is in,
// so the WebGL hand-off above moves under it without losing a picture.
const { Terminal } = window;
const { FitAddon } = window.FitAddon;
const { WebglAddon } = window.WebglAddon;
const { WebLinksAddon } = window.WebLinksAddon;
const { SearchAddon } = window.SearchAddon;
const { ImageAddon } = window.ImageAddon;
import { invoke, listen, bootId } from "./tauri.js";
import { parseWindows } from "./shellReconcile.js";
import { createOutputCursor } from "./replayCursor.js";
import { createSpawnGate } from "./spawnGate.js";
import { createCmdSpans } from "./cmdSpans.js";
import { fmtDur, agentMessage, createDoneQueue, AGENT_LINES, AGENT_CHARS } from "./blocks.js";
import { createBlockView } from "./blockView.js";
import { logicalLines, textLines } from "./blockFilter.js";
import { openBlockFilter } from "./blockFilterUi.js";
import { outputName } from "./cmdHistory.js";
import { noteOutput, noteEnter, forgetShell, openTermLink } from "./portsUi.js";
import { attachPathLinks } from "./termLinks.js";
import { xtversionReply } from "./xtversion.js";
import { imageAddonOptions, ptyPixels } from "./termImages.js";
import { setLigatures } from "./termLigatures.js";
import { createSecureInput } from "./secureInput.js";
import { BLOCK_LINES, BLOCK_CHARS, tailLines } from "./termAsk.js";
import { cleanTitle } from "./termTitle.js";
import { makeLabel, labelledTitle, editValue, packLabels, unpackLabel } from "./tabLabel.js";
import { makeResizeGate } from "./ptyResize.js";
import {
  createTmuxStream, createTmuxSync, splitTitle, exactOutput, resizeLikeTmux, repaintedAway, REFRESH_KEY, CLAIM_KEY,
  COPY_MODE_KEY, DROP_OSC,
  DROPPED_NOTE, HISTORY_LIMIT as TMUX_HISTORY_LIMIT,
} from "./tmuxStream.js";
import { createLinkWatch, linkCopy } from "./linkWatch.js";
import { connLabel } from "./hostPaths.js";
import { connKey } from "./anchors.js";
import { el, mkBtn } from "./dom.js";
import { toast } from "./toast.js";
import { TabStrip } from "./tabstrip.js";
import { ownerStrip, panelsEnabled, relayoutPanels } from "./panels.js";
import { showMenu } from "./menu.js";
import { settings, termFontPx, monoStack, onSettingsChange } from "./settings.js";
import { planSwitch, planCapChange, planRemove } from "./anchorRetain.js";
import { terminalTheme } from "./theme.js";
import { tmuxStyle } from "./tmuxStyle.js";
import { needsConfirm } from "./pasteGate.js";
import { confirmPaste } from "./pasteConfirm.js";
import {
  isAgentPane, startCast, toggleTarget, syncPanes, excludeAgent, fanTargets, touch,
  idleLeft, castLabel,
} from "./broadcast.js";
import { canReadClipboard, copyOutsideGesture, copyText, readClipboard } from "./clipboard.js";
import { copySummary, parseOsc52 } from "./copyText.js";
import { getUiState, saveUiState } from "./uistate.js";
import {
  leaf, splitLeaf, removeLeaf, leafIds, count, setRatio, layout, navigate,
  serialize, deserialize,
} from "./splitTree.js";
import { mintPaneKey, sessionName } from "./shellKeys.js";
import { isMobile, isPhone, hasDesktopChrome } from "./platform.js";
import { buildPreamble } from "./shellRestore.js";
import { crumb } from "./hangWatch.js";
import { buildLineLink, lineAt, resolveLine, trimTracker, lineHash, linkHostOf, findLinkedLine } from "./lineLinks.js";
import { agentOf } from "./agentIcons.js";
import {
  parseProgress, tabProgress, parseOsc9Message, parseOsc777, kittyAssembler, messageText,
  markAttention, clearAttention, tabNote,
} from "./oscSignals.js";
import {
  initShellPersistence, shellsReady, hostReady, sessionFor, projectFor, wasLiveAtBoot,
  loadSnapshot, saveSnapshot, dropShell, resetSession, myInstallId,
  holdersOn, inLegacyTmux, forgetLegacyTmux, noteWindows,
} from "./shellPersist.js";
import { paneBackend, viaTmux } from "./paneRoute.js";

const MAX_SHELLS = 12; // a soft ceiling on shells (tabs + splits together)
const GAP = 6; // px between splits — the visual gap doubles as the drag target
const MIN_PANE = 80; // px — a divider drag can't shrink a split below this
// What we answer XTVERSION with. The emulator is the honest answer (it's what
// a TUI adapts its rendering to), and the version has to be tracked by hand —
// xterm.js exposes no version constant on the UMD build. Bump alongside
// ui/vendor/xterm/README.md when the bundle is re-vendored.
const XTVERSION_NAME = "xterm.js(6.0.0)";

// tabs: [{ tid, n, host, tree, panes: Map<termId, pane>, focus, divs, cast }]
// pane: { id, n, tab, term, fit, search, webgl, host, gate, cursor, title, unlisten }
// `cast` is the tab's broadcast (broadcast.js), null while it is off.
let tabs = []; // the ACTIVE workspace's tabs
let strip = null;
let active = null; // the active tab object, or null before the first anchor
let seq = 0; // termId counter — ids are never reused within a run
let tabSeq = 0; // tab counter, for strip ids and "Shell n" placeholders
let anchor = null; // the workspace tabs currently belong to
let anchorKey; // undefined until the first setAnchor
// Bumped by every workspace switch. Tab construction awaits (listen, spawn)
// straddle switches, and a stale build must not spawn shells into a tab the
// newer switch already tore down.
let anchorEpoch = 0;
let searchResultsCb = null; // find.js's counter, fed only by the focused shell

// Parked workspaces: anchorKey -> { tabs, activeTid }. Their xterms stay in the
// (hidden) DOM and their shells stay alive; retainOrder is the LRU bookkeeping
// (least-recent first) that decides which parked workspace to hang up when the
// cap is exceeded — the decision rules are pure (anchorRetain.js).
const retained = new Map();
let retainOrder = [];

const retainCap = () => Math.max(0, settings().termRetainAnchors | 0);

/// Every live tab, parked workspaces included — for preference sweeps that
/// must reach terminals the user will come back to.
function* allTabs() {
  yield* tabs;
  for (const e of retained.values()) yield* e.tabs;
}

const stackEl = () => document.getElementById("terminal-stack");
const paneHeader = () => document.querySelector("#terminal-pane .pane-header");

const focusedPaneOf = (tab) => tab?.panes.get(tab.focus) ?? null;
const totalShells = () => tabs.reduce((s, t) => s + t.panes.size, 0);

/// The xterm of the active tab's focused split. Null before the first anchor
/// emit. find.js and ide.js read the terminal through this, so they follow tab
/// switches and split-focus moves for free.
export const activeTerm = () => focusedPaneOf(active)?.term ?? null;
export const activeSearch = () => focusedPaneOf(active)?.search ?? null;
/// The xterm whose host holds `el` — the shell under a finger or the pointer,
/// which with two panels need not be the focused one (termScroll.js).
export function termAt(el) {
  if (!el) return null;
  for (const tab of tabs) {
    for (const pane of tab.panes.values()) if (pane.term && pane.host?.contains(el)) return pane.term;
  }
  return null;
}
/// The focused shell's backend session key — what session_info is asked about.
export const activeTermId = () => focusedPaneOf(active)?.id ?? null;

/// Where the focused shell stands, for the phone's key row and compose line
/// (mobileUi.js): at a prompt it announced (OSC 133), running something, in
/// a full-screen program, and whether arrows should be application keys.
/// Null with no shell.
export function promptState() {
  const pane = focusedPaneOf(active);
  if (!pane) return null;
  return {
    termId: pane.id,
    integrated: !!pane.integrated,
    running: !!pane.spans?.running(),
    fullScreen: pane.term.buffer.active.type === "alternate",
    appCursor: !!pane.term.modes?.applicationCursorKeysMode,
  };
}

/// What each of this workspace's tabs is up to, for the dot on the phone's
/// tab strip (mobileTabs.js tabDot): tab id → { title, running, agent }.
/// `title` is the focused shell's raw title, animation frame and all — the
/// frame is how an agent says it is working (◐) or waiting on you (✳).
export function tabStates() {
  const out = new Map();
  for (const t of tabs) {
    const p = focusedPaneOf(t);
    out.set(t.tid, { title: p?.rawTitle ?? "", running: !!p?.spans?.running(), agent: p?.agent ?? null });
  }
  return out;
}

export function focusTerminal() {
  scheduleFit();
  focusedPaneOf(active)?.term.focus();
}

export function clearActiveTerm() {
  focusedPaneOf(active)?.term.clear();
}

// How far the pointer must travel for a click to count as an attempted
// selection drag, so a slightly-shaky click never trips the hint.
const SELECT_DRAG_PX = 8;
// The hint is once per run: a user who has read it is now dragging with the
// modifier held, and repeating it on every stray drag would be the nag the
// paste dialog just stopped being.
let mouseSelectionHinted = false;
function hintMouseSelection() {
  if (mouseSelectionHinted) return;
  mouseSelectionHinted = true;
  const key = navigator.platform?.startsWith("Mac") ? "⌥" : "Shift";
  toast(`This program is reading the mouse — hold ${key} to select text`, "info");
}

// --- Copy / paste ---
// Every paste path — right-click menu, ⌘V via keys.js, the native Edit-menu /
// browser paste event — funnels through pasteToPane, so the safety gate
// (pasteGate.js) can't be sidestepped by picking a different door.

/// Paste `text` into `pane`'s shell, stopping for the preview dialog when the
/// gate flags it. term.paste() applies bracketed-paste wrapping (or the \n→\r
/// fallback for programs that never opted in) before the bytes reach onData →
/// pty_write, so the confirmation wraps *before* the write.
///
/// `fan` is set by the user's own paste gestures (⌘V, the context menu): with
/// the tab broadcasting, the text goes to every target too. Each target gets
/// its own term.paste(), so each is wrapped for *its* program's bracketed
/// mode — forwarding the source's wrapped bytes would hand \e[200~ to a
/// receiver that never asked for it. The dialog runs once for the group: if
/// any receiver's gate would stop, the whole paste stops, and says how many
/// shells it is for. (Each paste's own onData is the app writing, not the
/// user typing, so it is never fanned out a second time — see ownWrite.)
///
/// Without `fan` — the palette's history re-run, ⌘I's Insert — only `pane`
/// gets the text, broadcast or not.
async function pasteToPane(pane, text, { fan = false } = {}) {
  if (!text) return;
  const receivers = () => [pane, ...(fan ? castOthers(pane) : [])];
  // The receiver's own bracketed-paste mode is the gate's main input: when it
  // is on, term.paste() wraps the text in \e[200~ … \e[201~ and the program
  // inserts it instead of running it, so there is nothing to warn about.
  const asked = receivers();
  const gates = asked.map((p) => needsConfirm(text, {
    sessionOverride: p.pasteUnguarded,
    bracketed: !!p.term.modes?.bracketedPasteMode,
  }));
  if (gates.some((g) => g.confirm)) {
    const { ok, dontAsk } = await confirmPaste(text, gates[0].lineCount, { targets: gates.length });
    if (!ok) return;
    if (dontAsk) for (const p of asked) p.pasteUnguarded = true;
  }
  // Asked again after the dialog: a pane may have closed, or the broadcast
  // stopped, while it was up — and one that joined meanwhile wasn't asked for.
  const now = receivers();
  const all = asked.filter((p) => now.includes(p));
  if (all.length > 1) pane.tab.cast = touch(pane.tab.cast, Date.now());
  for (const p of all) ownWrite(() => p.term.paste(text));
}

/// The focused shell for hint mode (⌘⇧J, termHintsUi.js): its xterm, its
/// session key and host (to resolve a path, to open a localhost link through
/// its forward), and a paste that goes through the gate like any other —
/// unfanned, it's the app inserting a target, not the user typing. Null with
/// no shell.
export function hintPane() {
  const pane = focusedPaneOf(active);
  if (!pane) return null;
  return { term: pane.term, termId: pane.id, conn: pane.conn, paste: (text) => pasteToPane(pane, text) };
}

/// Whether ⌘C has something to copy — keys.js's guard, so a selection-less ⌘C
/// falls through untouched and behaves exactly as before.
export function hasTerminalSelection() {
  return !!focusedPaneOf(active)?.term.hasSelection();
}

/// ⌘C with a selection: copy it. xterm draws its selection itself (no DOM
/// selection), so the native Edit-menu Copy can't see it — this can.
export function copyTerminalSelection() {
  const sel = focusedPaneOf(active)?.term.getSelection();
  if (sel) copyShown(sel);
}

/// Copy text the user picked out of a terminal, and say what went: the line
/// count plus how it starts and ends. A selection is easy to get one row or
/// a few columns off, and without this the first sign is a bad paste.
async function copyShown(text) {
  if (await copyText(text)) toast(copySummary(text), "ok", 2200);
}

/// A program's OSC 52 copy (vim "+y, a tmux copy-mode yank, Claude Code). It
/// lands outside any gesture, so it goes the native way; a browser that
/// refuses gets a toast to click, which is a gesture.
async function copyFromProgram(text) {
  if (await copyOutsideGesture(text)) {
    toast(copySummary(text, { from: "The program" }), "ok", 2200);
    return;
  }
  toast(`${copySummary(text, { from: "The program" })} — click to put it on the clipboard`, "info", 15000,
    () => copyShown(text));
}

/// Apply an xterm option to every shell (a preference changed). Font and size
/// changes re-measure the cell grid, so the caller refits after.
export function applyTermOptions(patch) {
  for (const tab of allTabs())
    for (const p of tab.panes.values()) Object.assign(p.term.options, patch);
}

/// find.js registers here rather than on one addon: the count it shows has to
/// follow whichever shell is in front.
export function onTerminalSearchResults(cb) {
  searchResultsCb = cb;
}

// --- Fitting ---
// Refitting re-measures every split's rect and cell grid and resizes its PTY,
// and callers fire in bursts (layout.js runs applyLayout on every pointermove
// of a gutter drag, and a divider drag does the same in here). One fit per
// frame is all a drag can show. Only the active tab is fittable — a hidden
// host measures zero.

let fitPending = false;

export function scheduleFit() {
  if (fitPending) return;
  fitPending = true;
  requestAnimationFrame(() => {
    fitPending = false;
    fitNow();
  });
}

/// Fit immediately. Used where the next step reads term.cols/rows (spawning a
/// shell), which a deferred fit would size from the old geometry.
export function fitNow() {
  if (!isVisible()) return;
  for (const tab of fittable()) {
    applySplits(tab);
    for (const p of tab.panes.values()) {
      p.fit.fit();
      pushPixels(p);
    }
  }
}

/// The tabs on screen. One — the active tab — in the old two-pane layout;
/// in the panels, every tab a panel is showing (panels.js marks them).
function fittable() {
  if (!panelsEnabled()) return active ? [active] : [];
  return tabs.filter((t) => t.host.classList.contains("shown") && t.host.clientHeight > 0);
}

// A panel's host changes size on its own — a gutter drag, a panel opening
// beside it — without the stack (the whole pane area) changing at all.
let hostResize = null;

/// A new font size (or face) can land on the same cols x rows with a
/// different cell, and then term.onResize never fires — the PTY would keep
/// the old ws_xpixel/ws_ypixel, and tmux would scale sixels for the old
/// cell. So every fit also compares the pixel size with what the PTY was
/// last told (pane.ptyPx) and, when only that moved, sends the same grid
/// through the resize gate. Nothing before the spawn (pty_spawn carries it),
/// nothing while a send is already owed (that one reads the pixels fresh).
function pushPixels(pane) {
  if (!pane.ptyPx || !pane.resizeGate || pane.resizeGate.pending) return;
  const { cols, rows } = pane.term;
  const px = ptyPixels(cols, rows, cellPx(pane.term));
  if (px.pxWidth === pane.ptyPx.pxWidth && px.pxHeight === pane.ptyPx.pxHeight) return;
  pane.resizeGate.push(cols, rows);
}

const isVisible = () =>
  document.body.dataset.terminal === "on" && stackEl().clientHeight > 0;

// --- Whose size a tmux window takes ---
// The desktop and the phone attach the same project's windows. tmux sizes a
// window to the client used last (window-size latest), and a phone beside a
// desktop attaches ignore-size so merely connecting reflows nothing. Using
// one is what claims it: CLAIM_KEY (user-keys[92]) makes this client the
// latest and lifts its ignore-size, so a TUI in the pane (Claude Code)
// redraws at this screen's width — the phone's while you hold the phone,
// the desktop's again once its window has the focus.
const CLAIM_GAP_MS = 1000;
function claim(pane) {
  if (!viaTmux(pane) || !pane.tmuxUp) return;
  const now = Date.now();
  if (now - (pane.claimedAt ?? 0) < CLAIM_GAP_MS) return;
  pane.claimedAt = now;
  invoke("pty_write", { termId: pane.id, data: CLAIM_KEY }).catch(() => {});
}

/// Claim the windows of the tab in front (see claim). The desktop calls it
/// on a window focus or a tab switch; the phone also when its terminal view
/// comes up or is touched.
export function claimSize() {
  if (!active || document.hidden || !isVisible()) return;
  for (const p of active.panes.values()) claim(p);
}

// --- Secure keyboard entry (secureInput.js) ---
// On while the shell with the keyboard sits at a password prompt — or, from
// the menu, until switched off — in the native app on a Mac. A browser's keys
// never pass through this machine's event system, so there it's never asked.
const secureAvailable = () => !!window.__TAURI__ && /Mac/.test(navigator.platform);

const secure = createSecureInput({
  setSecure: (on) => (secureAvailable() ? invoke("secure_input", { on }) : null),
  promptText: (pane) => {
    const buf = pane.term?.buffer.active;
    if (!buf || buf.type === "alternate") return null;
    const row = buf.getLine(buf.baseY + buf.cursorY);
    return row ? row.translateToString(true, 0, buf.cursorX) : null;
  },
  // The pane whose xterm has the caret: a prompt in a terminal you aren't
  // typing into needs nothing.
  focused: () => {
    const pane = active && isVisible() ? focusedPaneOf(active) : null;
    return pane && pane.host.contains(document.activeElement) ? pane : null;
  },
  windowFocused: () => secureAvailable() && document.hasFocus(),
  paint: paintSecure,
});

/// The lock over a secured pane: an outline and a badge in its corner.
function paintSecure(pane, on) {
  pane.host.classList.toggle("secure", on);
  if (on && !pane.secureBadge) {
    pane.secureBadge = el("div", "secure-badge", "Secure input");
    pane.secureBadge.title = "Secure keyboard entry: other apps can't read what you type here";
    pane.host.appendChild(pane.secureBadge);
  }
  if (pane.secureBadge) pane.secureBadge.hidden = !on;
}

/// The menu's "Secure keyboard entry": on for whichever shell has the
/// keyboard, until switched off. Returns the new state.
export function toggleSecureInput() {
  const on = secure.toggleManual();
  toast(on ? "Secure keyboard entry is on — other apps can't read what you type in the terminal"
    : "Secure keyboard entry is off", "info");
  return on;
}
export const secureInputAvailable = secureAvailable;

// --- Split geometry ---
// Split hosts are absolutely positioned children of the tab's host, placed in
// pixels from the tree's layout() — structure changes never reparent an xterm.

function applySplits(tab) {
  tab.host.dataset.splits = tab.panes.size > 1 ? "on" : "off";
  const w = tab.host.clientWidth;
  const h = tab.host.clientHeight;
  if (!w || !h) return; // hidden or not laid out yet — nothing to measure
  const { panes, dividers } = layout(tab.tree, { x: 0, y: 0, w, h }, GAP);
  for (const r of panes) {
    const pane = tab.panes.get(r.id);
    if (!pane) continue;
    pane.host.style.left = r.x + "px";
    pane.host.style.top = r.y + "px";
    pane.host.style.width = r.w + "px";
    pane.host.style.height = r.h + "px";
  }
  // A fixed pool of divider elements per tab, reconfigured in place — the one
  // being dragged must survive the re-layout its own drag triggers, or it
  // would lose its pointer capture mid-drag.
  while (tab.divs.length < dividers.length) tab.divs.push(makeDivider(tab));
  tab.divs.forEach((d, i) => {
    const s = dividers[i];
    if (!s) {
      d.style.display = "none";
      d.path = null;
      return;
    }
    d.style.display = "block";
    d.style.left = s.x + "px";
    d.style.top = s.y + "px";
    d.style.width = s.w + "px";
    d.style.height = s.h + "px";
    d.dataset.dir = s.dir;
    d.path = s.path;
    d.region = s.region;
  });
}

function makeDivider(tab) {
  const d = el("div", "split-divider");
  d.title = "Drag to resize · double-click to reset";
  d.addEventListener("pointerdown", (e) => startDividerDrag(e, tab, d));
  d.addEventListener("dblclick", () => {
    if (d.path == null) return;
    tab.tree = setRatio(tab.tree, d.path, 0.5);
    fitNow();
    saveTrees();
  });
  tab.host.appendChild(d);
  return d;
}

/// Drag a divider: the pointer position inside the split's region *is* the
/// ratio, clamped so neither side drops below MIN_PANE. (The clamp guards the
/// split's two direct children; layout.js's gutters make the same trade.)
function startDividerDrag(e, tab, d) {
  if (e.button !== 0 || d.path == null) return;
  e.preventDefault();
  const path = d.path;
  const region = d.region; // frozen at pointerdown; ancestors don't move mid-drag
  const horizontal = d.dataset.dir === "row";
  const size = (horizontal ? region.w : region.h) - GAP;
  if (size < 2 * MIN_PANE) return; // too cramped to resize meaningfully
  const origin = tab.host.getBoundingClientRect();
  const lo = MIN_PANE / size;

  d.setPointerCapture(e.pointerId);
  d.classList.add("dragging");
  document.body.classList.add(horizontal ? "pane-resize-x" : "pane-resize-y");

  const onMove = (ev) => {
    const pos = horizontal
      ? ev.clientX - origin.left - region.x
      : ev.clientY - origin.top - region.y;
    const ratio = Math.min(1 - lo, Math.max(lo, (pos - GAP / 2) / size));
    tab.tree = setRatio(tab.tree, path, ratio);
    applySplits(tab);
    scheduleFit(); // one PTY resize per frame, not per pointermove
  };
  const onUp = (ev) => {
    d.classList.remove("dragging");
    document.body.classList.remove("pane-resize-x", "pane-resize-y");
    d.removeEventListener("pointermove", onMove);
    d.removeEventListener("pointerup", onUp);
    d.releasePointerCapture(ev.pointerId);
    fitNow();
    saveTrees();
  };
  d.addEventListener("pointermove", onMove);
  d.addEventListener("pointerup", onUp);
}

// --- Persistence (uistate "termSplits" key) ---
// Structure + ratios per workspace, keyed like main.js's panelsByRoot. Shell
// state is deliberately not persisted — a PTY has nothing to restore into —
// so a restored tree is fresh shells in the remembered geometry.

const treeKey = () => anchor?.path ?? "";

function saveTrees() {
  if (anchorKey === undefined) return;
  const all = { ...(getUiState().termSplits || {}) };
  // A watched shell (another device's) is never ours to restore or sweep.
  const own = tabs.filter((t) => !t.watch);
  all[treeKey()] = own.map((t) => serialize(t.tree));
  // Renames (tabLabel.js) ride beside the trees, index for index — in their
  // own key, so the trees' format (which the orphan sweep reads) is unchanged.
  const names = { ...(getUiState().termTabLabels || {}) };
  const packed = packLabels(own.map((t) => t.label));
  if (packed) names[treeKey()] = packed;
  else delete names[treeKey()];
  saveUiState({ termSplits: all, termTabLabels: names });
}

// --- Tab strip ---

function renderStrip() {
  const full = totalShells() >= MAX_SHELLS;
  document.getElementById("term-new").disabled = full;
  // Two tabs or more and the tabs say what the header's title was saying; the
  // panel icon carries the name from there (index.html keys off this).
  paneHeader().dataset.tabs = tabs.length > 1 ? "many" : "one";
  strip.render(
    // The lone tab is unclosable — the pane would have nothing to show. In
    // the panels (panels.js) it closes like any other: closing the last
    // shell hides the terminal, the way the pane's own × did.
    tabs.map((t) => ({
      id: t.tid,
      title: t.watch ? `${watchWord(t.watch)} · ${tabTitle(t)}` : tabTitle(t),
      watch: t.watch?.mode ?? null,
      // The panels dress the auto title themselves (an agent's name first).
      auto: autoTitle(t),
      label: t.label,
      subtitle: t.panes.size > 1 ? `${t.panes.size} splits` : undefined,
      closable: tabs.length > 1 || panelsEnabled(),
      // Stable across restarts — the tab's first shell key — so the panels
      // can put it back where it was.
      key: t.tree ? leafIds(t.tree)[0] : undefined,
      agent: focusedPaneOf(t)?.agent ?? null,
      rang: [...t.panes.values()].some((p) => p.rang),
      progress: tabProgress([...t.panes.values()].map((p) => p.progress)),
      note: tabNote(t.panes.values()),
    })),
    active?.tid,
  );
}

function setTitle(pane, tab, title) {
  // An agent running in this pane re-sets the title on a timer (see
  // termTitle.js). Once the animated frame is stripped those arrivals are all
  // the same string, so bail before touching the strip — otherwise the tab
  // still re-renders twice a second for a label that never changed.
  if (pane.title === title) return;
  pane.title = title;
  if (tab.focus === pane.id) renderStrip();
}

/// A shell's OSC 9;4 progress (null for none), repainting the strip only on a
/// change — curl reports on every chunk, mostly the same percent.
function setProgress(pane, progress) {
  const was = pane.progress ?? null;
  if (was === progress || (was && progress && was.state === progress.state && was.pct === progress.pct)) return;
  pane.progress = progress;
  renderStrip();
}

// --- Tab rename (#23, tabLabel.js) ---
// Per tab: a pinned name the shell's OSC titles can't move, or a prefix ahead
// of them. The panes keep their own titles either way; only the tab's label
// is dressed.

const autoTitle = (t) => focusedPaneOf(t)?.title ?? `Shell ${t.n}`;
const tabTitle = (t) => labelledTitle(autoTitle(t), t.label);

function setTabLabel(tab, label) {
  tab.label = label;
  renderStrip();
  saveTrees();
}

/// Edit `tid`'s name ("name") or prefix ("prefix") in place on its tab, or
/// drop the rename ("reset"). An emptied field is a reset too.
function renameTab(tid, mode) {
  const tab = tabs.find((t) => t.tid === tid) ?? active;
  if (!tab) return;
  if (mode === "reset") return setTabLabel(tab, null);
  const value = editValue(mode, tab.label, tabTitle(tab));
  const commit = (text) => {
    setTabLabel(tab, makeLabel(mode, text));
    if (tab === active) focusedPaneOf(tab)?.term.focus();
  };
  // A first name starts from the label as the strip shows it (the panels may
  // show an agent's name there), so leave `value` to the strip.
  const fresh = mode === "name" && tab.label?.mode !== "name";
  if (strip.beginRename(tab.tid, commit, { value: fresh ? undefined : value, empty: true })) return;
  // A lone tab's strip isn't on screen to edit in: ask instead.
  const text = window.prompt(mode === "name" ? "Tab name (empty: automatic)" : "Tab prefix (empty: none)", value);
  if (text != null && text.trim() !== value) commit(text);
}

/// The tab's right-click rows (the panels put theirs below).
const tabMenu = (tid) => [
  // A shell another device runs, watched (followLinkedShell): read-only until asked.
  ...(tabs.find((t) => t.tid === tid)?.watch?.mode === "ro"
    ? [{ label: "Allow typing in this shell", run: () => allowTyping(tid) }, "-"]
    : []),
  { label: "Rename the tab…", run: () => renameTab(tid, "name") },
  { label: "Set a prefix on the tab…", run: () => renameTab(tid, "prefix") },
  { label: "Use the automatic title", disabled: !tabs.find((t) => t.tid === tid)?.label,
    run: () => renameTab(tid, "reset") },
];

// --- WebGL hand-off ---

function dropWebgl(pane) {
  pane?.webgl?.dispose();
  if (pane) pane.webgl = null;
}

function giveWebgl(pane) {
  if (!pane || pane.webgl) return;
  try {
    pane.webgl = new WebglAddon();
    pane.term.loadAddon(pane.webgl);
  } catch {
    pane.webgl = null; // WebGL unavailable; xterm falls back to the DOM renderer.
  }
}

// --- Inline images ---
// Per pane, not per focus like WebGL: an image arriving in a background split
// has to be decoded when it arrives, or it is lost. The caps in termImages.js
// bound what each one can hold. Switching the setting off disposes the addon,
// which takes the images it holds and its sequence handlers with it — the
// next sixel or OSC 1337 is swallowed by xterm the way it always was.

function giveImages(pane) {
  if (!pane || pane.images) return;
  try {
    pane.images = new ImageAddon(imageAddonOptions());
    pane.term.loadAddon(pane.images);
  } catch {
    pane.images = null; // a terminal without pictures is still a terminal
  }
}

function dropImages(pane) {
  pane?.images?.dispose();
  if (pane) pane.images = null;
}

/// The renderer's cell size in CSS px. xterm keeps it private
/// (_renderService.dimensions — the same field addon-image reads), so a
/// missing one is "unknown" and ptyPixels reports 0 x 0, never a guess.
function cellPx(term) {
  try {
    return term._core?._renderService?.dimensions?.css?.cell ?? null;
  } catch {
    return null;
  }
}

// --- Shells (split panes) ---

/// A new pane's identity. `n` is only the "Shell n" placeholder title, so it
/// stays a per-run counter; `id` is the durable pane key.
///
/// The id used to be that same counter (`t1`, `t2`, …), carrying a per-page
/// boot id so several browser clients sharing one backend session map could
/// not collide. It is now a minted key (shellKeys.js), which buys the
/// collision-freedom the boot id was there for — two clients can't mint the
/// same key — and adds the property the counter could never have: it still
/// names this pane's shell on the next launch.
function allocId() {
  return { n: ++seq, id: mintPaneKey() };
}

/// Build one shell (xterm + addons + listeners) into `tab` for the tree leaf
/// `id`. The leaf must already be in tab.tree: the host is positioned off the
/// tree *before* term.open, so xterm measures its real box, never a zero one.
function makePane(tab, { id, n }) {
  const host = el("div", "term-split");
  tab.host.appendChild(host);
  // `conn` is the host the shell is on (tabs belong to the anchor they were
  // made for, parked or not): what the Ports watch reads and forwards for.
  const pane = { id, n, tab, term: null, fit: null, search: null, webgl: null, images: null, host,
    gate: createSpawnGate(), title: `Shell ${n}`, conn: anchor?.connection ?? null, watch: tab.watch ?? null };
  tab.panes.set(id, pane);
  applySplits(tab); // position the host before xterm measures it

  const term = new Terminal({
    fontFamily: monoStack(),
    fontSize: termFontPx(),
    cursorStyle: settings().termCursorStyle,
    cursorBlink: settings().termCursorBlink,
    macOptionIsMeta: true,
    // Full-screen TUIs (Claude's included) turn mouse reporting on, which hands
    // every drag to the program and leaves no way to highlight text. xterm's
    // escape hatch on macOS is Option+drag, and *only* when this is set — its
    // shouldForceSelection ignores Shift on a Mac — so without it a Mac user
    // under a mouse-tracking TUI cannot select at all. iTerm2 spells the same
    // gesture the same way.
    macOptionClickForcesSelection: true,
    scrollback: settings().termScrollback,
    theme: terminalTheme(),
    allowTransparency: true, // the panel behind is the background (theme.js)
    // OSC 8 hyperlinks. xterm's default handler confirm()s and window.open()s,
    // both no-ops in the webview; this one goes where a WebLinksAddon click
    // goes (a remote localhost link to its forward — portsUi.js).
    linkHandler: { activate: (_e, uri) => openTermLink(uri, pane.conn) },
    // registerDecoration is still "proposed" API in xterm 6, and throws
    // without this — which the exit dot's try/catch swallowed, so it never
    // drew. The command-block chips (blockView.js) are decorations too.
    allowProposedApi: true,
  });
  // A tmux client's screen is resized the way tmux resizes the pane behind
  // it (tmuxStream.js resizeLikeTmux), so its repaint lands on its markers.
  const plainResize = term.resize.bind(term);
  term.resize = (cols, rows) =>
    viaTmux(pane)
      ? resizeLikeTmux(term, plainResize, cols, rows, {
        statusRows: tmuxStatusRows(), known: pane.tmuxSync.known, more: pane.tmuxSync.more,
        onOverwrite: (from, to) => tmuxOverwritten(pane, from, to),
      })
      : plainResize(cols, rows);
  const fit = new FitAddon();
  const search = new SearchAddon(); // ⌘F, driven by find.js
  term.loadAddon(fit);
  term.loadAddon(search);
  // The addon's default handler is window.open(), a silent no-op in the
  // webview — route clicks through the opener plugin instead (by way of the
  // Ports watch, which sends a remote shell's localhost link to its forward).
  term.loadAddon(new WebLinksAddon((_e, uri) => openTermLink(uri, pane.conn)));
  term.open(host);
  // File paths in output (compiler/test locations) become ⌘-clickable links
  // into the editor pane. Registered after open; term.dispose() tears it down.
  attachPathLinks(term, id);

  // pasteUnguarded is the paste dialog's per-shell "don't ask again"; spawn()
  // clears it, so a restarted shell asks afresh.
  Object.assign(pane, {
    term, fit, search,
    pasteUnguarded: false,
    // OSC 133 command spans (cmdSpans.js). readCommand is called at C, while
    // the typed line is still on screen — see readCommandText.
    // isBlank: a new prompt drops older spans only over rows wiped blank.
    spans: createCmdSpans({ readCommand: (span) => readCommandText(pane, span), isBlank: (l) => rowBlank(pane, l) }),
    cmdCol: 0, // cursor column when B arrived: where the prompt ends
    decos: [], // exit-badge decorations, dropped on respawn
    osc7: null, // { host, path } from the shell's last OSC 7 cwd report
    // Persistent shells: { session, conn, backend } while one is attached
    // (a tmux client or a shell holder, paneRoute.js), else null; only a
    // tmux client's (viaTmux) goes through tmuxStream.js. The client's byte
    // filter; rows where
    // tmux skipped lines on screen; blocks' exact output fetched from
    // tmux's history because of them (span id -> text, or null: unplaceable);
    // how much of xterm's scrollback is tmux's history line for line
    // (tmuxStream.js createTmuxSync); and finished blocks waiting their
    // turn to be announced (doneQueue, any pane).
    tmux: null,
    tstream: createTmuxStream({
      rows: () => term.rows,
      statusRows: tmuxStatusRows,
      onRefresh: () => {
        if (viaTmux(pane)) invoke("pty_write", { termId: id, data: REFRESH_KEY }).catch(() => {});
      },
    }),
    drops: [],
    exact: new Map(),
    tmuxSync: createTmuxSync(term),
    repaint: null, // rows a resize had tmux repaint, checked for blocks painted over (checkRepaint)
    doneQueue: createDoneQueue(),
  });
  if (settings().termImages) giveImages(pane);
  if (settings().termLigatures) setLigatures(term, pane, true);
  // A password prompt is output like any other: look once it has landed.
  term.onWriteParsed(() => secure.output(pane));
  // Line links (#25) count lines from the shell's first: keep up with what
  // scrollback trims off the top.
  pane.trim = trimTracker();
  pane.trimMark = null;
  term.onWriteParsed(() => observeTrim(pane));
  // Command blocks (blockView.js): the chips, the sticky header, selection
  // and folds over this pane's spans. The actions live below, by the spans.
  pane.blocks = createBlockView({
    term, spans: pane.spans,
    cellSize: () => cellPx(term),
    enabled: () => settings().termBlocks,
    onAction: (what, sid, ev) => onBlockClick(pane, what, sid, ev),
  });

  // A remote shell whose connection died: the automatic reconnects and the
  // card over the pane that reports them (linkWatch.js).
  pane.link = createLinkWatch({
    attempt: () => reattach(pane),
    onChange: (state) => paintLink(tab, pane, state),
  });

  // Serve-web output sequencing (dedup / gap replay / respawn epochs). The
  // webview transport sends unsequenced frames that pass straight through.
  pane.cursor = createOutputCursor({
    // A tmux client's bytes pass through tmuxStream.js on the way in: it
    // gives a full-screen program in the pane xterm's alternate screen and
    // marks where tmux skipped lines. Other shells' bytes — a shell
    // holder's included — go straight in, byte for byte.
    write: (b) => {
      if (!viaTmux(pane)) return pane.term.write(b);
      pane.term.write(pane.tstream.feed(b), () => {
        pane.tmuxSync.drawn();
        checkRepaint(pane);
        // The client is up. A phone attached beside a desktop starts
        // ignore-size; in front, it takes the window's size right away.
        if (!pane.tmuxUp) {
          pane.tmuxUp = true;
          if (isMobile && pane.tab === active && isVisible()) claim(pane);
        }
      });
    },
    reset: () => {
      pane.tstream.reset();
      pane.tmuxSync.reset();
      pane.term.reset();
    },
    fetchReplay: (fromSeq) => fetchReplay(pane, fromSeq),
  });

  // The shell's own OSC 0/2 title (zsh and friends set it per command) beats a
  // numbered placeholder.
  // The raw title is kept too: its animation frame is how broadcast.js tells
  // an agent TUI from a shell.
  term.onTitleChange((raw) => {
    // tmux flags a full-screen program in the pane on the title (see
    // tmuxStream.js); the flag is the stream filter's, not the tab's.
    const t = splitTitle(raw).title;
    pane.rawTitle = t;
    setTitle(pane, tab, cleanTitle(t) || `Shell ${n}`);
    castCheckAgent(tab, pane);
  });
  search.onDidChangeResults((r) => {
    if (tab === active && tab.focus === id) searchResultsCb?.(r);
  });

  // Copy-on-select (default off). The preference is read per event rather
  // than captured, so flipping it in settings applies live to every open tab.
  // A drag changes the selection on every cell it crosses; copying each one
  // churned the clipboard and toasted mid-drag, so a mouse selection is
  // copied once, on release, and only a keyboard one (select-all, a block
  // select) goes as it happens.
  let dragging = false;
  let dragChanged = false;
  host.addEventListener("mousedown", (ev) => {
    if (ev.button !== 0) return;
    dragging = true;
    dragChanged = false;
    window.addEventListener("mouseup", () => {
      dragging = false;
      if (!dragChanged || !settings().termCopyOnSelect) return;
      const sel = term.getSelection();
      if (sel) copyShown(sel);
    }, { once: true });
  }, true);
  term.onSelectionChange(() => {
    if (dragging) {
      dragChanged = true;
      return;
    }
    if (!settings().termCopyOnSelect) return;
    const sel = term.getSelection();
    if (sel) copyShown(sel);
  });

  // OSC 52 — a program setting the clipboard. tmux.conf has set-clipboard on,
  // so a copy inside tmux (copy mode, or an app it relays) arrives here too.
  // Writes only: a read request is refused in parseOsc52.
  term.parser.registerOscHandler(52, (data) => {
    const text = parseOsc52(data);
    if (text) copyFromProgram(text);
    return true;
  });

  // Native paste — ⌘V, ⌃V, the Edit menu, middle-click — lands as a `paste`
  // event on xterm's hidden textarea. This is the ONLY way a paste enters a
  // pane: keys.js deliberately leaves ⌘V alone in every context, because the
  // alternative (taking the key and calling readText()) makes the engine ask
  // for permission — a prompt in a served page, a floating one-item "Paste"
  // button in WKWebView — for something the user just asked for by pressing
  // ⌘V. Captured at the host, ahead of xterm's own handler, so it goes through
  // the same safety gate as the drop and context-menu paths.
  host.addEventListener(
    "paste",
    (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      pasteToPane(pane, ev.clipboardData?.getData("text/plain") ?? "", { fan: true });
    },
    true,
  );

  // Broadcast (⌘⇧I): ⌘-click puts a pane in or takes it out. Taken in the
  // capture phase at the host, all three events of the click, so xterm never
  // sees it — no focus move, no ⌘-click link opening under the pointer.
  // Outside a broadcast ⌘-click is xterm's and the links' as before.
  const castClick = (ev) => {
    if (!tab.cast || !ev.metaKey || ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.type === "mousedown") castToggle(tab, id);
  };
  for (const t of ["mousedown", "mouseup", "click"]) host.addEventListener(t, castClick, true);
  // IME text reaches onData from a timer after compositionend, outside the
  // event — castTyped accepts it by time instead.
  host.addEventListener("compositionend", () => { pane.composedAt = performance.now(); }, true);

  // --- OSC 133 shell-integration markers ---
  // A=prompt start, B=prompt end (input starts), C=command executed, D=done.
  // Fed into the tab's span tracker (prompt jump, exit badges, copy-last-
  // output) and re-broadcast as the agent-awareness hook.
  term.parser.registerOscHandler(133, (data) => {
    const [kind, ...rest] = data.split(";");
    pane.integrated = true; // the Ports watch trusts running() over the title now
    handleOsc133(pane, kind, rest);
    // C names the command the moment it starts: `claude⏎` broadcast into
    // every shell drops those panes out before their agent can be answered.
    if (kind === "C") castCheckAgent(tab, pane);
    window.dispatchEvent(
      new CustomEvent("shell-integration", { detail: { kind, rest, termId: id } }),
    );
    return true; // consume the sequence
  });
  // Where tmuxStream.js saw tmux skip lines: the first row after the hole,
  // which is the top of the screen the moment the capped scroll ends.
  term.parser.registerOscHandler(DROP_OSC, () => {
    if (viaTmux(pane)) noteDrop(pane);
    return true;
  });

  // OSC 7 — the shell reports its cwd as file://host/path on every prompt
  // (same snippet as the 133 marks). Unlike the lsof poll in session_info,
  // this works for remote shells too; titlebar.js prefers it when present.
  term.parser.registerOscHandler(7, (data) => {
    pane.osc7 = parseOsc7(data) ?? pane.osc7;
    return true;
  });

  // XTVERSION (CSI > Ps q) — "what terminal are you?". xterm.js answers OSC 11
  // and DECRQM but not this one, so without a handler we sit silent, and a TUI
  // that asks concludes we're an unknown terminal that also can't be probed
  // further (xtversion.js has the Claude Code 2.1.228 case). Unhandled Ps
  // values fall through to xterm's own parsing rather than getting a wrong
  // answer.
  term.parser.registerCsiHandler({ prefix: ">", final: "q" }, (params) => {
    const reply = xtversionReply(params, XTVERSION_NAME);
    if (reply == null) return false;
    invoke("pty_write", { termId: id, data: reply });
    return true;
  });

  // A drag that selected nothing under a mouse-reporting TUI looks like the
  // terminal is broken — the program ate the drag and xterm drew no highlight.
  // Say so once per run, naming the gesture that does work, rather than
  // letting the user conclude selection is impossible here (it was, before
  // macOptionClickForcesSelection above).
  host.addEventListener("mousedown", (ev) => {
    if (ev.button !== 0 || ev.altKey || ev.shiftKey) return;
    if (term.modes?.mouseTrackingMode === "none") return;
    const { clientX: x0, clientY: y0 } = ev;
    const onUp = (up) => {
      const moved = Math.hypot(up.clientX - x0, up.clientY - y0) > SELECT_DRAG_PX;
      if (moved && !term.hasSelection()) hintMouseSelection();
    };
    window.addEventListener("mouseup", onUp, { once: true });
  });

  // Clicking anywhere in a split makes it the focused one — the split ⌘F/⌘K/
  // restart and the context menu act on. focusin covers keyboard paths too
  // (xterm focuses its helper textarea on any interaction).
  host.addEventListener("focusin", () => {
    if (tab.focus !== id) setFocus(tab, pane);
    if (clearAttention(pane)) renderStrip();
  });

  // A BEL marks the tab until the pane is focused — Claude Code rings when it
  // finishes or wants input, and a shell waiting in a tab you aren't looking
  // at otherwise gives no sign. Under tmux only the ringing pane's own client
  // hears it (`bell-action current`, pty.rs render_conf). One rung while
  // you're typing in the pane needs no mark. OSC 9/777/99 messages (below)
  // mark it the same way and leave their text as the tab's tooltip; tmux
  // drops those, so under it they come from the pane's tap
  // (hut_core::osc_tap), which has tmux pass them on in this same stream.
  const typingHere = () => document.hasFocus() && host.contains(document.activeElement);
  const attend = (msg) => {
    if (markAttention(pane, { focused: typingHere(), note: msg ? messageText(msg) : null })) renderStrip();
  };
  term.onBell(() => attend(null));
  // OSC 9 — `9;4;…` is ConEmu's progress report: a spinner, a percent bar or
  // an error tint on the tab until the program clears it or the shell exits.
  // Any other text is iTerm2's message (oscSignals.js tells them apart).
  term.parser.registerOscHandler(9, (data) => {
    const progress = parseProgress(data);
    if (progress) {
      if (progress.state !== "invalid") setProgress(pane, progress.state === "clear" ? null : progress);
    } else {
      const msg = parseOsc9Message(data);
      if (msg) attend(msg);
    }
    return true;
  });
  term.parser.registerOscHandler(777, (data) => {
    const msg = parseOsc777(data);
    if (msg) attend(msg);
    return !!msg; // 777's other sub-commands aren't ours to swallow
  });
  const kitty = kittyAssembler();
  term.parser.registerOscHandler(99, (data) => {
    const msg = kitty.feed(data);
    if (msg) attend(msg);
    return true;
  });

  // Right-click menu. xterm draws its selection itself rather than as a DOM
  // selection, so the webview's native menu can't offer Copy here and shows
  // little but Reload — which is the one thing a wedged shell should never be
  // fixed with. This offers what a terminal right-click is actually for, plus
  // the restart that used to require reloading the whole app.
  host.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    if (tab.focus !== id) setFocus(tab, pane); // act on the split under the pointer
    const sel = term.getSelection();
    const full = totalShells() >= MAX_SHELLS;
    // The block under the pointer, when blocks are on: its actions lead.
    const under = settings().termBlocks ? pane.blocks.blockAtY(ev.clientY) : null;
    if (under != null) pane.blocks.select(under, { scroll: false });
    // The buffer row under the pointer, for "Copy link to line" (#25).
    const cell = cellPx(term);
    const screen = host.querySelector(".xterm-screen");
    const row = cell?.height && screen
      ? term.buffer.active.viewportY + Math.floor((ev.clientY - screen.getBoundingClientRect().top) / cell.height)
      : null;
    const rowLink = row != null && row >= 0 && row < term.buffer.active.length ? lineLinkOf(pane, row) : null;
    showMenu(ev.clientX, ev.clientY, [
      ...(sel ? [{ label: "Copy", run: () => copyShown(sel) }] : []),
      ...(rowLink ? [{ label: "Copy link to line", run: () => copyShown(rowLink) }] : []),
      ...(under != null ? [...blockMenu(pane, under), "-"] : []),
      // A menu click can't reach the clipboard over plain http — only the
      // browser's own paste can (clipboard.js) — so say that instead of
      // offering a row that would quietly do nothing.
      canReadClipboard()
        ? { label: "Paste", run: async () => pasteToPane(pane, await readClipboard(), { fan: true }) }
        : { label: "Paste — use ⌘V / ⌃V (needs https)", disabled: true, run: () => {} },
      // Only offered when OSC 133 has delimited a finished command whose
      // output rows are still in the buffer (cmdSpans.lastOutput) — and not
      // over a block, whose own rows above already say the same.
      ...(under == null && pane.spans.lastOutput()
        ? [{
            label: "Copy output of last command",
            run: () => {
              const text = lastOutputText(pane);
              if (text == null) return;
              copyShown(text);
            },
          }, {
            // #10 — the same rows, into an editor tab instead of the
            // clipboard, named and highlighted after the command that made
            // them. Dynamic import: editor.js imports this module.
            label: "Open output in the editor",
            run: async () => {
              const out = lastCommandOutput();
              if (!out || !out.text.trim()) return;
              const { title, ext } = outputName(out.command);
              const m = await import("./editor.js");
              await m.openTextInEditor(title, ext, out.text);
            },
          }]
        : []),
      "-",
      // No splits on a phone: one tmux window per tab (docs/mobile.md).
      ...(isPhone ? [] : [
        { label: "Split right (⌘D)", disabled: full, run: () => splitActive("row") },
        { label: "Split down (⌘⇧D)", disabled: full, run: () => splitActive("col") },
      ]),
      ...(tab.panes.size > 1
        ? [{ label: "Close split", run: () => closeSplit(tab, id) }]
        : []),
      "-",
      ...(tab.cast
        ? [{ label: tab.cast.targets.has(id) ? "Leave out of the broadcast (⌘-click)"
              : "Add to the broadcast (⌘-click)", run: () => castToggle(tab, id) },
           { label: "Stop broadcasting (⌘⇧I)", run: () => stopCast(tab) }]
        : tab.panes.size > 1
          ? [{ label: "Broadcast input to this tab (⌘⇧I)", run: () => toggleBroadcast() }]
          : []),
      ...(viaTmux(pane)
        ? [{ label: "tmux history (copy mode)", run: () => openTmuxHistory(pane) }]
        : []),
      { label: "Clear", run: () => term.clear() },
      ...(secureAvailable()
        ? [{ label: secure.manual ? "Secure keyboard entry ✓" : "Secure keyboard entry", run: () => toggleSecureInput() }]
        : []),
      { label: "Restart shell", run: () => restart(tab, pane) },
    ]);
  });

  term.onData((data) => {
    // While the link is down there is no shell to type into. Return is the
    // card's default button and Escape its cancel, so the keyboard never has
    // to leave the terminal to answer it.
    if (pane.link.active) {
      if (data === "\r") pane.link.retry();
      else if (data === "\x1b") pane.link.cancel();
      return;
    }
    secure.typed(pane, data); // ↩ answers a password prompt: secure input off before the next key
    invoke("pty_write", { termId: id, data });
    // Return in a remote shell may be a dev server starting: the Ports watch
    // reads the host's listeners for a while (portsUi.js).
    if (pane.conn && data.includes("\r")) noteEnter(pane.conn);
    // Broadcasting: the same bytes to every other target, each its own
    // pty_write — local and SSH panes alike. Only what was typed: onData also
    // carries xterm's own replies (device attributes, mouse and focus reports),
    // and those answer this pane's program, nobody else's.
    if (tab.cast && castTyped(pane)) castFan(tab, pane, data);
  });
  // The xterm reflows on every frame; the PTY only hears the size the drag
  // settled on. See ptyResize.js for why that difference matters. The pixel
  // size rides along, read when the resize is sent (termImages.js ptyPixels).
  pane.resizeGate = makeResizeGate((cols, rows) => {
    pane.ptyPx = ptyPixels(cols, rows, cellPx(term));
    invoke("pty_resize", { termId: id, cols, rows, ...pane.ptyPx }).catch(() => {});
  });
  term.onResize(({ cols, rows }) => pane.resizeGate.push(cols, rows));
  return pane;
}

// --- OSC 133 command spans ---
// The state machine lives in cmdSpans.js (pure, unit-tested); this block is
// the xterm-facing half: markers in, decorations/clipboard out.

function handleOsc133(pane, kind, rest) {
  hideIntegrationHint(); // integration is alive — the nudge has nothing to say
  // A marker pins the buffer line the sequence arrived on; xterm keeps its
  // .line correct as scrollback trims. registerMarker can return undefined
  // (disposed terminal) — cmdSpans treats that as "line unknown".
  const mark = pane.term.registerMarker(0) ?? null;
  if (kind === "A") pane.spans.promptStart(mark);
  else if (kind === "B") {
    // B lands where the prompt ends and typing begins. The marker records the
    // line; the column is only available now, from the live cursor — and
    // without it the "command" would include the prompt itself.
    pane.cmdCol = pane.term.buffer.active.cursorX ?? 0;
    // Under tmux B overtakes the prompt it ends: tmux writes a passthrough
    // the moment it reads it, and draws the prompt text read before it only
    // afterwards. So the column is taken again once this write has been
    // parsed, when the prompt is on screen and nothing has been typed yet.
    if (viaTmux(pane)) {
      const once = pane.term.onWriteParsed(() => {
        once.dispose();
        pane.cmdCol = pane.term.buffer.active.cursorX ?? 0;
      });
    }
    pane.spans.commandStart(mark);
  }
  else if (kind === "C") pane.spans.commandExec(mark, Date.now());
  else if (kind === "D") {
    const code = parseInt(rest[0], 10);
    const done = pane.spans.commandEnd(Number.isNaN(code) ? null : code, mark, Date.now());
    if (!done || !done.ran) return; // stray D, or a bare Enter — nothing executed
    if (!pane.blocks.markDone(done) && done.exit) badgeExit(pane, done);
    const block = {
      termId: pane.id, id: done.id, command: done.command, exit: done.exit,
      durationMs: done.durationMs ?? null, startedAt: done.startedAt, endedAt: done.endedAt,
      output: () => blockOutput(pane.id, done.id),
    };
    // A block tmux skipped rows of finishes once its exact text is in from
    // tmux's history, so a reader of the feed (#9) never parses the holes —
    // and the ones after it wait their turn, so the feed stays in order.
    pane.doneQueue.push(block, fetchExact(pane, done.id));
  }
}

/// A subtle right-edge dot on the command's line for a nonzero exit, with the
/// code and duration in its tooltip. Anchored right so it never sits on top
/// of the prompt or the typed command.
function badgeExit(pane, done) {
  const marker = [done.cmdMark, done.promptMark, done.execMark].find((m) => m && !m.isDisposed);
  if (!marker) return;
  let deco = null;
  try {
    deco = pane.term.registerDecoration({ marker, anchor: "right", x: 0, width: 1 });
  } catch {
    return; // decorations unavailable — the span tracking still works
  }
  if (!deco) return;
  const tip = `exit ${done.exit}` + (done.durationMs != null ? ` · ${fmtDur(done.durationMs)}` : "");
  deco.onRender((elm) => {
    elm.classList.add("cmd-exit-badge");
    elm.title = tip;
  });
  pane.decos.push(deco);
}

/// An inclusive [start, end] buffer-line range read back as text. Wrapped rows
/// are joined into their logical line; trailing blank lines are dropped. The
/// one place that turns a cmdSpans range into a string — the context menu's
/// "copy output of last command" reads rows through it.
function rowsText(pane, start, end) {
  const lines = rowsLines(pane, start, end);
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join("\n");
}

/// The logical lines of an inclusive [start, end] range, wrapped rows joined.
function rowsLines(pane, start, end) {
  const buf = pane.term.buffer.active;
  const lines = [];
  for (let i = Math.max(0, start); i <= Math.min(end, buf.length - 1); i++) {
    const row = buf.getLine(i);
    if (!row) break;
    const text = row.translateToString(true);
    if (row.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines;
}

/// Is buffer row `line` empty (or not there at all)?
function rowBlank(pane, line) {
  const row = pane.term.buffer.active.getLine(line);
  return !row || !row.translateToString(true).trim();
}

// --- tmux's skipped lines (tmuxStream.js) ---
// A burst of output can scroll a tmux pane faster than tmux redraws it, and
// tmux then skips the lines in between on the outer screen; its own history
// keeps them. The rows are marked (noteDrop), the block's text is fetched
// from that history when it finishes (fetchExact), and whatever reads a
// block's output prefers that text — or says the screen's copy has holes.

/// Rows of a tmux client's screen that are its status line (at the bottom).
const tmuxStatusRows = () => (tmuxStyle().status ? 1 : 0);

/// The first row after a hole: the top of the screen as the capped scroll
/// ends. Drawn as a dashed rule across it once tmux has painted text below
/// it: a run of blank lines (`printf '\n%.0s' {1..50}`) scrolls the same
/// way, and a hole among blank lines is nothing anyone would miss — a
/// quiet one is only ruled if tmux's copy turns out to differ (fetchExact).
function noteDrop(pane) {
  const term = pane.term;
  const buf = term.buffer.active;
  if (buf.type !== "normal") return;
  const mark = term.registerMarker(-buf.cursorY);
  if (!mark) return;
  pane.drops = pane.drops.filter((d) => !d.mark.isDisposed);
  const drop = { mark, deco: null };
  pane.drops.push(drop);
  // tmux kept the lines it skipped: from here up, its history is not
  // xterm's scrollback line for line any more (resizeLikeTmux).
  pane.tmuxSync.skipped();
  // tmux repaints the screen in the same write as the scroll.
  const once = term.onWriteParsed(() => {
    once.dispose();
    if (!mark.isDisposed && textBelow(pane, mark.line, mark.line + term.rows - 1 - tmuxStatusRows())) ruleDrop(pane, drop);
  });
}

/// Any row with text in [from, to]?
function textBelow(pane, from, to) {
  for (let l = Math.max(0, from); l <= to; l++) if (!rowBlank(pane, l)) return true;
  return false;
}

function ruleDrop(pane, drop) {
  if (drop.deco || drop.mark.isDisposed) return;
  try {
    drop.deco = pane.term.registerDecoration({ marker: drop.mark, x: 0, width: pane.term.cols, height: 1 }) ?? null;
    drop.deco?.onRender((elm) => {
      elm.classList.add("tmux-drop");
      elm.title = "tmux skipped lines here — right-click ▸ tmux history for all of them";
    });
    if (drop.deco) pane.decos.push(drop.deco);
  } catch {
    // Decorations unavailable: the mark still feeds the block text.
  }
}

/// The drops whose rows fall in (start, end]: the hole lies between a
/// marked row and the one above it.
function dropsWithin(pane, start, end) {
  return pane.drops.filter(({ mark: m }) => !m.isDisposed && m.line > start && m.line <= end);
}

/// A scroll of exactly one screenful looks the same as a capped one; once
/// tmux's copy shows nothing was missing, the marks in (start, end] go.
function clearDrops(pane, start, end) {
  const gone = new Set(dropsWithin(pane, start, end));
  pane.drops = pane.drops.filter((d) => {
    if (!gone.has(d)) return !d.mark.isDisposed;
    d.deco?.dispose();
    d.mark.dispose();
    return false;
  });
}

/// Rows of the hole-starting kind in (start, end].
function dropsIn(pane, start, end) {
  return dropsWithin(pane, start, end).map(({ mark: m }) => m.line);
}

/// Should [start, end]'s rows, as xterm has them, say tmux skipped some?
/// When a hole has text after it within the range — not over blank lines.
function noteDropped(pane, start, end) {
  if (!viaTmux(pane)) return false;
  return dropsWithin(pane, start, end).some(({ mark: m }) => textBelow(pane, m.line, end));
}

/// For a finished block with a hole in it: fetch the pane's text from tmux
/// and place the block in it (tmuxStream.js exactOutput). Resolves when
/// pane.exact has its answer, within a few seconds either way; null when the
/// block has no hole (or no tmux), so the caller doesn't wait at all.
///
/// The capture is bounded (`history` lines above tmux's screen), never
/// tmux's whole history: the block's rows above the screen, plus the lines
/// tmux skipped — which nothing says the number of — so a first guess of a
/// few screenfuls more, then wider while the block's head isn't in it and
/// tmux had more to give, up to all it keeps.
function fetchExact(pane, id) {
  const g = viaTmux(pane) ? pane.blocks.geom(id) : null;
  if (!g?.out || g.cmd == null) return null;
  const holes = dropsIn(pane, g.cmd, g.out[1]);
  if (!holes.length) return null;
  const first = holes[0];
  const last = holes[holes.length - 1];
  const head = rowsLines(pane, g.cmd, first - 1);
  const cmdLines = rowsLines(pane, g.cmd, Math.min(g.out[0], first) - 1).length;
  const tail = rowsLines(pane, last, g.out[1]);
  const seen = rowsLines(pane, g.out[0], g.out[1]).join("").replace(/\s+/g, "");
  const rows = pane.term.rows;
  const above = Math.max(0, pane.term.buffer.active.baseY - g.cmd);
  const { session, conn } = pane.tmux;
  const deadline = Date.now() + 4000;
  const capture = (history) => {
    const left = deadline - Date.now();
    if (left <= 0) return Promise.resolve(null);
    const ask = conn
      ? invoke("tmux_capture_remote", { conn, session, history })
      : invoke("tmux_capture", { session, history });
    return Promise.race([ask.catch(() => null), new Promise((r) => setTimeout(() => r(null), left))]);
  };
  const place = async () => {
    for (let want = above + rows * 4 + 500; ; want *= 8) {
      const history = Math.min(want, TMUX_HISTORY_LIMIT);
      const text = await capture(history);
      if (text == null) return null;
      const found = exactOutput({ history: text, head, cmdLines, tail, near: rows * 3 });
      if (found != null) return found;
      // Not in this slice, and tmux had no older lines to give.
      if (history >= TMUX_HISTORY_LIMIT || text.split("\n").length < history) return null;
    }
  };
  return place().then((text) => {
    pane.exact.set(id, text);
    const now = pane.blocks.geom(id);
    if (text != null && now?.out) {
      const lo = now.cmd ?? now.top;
      if (text.replace(/\s+/g, "") === seen) clearDrops(pane, lo, now.out[1]);
      // Lines really were skipped: say so where, blank screen or not.
      else for (const d of dropsWithin(pane, lo, now.out[1])) ruleDrop(pane, d);
    }
    // Only the blocks still on record keep theirs.
    if (pane.exact.size > 64) {
      for (const k of pane.exact.keys()) if (!pane.blocks.geom(k)) pane.exact.delete(k);
    }
  });
}

/// A block's (or a span's) output: tmux's exact copy when one was fetched,
/// else the rows — with a note when tmux skipped some of them.
function outputText(pane, id, start, end) {
  const exact = id != null ? pane.exact.get(id) : null;
  if (typeof exact === "string") return exact;
  const text = rowsText(pane, start, end);
  if (!noteDropped(pane, start, end)) return text;
  return text ? `${text}\n${DROPPED_NOTE}` : DROPPED_NOTE;
}

/// outputText's tail-only twin, for rowsTail's readers: the same caps
/// (termAsk.js tailLines) whichever copy it reads, the note within them.
function outputTail(pane, id, start, end, caps) {
  const exact = id != null ? pane.exact.get(id) : null;
  if (typeof exact === "string") {
    const all = exact.split("\n");
    let i = all.length;
    const { lines, shifted } = tailLines(() => (i > 0 ? all[--i] : null), caps);
    return { text: lines.join("\n"), earlier: i + shifted };
  }
  const note = noteDropped(pane, start, end) ? DROPPED_NOTE : null;
  const tail = rowsTail(pane, start, end, { ...caps, note });
  if (note) tail.text = tail.text ? `${tail.text}\n${note}` : note;
  return tail;
}

/// "tmux history": tmux's copy mode, over every line it kept — the way to
/// the lines it skipped on screen. ↑↓ / PgUp to move, q to leave.
function openTmuxHistory(pane) {
  if (!viaTmux(pane)) return;
  pane.term.scrollToBottom();
  pane.term.focus();
  invoke("pty_write", { termId: pane.id, data: COPY_MODE_KEY }).catch(() => {});
  toast("tmux history — ↑ ↓ PgUp PgDn to scroll, / to search, q to leave", "info");
}

/// Rows a resize may have tmux paint other text over (resizeLikeTmux):
/// their hole marks go (tmux's repaint is its own exact text), the blocks
/// on them are checked once it has repainted (checkRepaint), and xterm's
/// scrollback is tmux's history again only from the screen's top down.
function tmuxOverwritten(pane, from, to) {
  pane.drops = pane.drops.filter((d) => {
    if (d.mark.isDisposed) return false;
    if (d.mark.line < from || d.mark.line >= to) return true;
    d.deco?.dispose();
    d.mark.dispose();
    return false;
  });
  pane.tmuxSync.overwritten();
  pane.repaint = { from, to, until: Date.now() + 3000 };
}

/// After each write for a few seconds past such a resize: a block whose
/// command row no longer reads its command was painted over — it goes,
/// rather than name text that isn't there.
function checkRepaint(pane) {
  const r = pane.repaint;
  if (!r) return;
  if (Date.now() > r.until || !viaTmux(pane)) {
    pane.repaint = null;
    return;
  }
  pane.spans.dropIf((s) => repaintedAway(s, r.from, r.to, (a, b) => rowsLines(pane, a, b).join("")));
}

/// The tail of an inclusive [start, end] range, read from the bottom up
/// through termAsk.js tailLines: same joining and trailing-blank rule as
/// rowsText. `earlier` counts the logical lines above what was kept
/// (isWrapped only, no text), for termAsk.js's "… (n earlier lines)".
function rowsTail(pane, start, end, caps) {
  const buf = pane.term.buffer.active;
  const lo = Math.max(0, start);
  let i = Math.min(end, buf.length - 1);
  // The next logical line up: its rows joined (one wider than the budget
  // stops growing — tailLines keeps only its end anyway).
  const prev = () => {
    let cur = "";
    for (; i >= lo; i--) {
      const row = buf.getLine(i);
      if (!row) {
        i = lo - 1;
        return null;
      }
      if (cur.length <= caps.maxChars) cur = row.translateToString(true) + cur;
      if (row.isWrapped && i > lo) continue;
      i--;
      return cur;
    }
    return null;
  };
  const { lines, shifted } = tailLines(prev, caps);
  let earlier = shifted;
  for (; i >= lo; i--) if (!buf.getLine(i)?.isWrapped || i === lo) earlier++;
  return { text: lines.join("\n"), earlier };
}

/// The command line of `span`, read out of the buffer at C — the rows from B's
/// line to just before C's, with the first row sliced at the column where the
/// prompt ended. Anything unreadable is "", which cmdSpans treats as "no
/// history entry" rather than listing a blank row.
function readCommandText(pane, span) {
  const start = span.cmdMark && !span.cmdMark.isDisposed ? span.cmdMark.line : null;
  if (start == null || start < 0) return "";
  const exec = span.execMark && !span.execMark.isDisposed ? span.execMark.line : null;
  // C normally fires on the line *after* the command; when it lands on the
  // same one, the command is still on that line.
  const end = Math.max(start, exec != null ? exec - 1 : start);
  const buf = pane.term.buffer.active;
  const lines = [];
  for (let i = start; i <= Math.min(end, buf.length - 1); i++) {
    const row = buf.getLine(i);
    if (!row) break;
    // Only the first row starts after the prompt; a wrapped continuation
    // starts at column 0.
    const text = row.translateToString(true, i === start ? pane.cmdCol ?? 0 : 0);
    if (row.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join("\n").trim();
}

/// The last finished command's output as text, read straight from the xterm
/// buffer over the tracked span.
function lastOutputText(pane) {
  const r = pane.spans.lastOutput();
  return r ? outputText(pane, r.id, r.start, r.end) : null;
}

// --- Command history and output (#9, #10) ---
//
// The history is per shell (cmdSpans.js), and the palette wants one list. The
// merge and the dedup are cmdHistory.js's; this is only the part that needs
// to know what a pane is.

/// Find a pane by its termId, across every tab in the live workspace.
function paneByTermId(termId) {
  for (const tab of tabs) {
    const pane = tab.panes.get(termId);
    if (pane) return { tab, pane };
  }
  return null;
}

/// How many shells the terminal panel holds for the live workspace — every
/// split of every tab. What the start screen reports when tmux can't.
export function workspaceShellCount() {
  let n = 0;
  for (const tab of tabs) n += tab.panes.size;
  return n;
}

/// The live workspace's shells as editorTerminal.terminalForFile wants them.
/// Every one is on the workspace's host (tabs belong to the anchor), so they
/// all carry its conn; `cwd` is the shell's own OSC 7 word, null before its
/// first prompt; `bracketed` is the receiver's DECSET 2004 bit — the same one
/// term.paste() consults — which decides how a multi-line send is framed.
export function activeShells() {
  const conn = anchor?.connection ?? null;
  const out = [];
  for (const tab of tabs) {
    for (const pane of tab.panes.values()) {
      out.push({
        termId: pane.id, conn,
        cwd: pane.osc7?.path ?? null,
        focused: tab === active && tab.focus === pane.id,
        bracketed: !!pane.term?.modes?.bracketedPasteMode,
      });
    }
  }
  return out;
}

/// Every shell on an SSH host, parked workspaces included, with what
/// ports.js paneBusy needs to say whether it is running something: the
/// Ports watch reads a host's listeners only while one of these is busy.
export function remoteShells() {
  const out = [];
  for (const tab of allTabs()) {
    for (const pane of tab.panes.values()) {
      if (!pane.conn) continue;
      out.push({
        termId: pane.id, conn: pane.conn,
        running: !!pane.spans?.running(), integrated: !!pane.integrated,
        title: pane.rawTitle ?? "",
      });
    }
  }
  return out;
}

/// Every pane attached to a tmux window, parked workspaces included, keyed
/// `connKey|session` ("" for the local server): what the Shell sessions
/// panel (shellSessionsUi.js) marks as open in a tab. `live` says the tab is
/// in the workspace on screen, where focusShell can bring it forward.
export function tmuxPanes() {
  const out = new Map();
  for (const tab of allTabs()) {
    for (const pane of tab.panes.values()) {
      if (!pane.tmux?.session) continue;
      const key = `${pane.tmux.conn ? connKey(pane.tmux.conn) : ""}|${pane.tmux.session}`;
      out.set(key, { termId: pane.id, title: pane.title ?? "", live: tabs.includes(tab), rang: !!pane.rang });
    }
  }
  return out;
}

/// Bring a shell forward — its tab in front, its split focused, the caret in
/// it — for a caller about to write to it. False when `termId` is gone.
export function focusShell(termId) {
  const found = paneByTermId(termId);
  if (!found) return false;
  if (found.tab !== active) selectTab(found.tab.tid);
  setFocus(found.tab, found.pane);
  found.pane.term.focus();
  return true;
}

/// Every shell with a buffer to search, parked workspaces included, in tab
/// order — the sources termSearch.js searchTerminals reads (#27). A parked
/// tab carries its workspace's anchor id, which is how a result there gets
/// back to it; evicted workspaces are gone from `retained`, so their
/// disposed xterms are never offered.
export function searchSources() {
  const out = [];
  const add = (list, parked) => {
    for (const tab of list) {
      const t = {
        key: `${parked?.anchor?.id ?? ""}|${tab.tid}`,
        title: tabTitle(tab), // what the strip says, a renamed tab's label included
        live: !parked,
        anchorId: parked?.anchor?.id ?? null,
        project: parked ? (parked.anchor?.path?.split("/").filter(Boolean).pop() ?? "No project") : null,
      };
      for (const pane of tab.panes.values()) {
        out.push({ tab: t, termId: pane.id, title: pane.title ?? t.title, term: pane.term });
      }
    }
  };
  add(tabs, null);
  for (const entry of retained.values()) add(entry.tabs, entry);
  return out;
}

/// Show a Search All Terminals result (termSearch.js navTarget): its tab in
/// front, its split focused, scrolled to the line with the hit selected.
/// Live workspace only — the caller switches to a parked one first. False
/// when the shell is gone.
export function revealInShell({ termId, scrollTo, select }) {
  const found = paneByTermId(termId);
  if (!found) return false;
  if (found.tab !== active) selectTab(found.tab.tid);
  setFocus(found.tab, found.pane);
  const { term } = found.pane;
  term.scrollToLine(scrollTo);
  if (select) term.select(select.col, select.row, select.length);
  term.focus();
  return true;
}

/// Bring a shell's tab to the front and make it the tab's focused split,
/// leaving the keyboard where it is — the Sessions view selecting a session
/// (agentSessionsUi.js), where a stray ↵ must not reach an agent's prompt.
export function showShell(termId) {
  const found = paneByTermId(termId);
  if (!found) return false;
  const keep = document.activeElement;
  if (found.tab !== active) selectTab(found.tab.tid);
  setFocus(found.tab, found.pane);
  if (keep && keep !== document.activeElement) keep.focus?.({ preventScroll: true });
  return true;
}

// --- Line links (#25, lineLinks.js) ---

/// After output: read how far the trim anchor has moved, and put a fresh one
/// on the cursor's row when it is gone or nearing the top. Normal buffer
/// only — the alternate screen has no scrollback and no lines to link.
function observeTrim(pane) {
  const term = pane.term;
  const buf = term?.buffer.active;
  if (!buf || buf.type === "alternate") return;
  const mark = pane.trimMark;
  const line = mark == null ? null : mark.isDisposed ? -1 : mark.line;
  if (!pane.trim.observe(line, term.rows)) return;
  mark?.dispose();
  pane.trimMark = term.registerMarker(0) ?? null;
  if (pane.trimMark) pane.trim.anchor(pane.trimMark.line);
}

/// The logical line (soft-wrapped rows joined) holding buffer row `row`:
/// `{ text, row }` with its first row, and the one above it (null at the top).
function logicalAt(pane, row) {
  const buf = pane.term.buffer.active;
  let start = Math.max(0, Math.min(row, buf.length - 1));
  while (start > 0 && buf.getLine(start)?.isWrapped) start--;
  const read = (from) => {
    let text = buf.getLine(from)?.translateToString(true) ?? "";
    for (let i = from + 1; i < buf.length && buf.getLine(i)?.isWrapped; i++) text += buf.getLine(i).translateToString(true);
    return text;
  };
  let prev = null;
  if (start > 0) {
    let p = start - 1;
    while (p > 0 && buf.getLine(p)?.isWrapped) p--;
    prev = read(p);
  }
  return { text: read(start), row: start, prev };
}

/// Every logical line of `pane`'s buffer, oldest first: `{ text, row }`.
function paneLogicalLines(pane) {
  const buf = pane.term.buffer.active;
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    const row = buf.getLine(i);
    if (!row) break;
    const text = row.translateToString(true);
    if (row.isWrapped && out.length) out[out.length - 1].text += text;
    else out.push({ text, row: i });
  }
  return out;
}

/// The link to buffer row `row` of `pane` (null on the alternate screen).
/// A shell on a server says where it lives (host, project, the install that
/// made it), so another device can follow it; every link says what the line
/// reads, so a device whose numbering differs can still find it.
function lineLinkOf(pane, row) {
  if (pane.term.buffer.active.type === "alternate") return null;
  observeTrim(pane);
  const at = logicalAt(pane, row);
  const where = { hash: lineHash(at.text), prev: at.prev == null ? null : lineHash(at.prev) };
  const conn = pane.anchor?.connection ?? pane.conn ?? null;
  const install = pane.watch?.install ?? (pane.tmux?.conn ? myInstallId() : null);
  if (conn && install && pane.anchor?.path) {
    Object.assign(where, { host: linkHostOf(conn), path: pane.anchor.path, install });
  }
  return buildLineLink(pane.id, lineAt(row, pane.trim.trimmed), where);
}

/// Copy a link to the focused shell's cursor line (the palette's row).
export function copyCursorLineLink() {
  const pane = active && focusedPaneOf(active);
  if (!pane?.term) return false;
  const buf = pane.term.buffer.active;
  const url = lineLinkOf(pane, buf.baseY + buf.cursorY);
  if (!url) return false;
  copyShown(url);
  return true;
}

/// Follow a line link: bring `termId`'s shell forward and scroll `line` into
/// view with a brief highlight. False when no shell in this workspace has
/// that id; otherwise "trimmed" / "past" when the line isn't in the buffer
/// (shown: the top / the bottom), else null.
export function revealLine(termId, line) {
  const found = paneByTermId(termId);
  if (!found) return false;
  focusShell(termId);
  const { pane } = found;
  const term = pane.term;
  observeTrim(pane);
  const buf = term.buffer.active;
  const at = resolveLine(line, { trimmed: pane.trim.trimmed, length: buf.length, rows: term.rows });
  term.scrollToLine(at.top);
  try {
    const marker = term.registerMarker(at.row - (buf.baseY + buf.cursorY));
    const deco = marker && term.registerDecoration({ marker, x: 0, width: term.cols, height: 1 });
    deco?.onRender((elm) => elm.classList.add("line-flash"));
    setTimeout(() => marker?.dispose(), 1600);
  } catch {
    // Decorations unavailable: the scroll alone still lands on the line.
  }
  return at.clipped;
}

/// Follow a link (lineLinks.js parseLineLink) to a shell in this workspace:
/// by number when it has no text hash, else to the line whose text it names
/// — nearest its number when `near` (this device made the link), the most
/// recent otherwise. Answers as revealLine does, plus "moved" when the text
/// is no longer in the buffer (shown: the numbered line).
export function revealLinked(link, { near = true } = {}) {
  const found = paneByTermId(link.pane);
  if (!found) return false;
  if (!link.hash) return revealLine(link.pane, link.line);
  const { pane } = found;
  observeTrim(pane);
  const logical = paneLogicalLines(pane);
  // The link's own number as a logical index, to break ties near it.
  const target = link.line - 1 - pane.trim.trimmed;
  const after = logical.findIndex((l) => l.row > target);
  const idx = after < 0 ? logical.length : after;
  const n = findLinkedLine(logical.map((l) => l.text), { line: idx, hash: link.hash, prev: link.prev }, { near });
  if (n == null) return revealLine(link.pane, link.line) === false ? false : "moved";
  return revealLine(link.pane, lineAt(logical[n - 1].row, pane.trim.trimmed));
}

/// Watch a shell another term.hut runs on this workspace's server: a tab of
/// its own, attached to that install's tmux window read-only (shells.rs
/// remote_watch_cmd), never saved, swept or killed by this device. Resolves
/// to the tab, or null when there is no room or the workspace isn't on a
/// server.
export async function watchShell({ pane: key, install }) {
  if (!anchor?.connection) return null;
  const existing = tabs.find((t) => t.watch && t.tree && leafIds(t.tree)[0] === key);
  if (existing) {
    activate(existing);
    return existing;
  }
  return newTab(null, { watch: { key, install, mode: "ro" } });
}

/// What a watched tab's title starts with (panels.js tabLook says it too).
export const watchWord = (w) => (w?.mode ?? w) === "ro" ? "Read-only" : "Shared";

/// Let a watched shell take typing: re-attach the tab without read-only.
function allowTyping(tid) {
  const tab = tabs.find((t) => t.tid === tid);
  if (!tab?.watch) return;
  tab.watch.mode = "rw";
  for (const p of tab.panes.values()) spawn(p);
  renderStrip();
}

/// Each shell's command history, tagged with the pane it came from, ready for
/// cmdHistory.mergeHistory.
export function shellHistories() {
  const out = [];
  for (const tab of tabs) {
    for (const pane of tab.panes.values()) {
      const entries = pane.spans.history();
      if (entries.length) out.push({ pane: pane.title, termId: pane.id, entries });
    }
  }
  return out;
}

/// Put `command` on a shell's input line and run it. `termId` is where it came
/// from; if that shell is gone the focused one stands in, because re-running a
/// command in the wrong shell is better than a palette row that does nothing.
///
/// It goes through pasteToPane rather than straight to the PTY, so the
/// multi-line paste guard still applies — a history entry is text from the
/// past, and running it unread is exactly what that guard is for.
///
/// `focus: false` (the run gutter, #9) leaves the caret where it was — the
/// run is started from the editor and its result comes back there — and
/// the shell's tab where it is.
export async function runCommandInShell(termId, command, { focus = true } = {}) {
  if (!command) return;
  const found = paneByTermId(termId);
  const tab = found?.tab ?? active;
  const pane = found?.pane ?? focusedPaneOf(active);
  if (!pane) return;
  if (focus) {
    if (tab && tab !== active) selectTab(tab.tid);
    setFocus(tab, pane);
    pane.term.focus();
  }
  await pasteToPane(pane, command);
  // The newline is separate from the paste: bracketed-paste mode would
  // otherwise swallow it into the pasted text and leave the line unsubmitted.
  invoke("pty_write", { termId: pane.id, data: "\r" });
}

// --- ⌘I: describe it, get the command (termAskUi.js) ---

/// What the ⌘I popover needs from the focused shell, or null with no shell:
/// where to float (the split's host element and its xterm), where the shell
/// is (its own OSC 7 cwd, else the anchor's), which host it runs on (the
/// anchor's conn, null for this machine), whether it's at a prompt at all,
/// and its last `blocks` commands — oldest first, each with its exit and its
/// output's text — for the prompt's context.
export function askTarget({ blocks = 3 } = {}) {
  const pane = focusedPaneOf(active);
  if (!pane) return null;
  const at = pane.anchor ?? anchor;
  const recent = pane.spans.history().slice(0, blocks).reverse().map((h) => {
    const r = pane.spans.outputRange(h.id);
    // Only the tail the prompt keeps (termAsk.js trimOutput) is read.
    const tail = r ? outputTail(pane, h.id, r.start, r.end, { maxLines: BLOCK_LINES, maxChars: BLOCK_CHARS }) : null;
    return { command: h.command, exit: h.exit, output: tail?.text ?? "", earlier: tail?.earlier ?? 0 };
  });
  return {
    termId: pane.id, term: pane.term, host: pane.host,
    cwd: pane.osc7?.path ?? at?.path ?? null,
    conn: at?.connection ?? null,
    running: !!pane.spans.running(),
    fullScreen: pane.term.buffer.active.type === "alternate",
    blocks: recent,
  };
}

/// Insert: type `text` into a shell's input line. Through pasteToPane like
/// every other paste, so the gate still stops a multi-line command headed for
/// a program that isn't bracketing pastes — and, unlike runCommandInShell, no
/// ↩ after it: the user reads it and runs it, or doesn't. False when the
/// shell is gone.
export async function typeIntoShell(termId, text) {
  const found = paneByTermId(termId);
  if (!found || !text) return false;
  found.pane.term.focus();
  await pasteToPane(found.pane, text);
  return true;
}

/// The output text of one past command, or null when its rows have scrolled
/// out of the buffer.
export function commandOutputText(termId, spanId) {
  const found = paneByTermId(termId);
  if (!found) return null;
  const r = found.pane.spans.outputRange(spanId);
  return r ? outputText(found.pane, spanId, r.start, r.end) : null;
}

/// The focused shell's last finished command, as { command, text } — what the
/// context menu's "open output in the editor" acts on.
export function lastCommandOutput() {
  const pane = focusedPaneOf(active);
  if (!pane) return null;
  const text = lastOutputText(pane);
  if (text == null) return null;
  const [recent] = pane.spans.history();
  return { command: recent?.command ?? "", text };
}

/// ⌘↑ / ⌘↓ — scroll the active terminal to the previous / next prompt marker.
/// The viewport top is the reference, so repeated presses walk the prompts.
export function jumpToPrompt(dir) {
  const pane = focusedPaneOf(active);
  if (!pane) return;
  // With a block selected, the same keys walk the selection — it scrolls
  // to each block's prompt anyway, and ⌘↓ off the newest is back to live.
  if (pane.blocks.selected() != null) {
    pane.blocks.step(dir);
    return;
  }
  const term = pane.term;
  const from = term.buffer.active.viewportY;
  const target = dir < 0 ? pane.spans.prevPrompt(from) : pane.spans.nextPrompt(from);
  if (target != null) term.scrollToLine(target);
  else if (dir > 0) term.scrollToBottom(); // past the last prompt: back to live
}

// --- Command blocks (#2) ---
// blocks.js is the arithmetic and blockView.js the drawing; these are the
// actions, which need what only this module has — the rows, the paste path,
// the other panes. Every write goes through pasteToPane, so the paste gate
// still stands and nothing an action types is ever broadcast (ownWrite).

/// ⇧⌘↑ / ⇧⌘↓ — select the previous / next block in the focused shell.
export function selectBlock(dir) {
  const pane = focusedPaneOf(active);
  if (pane && settings().termBlocks) pane.blocks.step(dir);
}

/// What the block keys act on: the selected block, else the newest finished
/// one. Null without a shell, with blocks off, in the alternate screen (a
/// TUI owns the screen and the blocks under it aren't what you're looking
/// at), or before any command has finished — keys.js's guard, so the chord
/// falls through untouched then.
export function blockTarget() {
  const pane = focusedPaneOf(active);
  if (!pane || !settings().termBlocks || pane.term.buffer.active.type === "alternate") return null;
  const sel = pane.blocks.selected();
  if (sel != null) return { pane, id: sel };
  const last = pane.blocks.geoms().filter((g) => g.done).pop();
  return last ? { pane, id: last.id } : null;
}

/// Run a block action on blockTarget(): "copy-output", "copy-command",
/// "open-editor", "filter", "send-agent", "fold", "rerun".
export function blockAction(what) {
  const t = blockTarget();
  if (t) return runBlockAction(t.pane, what, t.id);
}

/// The shell's blocks still on record, oldest first, the running one
/// included — the read half of the API blocks.js documents for #9.
export function blocksOf(termId) {
  const found = paneByTermId(termId);
  if (!found) return [];
  return found.pane.blocks.geoms().map((g) => ({
    id: g.id, command: g.command, exit: g.exit, durationMs: g.durationMs,
    startedAt: g.startedAt, endedAt: g.endedAt, running: !g.done,
  }));
}

/// One block's output text (a running block's so far), or null once its
/// rows are out of the buffer. "" when it printed nothing.
export function blockOutput(termId, id) {
  const found = paneByTermId(termId);
  const g = found?.pane.blocks.geom(id);
  if (!g) return null;
  return g.out ? outputText(found.pane, id, g.out[0], g.out[1]) : "";
}

/// A chip was clicked ("menu") or the sticky header was ("reveal").
function onBlockClick(pane, what, id, ev) {
  if (what === "reveal") {
    pane.blocks.select(id, { scroll: false });
    pane.blocks.reveal(id);
    pane.term.focus();
  } else if (what === "menu") {
    showMenu(ev.clientX, ev.clientY, blockMenu(pane, id));
  }
}

/// The block's actions, as menu rows — the chip's menu and the head of the
/// right-click menu over a block.
function blockMenu(pane, id) {
  const g = pane.blocks.geom(id);
  if (!g) return [];
  const act = (what) => () => runBlockAction(pane, what, id);
  const idle = !pane.spans.running() && pane.term.buffer.active.type !== "alternate";
  return [
    { label: "Copy output (⌘⇧C)", disabled: !g.out, run: act("copy-output") },
    { label: "Copy command", disabled: !g.command, run: act("copy-command") },
    { label: "Open output in the editor", disabled: !g.out, run: act("open-editor") },
    { label: "Filter output… (⌥⌘F)", disabled: !g.out, run: act("filter") },
    { label: "Send to agent (⌘⇧↩)", run: act("send-agent") },
    { label: pane.blocks.isFolded(id) ? "Expand (⌘.)" : "Collapse (⌘.)", disabled: !g.out, run: act("fold") },
    { label: "Rerun", disabled: !g.command || !g.done || !idle, run: act("rerun") },
  ];
}

async function runBlockAction(pane, what, id) {
  const g = pane.blocks.geom(id);
  if (!g) {
    toast("That command has scrolled out of the terminal's buffer", "info");
    return;
  }
  const output = () => (g.out ? outputText(pane, id, g.out[0], g.out[1]) : "");
  // clipboard.js's fallback copies through a focused textarea; the caret
  // goes back to the shell it was in, so ⎋ and the block keys still land.
  const copy = async (text) => {
    const had = pane.host.contains(document.activeElement);
    await copyText(text);
    if (had && !pane.host.contains(document.activeElement)) pane.term.focus();
  };
  if (what === "copy-output") {
    const text = output();
    if (!text) return toast("That command printed nothing", "info");
    await copy(text);
    const n = text.split("\n").length;
    toast(`Copied ${n} line${n === 1 ? "" : "s"} of output`, "ok");
  } else if (what === "copy-command") {
    if (!g.command) return;
    await copy(g.command);
    toast(copySummary(g.command), "ok", 2200);
  } else if (what === "open-editor") {
    const text = output();
    if (!text.trim()) return toast("That command printed nothing", "info");
    const { title, ext } = outputName(g.command);
    const m = await import("./editor.js"); // dynamic: editor.js imports this module
    await m.openTextInEditor(title, ext, text);
  } else if (what === "filter") {
    if (!g.out) return toast("That command printed nothing", "info");
    filterBlock(pane, g);
  } else if (what === "fold") {
    if (g.out) pane.blocks.toggleFold(id);
  } else if (what === "rerun") {
    if (!g.command) return;
    if (pane.spans.running() || pane.term.buffer.active.type === "alternate")
      return toast("Something is still running in that shell", "info");
    pane.blocks.select(null, { scroll: false });
    pane.term.scrollToBottom();
    await runCommandInShell(pane.id, g.command);
  } else if (what === "send-agent") {
    await sendBlockToAgent(pane, g);
  }
}

/// "Filter output": the block's output lines in blockFilterUi's panel. Read
/// off the rows, so each line can go back to its own; a block tmux skipped
/// lines of is filtered over its exact text instead (pane.exact), complete
/// but with no row to jump to for any line.
function filterBlock(pane, g) {
  const exact = pane.exact.get(g.id);
  const lines = typeof exact === "string" ? textLines(exact) : logicalLines(blockRows(pane, g.out[0], g.out[1]), g.out[0]);
  openBlockFilter({
    host: pane.host,
    command: g.command,
    lines,
    onJump: (row) => {
      pane.blocks.select(g.id, { scroll: false });
      // A few rows of context above the match, as the editor's search does.
      pane.term.scrollToLine(Math.max(0, row - 3));
    },
    onCopy: async (text) => {
      await copyText(text);
      const n = text.split("\n").length;
      toast(`Copied ${n} matching line${n === 1 ? "" : "s"}`, "ok");
    },
    onClose: () => pane.term.focus(),
  });
}

/// An inclusive [start, end] of buffer rows as { text, wrapped }.
function blockRows(pane, start, end) {
  const buf = pane.term.buffer.active;
  const out = [];
  for (let i = Math.max(0, start); i <= Math.min(end, buf.length - 1); i++) {
    const row = buf.getLine(i);
    if (!row) break;
    out.push({ text: row.translateToString(true), wrapped: !!row.isWrapped });
  }
  return out;
}

/// The agent TUI a block goes to: the source shell itself when an agent is
/// running in it now (ran the tests, then `claude`), else one in the same
/// tab, else any in the workspace — every pane here belongs to the anchor.
/// broadcast.js's isAgentPane is the one test of "an agent is running".
function agentPaneFor(src) {
  const agents = [];
  for (const tab of tabs)
    for (const p of tab.panes.values()) if (!p.link?.active && castInfo(p).agent) agents.push(p);
  return agents.find((p) => p === src) ?? agents.find((p) => p.tab === src.tab) ?? agents[0] ?? null;
}

/// "Send to agent": the command, its exit and the tail of its output as one
/// fenced block, typed into the agent's input — never submitted, so the
/// user adds the question and presses ↩. Through pasteToPane without `fan`:
/// the agent TUI brackets pastes, so the gate passes it, and it lands in that
/// one pane even mid-broadcast (ownWrite keeps it from being re-cast).
async function sendBlockToAgent(pane, g) {
  const tail = g.out
    ? outputTail(pane, g.id, g.out[0], g.out[1], { maxLines: AGENT_LINES, maxChars: AGENT_CHARS })
    : { text: "", earlier: 0 };
  const text = agentMessage({
    command: g.command, exit: g.done ? g.exit : null, output: tail.text, earlier: tail.earlier,
    cwd: pane.osc7?.path ?? null,
  });
  const agent = agentPaneFor(pane);
  if (!agent) {
    await copyText(text);
    toast("No agent is running in this project's terminals — the block is on the clipboard instead", "info");
    return;
  }
  focusShell(agent.id);
  await pasteToPane(agent, text);
  if (agent !== pane) toast(`Sent to ${agent.title} — add your question and press ↩`, "info");
}

// --- The run / test gutter (#9) ---
// runGutterUi.js picks the shell a run is typed into and hands a failing
// test to the agent; what it needs of the panes is here. Runs are real
// blocks in a visible shell — no hidden runner — so these only choose and
// write; blocks.js's nextBlock reads the outcome.

/// The live workspace's shells, with what the run gutter weighs before typing
/// into one: whether a command is running there (OSC 133 C with no D yet),
/// whether a full-screen program owns it, whether an agent's TUI is in it,
/// and whether shell integration reports blocks at all.
export function runShells() {
  const out = [];
  for (const tab of tabs) {
    for (const pane of tab.panes.values()) {
      out.push({
        termId: pane.id, title: pane.title,
        cwd: pane.osc7?.path ?? null,
        focused: tab === active && tab.focus === pane.id,
        activeTab: tab === active,
        running: !!pane.spans?.running(),
        fullScreen: pane.term.buffer.active.type === "alternate",
        agent: castInfo(pane).agent,
        integrated: !!pane.integrated,
        linked: !!pane.link?.active,
      });
    }
  }
  return out;
}

/// A fresh shell tab for a run when every shell is busy: resolves with its
/// termId once its prompt is up (or after waitForPrompt's timeout), null at
/// the shell budget. The panel is not brought forward and the caret stays
/// in the editor — the result comes back to the gutter.
export async function openRunShell() {
  const prev = active;
  const tab = await newTab();
  const pane = tab ? focusedPaneOf(tab) : null;
  if (!pane) return null;
  await waitForPrompt(pane);
  // newTab activates the tab it made; the one in front before stays there.
  if (prev && prev !== tab && tabs.includes(prev)) selectTab(prev.tid);
  return pane.id;
}

/// Type `text` into the agent TUI running in this project's terminals —
/// never submitted: the user reads it, adds to it and presses ↩. The same
/// path as a block's "Send to agent": pasteToPane without `fan`, so the
/// paste gate stands and nothing is re-cast to a broadcast. `fromTermId`
/// is the shell the run was in (an agent running there, or in its tab, is
/// preferred). False when there is no agent: the text is on the clipboard.
export async function sendToAgent(text, fromTermId = null) {
  const src = (fromTermId && paneByTermId(fromTermId)?.pane) || focusedPaneOf(active);
  const agent = src ? agentPaneFor(src) : null;
  if (!agent) {
    await copyText(text);
    toast("No agent is running in this project's terminals — the failure is on the clipboard instead", "info");
    return false;
  }
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));
  focusShell(agent.id);
  await pasteToPane(agent, text);
  toast(`Sent to ${agent.title} — add anything else and press ↩`, "info");
  return true;
}

// --- OSC 7 cwd ---

/// file://host/path → { host, path }. Anything else (including the empty
/// report some shells send on logout) is null.
function parseOsc7(data) {
  if (!data?.startsWith("file://")) return null;
  try {
    const u = new URL(data);
    const path = decodeURIComponent(u.pathname);
    return path ? { host: u.hostname || "", path } : null;
  } catch {
    return null;
  }
}

/// The active tab's shell-reported cwd, or null before any OSC 7 arrived.
/// titlebar.js prefers this over the lsof poll — it is the shell's own word,
/// and it works for remote shells where lsof can see nothing.
export const activeOsc7 = () => focusedPaneOf(active)?.osc7 ?? null;

// --- Shell-integration hint ---
// If no OSC 133 has arrived a while after boot, offer the zsh snippet once —
// copyable, never written to any dotfile. Dismissal persists across runs.

const HINT_DISMISS_KEY = "term-hut-osc133-hint-dismissed";
let hintEl = null;

const ZSH_SNIPPET = `# term.hut shell integration: OSC 133 command marks + OSC 7 cwd reports.
# Inside tmux (term.hut's persistent shells) each sequence is wrapped in a
# passthrough envelope so it reaches term.hut instead of stopping at tmux,
# after a sequence that makes tmux draw what came before it first (a
# passthrough otherwise overtakes the output it follows): an erase-below
# from the hooks, where nothing is drawn below yet, and from the prompt a
# region reset between cursor save/restore, which erases nothing.
autoload -Uz add-zsh-hook
_th_osc() {
  if [[ -n "$TMUX" ]]; then printf "\${2-\\\\e[J}"'\\ePtmux;\\e\\e]%s\\a\\e\\\\' "$1"
  else printf '\\e]%s\\a' "$1"; fi
}
_th_ran=0
_th_preexec() { _th_ran=1; _th_osc '133;C' }
_th_precmd() {
  local _th_st=$?
  (( _th_ran )) && _th_osc "133;D;$_th_st"
  _th_ran=0
  _th_osc "7;file://$HOST$PWD"
  _th_osc '133;A'
}
add-zsh-hook preexec _th_preexec
add-zsh-hook precmd _th_precmd
PS1="$PS1%{$(_th_osc '133;B' '\\e7\\e[r\\e8')%}"
`;

function hideIntegrationHint() {
  hintEl?.remove();
  hintEl = null;
}

function maybeShowIntegrationHint() {
  // Not on the phone: pinned over the terminal's bottom rows, it hid the
  // prompt and tmux's status line until dismissed — the desktop is where
  // the zsh snippet gets set up anyway.
  if (isMobile) return;
  if (hintEl || tabs.some((t) => [...t.panes.values()].some((p) => p.spans.seen))) return;
  if (localStorage.getItem(HINT_DISMISS_KEY)) return;
  const dismiss = () => {
    localStorage.setItem(HINT_DISMISS_KEY, "1");
    hideIntegrationHint();
  };
  hintEl = el("div", "term-hint");
  hintEl.appendChild(
    el("span", "term-hint-text",
      "Shell integration is off — prompt jump, exit badges and “copy last output” need OSC 133 marks."),
  );
  hintEl.appendChild(mkBtn("Copy zsh snippet", "term-hint-copy", () => {
    copyText(ZSH_SNIPPET);
    toast("Snippet copied — paste it into ~/.zshrc", "ok");
    dismiss();
  }));
  const x = mkBtn("×", "term-hint-dismiss", dismiss);
  x.title = "Dismiss";
  x.setAttribute("aria-label", "Dismiss shell-integration hint");
  hintEl.appendChild(x);
  document.getElementById("terminal-pane").appendChild(hintEl);
}

/// Make `pane` the focused split of `tab`: accent border, WebGL hand-off (when
/// the tab is in front), strip title, caret.
function setFocus(tab, pane) {
  if (!pane || tab.focus === pane.id) return;
  const prev = focusedPaneOf(tab);
  tab.focus = pane.id;
  prev?.host.classList.remove("focused");
  pane.host.classList.add("focused");
  if (tab === active) {
    dropWebgl(prev);
    giveWebgl(pane);
    renderStrip(); // the strip shows the focused split's title
    if (isVisible()) pane.term.focus();
  }
}

/// ⌘⌥←→↑↓ — move split focus geometrically. Returns false at the tree's edge
/// (or with no splits), so keys.js can hand ←/→ on to the pane cycler.
export function moveSplitFocus(direction) {
  if (!active) return false;
  const next = navigate(active.tree, active.focus, direction);
  if (!next) return false;
  setFocus(active, active.panes.get(next));
  return true;
}

/// ⌘D / ⌘⇧D — split the focused shell of the active tab in `dir` ("row" =
/// side by side, "col" = stacked) and open a fresh shell in the new half.
export async function splitActive(dir) {
  if (!active || totalShells() >= MAX_SHELLS) return null;
  const tab = active;
  const alloc = allocId();
  const tree = splitLeaf(tab.tree, tab.focus, dir, alloc.id);
  if (!tree) return null;
  tab.tree = tree;
  const pane = makePane(tab, alloc);
  renderStrip();
  castSync(tab); // a split of a broadcasting tab joins it
  saveTrees();
  await wire(tab, pane);
  setFocus(tab, pane);
  fitNow(); // the shell is spawned from term.cols/rows, so size the grid first
  await spawn(pane);
  if (isVisible()) pane.term.focus();
  return pane;
}

/// Close one split: kill its shell and collapse the tree around it. The last
/// split of a tab falls back to closing the tab itself (which, for the lone
/// tab, hides the panel instead).
export function closeSplit(tab, paneId) {
  const pane = tab.panes.get(paneId);
  if (!pane) return;
  if (tab.panes.size === 1) {
    closeTab(tab.tid);
    return;
  }
  const wasFocused = tab.focus === paneId;
  destroyPane(pane);
  tab.panes.delete(paneId);
  tab.tree = removeLeaf(tab.tree, paneId);
  if (wasFocused) {
    tab.focus = null;
    setFocus(tab, tab.panes.get(leafIds(tab.tree)[0]));
  }
  renderStrip();
  castSync(tab);
  fitNow();
  saveTrees();
  if (tab === active && isVisible()) focusedPaneOf(tab)?.term.focus();
}

/// Start (or restart) `pane`'s shell in the current anchor's cwd. The returned
/// generation filters the exit event of a shell we deliberately replaced.
/// `preamble` (restart's scrollback replay) is written right after the screen
/// reset, so the new shell's first bytes — which can beat the invoke reply —
/// land below it: xterm queues writes in order.
async function spawn(pane, preamble = null, { at = anchor, rethrow = false } = {}) {
  // begin() raises the gate's gen guard BEFORE the invoke: the backend hangs
  // up the old shell first thing in pty_spawn, and its reader keeps emitting
  // output — and finally an exit — tagged with the old gen during the whole
  // round-trip. Raising the guard now keeps those stragglers from painting
  // into the screen reset below. The returned token also makes a slow spawn
  // (an SSH connect) that resolves after a newer one replaced it inert, so
  // the gen can never regress onto a replaced shell.
  const token = pane.gate.begin();
  // A fresh shell is a fresh session: the paste dialog's "don't ask again"
  // was granted to the old one.
  pane.pasteUnguarded = false;
  // Tier 3a or not, decided once per spawn (shellPersist.js sessionFor).
  const session = pane.watch
    ? sessionName(pane.id, pane.watch.install)
    : sessionFor(pane.id, { conn: at?.connection ?? null });
  // Which backend attaches it, decided before its first byte arrives: a
  // tmux client's bytes go through tmuxStream.js, a holder's straight in.
  const conn = at?.connection ?? null;
  const backend = paneBackend({
    session, watch: !!pane.watch, holders: holdersOn(), legacy: !!session && inLegacyTmux(session, conn),
  });
  pane.tmux = session ? { session, conn, backend } : null;
  pane.tmuxUp = false;
  pane.tstream.reset();
  pane.drops = [];
  pane.exact.clear();
  pane.tmuxSync.reset(); // counted again once the client has drawn its screen
  pane.repaint = null;
  try {
    pane.term.reset();
    // A tmux client starts by clearing the screen (ED 2). Kept off-screen
    // rather than erased, the replayed scrollback above it survives — the
    // client's own screen is drawn below it, as a plain shell's would be.
    pane.term.options.scrollOnEraseInDisplay = viaTmux(pane);
  } catch {
    // A renderer throw must not keep the pane wired to the old shell.
  }
  // Browser transport: a fresh shell is a fresh byte stream, and any replay
  // still in flight is now painting a dead shell — invalidate it.
  pane.cursor.respawn();
  // The old shell's command spans, exit badges, and cwd report describe a
  // buffer that was just reset — none of them survive into the new shell.
  pane.spans.reset();
  pane.blocks.reset();
  pane.trim?.reset();
  pane.trimMark?.dispose();
  pane.trimMark = null;
  for (const d of pane.decos) d?.dispose();
  pane.decos.length = 0;
  pane.osc7 = null;
  setProgress(pane, null);
  if (preamble) {
    try {
      pane.term.write(preamble);
    } catch {
      // Losing the replay must not lose the respawn.
    }
  }
  // Which workspace this shell belongs to — a reconnect must reach the same
  // one even if the pane has been parked behind another since.
  pane.anchor = at;
  crumb(`spawn ${pane.id}${session ? ` ${backend} ${session}` : ""} in ${at?.path ?? "~"}`);
  try {
    // The pixel size has to be on the PTY from the start: a tmux client
    // reads it once, as it attaches (termImages.js ptyPixels).
    pane.ptyPx = ptyPixels(pane.term.cols, pane.term.rows, cellPx(pane.term));
    const gen = await invoke("pty_spawn", {
      termId: pane.id,
      cwd: at?.path ?? null,
      cols: pane.term.cols,
      rows: pane.term.rows,
      ...pane.ptyPx,
      conn: at?.connection ?? null,
      // Tier 3a. When tmux is available this makes the backend put a tmux
      // client on the PTY instead of a login shell, pinned to this pane's
      // window (`hut_<paneKey>`) in the project's session — which CREATES
      // the window the first time and RE-ATTACHES to it afterwards, with no
      // branch here between the two. That sameness is the point: a re-attach
      // is an ordinary pty_spawn, so the spawn gate's token guard and the
      // replay cursor keep working untouched, and tmux's scrollback arrives
      // as ordinary pty bytes.
      //
      // The pane's size is pushed by the ordinary pty_resize path (term
      // .onResize → pty_resize), which resizes the tmux client's PTY and so
      // the window behind it (window-size latest). That assumes we are the
      // window's only viewer; a second client on the same window from
      // outside term.hut will fight it.
      session,
      // The session that window belongs to: the project's, named after its
      // folder. `tmux -L hut attach -t <this>` from any terminal joins it.
      project: projectFor(at),
      // Another device's shell, watched (watchShell): "ro" or "rw".
      watch: pane.watch?.mode ?? null,
    });
    pane.gate.settle(token, gen);
    crumb(`spawned ${pane.id} gen ${gen}`);
  } catch (e) {
    crumb(`spawn ${pane.id} failed: ${e}`);
    if (!pane.gate.isCurrent(token)) return;
    if (rethrow) throw e;
    pane.term.write(`\r\n[terminal error: ${e}]\r\n`);
  }
}

/// A pane's FIRST spawn of the run — the one that may be a restoration.
///
/// Whatever the ladder managed, the saved scrollback goes up first, above a
/// dim rule that says which of the two situations you are in: a re-attached
/// session (the daemon replays its own history below, so ours is labelled a
/// pre-restart snapshot) or a shell that is genuinely gone (labelled
/// restored, new shell below). Marking it is what makes "always replay" safe
/// — unlabelled, old output is indistinguishable from output the shell just
/// produced, which is how someone ends up reading a stale error as a live one.
async function spawnRestoring(pane) {
  let preamble = null;
  try {
    const snap = await loadSnapshot(pane.id);
    preamble = buildPreamble(snap, {
      mode: wasLiveAtBoot(pane.id) ? "attach" : "replay",
    });
  } catch {
    // Losing the history must never cost us the shell.
  }
  await spawn(pane, preamble);
}

/// IO half of the replay pull: ask the server ring for everything from
/// `fromSeq`, decode the base64 payload, and drop stale-generation replies (a
/// reply built before a respawn must not paint a dead shell). Null ends the
/// cursor's resync loop.
async function fetchReplay(pane, fromSeq) {
  const r = await invoke("pty_replay", { termId: pane.id, fromSeq });
  if (!r) return null; // no ring: never web-owned, or already reaped
  if (pane.gate.staleReplay(r.gen)) return null; // pre-respawn reply
  const raw = atob(r.b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return { seq: r.seq, nextSeq: r.nextSeq, truncated: r.truncated, bytes };
}

/// Wire a shell's output/exit listeners. Separate from makePane because
/// listen() is async and the caller wants the pane object synchronously.
async function wire(tab, pane) {
  const [offOut, offExit, offResync] = await Promise.all([
    listen(`pty://output/${pane.id}`, (e) => {
      // A replaced shell's reader may still be draining; its bytes carry the
      // old generation and must not paint into the new shell's screen — even
      // while the respawn invoke is still in flight (the gate's guard is
      // already raised).
      if (!pane.gate.passesOutput(e.payload.gen)) return;
      // The cursor dedups, trims overlaps, and pulls gaps from the server
      // ring (see replayCursor.js); webview frames (no seq) pass through.
      pane.cursor.onFrame(e.payload.seq ?? null, new Uint8Array(e.payload.bytes));
      // A remote shell's localhost URLs are the Ports watch's first signal.
      if (pane.conn) noteOutput(pane.id, pane.conn, e.payload.bytes);
    }),
    listen(`pty://exit/${pane.id}`, (e) => {
      // Ignore the exit from a shell we deliberately replaced — including one
      // whose exit lands during the respawn's invoke window.
      if (!pane.gate.passesExit(e.payload?.gen)) return;
      // The connection died, not the shell: keep the split, keep the screen,
      // and go get it back (linkWatch.js). Only the first report of a dead
      // link captures the screen — a failed attempt's own exit must not
      // capture the half-drawn one it left behind.
      crumb(`exit ${pane.id}${e.payload?.lost ? " (link lost)" : ""}`);
      setProgress(pane, null); // a dead program's bar would spin forever
      if (e.payload?.lost) {
        if (!pane.link.active) pane.lostKept = captureBuffer(pane.term, { tmux: viaTmux(pane) });
        pane.link.lost();
        return;
      }
      // A legacy tmux pane's client ended with its window: its next shell
      // is a holder.
      if (viaTmux(pane)) forgetLegacyTmux(pane.tmux.session, pane.tmux.conn);
      // A split whose shell ends collapses back into its sibling; the last
      // shell of a tab keeps the banner instead (today's single-terminal
      // behavior — the pane must show something).
      if (tab.panes.size > 1) closeSplit(tab, pane.id);
      else pane.term.write("\r\n[process exited]\r\n");
    }),
    // Browser transport only: fired locally after a WS reopen, and when the
    // server says its broadcast ring lapped us. Never fires in the webview.
    listen("ws://resync", () => {
      if (bootId) pane.cursor.resync();
    }),
  ]);
  pane.unlisten = () => {
    offOut();
    offExit();
    offResync();
  };
}

// --- Broadcast input (⌘⇧I) ---
// The rules — who is a target, the agent default, the idle limit — are
// broadcast.js's; this half fans the bytes out and paints the state. One
// banner above the stack speaks for the tab in front (a hidden tab's
// broadcast keeps its state and its idle clock, and nothing can type into it).

let castBanner = null;
let castBannerText = null;

/// What broadcast.js needs to know about a pane: its id, and whether an agent
/// is running in it — read off the raw title and the command OSC 133 saw start.
const castInfo = (pane) => ({
  id: pane.id,
  agent: isAgentPane({ title: pane.rawTitle ?? "", command: pane.spans?.running()?.command ?? "" }),
});

// The events a keystroke reaches onData inside. window.event is the event
// being dispatched right now (undefined between events), so this is exact for
// typing — xterm's key handlers call onData synchronously — and leaves out the
// mouse/focus reports and query replies that come through onData too.
//
// window.event says which event is running, not who wrote: a paste the app
// makes from inside a keydown — ↩ on the paste dialog, the palette's history
// re-run, ⌘I's Insert — would read as typed, so each receiver of a broadcast
// paste fanned its copy out again (three shells, each running it three
// times). The app's own writes go through ownWrite, and castTyped refuses
// anything that arrives under it.
const TYPED_EVENTS = new Set(["keydown", "keypress", "input"]);
let owning = 0;
const castTyped = (pane) => !owning &&
  (TYPED_EVENTS.has(window.event?.type) || performance.now() - (pane.composedAt ?? -Infinity) < 50);

/// Run `write` — a term.paste() or anything else that ends in onData — as
/// the app's, not the user's: never broadcast. xterm's paste reaches onData
/// synchronously, so the count is back to zero before anything typed can land.
function ownWrite(write) {
  owning++;
  try {
    write();
  } finally {
    owning--;
  }
}

/// The panes a paste or a keystroke in `pane` also goes to — not ones whose
/// link is down (that card answers ⏎ and ⎋ itself; a broadcast ⏎ must not
/// redial four hosts).
function castOthers(pane) {
  const tab = pane.tab;
  if (!tab?.cast) return [];
  return fanTargets(tab.cast, pane.id)
    .map((pid) => tab.panes.get(pid))
    .filter((p) => p && !p.link?.active);
}

function castFan(tab, pane, data) {
  const others = castOthers(pane);
  if (!others.length) return;
  tab.cast = touch(tab.cast, Date.now());
  for (const p of others) invoke("pty_write", { termId: p.id, data });
}

/// ⌘⇧I — start or stop broadcasting in the tab in front.
export function toggleBroadcast() {
  const tab = active;
  if (!tab) return;
  if (tab.cast) {
    stopCast(tab);
    return;
  }
  if (tab.panes.size < 2) {
    toast("Broadcast sends to the other panes of this tab — split it first (⌘D)", "info");
    return;
  }
  tab.cast = startCast([...tab.panes.values()].map(castInfo), Date.now());
  armCastIdle(tab);
  paintCast(tab);
  const left = tab.panes.size - tab.cast.targets.size;
  if (left) toast(`${left} agent pane${left > 1 ? "s" : ""} left out — ⌘-click to add`, "info");
}

function stopCast(tab, why = null) {
  if (!tab.cast) return;
  clearTimeout(tab.castTimer);
  tab.cast = null;
  paintCast(tab);
  if (why) toast(why, "info");
}

/// The idle limit, as one timer that re-arms for whatever is left rather than
/// a reset on every keystroke.
function armCastIdle(tab) {
  clearTimeout(tab.castTimer);
  if (!tab.cast) return;
  tab.castTimer = setTimeout(() => {
    if (!tab.cast) return;
    if (idleLeft(tab.cast, Date.now()) > 0) armCastIdle(tab);
    else stopCast(tab, "Broadcast stopped after 10 minutes without input");
  }, Math.max(1000, idleLeft(tab.cast, Date.now())));
}

function castToggle(tab, id) {
  if (!tab.cast) return;
  tab.cast = toggleTarget(tab.cast, id);
  paintCast(tab);
}

/// Follow a split or a close. One pane left is nothing to broadcast to.
function castSync(tab) {
  if (!tab.cast) return;
  if (tab.panes.size < 2) {
    stopCast(tab, "Broadcast stopped — one pane left");
    return;
  }
  tab.cast = syncPanes(tab.cast, [...tab.panes.values()].map(castInfo));
  paintCast(tab);
}

/// A target pane started an agent (its title or its OSC 133 command says so):
/// out it goes, and the toast names it.
function castCheckAgent(tab, pane) {
  if (!tab.cast?.targets.has(pane.id) || !castInfo(pane).agent) return;
  const next = excludeAgent(tab.cast, pane.id);
  if (next === tab.cast) return;
  tab.cast = next;
  paintCast(tab);
  toast(`${pane.title} left out of the broadcast — an agent is running in it`, "info");
}

/// Outline the targets, dim the rest, and (for the tab in front) put the
/// banner up or take it down.
function paintCast(tab) {
  const cast = tab.cast;
  if (cast) tab.host.dataset.cast = "on";
  else delete tab.host.dataset.cast;
  for (const p of tab.panes.values()) {
    const on = !!cast?.targets.has(p.id);
    p.host.classList.toggle("cast-on", !!cast && on);
    p.host.classList.toggle("cast-off", !!cast && !on);
    if (cast && !on) {
      p.castTag ??= p.host.appendChild(el("div", "cast-tag"));
      p.castTag.textContent = castInfo(p).agent ? "agent · excluded" : "excluded";
    } else {
      p.castTag?.remove();
      p.castTag = null;
    }
  }
  if (tab === active) paintCastBanner();
}

function paintCastBanner() {
  if (!castBanner) return;
  const cast = active?.cast;
  castBanner.hidden = !cast;
  if (cast) castBannerText.textContent = castLabel(cast, active.panes.size);
  relayoutPanels(); // the banner takes its height from the shell under it
}

function makeCastBanner() {
  castBanner = el("div", "cast-banner");
  castBanner.hidden = true;
  castBanner.setAttribute("role", "status");
  castBannerText = el("span", "cast-banner-text");
  const stop = mkBtn("Stop", "cast-banner-stop", () => {
    if (active) stopCast(active);
    focusedPaneOf(active)?.term.focus();
  });
  stop.title = "Stop broadcasting (⌘⇧I)";
  castBanner.append(
    castBannerText,
    el("span", "cast-banner-hint", "⌘-click a pane to add or remove"),
    stop,
    el("kbd", "cast-banner-key", "⌘⇧I"),
  );
  stackEl().before(castBanner);
}

// --- Tabs ---

/// Bring `tab` to the front: show its host, hand its focused split the WebGL
/// renderer, refit (its shells have been sized for whatever geometry they last
/// saw) and focus it.
function activate(tab) {
  if (active === tab) return;
  if (active) {
    active.host.classList.remove("active");
    // Free the GL context for the incoming tab.
    dropWebgl(focusedPaneOf(active));
  }
  active = tab;
  tab.host.classList.add("active");
  giveWebgl(focusedPaneOf(tab));
  renderStrip();
  paintCastBanner(); // before the fit: the banner takes height from the stack
  fitNow();
  focusedPaneOf(tab)?.term.focus();
  claimSize();
  // With no project open the titlebar reads its path and branch off the front
  // tab's shell, so a tab switch moves it the same way a `cd` does. Announced
  // rather than called: titlebar.js imports this module, not the other way.
  window.dispatchEvent(new Event("active-terminal-changed"));
}

/// Open a new tab in the current workspace and focus it. `treeData` (a
/// serialized split tree, from persistence) restores a whole geometry —
/// with the SAME pane keys it was saved under, so each pane can find the
/// shell it left behind. The default is the usual lone shell. Splits that
/// would bust the shell budget degrade to a single shell rather than a
/// partial tree.
///
/// `seen` is the cross-tab duplicate-key guard (see splitTree.deserialize);
/// restoreTabs passes one Set for a whole workspace, and each tab's persisted
/// rename as `label`.
export async function newTab(treeData = null, { seen, label = null, watch = null } = {}) {
  if (totalShells() >= MAX_SHELLS) return null;
  const epoch = anchorEpoch;
  const tn = ++tabSeq;
  // Shown before term.open: xterm measures the cell grid off a laid-out
  // element, and a display:none host measures zero. This tab activates
  // immediately, so hiding the outgoing one here costs no flicker.
  for (const t of tabs) t.host.classList.remove("active");
  const host = el("div", "term-tab active");
  stackEl().appendChild(host);
  if (panelsEnabled()) (hostResize ??= new ResizeObserver(scheduleFit)).observe(host);
  const tab = { tid: `tab${tn}`, n: tn, host, tree: null, panes: new Map(),
    focus: null, divs: [], cast: null, label, watch };

  // A restored tree carries its own keys; only a fresh tab mints one.
  let tree = treeData ? deserialize(treeData, seen ?? new Set()) : null;
  if (tree && count(tree) > MAX_SHELLS - totalShells()) tree = null;
  // Restored panes may have a shell (and a snapshot) waiting for them; a
  // freshly minted one certainly does not, so it skips the disk read.
  const restoring = !!tree;
  // A watched shell keeps its owner's key: it names the window to attach.
  if (!tree) tree = leaf(watch ? watch.key : mintPaneKey());
  // `n` is just the "Shell n" placeholder, allocated in layout order.
  const allocs = leafIds(tree).map((id) => ({ id, n: ++seq }));
  tab.tree = tree;
  tab.focus = allocs[0].id;
  tabs.push(tab);
  // In the panels a host is only laid out once a panel shows it, and xterm
  // measures on open — so the panels learn about the tab first.
  if (panelsEnabled()) renderStrip();
  const panes = allocs.map((a) => makePane(tab, a));
  panes[0].host.classList.add("focused");
  renderStrip();
  await Promise.all(panes.map((p) => wire(tab, p)));
  // A workspace switch during the await above already destroyed this tab
  // (it was in `tabs` from the start) — but before wire() resolved, so its
  // listeners were registered after the teardown looked for them. Drop them
  // and don't spawn shells into a dead tab.
  if (epoch !== anchorEpoch) {
    for (const p of panes) p.unlisten?.();
    return null;
  }
  activate(tab);
  fitNow(); // shells are spawned from term.cols/rows, so size the grids first
  // Arrow, not a bare `spawn` reference: map would hand it the array index as
  // the `preamble` argument, so every split past the first wrote its own
  // index into the terminal before its shell started.
  await Promise.all(panes.map((p) => (restoring ? spawnRestoring(p) : spawn(p))));
  focusedPaneOf(tab)?.term.focus();
  saveTrees();
  return tab;
}

/// Open a new tab and run `command` in it — what the settings panel's
/// "install" buttons use.
///
/// A new tab rather than the focused shell, because the focused shell may be
/// halfway through something (or inside vim), and a button in a modal has no
/// business typing into it. Visible rather than a background child process,
/// because a package manager should show you its output, let you answer its
/// prompts, and let you ⌃C it.
///
/// The wait is the fiddly part: bytes written before the shell starts reading
/// are usually buffered by the tty, but "usually" is not good enough for a
/// command with an Enter on the end. So it waits for the shell's own OSC 133
/// prompt mark — the signal that says "a prompt is on screen and it is
/// listening" — with a timeout for shells that have no integration installed,
/// where the worst case is the command landing a beat early and being echoed
/// oddly rather than half-typed.
export async function runInNewTab(command) {
  // Spawning a tab into a closed panel runs the command where nobody can see
  // it answer, prompt, or fail — so the panel comes forward first. Every
  // caller of this wants the output; the ones that only want a PTY use
  // newTab directly.
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));
  const tab = await newTab();
  return runInFreshPane(focusedPaneOf(tab), command);
}

/// runInNewTab's twin for a split of the tab in front (`dir` as splitActive
/// takes it): the same fresh shell, the same wait for its prompt — a
/// Claude branch (claudeBranch.js) opens beside the terminal it came from.
export async function runInNewSplit(command, dir = "row") {
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));
  return runInFreshPane(await splitActive(dir), command);
}

/// Whether a new split has a tab to go in and a shell to spend: what
/// claudeBranch.branchTarget weighs.
export const shellRoom = () => ({ hasTab: !!active, full: totalShells() >= MAX_SHELLS });

/// The focused shell of the tab in front: its id, its directory (OSC 7, else
/// the workspace's) and the agent in it — tmux's foreground program, else
/// the command OSC 133 saw start (agentIcons.agentOf) — or null.
export function focusedShell() {
  const pane = focusedPaneOf(active);
  if (!pane) return null;
  const started = (pane.spans?.running()?.command ?? "").trim().split(/\s+/)[0];
  return {
    termId: pane.id,
    cwd: pane.osc7?.path ?? (pane.anchor ?? anchor)?.path ?? null,
    agent: agentOf(pane.agent, pane.title ?? "") ?? agentOf(started, pane.title ?? ""),
  };
}

/// Type `command` and ↩ into a shell this module just started for it, once it
/// is listening. Never an existing shell: whatever runs in those is theirs.
async function runInFreshPane(pane, command) {
  if (!pane) {
    // At the shell budget, newTab returns null. Say so and hand the command
    // over — silently doing nothing after a button press reads as a bug.
    toast(`No free shell — run it yourself: ${command}`, "err");
    return false;
  }
  await waitForPrompt(pane);
  await invoke("pty_write", { termId: pane.id, data: `${command}\r` }).catch(() => {});
  if (isVisible()) pane.term.focus();
  return true;
}

/// Until a new shell's first prompt (its OSC 133 A or B), or `ms`.
function waitForPrompt(pane, ms = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.removeEventListener("shell-integration", onMark);
      clearTimeout(timer);
      resolve();
    };
    const onMark = (e) => {
      // "A" = prompt start, "B" = prompt end / input begins. Either means the
      // shell has drawn a prompt and is reading.
      if (e.detail?.termId === pane.id && (e.detail.kind === "A" || e.detail.kind === "B")) {
        finish();
      }
    };
    window.addEventListener("shell-integration", onMark);
    const timer = setTimeout(finish, ms);
  });
}

/// Kill a shell and tear down everything it owns. The caller is left to drop
/// it from its tab and repaint.
///
/// `keepSession` splits the two reasons a pane dies, which used to be the
/// same thing and no longer are:
///
///   false (default) — the USER closed this pane. Its persistent session and
///     its snapshot are removed too; without that, closing a split would
///     leave a daemon running forever with nothing that could ever claim it
///     again (its key leaves the persisted tree, so even the boot orphan
///     sweep only catches it one launch later).
///
///   true — the retain LRU evicted a PARKED workspace. Its tree is still
///     persisted and the user can switch back to it, so the session must
///     survive: only the local pty client goes away. Eviction used to mean
///     losing that workspace's shells and jobs outright; now it costs
///     nothing but the xterm.
function destroyPane(pane, { keepSession = false } = {}) {
  pane.link?.clear();
  invoke("pty_kill", { termId: pane.id });
  // A watched shell is its owner's: closing the tab only detaches.
  if (!keepSession && !pane.watch) dropShell(pane.id, anchor?.connection ?? null);
  pane.unlisten?.();
  forgetShell(pane.id);
  // A deferred resize for a pane that no longer exists would reach a dead
  // termId; harmless (the invoke rejects and is swallowed) but pointless.
  pane.resizeGate?.cancel();
  pane.webgl?.dispose();
  pane.blocks?.dispose();
  secure.closed(pane);
  pane.term.dispose();
  pane.host.remove();
}

function destroyTab(tab, opts) {
  clearTimeout(tab.castTimer);
  for (const p of tab.panes.values()) destroyPane(p, opts);
  tab.panes.clear();
  tab.host.remove();
}

/// Close a tab: kill its shells, drop their listeners and xterms. Closing the
/// last tab closes the terminal PANEL as well — the pane would have nothing
/// to show. Whether its shells go with it is the termCloseLastTab setting
/// (lastTabEnds): kept, they run on (in tmux, beyond the app too), the start
/// screen counts them and ⌘1 brings the tab back as it was; ended, the
/// workspace is left with no tabs and the panel opens a fresh one the next
/// time it shows (ensureTab).
export function closeTab(tid) {
  const i = tabs.findIndex((t) => t.tid === tid);
  if (i < 0) return;
  if (tabs.length < 2) {
    const tab = tabs[i];
    // The phone never hides its terminal, so there the tab stays.
    if (panelsEnabled() && lastTabEnds(settings().termCloseLastTab, tab)) {
      destroyTab(tab);
      tabs = [];
      active = null;
      renderStrip();
      saveTrees();
    }
    window.dispatchEvent(new CustomEvent("hide-panel", { detail: "terminal" }));
    return;
  }
  const tab = tabs[i];
  destroyTab(tab);
  tabs.splice(i, 1);
  if (active === tab) {
    active = null;
    activate(tabs[Math.min(i, tabs.length - 1)]);
  } else {
    renderStrip();
  }
  saveTrees();
}

export function closeActiveTab() {
  if (active) closeTab(active.tid);
}

/// Does closing the last tab end its shells? "keep" never, "always" always,
/// "idle" (the default) when every split sits at its prompt: no command
/// running, no agent.
function lastTabEnds(mode, tab) {
  if (mode === "always") return true;
  if (mode === "keep") return false;
  return [...tab.panes.values()].every((p) => !p.spans?.running() && !p.agent);
}

/// The terminal panel came up: a workspace whose last tab closed with its
/// shells gets a fresh one rather than an empty pane.
export function ensureTab() {
  if (!tabs.length && anchorKey !== undefined) newTab();
}

/// Read a terminal's scrollback as plain-text logical lines. The vendored
/// xterm has no serialize addon (ui/vendor/xterm/), so this walks the buffer
/// row by row, rejoining soft-wrapped rows (isWrapped) into the logical line
/// they belong to. Plain text only — colors and attributes don't survive, a
/// deliberate fidelity tradeoff. Reads the NORMAL buffer: when a TUI's alt
/// screen is up, the scrollback worth keeping is underneath it.
function captureBuffer(term, { tmux = false } = {}) {
  const buf = term.buffer.normal;
  const lines = [];
  let cur = null;
  // A tmux client's last row is its status line, not something the shell
  // printed: replayed, it would read as one more line of output.
  const rows = tmux && tmuxStyle().status ? buf.length - 1 : buf.length;
  for (let y = 0; y < rows; y++) {
    const line = buf.getLine(y);
    if (!line) break;
    const text = line.translateToString(true); // trimRight: drop pad cells
    if (line.isWrapped && cur !== null) cur += text;
    else {
      if (cur !== null) lines.push(cur);
      cur = text;
    }
  }
  if (cur !== null) lines.push(cur);
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/// Restart a shell in place: same split, same id, fresh shell in the current
/// workspace. `pty_spawn` on an existing id replaces the backend session, so
/// this also frees whatever the old one was holding — the point when the
/// workspace's SSH connection has been dropped and the remote channel
/// underneath it is gone. The PTY itself has no resumable state, but the old
/// scrollback is captured here first and replayed (plain text) above a
/// "── restarted ──" divider, so the fresh shell starts with its history.
async function restart(tab, pane) {
  pane.link.clear(); // a restart supersedes any reconnect in progress
  const kept = captureBuffer(pane.term, { tmux: viaTmux(pane) }); // before spawn resets the screen
  setTitle(pane, tab, `Shell ${pane.n}`); // the old shell's OSC title is no longer true
  if (tab === active) fitNow(); // spawn reads term.cols/rows
  const preamble = kept.length
    ? kept.join("\r\n") + "\r\n\x1b[2m── restarted ──\x1b[0m\r\n"
    : null;
  // With a persistent session behind this pane, spawning again would simply
  // RE-ATTACH to the same shell — the exact opposite of what ⌘R means, and a
  // wedged shell would come back just as wedged. So the session is killed
  // first, and the spawn below creates a fresh one under the same name. The
  // snapshot is deliberately left alone: restart has always replayed the old
  // scrollback above the new shell, and that is still what happens here.
  await resetSession(pane.id, anchor?.connection ?? null);
  await spawn(pane, preamble);
}

/// One reconnect attempt for a pane whose link died: spawn again in the
/// workspace it belongs to. Unlike restart() the tmux window is left alone,
/// so with a persistent shell behind the pane this RE-ATTACHES — the same
/// shell, its job still running — and without one it's a fresh login shell,
/// which the divider says. The screen from the moment the link died goes
/// back up above it either way. Throws when the host is still unreachable;
/// linkWatch decides what happens next.
async function reattach(pane) {
  const at = pane.anchor ?? anchor;
  const kept = pane.lostKept ?? [];
  // A host that couldn't be asked about tmux when the workspace opened (the
  // link was already down) has no settled answer: ask now, before deciding
  // between re-attaching the pane's window and a fresh shell. Instant for a
  // host that has answered. If it still can't be reached, it can't take a
  // spawn either — so this attempt fails here and linkWatch schedules the
  // next, rather than spawning a plain shell beside the pane's live window.
  // (A host that answered the probe but not the listing — a wedged tmux —
  // gets its plain shell: waiting wouldn't bring the pane back.)
  const ready = await hostReady(at?.connection ?? null);
  if (ready?.unreachable) throw new Error(ready.error || "the host is unreachable");
  const same = !!sessionFor(pane.id, { conn: at?.connection ?? null });
  const mark = same ? "reconnected" : "reconnected · new shell";
  const preamble = kept.length
    ? kept.join("\r\n") + `\r\n\x1b[2m── ${mark} ──\x1b[0m\r\n`
    : null;
  if (tabs.some((t) => t === active && t.panes.get(pane.id) === pane)) fitNow();
  try {
    await spawn(pane, preamble, { at, rethrow: true });
  } catch (e) {
    // Still down: spawn already reset the screen and wrote the divider. Put
    // back what was there when the link died — a "reconnected" rule under a
    // card that says otherwise would be a lie.
    try {
      pane.term.reset();
      if (kept.length) pane.term.write(kept.join("\r\n"));
    } catch {
      // Cosmetic; the card carries the news either way.
    }
    throw e;
  }
  pane.lostKept = null;
}

/// Draw (or clear) the reconnect card over a pane. The card is a small .modal
/// scoped to the pane rather than the window: the terminal behind it stays
/// visible (dimmed) so you can still read what you were doing, and every other
/// tab and pane — local shells, the editor — carries on unblocked.
function paintLink(tab, pane, state) {
  clearInterval(pane.linkTick);
  pane.linkTick = null;
  const at = pane.anchor ?? anchor;
  const host = at?.connection ? connLabel(at.connection) : "the host";
  const copy = linkCopy(state, host);
  if (!copy) {
    pane.linkCard?.remove();
    pane.linkCard = null;
    return;
  }
  if (!pane.linkCard) {
    const card = el("div", "link-lost");
    // Clicking the dim area keeps the keyboard in the terminal (Return /
    // Escape answer the card from there) instead of dropping focus to <body>.
    card.addEventListener("mousedown", (e) => {
      if (e.target.closest("button")) return;
      e.preventDefault();
      pane.term.focus();
    });
    pane.host.appendChild(card);
    pane.linkCard = card;
  }
  const card = pane.linkCard;
  card.replaceChildren();
  const panel = el("div", "modal link-card");
  panel.setAttribute("role", "alertdialog");
  panel.setAttribute("aria-live", "polite");
  const head = el("div", "link-head");
  const dot = el("span", "link-dot");
  dot.dataset.tone = copy.busy ? "busy" : "bad";
  head.append(dot, el("span", "modal-title link-title", copy.title));
  panel.append(head, el("div", "link-status", copy.status));
  if (copy.detail) panel.append(el("div", "link-detail", copy.detail));
  const actions = el("div", "modal-actions");
  const act = (fn) => () => {
    fn();
    pane.term.focus();
  };
  if (copy.busy) {
    actions.append(mkBtn("Cancel", "modal-btn", act(() => pane.link.cancel())));
    const now = mkBtn("Reconnect now", "modal-btn primary", act(() => pane.link.retry()));
    now.disabled = state.phase === "trying";
    actions.append(now);
  } else {
    actions.append(
      mkBtn(tab.panes.size > 1 ? "Close split" : "Close tab", "modal-btn",
        () => closeSplit(tab, pane.id)),
      mkBtn("Reconnect", "modal-btn primary", act(() => pane.link.retry())),
    );
  }
  panel.append(actions);
  panel.append(el("div", "link-hint",
    copy.busy ? "⏎ reconnect now · esc stop" : "⏎ reconnect"));
  card.append(panel);
  // The countdown only: tick the status line once a second until it fires.
  if (state.phase === "waiting") {
    const status = panel.querySelector(".link-status");
    pane.linkTick = setInterval(() => {
      const c = linkCopy(pane.link.state(), host);
      if (c) status.textContent = c.status;
    }, 1000);
  }
}

/// Every pane still waiting on a dead link, across the active and parked
/// workspaces — for the "the network is back, try now" nudges.
function* lostPanes() {
  for (const t of [...tabs, ...[...retained.values()].flatMap((r) => r.tabs)]) {
    for (const p of t.panes.values()) if (p.link?.active) yield p;
  }
}

/// Restart just the focused split of the tab in front — the narrow "this one
/// shell is wedged" fix (⌘R).
export async function restartActiveTab() {
  const pane = focusedPaneOf(active);
  if (!pane) return;
  await restart(active, pane);
  if (isVisible()) pane.term.focus();
}

/// Restart every shell of the ACTIVE workspace's tabs: when its connection is
/// replaced they are all equally dead — reconnecting one and leaving the rest
/// as decoration would be the more confusing half-measure. Parked workspaces
/// are left alone; their shells are (as far as we know) still fine.
export async function restartAllTabs() {
  await Promise.all(tabs.flatMap((t) => [...t.panes.values()].map((p) => restart(t, p))));
  if (isVisible()) focusedPaneOf(active)?.term.focus();
}

export function selectTab(tid) {
  const tab = tabs.find((t) => t.tid === tid);
  if (tab) activate(tab);
}

/// ⌃⇥ / ⌃⇧⇥ — next / previous tab, wrapping.
export function cycleTab(dir) {
  if (tabs.length < 2) return;
  const i = tabs.indexOf(active);
  activate(tabs[(i + dir + tabs.length) % tabs.length]);
}

/// ⌘1..9 — jump to the nth tab (the last one for n past the end).
export function selectTabIndex(n) {
  if (!tabs.length) return;
  activate(tabs[Math.min(n, tabs.length - 1)]);
}

// --- Workspace following ---

/// Open this workspace's tabs from its persisted split geometry — or the
/// plain single tab when nothing (valid) is stored. Fresh shells throughout.
async function restoreTabs(epoch) {
  // Awaited before the first spawn: until the probe and the boot reconcile
  // have run we do not know whether tmux exists, so sessionFor() would answer
  // "no" and this workspace would spawn fresh shells alongside its own
  // still-running windows — which the sweep would then not collect, because
  // its keys ARE in the persisted tree. One await turns that into a re-attach.
  await shellsReady();
  if (epoch !== anchorEpoch) return;
  // The same await for the workspace's own host, and for the same reason. It
  // is separate because it is per-connection and lazy: a remote probe is a
  // round trip, so it happens when a workspace on that host actually opens
  // rather than on the launch path of every local one. Resolves to
  // "unavailable" for an unreachable host, which is the Tier-1 path — but
  // only for now: that answer isn't cached, and a reattach asks again.
  await hostReady(anchor?.connection ?? null);
  if (epoch !== anchorEpoch) return;
  const stored = getUiState().termSplits?.[treeKey()];
  const list = Array.isArray(stored) && stored.length ? stored : [null];
  // One `seen` set for the whole workspace: duplicate pane keys must be
  // rejected across tabs, because the backend's session map is not per-tab.
  const seen = new Set();
  // Renames are stored index for index with the trees (saveTrees).
  const labels = list === stored ? getUiState().termTabLabels?.[treeKey()] : null;
  for (const [i, data] of list.entries()) {
    if (epoch !== anchorEpoch) return; // a newer switch owns the pane now
    if (totalShells() >= MAX_SHELLS) break;
    await newTab(data, { seen, label: Array.isArray(labels) ? unpackLabel(labels[i]) : null });
  }
  if (epoch !== anchorEpoch) return;
  if (!tabs.length) await newTab();
  else activate(tabs[0]);
}

/// Park the current workspace's tabs under `key`: hide the hosts, drop the
/// focused split's WebGL renderer (a GL context is too scarce to spend on a
/// hidden terminal — parked tabs use the DOM renderer, see the note at the
/// top), and stash the set. Listeners and shells stay live: background output
/// keeps landing in each pane's own xterm, exactly like an inactive tab today.
function parkCurrent(key, parkedAnchor) {
  if (active) {
    try {
      dropWebgl(focusedPaneOf(active));
    } catch {
      // A dying GL context must not wedge the switch.
    }
  }
  for (const t of tabs) t.host.classList.remove("active");
  retained.set(key, { tabs, activeTid: active?.tid ?? null, anchor: parkedAnchor });
  tabs = [];
  active = null;
  paintCastBanner(); // a parked tab's broadcast is not this workspace's
}

/// Drop a parked workspace's local terminals — the same destroyTab() every
/// closed tab goes through (pty_kill → HangupControl, SIGHUP the foreground
/// pgid, escalate as needed — no orphans).
///
/// `keepSession`, though: eviction is the LRU reclaiming memory from a
/// workspace the user can still switch back to, and its split tree is still
/// persisted. With a persistent session behind each pane, coming back
/// re-attaches to the very same shells — so eviction now costs the xterms and
/// nothing else, where it used to cost the shells and their running jobs.
/// `forget` is the other case: an anchor deleted from the sidebar can never
/// be returned to, so its sessions go with it.
function evictRetained(key, { forget = false } = {}) {
  const entry = retained.get(key);
  if (!entry) return;
  retained.delete(key);
  for (const t of entry.tabs) destroyTab(t, { keepSession: !forget });
}

/// Point the terminal at `anchor`'s workspace. A re-emit for the same anchor
/// is a no-op. A real switch parks the outgoing workspace's tabs (shells,
/// splits and scrollback stay live), then either restores the incoming
/// anchor's parked set or rebuilds its remembered split geometry with fresh
/// shells in the new cwd. The LRU cap decides which parked workspace, if any,
/// gets hung up for good.
export async function setAnchor(next) {
  const key = `${next?.id ?? ""}|${next?.path ?? ""}`;
  if (key === anchorKey) return;
  const first = anchorKey === undefined;
  const prevKey = anchorKey;
  const prevAnchor = anchor;
  anchorKey = key;
  anchor = next;
  const epoch = ++anchorEpoch;
  crumb(`switch to ${next?.path ?? "no project"} (epoch ${epoch})`);

  // A teardown/repark failure must not block the rebuild below: `anchor` is
  // already updated, so bailing here would leave the pane wired to the
  // previous workspace's shells — and, this being an async listener, the
  // throw would vanish as an unhandled rejection.
  let restoredTab = null;
  try {
    if (!first) {
      parkCurrent(prevKey, prevAnchor);
      const plan = planSwitch({
        order: retainOrder,
        outgoing: prevKey,
        incoming: key,
        cap: retainCap(),
      });
      retainOrder = plan.order;
      for (const k of plan.evicted) evictRetained(k);

      const entry = retained.get(key);
      if (entry) {
        // Coming back: same tabs, same shells, scrollback intact. No spawn —
        // and so no gate.begin(); the parked shells' generations are still
        // current, and raising the guard here would eat their live output.
        retained.delete(key);
        tabs = entry.tabs;
        restoredTab = tabs.find((t) => t.tid === entry.activeTid) ?? tabs[0];
        crumb(`restore parked ${tabs.length} tab(s)`);
        activate(restoredTab); // re-adds WebGL, refits, repaints the strip
      }
    }
  } catch (e) {
    console.error("workspace switch teardown failed", e);
  }
  if (!restoredTab) {
    // Nothing parked for this anchor (or the restore failed): rebuild from
    // the persisted split geometry with fresh shells in the new cwd.
    await restoreTabs(epoch);
    if (epoch !== anchorEpoch) return; // superseded mid-restore
  }
  // The single terminal always took focus on a workspace switch. Only when
  // it's on screen, though — focusing a hidden xterm would swallow the
  // keystrokes meant for the pane the user is actually looking at.
  if (isVisible()) focusedPaneOf(active)?.term.focus();
  crumb(`switch ${epoch} done`);
}

// --- Tier 1: scrollback snapshots ---

/// How often every live pane's tail is written to disk. A snapshot is only
/// ever read after an unclean exit, so the interval is really "how much
/// history a crash may cost"; 45s keeps that small without making 12 panes'
/// worth of buffer walks a background cost anyone can feel.
const SNAPSHOT_MS = 45_000;

/// Write one pane's tail. Parked workspaces included — those are exactly the
/// panes whose history the user cannot currently see and would most miss.
function snapshotPane(pane) {
  if (pane.watch) return; // its owner keeps its scrollback
  try {
    saveSnapshot(pane.id, captureBuffer(pane.term, { tmux: viaTmux(pane) }), {
      cwd: pane.osc7?.path ?? null,
      title: pane.title ?? null,
    });
  } catch {
    // One unreadable buffer must not stop the rest being saved.
  }
}

function snapshotAll() {
  for (const tab of allTabs()) for (const pane of tab.panes.values()) snapshotPane(pane);
}

/// Snapshots are taken on a timer AND on the way out.
///
/// The timer alone loses up to SNAPSHOT_MS of history on every ordinary quit;
/// `pagehide` alone loses everything on a crash, a force-quit, or an OS
/// restart — which are the cases Tier 1 exists for. Neither is a superset of
/// the other, so both run. `pagehide` cannot await the invokes, so its saves
/// are best-effort; the timer is what makes that acceptable.
// --- What each shell is running ---
// The panels give a shell running a known agent or full-screen TUI that
// program's icon and name (agentIcons.js). tmux knows each pane's foreground
// program; one `list-windows` per host answers for every shell on it. Local
// is a cheap exec, so every few seconds; a remote host costs an SSH exec, so
// half as often. Only while the window is in front — nobody reads a tab icon
// in a background window.
const COMMAND_POLL_MS = 3000;
let commandTick = 0;

async function pollCommands() {
  if (!(panelsEnabled() || isMobile) || document.hidden) return;
  const remoteTick = commandTick++ % 2 === 0;
  const hosts = new Map(); // connKey -> { conn, panes }
  for (const t of tabs) {
    for (const p of t.panes.values()) {
      if (!p.tmux?.session) continue;
      const k = p.tmux.conn ? connKey(p.tmux.conn) : "";
      if (k && !remoteTick) continue;
      if (!hosts.has(k)) hosts.set(k, { conn: p.tmux.conn, panes: [] });
      hosts.get(k).panes.push(p);
    }
  }
  let changed = false;
  for (const { conn, panes } of hosts.values()) {
    let rows;
    try {
      rows = parseWindows(await (conn ? invoke("tmux_list_remote", { conn }) : invoke("tmux_list")));
    } catch {
      continue; // a host that's down keeps its last answer
    }
    // Which of its panes are still legacy tmux windows (paneRoute.js).
    noteWindows(conn, rows);
    const cmd = new Map(rows.map((w) => [w.name, w.command]));
    for (const p of panes) {
      const now = cmd.get(p.tmux.session) ?? null;
      if (p.agent === now) continue;
      p.agent = now;
      changed = true;
    }
  }
  if (changed) renderStrip();
}

function initSnapshots() {
  setInterval(snapshotAll, SNAPSHOT_MS);
  window.addEventListener("pagehide", snapshotAll);
}

/// Build the strip and the stack and wire the pane-level plumbing. The first
/// tab is not opened here — setAnchor does it, once the active anchor is known.
export function initTerminals() {
  // Style and probe tmux, reconcile the host's windows against every
  // workspace's persisted panes, and sweep orphans — once, before the first
  // spawn.
  // restoreTabs awaits the same promise.
  initShellPersistence();
  initSnapshots();
  // The phone's strip (mobileTabs.js) wears the same agent icons.
  if (panelsEnabled() || isMobile) setInterval(pollCommands, COMMAND_POLL_MS);
  // The strip rides in the header, between the title and the new-tab button,
  // instead of on its own row under it.
  // Rename: double-click / F2, the tab's right-click, the palette's rows
  // (keys.js sends term-tab-rename). The phone renames its own way
  // (mobileStore.js tabNames).
  // Tab menus and rename everywhere but the phone: the iPad gets them on a
  // long-press (tabstrip.js) or a trackpad's secondary click.
  const rename = hasDesktopChrome ? { onRename: (tid) => renameTab(tid, "name"), menu: tabMenu } : {};
  if (hasDesktopChrome) window.addEventListener("term-tab-rename", (e) => renameTab(active?.tid, e.detail));
  strip = panelsEnabled()
    ? ownerStrip("term", {
        onSelect: selectTab,
        onClose: closeTab,
        focus: () => focusedPaneOf(active)?.term.focus(),
        hostOf: (tid) => tabs.find((t) => t.tid === tid)?.host ?? null,
        newTab: () => newTab(),
        ...rename,
      })
    : new TabStrip("terminal-pane", {
        onSelect: selectTab,
        onClose: closeTab,
        onRename: rename.onRename,
        onMenu: rename.menu && ((tid, ev) => showMenu(ev.clientX, ev.clientY, tabMenu(tid))),
        mount: {
          parent: paneHeader(),
          before: document.getElementById("term-new"),
        },
      });
  document.getElementById("term-new").addEventListener("click", () => newTab());
  // Secure input follows the keyboard: a pane, panel or window switch
  // re-decides it (off unless the shell now in front is at a prompt).
  for (const ev of ["focus", "blur"]) window.addEventListener(ev, () => secure.check());
  window.addEventListener("focus", claimSize);
  document.addEventListener("visibilitychange", claimSize);
  document.addEventListener("focusin", () => secure.check());
  document.addEventListener("focusout", () => setTimeout(() => secure.check(), 0));
  makeCastBanner();
  new ResizeObserver(scheduleFit).observe(stackEl());
  // Shrinking the retain cap hangs up the least-recently-used parked
  // workspaces immediately — a preference, like the rest, applies live.
  // Inline images on or off, in every pane — parked workspaces included, so
  // switching back to one doesn't find it on the old setting.
  onSettingsChange((patch) => {
    if (!("termImages" in patch)) return;
    for (const t of allTabs())
      for (const p of t.panes.values()) (patch.termImages ? giveImages : dropImages)(p);
  });
  onSettingsChange((patch) => {
    if (!("termLigatures" in patch)) return;
    for (const t of allTabs())
      for (const p of t.panes.values()) setLigatures(p.term, p, !!patch.termLigatures);
  });
  onSettingsChange((patch) => {
    if (!("termBlocks" in patch)) return;
    for (const t of allTabs())
      for (const p of t.panes.values()) {
        if (!patch.termBlocks) p.blocks.select(null, { scroll: false });
        p.blocks.redraw();
      }
  });
  onSettingsChange((patch) => {
    if (!("termRetainAnchors" in patch)) return;
    const plan = planCapChange({ order: retainOrder, cap: retainCap() });
    retainOrder = plan.order;
    for (const k of plan.evicted) evictRetained(k);
  });
  // An anchor removed from the sidebar can never be switched back to; its
  // parked shells would idle until the LRU got around to them — hang them up
  // now instead. Keys are `${id}|${path}`, so match on the id prefix.
  window.addEventListener("anchor-removed", (e) => {
    const prefix = `${e.detail}|`;
    for (const key of [...retained.keys()]) {
      if (!key.startsWith(prefix)) continue;
      retainOrder = planRemove({ order: retainOrder, key }).order;
      // Removed from the sidebar: unreachable forever, so its persistent
      // sessions and snapshots go too rather than idling until some later
      // launch's orphan sweep notices them.
      evictRetained(key, { forget: true });
    }
  });
  // A dead link's panes don't wait out their backoff when there's news the
  // network is back: the OS says we're online again, or something else (the
  // workspace's server session, another pane) just got through to the host.
  window.addEventListener("online", () => {
    for (const p of lostPanes()) p.link.nudge();
  });
  listen("ssh://state", (e) => {
    if (!e.payload?.up) return;
    for (const p of lostPanes()) {
      const c = p.anchor?.connection;
      if (c && connKey(c) === e.payload.key) p.link.nudge();
    }
  });
  renderStrip();
  // Long enough after boot for a configured shell to have drawn its first
  // prompt (and so emitted its first OSC 133) even over a slow SSH connect.
  setTimeout(maybeShowIntegrationHint, 20_000);
}
