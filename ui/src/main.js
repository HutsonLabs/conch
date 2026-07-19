// xterm + addons are vendored (ui/vendor/xterm) and loaded as UMD <script> tags
// in index.html, which register these globals. The CSS is linked there too.
const { Terminal } = window;
const { FitAddon } = window.FitAddon;
const { WebglAddon } = window.WebglAddon;
const { WebLinksAddon } = window.WebLinksAddon;
import { invoke, listen } from "./tauri.js";
import { initClaudePanel } from "./claude.js";
import { initTree } from "./tree.js";
import { initAnchors, onAnchorChange } from "./anchors.js";
import { initIde } from "./ide.js";
import { initEditor, focusEditor } from "./editor.js";

const term = new Terminal({
  fontFamily: "Maple Mono NF, SF Mono, Menlo, monospace",
  fontSize: 13,
  cursorBlink: true,
  macOptionIsMeta: true,
  scrollback: 10000,
  theme: { background: "#1e1e2e" },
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
async function attachTerminal(anchor) {
  term.reset();
  try {
    activeGen = await invoke("pty_spawn", {
      anchorId: anchor?.id ?? null,
      cwd: anchor?.path ?? null,
      cols: term.cols,
      rows: term.rows,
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

  onAnchorChange(attachTerminal);
}

// View toggle: Terminal / Split / Claude. The terminal session stays alive
// in every view; only visibility changes.
function initViewToggle() {
  const buttons = document.querySelectorAll("#view-toggle button");
  buttons.forEach((btn) => {
    btn.addEventListener("click", () => {
      document.body.dataset.view = btn.dataset.view;
      buttons.forEach((b) => b.classList.toggle("active", b === btn));
      if (btn.dataset.view === "claude") {
        document.getElementById("chat-input").focus();
      } else if (btn.dataset.view === "editor") {
        focusEditor();
      } else {
        fit.fit();
        term.focus();
      }
    });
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
  initViewToggle();
  initClaudePanel(); // registers its onAnchorChange listener synchronously
  initSessionStatus();
  initTree(); // registers its onAnchorChange listener synchronously
  initEditor();
  initIde(term);
  // Terminal PTY listeners + its onAnchorChange listener must be in place
  // before initAnchors emits, so the first emit drives the initial attach with
  // the loaded active anchor (no race, no double attach).
  await wireTerminal();
  await initAnchors();
}

bootstrap();
