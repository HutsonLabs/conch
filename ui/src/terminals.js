// Terminal tabs. The terminal pane holds a strip of tabs, each with its own
// xterm and its own shell; only the active one is displayed. Tabs are named by
// a `termId` the backend keys its session map on, and each shell's bytes arrive
// on its own event (`pty://output/<id>`), so a background tab's output can
// never land in the visible xterm.
//
// Lifetime: tabs belong to the active workspace and do not survive a switch —
// the same rule the single terminal always followed (an anchor switch replaced
// its shell). setAnchor() kills the old workspace's shells and opens one fresh
// tab in the new anchor's cwd.
//
// WebGL: xterm's WebGL renderer is fast but every instance holds a live GL
// context, and browsers cap those (~16) — exceeding it silently kills the
// oldest. Only the active tab gets the addon; switching moves it. Background
// tabs keep rendering into the DOM renderer, which is what they'd use while
// hidden anyway.
const { Terminal } = window;
const { FitAddon } = window.FitAddon;
const { WebglAddon } = window.WebglAddon;
const { WebLinksAddon } = window.WebLinksAddon;
const { SearchAddon } = window.SearchAddon;
import { invoke, listen, bootId } from "./tauri.js";
import { createOutputCursor } from "./replayCursor.js";
import { createSpawnGate } from "./spawnGate.js";
import { openExternal } from "./links.js";
import { attachPathLinks } from "./termLinks.js";
import { el } from "./dom.js";
import { TabStrip } from "./tabstrip.js";
import { showMenu } from "./menu.js";
import { settings, termFontPx, monoStack } from "./settings.js";
import { terminalTheme } from "./theme.js";
import { needsConfirm } from "./pasteGate.js";
import { confirmPaste } from "./pasteConfirm.js";

const MAX_TABS = 12; // a soft ceiling; the + button dims at it

const tabs = []; // [{ id, n, term, fit, search, webgl, host, gate, title, unlisten }]
let strip = null;
let active = null; // the active tab object, or null before the first anchor
let seq = 0; // termId counter — ids are never reused within a run
let anchor = null; // the workspace tabs currently belong to
let anchorKey; // undefined until the first setAnchor
let searchResultsCb = null; // find.js's counter, fed only by the active tab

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

// --- Copy / paste ---
// Every paste path — right-click menu, ⌘V via keys.js, the native Edit-menu /
// browser paste event — funnels through pasteToTab, so the safety gate
// (pasteGate.js) can't be sidestepped by picking a different door.

/// Paste `text` into `tab`'s shell, stopping for the preview dialog when the
/// gate flags it. term.paste() applies bracketed-paste wrapping (or the \n→\r
/// fallback for programs that never opted in) before the bytes reach onData →
/// pty_write, so the confirmation wraps *before* the write.
async function pasteToTab(tab, text) {
  if (!text) return;
  const { confirm, lineCount } = needsConfirm(text, tab.pasteUnguarded);
  if (confirm) {
    const { ok, dontAsk } = await confirmPaste(text, lineCount);
    if (!ok) return;
    if (dontAsk) tab.pasteUnguarded = true;
  }
  tab.term.paste(text);
}

/// Whether ⌘C has something to copy — keys.js's guard, so a selection-less ⌘C
/// falls through untouched and behaves exactly as before.
export function hasTerminalSelection() {
  return !!active?.term.hasSelection();
}

/// ⌘C with a selection: copy it. xterm draws its selection itself (no DOM
/// selection), so the native Edit-menu Copy can't see it — this can.
export function copyTerminalSelection() {
  const sel = active?.term.getSelection();
  if (sel) navigator.clipboard?.writeText(sel).catch(() => {});
}

/// ⌘V from keys.js: read the clipboard and paste through the gate. Only fires
/// when the keydown reaches the page and is consumed there — which suppresses
/// the native paste event — so it can't double up with the DOM-paste path
/// wired in makeTab.
export async function pasteIntoTerminal() {
  if (!active) return;
  const text = (await navigator.clipboard?.readText().catch(() => "")) ?? "";
  await pasteToTab(active, text);
}

/// Apply an xterm option to every tab (a preference changed). Font and size
/// changes re-measure the cell grid, so the caller refits after.
export function applyTermOptions(patch) {
  for (const t of tabs) Object.assign(t.term.options, patch);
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
  // File paths in output (compiler/test locations) become ⌘-clickable links
  // into the editor pane. Registered after open; term.dispose() tears it down.
  attachPathLinks(term, id);

  // The gate decides which pty events belong to this tab's current shell —
  // the respawn-race rules live in spawnGate.js where they're unit-tested.
  // pasteUnguarded is the dialog's per-shell "don't ask again"; spawn() clears
  // it, so a restarted shell asks afresh.
  const tab = { id, n, term, fit, search, webgl: null, host, gate: createSpawnGate(), title: `Shell ${n}`, pasteUnguarded: false };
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
      pasteToTab(tab, ev.clipboardData?.getData("text/plain") ?? "");
    },
    true,
  );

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
          const text = (await navigator.clipboard?.readText().catch(() => "")) ?? "";
          pasteToTab(tab, text);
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
async function spawn(tab) {
  // begin() raises the gate's gen guard BEFORE the invoke: the backend hangs
  // up the old shell first thing in pty_spawn, and its reader keeps emitting
  // output — and finally an exit — tagged with the old gen during the whole
  // round-trip. Raising the guard now keeps those stragglers from painting
  // into the screen reset below. The returned token also makes a slow spawn
  // (an SSH connect) that resolves after a newer one replaced it inert, so
  // the gen can never regress onto a replaced shell.
  const seq = tab.gate.begin();
  // A fresh shell is a fresh session: the paste dialog's "don't ask again"
  // was granted to the old one.
  tab.pasteUnguarded = false;
  try {
    tab.term.reset();
  } catch {
    // A renderer throw must not keep the tab wired to the old shell.
  }
  // Browser transport: a fresh shell is a fresh byte stream, and any replay
  // still in flight is now painting a dead shell — invalidate it.
  tab.cursor.respawn();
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

/// Restart a tab's shell in place: same tab, same id, fresh shell in the
/// current workspace. `pty_spawn` on an existing id replaces the backend
/// session, so this also frees whatever the old one was holding — the point
/// when the workspace's SSH connection has been dropped and the remote channel
/// underneath it is gone. The scrollback goes with the old shell; there's no
/// way to keep it, since a PTY has no resumable state on the other side.
async function restart(tab) {
  setTitle(tab, `Shell ${tab.n}`); // the old shell's OSC title is no longer true
  if (tab === active) fitNow(); // spawn reads term.cols/rows
  await spawn(tab);
}

/// Restart just the tab in front — the narrow "this one shell is wedged" fix.
export async function restartActiveTab() {
  if (!active) return;
  await restart(active);
  if (isVisible()) active.term.focus();
}

/// Restart every tab. All tabs belong to the active workspace (see the note at
/// the top), so when that workspace's connection is replaced they are all
/// equally dead — reconnecting one and leaving the rest as decoration would be
/// the more confusing half-measure.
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

/// Point the terminal at `anchor`'s workspace. A re-emit for the same anchor is
/// a no-op; a real switch closes this workspace's shells and opens one fresh
/// tab in the new cwd.
export async function setAnchor(next) {
  const key = `${next?.id ?? ""}|${next?.path ?? ""}`;
  if (key === anchorKey) return;
  const first = anchorKey === undefined;
  anchorKey = key;
  anchor = next;

  if (first) {
    await newTab();
    return;
  }
  // A repaint failure must not block the respawn below: `anchor` is already
  // updated, so bailing here would leave the pane wired to the previous
  // workspace's shell — and, this being an async listener, the throw would
  // vanish as an unhandled rejection.
  try {
    // Drop every tab but the first, then respawn that one in the new workspace —
    // cheaper than tearing down an xterm we're about to recreate.
    for (const t of tabs.slice(1)) destroy(t);
    tabs.length = 1;
    const tab = tabs[0];
    if (active !== tab) {
      active = null;
      activate(tab);
    } else {
      renderStrip();
    }
    setTitle(tab, `Shell ${tab.n}`); // drop the old workspace's shell title
    fitNow();
  } catch (e) {
    console.error("workspace switch repaint failed", e);
  }
  const tab = tabs[0];
  await spawn(tab);
  // The single terminal always took focus on a workspace switch. Only when
  // it's on screen, though — focusing a hidden xterm would swallow the
  // keystrokes meant for the pane the user is actually looking at.
  if (isVisible()) tab.term.focus();
}

/// Build the strip and the stack and wire the pane-level plumbing. The first
/// tab is not opened here — setAnchor does it, once the active anchor is known.
export function initTerminals() {
  strip = new TabStrip("terminal-pane", { onSelect: selectTab, onClose: closeTab });
  document.getElementById("term-new").addEventListener("click", () => newTab());
  new ResizeObserver(scheduleFit).observe(stackEl());
  renderStrip();
}
