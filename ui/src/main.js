// xterm + addons are vendored (ui/vendor/xterm) and loaded as UMD <script> tags
// in index.html, which register these globals. The CSS is linked there too.
const { Terminal } = window;
const { FitAddon } = window.FitAddon;
const { WebglAddon } = window.WebglAddon;
const { WebLinksAddon } = window.WebLinksAddon;
import { invoke, listen } from "./tauri.js";
import { initClaudePanel } from "./claude.js";
import { initTree } from "./tree.js";
import { initUsage } from "./usage.js";
import { initAnchors, onAnchorChange, activeConn } from "./anchors.js";
import { initTitlebar } from "./titlebar.js";
import { initIde } from "./ide.js";
import { initLayout, applyLayout } from "./layout.js";
import { initEditor, focusEditor } from "./editor.js";
import { getUiState, saveUiState } from "./uistate.js";
import { FONT_MONO, TERM_FONT_SIZE, terminalTheme } from "./theme.js";

// The vendored @font-face Maple Mono NF loads lazily, and canvas text (the
// WebGL glyph atlas) silently falls back to the next family instead of
// triggering a load — so every face must be resolved before the terminal
// measures its cell grid.
try {
  await Promise.all(
    ["", "bold ", "italic ", "bold italic "].map((face) =>
      document.fonts.load(`${face}${TERM_FONT_SIZE}px "Maple Mono NF"`),
    ),
  );
} catch {
  // Font failed to load; xterm falls back to the rest of the stack.
}

const term = new Terminal({
  fontFamily: FONT_MONO,
  fontSize: TERM_FONT_SIZE,
  cursorBlink: true,
  macOptionIsMeta: true,
  scrollback: 10000,
  theme: terminalTheme(),
});

const fit = new FitAddon();
term.loadAddon(fit);
term.loadAddon(new WebLinksAddon());
term.open(document.getElementById("terminal"));
try {
  term.loadAddon(new WebglAddon());
} catch {
  // WebGL unavailable; xterm falls back to the DOM renderer.
}
fit.fit();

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
  new ResizeObserver(() => fit.fit()).observe(document.getElementById("terminal"));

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
  else if (name === "terminal") { fit.fit(); term.focus(); }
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
  if (panelOn("terminal")) fit.fit();
  window.dispatchEvent(new Event("resize"));
  persistPanels();
}

/// Ensure a panel is open (idempotent) and focus it. Used by the tree/IDE when
/// they need the editor front-and-center.
export function showPanel(name) {
  setPanel(name, true);
  focusPanel(name);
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

async function bootstrap() {
  restoreLayout(); // apply the saved panel on/off flags before anything paints
  initLayout(); // then arrange them: order, sizes, stacking preset (layout.js)
  initViewToggle();
  onAnchorChange(followWorkspacePanels); // panel set follows the active workspace
  initClaudePanel(); // registers its onAnchorChange listener synchronously
  initTitlebar(); // path/branch/bell dropdowns; registers its listener too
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
