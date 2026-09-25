import { invoke, listen } from "./tauri.js";
import { gitWatches, initTree, setFilesSidebar, syncOpenDirs } from "./tree.js";
import { initDnd } from "./dnd.js";
import { initDashboard, focusFleetFilter, openNewAgent } from "./dashboard.js";
import { initNewAgent } from "./newAgent.js";
import { initAnchors, onAnchorChange } from "./anchors.js";
import {
  initTerminals,
  setAnchor as setTerminalAnchor,
  newTab,
  closeActiveTab,
  cycleTab,
  selectTabIndex,
  focusTerminal,
  clearActiveTerm,
  applyTermOptions,
  scheduleFit,
  fitNow,
  activeTerm,
  hasTerminalSelection,
  copyTerminalSelection,
  jumpToPrompt,
  splitActive,
  moveSplitFocus,
  reattachTerminals,
} from "./terminals.js";
import { reattachesTerminals } from "./remoteStatus.js";
import { initNotifications } from "./notify.js";
import { initTitlebar, notifyBell } from "./titlebar.js";
import { initUpdate } from "./update.js";
import { initPairingChip } from "./pairingChip.js";
import { initIde } from "./ide.js";
import { initOpenWith } from "./openWith.js";
import { initLayout, applyLayout, paneOrder } from "./layout.js";
import { initKeys } from "./keys.js";
import { initEditorTerminal } from "./editorTerminalUi.js";
import { initLspStatus } from "./lspStatusUi.js";
import { initLspAutoInstall } from "./lspAutoInstallUi.js";
import { openCmdPalette } from "./cmdPalette.js";
import { openQuickOpen } from "./quickopen.js";
import { openProjectSearch } from "./searchPanel.js";
import { initLinks } from "./links.js";
import { initFind, openFind } from "./find.js";
import {
  initEditor,
  focusEditor,
  editorNav,
  closeActiveEditorTab,
  cycleEditorTab,
  selectEditorTabIndex,
  openTextInEditor,
} from "./editor.js";
import { getUiState, saveUiState } from "./uistate.js";
import {
  settings,
  onSettingsChange,
  expEnabled,
  applyCssSettings,
  termFontPx,
  monoStack,
  uiStack,
  monoFontMissing,
  MONO_FAMILY,
  MONO_INSTALL_HINT,
} from "./settings.js";
import { ensureFontLoaded, loadBundledFonts } from "./fontloader.js";
import { openSettings } from "./settingsModal.js";
import { initRemoteUi } from "./remoteUi.js";
import { maybeOfferTmux } from "./tmuxOfferUi.js";
import { applyTheme, resolveTheme } from "./themes.js";
import { terminalTheme } from "./theme.js";
import { setPressed } from "./a11y.js";
import { initNativeMenuGuard } from "./menu.js";
import { resetTarget, reconnectWorkspace } from "./reset.js";

// The active theme, resolved from preferences: one explicit pick, light or
// dark. The app does not follow the system appearance — a terminal is a
// long-lived window you choose the colors of, and the palette it inherits at
// sunset isn't a preference anyone expressed.
function applyThemeSettings() {
  applyTheme(resolveTheme(settings().theme));
}

// The var()-driven chrome and editor repaint themselves on a theme switch;
// xterm holds concrete colors, so every tab gets its theme object re-derived
// from the freshly painted tokens. Assigning options.theme makes xterm redraw.
window.addEventListener("theme-changed", () => {
  applyTermOptions({ theme: terminalTheme() });
});

// Preferences drive the terminal's font, the theme tokens and the CSS custom
// properties the editor reads, so they must all be painted before xterm
// measures its cell grid and derives its colors.
applyThemeSettings();
applyCssSettings();

// No font is bundled: both stacks name families from the user's own install, and
// WebKit can't see the ones in ~/Library/Fonts unless we load them off disk
// ourselves (fontloader.js). Must finish before the terminal measures its cell
// grid, or it measures the fallback and every column lands in the wrong place.
//
// The server's own bundled faces go first — in browser mode they are usually
// where both stacks resolve (the container has no user font directory), and
// declaring them up front lets ensureFontLoaded short-circuit instead of asking
// the backend for a family it will never find.
await loadBundledFonts();
await Promise.all([ensureFontLoaded(monoStack()), ensureFontLoaded(uiStack())]);

// The terminal pane is a strip of tabs, each with its own xterm and shell
// (terminals.js). Everything terminal-shaped below goes through that module's
// "active tab" accessors rather than a single xterm this file owns.

// --- Panels ---
// Terminal / Editor / Fleet are independent toggles: any combination can be
// open at once; layout.js arranges the open ones (order, sizes, stacking)
// beside the file explorer. All three stay alive regardless of visibility. At
// least one panel is always kept open.
//
// Which panels are open is remembered per workspace (panelsByRoot in uistate,
// keyed by anchor path, "" = no anchor) — switching anchors restores that
// workspace's set, so e.g. an editor closed there stays closed. The global
// `panels` key doubles as the launch snapshot (painted before anchors load)
// and the fallback for workspaces with no entry yet. Layout geometry (order /
// sizes / stacking) stays global — only visibility follows the workspace.
//
// The fleet is the odd one: it spans every workspace, while this set is
// per-workspace. That is not a contradiction to solve — the set records what
// is on screen *here*, not what the panel is *about*, and a fleet left open in
// one workspace and closed in another is exactly as intended as an editor
// would be. dashboard.js polls whenever the pane is visible in the workspace
// you are actually looking at.
//
// PANELS is every pane that exists — DOM identity, stored geometry and the
// switch rotation all at once, matching layout.js.
const PANELS = ["terminal", "editor", "fleet"];

const panelOn = (name) => document.body.dataset[name] === "on";
const openPanels = () => PANELS.filter(panelOn);

let panelsRoot; // active workspace key; undefined until the first anchor emit

/// Save the panel set, global and per-workspace.
function persistPanels() {
  const state = getUiState();
  const set = Object.fromEntries(PANELS.map((p) => [p, panelOn(p)]));
  const patch = { panels: set };
  if (panelsRoot !== undefined) {
    patch.panelsByRoot = {
      ...(state.panelsByRoot || {}),
      [panelsRoot]: set,
    };
  }
  saveUiState(patch);
}

function focusPanel(name) {
  if (name === "editor") focusEditor();
  else if (name === "terminal") focusTerminal();
  // The fleet's caret target is its filter box: the one field in the pane, and
  // the one that makes ⌘3 followed by typing do something useful.
  else if (name === "fleet") focusFleetFilter();
}

// --- Experiments ---
// Panels that exist only while their flag is on (Settings ▸ Experiments). The
// value is the suffix expEnabled() looks up, so the map is the whole
// registration — adding a gated panel is one line here.
const EXPERIMENTAL_PANELS = { fleet: "Fleet" };

const panelAllowed = (name) =>
  !EXPERIMENTAL_PANELS[name] || expEnabled(EXPERIMENTAL_PANELS[name]);

/// Mirror the experiment flags onto <body> as data-exp-*, the way panel
/// visibility is already mirrored. Two readers need them somewhere neither has
/// to import settings.js to reach: the stylesheet (which hides the titlebar's
/// fleet button and the bell) and dashboard.js's pure moreMenuModel, which
/// stays injectable for its tests by taking the flag through panelStates()
/// rather than reading a module global.
function paintExperimentFlags() {
  const ds = document.body.dataset;
  ds.expFleet = expEnabled("Fleet") ? "on" : "off";
  ds.expNotifications = expEnabled("Notifications") ? "on" : "off";
}

/// Turning an experiment off mid-session has to take its surface away with it,
/// or the flag reads as a lie until the next launch. Closing the fleet may mean
/// opening the terminal first — setPanel refuses to close the last panel, and
/// that rule outranks this one.
function followExperiments(changed) {
  // Pairing reaches further than the other two: the daemon's mDNS presence,
  // its peer listener and its liveness poller all follow this flag, and none
  // of them can see localStorage. Told first, before any repaint, so the
  // subsystem is already standing still when the surfaces that read it redraw.
  if ("expPairing" in changed) {
    invoke("pairing_set_enabled", { enabled: changed.expPairing === true }).catch(() => {});
  }
  if (!("expFleet" in changed) && !("expNotifications" in changed) && !("expPairing" in changed)) {
    return;
  }
  paintExperimentFlags();
  if (changed.expFleet === false && panelOn("fleet")) {
    if (openPanels().length === 1) setPanel("terminal", true);
    setPanel("fleet", false);
  }
}

/// Reflect a panel's on/off state in the DOM. The More… menu reads the body
/// flags when it opens, so there is no button state to keep in step.
///
/// A panel whose module has work to start and stop with its visibility — the
/// fleet's poll timer — hears about it here, on the transition only. This is
/// the single place the flag is written, so every path (a toggle, a workspace
/// switch, launch restore) reports through it and none of them can forget.
function paintPanel(name, on) {
  // An experiment that is off has no panel, whatever the caller believed. This
  // is the one place the body flag is written, so gating here covers every
  // route in at once — launch restore, a workspace switch, ⌘3, the More… row,
  // the titlebar button — instead of leaving one of them as the door that was
  // forgotten.
  if (on && !panelAllowed(name)) on = false;
  const next = on ? "on" : "off";
  if (document.body.dataset[name] === next) return;
  document.body.dataset[name] = next;
  window.dispatchEvent(new CustomEvent("panel-visibility", { detail: { name, on } }));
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

// --- Tab shortcuts ---
// ⌘T / ⌘⇧W / ⌃⇥ / ⌘⌥n act on the panel the caret is in. With focus outside the
// panes — the sidebar, the titlebar — the terminal is the sensible default,
// which is also where these keys used to go.
//
// "New tab" means whatever filling a fresh one means in that pane: a new
// shell, a file picker, and — in the fleet — a new agent, which is the same
// verb one level up. The fleet is the one panel that isn't a tab strip, so it
// binds `open` and nothing else: it has host chips and view modes, not tabs,
// and a cycle key that silently did nothing would be worse than an unbound
// one. Every lookup below is optional for exactly that reason.

const TAB_ACTIONS = {
  terminal: { open: newTab, close: closeActiveTab, cycle: cycleTab, select: selectTabIndex },
  editor: {
    open: openQuickOpen,
    close: closeActiveEditorTab,
    cycle: cycleEditorTab,
    select: selectEditorTabIndex,
  },
  fleet: { open: openNewAgent },
};

function focusedPane() {
  const at = document.activeElement;
  return PANELS.find((p) => document.getElementById(`${p}-pane`)?.contains(at)) ?? "terminal";
}

/// Run a tab action on the focused panel, bringing it on screen first —
/// switching tabs inside a panel that isn't visible would look like nothing
/// happened.
function tabAction(kind, arg) {
  const name = focusedPane();
  setPanel(name, true);
  TAB_ACTIONS[name]?.[kind]?.(arg);
}

/// ⌘R — restart whatever the caret is in. The file sidebar isn't one of the
/// panes but is a surface that goes stale (most of all on a remote workspace,
/// where nothing watches it), so it gets the key when focus is inside it.
/// Everywhere else falls through to focusedPane's terminal default, which is
/// where an unaimed "restart this" almost always means.
function resetFocused() {
  const at = document.activeElement;
  const inSidebar = document.getElementById("sidebar").contains(at);
  return resetTarget(inSidebar ? "files" : focusedPane());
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
    // The theme pick: re-resolve and repaint. applyTheme fires
    // "theme-changed", which carries the xterm refresh above.
    if ("theme" in changed) applyThemeSettings();
    if ("fontMono" in changed || "fontUi" in changed || "editorFontSize" in changed) {
      applyCssSettings();
    }
    // A newly named family may be one WebKit can't see on its own, so load it
    // before anything measures with it. The chrome needs no follow-up — CSS
    // repaints itself once the faces land.
    if ("fontUi" in changed) ensureFontLoaded(uiStack());
    // Terminal preferences apply to every tab, not just the visible one.
    if ("fontMono" in changed) {
      await ensureFontLoaded(monoStack());
      applyTermOptions({ fontFamily: monoStack() });
    }
    // The app scale is CSS for the chrome but a concrete px number for xterm,
    // so a uiScale change touches both.
    if ("uiScale" in changed) applyCssSettings();
    if ("termFontSize" in changed || "uiScale" in changed)
      applyTermOptions({ fontSize: termFontPx() });
    if ("termCursorStyle" in changed) applyTermOptions({ cursorStyle: all.termCursorStyle });
    if ("termCursorBlink" in changed) applyTermOptions({ cursorBlink: all.termCursorBlink });
    if ("termScrollback" in changed) applyTermOptions({ scrollback: all.termScrollback });
    // A font or scale change re-measures the cell grid, which resizes the PTY.
    if ("fontMono" in changed || "termFontSize" in changed || "uiScale" in changed) scheduleFit();
    followExperiments(changed);
  });
}

function initPanelChrome() {
  // The X at the right end of every pane header — the same close the More…
  // menu's panel rows perform. CSS hides these when only one panel is left,
  // which is the one case setPanel refuses.
  //
  // Delegated from #panes rather than bound per button: the fleet's X is built
  // by dashboard.js when its bar is first rendered, which is after this runs,
  // so a querySelectorAll pass here would wire the terminal and editor and
  // silently leave the fleet's X dead.
  document.getElementById("panes")?.addEventListener("click", (e) => {
    const btn = e.target?.closest?.(".pane-close");
    if (btn?.dataset?.pane) setPanel(btn.dataset.pane, false);
  });
  // tree.js / ide.js ask us to bring a panel forward (e.g. open a file).
  window.addEventListener("show-panel", (e) => showPanel(e.detail));
  // ⌘⇧D, the titlebar's fleet button and the More… row are aliases onto the
  // fleet panel, and an alias for a panel has to be able to put it away again.
  window.addEventListener("toggle-panel", (e) => {
    const name = e.detail;
    if (!PANELS.includes(name)) return;
    if (panelOn(name)) setPanel(name, false);
    else showPanel(name);
  });
  // The editor's + button: its "new tab" is a file picker. Routed as an event
  // because quickopen.js imports editor.js, so editor.js can't import it back.
  window.addEventListener("quick-open", () => openQuickOpen());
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
  const fromNoProject = panelsRoot === "";
  panelsRoot = key;
  // "No project" is terminal-only by definition: there is no root for the file
  // tree to list and no project file for the editor to reopen, so the sidebar
  // closes and the terminal is left on its own rather than framed by two panes
  // with nothing in them. Not remembered per-root like the cases below — this
  // one *is* the state, every time it is chosen.
  if (!anchor) {
    setFilesSidebar(false);
    for (const p of PANELS) paintPanel(p, p === "terminal");
    applyLayout();
    fitNow();
    window.dispatchEvent(new Event("resize"));
    persistPanels();
    return;
  }
  // Coming back out of "No project": undo the close it did. Any other switch
  // leaves the sidebar as the user left it — ⌘B is theirs, not the router's.
  if (fromNoProject) setFilesSidebar(true);
  let set = getUiState().panelsByRoot?.[key];
  if (set) set = { ...set };
  else {
    set = Object.fromEntries(PANELS.map((p) => [p, panelOn(p)]));
    if (!first && !getUiState().editorFiles?.[key]?.file) set.editor = false;
  }
  if (!PANELS.some((p) => set[p])) set.terminal = true; // never show nothing
  for (const p of PANELS) paintPanel(p, !!set[p]);
  applyLayout();
  // Synchronous, unlike everywhere else: terminals.js spawns from the active
  // tab's cols/rows, and its onAnchorChange listener runs right after this one
  // — a deferred fit would size the new shell from the old geometry.
  if (panelOn("terminal")) fitNow();
  window.dispatchEvent(new Event("resize"));
  persistPanels(); // adopts/refreshes this workspace's entry
}

/// Restore the persisted panel layout. The file explorer is exempt — it always
/// starts open (product decision).
function restoreLayout() {
  const saved = getUiState().panels || { terminal: true };
  for (const p of PANELS) paintPanel(p, !!saved[p]);
  if (openPanels().length === 0) paintPanel("terminal", true); // never boot empty
  document.body.dataset.files = "on";
  const files = document.getElementById("files-toggle");
  files.classList.add("active");
  setPressed(files, true);
}

/// Maple Mono NF is the preferred terminal/editor face but isn't bundled, so on
/// a machine without it the app quietly runs on SF Mono. Say so once, on the
/// bell, rather than every launch — the settings modal keeps the hint visible
/// for as long as the font is actually missing.
function nudgeMonoFont() {
  if (!monoFontMissing() || getUiState().monoFontNudged) return;
  saveUiState({ monoFontNudged: true });
  notifyBell(
    `${MONO_FAMILY} isn't installed`,
    `Install it with: ${MONO_INSTALL_HINT}`,
    () => openSettings("appearance"), // the hint, and the font fields, live there
  );
}

async function bootstrap() {
  // First, and awaited: a webview reload leaves the backend holding the whole
  // previous run — shells no xterm will ever show again, agent readers
  // streaming to a page that no longer exists. This page owns none of them.
  // Awaited because terminal ids restart at t1 with the page, so a reap that
  // landed after the first spawn would kill the tab we had just opened.
  await invoke("reap_orphans").catch(() => {});
  // Async anchor listeners (setAnchor and friends) fail silently otherwise —
  // a swallowed throw there is how a workspace switch half-happens.
  window.addEventListener("unhandledrejection", (e) =>
    console.error("unhandled rejection", e.reason),
  );
  initNativeMenuGuard(); // keep the webview's Reload out of every right-click
  initLinks(); // delegated <a> handler — every panel's links open externally
  paintExperimentFlags(); // before restoreLayout: it asks paintPanel, which asks these
  restoreLayout(); // apply the saved panel on/off flags before anything paints
  initLayout(); // then arrange them: order, sizes, stacking preset (layout.js)
  initPanelChrome();
  initSettings(); // gear / cmd+, / native menu item, plus live terminal prefs
  initTerminals(); // tab strip + xterm stack; the first tab waits for the anchor
  initFind(); // ⌘F bar for the terminal
  initKeys({
    showPanel,
    cyclePanel,
    quickOpen: openQuickOpen,
    projectSearch: openProjectSearch,
    editorNav,
    openFind,
    clearTerminal: clearActiveTerm,
    termHasSelection: hasTerminalSelection,
    termCopy: copyTerminalSelection,
    jumpPrompt: jumpToPrompt,
    // ⌘⇧H — the command history palette. Bring the terminal forward first:
    // re-running lands in a shell, and watching it run is the point.
    commandHistory: () => {
      setPanel("terminal", true);
      openCmdPalette();
    },
    // ⌘D / ⌘⇧D — split the focused terminal. Bring the pane on screen first;
    // splitting a hidden terminal would look like nothing happened.
    splitTerminal: (dir) => {
      setPanel("terminal", true);
      splitActive(dir);
    },
    splitFocusMove: moveSplitFocus,
    newTab: () => tabAction("open"),
    closeTab: () => tabAction("close"),
    cycleTab: (dir) => tabAction("cycle", dir),
    selectTab: (n) => tabAction("select", n),
    resetFocused,
    reconnect: reconnectWorkspace,
  });
  // The workspace menu's "Reconnect workspace" row (anchors.js sends this
  // rather than importing the restarts, which all import it back).
  window.addEventListener("reconnect-workspace", () => reconnectWorkspace());
  initEditorTerminal(); // ⌃⏎ / ⌘⇧C / ⌘⇧E — after initKeys, so the table sees them first
  onAnchorChange(followWorkspacePanels); // panel set follows the active workspace
  initTitlebar(); // path/branch/bell dropdowns; registers its listener too
  // hut-server workspaces: the remote:// events, the incident card and its
  // remedies. Before initAnchors, so the first emit hydrates the workspace.
  initRemoteUi({
    openTerminal: () => {
      setPanel("terminal", true);
      tabAction("open");
    },
    openSettings,
    showText: openTextInEditor,
    reattachTerminals: (key) => reattachTerminals((conn) => reattachesTerminals(key, conn)),
    serverDir: () => settings().remoteServerDir,
    onServerDirChange: (fn) => onSettingsChange((changed) => {
      if ("remoteServerDir" in changed) fn();
    }),
    relistTree: syncOpenDirs,
    gitWatches,
  });
  initDashboard(); // wires #dashboard-btn / #more-btn; ⌘⇧D works even without this
  initNewAgent(); // claims the dashboard's new-agent-open contract (E10)
  initUpdate(); // update pill left of ⌘P; a no-op in the browser
  initPairingChip(); // "N devices found" pill beside it, opening Settings ▸ Pairing
  nudgeMonoFont(); // after initTitlebar, so the bell is there to paint into
  initNotifications(); // OS banners + the unattended agents' announce feed
  initTree(); // registers its onAnchorChange listener synchronously
  initDnd(); // tree-row drags + Finder drops; needs the tree's DOM in place
  initEditor(); // registers its onAnchorChange listener; the first emit re-opens the workspace's last file
  initLspStatus(); // the status bar's language-server chip; follows the editor's lsp-file events
  initLspAutoInstall(); // installs a workspace's missing servers on open; its onAnchorChange listener must precede initAnchors' first emit
  initIde(activeTerm);
  // The terminal's onAnchorChange listener must be registered before
  // initAnchors emits, so the first emit opens the first tab in the loaded
  // active anchor (no race, no double spawn). It runs after
  // followWorkspacePanels, whose synchronous fit gives the new shell the right
  // geometry to spawn into.
  onAnchorChange(setTerminalAnchor);
  await initAnchors();
  // Last: a file waiting from Finder / `th <path>` anchors its own workspace,
  // which must override — not race — the active anchor initAnchors just
  // restored.
  initOpenWith();
  // No tmux, no persistent shells — say so once, with the install line, now
  // that the first workspace is on screen to install it into. Not awaited:
  // the offer is a dialog, and boot has nothing left that needs its answer.
  maybeOfferTmux();
  // A device on the network can open a pairing prompt on this machine, and it
  // is only ever opened while a user here has explicitly allowed it. Subscribed
  // last, and unconditionally: the prompt has to be able to appear no matter
  // which surface the user is looking at, since the person at the *other*
  // keyboard is standing there waiting to compare six words.
  // Experiment-gated: with pairing off nothing can dial us (the daemon binds
  // no peer port), so there is no offer to answer and no reason to load the
  // wizard's graph.
  if (expEnabled("Pairing")) {
    import("./peerPair.js").then((m) => m.watchPeerOffers(listen)).catch(() => {});
  }
  // The daemon cannot read localStorage, so the flag is mirrored to it — once
  // here, and on every change below. Without this a fresh install would keep
  // whatever the marker file last said instead of what the checkbox shows.
  invoke("pairing_set_enabled", { enabled: expEnabled("Pairing") }).catch(() => {});
}

bootstrap();
