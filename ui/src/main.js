import { invoke, listen, forThisWindow, inApp, ownLabel } from "./tauri.js";
import { gitWatches, initTree, setFilesSidebar, syncOpenDirs } from "./tree.js";
import { initDnd } from "./dnd.js";
import { initNewAgent } from "./newAgent.js";
import { activeConn, allAnchors, anchorsSnapshot, initAnchors, localLabel, onAnchorChange, placeLabel, setThisMacReady } from "./anchors.js";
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
  clearTermAtlases,
  scheduleFit,
  fitNow,
  activeTerm,
  hasTerminalSelection,
  copyTerminalSelection,
  jumpToPrompt,
  selectBlock,
  blockTarget,
  blockAction,
  toggleSecureInput,
  secureInputAvailable,
  copyCursorLineLink,
  focusedShell,
  ensureTab,
  snapshotAll,
} from "./terminals.js";
import { initTitlebar } from "./titlebar.js";
import { initTopbar } from "./topbar.js";
import { initNotifications } from "./notifyUi.js";
import { initUpdate } from "./update.js";
import { initIde } from "./ide.js";
import { initOpenWith } from "./openWith.js";
import { initSpacesLink } from "./spacesLinkUi.js";
import { initLayout, applyLayout, paneOrder } from "./layout.js";
import {
  initPanels, panelsEnabled, enginesChanged, showKind, focusedKind, newShellInFocused, newShellInNewPanel,
  closeFocusedTab, cycleFocusedTab, selectFocusedTab, cyclePanelFocus, moveFocusedTab, newShellBeside,
  focusPanelToward,
} from "./panels.js";
import { initStartScreen, focusStartScreen } from "./startScreen.js";
import { ensureThisMac, thisMacLinked, thisMacStatus } from "./thisMacSheet.js";
import { thisMacHome } from "./thisMac.js";
import { welcomeDue } from "./startScreenModel.js";
import { initTermA11y } from "./termA11y.js";
import { initAgentAnnounce } from "./agentAnnounce.js";
import { onAgentCards } from "./agentStore.js";
import { initKeys } from "./keys.js";
import { initConfig } from "./configSync.js";
import { initEditorTerminal } from "./editorTerminalUi.js";
import { initRunGutter } from "./runGutterUi.js";
import { initLspStatus } from "./lspStatusUi.js";
import { initLspAutoInstall } from "./lspAutoInstallUi.js";
import { openCmdPalette } from "./cmdPalette.js";
import { openTermAsk } from "./termAskUi.js";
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
  flushEditors,
  unsavedLocalTabs,
  saveTabsForQuit,
} from "./editor.js";
import { initQuitFlush } from "./quitFlush.js";
import { choiceDialog } from "./toast.js";
import { snapshotsSettled } from "./shellPersist.js";
import { getUiState, saveUiState } from "./uistate.js";
import {
  settings,
  setSettings,
  getSetting,
  onSettingsChange,
  applyCssSettings,
  applyGlass,
  newInstall,
  termFontPx,
  monoStack,
  uiStack,
} from "./settings.js";
import { ensureFontLoaded, loadBundledFonts, onFontFacesLoaded } from "./fontloader.js";
import { openSettings } from "./settingsModal.js";
import { initRemoteUi, remoteStatus } from "./remoteUi.js";
import { syncShellIntegration } from "./shellIntegration.js";
import { initQuickTerminal } from "./quickSync.js";
import { initClaudeSkin } from "./claudeSkin.js";
import { setModHostSource } from "./claudeMods.js";
import { serverGroups } from "./servers.js";
import { initAppIcon } from "./appIconSync.js";
import { applyTheme, resolveTheme, loadCatalog } from "./themes.js";
import { initOmarchyTheme } from "./omarchyTheme.js";
import { terminalTheme } from "./theme.js";
import { announce, setPressed } from "./a11y.js";
import { initNativeMenuGuard } from "./menu.js";
import { resetTarget, reconnectWorkspace } from "./reset.js";
import { initPorts } from "./portsUi.js";
import { initSessionsPanel } from "./shellSessionsUi.js";
import { initTerminalSearch } from "./termSearchUi.js";
import { isCompact, isMobile, isPhone, isIpad, onMac, hasLocalMachine, hasDesktopShell } from "./platform.js";
import { initHangWatch } from "./hangWatch.js";
import { initAutoFetch } from "./autoFetchUi.js";
import { initAutoLand } from "./autoLandUi.js";
import { initShellAgents } from "./shellAgents.js";

// The phone layout (html.mobile, mobileUi.js), once it is up: it owns which
// pane is on screen, so the panel calls below hand it their wishes.
let mobile = null;

// The active theme, resolved from preferences: one explicit pick, light or
// dark. The app does not follow the system appearance — a terminal is a
// long-lived window you choose the colors of, and the palette it inherits at
// sunset isn't a preference anyone expressed.
function applyThemeSettings() {
  applyTheme(resolveTheme(settings().theme, settings().themeSource));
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
applyGlass();
// Omarchy's desktop palette, followed live (Linux; nothing elsewhere).
if (document.documentElement.classList.contains("round")) initOmarchyTheme({ invoke, listen }, { settings, setSettings });
// A Gogh theme stored without its colors (or with ones that won't parse —
// a hand-edited blob): Default paints for now, and the catalog, which boot
// otherwise never loads, is asked once for the real thing.
{
  const { theme, themeSource } = settings();
  if (resolveTheme(theme, themeSource).id !== theme) {
    loadCatalog()
      .then((all) => {
        const src = all.find((s) => s.id === theme);
        if (src) setSettings({ themeSource: src });
      })
      .catch(() => {});
  }
}

// No font is bundled: both stacks name families from the user's own install, and
// WebKit can't see the ones in ~/Library/Fonts unless we load them off disk
// ourselves (fontloader.js). Must finish before the terminal measures its cell
// grid, or it measures the fallback and every column lands in the wrong place.
//
// The server's own bundled faces go first — in browser mode they are usually
// where both stacks resolve (the container has no user font directory), and
// declaring them up front lets ensureFontLoaded short-circuit instead of asking
// the backend for a family it will never find.
// Only each family's Regular face blocks here; bold and italic load just
// after, and the terminals drop the glyphs they drew in a fallback when they
// land (onFontFacesLoaded).
onFontFacesLoaded(() => clearTermAtlases());
await loadBundledFonts();
await Promise.all([ensureFontLoaded(monoStack()), ensureFontLoaded(uiStack())]);

// The terminal pane is a strip of tabs, each with its own xterm and shell
// (terminals.js). Everything terminal-shaped below goes through that module's
// "active tab" accessors rather than a single xterm this file owns.

// --- Panels ---
// Terminal and Editor are independent toggles: either or both can be open at
// once; layout.js arranges the open ones (order, sizes, stacking) beside the
// file explorer. Both stay alive regardless of visibility. With both closed,
// the pane area shows the start screen (startScreen.js) — a valid, persisted
// state like any other set, not something to correct.
//
// Which panels are open is remembered per workspace (panelsByRoot in uistate,
// keyed by anchor path, "" = no anchor) — switching anchors restores that
// workspace's set, so e.g. an editor closed there stays closed. The global
// `panels` key doubles as the launch snapshot (painted before anchors load)
// and the fallback for workspaces with no entry yet. Layout geometry (order /
// sizes / stacking) stays global — only visibility follows the workspace.
//
// In the panels (the desktop) that set is only the first paint. A panel holds
// tabs, so an engine shows exactly when it has some: once a workspace's shells
// and files are back, terminals.js and editor.js say how many they hold
// (`panel-tabs`), and an engine with tabs comes on while one without goes off.
// The closing of its last tab already turned it off (hide-panel). So nothing
// is ever open out of sight to reappear with the next file or shell.
//
// PANELS is every pane that exists — DOM identity, stored geometry and the
// switch rotation all at once, matching layout.js.
const PANELS = ["terminal", "editor"];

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
  // In the panels the engine's tab may be behind another in its panel —
  // focusing a shell nobody can see would type into it blind.
  if (panelsEnabled() && showKind(name)) return;
  if (name === "editor") focusEditor();
  else if (name === "terminal") focusTerminal();
}

/// Reflect a panel's on/off state in the DOM — the single place the body flag
/// is written.
function paintPanel(name, on) {
  document.body.dataset[name] = on ? "on" : "off";
  // An engine switched off takes its tabs out of the panels; on, puts them back.
  enginesChanged();
}

function setPanel(name, on) {
  if (!PANELS.includes(name)) return;
  // One pane at a time on a phone, chosen by its toolbar: asking for a pane
  // switches to it, and nothing closes one (a last tab closing leaves the
  // terminal pane with its + button, not a hole in the layout).
  if (mobile) {
    if (on) mobile.show(name);
    return;
  }
  // Closing the last one is fine: the start screen takes the space. Focus
  // inside the pane going away would otherwise be stranded on a hidden node.
  const hadFocus = !on && document.getElementById(`${name}-pane`)?.contains(document.activeElement);
  paintPanel(name, on);
  applyLayout();
  // The welcome ends when the terminal is asked for: ⌘1, its row, an agent.
  if (on && name === "terminal") endWelcome();
  if (on && name === "terminal") ensureTab();
  if (panelOn("terminal")) scheduleFit();
  window.dispatchEvent(new Event("resize"));
  persistPanels();
  if (hadFocus) {
    const left = openPanels();
    if (left.length) focusPanel(left[0]);
    else focusStartScreen();
  }
}

/// Ensure a panel is open (idempotent) and focus it. Used by the tree/IDE when
/// they need the editor front-and-center.
export function showPanel(name) {
  setPanel(name, true);
  // On a phone, focus is the keyboard coming up: a file opened from the
  // list is for reading until the user taps into it.
  if (!mobile) focusPanel(name);
}

/// The phone layout's pane switch: exactly `name` open ("terminal" |
/// "editor"), or neither (null: the file list, or a screen that isn't a
/// project). Not persisted — the desktop's remembered panel sets are the
/// desktop's, and the phone remembers its own place (mobileNav.js).
function soloPanel(name) {
  for (const p of PANELS) paintPanel(p, p === name);
  applyLayout();
  if (name === "terminal") fitNow();
  window.dispatchEvent(new Event("resize"));
}

// --- Tab shortcuts ---
// ⌘T / ⌘⇧W / ⌃⇥ / ⌘n act on the panel the caret is in. With focus outside the
// panes — the sidebar, the titlebar — the terminal is the sensible default,
// which is also where these keys used to go.
//
// "New tab" means whatever filling a fresh one means in that pane: a new
// shell in the terminal, a file picker in the editor.

const TAB_ACTIONS = {
  terminal: { open: newTab, close: closeActiveTab, cycle: cycleTab, select: selectTabIndex },
  editor: {
    open: openQuickOpen,
    close: closeActiveEditorTab,
    cycle: cycleEditorTab,
    select: selectEditorTabIndex,
  },
};

function focusedPane() {
  if (panelsEnabled()) return focusedKind() ?? "terminal";
  const at = document.activeElement;
  return PANELS.find((p) => document.getElementById(`${p}-pane`)?.contains(at)) ?? "terminal";
}

/// Run a tab action on the focused panel, bringing it on screen first —
/// switching tabs inside a panel that isn't visible would look like nothing
/// happened.
function tabAction(kind, arg) {
  // Nothing open: ⌘T means "a terminal", and the panel already holds one —
  // bring it back rather than start another shell beside it. ⌘1 / ⌘2 bring
  // the terminal / editor back, as the start screen says. Closing or cycling
  // tabs in panes nobody can see does nothing.
  if (!openPanels().length) {
    if (kind === "open") showPanel("terminal");
    else if (kind === "select" && arg < PANELS.length) showPanel(PANELS[arg]);
    return;
  }
  if (panelsEnabled()) return panelTabAction(kind, arg);
  const name = focusedPane();
  setPanel(name, true);
  TAB_ACTIONS[name][kind](arg);
}

/// The panels' version: every tab key acts on the focused panel's mixed row.
/// ⌘T is a new shell there — or, with the caret in the editor, the file
/// picker, as it always was.
function panelTabAction(kind, arg) {
  if (kind === "open") {
    if (document.activeElement?.closest?.(".ed-group")) openQuickOpen();
    else newShellInFocused();
  } else if (kind === "close") closeFocusedTab();
  else if (kind === "cycle") cycleFocusedTab(arg);
  else if (kind === "select") selectFocusedTab(arg);
}

const newAgentTab = () => import("./agentTab.js").then((m) => m.newAgentTab());

/// Do what needs a shell where you stand. In the iPad app on a Mac, standing
/// on a This Mac that isn't set up, that is asked for first.
async function whenShells(run) {
  if (onMac && !activeConn()) {
    if (!(await ensureThisMac())) return;
    await macTerminals; // its terminals are back, so no second first tab
  }
  return run();
}
let macTerminals = null;

/// How long launch waits for the backend to say whether This Mac is set up.
/// Late, the window opens as if it weren't, and catches up.
const THIS_MAC_WAIT_MS = 1500;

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
  if (panelsEnabled()) return cyclePanelFocus(dir);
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
  listen("menu://settings", (e) => forThisWindow(e.payload) && openSettings());

  onSettingsChange(async (changed, all) => {
    // The theme pick: re-resolve and repaint. applyTheme fires
    // "theme-changed", which carries the xterm refresh above.
    if ("theme" in changed || "themeSource" in changed) applyThemeSettings();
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
    if ("transparency" in changed) applyGlass();
    if ("termFontSize" in changed || "uiScale" in changed)
      applyTermOptions({ fontSize: termFontPx() });
    if ("termCursorStyle" in changed) applyTermOptions({ cursorStyle: all.termCursorStyle });
    if ("termCursorBlink" in changed) applyTermOptions({ cursorBlink: all.termCursorBlink });
    if ("termScrollback" in changed) applyTermOptions({ scrollback: all.termScrollback });
    // A font or scale change re-measures the cell grid, which resizes the PTY.
    if ("fontMono" in changed || "termFontSize" in changed || "uiScale" in changed) scheduleFit();
  });
}

function initPanelChrome() {
  // The X at the right end of every pane header. The last one closes too
  // (the start screen).
  document.getElementById("panes")?.addEventListener("click", (e) => {
    const btn = e.target?.closest?.(".pane-close");
    if (btn?.dataset?.pane) setPanel(btn.dataset.pane, false);
  });
  // tree.js / ide.js ask us to bring a panel forward (e.g. open a file).
  window.addEventListener("show-panel", (e) => showPanel(e.detail));
  // A pane's last tab closing closes the pane (terminals.js, editor.js).
  window.addEventListener("hide-panel", (e) => setPanel(e.detail, false));
  // A workspace's tabs are back: in the panels an engine shows exactly when
  // it holds tabs (see PANELS above). Not over the welcome, which is the
  // start screen on purpose, and without taking focus.
  window.addEventListener("panel-tabs", (e) => {
    const { name, count } = e.detail ?? {};
    if (isPhone || !panelsEnabled() || welcoming || !PANELS.includes(name)) return;
    if (count > 0 && !panelOn(name)) setPanel(name, true);
    else if (!count && panelOn(name)) setPanel(name, false);
  });
  // The editor's + button: its "new tab" is a file picker. Routed as an event
  // because quickopen.js imports editor.js, so editor.js can't import it back.
  window.addEventListener("quick-open", () => openQuickOpen());
}

/// Follow the active workspace: restore its remembered panel set. A workspace
/// with no entry keeps the current arrangement, minus the editor when it has
/// no remembered file (an empty pane shouldn't tag along); the first emit
/// instead adopts the pre-per-workspace global set as-is (launch restore —
/// restoreLayout already painted it). In the panels this is the first paint
/// only: the engines' `panel-tabs` correct it once their tabs are back.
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
    // A new install's first launch: the start screen's welcome (what a
    // project is, and the ways in) in place of a bare terminal, launch after
    // launch until there is a project or the terminal is asked for.
    // On a Mac, the iPad app also shows it while This Mac isn't set up: there
    // is no shell to show before that.
    if ((first && (!isMobile || onMac) && welcomeDue(getUiState(), allAnchors().length)) || (onMac && !thisMacLinked())) {
      welcoming = true;
      for (const p of PANELS) paintPanel(p, false);
      applyLayout();
      persistPanels();
      requestAnimationFrame(() => focusStartScreen());
      return;
    }
    for (const p of PANELS) paintPanel(p, p === "terminal");
    applyLayout();
    fitNow();
    window.dispatchEvent(new Event("resize"));
    persistPanels();
    return;
  }
  // Coming back out of "No project": undo the close it did. Any other switch
  // leaves the sidebar as the user left it — ⌘B is theirs, not the router's.
  if (fromNoProject) setFilesSidebar(sidebarStartsOpen());
  let set = getUiState().panelsByRoot?.[key];
  if (set) set = { ...set };
  else {
    set = Object.fromEntries(PANELS.map((p) => [p, panelOn(p)]));
    if (!first && !getUiState().editorFiles?.[key]?.file) set.editor = false;
  }
  // A first project, made from the welcome: its terminal, not the empty
  // arrangement the welcome left.
  if (welcoming && !PANELS.some((p) => set[p])) set.terminal = true;
  endWelcome();
  for (const p of PANELS) paintPanel(p, !!set[p]);
  applyLayout();
  // Synchronous, unlike everywhere else: terminals.js spawns from the active
  // tab's cols/rows, and its onAnchorChange listener runs right after this one
  // — a deferred fit would size the new shell from the old geometry.
  if (panelOn("terminal")) fitNow();
  window.dispatchEvent(new Event("resize"));
  persistPanels(); // adopts/refreshes this workspace's entry
}

/// The start screen's welcome is up (followWorkspacePanels). Ended for good
/// by a project or the terminal being asked for.
let welcoming = false;
function endWelcome() {
  welcoming = false;
  if (getUiState().welcomeDone === false) saveUiState({ welcomeDone: true });
}

/// Whether the file sidebar opens at launch: pinned (Settings ▸ Appearance ▸
/// Layout, which ⌘B keeps), or always on a phone, whose sidebar is a pane
/// of its own. A compact iPad window has no room for it (platform.js).
/// Every server this device knows, saved or a project's, as anchors are.
const savedServers = () => {
  const { servers, anchors } = anchorsSnapshot();
  return serverGroups(servers, anchors).map((g) => ({ connection: g.conn }));
};

const sidebarStartsOpen = () => isPhone || (!!getSetting("sidebarPinned") && !isCompact());

/// Restore the persisted panel layout. The file explorer is exempt: it opens
/// as the sidebar pin says, not as it was left in this workspace.
function restoreLayout() {
  const saved = isMobile && !onMac ? { terminal: true } : getUiState().panels || { terminal: true };
  for (const p of PANELS) paintPanel(p, !!saved[p]);
  const open = sidebarStartsOpen();
  document.body.dataset.files = open ? "on" : "off";
  const files = document.getElementById("files-toggle");
  files.classList.toggle("active", open);
  setPressed(files, open);
}

// A new install starts owing its welcome (startScreenModel.js welcomeDue);
// one from before this never sees it.
if (newInstall && getUiState().welcomeDone === undefined) saveUiState({ welcomeDone: false });

async function bootstrap() {
  // First, and awaited: a webview reload leaves the backend holding the whole
  // previous run — shells no xterm will ever show again, agent readers
  // streaming to a page that no longer exists. This page owns none of them.
  // Scoped to this window's own run (main.rs): another window's shells are
  // that window's. Awaited because a reload restores the same pane keys, so
  // a reap that landed after the first spawn would kill the tab we had just
  // opened.
  await invoke("reap_orphans").catch(() => {});
  // The Shell integration setting, which the spawn reads in the backend:
  // there before the first shell starts, and kept current after.
  if (hasLocalMachine) {
    await syncShellIntegration({
      invoke,
      enabled: () => settings().shellIntegration,
      onChange: (fn) => onSettingsChange((changed) => {
        if ("shellIntegration" in changed) fn();
      }),
    }).ready;
  }
  // Async anchor listeners (setAnchor and friends) fail silently otherwise —
  // a swallowed throw there is how a workspace switch half-happens.
  window.addEventListener("unhandledrejection", (e) =>
    console.error("unhandled rejection", e.reason),
  );
  initNativeMenuGuard(); // keep the webview's Reload out of every right-click
  initLinks(); // delegated <a> handler — every panel's links open externally
  initHangWatch({ invoke, inApp, mobile: isMobile }); // the page's heartbeat for the freeze watchdog (hang.rs)
  // Desktop and iPad: panels of mixed tabs, laid out as the user shapes
  // them (panels.js), built before the engines so their strips have
  // somewhere to go. The phone keeps one pane; a narrow iPad window shows
  // one panel at a time (panels.js panelLimit).
  if (!isPhone) initPanels();
  restoreLayout(); // apply the saved panel on/off flags before anything paints
  initLayout(); // then arrange them: order, sizes, stacking preset (layout.js)
  initPanelChrome();
  initStartScreen({
    showPanel,
    openTerminal: () => whenShells(() => showPanel("terminal")),
    newAgent: () => whenShells(newAgentTab),
    quickOpen: () => openQuickOpen(),
  });
  initSettings(); // gear / cmd+, / native menu item, plus live terminal prefs
  // Screen-reader mode and minimum contrast, for every terminal, following
  // VoiceOver and Increase contrast (termA11y.js). Before the first terminal.
  initTermA11y({
    settings,
    onSettingsChange,
    apply: applyTermOptions,
    invoke: inApp ? invoke : null,
    onFocus: (fn) => window.addEventListener("focus", fn),
  });
  initConfig(); // ~/.config/conch/config.toml over the stored settings, live on save
  initTerminals(); // tab strip + xterm stack; the first tab waits for the anchor
  // Remote ports forward to this machine's localhost — on a phone there is
  // nobody there to open them.
  if (hasLocalMachine) initPorts(); // remote ports: forwards list, the busy-host listener reads, the Ports panel
  initSessionsPanel(); // the Shell sessions panel: every running shell, and Stop
  initFind(); // ⌘F bar for the terminal
  initTerminalSearch(); // Search All Terminals, from the palette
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
    // Command blocks (#2): ⇧⌘↑/⇧⌘↓ select, and the block keys act on the
    // selection or the newest finished block (terminals.js blockTarget).
    selectBlock,
    blockTarget,
    blockAction,
    toggleSecureInput,
    secureInputAvailable,
    activeTerm,
    copyCursorLineLink,
    // ⌘⇧H — the command history palette. Bring the terminal forward first:
    // re-running lands in a shell, and watching it run is the point.
    commandHistory: () => {
      setPanel("terminal", true);
      openCmdPalette();
    },
    // ⌘I — describe a command, claude writes it (termAskUi.js). From the
    // command palette the terminal may be hidden; the popover floats over
    // the shell it will type into, so that shell has to be on screen.
    termAsk: () => {
      setPanel("terminal", true);
      openTermAsk();
    },
    // ⌘D / ⌘⇧D — a new shell in a new panel to the right of / below the
    // focused one (panels.js). Without panels (the phone) it is ⌘T.
    newPanelBeside: (dir) => {
      if (!panelsEnabled()) return tabAction("open");
      newShellBeside(dir);
    },
    // ⌘⌥ arrows: the panel that way on screen.
    panelToward: (dir) => panelsEnabled() && focusPanelToward(dir),
    // The ⌘⇧P Claude-branch row's guard: claude in the focused shell.
    focusedShell,
    newTab: () => whenShells(() => tabAction("open")),
    // ⌥⌘T — ⌘T's agent option: the agent's TUI in a new terminal tab.
    newAgentTab: () => whenShells(newAgentTab),
    // ⌘⇧T — a new shell in a panel of its own (panels.js). Without panels
    // (or with nothing open) it is ⌘T.
    newPanel: () => {
      if (!panelsEnabled() || !openPanels().length) return tabAction("open");
      newShellInNewPanel();
    },
    // ⌘\ — the focused tab into a new panel (panels.js).
    moveTabToPanel: () => moveFocusedTab(),
    closeTab: () => tabAction("close"),
    cycleTab: (dir) => tabAction("cycle", dir),
    selectTab: (n) => tabAction("select", n),
    resetFocused,
    reconnect: reconnectWorkspace,
  });
  // The server menu's "Reconnect" on the workspace's own server (serverUi.js
  // sends this rather than importing the restarts, which all import it back).
  window.addEventListener("reconnect-workspace", () => reconnectWorkspace());
  initEditorTerminal(); // ⌃⏎ / ⌘⇧C / ⌘⇧E — after initKeys, so the table sees them first
  initRunGutter(); // the ▶ / ⌃R / ⌃⇧R run gutter (#9): runs land as blocks in the anchor's shells
  // The panel set follows the active workspace — on the desktop. A phone shows
  // one pane, the one its tab strip chose.
  if (!isPhone) onAnchorChange(followWorkspacePanels);
  initTitlebar(); // path/branch dropdowns; registers its listener too
  initTopbar(); // the top bar's pin and reveal, and what it carries
  initNotifications(); // the bell and its menu
  // conch-server workspaces: the remote:// events, the incident details (in
  // the server menu) and their remedies. Before initAnchors, so the first emit hydrates the workspace.
  initRemoteUi({
    openTerminal: () => {
      setPanel("terminal", true);
      tabAction("open");
    },
    openSettings,
    showText: openTextInEditor,
    serverDir: () => settings().remoteServerDir,
    onServerDirChange: (fn) => onSettingsChange((changed) => {
      if ("remoteServerDir" in changed) fn();
    }),
    relistTree: syncOpenDirs,
    gitWatches,
  });
  initNewAgent(); // the new-agent dialog's new-agent-open listener
  if (hasDesktopShell) {
    // The app store updates a phone; a quick terminal is a desktop hotkey.
    initUpdate(); // update pill left of ⌘P; a no-op in the browser
    initQuickTerminal(); // hands the quick terminal's hotkey to Rust; a no-op in the browser
    // Claude Code in the app's theme (claudeSkin.js), here and on each SSH
    // host as it connects: the main window (or a `th web` page) does it.
    if (!inApp || ownLabel === "main" || ownLabel == null) {
      initClaudeSkin({ invoke, listen }, { settings, onSettingsChange });
    }
  }
  // Settings › Claude mods manages this machine or a connected server,
  // opening on the active project's host (claudeMods.js modHosts). A phone or
  // an iPad has the servers alone, one saved without a project too.
  setModHostSource(() => ({
    anchors: hasLocalMachine ? allAnchors() : savedServers(),
    activeConn: activeConn(),
    connected: (conn) => remoteStatus.get(conn)?.state === "connected",
    label: placeLabel,
    localLabel: localLabel(),
    local: hasLocalMachine,
  }), (fn) => remoteStatus.subscribe(fn));
  initAppIcon(); // the chosen Dock or home-screen icon (appIconSync.js); the macOS and iOS apps only
  initTree(); // registers its onAnchorChange listener synchronously
  // Agents coming to wait on you or finishing, said to a screen reader.
  if (!isPhone) initAgentAnnounce({ onAgentCards, announce }); // the phone says it with the project's name (mobileAnnounce.js)
  initDnd(); // tree-row drags + Finder drops; needs the tree's DOM in place
  initEditor(); // registers its onAnchorChange listener; the first emit re-opens the workspace's last file
  // Quitting, the updater's relaunch and (phone/iPad) backgrounding flush the
  // editors and snapshot the terminals first; local edits on no disk prompt.
  initQuitFlush({
    inApp,
    isMobile,
    listen,
    invoke,
    choiceDialog,
    flushEditors,
    snapshot: () => {
      snapshotAll();
      return snapshotsSettled();
    },
    unsaved: unsavedLocalTabs,
    save: saveTabsForQuit,
  });
  initLspStatus(); // the status bar's language-server chip; follows the editor's lsp-file events
  // Installs a workspace's missing servers on open; its onAnchorChange listener
  // must precede initAnchors' first emit. Not from a phone: an install is a
  // decision for the machine you're sitting at.
  if (hasLocalMachine) initLspAutoInstall();
  initIde(activeTerm);
  // The terminal's onAnchorChange listener must be registered before
  // initAnchors emits, so the first emit opens the first tab in the loaded
  // active anchor (no race, no double spawn). It runs after
  // followWorkspacePanels, whose synchronous fit gives the new shell the right
  // geometry to spawn into.
  // On a phone every terminal is on a server: "No project" there would be a
  // local shell, and there is no local anything. The terminals stay with the
  // last project instead, ready for the accessory to return to.
  // On a Mac, "No project" is a shell on This Mac, once that is set up.
  const standTerminals = (a) => {
    if (hasLocalMachine || a?.connection) return setTerminalAnchor(a);
    if (onMac && thisMacLinked()) return setTerminalAnchor(thisMacHome());
  };
  onAnchorChange(standTerminals);
  if (onMac) {
    await Promise.race([thisMacStatus(), new Promise((r) => setTimeout(r, THIS_MAC_WAIT_MS))]);
    setThisMacReady(thisMacLinked());
    const ready = () => {
      setThisMacReady(true);
      if (!activeConn()) macTerminals = standTerminals(null);
    };
    thisMacStatus().then(() => thisMacLinked() && ready());
    window.addEventListener("this-mac-ready", ready);
  }
  if (isPhone) {
    const { initMobile } = await import("./mobileUi.js");
    mobile = initMobile({ soloPanel, quickOpen: () => openQuickOpen(), openSettings: () => openSettings() });
  } else if (isIpad) {
    const { initIpad } = await import("./ipadShell.js");
    initIpad();
  }
  await initAnchors();
  initAutoFetch(); // background git fetches for every project; its first pass waits for the restore to settle
  initShellAgents(); // which agent each shell runs; feeds auto-land (shellAgents.js)
  initAutoLand(); // agents that go idle in a jj workspace land it (autoLandUi.js)
  // kit's verify dot, worktree rows and jj offer, for local projects while
  // Settings › Repo standards (kit) is on or kit is installed (kitUi.js).
  if (!isMobile && hasLocalMachine) import("./kitUi.js").then((m) => m.initKit()).catch(() => {});
  // The Claude button and its card sidebar (claudeModsBar.js): hidden until
  // the focused pane's Claude Code mods report something. The iPad has the
  // Mac's; the phone a button on its session screen and a sheet (mobileMods.js).
  if (isPhone) import("./mobileMods.js").then((m) => m.initMobileMods()).catch((e) => console.error("claude mods", e));
  else import("./claudeModsBar.js").then((m) => m.initClaudeModsBar()).catch((e) => console.error("claude mods bar", e));
  // The phone's server sheet (iPhone, iPad, a page with no local machine)
  // once kept its server names in localStorage; they move to the anchors doc.
  if (isPhone || isIpad || !hasLocalMachine) import("./mobileStore.js").then((m) => m.migrateServerNames()).catch(() => {});
  // Files from Finder / `th <path>`: this machine's
  // business, and a phone has no "this machine". conch:// links are every
  // device's: a line link to a shell on a server follows you to the iPad
  // (paneLinkUi.js), a clone link lands on a server there. A line link needs
  // the terminal on screen to show its line.
  const linkOpts = { showTerminal: () => setPanel("terminal", true) };
  if (!hasLocalMachine) {
    initSpacesLink(linkOpts);
    return;
  }
  // Last: a file waiting from Finder / `th <path>` anchors its own workspace,
  // which must override — not race — the active anchor initAnchors just
  // restored.
  initOpenWith();
  // Open in Conch from Spaces: a conch:// link waiting from the browser.
  // After the opens above, for the same reason.
  initSpacesLink(linkOpts);
}

bootstrap();
