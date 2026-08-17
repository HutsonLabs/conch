// The fleet dashboard panel (E9): every agent on every known host, one pane
// (mockups: docs/mockups/agentic-os/06-dashboard.html, 07-dashboard-list.html;
// titlebar delta: shell.html). Opened from the titlebar's dedicated dashboard
// button or ⌘⇧D — the dashboard spans every workspace, so it is NOT one of the
// per-workspace panels (terminal / editor / claude): it opens OVER them,
// leaving their on/off set untouched, and closing it restores exactly the
// arrangement that was on screen before.
//
// Data is `fleet_list` — the Rust fan-out across this machine, every paired
// peer, and every live pooled SSH connection — polled lightly while the panel
// is visible and read entirely from the agent dirs (~/.term-hut/agents): the
// footer says so, and nothing here attaches.
//
// index.html is coordinator-owned. The pane mount (#dashboard-pane), the
// titlebar dashboard button (#dashboard-btn) and the ellipsis More… button
// (#more-btn) are applied at integration time; this module tolerates their
// absence (it creates its own pane mount) so ⌘⇧D works either way. Styles
// ride along in an injected module stylesheet (the agentContextCard.js
// precedent), reusing the shipped agent-cards.css for everything card-shaped.
import { invoke } from "./tauri.js";
import { div, el } from "./dom.js";
import { toast } from "./toast.js";

// The data leg, seamed like fleetPalette.js: bun's suite shares one module
// registry, so tests inject their own invoke instead of fighting over the
// tauri.js stub. Every backend call in this module goes through `call`.
let call = (cmd, args) => invoke(cmd, args);
export function _setInvokeForTest(fn) {
  call = fn;
}

/// How often the visible dashboard re-reads the fleet. Each tick is one
/// fleet_list, served per-host from the backend's snapshot cache.
export const POLL_MS = 4000;

// Footer hints — exact copy from the spec (issue #50 / 06-dashboard.html).
export const FOOT_HINTS = [
  ["↵", "open workspace"],
  ["n", "new session"],
  ["click", "card details"],
  ["⌘⇧A", "palette"],
];
export const FOOT_NOTE_PRE = "status from ";
export const FOOT_NOTE_PATH = "~/.term-hut/agents";
export const FOOT_NOTE_POST = " — no attach needed";
export const FOOT_NOTE = FOOT_NOTE_PRE + FOOT_NOTE_PATH + FOOT_NOTE_POST;

// The workspace panels main.js owns. The dashboard opens over them; a
// show-panel for any of them closes the dashboard again.
const PANELS = ["terminal", "editor", "claude"];

// --- module state ------------------------------------------------------------

let pane = null; // the #dashboard-pane section, once ensured
let contentEl = null; // .dash-grid / .dash-list host inside .dash-scroll
let wired = false; // window listeners registered once
let pollTimer = null;
let seq = 0; // fetch generation — a slow reply can't overwrite a fast one

let fleet = { hosts: [], agents: [] };

export const dashboardOpen = () => document.body?.dataset?.dashboard === "on";

// --- the ellipsis (More…) menu ----------------------------------------------
// Panel switching and the app actions fold in here per shell.html: a panels
// section (Terminal ⌘1 / Editor ⌘2 / Claude ⌘3 / Fleet dashboard ⌘⇧D) and an
// app section (Settings… ⌘, / About term.hut). The model is pure — the
// coordinator (or a test) can render its own surface from it — and this
// module also ships the default popover renderer for the titlebar button.

/// Which panels are on screen right now, straight from the body flags
/// main.js paints. Injectable for tests and for callers with their own state.
export function panelStates() {
  const ds = document.body?.dataset ?? {};
  return {
    terminal: ds.terminal === "on",
    editor: ds.editor === "on",
    claude: ds.claude === "on",
    dashboard: ds.dashboard === "on",
  };
}

/// The menu as data: sections of { label, kbd?, action, checked? }.
export function moreMenuModel(state = panelStates()) {
  return [
    {
      title: "panels",
      items: [
        { label: "Terminal", kbd: "⌘1", action: "panel:terminal", checked: !!state.terminal },
        { label: "Editor", kbd: "⌘2", action: "panel:editor", checked: !!state.editor },
        { label: "Claude", kbd: "⌘3", action: "panel:claude", checked: !!state.claude },
        { label: "Fleet dashboard", kbd: "⌘⇧D", action: "dashboard", checked: !!state.dashboard },
      ],
    },
    {
      title: "app",
      items: [
        { label: "Settings…", kbd: "⌘,", action: "settings" },
        { label: "About term.hut", action: "about" },
      ],
    },
  ];
}

/// Run one menu action. Panel rows go through the same "show-panel" event the
/// tree and IDE use (main.js listens), which also closes the dashboard;
/// settings rides the titlebar gear so the modal keeps its one entry point.
export function runMenuAction(action) {
  if (action.startsWith("panel:")) {
    window.dispatchEvent(new CustomEvent("show-panel", { detail: action.slice(6) }));
    return;
  }
  if (action === "dashboard") {
    toggleDashboard();
    return;
  }
  if (action === "settings") {
    const btn = document.getElementById("settings-btn");
    if (btn) btn.click();
    else toast("settings are unavailable here", "info");
    return;
  }
  if (action === "about") {
    const v = window.__TAURI__?.app?.getVersion?.();
    Promise.resolve(v)
      .then((ver) => toast(ver ? `term.hut ${ver}` : "term.hut", "info"))
      .catch(() => toast("term.hut", "info"));
  }
}

let menuEl = null; // non-null exactly while the More… menu is open

export function closeMoreMenu() {
  menuEl?.remove();
  menuEl = null;
}

/// Build the popover from the model. Pure DOM — positioning and dismissal
/// belong to toggleMoreMenu.
export function renderMoreMenu(model = moreMenuModel(), onAction = runMenuAction) {
  const pop = div("pop dash-menu");
  for (const sect of model) {
    pop.appendChild(div("pop-sect", sect.title));
    for (const it of sect.items) {
      const row = div("pop-row");
      row.appendChild(el("span", "lbl", it.label));
      if (it.checked) row.appendChild(el("span", "ck", "✓"));
      if (it.kbd) row.appendChild(el("kbd", null, it.kbd));
      row.addEventListener("click", () => {
        closeMoreMenu();
        onAction(it.action);
      });
      pop.appendChild(row);
    }
  }
  return pop;
}

/// Toggle the menu under its titlebar button (right-aligned, the bell-menu
/// convention). A click anywhere else closes it.
export function toggleMoreMenu(anchorBtn) {
  if (menuEl) {
    closeMoreMenu();
    return;
  }
  ensureStyles();
  menuEl = renderMoreMenu();
  document.body.appendChild(menuEl);
  const r = anchorBtn?.getBoundingClientRect?.();
  if (r) {
    const mw = menuEl.getBoundingClientRect?.()?.width || 220;
    menuEl.style.left = Math.max(6, Math.min(r.right - mw, window.innerWidth - mw - 6)) + "px";
    menuEl.style.top = r.bottom + 6 + "px";
  }
  const dismiss = (e) => {
    if (anchorBtn && (e.target === anchorBtn || anchorBtn.contains?.(e.target))) return;
    if (menuEl && !menuEl.contains?.(e.target)) closeMoreMenu();
    if (!menuEl) window.removeEventListener("mousedown", dismiss, true);
  };
  window.addEventListener("mousedown", dismiss, true);
}

// --- the pane ----------------------------------------------------------------

function footRow() {
  const foot = div("dash-foot");
  for (const [k, label] of FOOT_HINTS) {
    const s = el("span");
    s.appendChild(el("b", null, k));
    s.append(` ${label}`);
    foot.appendChild(s);
  }
  const note = el("span", "df-note");
  note.append(FOOT_NOTE_PRE);
  note.appendChild(el("b", null, FOOT_NOTE_PATH));
  note.append(FOOT_NOTE_POST);
  foot.appendChild(note);
  return foot;
}

/// Find or create the pane mount, and build the .dash scaffolding into it
/// once. index.html's coordinator-applied `<section id="dashboard-pane">`
/// wins when present; without it the section is created next to the other
/// panes so the module works before integration (and under tests).
function ensurePane() {
  if (pane) return pane;
  ensureStyles();
  pane = document.getElementById("dashboard-pane");
  if (!pane) {
    pane = document.createElement("section");
    pane.id = "dashboard-pane";
    pane.setAttribute("aria-label", "Fleet dashboard");
    (document.getElementById("panes") ?? document.body).appendChild(pane);
  }
  const dash = div("dash");
  dash.appendChild(buildBar());
  const scroll = div("dash-scroll");
  contentEl = div("dash-grid");
  scroll.appendChild(contentEl);
  dash.appendChild(scroll);
  dash.appendChild(footRow());
  pane.appendChild(dash);
  return pane;
}

// Stage hook: the toolbar lands with #51. Kept as a builder so the bar owns
// its own DOM and state.
function buildBar() {
  return div("dash-bar");
}

// Render the current fleet into the pane. Filled in by #52 (grid + list); the
// shell keeps it a no-op so the pane, toggle and menu stand on their own.
function render() {}

// --- data --------------------------------------------------------------------

/// One fleet_list round trip; keeps the last good answer on failure. Public
/// so verbs can force a refresh right after acting.
export async function refreshDashboard() {
  const gen = ++seq;
  const data = await call("fleet_list", {}).catch(() => null);
  if (gen !== seq || !dashboardOpen()) return;
  if (data) fleet = data;
  render();
}

// --- open / close ------------------------------------------------------------

function paintButton(on) {
  const btn = document.getElementById("dashboard-btn");
  if (!btn) return;
  btn.classList.toggle("active", on);
  btn.setAttribute("aria-pressed", on ? "true" : "false");
}

export function openDashboard() {
  ensureWired();
  ensurePane();
  if (dashboardOpen()) return;
  document.body.dataset.dashboard = "on";
  paintButton(true);
  refreshDashboard();
  if (!pollTimer) pollTimer = setInterval(refreshDashboard, POLL_MS);
}

export function closeDashboard() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  seq++; // orphan any in-flight fetch
  if (!dashboardOpen()) return;
  document.body.dataset.dashboard = "off";
  paintButton(false);
}

/// ⌘⇧D, the titlebar button, and the menu row all land here.
export function toggleDashboard() {
  dashboardOpen() ? closeDashboard() : openDashboard();
}

/// Window listeners, once: surfacing any workspace panel (the tree opening a
/// file, the palette attaching a conversation) dismisses the dashboard —
/// it covers those panels, and "show me the editor" means see it.
function ensureWired() {
  if (wired) return;
  wired = true;
  window.addEventListener("show-panel", (e) => {
    if (PANELS.includes(e.detail)) closeDashboard();
    else if (e.detail === "dashboard") openDashboard();
  });
}

/// Coordinator entry point (main.js bootstrap): wire the titlebar buttons.
/// Idempotent, and optional — ⌘⇧D self-initializes through toggleDashboard.
export function initDashboard() {
  ensureWired();
  const dashBtn = document.getElementById("dashboard-btn");
  dashBtn?.addEventListener("click", () => toggleDashboard());
  const moreBtn = document.getElementById("more-btn");
  moreBtn?.addEventListener("click", (e) => {
    e.stopPropagation?.();
    toggleMoreMenu(moreBtn);
  });
  paintButton(dashboardOpen());
}

// --- styles ------------------------------------------------------------------
// index.html is coordinator-owned, so the dashboard chrome rides along here
// (the agentContextCard.js precedent). Cards, rows, chips, rings, tooltips
// and the details overlay all come from the shipped agent-cards.css; the
// .hk drawer and .st-pop session-tree skins are already in index.html. This
// block adds only the pane scaffolding (mockup 06/07), the cover rules that
// float the dashboard over the workspace panels, and the More… popover.
const CSS = `
/* the pane: a mantle card like the other panes, shown over them */
#dashboard-pane{min-width:0;min-height:0;position:relative;display:none;
  flex-direction:column;background:var(--bg-alt);border-radius:1rem;
  box-sizing:border-box;overflow:hidden}
body[data-dashboard="on"] #dashboard-pane{display:flex;flex:1}
/* the dashboard spans every workspace, so this one's panels and file tree
   step aside while it is up (their on/off flags are untouched) */
body[data-dashboard="on"] #panes{display:flex}
body[data-dashboard="on"] #panes > *:not(#dashboard-pane){display:none !important}
body[data-dashboard="on"] #sidebar,
body[data-dashboard="on"] #sidebar-gutter{display:none !important}

.dash{flex:1;display:flex;flex-direction:column;min-height:0}
.dash-bar{flex:none;display:flex;align-items:center;gap:0.4375rem;
  padding:0.625rem 0.75rem 0.5625rem}
.dash-scroll{flex:1;min-height:0;overflow-y:auto;padding:0.125rem 0.75rem 0.75rem}
.dash-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(20.5rem,1fr));gap:0.625rem}
.dash-foot{flex:none;display:flex;gap:1rem;padding:0.4375rem 0.875rem;
  border-top:1px solid var(--border);font-size:0.625rem;color:var(--ctp-overlay1)}
.dash-foot b{color:var(--ctp-overlay2);font-weight:500}
.dash-foot .df-note{margin-left:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* the More… popover (shell.html's ellipsis menu) */
.dash-menu{position:fixed;z-index:40;width:13.75rem;padding-bottom:0.375rem;
  background:var(--bg-alt);border:1px solid var(--border);border-radius:0.75rem;
  overflow:hidden;box-shadow:0 0.75rem 2rem hsla(240,21%,4%,0.5)}
.dash-menu .pop-sect{display:flex;align-items:center;gap:0.375rem;
  padding:0.5625rem 0.875rem 0.125rem;font-size:0.625rem;letter-spacing:0.04em;
  text-transform:uppercase;color:var(--ctp-overlay2)}
.dash-menu .pop-row{display:flex;align-items:center;gap:0.5rem;
  padding:0.3125rem 0.625rem;margin:0 0.25rem;border-radius:0.375rem;cursor:default}
.dash-menu .pop-row:hover{background:var(--surface)}
.dash-menu .pop-row .lbl{flex:1;font-size:0.75rem;color:var(--text)}
.dash-menu .pop-row .ck{color:var(--green);font-size:0.6875rem}
.dash-menu kbd{font-family:var(--font-mono);font-size:0.625rem;
  border:1px solid var(--border);border-radius:0.25rem;padding:0 0.25rem;
  color:var(--subtext)}
`;

function ensureStyles() {
  if (document.getElementById?.("dashboard-style")) return;
  const s = document.createElement("style");
  s.id = "dashboard-style";
  s.textContent = CSS;
  document.head.appendChild(s);
}
