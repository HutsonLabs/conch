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
const { Terminal } = window;
const { FitAddon } = window.FitAddon;
const { WebglAddon } = window.WebglAddon;
const { WebLinksAddon } = window.WebLinksAddon;
const { SearchAddon } = window.SearchAddon;
import { invoke, listen, bootId } from "./tauri.js";
import { createOutputCursor } from "./replayCursor.js";
import { createSpawnGate } from "./spawnGate.js";
import { createCmdSpans } from "./cmdSpans.js";
import { openExternal } from "./links.js";
import { attachPathLinks } from "./termLinks.js";
import { el, mkBtn } from "./dom.js";
import { toast } from "./toast.js";
import { TabStrip } from "./tabstrip.js";
import { showMenu } from "./menu.js";
import { settings, termFontPx, monoStack, onSettingsChange } from "./settings.js";
import { planSwitch, planCapChange, planRemove } from "./anchorRetain.js";
import { terminalTheme } from "./theme.js";
import { needsConfirm } from "./pasteGate.js";
import { confirmPaste } from "./pasteConfirm.js";
import { getUiState, saveUiState } from "./uistate.js";
import {
  leaf, splitLeaf, removeLeaf, leafIds, count, setRatio, layout, navigate,
  serialize, deserialize,
} from "./splitTree.js";

const MAX_SHELLS = 12; // a soft ceiling on shells (tabs + splits together)
const GAP = 6; // px between splits — the visual gap doubles as the drag target
const MIN_PANE = 80; // px — a divider drag can't shrink a split below this

// tabs: [{ tid, n, host, tree, panes: Map<termId, pane>, focus, divs }]
// pane: { id, n, term, fit, search, webgl, host, gate, cursor, title, unlisten }
let tabs = []; // the ACTIVE workspace's tabs
// Parked workspaces: anchor key -> { tabs, activeTid }. Shells stay live.
const retained = new Map();
let retainOrder = []; // most-recent-first anchor keys, for the LRU cap
const retainCap = () => Math.max(0, settings().termRetainAnchors | 0);
const allTabs = () => [...tabs, ...[...retained.values()].flatMap((e) => e.tabs)];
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

// Parked workspaces: anchorKey -> { tabs, activeId }. Their xterms stay in the
// (hidden) DOM and their shells stay alive; retainOrder is the LRU bookkeeping
// (least-recent first) that decides which parked workspace to hang up when the
// cap is exceeded — the decision rules are pure (anchorRetain.js).
const retained = new Map();
let retainOrder = [];

const retainCap = () => settings().termRetainAnchors;

/// Every live tab, parked workspaces included — for preference sweeps that
/// must reach terminals the user will come back to.
function* allTabs() {
  yield* tabs;
  for (const e of retained.values()) yield* e.tabs;
}

const stackEl = () => document.getElementById("terminal-stack");

const focusedPaneOf = (tab) => tab?.panes.get(tab.focus) ?? null;
const totalShells = () => tabs.reduce((s, t) => s + t.panes.size, 0);

/// The xterm of the active tab's focused split. Null before the first anchor
/// emit. find.js and ide.js read the terminal through this, so they follow tab
/// switches and split-focus moves for free.
export const activeTerm = () => focusedPaneOf(active)?.term ?? null;
export const activeSearch = () => focusedPaneOf(active)?.search ?? null;
/// The focused shell's backend session key — what session_info is asked about.
export const activeTermId = () => focusedPaneOf(active)?.id ?? null;

export function focusTerminal() {
  scheduleFit();
  focusedPaneOf(active)?.term.focus();
}

export function clearActiveTerm() {
  focusedPaneOf(active)?.term.clear();
}

// --- Copy / paste ---
// Every paste path — right-click menu, ⌘V via keys.js, the native Edit-menu /
// browser paste event — funnels through pasteToPane, so the safety gate
// (pasteGate.js) can't be sidestepped by picking a different door.

/// Paste `text` into `pane`'s shell, stopping for the preview dialog when the
/// gate flags it. term.paste() applies bracketed-paste wrapping (or the \n→\r
/// fallback for programs that never opted in) before the bytes reach onData →
/// pty_write, so the confirmation wraps *before* the write.
async function pasteToPane(pane, text) {
  if (!text) return;
  const { confirm, lineCount } = needsConfirm(text, pane.pasteUnguarded);
  if (confirm) {
    const { ok, dontAsk } = await confirmPaste(text, lineCount);
    if (!ok) return;
    if (dontAsk) pane.pasteUnguarded = true;
  }
  pane.term.paste(text);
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
  if (sel) navigator.clipboard?.writeText(sel).catch(() => {});
}

/// ⌘V from keys.js: read the clipboard and paste through the gate. Only fires
/// when the keydown reaches the page and is consumed there — which suppresses
/// the native paste event — so it can't double up with the DOM-paste path
/// wired in makePane.
export async function pasteIntoTerminal() {
  const pane = focusedPaneOf(active);
  if (!pane) return;
  const text = (await navigator.clipboard?.readText().catch(() => "")) ?? "";
  await pasteToPane(pane, text);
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
  if (!active || !isVisible()) return;
  applySplits(active);
  for (const p of active.panes.values()) p.fit.fit();
}

const isVisible = () =>
  document.body.dataset.terminal === "on" && stackEl().clientHeight > 0;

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
  all[treeKey()] = tabs.map((t) => serialize(t.tree));
  saveUiState({ termSplits: all });
}

// --- Tab strip ---

function renderStrip() {
  const full = totalShells() >= MAX_SHELLS;
  document.getElementById("term-new").disabled = full;
  strip.render(
    // The lone tab is unclosable — the pane would have nothing to show.
    tabs.map((t) => ({
      id: t.tid,
      title: focusedPaneOf(t)?.title ?? `Shell ${t.n}`,
      subtitle: t.panes.size > 1 ? `${t.panes.size} splits` : undefined,
      closable: tabs.length > 1,
    })),
    active?.tid,
  );
}

function setTitle(pane, tab, title) {
  pane.title = title;
  if (tab.focus === pane.id) renderStrip();
}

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

// --- Shells (split panes) ---

function allocId() {
  const n = ++seq;
  // In a served browser page several clients share one backend session map, so
  // the id carries a per-page-load boot id. In the webview bootId is "" and
  // ids stay exactly `t<n>`.
  return { n, id: bootId ? `t${bootId}-${n}` : `t${n}` };
}

/// Build one shell (xterm + addons + listeners) into `tab` for the tree leaf
/// `id`. The leaf must already be in tab.tree: the host is positioned off the
/// tree *before* term.open, so xterm measures its real box, never a zero one.
function makePane(tab, { id, n }) {
  const host = el("div", "term-split");
  tab.host.appendChild(host);
  const pane = { id, n, term: null, fit: null, search: null, webgl: null, host,
    gate: createSpawnGate(), title: `Shell ${n}` };
  tab.panes.set(id, pane);
  applySplits(tab); // position the host before xterm measures it

  const term = new Terminal({
    fontFamily: monoStack(),
    fontSize: termFontPx(),
    cursorStyle: settings().termCursorStyle,
    cursorBlink: settings().termCursorBlink,
    macOptionIsMeta: true,
    scrollback: settings().termScrollback,
    theme: terminalTheme(),
  });
  const fit = new FitAddon();
  const search = new SearchAddon(); // ⌘F, driven by find.js
  term.loadAddon(fit);
  term.loadAddon(search);
  // The addon's default handler is window.open(), a silent no-op in the
  // webview — route clicks through the opener plugin instead.
  term.loadAddon(new WebLinksAddon((_e, uri) => openExternal(uri)));
  term.open(host);
  // File paths in output (compiler/test locations) become ⌘-clickable links
  // into the editor pane. Registered after open; term.dispose() tears it down.
  attachPathLinks(term, id);

  // pasteUnguarded is the paste dialog's per-shell "don't ask again"; spawn()
  // clears it, so a restarted shell asks afresh.
  Object.assign(pane, {
    term, fit, search,
    pasteUnguarded: false,
    spans: createCmdSpans(), // OSC 133 command spans (cmdSpans.js)
    decos: [], // exit-badge decorations, dropped on respawn
    osc7: null, // { host, path } from the shell's last OSC 7 cwd report
  });

  // Serve-web output sequencing (dedup / gap replay / respawn epochs). The
  // webview transport sends unsequenced frames that pass straight through.
  pane.cursor = createOutputCursor({
    write: (b) => pane.term.write(b),
    reset: () => pane.term.reset(),
    fetchReplay: (fromSeq) => fetchReplay(pane, fromSeq),
  });

  // The shell's own OSC 0/2 title (zsh and friends set it per command) beats a
  // numbered placeholder.
  term.onTitleChange((t) => setTitle(pane, tab, t?.trim() || `Shell ${n}`));
  search.onDidChangeResults((r) => {
    if (tab === active && tab.focus === id) searchResultsCb?.(r);
  });

  // Copy-on-select (default off). The preference is read per event rather
  // than captured, so flipping it in settings applies live to every open tab.
  term.onSelectionChange(() => {
    if (!settings().termCopyOnSelect) return;
    const sel = term.getSelection();
    if (sel) navigator.clipboard?.writeText(sel).catch(() => {});
  });

  // Native paste — ⌘V via the Edit menu in the webview, or the browser's own
  // accelerator in a served page — lands as a `paste` event on xterm's hidden
  // textarea. Capture it at the host, ahead of xterm's own handler, so this
  // path goes through the same gate as every other. (When the keydown reaches
  // the page instead, keys.js consumes it — which suppresses this event — and
  // pastes through pasteIntoTerminal; exactly one of the two runs.)
  host.addEventListener(
    "paste",
    (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      pasteToPane(pane, ev.clipboardData?.getData("text/plain") ?? "");
    },
    true,
  );

  // --- OSC 133 shell-integration markers ---
  // A=prompt start, B=prompt end (input starts), C=command executed, D=done.
  // Fed into the tab's span tracker (prompt jump, exit badges, copy-last-
  // output, long-command notify) and re-broadcast as the agent-awareness hook.
  term.parser.registerOscHandler(133, (data) => {
    const [kind, ...rest] = data.split(";");
    handleOsc133(tab, pane, kind, rest);
    window.dispatchEvent(
      new CustomEvent("shell-integration", { detail: { kind, rest, termId: id } }),
    );
    return true; // consume the sequence
  });

  // OSC 7 — the shell reports its cwd as file://host/path on every prompt
  // (same snippet as the 133 marks). Unlike the lsof poll in session_info,
  // this works for remote shells too; titlebar.js prefers it when present.
  term.parser.registerOscHandler(7, (data) => {
    pane.osc7 = parseOsc7(data) ?? pane.osc7;
    return true;
  });

  // Clicking anywhere in a split makes it the focused one — the split ⌘F/⌘K/
  // restart and the context menu act on. focusin covers keyboard paths too
  // (xterm focuses its helper textarea on any interaction).
  host.addEventListener("focusin", () => {
    if (tab.focus !== id) setFocus(tab, pane);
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
    showMenu(ev.clientX, ev.clientY, [
      ...(sel
        ? [{ label: "Copy", run: () => navigator.clipboard?.writeText(sel).catch(() => {}) }]
        : []),
      {
        label: "Paste",
        run: async () => {
          const text = (await navigator.clipboard?.readText().catch(() => "")) ?? "";
          pasteToPane(pane, text);
        },
      },
      // Only offered when OSC 133 has delimited a finished command whose
      // output rows are still in the buffer (cmdSpans.lastOutput).
      ...(pane.spans.lastOutput()
        ? [{
            label: "Copy output of last command",
            run: () => {
              const text = lastOutputText(pane);
              if (text == null) return;
              navigator.clipboard?.writeText(text).catch(() => {});
            },
          }]
        : []),
      "-",
      { label: "Split right (⌘D)", disabled: full, run: () => splitActive("row") },
      { label: "Split down (⌘⇧D)", disabled: full, run: () => splitActive("col") },
      ...(tab.panes.size > 1
        ? [{ label: "Close split", run: () => closeSplit(tab, id) }]
        : []),
      "-",
      { label: "Clear", run: () => term.clear() },
      { label: "Restart shell", run: () => restart(tab, pane) },
    ]);
  });

  term.onData((data) => invoke("pty_write", { termId: id, data }));
  term.onResize(({ cols, rows }) => invoke("pty_resize", { termId: id, cols, rows }));
  return pane;
}

// --- OSC 133 command spans ---
// The state machine lives in cmdSpans.js (pure, unit-tested); this block is
// the xterm-facing half: markers in, decorations/notifications/clipboard out.

const NOTIFY_AFTER_MS = 15_000; // a command longer than this notifies when unwatched

function handleOsc133(tab, pane, kind, rest) {
  hideIntegrationHint(); // integration is alive — the nudge has nothing to say
  // A marker pins the buffer line the sequence arrived on; xterm keeps its
  // .line correct as scrollback trims. registerMarker can return undefined
  // (disposed terminal) — cmdSpans treats that as "line unknown".
  const mark = pane.term.registerMarker(0) ?? null;
  if (kind === "A") pane.spans.promptStart(mark);
  else if (kind === "B") pane.spans.commandStart(mark);
  else if (kind === "C") pane.spans.commandExec(mark, Date.now());
  else if (kind === "D") {
    const code = parseInt(rest[0], 10);
    const done = pane.spans.commandEnd(Number.isNaN(code) ? null : code, mark, Date.now());
    if (!done || !done.ran) return; // stray D, or a bare Enter — nothing executed
    if (done.exit) badgeExit(pane, done);
    // A long command finishing while nobody is watching — background tab, or
    // the whole window unfocused — earns an OS notification. Dynamic import:
    // notify.js pulls in titlebar.js, which imports this module.
    if (done.durationMs > NOTIFY_AFTER_MS && (tab !== active || !document.hasFocus())) {
      const secs = fmtDur(done.durationMs);
      import("./notify.js").then((m) =>
        m.sendOsNotification(
          done.exit ? `Command failed (exit ${done.exit})` : "Command finished",
          `${pane.title} — ${secs}`,
        ),
      ).catch(() => {});
    }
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

function fmtDur(ms) {
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

/// The last finished command's output as text, read straight from the xterm
/// buffer over the tracked span. Wrapped rows are joined back into their
/// logical line; trailing blank lines are dropped.
function lastOutputText(pane) {
  const r = pane.spans.lastOutput();
  if (!r) return null;
  const buf = pane.term.buffer.active;
  const lines = [];
  for (let i = r.start; i <= Math.min(r.end, buf.length - 1); i++) {
    const row = buf.getLine(i);
    if (!row) break;
    const text = row.translateToString(true);
    if (row.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join("\n");
}

/// ⌘↑ / ⌘↓ — scroll the active terminal to the previous / next prompt marker.
/// The viewport top is the reference, so repeated presses walk the prompts.
export function jumpToPrompt(dir) {
  const pane = focusedPaneOf(active);
  if (!pane) return;
  const term = pane.term;
  const from = term.buffer.active.viewportY;
  const target = dir < 0 ? pane.spans.prevPrompt(from) : pane.spans.nextPrompt(from);
  if (target != null) term.scrollToLine(target);
  else if (dir > 0) term.scrollToBottom(); // past the last prompt: back to live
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

const ZSH_SNIPPET = `# term.hut shell integration: OSC 133 command marks + OSC 7 cwd reports
autoload -Uz add-zsh-hook
_th_ran=0
_th_preexec() { _th_ran=1; printf '\\e]133;C\\a' }
_th_precmd() {
  local _th_st=$?
  (( _th_ran )) && printf '\\e]133;D;%s\\a' "$_th_st"
  _th_ran=0
  printf '\\e]7;file://%s%s\\a' "$HOST" "$PWD"
  printf '\\e]133;A\\a'
}
add-zsh-hook preexec _th_preexec
add-zsh-hook precmd _th_precmd
PS1="$PS1%{$(printf '\\e]133;B\\a')%}"
`;

function hideIntegrationHint() {
  hintEl?.remove();
  hintEl = null;
}

function maybeShowIntegrationHint() {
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
    navigator.clipboard?.writeText(ZSH_SNIPPET).catch(() => {});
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
  saveTrees();
  await wire(tab, pane);
  setFocus(tab, pane);
  fitNow(); // the shell is spawned from term.cols/rows, so size the grid first
  await spawn(pane);
  if (isVisible()) pane.term.focus();
  return pane;
}

/// Close one split: kill its shell and collapse the tree around it. The last
/// split of a tab falls back to closing the tab itself (which the lone tab
/// refuses, same as ever).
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
  fitNow();
  saveTrees();
  if (tab === active && isVisible()) focusedPaneOf(tab)?.term.focus();
}

/// Start (or restart) `pane`'s shell in the current anchor's cwd. The returned
/// generation filters the exit event of a shell we deliberately replaced.
/// `preamble` (restart's scrollback replay) is written right after the screen
/// reset, so the new shell's first bytes — which can beat the invoke reply —
/// land below it: xterm queues writes in order.
async function spawn(pane, preamble = null) {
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
  try {
    pane.term.reset();
  } catch {
    // A renderer throw must not keep the pane wired to the old shell.
  }
  // Browser transport: a fresh shell is a fresh byte stream, and any replay
  // still in flight is now painting a dead shell — invalidate it.
  pane.cursor.respawn();
  // The old shell's command spans, exit badges, and cwd report describe a
  // buffer that was just reset — none of them survive into the new shell.
  pane.spans.reset();
  for (const d of pane.decos) d?.dispose();
  pane.decos.length = 0;
  pane.osc7 = null;
  if (preamble) {
    try {
      pane.term.write(preamble);
    } catch {
      // Losing the replay must not lose the respawn.
    }
  }
  try {
    const gen = await invoke("pty_spawn", {
      termId: pane.id,
      cwd: anchor?.path ?? null,
      cols: pane.term.cols,
      rows: pane.term.rows,
      conn: anchor?.connection ?? null,
    });
    pane.gate.settle(token, gen);
  } catch (e) {
    if (pane.gate.isCurrent(token)) pane.term.write(`\r\n[terminal error: ${e}]\r\n`);
  }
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
    }),
    listen(`pty://exit/${pane.id}`, (e) => {
      // Ignore the exit from a shell we deliberately replaced — including one
      // whose exit lands during the respawn's invoke window.
      if (!pane.gate.passesExit(e.payload?.gen)) return;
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
  fitNow();
  focusedPaneOf(tab)?.term.focus();
}

/// Open a new tab in the current workspace and focus it. `treeData` (a
/// serialized split tree, from persistence) restores a whole geometry of
/// fresh shells; the default is the usual lone shell. Splits that would bust
/// the shell budget degrade to a single shell rather than a partial tree.
export async function newTab(treeData = null) {
  if (totalShells() >= MAX_SHELLS) return null;
  const epoch = anchorEpoch;
  const tn = ++tabSeq;
  // Shown before term.open: xterm measures the cell grid off a laid-out
  // element, and a display:none host measures zero. This tab activates
  // immediately, so hiding the outgoing one here costs no flicker.
  for (const t of tabs) t.host.classList.remove("active");
  const host = el("div", "term-tab active");
  stackEl().appendChild(host);
  const tab = { tid: `tab${tn}`, n: tn, host, tree: null, panes: new Map(),
    focus: null, divs: [] };

  const allocs = [];
  const mk = () => {
    const a = allocId();
    allocs.push(a);
    return a.id;
  };
  let tree = treeData ? deserialize(treeData, mk) : null;
  if (tree && count(tree) > MAX_SHELLS - totalShells()) tree = null;
  if (!tree) {
    allocs.length = 0;
    tree = leaf(mk());
  }
  tab.tree = tree;
  tab.focus = allocs[0].id;
  tabs.push(tab);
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
  await Promise.all(panes.map(spawn));
  focusedPaneOf(tab)?.term.focus();
  saveTrees();
  return tab;
}

/// Kill a shell and tear down everything it owns. The caller is left to drop
/// it from its tab and repaint.
function destroyPane(pane) {
  invoke("pty_kill", { termId: pane.id });
  pane.unlisten?.();
  pane.webgl?.dispose();
  pane.term.dispose();
  pane.host.remove();
}

function destroyTab(tab) {
  for (const p of tab.panes.values()) destroyPane(p);
  tab.panes.clear();
  tab.host.remove();
}

/// Close a tab: kill its shells, drop their listeners and xterms. Closing the
/// last tab is refused — the pane would have nothing to show. (Close the whole
/// panel instead.)
export function closeTab(tid) {
  const i = tabs.findIndex((t) => t.tid === tid);
  if (i < 0 || tabs.length < 2) return;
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

/// Read a terminal's scrollback as plain-text logical lines. The vendored
/// xterm has no serialize addon (ui/vendor/xterm/), so this walks the buffer
/// row by row, rejoining soft-wrapped rows (isWrapped) into the logical line
/// they belong to. Plain text only — colors and attributes don't survive, a
/// deliberate fidelity tradeoff. Reads the NORMAL buffer: when a TUI's alt
/// screen is up, the scrollback worth keeping is underneath it.
function captureBuffer(term) {
  const buf = term.buffer.normal;
  const lines = [];
  let cur = null;
  for (let y = 0; y < buf.length; y++) {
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
  const kept = captureBuffer(pane.term); // before spawn resets the screen
  setTitle(pane, tab, `Shell ${pane.n}`); // the old shell's OSC title is no longer true
  if (tab === active) fitNow(); // spawn reads term.cols/rows
  const preamble = kept.length
    ? kept.join("\r\n") + "\r\n\x1b[2m── restarted ──\x1b[0m\r\n"
    : null;
  await spawn(pane, preamble);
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

/// ⌘⌥1..9 — jump to the nth tab (the last one for n past the end).
export function selectTabIndex(n) {
  if (!tabs.length) return;
  activate(tabs[Math.min(n, tabs.length - 1)]);
}

// --- Workspace following ---

/// Open this workspace's tabs from its persisted split geometry — or the
/// plain single tab when nothing (valid) is stored. Fresh shells throughout.
async function restoreTabs(epoch) {
  const stored = getUiState().termSplits?.[treeKey()];
  const list = Array.isArray(stored) && stored.length ? stored : [null];
  for (const data of list) {
    if (epoch !== anchorEpoch) return; // a newer switch owns the pane now
    if (totalShells() >= MAX_SHELLS) break;
    await newTab(data);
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
function parkCurrent(key) {
  if (active) {
    try {
      dropWebgl(focusedPaneOf(active));
    } catch {
      // A dying GL context must not wedge the switch.
    }
  }
  for (const t of tabs) t.host.classList.remove("active");
  retained.set(key, { tabs, activeTid: active?.tid ?? null });
  tabs = [];
  active = null;
}

/// Hang up a parked workspace's shells and tear its tabs down — the same
/// destroyTab() every closed tab goes through (pty_kill → HangupControl,
/// SIGHUP the foreground pgid, escalate as needed — no orphans).
function evictRetained(key) {
  const entry = retained.get(key);
  if (!entry) return;
  retained.delete(key);
  for (const t of entry.tabs) destroyTab(t);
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
  anchorKey = key;
  anchor = next;
  const epoch = ++anchorEpoch;

  // A teardown/repark failure must not block the rebuild below: `anchor` is
  // already updated, so bailing here would leave the pane wired to the
  // previous workspace's shells — and, this being an async listener, the
  // throw would vanish as an unhandled rejection.
  let restoredTab = null;
  try {
    if (!first) {
      parkCurrent(prevKey);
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
}

/// Build the strip and the stack and wire the pane-level plumbing. The first
/// tab is not opened here — setAnchor does it, once the active anchor is known.
export function initTerminals() {
  strip = new TabStrip("terminal-pane", { onSelect: selectTab, onClose: closeTab });
  document.getElementById("term-new").addEventListener("click", () => newTab());
  new ResizeObserver(scheduleFit).observe(stackEl());
  // Shrinking the retain cap hangs up the least-recently-used parked
  // workspaces immediately — a preference, like the rest, applies live.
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
      evictRetained(key);
    }
  });
  renderStrip();
  // Long enough after boot for a configured shell to have drawn its first
  // prompt (and so emitted its first OSC 133) even over a slow SSH connect.
  setTimeout(maybeShowIntegrationHint, 20_000);
}
