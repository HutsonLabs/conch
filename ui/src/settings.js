// App preferences: the single source of truth behind the settings modal
// (settingsModal.js) and the subsystems that read them — the terminal (font,
// cursor, scrollback), the editor (font size, indent, wrap), the new-agent
// dialog, and the LSP tier.
//
// Everything lives under one "settings" key in the same localStorage blob as
// the layout state, so a preference survives a restart the way an open panel
// does. Values are applied live: setSettings() persists, then notifies every
// subscriber, and each subsystem reconfigures itself in place — nothing here
// needs a restart, and the modal has no Save button as a result.
//
// The editor's word-wrap toggle predates this module and wrote its own
// top-level key. migrate() below folds it in once, so an existing install
// opens the modal already showing what its toolbar button has been doing all
// along.
import { getUiState, saveUiState, freshShared, onSharedChange } from "./uistate.js";
import { diffKeys } from "./winState.js";
import { QUICK_HOTKEY_DEFAULT } from "./quickTerm.js";
import { isMobile, isPhone } from "./platform.js";
import { migrateThemeId } from "./themes.js";
import { layered } from "./configFile.js";
import { guardSidebarTabs } from "./sidebarTabs.js";
import { axSize, isAx, rootScale, typeScale, barScale, chromeScale, termStartSize, a11yAttrs } from "./mobileA11y.js";

// The macOS app (index.html's head script puts html.vibrant on it before any
// module runs): the one place real desktop vibrancy sits behind the glass,
// so the one place Transparency starts at full glass.
const VIBRANT = !!globalThis.document?.documentElement?.classList?.contains?.("vibrant");

/// The text size iOS asks for, as the body style's px (Dynamic Type). WebKit
/// sizes `font: -apple-system-body` to the person's Larger Text setting; any
/// other engine drops the keyword, so the probe keeps its parent's 1px and
/// there is no answer (null). `globalThis.__HUT_BODY_PX__` stands in for the
/// measurement (the e2e suites, whose Chromium has no Dynamic Type).
export function measureBodyPx() {
  const forced = globalThis.__HUT_BODY_PX__;
  if (forced != null) return Number(forced);
  const doc = globalThis.document;
  if (!doc?.documentElement || typeof getComputedStyle !== "function") return null;
  const box = doc.createElement("div");
  box.setAttribute("aria-hidden", "true");
  box.style.cssText = "position:absolute;visibility:hidden;pointer-events:none;font-size:1px";
  const probe = doc.createElement("span");
  probe.style.font = "-apple-system-body";
  probe.textContent = "x";
  box.append(probe);
  doc.documentElement.append(box);
  const px = parseFloat(getComputedStyle(probe).fontSize);
  box.remove();
  return px > 1 ? px : null;
}

// The phone's content size category (mobileA11y.js), measured at boot and
// again each time the app comes back to the foreground. null off the phone
// and where nothing could be measured: no Dynamic Type, Large's sizes.
let textSize = isPhone ? axSize(measureBodyPx()) : null;

export const DEFAULTS = {
  // Appearance
  theme: "default", // a themes.js id: "default", or a Gogh theme's "gogh:<slug>"
  // The chosen theme's 19 colors (a themes.js source) beside its id, so boot
  // paints a Gogh theme without loading the 1,250-theme catalog, and a theme
  // Gogh later renames or drops still paints as it did. null for Default.
  themeSource: null,
  // Set once Omarchy's theme has been offered (omarchyTheme.js): the first
  // launch under Omarchy moves Default to it, and never again after, so a
  // later pick of Default stays picked.
  omarchyAdopted: false,
  fontMono: "", // "" = the Maple Mono NF stack from :root
  fontUi: "", // "" = the Oak Sans stack from :root
  uiScale: 100, // percent; scales the whole app via the root font-size
  // How much glass the sidebar and panels wear, 0–100. 0 swaps every glass
  // surface (the sidebar, the capsules, the translucent panels, the wall
  // behind them) for its opaque fallback; above it the tints thin toward the
  // full frost at 100. Full glass on the Mac, whose window has the desktop's
  // own vibrancy behind it; solid elsewhere, where the glass could only frost
  // the page's painted wall (26.10.22). The OS's Reduce transparency forces
  // solid whatever this says (applyGlass). The phone starts at full glass
  // too: its controls float over the app's own scrolling content, which is
  // real (docs/mockups/ios). The iPad starts at full glass as well, over
  // the wall the page paints in place of a desktop (docs/mockups/ipad-parity).
  transparency: VIBRANT || isMobile ? 100 : 0,
  // A phone starts at 13pt, or 19pt when the app starts at an accessibility
  // text size (Q18, accessibility C); after that it's the person's own
  // setting (⋯ › A− A+), whatever the text size does. The iPad keeps 12.
  termFontSize: isPhone ? termStartSize({ ax: isAx(textSize) }) : isMobile ? 12 : 13,
  // The Dock's icon in the macOS app (appIconSync.js, app_icon.rs): "" for
  // the app's own (Midnight), else one of the other Conch icons' ids.
  appIcon: "",
  editorFontSize: 13,
  // Layout (Settings ▸ Appearance ▸ Layout; topbar.js, tree.js, panels.js).
  // A first start is the minimal one: no top bar until the pointer reaches
  // the window's top edge, no sidebar until it reaches the left edge, and no
  // tab row while one tab is open. An install that predates these keys keeps
  // the chrome it had (adoptLayout below). Desktop only: the phone has its
  // own shell.
  //
  // Pinned, the top bar holds its row above the panels; unpinned it drops in
  // over them.
  topbarPinned: false,
  // The window's controls (the macOS traffic lights, our own off macOS) stay
  // where the pinned bar has them with the bar and the sidebar both hidden;
  // off, they go with the bar.
  windowControlsKeep: true,
  // Pinned, the sidebar is open at launch and ⌘B's last state is kept here;
  // unpinned it starts shut and peeks out from the left edge.
  sidebarPinned: false,
  // The left-edge peek of a shut sidebar.
  sidebarPeek: true,
  // Which of the sidebar's tabs show (sidebarTabs.js). At least one stays
  // on; with one, the switcher goes.
  sidebarFiles: true,
  sidebarGit: true,
  sidebarSessions: true,
  // Hide the panel's tab row while the window holds a single tab.
  tabsHideSingle: true,
  // What the top bar carries: the location crumbs (server › project ›
  // branch), the notifications bell, and the settings button.
  topbarCrumbs: true,
  topbarBell: true,
  topbarTools: true,
  // The language server's status chip (#status-lsp) at the bar's right:
  // opt-in, so a missing key — a new install or one from before — is off.
  topbarLsp: false,
  // Terminal
  termCursorStyle: "block", // block | bar | underline
  termCursorBlink: true,
  termScrollback: 10000,
  // Which Option key is Meta (termKeys.js): "both" (the long-standing
  // default), "left" (the right one types characters, as on UK and German
  // layouts' # @ [ {), or "off".
  termOptionMeta: "both",
  // Selecting text in the terminal copies it to the clipboard as you release.
  termCopyOnSelect: false,
  // Pictures printed by imgcat, chafa, matplotlib backends and the like
  // (sixel and iTerm2's OSC 1337) draw in the scrollback (termImages.js).
  // Off, xterm drops those sequences the way it did before the addon.
  termImages: true,
  // Accessibility (termA11y.js). xterm's screen-reader mode: "auto" follows
  // VoiceOver where the app can ask (the macOS app), else off; "on" / "off".
  termScreenReader: "auto",
  // xterm's minimum contrast ratio for every cell's text against its
  // background: 4.5 is WCAG AA; 1 draws the theme's colors as they are. The
  // OS's Increase contrast raises it to 7.
  termMinContrast: 4.5,
  // Programming ligatures (=> != ::) in the terminal (termLigatures.js), as
  // the editor has always drawn them with the same font. Off, every cell is
  // drawn on its own.
  termLigatures: true,
  // OSC 133 command blocks (blocks.js / blockView.js): a chip with the exit
  // and duration on each command row, a sticky header naming the command
  // whose output you're scrolled into, selection and folds. Off, a failed
  // command gets the plain red dot it always had.
  termBlocks: true,
  // Shell integration (shellIntegration.js): a local zsh, bash or fish
  // starts with the OSC 133 / OSC 7 hooks command blocks, exit chips and the
  // cwd stand on, without a line in any dotfile. Off, it starts as the user's
  // own config has it. A shell holder's shell gets it when it starts, local
  // or remote: an SSH host's holder installs the scripts under the host's
  // HOME (`hut-server hold --shell-integration`).
  shellIntegration: true,
  // How many workspaces beyond the active one keep their terminal tabs parked
  // (live shells + scrollback) when switched away from. Beyond the cap the
  // least-recently-used workspace's shells are hung up. 0 = old behavior
  // (every switch kills the outgoing shells).
  termRetainAnchors: 3,
  // The quick terminal (quick.rs, quick.js): a global hotkey that drops a
  // shell down from the top of the screen from any app. Off until asked for:
  // a global hotkey takes its keys from every other app on the Mac, and ⌃`
  // is VS Code's terminal toggle. The hotkey is an accelerator in the
  // plugin's syntax (quickTerm.js).
  quickTerminal: false,
  quickHotkey: QUICK_HOTKEY_DEFAULT,
  // Put it away when focus goes elsewhere, as Ghostty's does by default.
  quickHideOnBlur: true,
  // The notch (notch.rs, notchSync.js): the agents' state at the top of the
  // screen, from any app. Off until asked for, like the quick terminal: it
  // floats over every other app. With it, the permission prompts are
  // answered there too, through a PermissionRequest hook it keeps in each
  // host's ~/.claude/settings.json; off leaves them to the terminal alone.
  notch: false,
  notchApprovals: true,
  // Claude Code in the app's theme (claudeSkin.js): the picked theme is
  // written as Claude Code's `conch` custom theme and selected in its
  // settings.json, here and on each server, wherever Claude Code is
  // installed. Off puts Claude's previous theme back.
  claudeSkin: true,
  // Agents
  // What the new-agent dialog (newAgent.js) opens on. These are launch
  // defaults, not a policy: the dialog shows all three as chips and any launch
  // can pick something else, so the setting only decides where the picker
  // starts. The vocabularies are newAgent.js's MODELS / PERM_MODES / EFFORTS —
  // the flags `conch agent run` actually takes.
  //
  // No settings pane owns them: the dialog reads them on open and writes them
  // back on launch, so "the default" is simply what you picked last time. The
  // values below are only ever the first launch's.
  agentModel: "", // "" = omit --model and let the CLI pick
  // acceptEdits, because nobody is watching: an agent spawned from here is
  // detached, and "default" (ask) parks it at its first tool call.
  agentPermMode: "acceptEdits",
  agentEffort: "medium",
  // The sidebar's Sessions view (agentSessionsUi.js), from its ⋯ menu: cards
  // under a header per server, the ask on a waiting card, and the robot
  // (running subagents) and window (open shells) counts.
  sessionsGroup: false,
  sessionsShowAsk: true,
  sessionsShowCounts: true,
  // Idle sessions (shellSessions.js). "Stop idle" — in the Shell sessions
  // panel (⌘⇧U) and on the Sessions view's idle count — reaches shells at a
  // prompt and finished agents quiet for this many minutes.
  sessionsIdleMinutes: 60,
  // The background cleanup: shells at a prompt that no tab shows, quiet this
  // many hours, are stopped without asking. 0 = off; agents are never touched.
  sessionsAutoStopHours: 0,
  // Closing the last terminal tab (terminals.js closeTab): "idle" ends its
  // shells when they sit at a prompt and keeps them otherwise, "keep" always
  // keeps them running in their holders (the old behavior), "always" ends them.
  termCloseLastTab: "idle",
  // ⌘F find bar toggles (findBar.js) — one set for the terminal and the editor
  // bars both. Persisted like any other preference so the bar reopens the way
  // it was left.
  findRegex: false,
  findCase: false,
  findWord: false,
  // Editor / LSP
  editorTabSize: 2,
  editorWrap: true,
  // Pin the enclosing scope headers to the top of the buffer while scrolling
  // (stickyUi.js). Costs a little vertical space, so it's a preference.
  editorSticky: true,
  // The breadcrumb trail in the editor header — file › Class › method for
  // the caret (breadcrumbs.js). Hidden on its own for prose and for files
  // with no symbols; this switches it off everywhere.
  editorBreadcrumbs: true,
  // Completion with no language server: the buffer's own words and the
  // per-language snippet set (completion.js). LSP completions are governed by
  // lspEnabled, not this: this is only the fallback tier behind them.
  editorCompletion: true,
  // Line numbers beside prose (a markdown buffer, mdStyle.js's PROSE_EXTS).
  // Off by default — prose has no line 47, and a column of numbers beside a
  // sentence is noise — and ⌘⌥L (editorKeymap.js toggleLineNumbers) is what
  // turns them on. Persisted rather than held on the view so the answer
  // survives a tab switch and a restart: someone who wants numbered prose
  // wants it for the document, not for one buffer. Code buffers always show
  // theirs; this says nothing about them.
  editorProseLineNumbers: false,
  // Git change marks in the editor gutter (gitGutterUi.js): bars beside the
  // line numbers for added / modified lines, a triangle where lines were
  // removed. Off hides the column and skips the per-save diff.
  editorGitGutter: true,
  // The minimap down a code buffer's right edge (minimapUi.js): the file in
  // miniature, git changes and problems marked, click or drag to scroll. Off
  // by default: the strip is not built at all and the text takes its width.
  editorMinimap: false,
  // AI inline completion (ghostTextUi.js): a dim suggestion after the caret
  // from the user's own `claude` CLI, Tab to accept. "manual" answers \u2325\
  // only; "auto" also asks 600ms after typing stops at the end of a line.
  // Manual by default: each suggestion is a CLI launch on the user's own
  // account, so the default must not spend it unasked.
  editorGhostText: "manual", // off | manual | auto
  // Run the language server's formatter on \u2318S (never on autosave \u2014 see
  // editorCore.js saveNow). Off by default: a formatter that reflows a file
  // the first time you save it, without being asked, is a surprise.
  editorFormatOnSave: false,
  // What happens to a file the editor can't render (a PDF, a binary): "ask"
  // offers the hand-off to the desktop app that owns the type, "always" takes
  // it without asking, "never" keeps everything in the pane. Only applies to
  // local files in the GUI build — nothing else has a desktop to hand off to,
  // and those fall back to preview.js's viewers. See editor.js canHandOff.
  editorOpenExternal: "ask", // ask | always | never
  // Which fingers the editor answers to. "default" is the VS Code-shaped
  // table in editorKeymap.js on top of CodeMirror's own; vim and emacs layer
  // the bundled modal / chord keymaps over it. Swapped live through a
  // compartment in editor.js. The vocabulary is editorKeymap.js's PRESETS.
  editorKeymap: "default", // default | vim | emacs
  // One-line contextual hints under the editor header (hints.js / hintsUi.js):
  // the chord that would have helped, at the moment it would have, each shown
  // at most twice and never again once closed. Off silences them entirely.
  editorHints: true,
  lspEnabled: true,
  // Install the language servers a workspace's files need when it opens,
  // without asking (lspAutoInstallUi.js): the tally of extensions picks the
  // servers, the missing ones are installed in turn on the workspace's own
  // host, the titlebar shows the progress, and its × declines. On by
  // default because the alternative — an Install click per file type — is
  // the "too many steps" this replaces; the switch is here for people who
  // manage their toolchain by hand.
  lspAutoInstall: true,
  // Signature help while typing inside a call (lspUi.js). Separate from
  // lspEnabled: it's the one LSP surface that pops up unbidden, and some
  // people want the server for definitions without the popover.
  lspSignatureHelp: true,
  // Project search (⌘⇧F): the panel's three mode toggles, persisted so the
  // next search opens the way the last one was left.
  searchCaseSensitive: false,
  searchRegex: false,
  searchWholeWord: false,
  // Remote (Settings ▸ Remote): where term.hut's server is installed on SSH
  // hosts whose default directory can't run programs (a noexec $HOME) — the
  // `remote.server_dir` of docs/plans/remote-server.md §2, and what the
  // server menu's "Set server directory…" remedy opens. "" = the default.
  // The backend is told it at launch and on every change (remote_settings,
  // remoteIncident.js syncServerDir), so every install uses it, and every
  // remote_remedy carries it too (runRemedy).
  remoteServerDir: "",
  // Git (Settings ▸ Git). Fetch every project's repo in the background
  // (autoFetchUi.js) — local ones, and remote ones whose host is connected —
  // every this-many minutes, so the ↓ count and the commit guard know about
  // upstream commits without a manual Fetch. A fetch only moves
  // remote-tracking refs, never anyone's work, so it's on by default.
  gitAutoFetch: true,
  gitAutoFetchMinutes: 5, // one of autoFetch.js FETCH_MINUTES
  // The commit guard (pullGuard.js): the git view's Commit stops on a modal
  // when the branch is behind its upstream, offering the merge first.
  gitPullGuard: true,
  // Which version control a project is under (hut_core::vcs): "auto" uses
  // jj (Jujutsu) wherever the project has a .jj directory and its host has
  // jj 0.48 or newer, "git" never does. Sent with every status watch
  // (tree.js), so it reaches the host that runs the project's commands.
  vcsBackend: "auto",
  // Auto-land (autoLand.js, hut_core::land): when an agent working in a jj
  // workspace (.worktrees/<name>) finishes a turn and goes idle, land the
  // workspace on the bookmark its breadcrumb picks (the integration branch
  // unless one is chosen). Off: the breadcrumb's Land now does it on demand.
  // Where kit's Claude hooks are installed they land it, and this only
  // reports what they did.
  autoLand: true,
  // Repo standards (Settings › Repo standards (kit); settingsModal.js
  // kitRow, kitUi.js): on runs the bundled `kit install --profile generic`
  // (Claude hooks, jj config, skills, git merge drivers, a scheduled reap),
  // off `kit uninstall --profile generic`. What this says is what was asked;
  // ~/.config/devkit/installed.json says what is installed, and wins.
  kitEnabled: false,
  // Notifications (toast.js notify, Settings ▸ Notifications): whether each
  // category may pop up under the bell. Whatever doesn't still lands in the
  // bell's log, and Do not disturb (the bell's own switch) holds every popup
  // whatever these say. Info always may. Connection notes — a request that
  // timed out, a server that restarted — are bell-only by default: the
  // titlebar chip already shows the link, and losing it is an error.
  // Minimal notifications, over all of them: only what needs fixing (an
  // error, or a message with a button to act on) is said at all — no
  // confirmations, no progress, nothing the app already shows on screen
  // (notifyLog.js worthNotifying). Off, everything goes to the bell.
  "notify.minimal": true,
  "notify.error": true,
  "notify.done": true,
  "notify.connection": false,
  // A port forwarded on its own (portsUi.js announceForward): "off" says
  // nothing — the Ports panel lists it either way; "toast" puts up one line,
  // "vite → localhost:5173", that opens the panel. Settings ▸ Notifications
  // shows it as the Ports switch.
  "ports.announce": "off", // off | toast
  // The phone's two key rows (keyRow.js, Settings › Keyboard › Key rows):
  // the terminal's and the editor's, each an ordered list of key ids and
  // recorded combos ("combo:ctrl+alt+x"). null = the shipped row.
  "mobile.keyRow.terminal": null,
  "mobile.keyRow.editor": null,
  // The phone's D-pad (dpad.js, Settings › Keyboard › D-pad): off until
  // turned on; the hand it sits on ("right" | "left"), its size ("small" |
  // "medium" | "large": 132 / 144 / 156pt), whether it fades to 35% when idle,
  // and whether a held arrow repeats. Where it was dragged or tucked is
  // device-local (mobileStore.js dpadSpot, dpadTucked).
  "mobile.dpad": false,
  "mobile.dpad.hand": "right",
  "mobile.dpad.size": "medium",
  // Whether the size was picked in Settings › Keyboard: a picked Medium stays
  // Medium at the accessibility text sizes, where the default is Large.
  "mobile.dpad.sizeChosen": false,
  "mobile.dpad.fade": true,
  "mobile.dpad.repeat": true,
  // What the phone runs to open an agent it has no pane for (a background
  // Claude session, a `conch agent run` agent): a new shell in the agent's
  // project on its server, with this typed into it (mobileUi.js openSession).
  "mobile.agentsCommand": "claude agents --dangerously-skip-permissions",
};

// The legacy top-level keys, and where each one now lives.
const LEGACY = {
  editorWrap: "editorWrap",
};

// The minimal first start (topbarPinned, sidebarPinned and tabsHideSingle
// above) is for a new install. One that predates the keys keeps what it had:
// a pinned top bar, a sidebar open at launch, and a panel's tab row from its
// first tab — an update that hid the app's chrome would read as a bug. A new
// install writes its values down too, so the next launch isn't mistaken for
// an old one.
/// The layout keys to store for the uistate blob `ui` as it stands before
/// migrate() runs, or null when they are already settled. Pure, for tests.
export function adoptLayout(ui) {
  const stored = ui?.settings;
  if (stored && stored.topbarPinned !== undefined) return null;
  const old = !!stored || ui?.panels !== undefined || ui?.layout !== undefined;
  return old
    ? { topbarPinned: true, sidebarPinned: true, tabsHideSingle: false }
    : { topbarPinned: false, sidebarPinned: false, tabsHideSingle: true };
}
// Read before migrate() gives every install a settings object; stored after.
const layoutAdopted = adoptLayout(getUiState());
/// This launch is a new install's first: nothing was stored before it.
/// main.js starts the start screen's welcome from it (startScreenModel.js).
export const newInstall = layoutAdopted?.topbarPinned === false;

function migrate() {
  const ui = getUiState();
  if (ui.settings) return; // already on the new shape
  const adopted = {};
  for (const [old, key] of Object.entries(LEGACY)) {
    if (ui[old] !== undefined) adopted[key] = ui[old];
  }
  saveUiState({ settings: adopted });
}
migrate();
if (layoutAdopted) saveUiState({ settings: { ...(getUiState().settings || {}), ...layoutAdopted } });

// Appearance used to offer "follow system" plus a light/dark pair. One picker
// replaced all three, so whoever had following on keeps the theme it was
// actually showing at upgrade time — an app that silently changed color on
// update would read as a bug — and the three dead keys leave the blob.
function dropFollowSystem() {
  const stored = getUiState().settings;
  if (!stored) return;
  const { themeFollowSystem, themeLight, themeDark, ...rest } = stored;
  if (themeFollowSystem === undefined && themeLight === undefined && themeDark === undefined) return;
  if (themeFollowSystem) {
    // No matchMedia under bun / a headless import: dark was the shipped
    // default pick, so it's the right guess when the query can't be asked.
    const dark = globalThis.matchMedia?.("(prefers-color-scheme: dark)")?.matches ?? true;
    rest.theme = (dark ? themeDark : themeLight) ?? rest.theme ?? DEFAULTS.theme;
  }
  saveUiState({ settings: rest });
}
dropFollowSystem();

// Scheme import is gone too: the built-in picker is the only thing that sets
// the app's colors. The stored theme objects leave the blob, and anyone who
// was *on* an import falls back to the shipped default rather than to whatever
// resolveTheme would have picked silently.
function dropImportedThemes() {
  const stored = getUiState().settings;
  if (!stored) return;
  const { themesImported, ...rest } = stored;
  if (themesImported === undefined) return;
  if (String(rest.theme ?? "").startsWith("imported:")) rest.theme = DEFAULTS.theme;
  saveUiState({ settings: rest });
}
dropImportedThemes();

// The chat panel's three keys, rehomed. `claudeModel` and `claudePermMode`
// were what a new *conversation* opened with; with the panel gone the only
// thing left that opens on a model and a permission mode is the new-agent
// dialog, so the values move there rather than being dropped — a user who
// picked sonnet, or picked "ask" deliberately, keeps that choice. Same
// vocabulary on both sides (newAgent.js owns it), so the move is a rename.
// `claudeNotify` is dropped: the banners it switched are gone.
function adoptChatKeys() {
  const stored = getUiState().settings;
  if (!stored) return;
  const { claudeModel, claudePermMode, claudeNotify, ...rest } = stored;
  if (claudeModel === undefined && claudePermMode === undefined && claudeNotify === undefined) {
    return;
  }
  // An explicit new-shape value wins: this runs once, but a blob that somehow
  // carries both spellings must not have the newer one overwritten.
  if (claudeModel !== undefined) rest.agentModel ??= claudeModel;
  if (claudePermMode !== undefined) rest.agentPermMode ??= claudePermMode;
  saveUiState({ settings: rest });
}
adoptChatKeys();

// 26.10's themes: one built-in (Default) and Gogh's catalog. Whoever was on a
// Neutral moves to Default (there is no light twin any more); a Catppuccin
// flavour moves to Gogh's port of it, its colors stored beside the id
// (themes.js migrateThemeId) so it paints at once, catalog unloaded.
/// The stored settings with a pre-Gogh theme moved, or null when there is
/// nothing to move. Pure, for tests.
export function adoptGoghTheme(stored) {
  const moved = stored && migrateThemeId(stored.theme);
  return moved ? { ...stored, ...moved } : null;
}

// Reduce transparency's System / On / Off became the Transparency slider. On
// was solid and Off the full glass; System leaves the key unset, so it takes
// the platform's default — full on the Mac, where System frosted unless the
// OS said otherwise (the OS switch still wins), and solid elsewhere, which is
// what System was there.
/// The stored settings with Reduce transparency moved onto the slider, or
/// null when there is nothing to move. An explicit transparency wins. Pure,
/// for tests.
export function adoptTransparency(stored) {
  if (!stored || stored.reduceTransparency === undefined) return null;
  const { reduceTransparency, ...rest } = stored;
  if (reduceTransparency === "on") rest.transparency ??= 0;
  else if (reduceTransparency === "off") rest.transparency ??= 100;
  return rest;
}

for (const adopt of [adoptGoghTheme, adoptTransparency, guardSidebarTabs]) {
  const next = adopt(getUiState().settings);
  if (next) saveUiState({ settings: next });
}

// The config file's layer (~/.config/term.hut/config.toml, configFile.js):
// the keys it sets win over the stored ones. configSync.js feeds it on launch
// and on every save of the file; until the backend answers, the copy the last
// read left in uistate ("configFile") stands in, so a theme the file pins
// doesn't flash the stored one first.
let fileLayer = { ...(getUiState().configFile?.values || {}) };
// Who writes a modal change back to the file (configSync.js); null where
// there is no file (the phone, the iPad, a test).
let fileWriter = null;

let cache = layered(DEFAULTS, getUiState().settings, fileLayer);
const listeners = new Set();

/// The setting keys the config file pins.
export const fileKeys = () => Object.keys(fileLayer);

/// Install (or clear, with null) the function that writes changed file keys
/// back to the config file: `(sets) => void`.
export function setFileWriter(fn) {
  fileWriter = fn;
}

/// Adopt the config file's settings (configFile.js fileSettings's `values`)
/// and tell subscribers what moved — the hot reload. A key no longer in the
/// file falls back to the stored value, or the default.
export function adoptFileSettings(values) {
  fileLayer = { ...(values || {}) };
  const next = layered(DEFAULTS, freshShared("settings") || getUiState().settings, fileLayer);
  const changed = diffKeys(cache, next);
  cache = next;
  if (!Object.keys(changed).length) return;
  for (const fn of listeners) fn(changed, cache);
}

/// Every preference, defaults filled in. Callers may read it freely but must
/// not mutate it — go through setSettings so subscribers hear about the change.
export function settings() {
  return cache;
}

export function getSetting(key) {
  return cache[key];
}

/// Persist a patch and notify subscribers with (patch, all). Keys whose value
/// is unchanged are dropped, so a subscriber can trust that a key it sees in
/// the patch actually moved.
export function setSettings(patch) {
  const changed = {};
  for (const [k, v] of Object.entries(patch)) {
    if (cache[k] !== v) changed[k] = v;
  }
  if (!Object.keys(changed).length) return;
  cache = { ...cache, ...changed };
  // Merged onto the stored set, not our cache of it: another window may have
  // changed a different preference a moment ago (uistate.js, New Window).
  saveUiState({ settings: { ...(freshShared("settings") || getUiState().settings || {}), ...changed } });
  // A key the config file pins goes back to the file too, or its next save
  // (or the next launch) would put the old value back.
  const toFile = {};
  for (const k of Object.keys(changed)) if (Object.hasOwn(fileLayer, k)) toFile[k] = changed[k];
  if (Object.keys(toFile).length) {
    fileLayer = { ...fileLayer, ...toFile };
    fileWriter?.(toFile);
  }
  for (const fn of listeners) fn(changed, cache);
}

// Another window changed a preference: adopt it here and tell the same
// subscribers a local change would, so a theme or font picked there repaints
// this window too.
onSharedChange((keys) => {
  if (!keys.includes("settings")) return;
  const next = layered(DEFAULTS, getUiState().settings, fileLayer);
  const changed = diffKeys(cache, next);
  if (!Object.keys(changed).length) return;
  cache = next;
  for (const fn of listeners) fn(changed, cache);
});

/// Put every preference back to its shipped default (the modal's Reset).
export function resetSettings() {
  setSettings({ ...DEFAULTS });
}

/// Subscribe to preference changes. Returns an unsubscribe function.
export function onSettingsChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/// Paint the preferences that are pure CSS: the app-wide scale (the root
/// font-size every rem in the stylesheet resolves against), the two font
/// stacks (mono for the terminal, the editor and every mono readout; ui for
/// the app chrome) and the editor's font size. Called at boot and on every
/// relevant change.
export function applyCssSettings() {
  const root = document.documentElement;
  // Percent, not px: the browser's own text-size preference stays the base.
  // The phone ignores UI scale (Q21) and follows Dynamic Type instead.
  root.style.fontSize = `${isPhone ? rootScale(textSize) : cache.uiScale}%`;
  // An empty family clears the override and falls back to the :root stack.
  // String() because the value comes back out of localStorage.
  for (const [key, prop] of [["fontMono", "--font-mono"], ["fontUi", "--font-ui"]]) {
    const family = String(cache[key] ?? "").trim();
    if (family) root.style.setProperty(prop, family);
    else root.style.removeProperty(prop);
  }
  // rem so the editor rides the app scale like everything else; the modal's
  // number is still "px at 100%".
  root.style.setProperty("--editor-font-size", `${cache.editorFontSize / 16}rem`);
}

/// The material the glass surfaces wear: "solid" at a transparency of 0 (or
/// anything that isn't a positive number), or whenever the OS reduces
/// transparency (`reduces`, systemReduces' answer) — else "frost". Pure, for
/// tests.
export function glassMode(transparency, reduces) {
  return reduces || !(Number(transparency) > 0) ? "solid" : "frost";
}

/// How far toward the full frost the glass is drawn at `transparency`
/// (0–100), as the three percentages index.html's glass recipes mix with:
/// the sidebar's tint over its solid --bg-alt, and the panels' --bg over
/// what's behind them, in a dark and a light appearance (80% and 84% at full
/// glass). index.html's head script paints the same before first paint.
/// Pure, for tests.
export function glassMix(transparency) {
  const t = Math.max(0, Math.min(100, Number(transparency) || 0)) / 100;
  return {
    "--glass-mix": `${Math.round(100 * t)}%`,
    "--panel-mix": `${Math.round(100 - 20 * t)}%`,
    "--panel-mix-light": `${Math.round(100 - 16 * t)}%`,
  };
}

const reduceQuery = globalThis.matchMedia?.("(prefers-reduced-transparency: reduce)") ?? null;

/// Where index.html's head script finds the OS's last answer before any
/// module runs, so a Mac that reduces never paints a frosted first frame.
/// "1" or "0"; written below.
export const OS_REDUCE_KEY = "termhut.osReduceTransparency";

// AppKit's own answer on the macOS app (src-tauri/src/reduce_transparency.rs),
// null elsewhere. A WKWebView may not know the media feature — or parse it
// without following the switch — so either saying reduce counts.
// Seeded from the last launch's answer so boot doesn't flip once it arrives.
let osReduces = null;
try {
  const seen = globalThis.localStorage?.getItem(OS_REDUCE_KEY);
  if (seen === "1" || seen === "0") osReduces = seen === "1";
} catch {
  // no storage: wait for the native answer
}

/// Whether the OS asks for reduced transparency: the media query (macOS's
/// switch, as a WebKit page sees it) or AppKit's own answer in the macOS app.
/// Either forces solid, whatever the slider says. Pure, for tests.
export function systemReduces({ mediaReduces, osReduces }) {
  return !!mediaReduces || osReduces === true;
}

/// Paint the glass as html[data-glass] (index.html keys every glass
/// surface's opaque fallback off `[data-glass="solid"]`) and how much of it
/// there is (glassMix). Called at boot and on a transparency change; the OS
/// setting is followed live.
export function applyGlass() {
  paintGlass(cache.transparency);
}

/// Paint the glass at `transparency` without storing it — what the
/// Transparency slider shows while it is dragged (settingsModal.js).
export function paintGlass(transparency) {
  const root = document.documentElement;
  root.dataset.glass = glassMode(transparency, systemReduces({ mediaReduces: reduceQuery?.matches, osReduces }));
  for (const [k, v] of Object.entries(glassMix(transparency))) root.style?.setProperty(k, v);
}
reduceQuery?.addEventListener?.("change", () => {
  if (typeof document !== "undefined") applyGlass();
});

// The macOS app (html.mac, from index.html's head script): ask AppKit now
// and hear its change notification. The iOS app asks UIKit
// (UIAccessibility.isReduceTransparencyEnabled) now and again each time it
// comes back to the foreground, which is when Settings can have changed it.
// Linux and the browser follow the media query alone.
const askOs = () => {
  const cl = typeof document !== "undefined" ? document.documentElement?.classList : null;
  if (cl?.contains("mac")) return "mac";
  return cl && globalThis.__HUT_MOBILE__ === "ios" && (cl.contains("mobile") || cl.contains("ipad")) ? "ios" : null;
};
if (askOs()) {
  const take = (on) => {
    osReduces = !!on;
    try {
      globalThis.localStorage?.setItem(OS_REDUCE_KEY, osReduces ? "1" : "0");
    } catch {
      // non-fatal: the next boot asks again
    }
    applyGlass();
  };
  import("./tauri.js")
    .then(({ invoke, listen }) => {
      const ask = () => invoke("os_reduce_transparency").then(take, () => {});
      ask();
      Promise.resolve(listen("os://reduce-transparency", (e) => take(e.payload))).catch(() => {});
      if (askOs() === "ios") Promise.resolve(listen("app://resumed", ask)).catch(() => {});
    })
    .catch(() => {});
}

// The phone follows iOS's accessibility settings (accessibility.html;
// mobileA11y.js): html[data-contrast="more"] for Increase Contrast (UIKit's
// answer, or `prefers-contrast: more` in a browser), html[data-ax] with the
// size's name at AX1–AX5, html[data-vo] while VoiceOver runs, and the type
// scales as --m-type (the content's), --m-bar-type and --m-chrome-type (the
// bars' and the session chrome's, capped). Neither native answer pushes a
// change, so they're asked at boot and again on `app://resumed`, when
// Settings can have changed them, as os_reduce_transparency is above.
const contrastQuery = globalThis.matchMedia?.("(prefers-contrast: more)") ?? null;
let osContrast = false;
let osVoiceOver = false;

/// Paint the phone's accessibility attributes from what is known now.
/// Nothing off the phone.
export function applyA11y() {
  if (!isPhone || typeof document === "undefined") return;
  const root = document.documentElement;
  const attrs = a11yAttrs({ size: textSize, increaseContrast: osContrast, mediaContrast: !!contrastQuery?.matches, voiceOver: osVoiceOver });
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) delete root.dataset[k];
    else root.dataset[k] = v;
  }
  root.style.setProperty("--m-type", String(typeScale(textSize)));
  root.style.setProperty("--m-bar-type", String(barScale(textSize)));
  root.style.setProperty("--m-chrome-type", String(chromeScale(textSize)));
}

if (isPhone && typeof document !== "undefined") {
  applyA11y();
  contrastQuery?.addEventListener?.("change", applyA11y);
  import("./tauri.js")
    .then(({ invoke, listen }) => {
      const ask = (cmd, set) =>
        Promise.resolve()
          .then(() => invoke(cmd))
          .then((on) => !!on, () => false)
          .then((on) => {
            set(on);
            applyA11y();
          });
      const askAll = () => {
        ask("os_increase_contrast", (on) => (osContrast = on));
        ask("os_voiceover", (on) => (osVoiceOver = on));
      };
      askAll();
      Promise.resolve(
        listen("app://resumed", () => {
          // The text size may have changed in Settings meanwhile.
          const size = axSize(measureBodyPx());
          if (size !== textSize) {
            textSize = size;
            applyCssSettings();
            applyA11y();
          }
          askAll();
        }),
      ).catch(() => {});
    })
    .catch(() => {});
}

/// The terminal's font size in device px. xterm sizes its canvas off a raw
/// number rather than the CSS cascade, so the app scale is folded in here —
/// every consumer that hands xterm a fontSize must use this, not the raw
/// setting.
export function termFontPx() {
  // The phone ignores UI scale (Q21): the terminal's size is its own setting.
  return Math.round(cache.termFontSize * (isPhone ? 100 : cache.uiScale)) / 100;
}

/// The resolved mono stack, for consumers (xterm) that need a concrete value
/// rather than a var() reference. Read after applyCssSettings.
export function monoStack() {
  return cssStack("--font-mono");
}

/// The resolved chrome stack. Only the font loader needs this — everything in
/// the CSS inherits var(--font-ui) directly.
export function uiStack() {
  return cssStack("--font-ui");
}

function cssStack(prop) {
  return getComputedStyle(document.documentElement).getPropertyValue(prop).trim();
}

/// The heads of the two default stacks in :root, named here so the settings
/// modal's font menus can't drift from what's actually shipped. Both are
/// bundled as woff2 (ui/typefaces/typefaces.css).
export const MONO_FAMILY = "Maple Mono NF";
export const UI_FAMILY = "Oak Sans";

// Glyphs chosen to render at visibly different widths across families.
const PROBE = "MWil1i0Oo@#%mmmmmmmmwww";
let _probe = null; // one canvas, reused — fontAvailable runs per keystroke

/// Whether a family renders *right now* — either a system font, or one
/// fontloader.js has already loaded off disk. A family the user has installed in
/// ~/Library/Fonts but that nobody has loaded yet reads as unavailable here,
/// which is why the settings modal asks the Rust-side index instead of using
/// this on its own.
///
/// document.fonts.check() can't answer this (WebKit reports on the whole fallback
/// list, so it's true for every name), so measure: a family that resolves renders
/// the probe at its own width against every generic fallback, while a missing one
/// just inherits each fallback's width.
export function fontAvailable(family) {
  const name = String(family ?? "").trim();
  if (!name) return false;
  _probe ??= document.createElement("canvas").getContext("2d");
  if (!_probe) return true; // can't measure — assume present rather than nag
  const width = (stack) => {
    _probe.font = `72px ${stack}`;
    return _probe.measureText(PROBE).width;
  };
  const quoted = /^["']/.test(name) ? name : `"${name}"`;
  return ["monospace", "serif", "sans-serif"].some(
    (generic) => width(`${quoted}, ${generic}`) !== width(generic),
  );
}
