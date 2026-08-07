// Terminal tabs. The terminal pane holds a strip of tabs, each with its own
// xterm and its own shell; only the active one is displayed. Tabs are named by
// a `termId` the backend keys its session map on, and each shell's bytes arrive
// on its own event (`pty://output/<id>`), so a background tab's output can
// never land in the visible xterm.
//
// Lifetime: tabs belong to a workspace, and a workspace switch PARKS them
// rather than killing them — the outgoing anchor's whole tab set (xterms and
// their live shells) is hidden and retained, keyed by anchor, so returning
// restores the same tabs with scrollback and running jobs intact. A small LRU
// (settings.termRetainAnchors, beyond the active anchor) bounds how many
// parked workspaces stay alive; evicting one hangs its shells up exactly like
// the old kill-on-switch did (pty_kill → HangupControl, SIGHUP the pgid — no
// orphans). The LRU rules live in anchorRetain.js where they're unit-tested.
//
// WebGL: xterm's WebGL renderer is fast but every instance holds a live GL
// context, and browsers cap those (~16) — exceeding it silently kills the
// oldest. Only the active tab gets the addon; switching moves it. Background
// tabs — parked workspaces included — keep rendering into the DOM renderer,
// which is what they'd use while hidden anyway.
const { Terminal } = window;
const { FitAddon } = window.FitAddon;
const { WebglAddon } = window.WebglAddon;
const { WebLinksAddon } = window.WebLinksAddon;
const { SearchAddon } = window.SearchAddon;
import { invoke, listen, bootId } from "./tauri.js";
import { createOutputCursor } from "./replayCursor.js";
import { createSpawnGate } from "./spawnGate.js";
import { openExternal } from "./links.js";
import { el } from "./dom.js";
import { TabStrip } from "./tabstrip.js";
import { showMenu } from "./menu.js";
import { settings, termFontPx, monoStack, onSettingsChange } from "./settings.js";
import { planSwitch, planCapChange, planRemove } from "./anchorRetain.js";
import { terminalTheme } from "./theme.js";

const MAX_TABS = 12; // a soft ceiling; the + button dims at it

let tabs = []; // the ACTIVE workspace's tabs: [{ id, n, term, fit, search, webgl, host, gate, title, unlisten }]
let strip = null;
let active = null; // the active tab object, or null before the first anchor
let seq = 0; // termId counter — ids are never reused within a run
let anchor = null; // the workspace tabs currently belong to
let anchorKey; // undefined until the first setAnchor
let searchResultsCb = null; // find.js's counter, fed only by the active tab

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

/// The xterm of the active tab. Null before the first anchor emit. find.js and
/// ide.js read the terminal through this, so they follow tab switches for free.
export const activeTerm = () => active?.term ?? null;
export const activeSearch = () => active?.search ?? null;
/// The active tab's backend session key — what session_info is asked about.
export const activeTermId = () => active?.id ?? null;

export function focusTerminal() {
  scheduleFit();
  active?.term.focus();
}

export function clearActiveTerm() {
  active?.term.clear();
}

/// Apply an xterm option to every tab (a preference changed). Font and size
/// changes re-measure the cell grid, so the caller refits after.
export function applyTermOptions(patch) {
  for (const t of allTabs()) Object.assign(t.term.options, patch);
}

/// find.js registers here rather than on one addon: the count it shows has to
/// follow whichever tab is in front.
export function onTerminalSearchResults(cb) {
  searchResultsCb = cb;
}

// --- Fitting ---
// Refitting re-measures the cell grid and resizes the PTY, and callers fire in
// bursts (layout.js runs applyLayout on every pointermove of a gutter drag).
// One fit per frame is all a drag can show. Only the active tab is fittable —
// a hidden host measures zero.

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
  active.fit.fit();
}

const isVisible = () =>
  document.body.dataset.terminal === "on" && stackEl().clientHeight > 0;

// --- Tab strip ---

function renderStrip() {
  document.getElementById("term-new").disabled = tabs.length >= MAX_TABS;
  strip.render(
    // The lone tab is unclosable — the pane would have nothing to show.
    tabs.map((t) => ({ id: t.id, title: t.title, closable: tabs.length > 1 })),
    active?.id,
  );
}

function setTitle(tab, title) {
  tab.title = title;
  renderStrip();
}

// --- Tabs ---

function makeTab() {
  const n = ++seq;
  // In a served browser page several clients share one backend session map, so
  // the id carries a per-page-load boot id. In the webview bootId is "" and
  // ids stay exactly `t<n>`.
  const id = bootId ? `t${bootId}-${n}` : `t${n}`;
  // Shown before term.open: xterm measures the cell grid off a laid-out
  // element, and a display:none host measures zero. The caller activates this
  // tab immediately, so hiding the outgoing one here costs no flicker.
  for (const t of tabs) t.host.classList.remove("active");
  const host = el("div", "term-host active");
  stackEl().appendChild(host);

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

  // The gate decides which pty events belong to this tab's current shell —
  // the respawn-race rules live in spawnGate.js where they're unit-tested.
  const tab = { id, n, term, fit, search, webgl: null, host, gate: createSpawnGate(), title: `Shell ${n}` };
  // Serve-web output sequencing (dedup / gap replay / respawn epochs). The
  // webview transport sends unsequenced frames that pass straight through.
  tab.cursor = createOutputCursor({
    write: (b) => tab.term.write(b),
    reset: () => tab.term.reset(),
    fetchReplay: (fromSeq) => fetchReplay(tab, fromSeq),
  });

  // The shell's own OSC 0/2 title (zsh and friends set it per command) beats a
  // numbered placeholder.
  term.onTitleChange((t) => setTitle(tab, t?.trim() || `Shell ${n}`));
  search.onDidChangeResults((r) => {
    if (tab === active) searchResultsCb?.(r);
  });

  // --- Agent-awareness hook: OSC 133 shell-integration markers ---
  // A=prompt start, B=prompt end (input starts), C=command executed, D=done.
  // Wire your agent/telemetry into these callbacks.
  term.parser.registerOscHandler(133, (data) => {
    const [kind, ...rest] = data.split(";");
    window.dispatchEvent(
      new CustomEvent("shell-integration", { detail: { kind, rest, termId: id } }),
    );
    return true; // consume the sequence
  });

  // Right-click menu. xterm draws its selection itself rather than as a DOM
  // selection, so the webview's native menu can't offer Copy here and shows
  // little but Reload — which is the one thing a wedged shell should never be
  // fixed with. This offers what a terminal right-click is actually for, plus
  // the restart that used to require reloading the whole app.
  host.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    const sel = term.getSelection();
    showMenu(ev.clientX, ev.clientY, [
      ...(sel
        ? [{ label: "Copy", run: () => navigator.clipboard?.writeText(sel).catch(() => {}) }]
        : []),
      {
        label: "Paste",
        run: async () => {
          const text = await navigator.clipboard?.readText().catch(() => "");
          if (text) invoke("pty_write", { termId: id, data: text });
        },
      },
      "-",
      { label: "Clear", run: () => term.clear() },
      { label: "Restart shell", run: () => restart(tab) },
    ]);
  });

  term.onData((data) => invoke("pty_write", { termId: id, data }));
  term.onResize(({ cols, rows }) => invoke("pty_resize", { termId: id, cols, rows }));

  tabs.push(tab);
  return tab;
}

/// Bring `tab` to the front: show its host, hand it the WebGL renderer, refit
/// (its shell has been sized for whatever geometry it last saw) and focus it.
function activate(tab) {
  if (active === tab) return;
  if (active) {
    active.host.classList.remove("active");
    // Free the GL context for the incoming tab.
    active.webgl?.dispose();
    active.webgl = null;
  }
  active = tab;
  tab.host.classList.add("active");
  if (!tab.webgl) {
    try {
      tab.webgl = new WebglAddon();
      tab.term.loadAddon(tab.webgl);
    } catch {
      tab.webgl = null; // WebGL unavailable; xterm falls back to the DOM renderer.
    }
  }
  renderStrip();
  fitNow();
  tab.term.focus();
}

/// Start (or restart) `tab`'s shell in the current anchor's cwd. The returned
/// generation filters the exit event of a shell we deliberately replaced.
/// `preamble` (restart's scrollback replay) is written right after the screen
/// reset, so the new shell's first bytes — which can beat the invoke reply —
/// land below it: xterm queues writes in order.
async function spawn(tab, preamble = null) {
  // begin() raises the gate's gen guard BEFORE the invoke: the backend hangs
  // up the old shell first thing in pty_spawn, and its reader keeps emitting
  // output — and finally an exit — tagged with the old gen during the whole
  // round-trip. Raising the guard now keeps those stragglers from painting
  // into the screen reset below. The returned token also makes a slow spawn
  // (an SSH connect) that resolves after a newer one replaced it inert, so
  // the gen can never regress onto a replaced shell.
  const seq = tab.gate.begin();
  try {
    tab.term.reset();
  } catch {
    // A renderer throw must not keep the tab wired to the old shell.
  }
  // Browser transport: a fresh shell is a fresh byte stream, and any replay
  // still in flight is now painting a dead shell — invalidate it.
  tab.cursor.respawn();
  if (preamble) {
    try {
      tab.term.write(preamble);
    } catch {
      // Losing the replay must not lose the respawn.
    }
  }
  try {
    const gen = await invoke("pty_spawn", {
      termId: tab.id,
      cwd: anchor?.path ?? null,
      cols: tab.term.cols,
      rows: tab.term.rows,
      conn: anchor?.connection ?? null,
    });
    tab.gate.settle(seq, gen);
  } catch (e) {
    if (tab.gate.isCurrent(seq)) tab.term.write(`\r\n[terminal error: ${e}]\r\n`);
  }
}

/// IO half of the replay pull: ask the server ring for everything from
/// `fromSeq`, decode the base64 payload, and drop stale-generation replies (a
/// reply built before a respawn must not paint a dead shell). Null ends the
/// cursor's resync loop.
async function fetchReplay(tab, fromSeq) {
  const r = await invoke("pty_replay", { termId: tab.id, fromSeq });
  if (!r) return null; // no ring: never web-owned, or already reaped
  if (tab.gate.staleReplay(r.gen)) return null; // pre-respawn reply
  const raw = atob(r.b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return { seq: r.seq, nextSeq: r.nextSeq, truncated: r.truncated, bytes };
}

/// Wire a tab's output/exit listeners. Separate from makeTab because listen()
/// is async and the caller wants the tab object synchronously.
async function wire(tab) {
  const [offOut, offExit, offResync] = await Promise.all([
    listen(`pty://output/${tab.id}`, (e) => {
      // A replaced shell's reader may still be draining; its bytes carry the
      // old generation and must not paint into the new shell's screen — even
      // while the respawn invoke is still in flight (the gate's guard is
      // already raised).
      if (!tab.gate.passesOutput(e.payload.gen)) return;
      // The cursor dedups, trims overlaps, and pulls gaps from the server
      // ring (see replayCursor.js); webview frames (no seq) pass through.
      tab.cursor.onFrame(e.payload.seq ?? null, new Uint8Array(e.payload.bytes));
    }),
    listen(`pty://exit/${tab.id}`, (e) => {
      // Ignore the exit from a shell we deliberately replaced — including one
      // whose exit lands during the respawn's invoke window.
      if (tab.gate.passesExit(e.payload?.gen)) tab.term.write("\r\n[process exited]\r\n");
    }),
    // Browser transport only: fired locally after a WS reopen, and when the
    // server says its broadcast ring lapped us. Never fires in the webview.
    listen("ws://resync", () => {
      if (bootId) tab.cursor.resync();
    }),
  ]);
  tab.unlisten = () => {
    offOut();
    offExit();
    offResync();
  };
}

/// Open a new tab in the current workspace and focus it.
export async function newTab() {
  if (tabs.length >= MAX_TABS) return null;
  const tab = makeTab();
  renderStrip();
  await wire(tab);
  activate(tab);
  fitNow(); // the shell is spawned from term.cols/rows, so size the grid first
  await spawn(tab);
  tab.term.focus();
  return tab;
}

/// Kill a tab's shell and tear down everything it owns. The caller is left to
/// drop it from `tabs` and repaint.
function destroy(tab) {
  invoke("pty_kill", { termId: tab.id });
  tab.unlisten?.();
  tab.webgl?.dispose();
  tab.term.dispose();
  tab.host.remove();
}

/// Close a tab: kill its shell, drop its listeners and its xterm. Closing the
/// last tab is refused — the pane would have nothing to show. (Close the whole
/// panel instead.)
export function closeTab(id) {
  const i = tabs.findIndex((t) => t.id === id);
  if (i < 0 || tabs.length < 2) return;
  const tab = tabs[i];
  destroy(tab);
  tabs.splice(i, 1);
  if (active === tab) {
    active = null;
    activate(tabs[Math.min(i, tabs.length - 1)]);
  } else {
    renderStrip();
  }
}

export function closeActiveTab() {
  if (active) closeTab(active.id);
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

/// Restart a tab's shell in place: same tab, same id, fresh shell in the
/// current workspace. `pty_spawn` on an existing id replaces the backend
/// session, so this also frees whatever the old one was holding — the point
/// when the workspace's SSH connection has been dropped and the remote channel
/// underneath it is gone. The PTY itself has no resumable state, but the old
/// scrollback is captured here first and replayed (plain text) above a
/// "── restarted ──" divider, so the fresh shell starts with its history.
async function restart(tab) {
  const kept = captureBuffer(tab.term); // before spawn resets the screen
  setTitle(tab, `Shell ${tab.n}`); // the old shell's OSC title is no longer true
  if (tab === active) fitNow(); // spawn reads term.cols/rows
  const preamble = kept.length
    ? kept.join("\r\n") + "\r\n\x1b[2m── restarted ──\x1b[0m\r\n"
    : null;
  await spawn(tab, preamble);
}

/// Restart just the tab in front — the narrow "this one shell is wedged" fix.
export async function restartActiveTab() {
  if (!active) return;
  await restart(active);
  if (isVisible()) active.term.focus();
}

/// Restart every tab of the ACTIVE workspace: when its connection is replaced
/// they are all equally dead — reconnecting one and leaving the rest as
/// decoration would be the more confusing half-measure. Parked workspaces are
/// left alone; their shells are (as far as we know) still fine.
export async function restartAllTabs() {
  await Promise.all(tabs.map(restart));
  if (isVisible()) active?.term.focus();
}

export function selectTab(id) {
  const tab = tabs.find((t) => t.id === id);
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

/// Park the current workspace's tabs under `key`: hide the hosts, drop the
/// active tab's WebGL renderer (a GL context is too scarce to spend on a
/// hidden terminal — parked tabs use the DOM renderer, see the note at the
/// top), and stash the set. Listeners and shells stay live: background output
/// keeps landing in each tab's own xterm, exactly like an inactive tab today.
function parkCurrent(key) {
  if (active) {
    try {
      active.webgl?.dispose();
    } catch {
      // A dying GL context must not wedge the switch.
    }
    active.webgl = null;
  }
  for (const t of tabs) t.host.classList.remove("active");
  retained.set(key, { tabs, activeId: active?.id ?? null });
  tabs = [];
  active = null;
}

/// Hang up a parked workspace's shells and tear its tabs down — the same
/// destroy() every closed tab goes through (pty_kill → HangupControl, SIGHUP
/// the foreground pgid, escalate as needed — no orphans).
function evictRetained(key) {
  const entry = retained.get(key);
  if (!entry) return;
  retained.delete(key);
  for (const t of entry.tabs) destroy(t);
}

/// Point the terminal at `anchor`'s workspace. A re-emit for the same anchor
/// is a no-op. A real switch parks the outgoing workspace's tabs (shells and
/// scrollback stay live), then either restores the incoming anchor's parked
/// set or opens one fresh tab in the new cwd. The LRU cap decides which
/// parked workspace, if any, gets hung up for good.
export async function setAnchor(next) {
  const key = `${next?.id ?? ""}|${next?.path ?? ""}`;
  if (key === anchorKey) return;
  const first = anchorKey === undefined;
  const prevKey = anchorKey;
  anchorKey = key;
  anchor = next;

  if (first) {
    await newTab();
    return;
  }
  // A repaint failure must not block the fallback below: `anchor` is already
  // updated, so bailing here would leave the pane wired to the previous
  // workspace's shell — and, this being an async listener, the throw would
  // vanish as an unhandled rejection.
  let restoredTab = null;
  try {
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
      restoredTab = tabs.find((t) => t.id === entry.activeId) ?? tabs[0];
      activate(restoredTab); // re-adds WebGL, refits, repaints the strip
    }
  } catch (e) {
    console.error("workspace switch repaint failed", e);
  }
  if (!restoredTab) {
    // Nothing parked for this anchor (or the restore failed): fresh tab in
    // the new cwd — newTab() builds, wires, activates and spawns it.
    tabs = [];
    active = null;
    await newTab();
  }
  // The single terminal always took focus on a workspace switch. Only when
  // it's on screen, though — focusing a hidden xterm would swallow the
  // keystrokes meant for the pane the user is actually looking at.
  if (isVisible()) active?.term.focus();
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
}
