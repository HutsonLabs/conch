// xterm + addons are vendored (ui/vendor/xterm) and loaded as UMD <script> tags
// in index.html, which register these globals. The CSS is linked there too.
const { Terminal } = window;
const { FitAddon } = window.FitAddon;
const { WebglAddon } = window.WebglAddon;
const { WebLinksAddon } = window.WebLinksAddon;
import { invoke, listen } from "./tauri.js";
import { initClaudePanel } from "./claude.js";
import { initTree } from "./tree.js";
import { initAnchors, onAnchorChange, activeAnchor } from "./anchors.js";
import { initIde } from "./ide.js";
import { initEditor, focusEditor, restoreEditor } from "./editor.js";
import { getUiState, saveUiState } from "./uistate.js";

const term = new Terminal({
  fontFamily: "Maple Mono NF, SF Mono, Menlo, monospace",
  fontSize: 13,
  cursorBlink: true,
  macOptionIsMeta: true,
  scrollback: 10000,
  theme: { background: "#181825" }, // Mocha mantle — matches the pane card (--bg-alt)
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

// Attach the terminal to an anchor's persistent (zmx) shell. Only one terminal
// feeds the single xterm, so we clear it and let zmx rehydrate the target
// anchor's scrollback + running jobs.
async function attachTerminal(anchor, force = false) {
  term.reset();
  try {
    activeGen = await invoke("pty_spawn", {
      anchorId: anchor?.id ?? null,
      cwd: anchor?.path ?? null,
      cols: term.cols,
      rows: term.rows,
      force,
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

  term.onData((data) => invoke("pty_write", { data }));
  term.onResize(({ cols, rows }) => invoke("pty_resize", { cols, rows }));
  new ResizeObserver(() => fit.fit()).observe(document.getElementById("terminal"));

  // Re-attach on anchor switch, then refresh the zmx indicator for the target.
  // A short re-check covers the gap before `zmx attach` registers the session.
  onAnchorChange(async (anchor) => {
    await attachTerminal(anchor);
    refreshZmx(anchor);
    setTimeout(() => refreshZmx(anchor), 700);
  });
}

// --- Panels ---
// Terminal / Editor / Claude are independent toggles: any combination can be
// open at once, and every open panel flexes to share the row beside the
// fixed-width file explorer. All three sessions stay alive regardless of
// visibility. At least one panel is always kept open.
const PANELS = ["terminal", "editor", "claude"];

const panelOn = (name) => document.body.dataset[name] === "on";
const openPanels = () => PANELS.filter(panelOn);

function persistPanels() {
  saveUiState({ panels: Object.fromEntries(PANELS.map((p) => [p, panelOn(p)])) });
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

/// Restore the persisted panel layout. The file explorer is exempt — it always
/// starts open (product decision).
function restoreLayout() {
  const panels = getUiState().panels || { terminal: true };
  for (const p of PANELS) paintPanel(p, !!panels[p]);
  if (openPanels().length === 0) paintPanel("terminal", true); // never boot empty
  document.body.dataset.files = "on";
  document.getElementById("files-toggle").classList.add("active");
}

// --- zmx persistent-session indicator + kill switch ---
async function refreshZmx(anchor) {
  const el = document.getElementById("zmx-indicator");
  if (!el) return;
  const cwd = anchor?.path ?? null;
  if (!cwd) { el.hidden = true; return; }
  try {
    const st = await invoke("zmx_status", { cwd });
    el.hidden = false;
    el.classList.toggle("persistent", !!st.persistent);
    el.querySelector(".zlabel").textContent =
      st.persistent ? "session" : st.available ? "no session" : "shell";
    el.title = st.persistent
      ? "Persistent terminal session — click to kill jobs + scrollback and restart the shell"
      : st.available
      ? "No persistent session yet for this workspace"
      : "Plain shell (zmx unavailable in dev)";
  } catch {
    el.hidden = true;
  }
}

function initZmxIndicator() {
  const el = document.getElementById("zmx-indicator");
  el?.addEventListener("click", async () => {
    if (!el.classList.contains("persistent")) return; // only a kill switch when live
    const anchor = activeAnchor();
    if (!anchor?.path) return;
    const ok = window.confirm(
      "Kill this workspace's terminal session? Running jobs and scrollback will be lost."
    );
    if (!ok) return;
    try {
      await invoke("zmx_kill", { cwd: anchor.path });
    } catch (e) {
      console.error("zmx_kill failed", e);
    }
    await attachTerminal(anchor, true); // force a fresh session, replacing the killed one
    refreshZmx(anchor);
  });
}

// Titlebar status: shell cwd + git branch, polled from the Rust backend.
function initSessionStatus() {
  const pathEl = document.getElementById("status-path");
  const gitEl = document.getElementById("status-git");
  const branchEl = document.getElementById("status-branch");
  async function refresh() {
    try {
      const [cwd, branch] = await invoke("session_info");
      pathEl.textContent = "";
      if (cwd) {
        const b = document.createElement("bdi");
        b.textContent = cwd.replace(/^\/Users\/[^/]+/, "~");
        pathEl.appendChild(b);
      }
      branchEl.textContent = branch ?? "";
      gitEl.style.display = branch ? "flex" : "none";
    } catch {
      // Backend not ready yet; try again next tick.
    }
  }
  refresh();
  setInterval(refresh, 3000);
}

async function bootstrap() {
  restoreLayout(); // apply the saved panel layout before anything paints
  initViewToggle();
  initZmxIndicator();
  initClaudePanel(); // registers its onAnchorChange listener synchronously
  initSessionStatus();
  initTree(); // registers its onAnchorChange listener synchronously
  initEditor();
  restoreEditor(); // re-open the last file (into the editor pane if it's open)
  initIde(term);
  // Terminal PTY listeners + its onAnchorChange listener must be in place
  // before initAnchors emits, so the first emit drives the initial attach with
  // the loaded active anchor (no race, no double attach).
  await wireTerminal();
  await initAnchors();
}

bootstrap();
