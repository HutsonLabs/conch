// xterm + addons are vendored (ui/vendor/xterm) and loaded as UMD <script> tags
// in index.html, which register these globals. The CSS is linked there too.
const { Terminal } = window;
const { FitAddon } = window.FitAddon;
const { WebglAddon } = window.WebglAddon;
const { WebLinksAddon } = window.WebLinksAddon;
const { SearchAddon } = window.SearchAddon;
import { invoke, listen } from "./tauri.js";
import { initClaudePanel } from "./claude.js";
import { initTree } from "./tree.js";
import { initUsage } from "./usage.js";
import { initAnchors, onAnchorChange, activeConn } from "./anchors.js";
import { initTitlebar, notifyBell } from "./titlebar.js";
import { initIde } from "./ide.js";
import { initLayout, applyLayout, paneOrder } from "./layout.js";
import { initKeys } from "./keys.js";
import { openQuickOpen } from "./quickopen.js";
import { initFind, openFind } from "./find.js";
import { initEditor, focusEditor, editorNav } from "./editor.js";
import { getUiState, saveUiState } from "./uistate.js";
import { terminalTheme } from "./theme.js";
import {
  settings,
  onSettingsChange,
  applyCssSettings,
  monoStack,
  uiStack,
  monoFontMissing,
  MONO_FAMILY,
  MONO_INSTALL_HINT,
} from "./settings.js";
import { ensureFontLoaded } from "./fontloader.js";
import { openSettings } from "./settingsModal.js";

// Preferences drive the terminal's font and the CSS custom properties the
// editor reads, so they must be painted before xterm measures its cell grid.
applyCssSettings();

// No font is bundled: both stacks name families from the user's own install, and
// WebKit can't see the ones in ~/Library/Fonts unless we load them off disk
// ourselves (fontloader.js). Must finish before the terminal measures its cell
// grid, or it measures the fallback and every column lands in the wrong place.
await Promise.all([ensureFontLoaded(monoStack()), ensureFontLoaded(uiStack())]);

const term = new Terminal({
  fontFamily: monoStack(),
  fontSize: settings().termFontSize,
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
term.loadAddon(new WebLinksAddon());
term.open(document.getElementById("terminal"));
try {
  term.loadAddon(new WebglAddon());
} catch {
  // WebGL unavailable; xterm falls back to the DOM renderer.
}
fit.fit();

// Refitting means re-measuring the cell grid and resizing the PTY, and the
// callers fire in bursts: layout.js runs applyLayout() on every pointermove of
// a gutter drag, and the ResizeObserver below answers each of those. One fit
// per frame is all a drag can actually show.
let fitPending = false;
function scheduleFit() {
  if (fitPending) return;
  fitPending = true;
  requestAnimationFrame(() => {
    fitPending = false;
    fit.fit();
  });
}

// --- Agent-awareness hook: OSC 133 shell-integration markers ---
// A=prompt start, B=prompt end (input starts), C=command executed, D=done.
// Wire your agent/telemetry into these callbacks.
term.parser.registerOscHandler(133, (data) => {
  const [kind, ...rest] = data.split(";");
  window.dispatchEvent(new CustomEvent("shell-integration", { detail: { kind, rest } }));
  return true; // consume the sequence
});

// The generation of the terminal currently feeding the xterm. A switch replaces
// the PTY; the replaced one emits an exit we ignore (its gen is stale).
let activeGen = 0;

// Attach the terminal to an anchor's login shell. Only one terminal feeds the
// single xterm, so we clear it and spawn a fresh shell in the target anchor's
// cwd.
async function attachTerminal(anchor, force = false) {
  term.reset();
  try {
    activeGen = await invoke("pty_spawn", {
      anchorId: anchor?.id ?? null,
      cwd: anchor?.path ?? null,
      cols: term.cols,
      rows: term.rows,
      force,
      conn: anchor?.connection ?? null,
    });
  } catch (e) {
    term.write(`\r\n[terminal error: ${e}]\r\n`);
  }
  term.focus();
}

// Wire the terminal's PTY event plumbing and register it to follow the active
// anchor. The initial attach is driven by initAnchors' first emit (below), so
// the pty listeners must be in place before that runs.
async function wireTerminal() {
  await listen("pty://output", (e) => {
    term.write(new Uint8Array(e.payload));
  });
  await listen("pty://exit", (e) => {
    // Ignore the exit from a terminal we deliberately replaced on a switch.
    if (e.payload?.gen === activeGen) term.write("\r\n[process exited]\r\n");
  });

  term.onData((data) => invoke("pty_write", { data, conn: activeConn() }));
  term.onResize(({ cols, rows }) => invoke("pty_resize", { cols, rows, conn: activeConn() }));
  new ResizeObserver(scheduleFit).observe(document.getElementById("terminal"));

  // Re-attach on anchor switch.
  onAnchorChange(async (anchor) => {
    await attachTerminal(anchor);
  });
}

// --- Panels ---
// Terminal / Editor / Claude are independent toggles: any combination can be
// open at once; layout.js arranges the open ones (order, sizes, stacking)
// beside the file explorer. All three sessions stay alive regardless of
// visibility. At least one panel is always kept open.
//
// Which panels are open is remembered per workspace (panelsByRoot in uistate,
// keyed by anchor path, "" = no anchor) — switching anchors restores that
// workspace's set, so e.g. an editor closed there stays closed. The global
// `panels` key doubles as the launch snapshot (painted before anchors load)
// and the fallback for workspaces with no entry yet. Layout geometry (order /
// sizes / stacking) stays global — only visibility follows the workspace.
const PANELS = ["terminal", "editor", "claude"];

const panelOn = (name) => document.body.dataset[name] === "on";
const openPanels = () => PANELS.filter(panelOn);

let panelsRoot; // active workspace key; undefined until the first anchor emit

function persistPanels() {
  const set = Object.fromEntries(PANELS.map((p) => [p, panelOn(p)]));
  const patch = { panels: set };
  if (panelsRoot !== undefined)
    patch.panelsByRoot = { ...(getUiState().panelsByRoot || {}), [panelsRoot]: set };
  saveUiState(patch);
}

function focusPanel(name) {
  if (name === "claude") document.getElementById("chat-input")?.focus();
  else if (name === "editor") focusEditor();
  else if (name === "terminal") { scheduleFit(); term.focus(); }
}

/// Reflect a panel's on/off state in the DOM (body flag + toggle button).
function paintPanel(name, on) {
  document.body.dataset[name] = on ? "on" : "off";
  document
    .querySelector(`#view-toggle button[data-view="${name}"]`)
    ?.classList.toggle("active", on);
}

function setPanel(name, on) {
  if (!PANELS.includes(name)) return;
  // Never close the last remaining panel — something must stay visible.
  if (!on && panelOn(name) && openPanels().length === 1) return;
  paintPanel(name, on);
  applyLayout();
  if (panelOn("terminal")) scheduleFit();
  window.dispatchEvent(new Event("resize"));
  persistPanels();
}

/// Ensure a panel is open (idempotent) and focus it. Used by the tree/IDE when
/// they need the editor front-and-center.
export function showPanel(name) {
  setPanel(name, true);
  focusPanel(name);
}

/// Move focus one pane along (⌘⌥←/→), in on-screen order. Focus that isn't in
/// any pane — the sidebar, the titlebar — lands on the first one.
function cyclePanel(dir) {
  const open = paneOrder();
  if (open.length < 2) return;
  const at = open.findIndex((p) =>
    document.getElementById(`${p}-pane`).contains(document.activeElement));
  focusPanel(at < 0 ? open[0] : open[(at + dir + open.length) % open.length]);
}

/// Wire the settings modal's three entry points — the titlebar gear, cmd+, and
/// the native term.hut ▸ Settings… item (which arrives as a menu://settings
/// event from Rust) — and reconfigure the terminal whenever a preference it
/// owns changes.
///
/// The native menu item carries the ⌘, accelerator, so on macOS the keydown
/// below normally never fires; it's the fallback for a build whose menu didn't
/// install, and openSettings() is idempotent either way.
function initSettings() {
  // The click deliberately propagates: titlebar.js's window listener uses it to
  // close any open dropdown, so the modal never opens over a stale menu.
  document.getElementById("settings-btn").addEventListener("click", () => openSettings());
  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "," && !e.altKey) {
      e.preventDefault();
      openSettings();
    }
  });
  listen("menu://settings", () => openSettings());

  onSettingsChange(async (changed, all) => {
    if ("fontMono" in changed || "fontUi" in changed || "editorFontSize" in changed) {
      applyCssSettings();
    }
    // A newly named family may be one WebKit can't see on its own, so load it
    // before anything measures with it. The chrome needs no follow-up — CSS
    // repaints itself once the faces land.
    if ("fontUi" in changed) ensureFontLoaded(uiStack());
    if ("fontMono" in changed) {
      await ensureFontLoaded(monoStack());
      term.options.fontFamily = monoStack();
    }
    if ("termFontSize" in changed) term.options.fontSize = all.termFontSize;
    if ("termCursorStyle" in changed) term.options.cursorStyle = all.termCursorStyle;
    if ("termCursorBlink" in changed) term.options.cursorBlink = all.termCursorBlink;
    if ("termScrollback" in changed) term.options.scrollback = all.termScrollback;
    // A font change re-measures the cell grid, which resizes the PTY.
    if ("fontMono" in changed || "termFontSize" in changed) scheduleFit();
  });
}

function initViewToggle() {
  document.querySelectorAll("#view-toggle button").forEach((btn) => {
    btn.addEventListener("click", () => {
      const name = btn.dataset.view;
      const willOpen = !panelOn(name);
      setPanel(name, willOpen);
      if (willOpen) focusPanel(name);
    });
  });
  // The X at the right end of every pane header — the same close the titlebar
  // toggle performs. CSS hides these when only one panel is left, which is the
  // one case setPanel refuses.
  document.querySelectorAll(".pane-close").forEach((btn) => {
    btn.addEventListener("click", () => setPanel(btn.dataset.pane, false));
  });
  // tree.js / ide.js ask us to bring a panel forward (e.g. open a file).
  window.addEventListener("show-panel", (e) => showPanel(e.detail));
}

/// Follow the active workspace: restore its remembered panel set. A workspace
/// with no entry keeps the current arrangement, minus the editor when it has
/// no remembered file (an empty pane shouldn't tag along); the first emit
/// instead adopts the pre-per-workspace global set as-is (launch restore —
/// restoreLayout already painted it).
function followWorkspacePanels(anchor) {
  const key = anchor?.path ?? "";
  if (key === panelsRoot) return; // re-render (add/remove), not a switch
  const first = panelsRoot === undefined;
  panelsRoot = key;
  let set = getUiState().panelsByRoot?.[key];
  if (set) set = { ...set };
  else {
    set = Object.fromEntries(PANELS.map((p) => [p, panelOn(p)]));
    if (!first && !getUiState().editorFiles?.[key]?.file) set.editor = false;
  }
  if (!PANELS.some((p) => set[p])) set.terminal = true; // never show nothing
  for (const p of PANELS) paintPanel(p, !!set[p]);
  applyLayout();
  // Synchronous, unlike everywhere else: attachTerminal reads term.cols/rows
  // to spawn the PTY, and its onAnchorChange listener runs right after this
  // one — a deferred fit would size the new shell from the old geometry.
  if (panelOn("terminal")) fit.fit();
  window.dispatchEvent(new Event("resize"));
  persistPanels(); // adopts/refreshes this workspace's entry
}

/// Restore the persisted panel layout. The file explorer is exempt — it always
/// starts open (product decision).
function restoreLayout() {
  const panels = getUiState().panels || { terminal: true };
  for (const p of PANELS) paintPanel(p, !!panels[p]);
  if (openPanels().length === 0) paintPanel("terminal", true); // never boot empty
  document.body.dataset.files = "on";
  document.getElementById("files-toggle").classList.add("active");
}

/// Maple Mono NF is the preferred terminal/editor face but isn't bundled, so on
/// a machine without it the app quietly runs on SF Mono. Say so once, on the
/// bell, rather than every launch — the settings modal keeps the hint visible
/// for as long as the font is actually missing.
function nudgeMonoFont() {
  if (!monoFontMissing() || getUiState().monoFontNudged) return;
  saveUiState({ monoFontNudged: true });
  notifyBell(
    null,
    `${MONO_FAMILY} isn't installed`,
    `Install it with: ${MONO_INSTALL_HINT}`,
    () => openSettings(), // the hint, and the font fields, live there
  );
}

async function bootstrap() {
  restoreLayout(); // apply the saved panel on/off flags before anything paints
  initLayout(); // then arrange them: order, sizes, stacking preset (layout.js)
  initViewToggle();
  initSettings(); // gear / cmd+, / native menu item, plus live terminal prefs
  initFind(term, search); // ⌘F bars for the terminal and the chat log
  initKeys({
    showPanel,
    cyclePanel,
    quickOpen: openQuickOpen,
    editorNav,
    openFind,
    clearTerminal: () => term.clear(),
  });
  onAnchorChange(followWorkspacePanels); // panel set follows the active workspace
  initClaudePanel(); // registers its onAnchorChange listener synchronously
  initTitlebar(); // path/branch/bell dropdowns; registers its listener too
  nudgeMonoFont(); // after initTitlebar, so the bell is there to paint into
  initUsage(); // usage rings; polls the plan limits on its own timer
  initTree(); // registers its onAnchorChange listener synchronously
  initEditor(); // registers its onAnchorChange listener; the first emit re-opens the workspace's last file
  initIde(term);
  // Terminal PTY listeners + its onAnchorChange listener must be in place
  // before initAnchors emits, so the first emit drives the initial attach with
  // the loaded active anchor (no race, no double attach).
  await wireTerminal();
  await initAnchors();
}

bootstrap();
