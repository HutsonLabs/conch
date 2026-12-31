// The settings modal — the titlebar gear, cmd+, and the
// Conch ▸ Settings… menu item all land here.
//
// The form is generated from the SECTIONS schema below rather than hand-built
// markup, so adding a preference is one entry here plus its default in
// settings.js. Every control writes through setSettings on input, which
// applies live — hence Done rather than Save.
//
// The schema is also a router. Each section is a pane behind a rail item, and
// **only the pane you are looking at is mounted**: a pane is built the first
// time it is selected and cached from then on. That is not a rendering nicety
// — two of these rows (updates, the th symlink) probe the backend
// to paint themselves, and a flat form fired them all the moment the gear
// was clicked. Now the probe happens when you go looking for its answer.
//
// Each pane is titled groups of rows on cards. A row shows its label, a hint
// clipped to one line (ⓘ opens it), a dot and a Reset when it differs from the
// default, and its control. Search lists matching rows from every pane at
// once; the resets live in the ⋯ menu. On a phone the rail is the root list,
// and a pane slides in over it with a back button — iOS Settings' shape.
//
// Deep links: openSettings("terminal") opens that pane, and a bare ⌘, reopens
// whichever pane you left (uistate's `settingsPane`). Ids of panes that were
// folded into others (MOVED) still work, and light the row they meant.
import { div, el, mkBtn } from "./dom.js";
import { asDialog, isTraceUi } from "./a11y.js";
import {
  DEFAULTS,
  settings,
  setSettings,
  paintGlass,
  resetSettings,
  onSettingsChange,
  fontAvailable,
  MONO_FAMILY,
  UI_FAMILY,
} from "./settings.js";
import { getUiState, saveUiState } from "./uistate.js";
import { APP_FAMILIES, userFamilies } from "./fontloader.js";
import { isMobile, isIpad } from "./platform.js";
import { invoke } from "./tauri.js";
import { omarchySource } from "./omarchyTheme.js";
import { DEFAULT_SOURCE, DEFAULT_THEME_ID, applyTheme, cardColors, catalogNow, fromSource, loadCatalog, resolveTheme } from "./themes.js";
import { confirmDialog } from "./toast.js";
import { FAMILIES, countLabel, previewGate, themeMatches, toggleFamily } from "./themePicker.js";
import { serverDirSetting } from "./remoteIncident.js";
import { accelFromEvent, accelLabel } from "./quickTerm.js";
import { quickHotkeyProblem } from "./quickSync.js";
import { claudeSkinStatus, onClaudeSkinStatus, skinPayload } from "./claudeSkin.js";
import {
  APP_ICON_IDS, DEFAULT_APP_ICON, appIconArt, appIconChoosable, appIconName, appIconShown, appIconValue, restyles,
} from "./appIcons.js";
import { appIconStyle } from "./appIconSync.js";
import { lockedKey } from "./sidebarTabs.js";
import { FETCH_MINUTES } from "./autoFetch.js";
import { enabledAfter, installConfirm, jjLine, kitToggleIntent, kitToggleView, versionLine } from "./kit.js";
import { agentViewRow, claudeLine, footer as modsFooter, forHost, modHostsNow, modRows, needsKit, NO_HOST, onModHosts } from "./claudeMods.js";
import { CARD_KEYS, hiddenCards } from "./claudeModsModel.js";
import { remoteKey } from "./remoteStatus.js";

/// Why matching Claude Code does nothing on this machine, or null.
function claudeSkinProblem() {
  const st = claudeSkinStatus();
  if (!st || settings().claudeSkin === false) return null;
  if (st.error) return `Couldn't update Claude Code: ${st.error}`;
  if (!st.installed) return "Claude Code isn't installed on this machine, so there's nothing to match here.";
  return null;
}

// The row types that are not a stored preference: each reports on something
// outside the app (a symlink, a binary, the running version) and acts on it,
// so neither the DEFAULTS check nor Reset applies to them.
// kit's switch is one too: what it shows is installed.json, and turning it
// runs an install, so a Reset can't simply put the setting back.
// So is the Claude mods list: each switch is Claude Code's own setting.
const UNSTORED = ["cli", "updates", "kit", "kitVersion", "claudeMods"];

// The font menus: the families the app ships first, then every installed one
// (src-tauri/src/fonts.rs font_families). Only the bundled two are certain, so
// a stored family the machine doesn't have — set on another Mac, or since
// uninstalled — stays selected and says so rather than silently rendering the
// fallback.
//
// The check can't be fontAvailable() alone: a user-installed family only becomes
// measurable once fontloader.js has injected it. The Rust-side list is the
// authority, so ask it and keep fontAvailable() for anything it missed. Primed
// at import so the answer is already in hand by the time the modal opens.
let installedNames = null; // family names as the fonts spell them, or null until loaded
let installed = null; // the same, lowercased
userFamilies().then((list) => {
  installedNames = list;
  installed = new Set(list.map((n) => n.toLowerCase()));
  openModal?.refreshWarnings();
});

const isInstalled = (name) =>
  APP_FAMILIES.has(name.toLowerCase()) || installed?.has(name.toLowerCase()) || fontAvailable(name);

// Until the list lands, say nothing rather than flash a wrong warning.
/// The sidebar tab switches' lock: the last one on can't go off.
const sidebarTabLock = (key) =>
  lockedKey(settings()) === key ? "At least one sidebar tab stays on. Turn another on first." : "";

const missingFont = (value) => {
  const name = value.trim();
  if (!name || installed === null) return null;
  return isInstalled(name) ? null : `"${name}" isn't installed — using the fallback.`;
};

// One glyph per pane, drawn at 12px by .settings-tab-ic and set via innerHTML
// (the CHECK_SVG precedent in dom.js). In currentColor so a rail item's own
// state — resting, hovered, selected — colors its icon with its label.
// Tabler unless noted; each keeps its source's viewBox and stroke.
const svg = (inner, viewBox = "0 0 24 24") =>
  `<svg viewBox="${viewBox}" aria-hidden="true">${inner}</svg>`;
const stroked = (d) =>
  svg(
    '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" ' +
      `stroke-width="2">${d.map((p) => `<path d="${p}"/>`).join("")}</g>`,
  );

const ICONS = {
  // Tabler "adjustments-horizontal" — the odds and ends that are about the
  // install rather than any one surface: updates, the th command, remote hosts.
  general: stroked([
    "M12 6a2 2 0 1 0 4 0a2 2 0 1 0-4 0M4 6h8m4 0h4",
    "M6 12a2 2 0 1 0 4 0a2 2 0 1 0-4 0M4 12h2m4 0h10",
    "M15 18a2 2 0 1 0 4 0a2 2 0 1 0-4 0M4 18h11m4 0h1",
  ]),
  // Tabler "palette".
  appearance: stroked([
    "M12 21a9 9 0 0 1 0-18c4.97 0 9 3.582 9 8c0 1.06-.474 2.078-1.318 2.828S17.693 15 16.5 15H14" +
      "a2 2 0 0 0-1 3.75A1.3 1.3 0 0 1 12 21",
    "M7.5 10.5a1 1 0 1 0 2 0a1 1 0 1 0-2 0m4-3a1 1 0 1 0 2 0a1 1 0 1 0-2 0m4 3a1 1 0 1 0 2 0a1 1 0 1 0-2 0",
  ]),
  // Tabler "terminal-2", the Terminal pane header's own glyph (index.html).
  terminal: stroked([
    "M8 9l3 3l-3 3",
    "M13 15l3 0",
    "M3 4m0 2a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2z",
  ]),
  // Tabler "code".
  editor: stroked(["m7 8l-4 4l4 4m10-8l4 4l-4 4M14 4l-4 16"]),
  // Tabler "keyboard".
  keys: stroked([
    "M2 8a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z",
    "M6 10v.01M10 10v.01M14 10v.01M18 10v.01M6 14v.01M18 14v.01M10 14l4 .01",
  ]),
  // Tabler "git-branch".
  git: stroked([
    "M5 18a2 2 0 1 0 4 0a2 2 0 1 0-4 0M5 6a2 2 0 1 0 4 0a2 2 0 1 0-4 0m10 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0",
    "M7 8v8m2-10h8a2 2 0 0 1 2 2v1a5 5 0 0 1-5 5H9",
  ]),
  // Tabler "bell", the titlebar bell's own glyph (notifyUi.js).
  notifications: stroked([
    "M10 5a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3a4 4 0 0 0 2 3H4a4 4 0 0 0 2-3v-3a7 7 0 0 1 4-6",
    "M9 17v1a3 3 0 0 0 6 0v-1",
  ]),
  // Tabler "checklist": the standards kit holds every repo to.
  kit: stroked([
    "M9.615 20h-2.615a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2h8a2 2 0 0 1 2 2v8",
    "M14 19l2 2l4 -4",
    "M9 8h4m-4 4h2",
  ]),
  // Tabler "puzzle": a Claude Code plugin, fitted in.
  claudeMods: stroked([
    "M4 7h3a1 1 0 0 0 1 -1v-1a2 2 0 0 1 4 0v1a1 1 0 0 0 1 1h3a1 1 0 0 1 1 1v3a1 1 0 0 0 1 1h1" +
      "a2 2 0 0 1 0 4h-1a1 1 0 0 0 -1 1v3a1 1 0 0 1 -1 1h-3a1 1 0 0 1 -1 -1v-1a2 2 0 0 0 -4 0v1" +
      "a1 1 0 0 1 -1 1h-3a1 1 0 0 1 -1 -1v-3a1 1 0 0 1 1 -1h1a2 2 0 0 0 0 -4h-1a1 1 0 0 1 -1 -1v-3a1 1 0 0 1 1 -1",
  ]),
  // Tabler "microscope".
  experiments: stroked([
    "M5 21h14M6 18h2m-1 0v3m2-10l3 3l6-6l-3-3zm1.5 1.5L9 14m8-11l3 3m-8 15a6 6 0 0 0 3.715-10.712",
  ]),
};

// A hint longer than this is clipped to one line behind an ⓘ that opens it.
// By length rather than measured overflow: the pane is built hidden, before
// layout, and a hint that only just fits is better left whole anyway.
const LONG_HINT = 64;

/// One pane: titled groups of rows. `fields` is the groups flattened, which is
/// what search, Reset and the defaults check walk; each field learns its group
/// and section so a search result can say where it lives.
const section = (s) => {
  const groups = s.groups.filter((g) => g.fields.length);
  const out = { ...s, groups, fields: groups.flatMap((g) => g.fields) };
  for (const g of groups) for (const f of g.fields) Object.assign(f, { group: g.title, section: s.id });
  return out;
};

// One entry per pane. `id` is what a deep link names and what uistate
// remembers; `groups` are the titled cards the pane shows, each a list of
// fields. A field marked `desktop` does nothing on a phone (forPhone below
// drops it there). A section that outgrows a field list can carry a
// `render(pane)` instead of (or beside) its groups — the escape hatch for a
// pane that is more than a form. A section with nothing in it is not shown.
export const SECTIONS = [
  section({
    id: "general",
    title: "General",
    icon: ICONS.general,
    groups: [
      // GUI only: a browser page served by `th web` can't swap the .app, and
      // the app-menu entry point this mirrors doesn't exist there either.
      // __TAURI__ is already settled at import time (withGlobalTauri injects
      // before scripts).
      { title: "Updates", fields: window.__TAURI__
        ? [{ key: "updates", type: "updates", label: "Version", desktop: true }]
        : [] },
      { title: "Shell command", fields: [
        { key: "cliLink", type: "cli", label: "conch on your PATH", desktop: true,
          hint: "Puts conch (and th, its old name) on your PATH so any shell can drive the app." },
      ] },
      { title: "Remote", fields: [
        { key: "remoteServerDir", type: "text", label: "Server directory",
          placeholder: "~/.hutsonlabs/conch/server (default)",
          hint: "Where Conch installs its server on remote servers, for a host whose home " +
            "directory can't run programs (mounted noexec). An absolute path, or one under ~/. " +
            "Used for every install from the next connect on.",
          // The installer refuses anything else, and a remedy never sends it.
          validate: (v) => (v.trim() && !serverDirSetting(v) ? "Use an absolute path, or one under ~/" : "") },
      ] },
    ],
  }),
  section({
    id: "appearance",
    title: "Appearance",
    icon: ICONS.appearance,
    groups: [
      // The phone has its own shell: no top bar to hide, no edge to peek
      // from. The iPad has the Mac's, but iPadOS draws the window controls,
      // and without a keyboard the Settings button is the only way in here.
      { title: "Layout", fields: [
        { key: "topbarPinned", type: "toggle", label: "Pin the top bar", desktop: true, ipad: true,
          hint: "Off, the bar stays hidden until you point at the window's top edge." },
        { key: "windowControlsKeep", type: "toggle", label: "Show window controls when top bar and sidebar are hidden", desktop: true,
          hint: "On, they stay where the pinned top bar has them. Off, they hide with the bar." },
        { key: "sidebarPinned", type: "toggle", label: "Pin the sidebar", desktop: true, ipad: true,
          hint: "Open at launch. ⌘B pins and unpins it too." },
        { key: "sidebarPeek", type: "toggle", label: "Peek the sidebar from the left edge", desktop: true, ipad: true,
          hint: "With the sidebar unpinned, pointing at the window's left edge slides it out." },
        // The sidebar's tabs: one of the two always stays (the last switch
        // locks); with one left, the switcher goes and its view moves up.
        // One row, a switch per tab (`items`); its key names the row, not a
        // stored value.
        { key: "sidebarTabs", type: "toggles", label: "Sidebar tabs", desktop: true, ipad: true,
          hint: "Hide the tab you don't use. The switcher goes and the other view moves up.",
          items: [
            { key: "sidebarFiles", label: "Repo Files", lock: sidebarTabLock },
            { key: "sidebarGit", label: "Git Management", lock: sidebarTabLock },
          ] },
        { key: "tabsHideSingle", type: "toggle", label: "Hide tabs with one tab open", desktop: true, ipad: true,
          hint: "The tab row comes back with a second tab (⌘T, or a file opened)." },
        { key: "topbarCrumbs", type: "toggle", label: "Breadcrumb", desktop: true, ipad: true,
          hint: "Server › project › branch, and the branch's changes." },
        { key: "topbarBell", type: "toggle", label: "Notifications bell", desktop: true, ipad: true,
          hint: "Off, notifications still pop up; ⌘⇧B opens the list." },
        { key: "topbarTools", type: "toggle", label: "Settings button", desktop: true,
          hint: "⌘, opens Settings either way." },
        { key: "topbarLsp", type: "toggle", label: "Language server status", desktop: true, ipad: true,
          hint: "Whether the file in front has a server running, and its menu: install, restart, turn off." },
      ] },
      { title: "Fonts", fields: [
        { key: "fontUi", type: "font", label: "Interface font",
          builtIn: [UI_FAMILY, MONO_FAMILY],
          hint: "Labels, buttons and menus.",
          warn: missingFont },
        { key: "fontMono", type: "font", label: "Mono font",
          builtIn: [MONO_FAMILY],
          hint: "Shared by the terminal, the editor and every mono readout.",
          warn: missingFont },
      ] },
      { title: "Size", fields: [
        // The iPhone's text follows Dynamic Type instead (Q21; settings.js
        // ignores the value there); the iPad keeps it.
        { key: "uiScale", type: "number", label: "UI scale", min: 50, max: 200, step: 10,
          unit: "%", slider: true, notIphone: true, hint: "The whole app — ⌘+ / ⌘− / ⌘0 adjust it too." },
        { key: "termFontSize", type: "number", label: "Terminal text", min: 8, max: 32, unit: "px" },
        { key: "editorFontSize", type: "number", label: "Editor text", min: 8, max: 32, unit: "px" },
      ] },
      // The Dock's icon: the macOS app only (appIconSync.js); `th web`, the
      // phone, the iPad and Linux have none to choose.
      { title: "App icon", fields: appIconChoosable()
        ? [{ key: "appIcon", type: "appIcons", label: "App icon", desktop: true,
          hint: "The icon Conch shows in the Dock. Midnight is the one it ships with." }]
        : [] },
      // Last on the pane: the grid scrolls in place, so it sits at the
      // bottom, below every other row.
      { title: "Theme", fields: [
        // The phone has no glass to thin (html.mobile paints solid).
        { key: "transparency", type: "transparency", label: "Transparency", desktop: true, ipad: true,
          hint: "Glass for the sidebar and panels. 0 is solid. The system's Reduce transparency makes it solid too." },
        { key: "theme", type: "themes", label: "Theme",
          hint: "Default and every Gogh theme. Rest the pointer on one to preview, click to keep; the terminal and the editor follow." },
      ] },
    ],
  }),
  section({
    id: "terminal",
    title: "Terminal",
    icon: ICONS.terminal,
    groups: [
      { title: "Display", fields: [
        { key: "termCursorStyle", type: "segmented", label: "Cursor",
          options: [["block", "block"], ["bar", "bar"], ["underline", "underline"]] },
        { key: "termCursorBlink", type: "toggle", label: "Blink cursor" },
        { key: "termImages", type: "toggle", label: "Inline images",
          hint: "Draw sixel and iTerm2 images (imgcat, chafa, plots) where they're printed." },
        { key: "termLigatures", type: "toggle", label: "Ligatures",
          hint: "Draw => != :: -> joined, as the editor does. " +
            "A typeface without them draws the characters as before." },
      ] },
      { title: "Accessibility", fields: [
        { key: "termScreenReader", type: "select", label: "Screen reader support",
          options: [
            ["auto", "on while VoiceOver is"],
            ["on", "on"],
            ["off", "off"],
          ],
          hint: "Lets VoiceOver read the terminal's rows and hear new output. " +
            "Costs a little memory per terminal, so it follows VoiceOver by default." },
        { key: "termMinContrast", type: "select", numeric: true, label: "Minimum text contrast",
          options: [
            ["1", "as the theme draws it"],
            ["3", "3:1"],
            ["4.5", "4.5:1 (WCAG AA)"],
            ["7", "7:1 (WCAG AAA)"],
          ],
          hint: "Lightens or darkens text a theme draws too faint against its background. " +
            "Increase contrast in System Settings raises it to 7:1." },
      ] },
      { title: "Behavior", fields: [
        { key: "termOptionMeta", type: "segmented", label: "Option as Meta",
          options: [["both", "both"], ["left", "left only"], ["off", "off"]],
          hint: "Meta sends ⌥b, ⌥f and ⌥↩ to the shell and agents as Esc-prefixed keys. " +
            "Left only keeps the right Option for typing # @ [ { on UK, German and similar layouts." },
        { key: "termCopyOnSelect", type: "toggle", label: "Copy on select",
          hint: "Selecting text in the terminal copies it to the clipboard." },
        { key: "termBlocks", type: "toggle", label: "Command blocks",
          hint: "Exit and duration on every command, the command pinned while you scroll its output, " +
            "and block actions (⇧⌘↑ selects). Needs shell integration (OSC 133)." },
        { key: "shellIntegration", type: "toggle", label: "Shell integration", desktop: true,
          hint: "Start zsh, bash or fish, here or on a remote host, with the command marks and cwd reports blocks need, " +
            "without touching your dotfiles. Applies to shells opened from now on (a persistent shell keeps what it started with)." },
        { key: "termScrollback", type: "number", label: "Scrollback", min: 100, max: 200000,
          step: 1000, unit: "lines" },
      ] },
      { title: "Persistent shells", fields: [
        { key: "termConfirmClose", type: "toggle", label: "Ask before closing a busy tab",
          hint: "Off: closing a tab ends its shell straight away, even with a command or an agent running in it." },
        { key: "termRetainAnchors", type: "number", label: "Parked projects", min: 0, max: 8,
          hint: "Shells (and scrollback) kept alive for projects you switch away from; the oldest beyond this is hung up. " +
            "Closing a tab, the last one too, ends its shell." },
      ] },
      { title: "Idle sessions", fields: [
        { key: "sessionsIdleMinutes", type: "number", label: "Idle after", min: 5, max: 1440, step: 5,
          unit: "minutes",
          hint: "What Stop idle (⌘⇧U) reaches: shells at a prompt and " +
            "finished agents this quiet, open in a tab or not." },
        { key: "sessionsAutoStopHours", type: "number", label: "Stop idle shells after", min: 0, max: 168,
          unit: "hours",
          hint: "Stop shells at a prompt that no tab shows once they've been quiet this long. " +
            "0 is off. Agents are never stopped on their own." },
      ] },
      // GUI only, like Updates: a served browser page has no hotkey to set.
      { title: "Quick terminal", fields: window.__TAURI__
        ? [
            { key: "quickTerminal", type: "toggle", label: "Quick terminal", desktop: true,
              hint: "A hotkey that drops a shell down from the top of the screen, from any " +
                "app, in the active project — the same shell every time, kept in its shell holder." },
            { key: "quickHotkey", type: "hotkey", label: "Hotkey", desktop: true,
              hint: "Click, then press the keys. Needs ⌃, ⌥ or ⌘ (or an F-key).",
              // Rust's answer to the last push (quickSync.js): another app
              // holding the keys is only knowable by trying to take them.
              warn: () => quickHotkeyProblem() },
            { key: "quickHideOnBlur", type: "toggle", label: "Hide when you click away", desktop: true,
              hint: "Put it away when you click into another window." },
          ]
        : [] },
            // Claude Code wears the app's theme (claudeSkin.js). The phone has no
      // machine of its own for Claude Code to run on.
      { title: "Claude Code", fields: [
        { key: "claudeSkin", type: "claudeSkin", label: "Match Claude Code to your theme", desktop: true,
          hint: "Claude Code takes your theme’s colors as its “Conch” theme, on this machine and your servers. " +
            "Running sessions update live as you pick a theme; switching this on or off applies to the next session. " +
            "Off puts back the theme Claude Code had before.",
          warn: () => claudeSkinProblem() },
      ] },
    ],
  }),
  section({
    id: "editor",
    title: "Editor",
    icon: ICONS.editor,
    groups: [
      { title: "Typing", fields: [
        { key: "editorKeymap", type: "select", label: "Keybindings",
          options: [
            ["default", "standard (VS Code-style)"],
            ["vim", "vim"],
            ["emacs", "emacs"],
          ],
          hint: "vim and emacs sit on top of the standard set. In vim, :w saves. " +
            "⌘⇧/ lists every chord." },
        { key: "editorTabSize", type: "number", label: "Indent width", min: 1, max: 8, unit: "spaces" },
        { key: "editorWrap", type: "toggle", label: "Word wrap" },
        { key: "editorCompletion", type: "toggle", label: "Words and snippets",
          hint: "Complete from the words already in the file and a snippet set per " +
            "language, whether or not a language server is installed. In prose " +
            "(markdown, plain text) only on ⌃Space." },
        { key: "editorGhostText", type: "select", label: "AI inline completion", desktop: true,
          options: [
            ["off", "off"],
            ["manual", "on request (⌥\\)"],
            ["auto", "automatic"],
          ],
          hint: "A dim suggestion after the caret, from your own claude CLI and " +
            "its credentials — Tab accepts, Esc dismisses. Automatic asks on " +
            "its own when you pause at the end of a line." },
        { key: "editorFormatOnSave", type: "toggle", label: "Format on save",
          hint: "Run the language server's formatter when you press ⌘S. Autosave " +
            "never reformats, and a file with no server for it saves unchanged." },
      ] },
      { title: "View", fields: [
        { key: "editorSticky", type: "toggle", label: "Sticky scroll",
          hint: "Pin the enclosing function and block headers above the code." },
        { key: "editorBreadcrumbs", type: "toggle", label: "Breadcrumbs",
          hint: "Show file › class › method for the caret in the editor header; " +
            "click a crumb to pick among its siblings. ⌘⇧O lists every symbol." },
        { key: "editorGitGutter", type: "toggle", label: "Git change marks",
          hint: "Mark added, modified and removed lines beside the line numbers; " +
            "click a mark to see or revert the change." },
        { key: "editorMinimap", type: "toggle", label: "Minimap",
          hint: "The whole file in miniature down the right edge, with changes and problems " +
            "marked. Click or drag it to scroll. Code only — markdown has its outline." },
        { key: "editorHints", type: "toggle", label: "Contextual hints", desktop: true,
          hint: "A one-line tip when a shortcut would have helped, here and in the project menu " +
            "and Sessions — each shown at most twice, and never again once you close it." },
      ] },
      { title: "Language servers", fields: [
        { key: "lspEnabled", type: "toggle", label: "Use language servers",
          hint: "Off falls cmd+click back to the text-search tier." },
        { key: "lspAutoInstall", type: "toggle", label: "Install servers automatically",
          hint: "When a workspace opens, install the language servers its files need — " +
            "with Homebrew or bun, on the workspace's own host. Progress shows in the " +
            "title bar; its × declines a server for good. Off leaves the status chip's " +
            "Install menu as the only route." },
        { key: "lspSignatureHelp", type: "toggle", label: "Signature help",
          hint: "Show a call's parameters while typing its arguments." },
      ] },
      { title: "Files", fields: [
        { key: "editorOpenExternal", type: "select", label: "Files the editor can't show", desktop: true,
          options: [
            ["ask", "ask before opening elsewhere"],
            ["always", "open in the default app"],
            ["never", "keep them here"],
          ],
          hint: "PDFs and binaries. Images, audio, video and notebooks always preview " +
            "in the pane; anything with no viewer falls back to a hex dump. Remote and " +
            "browser sessions have no desktop app to hand off to, so they preview either way." },
      ] },
    ],
  }),
  section({
    id: "git",
    title: "Git",
    icon: ICONS.git,
    groups: [
      { title: "Upstream", fields: [
        { key: "gitAutoFetch", type: "toggle", label: "Fetch automatically", desktop: true,
          hint: "Fetch every project's repo in the background, so the ↓ count shows upstream " +
            "commits without a manual Fetch. Remote projects are fetched while their server is " +
            "connected. A fetch never touches your files or branches." },
        { key: "gitAutoFetchMinutes", type: "select", numeric: true, label: "Fetch every", desktop: true,
          options: FETCH_MINUTES.map((m) => [String(m), `${m} minutes`]) },
        { key: "gitPullGuard", type: "toggle", label: "Warn before committing behind",
          hint: "When the branch is behind its upstream, Commit stops on a warning that offers " +
            "to merge first, or to commit anyway. Commits made in a terminal or by an agent " +
            "aren't checked." },
      ] },
      { title: "Version control", fields: [
        { key: "autoLand", type: "toggle", label: "Land agent work automatically",
          hint: "When an agent working in a jj workspace (.worktrees/<name>) finishes and goes idle, " +
            "its work lands on the branch picked beside the workspace's branch in the title bar " +
            "(the integration branch unless you pick another). A conflict stops it and says where " +
            "to resolve it. Off: use Land now in that menu. Where kit's Claude hooks are " +
            "installed, they land it and Conch shows what they did." },
      ] },
    ],
  }),
  section({
    // devkit's kit, bundled with the app (src-tauri/src/kit.rs): the switch
    // installs or removes its generic profile; kitUi.js shows what it reads
    // per project. Desktop only: it acts on this machine's ~/.claude.
    id: "kit",
    title: "Repo standards (kit)",
    icon: ICONS.kit,
    desktop: true,
    blurb:
      "kit holds every repo to the same standards for agent work: Claude Code hooks that guard " +
      "and land agent worktrees, jj workspaces, merge drivers, and a verify state for main. " +
      "While it's on, the title bar shows main's verify state and the project menu each " +
      "worktree's state. Local projects only.",
    groups: [
      { title: "kit", fields: [
        { key: "kitEnabled", type: "kit", label: "Repo standards", desktop: true,
          hint: "Installs kit's generic profile for every repo on this machine: Claude Code hooks " +
            "in ~/.claude/settings.json, jj config, skills, git merge drivers and a scheduled " +
            "reap. Off removes exactly what it added." },
        { key: "kitVersion", type: "kitVersion", label: "Version", desktop: true },
      ] },
    ],
  }),
  section({
    // Conch's Claude Code mods (claude-mods/, src-tauri/src/claude_mods.rs):
    // a plugin marketplace the app ships and registers with Claude Code at
    // launch; each switch installs, enables or disables one through
    // `claude plugin`. On an iPhone or iPad, a connected server's: they have
    // no Claude Code of their own.
    id: "claudeMods",
    title: "Claude mods",
    icon: ICONS.claudeMods,
    blurb:
      "Plugins for Claude Code that Conch ships: they let a Claude session drive its tab, " +
      "see other panes, run processes in a dock, and guard what it touches. Each is a " +
      "Claude Code plugin from the conch marketplace, on for every session on this machine.",
    phone: {
      blurb:
        "Plugins for Claude Code that Conch ships: they put a session's turn, usage and " +
        "waiting edits on its cards, show it as a chat, and guard what it touches. Each " +
        "switch is the server's own, for every Claude session there.",
    },
    groups: [
      { title: "Mods", fields: [
        { key: "claudeMods", type: "claudeMods", label: "Claude Code",
          hint: "Conch's Claude Code plugins: what Claude and its subagents are doing, what needs you and " +
            "what changed, on cards beside the terminal, with the buttons to act on it." },
      ] },
    ],
  }),
  section({
    id: "notifications",
    title: "Notifications",
    icon: ICONS.notifications,
    blurb:
      "Which messages you hear about, and which pop up under the bell. The bell keeps " +
      "every one it gets, and its Do not disturb holds all popups whatever these say.",
    groups: [
      { title: "Messages", fields: [
        { key: "notify.minimal", type: "toggle", label: "Minimal notifications",
          hint: "Only things that need fixing. No confirmations, and no status the app already shows." },
      ] },
      { title: "Pop up", fields: [
        { key: "notify.error", type: "toggle", label: "Errors",
          hint: "Something failed: a save, a push, a lost connection." },
        { key: "notify.done", type: "toggle", label: "Done",
          hint: "Something finished: copied, saved, pushed." },
        { key: "notify.connection", type: "toggle", label: "Connection",
          hint: "A remote request that timed out, a server that restarted. The titlebar chip shows the link either way." },
        { key: "ports.announce", type: "toggle", values: ["off", "toast"], label: "Ports",
          hint: "A port forwarded on its own, as one line that opens the Ports panel." },
      ] },
    ],
  }),
  section({
    // Every global shortcut, rebindable (keybindsUi.js). The pane writes the
    // config file's keybind lines; the iPad, which has a hardware keyboard
    // more often than not and no config file, keeps them in the UI state
    // (configSync.js writeKeybinds). Not on the phone. Loaded when first
    // shown: it reads the keymap, whose graph is the whole app's.
    id: "keys",
    title: "Key Bindings",
    icon: ICONS.keys,
    desktop: true,
    ipad: true,
    groups: [],
    render: (host) =>
      import("./keybindsUi.js")
        .then((m) => m.renderKeyBindings(host))
        .catch((e) => console.error("Key Bindings pane failed to load", e)),
  }),
  section({
    // Last on the rail on purpose: nothing here is load-bearing, and a pane
    // full of switches that change what the app *has* should not sit above the
    // panes that change how it behaves. Between trials it has no fields, and
    // so no rail item — an empty pane is a dead end, not a promise.
    id: "experiments",
    title: "Experiments",
    icon: ICONS.experiments,
    blurb:
      "Half-built surfaces, off by default. They work, but they haven't earned " +
      "their keyboard shortcut yet — expect them to change shape, or to leave.",
    groups: [],
  }),
];

/// Pane ids that were folded into another pane, so a deep link or a
/// remembered pane from before the regrouping lands on the row it meant.
export const MOVED = {
  lsp: ["editor", "lspEnabled"],
  cli: ["general", "cliLink"],
  remote: ["general", "remoteServerDir"],
  updates: ["general", "updates"],
};

const shown = (sections) => sections.filter((s) => s.fields.length || s.render);

/// The schema as a phone shows it: no field marked `desktop` — the rows
/// about this machine (the th symlink, the
/// updater; the App Store updates the app), the quick terminal's global
/// hotkey, the editor's shortcut tips (the phone layout hides them), inline
/// completion (it runs a local claude CLI) and the open-elsewhere choice
/// (every file there is remote, and remote files always preview). A group,
/// and then a section, left with nothing goes too.
///
/// A field marked `notIphone` goes on the iPhone only: UI scale, whose
/// place Dynamic Type takes there (Q21).
///
/// A section's `phone` replaces what of it reads differently there.
///
/// `ipad`: the iPad's schema — the same, but a pane marked `ipad` (Key
/// Bindings, the Layout rows) stays, and so do the `notIphone` fields.
export function forPhone(sections, { ipad = false } = {}) {
  return shown(
    // A whole pane marked `desktop` (Key Bindings, which writes the config
    // file the phone doesn't have) goes as well.
    sections.filter((s) => !s.desktop || (ipad && s.ipad)).map((s) => {
      const groups = s.groups
        .map((g) => ({ ...g, fields: g.fields.filter((f) => (!f.desktop || (ipad && f.ipad)) && !(f.notIphone && !ipad)) }))
        .filter((g) => g.fields.length);
      return { ...s, ...s.phone, groups, fields: groups.flatMap((g) => g.fields) };
    }),
  );
}

const SHOWN = isMobile ? forPhone(SECTIONS, { ipad: isIpad }) : shown(SECTIONS);

// Where a fresh ⌘, lands, and where an unknown id falls back to: the pane
// people come for most, and one that asks the backend nothing (General's rows
// probe the CLI link and the version).
const LANDING = "appearance";

/// The preferences a section owns — what "Reset <section>" puts back, and
/// nothing else. The theme's colors (themeSource) go with its id.
const storedKeys = (section) =>
  section.fields.filter((f) => !UNSTORED.includes(f.type))
    .flatMap((f) => (f.key === "theme" ? ["theme", "themeSource"] : fieldKeys(f)));

/// The stored keys one row writes: its own, or each of a grouped row's
/// switches (`items`, the Sidebar tabs row).
const fieldKeys = (f) => (f.items ? f.items.map((i) => i.key) : [f.key]);

// Search reaches the label, the hint and the group title — half of what a
// person searches for is only in the explanation — plus a few words people
// reach for that the copy doesn't use.
const SYNONYMS = {
  theme: "dark light color colour gogh palette",
  uiScale: "zoom size",
  transparency: "glass blur frosted translucent opaque solid vibrancy reduce",
  termFontSize: "font size",
  editorFontSize: "font size",
  editorKeymap: "vim emacs keys",
  editorTabSize: "tab spaces",
  topbarCrumbs: "location path breadcrumbs",
  sidebarTabs: "files git switcher tree changes",
  claudeMods: "claude mods plugins marketplace hooks reload-plugins agents agent view",
};
// Every theme the picker can show: Default, then Gogh's once the catalog
// has landed (it starts loading when the modal opens; a search typed before
// it arrives is re-run when it does).
const themeSources = () => [DEFAULT_SOURCE, ...(catalogNow() ?? [])];
/// The themes whose name holds `term` — what the settings search finds the
/// theme row by beyond its own words ("gruv" finds the Gruvbox cards).
const themesNamed = (term) => themeSources().filter((s) => s.name.toLowerCase().includes(term));
const wordsMatch = (f, term) =>
  [f.label, f.hint, f.group, SYNONYMS[f.key], ...(f.items ?? []).map((i) => i.label)]
    .filter(Boolean).join(" ").toLowerCase().includes(term);
const fieldMatches = (f, term) => wordsMatch(f, term) || (f.type === "themes" && themesNamed(term).length > 0);

const isChanged = (key) => JSON.stringify(settings()[key]) !== JSON.stringify(DEFAULTS[key]);
const fieldChanged = (f) => fieldKeys(f).some(isChanged);

let openModal = null;

// The hotkey's registration answers after the keystroke that changed it.
window.addEventListener?.("quick-hotkey-status", () => openModal?.refreshWarnings());

/// Open the settings modal, or focus the one already up (cmd+, twice, or the
/// gear while the menu item was used — only ever one).
///
/// `pane` deep-links to a section id ("terminal", "editor", …), or to one of
/// the MOVED ids, which opens its new pane on the row it meant. Without one the
/// modal reopens on the pane it was last left on — on a phone, on the list of
/// panes, the way iOS Settings always opens at its root.
/// `modHost`: the server (its conn) Claude mods opens on.
export function openSettings(pane, { modHost = null } = {}) {
  if (openModal) {
    if (pane && openModal.query) openModal.clearSearch();
    if (pane) openModal.showPane(pane);
    return openModal.panel.focus();
  }
  openModal = new SettingsModal(pane, modHost);
  openModal.open();
}

export function isSettingsOpen() {
  return !!openModal;
}

class SettingsModal {
  constructor(pane, modHost = null) {
    this.want = pane;
    this.modHost = modHost;
    this.panes = new Map(); // section id -> { el, section, rows, painters }
    this.tabs = new Map(); // section id -> rail button
    this.active = null;
    this.query = "";
    this.results = null; // the search-results pane while a query is up
    this.endPreviews = []; // the theme grids' hover previews, put back on close
    this.endModHosts = []; // the Claude mods rows' watches of the servers
  }

  open() {
    this.overlay = div("modal-overlay");
    this.panel = div("modal settings-modal");
    this.panel.tabIndex = -1;
    this.overlay.appendChild(this.panel);

    const head = div("settings-head");
    // The phone's way back from a pane to the list of panes; CSS hides it on
    // the desktop, where the rail is always in view.
    this.back = mkBtn("‹ Settings", "settings-back", () => this.toRoot());
    this.back.type = "button";
    this.title = el("h2", "modal-title", "Settings");
    head.append(this.back, this.title, this.searchBox(), this.moreMenu(),
      mkBtn("Done", "modal-btn primary settings-done", () => this.close()));
    this.panel.appendChild(head);

    const shell = div("settings-shell");
    this.rail = div("settings-rail");
    this.rail.setAttribute("role", "tablist");
    this.rail.setAttribute("aria-orientation", "vertical");
    this.rail.setAttribute("aria-label", "Settings sections");
    this.rail.addEventListener("keydown", (e) => this.onRailKey(e));
    for (const s of SHOWN) this.rail.appendChild(this.railItem(s));
    this.paneHost = div("settings-panes");
    shell.append(this.rail, this.paneHost);
    this.panel.appendChild(shell);

    // A phone opens on the list of panes unless sent somewhere; the desktop
    // always has a pane up beside the rail.
    if (isMobile && !this.want) {
      this.showPane(getUiState().settingsPane);
      this.toRoot();
    } else {
      this.showPane(this.want ?? getUiState().settingsPane);
    }

    // Every row's changed-dot follows the stored value, whoever moved it — a
    // control, a row's Reset, ⌘+ on the scale, another window.
    this.unsubscribe = onSettingsChange(() => {
      this.paintChanged();
      this.refreshWarnings();
    });

    // Escape closes the ⋯ menu if it is open, else the modal; so does a click
    // on the backdrop, never inside the panel. ⌘F is the search box, the way it
    // is the find bar everywhere else — and it has to be taken here, because
    // keys.js stands down while a modal is up.
    this.onKey = (e) => {
      if (document.querySelector(".confirm-overlay")) return; // a dialog on top owns the keys
      // kit trace's comment box has its own Esc, and Esc while commenting
      // leaves comment mode, not Settings (see traceView).
      if (isTraceUi(e.target) && e.target.closest(".dkt-compose")) return;
      if (e.key === "Escape" && this.traceWasOn) return;
      // Esc in a theme search with text in it clears the search, not Settings.
      if (e.key === "Escape" && e.target?.matches?.(".settings-theme-search") && e.target.value) {
        e.stopPropagation();
        e.preventDefault();
        e.target.value = "";
        e.target.dispatchEvent(new Event("input", { bubbles: true }));
        return;
      }
      if (e.key === "Escape") {
        e.stopPropagation();
        if (!this.menu.hidden) this.setMenu(false);
        else this.close();
      } else if (e.key === "f" && e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        this.search.focus();
        this.search.select?.();
      }
    };
    this.overlay.addEventListener("mousedown", (e) => {
      // While kit trace is commenting, a click is a pin, never a dismissal.
      if (e.target === this.overlay) { if (!document.documentElement.classList.contains("dkt-on")) this.close(); }
      else if (!this.menuWrap.contains(e.target)) this.setMenu(false);
    });
    document.addEventListener("keydown", this.onKey, true);

    document.body.appendChild(this.overlay);
    this.releaseDialog = asDialog(this.overlay, this.panel);
    this.panel.focus();
    this.traceView();

    // The Gogh catalog (ui/themes/gogh.json) loads now, not at
    // boot: the theme cards fill in when it lands, and a search typed before
    // then is asked again, so a theme name can find the theme row.
    loadCatalog()
      .then(() => {
        if (openModal === this && this.query) this.filter(this.search.value);
      })
      .catch((e) => console.warn("settings: the theme catalog didn't load", e));
  }

  searchBox() {
    const input = el("input", "settings-input settings-search");
    input.type = "search";
    input.spellcheck = false;
    input.autocapitalize = "off";
    input.placeholder = isMobile ? "Search" : "Search settings (⌘F)";
    input.setAttribute("aria-label", "Search settings");
    input.addEventListener("input", () => this.filter(input.value));
    this.search = input;
    return input;
  }

  /// The ⋯ menu: the two resets, kept out of the way. Neither is something
  /// you do often, and "Reset all" is not a button to have beside Done.
  moreMenu() {
    const wrap = div("settings-more");
    const btn = mkBtn("⋯", "settings-more-btn", () => this.setMenu(this.menu.hidden));
    btn.type = "button";
    btn.title = "More";
    btn.setAttribute("aria-label", "More settings actions");
    btn.setAttribute("aria-haspopup", "menu");
    btn.setAttribute("aria-expanded", "false");
    const menu = div("settings-menu");
    menu.setAttribute("role", "menu");
    menu.hidden = true;
    this.resetPaneItem = mkBtn("", "settings-menu-item", () => {
      this.setMenu(false);
      this.resetSection(SHOWN.find((s) => s.id === this.active));
    });
    const all = mkBtn("Reset all settings…", "settings-menu-item danger", async () => {
      this.setMenu(false);
      const ok = await confirmDialog({
        title: "Reset all settings?",
        body: "Every preference goes back to its default — theme, fonts, terminal and editor.",
        confirmLabel: "Reset all",
        danger: true,
      });
      if (!ok) return;
      resetSettings();
      this.remount();
    });
    for (const item of [this.resetPaneItem, all]) {
      item.type = "button";
      item.setAttribute("role", "menuitem");
    }
    menu.append(this.resetPaneItem, all);
    wrap.append(btn, menu);
    this.menu = menu;
    this.menuBtn = btn;
    this.menuWrap = wrap;
    return wrap;
  }

  setMenu(open) {
    if (open) {
      const s = SHOWN.find((x) => x.id === this.active);
      const keys = s ? storedKeys(s) : [];
      this.resetPaneItem.textContent = `Reset ${s?.title ?? ""} to defaults`;
      this.resetPaneItem.hidden = !keys.length || !!this.query;
    }
    this.menu.hidden = !open;
    this.menuBtn.setAttribute("aria-expanded", String(open));
  }

  railItem(s) {
    const btn = el("button", "settings-tab");
    btn.type = "button";
    btn.id = `set-tab-${s.id}`;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-controls", `set-pane-${s.id}`);
    btn.setAttribute("aria-selected", "false");
    btn.tabIndex = -1;
    const glyph = el("span", "settings-tab-ic");
    glyph.dataset.pane = s.id; // tints the tile on the phone's list
    glyph.innerHTML = s.icon;
    const count = el("span", "settings-tab-count");
    count.hidden = true;
    btn.append(glyph, el("span", "settings-tab-title", s.title), count);
    btn.addEventListener("click", () => {
      // A rail item is a way out of a search as well as into a pane.
      if (this.query) this.clearSearch();
      this.showPane(s.id, { focus: !isMobile });
    });
    this.tabs.set(s.id, btn);
    return btn;
  }

  /// ↑/↓ walk the rail, skipping whatever the search box has filtered out, and
  /// select as they go — the WAI-ARIA automatic-activation pattern, which is
  /// right here because selecting a pane costs nothing and shows the answer.
  onRailKey(e) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const list = SHOWN.filter((s) => !this.tabs.get(s.id).hidden);
    if (!list.length) return;
    const at = list.findIndex((s) => s.id === this.active);
    const step = e.key === "ArrowDown" ? 1 : -1;
    const next = list[(at + step + list.length) % list.length];
    if (this.query) this.clearSearch();
    this.showPane(next.id, { focus: true });
  }

  /// Show one pane, building it on first sight. A MOVED id opens the pane its
  /// rows went to and lights the row it named. An unknown id (a stale
  /// remembered pane, a deep link naming a section that no longer exists, the
  /// empty Experiments pane) falls back to the landing pane rather than
  /// leaving the modal blank.
  showPane(id, { focus = false } = {}) {
    const [target, row] = MOVED[id] ?? [id];
    const s = SHOWN.find((x) => x.id === target) ?? SHOWN.find((x) => x.id === LANDING) ?? SHOWN[0];
    if (!this.panes.has(s.id)) {
      const pane = this.buildPane(s);
      this.panes.set(s.id, pane);
      this.paneHost.appendChild(pane.el);
    }
    this.active = s.id;
    this.panel.classList.add("drilled");
    for (const [pid, pane] of this.panes) pane.el.hidden = !!this.results || pid !== s.id;
    for (const [tid, tab] of this.tabs) {
      const on = tid === s.id;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
    }
    if (isMobile) this.title.textContent = this.results ? "Search" : s.title;
    // Remembered for the next bare ⌘, — settings is a place you come back to,
    // usually to the pane you were just in.
    saveUiState({ settingsPane: s.id });
    for (const { f, node } of this.panes.get(s.id).rows) {
      const lit = !!row && f.key === row;
      node.classList.toggle("settings-hit", lit);
      if (lit) node.scrollIntoView?.({ block: "nearest" });
    }
    if (focus) this.tabs.get(s.id).focus();
  }

  /// The phone's list of panes: the rail at full width, no pane beside it.
  toRoot() {
    if (this.query) this.clearSearch();
    this.panel.classList.remove("drilled");
    this.title.textContent = "Settings";
  }

  buildPane(s) {
    const pane = {
      section: s,
      el: div("settings-pane"),
      rows: [], // [{ f, node }] — what a deep link lights
      painters: [], // live warnings
    };
    pane.el.id = `set-pane-${s.id}`;
    pane.el.setAttribute("role", "tabpanel");
    pane.el.setAttribute("aria-labelledby", `set-tab-${s.id}`);
    pane.el.tabIndex = 0;
    pane.el.appendChild(div("settings-pane-title", s.title));
    // Optional pane-level preamble. Only Experiments carries one so far: what
    // the whole pane means is not a fact about any single switch in it.
    if (s.blurb) pane.el.appendChild(div("settings-pane-blurb", s.blurb));
    this.painting = pane; // where row() files its warning painters
    for (const g of s.groups) {
      pane.el.appendChild(div("settings-group-title", g.title));
      const card = div("settings-card");
      for (const f of g.fields) {
        const node = this.fieldNode(f);
        pane.rows.push({ f, node });
        card.appendChild(node);
      }
      pane.el.appendChild(card);
    }
    s.render?.(pane.el);
    return pane;
  }

  fieldNode(f, query = "") {
    return f.type === "cli" ? this.cliRow(f)
      : f.type === "updates" ? this.updatesRow(f)
      : f.type === "kit" ? this.kitRow(f)
      : f.type === "kitVersion" ? this.kitVersionRow(f)
      : f.type === "claudeMods" ? this.claudeModsRow(f)
      : f.type === "themes" ? this.themesRow(f, query)
      : f.type === "toggles" ? this.togglesRow(f)
      : f.type === "appIcons" ? this.appIconsRow(f)
      : f.type === "claudeSkin" ? this.claudeSkinRow(f)
      : this.row(f);
  }

  /// Put a section's stored keys back to their defaults and repaint it.
  resetSection(s) {
    const keys = s ? storedKeys(s) : [];
    if (!keys.length) return;
    setSettings(Object.fromEntries(keys.map((k) => [k, DEFAULTS[k]])));
    this.remount(s.id);
  }

  /// Throw built panes away so they repaint from the current values — what a
  /// Reset needs, since every control read its value once at build time. With
  /// an id, only that pane; without one, all of them. The active pane is
  /// rebuilt immediately; the rest stay lazy, exactly as on first open. A
  /// search on screen is re-run, since its rows are copies of the panes'.
  remount(id) {
    // A Reset destroys the very control that had focus, so the caret would
    // land on <body> behind the dialog. Put it on the rail instead — but only
    // when the thing that had focus is the thing being rebuilt.
    const orphaned = this.paneHost.contains(document.activeElement);
    for (const [pid, pane] of [...this.panes]) {
      if (id && pid !== id) continue;
      pane.el.remove();
      this.panes.delete(pid);
    }
    if (this.query) {
      this.filter(this.query);
      if (orphaned) this.search.focus();
    } else {
      this.showPane(this.active, { focus: orphaned && !isMobile });
    }
  }

  /// Search lists every matching row from every pane, each tagged with the
  /// pane it lives in, so an answer is one look away wherever it is. The rail
  /// keeps the panes that have a hit, with how many.
  filter(text) {
    this.query = text.trim().toLowerCase();
    this.results?.el.remove();
    this.results = null;
    for (const s of SHOWN) {
      const n = this.query ? s.fields.filter((f) => fieldMatches(f, this.query)).length : 0;
      const tab = this.tabs.get(s.id);
      tab.hidden = !!this.query && !n;
      const count = tab.querySelector(".settings-tab-count");
      count.hidden = !n;
      count.textContent = n ? String(n) : "";
    }
    if (!this.query) return this.showPane(this.active);

    const pane = { el: div("settings-pane settings-results"), rows: [], painters: [] };
    pane.el.setAttribute("aria-label", "Search results");
    pane.el.setAttribute("role", "region");
    this.painting = pane;
    const card = div("settings-card");
    for (const s of SHOWN) {
      for (const f of s.fields) {
        if (!fieldMatches(f, this.query)) continue;
        const node = this.fieldNode(f, this.query);
        // The pane a result lives in, as a link to it.
        const where = mkBtn(s.title, "settings-where", () => {
          this.clearSearch();
          this.showPane(MOVED[f.key] ? f.key : s.id);
          this.lightRow(s.id, f.key);
        });
        where.type = "button";
        node.prepend?.(where);
        pane.rows.push({ f, node });
        card.appendChild(node);
      }
    }
    if (pane.rows.length) pane.el.appendChild(card);
    else pane.el.appendChild(div("settings-pane-empty", `No settings match “${text.trim()}”.`));
    this.results = pane;
    this.paneHost.appendChild(pane.el);
    for (const p of this.panes.values()) p.el.hidden = true;
    this.panel.classList.add("drilled");
    if (isMobile) this.title.textContent = "Search";
  }

  lightRow(sectionId, key) {
    for (const { f, node } of this.panes.get(sectionId)?.rows ?? []) {
      node.classList.toggle("settings-hit", f.key === key);
      if (f.key === key) node.scrollIntoView?.({ block: "nearest" });
    }
  }

  clearSearch() {
    this.search.value = "";
    this.filter("");
  }

  /// Re-run the live warnings without touching the controls, for when the answer
  /// arrives after the form was built (the installed-font list) or a font the
  /// user just named finishes loading. Rebuilding would steal focus mid-typing.
  refreshWarnings() {
    for (const pane of [...this.panes.values(), this.results].filter(Boolean)) {
      for (const paint of pane.painters) paint();
    }
  }

  /// Show which rows differ from their defaults: a dot, and a Reset that puts
  /// that one row back — the single-question answer a section reset is too
  /// blunt for.
  paintChanged() {
    for (const pane of [...this.panes.values(), this.results].filter(Boolean)) {
      for (const { f, node } of pane.rows) {
        if (UNSTORED.includes(f.type) || f.type === "themes") continue;
        node.classList.toggle("settings-changed", fieldChanged(f));
      }
    }
  }

  /// The parts every row shares: a text column (label, its ⓘ, the changed dot
  /// and Reset, then the hint) beside the control. Returns the pieces a
  /// caller fills in.
  frame(f) {
    const row = div("settings-row");
    row.dataset.key = f.key;
    const text = div("settings-text");
    const line = div("settings-labelline");
    const label = el("label", "settings-label", f.label);
    line.append(label);
    const hint = div("settings-hint");
    if (f.hint) hint.textContent = f.hint;
    else hint.hidden = true;
    // A long hint is one clipped line until asked for; the status rows (the
    // CLI, updates) grow theirs at runtime, so they always carry the ⓘ.
    if ((f.hint?.length ?? 0) > LONG_HINT || UNSTORED.includes(f.type)) {
      const info = mkBtn("i", "settings-info", () => {
        const open = !row.classList.contains("open");
        row.classList.toggle("open", open);
        info.setAttribute("aria-expanded", String(open));
      });
      info.type = "button";
      info.title = "More about this setting";
      info.setAttribute("aria-label", `More about ${f.label}`);
      info.setAttribute("aria-expanded", "false");
      line.append(info);
    }
    if (!UNSTORED.includes(f.type)) {
      line.append(el("span", "settings-dot"));
      const reset = mkBtn("Reset", "settings-row-reset", () => {
        setSettings(Object.fromEntries(fieldKeys(f).map((k) => [k, DEFAULTS[k]])));
        this.remount(this.query ? undefined : this.active);
      });
      reset.type = "button";
      reset.title = "Back to the default";
      line.append(reset);
      row.classList.toggle("settings-changed", fieldChanged(f));
    }
    text.append(line, hint);
    row.append(text);
    return { row, text, label, hint };
  }

  row(f) {
    const { row, text, label } = this.frame(f);
    const control = this[f.type](f);
    // A control may be wrapped (the number field carries its stepper); the
    // label has to point at the focusable element inside, not the wrapper.
    const focusable = control.matches("input, select") ? control : control.querySelector("input, select, button");
    focusable.id = `set-${f.key}`;
    label.htmlFor = focusable.id;
    row.append(control);
    // A warning is live: it re-runs on every keystroke, so naming a font you
    // don't have says so as you type, and clears the moment you fix it.
    if (f.warn) {
      const warn = div("settings-warn");
      const paint = () => {
        const msg = f.warn(focusable.value);
        warn.textContent = msg ?? "";
        warn.hidden = !msg;
      };
      paint();
      focusable.addEventListener("input", paint);
      this.painting.painters.push(paint);
      text.append(warn);
    }
    return row;
  }

  /// Match Claude Code to your theme: the switch, and under it a strip of
  /// what Claude Code will draw in — its accent, text, diff lines and
  /// states, mapped from the theme on screen (the picker's hover preview
  /// included) by the same code that writes Claude's theme file.
  claudeSkinRow(f) {
    const row = this.row({ ...f, type: "toggle" });
    const strip = div("claude-skin-preview");
    strip.setAttribute("role", "img");
    strip.setAttribute("aria-label", "Claude Code in this theme");
    row.querySelector(".settings-text")?.append(strip);
    const chip = (text, fg, bg) => {
      const c = el("span", "claude-skin-chip", text);
      if (fg) c.style.color = fg;
      if (bg) c.style.background = bg;
      return c;
    };
    let seq = 0;
    const paint = async (payload) => {
      const mine = ++seq;
      let t;
      try {
        t = await invoke("claude_skin_preview", payload);
      } catch {
        t = null;
      }
      if (mine !== seq) return;
      strip.hidden = !t;
      if (!t) return;
      const o = t.overrides ?? {};
      const fg = o.text ?? payload.source?.foreground;
      strip.style.background = payload.source?.background ?? "";
      strip.style.color = fg ?? "";
      strip.replaceChildren(
        chip("✻ Claude", o.claude),
        chip("+ added", fg, o.diffAdded),
        chip("− removed", fg, o.diffRemoved),
        chip("✓ done", o.success),
        chip("! careful", o.warning),
        chip("✗ failed", o.error),
        chip("⏸ plan", o.planMode),
        chip("› you", fg, o.userMessageBackground),
      );
    };
    const repaintSwitch = () => row.classList.toggle("claude-skin-off", settings().claudeSkin === false);
    repaintSwitch();
    paint(skinPayload(settings()));
    // Follow the theme on screen (a hover preview too) and the switch, for
    // as long as the row is in the modal.
    let seen = false;
    const alive = () => (row.isConnected ? (seen = true) : !seen);
    const onTheme = (e) => {
      if (!alive()) return window.removeEventListener("theme-changed", onTheme);
      const d = e.detail ?? {};
      paint(d.source ? { source: d.source, accent: d.accent } : skinPayload(settings()));
    };
    window.addEventListener("theme-changed", onTheme);
    const offSettings = onSettingsChange((changed) => {
      if (!alive()) return offSettings?.();
      if ("claudeSkin" in changed) repaintSwitch();
    });
    const offStatus = onClaudeSkinStatus(() => {
      if (!alive()) return offStatus();
      this.refreshWarnings();
    });
    return row;
  }

  /// A row of switches under one title (Sidebar tabs): the label and hint on
  /// the left; on the right a stack of lines, each a label right-aligned
  /// against its own switch. The row is the group, and each switch is named
  /// by its own label.
  togglesRow(f) {
    const { row, label } = this.frame(f);
    label.id = `set-${f.key}-label`;
    row.classList.add("settings-row-stack");
    row.setAttribute("role", "group");
    row.setAttribute("aria-labelledby", label.id);
    const stack = div("settings-subtoggles");
    for (const item of f.items) {
      const line = div("settings-subtoggle");
      const control = this.toggle(item);
      const input = control.querySelector("input");
      input.id = `set-${item.key}`;
      const lab = el("label", "settings-sublabel", item.label);
      lab.htmlFor = input.id;
      line.append(lab, control);
      stack.append(line);
    }
    row.append(stack);
    return row;
  }

  /// App icon: a tile per Conch icon, the chosen one ringed, Midnight marked
  /// as the default; under the Mac's Clear or Tinted icon style, a line
  /// saying the Dock shows the app's own icon in that style.
  appIconsRow(f) {
    const { row, text, label } = this.frame(f);
    label.id = `set-${f.key}-label`;
    row.classList.add("settings-row-appicons");
    const note = div("settings-hint settings-appicons-note");
    text.append(note);
    const grid = div("settings-appicons");
    grid.setAttribute("role", "radiogroup");
    grid.setAttribute("aria-labelledby", label.id);
    const tiles = APP_ICON_IDS.map((id) => {
      const tile = el("button", "settings-appicon");
      tile.type = "button";
      tile.dataset.icon = id;
      tile.setAttribute("role", "radio");
      tile.title = appIconName(id);
      const img = el("img");
      img.src = appIconArt(id);
      img.alt = "";
      img.width = 64;
      img.height = 64;
      img.draggable = false;
      const name = div("settings-appicon-name", appIconName(id));
      tile.append(img, name);
      if (id === DEFAULT_APP_ICON) tile.append(el("small", "settings-appicon-default", "Default"));
      tile.addEventListener("click", () => {
        setSettings({ [f.key]: appIconValue(id) });
        paint();
      });
      grid.append(tile);
      return tile;
    });
    const paint = () => {
      const on = appIconShown(settings()[f.key]);
      for (const t of tiles) {
        const checked = t.dataset.icon === on;
        t.setAttribute("aria-checked", String(checked));
        t.tabIndex = checked ? 0 : -1;
      }
      const style = appIconStyle();
      note.hidden = !restyles(style);
      note.textContent = note.hidden ? "" :
        `Your Mac shows app icons ${style === "clear" ? "Clear" : "Tinted"}, so the Dock has Conch's own icon in that style.`;
      row.classList.toggle("settings-changed", fieldChanged(f));
    };
    // Arrows walk the tiles (a radio group's one tab stop).
    grid.addEventListener("keydown", (e) => {
      const i = tiles.indexOf(e.target?.closest?.(".settings-appicon"));
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (i < 0 || !step) return;
      e.preventDefault();
      const next = tiles[(i + step + tiles.length) % tiles.length];
      next.focus();
      next.click();
    });
    paint();
    this.painting.painters.push(paint); // a Reset, another window
    // The style arrives after the row is built, and changes while the app
    // is in back; a row thrown away (a Reset, a closed search) stops asking.
    const onStyle = () => (row.isConnected ? paint() : window.removeEventListener("app-icon-style", onStyle));
    window.addEventListener?.("app-icon-style", onStyle);
    row.append(grid);
    return row;
  }

  /// A row whose control is one action button with a status line under it.
  actionRow(f, label) {
    const { row, label: lab, hint } = this.frame(f);
    const holder = div("settings-action");
    const btn = mkBtn(label, "modal-btn", () => {});
    btn.type = "button";
    btn.id = `set-${f.key}`;
    lab.htmlFor = btn.id;
    holder.appendChild(btn);
    row.append(holder);
    hint.hidden = false;
    return { row, btn, status: hint };
  }

  /// The one row that is not a stored setting: `conch`, and `th` beside it,
  /// on PATH (cli.rs cli_plans: /usr/local/bin, or ~/.local/bin for the Flatpak). Fresh Macs and
  /// most Linux installs have no writable /usr/local/bin, so the boot-time
  /// auto-link (ensure_cli_symlink) silently can't act there — this button is
  /// the loud path, and may put up macOS's or polkit's admin prompt.
  cliRow(f) {
    const { row, btn, status } = this.actionRow(f, "Install");
    btn.addEventListener("click", () => install());

    const paint = (s, err) => {
      status.className = err ? "settings-hint settings-warn" : "settings-hint";
      btn.textContent = "Install";
      btn.disabled = true;
      if (err) {
        status.textContent = err;
        btn.textContent = "Retry";
        btn.disabled = false;
      } else if (!s) {
        status.textContent = f.hint;
      } else if (!s.can_install) {
        status.textContent = "Dev build — only an installed release links the CLI.";
      } else if (s.state === "installed") {
        btn.textContent = "Installed";
        status.textContent = `conch is linked at ${s.path}, and th beside it.`;
      } else if (s.state === "stale") {
        btn.textContent = "Repoint";
        btn.disabled = false;
        status.textContent = `conch or th (in ${s.path.replace(/\/[^/]*$/, "")}) points at an old install — repoint them here.`;
      } else if (s.state === "foreign") {
        status.className = "settings-hint settings-warn";
        status.textContent = `${s.path} exists but isn't Conch's — move it aside first.`;
      } else {
        btn.disabled = false;
        status.textContent = `Links conch at ${s.path}, and th beside it, so any shell can drive the app.`;
      }
    };
    const refresh = () =>
      invoke("cli_status").then((s) => paint(s)).catch((e) => paint(null, String(e)));
    const install = async () => {
      btn.disabled = true;
      try {
        await invoke("cli_install");
        await refresh();
      } catch (e) {
        paint(null, String(e));
      }
    };
    paint(null);
    refresh();
    return row;
  }

  /// kit's switch (kit.js kitToggleView, the state; src-tauri/src/kit.rs
  /// runs it). It shows installed.json, not the setting: on asks first and
  /// installs the generic profile, off uninstalls it, and while
  /// installed.json lists the ops profile it is locked on — the owner's
  /// own install, which the app never touches.
  kitRow(f) {
    const { row, label, hint } = this.frame(f);
    hint.hidden = false;
    const wrap = div("settings-check");
    const input = el("input", "settings-switch");
    input.type = "checkbox";
    input.setAttribute("role", "switch");
    input.id = `set-${f.key}`;
    label.htmlFor = input.id;
    wrap.appendChild(input);
    row.append(wrap);
    // jj, where kit is in but jj isn't: why, and a way to get it.
    const jj = div("settings-hint");
    const jjText = el("span");
    const jjBtn = mkBtn("Install jj", "modal-btn", () => installJj());
    jjBtn.id = "set-kit-jj";
    jj.append(jjText, " ", jjBtn);
    hint.parentNode.append(jj);
    const st = { info: null, busy: null, error: null, jjBusy: false, jjError: null };
    let view = null;
    const paint = () => {
      view = kitToggleView({ ...st, enabled: settings().kitEnabled });
      input.checked = view.checked;
      input.disabled = view.disabled;
      wrap.classList.toggle("locked", view.disabled);
      wrap.title = view.managed ? view.status : "";
      hint.textContent = view.status;
      hint.className = "settings-hint" + (view.tone ? " settings-warn" : "");
      const line = st.busy ? null : jjLine({ info: st.info, busy: st.jjBusy, error: st.jjError });
      jj.hidden = !line;
      jjText.textContent = line?.text ?? "";
      jj.className = "settings-hint" + (line?.tone ? " settings-warn" : "");
      jjBtn.hidden = !line?.button;
    };
    const installJj = async () => {
      st.jjBusy = true;
      st.jjError = null;
      paint();
      try {
        await invoke("jj_install");
        st.info = await invoke("kit_info");
        window.dispatchEvent(new CustomEvent("kit-info", { detail: st.info }));
      } catch (e) {
        st.jjError = String(e);
      }
      st.jjBusy = false;
      paint();
    };
    const run = async (intent) => {
      st.busy = intent;
      st.error = null;
      paint();
      try {
        st.info = await invoke("kit_set_enabled", { on: intent === "install" });
        setSettings({ kitEnabled: enabledAfter(intent, true, settings().kitEnabled) });
        window.dispatchEvent(new CustomEvent("kit-info", { detail: st.info }));
        st.jjError = null;
        // The Claude mods went on or off with it (claudeModsBar.js).
        invoke("claude_mods_list")
          .then((state) => window.dispatchEvent(new CustomEvent("claude-mods-state", { detail: { conn: null, state } })))
          .catch(() => {});
      } catch (e) {
        st.error = String(e);
        st.info = await invoke("kit_info").catch(() => st.info);
      }
      st.busy = null;
      paint();
      this.kitVersionPaint?.(st.info);
    };
    input.addEventListener("change", async () => {
      const intent = kitToggleIntent(view, input.checked);
      if (intent === "confirm") {
        input.checked = false; // until it is installed
        if (await confirmDialog(installConfirm(st.info))) await run("install");
      } else if (intent === "uninstall") {
        await run("uninstall");
      } else {
        paint();
      }
    });
    paint();
    invoke("kit_info")
      .then((info) => { st.info = info; })
      .catch((e) => { st.info = { path: null, installed: { profiles: [] }, error: String(e) }; })
      .finally(() => {
        paint();
        this.kitVersionPaint?.(st.info);
      });
    return row;
  }

  /// Settings › Claude mods (claudeMods.js, the states; hut_core's
  /// claude_mods runs them, on this machine or a server): the host picker
  /// when there is more than one, Claude Code's line, then a switch
  /// per mod, then the reload note. Each switch goes through the host's
  /// `claude plugin`, and what it shows is what that Claude Code answers
  /// back, not a stored setting. Under them, the cards hidden with their ✕
  /// in the Claude sidebar (claudeModsBar.js), each with a Show: hiding a
  /// card isn't turning its mod off. The iPhone shows every card, so it has
  /// no such row.
  claudeModsRow(f) {
    const box = div("settings-mods");
    const { row: head, hint: headHint } = this.frame(f);
    headHint.hidden = false;
    box.appendChild(head);
    // The host: this machine, or a connected server (claudeMods.js
    // modHosts), opening on the active project's.
    let hosts = [];
    const hostRow = div("settings-row settings-mods-host");
    const hostText = div("settings-text");
    const hostLabel = el("label", "settings-label", "Host");
    hostLabel.htmlFor = "set-claudeMods-host";
    hostText.append(hostLabel, div("settings-hint", "The machine whose Claude Code these switches change: a Claude session gets the mods of the host its pane runs on."));
    const hostSel = el("select", "settings-input");
    hostSel.id = "set-claudeMods-host";
    hostRow.append(hostText, hostSel);
    box.appendChild(hostRow);
    // A host without kit: the one line, over switches that are all off.
    const kitRow = div("settings-row settings-mods-kit");
    const kitText = div("settings-hint settings-warn");
    const kitBtn = mkBtn("Set up kit", "modal-btn", () => openSettings("kit"));
    kitRow.append(kitText, kitBtn);
    box.appendChild(kitRow);
    const list = div("settings-mods-list");
    const note = div("settings-row settings-mods-note");
    const noteText = div("settings-hint");
    note.appendChild(noteText);
    box.append(list, note);
    if (!isMobile || isIpad) box.append(this.claudeCardsRow());
    const st = { state: null, busy: null, host: null };
    const serverLabel = () => (st.host?.conn ? st.host.label : null);
    // The hosts as they are now: the one shown stays while it is there.
    const readHosts = (want) => {
      const now = modHostsNow();
      hosts = now.hosts;
      hostSel.replaceChildren(...hosts.map((h) => {
        const o = el("option", null, h.label);
        o.value = h.key;
        return o;
      }));
      st.host = hosts.find((h) => h.key === want) ?? hosts.find((h) => h.key === now.selected) ?? null;
      hostSel.value = st.host?.key ?? "";
      hostRow.hidden = hosts.length < 2;
    };
    const paint = () => {
      const line = !st.host ? { text: NO_HOST, tone: null } : claudeLine(st.state, serverLabel());
      headHint.textContent = st.state?.error ? `${line.text} — ${st.state.error}` : line.text;
      headHint.className = "settings-hint" + (line.tone || st.state?.error ? " settings-warn" : "");
      head.title = st.state?.claude?.path ?? "";
      const kit = needsKit(st.state, { host: st.host?.label, local: !st.host?.conn });
      kitRow.hidden = !kit;
      kitText.textContent = kit?.text ?? "";
      kitBtn.hidden = !kit?.button;
      kitRow.title = kit && !kit.button ? "On that server, run: conch-server kit install --profile generic" : "";
      list.replaceChildren();
      const agents = agentViewRow(st.state, st.busy);
      const rows = modRows(st.state, st.busy).map((r) => ({ ...r, flip: (on) => toggle(r.name, on) }));
      if (agents) rows.push({ ...agents, name: "agentView", flip: agentView });
      for (const r of rows) {
        const row = div("settings-row");
        row.dataset.key = `claudeMods.${r.name}`;
        const text = div("settings-text");
        const lineEl = div("settings-labelline");
        const label = el("label", "settings-label", r.title);
        lineEl.append(label);
        const hint = div("settings-hint", r.description);
        hint.title = r.description;
        text.append(lineEl, hint);
        const wrap = div("settings-check");
        const input = el("input", "settings-switch");
        input.type = "checkbox";
        input.setAttribute("role", "switch");
        input.id = `set-claudeMods-${r.name}`;
        input.checked = r.checked;
        input.disabled = r.disabled;
        label.htmlFor = input.id;
        input.addEventListener("change", () => r.flip(input.checked));
        wrap.appendChild(input);
        row.append(text, wrap);
        list.appendChild(row);
      }
      const foot = modsFooter(st.state);
      note.hidden = !foot;
      noteText.textContent = foot?.text ?? "";
      noteText.className = "settings-hint" + (foot?.tone ? " settings-mods-changed" : "");
    };
    const toggle = (name, enabled) => change({ name, enabled }, "claude_mods_set", { name, enabled });
    // `claude agents` on that host: Claude Code's own setting.
    const agentView = (on) => change({ agentView: on }, "claude_agent_view_set", { off: !on });
    const change = async (busy, cmd, args) => {
      st.busy = busy;
      paint();
      const host = st.host;
      try {
        const next = await invoke(cmd, forHost(args, host.conn));
        if (st.host === host) st.state = next;
        // The Claude button and its cards follow the switch at once
        // (claudeModsBar.js).
        window.dispatchEvent(new CustomEvent("claude-mods-state", { detail: { conn: host.conn, state: next } }));
      } catch (e) {
        if (st.host === host) st.state = { ...(st.state ?? {}), error: String(e) };
      }
      st.busy = null;
      paint();
    };
    // The host's state; a pick made meanwhile wins over a slower answer.
    const load = () => {
      const host = st.host;
      st.state = null;
      paint();
      if (!host) return;
      const args = forHost({}, host.conn);
      (host.conn ? invoke("claude_mods_list", args) : invoke("claude_mods_list"))
        .then((s) => { if (st.host === host) st.state = s; })
        .catch((e) => {
          if (st.host === host) st.state = { claude: { installed: false }, mods: [], error: String(e) };
        })
        .finally(paint);
    };
    hostSel.addEventListener("change", () => {
      st.host = hosts.find((h) => h.key === hostSel.value) ?? hosts[0];
      st.busy = null;
      load();
    });
    readHosts(this.modHost && remoteKey(this.modHost));
    load();
    // kit's switch went on or off in its pane, and this machine's mods with it.
    const onKit = () => { if (st.host && !st.host.conn) load(); };
    window.addEventListener("kit-info", onKit);
    this.endModHosts.push(() => window.removeEventListener("kit-info", onKit));
    // A server that connects or goes while the pane is up.
    const keys = (list) => list.map((h) => h.key).join("\n");
    this.endModHosts.push(onModHosts(() => {
      if (keys(modHostsNow().hosts) === keys(hosts)) return;
      const was = st.host?.key;
      readHosts(was);
      if (st.host?.key === was) return;
      st.busy = null;
      load();
    }));
    return box;
  }

  /// The Claude sidebar's hidden cards (uistate CARD_KEYS.hidden), in the
  /// person's order, with Show and, for more than one, Show all.
  claudeCardsRow() {
    const row = div("settings-row settings-mods-cards");
    const text = div("settings-text");
    const label = el("div", "settings-label", "Hidden cards");
    const hint = div("settings-hint");
    text.append(label, hint);
    const acts = div("settings-mods-cards-acts");
    row.append(text, acts);
    const show = (ids) => {
      const ui = getUiState();
      const keep = ids ? (ui[CARD_KEYS.hidden] ?? []).filter((id) => !ids.includes(id)) : [];
      saveUiState({ [CARD_KEYS.hidden]: keep });
      window.dispatchEvent(new CustomEvent("claude-mods-cards", { detail: { shown: true } }));
      paint();
      (acts.querySelector("button") ?? row).focus?.();
    };
    const paint = () => {
      const ui = getUiState();
      const list = hiddenCards(ui[CARD_KEYS.order], new Set(ui[CARD_KEYS.hidden] ?? []));
      hint.textContent = list.length
        ? "Hidden from the Claude sidebar with their ✕. Their mods keep running: the switches above turn a mod off."
        : "None. A card's ✕ in the Claude sidebar hides it here; its mod keeps running.";
      acts.replaceChildren();
      for (const c of list) {
        const b = mkBtn(`Show ${c.title}`, "modal-btn");
        b.dataset.card = c.id;
        b.addEventListener("click", () => show([c.id]));
        acts.appendChild(b);
      }
      if (list.length > 1) {
        const all = mkBtn("Show all", "modal-btn");
        all.addEventListener("click", () => show(null));
        acts.appendChild(all);
      }
    };
    paint();
    return row;
  }

  /// kit's version, under its switch: which kit this build runs.
  kitVersionRow(f) {
    const { row, hint } = this.frame(f);
    hint.hidden = false;
    hint.textContent = "Checking kit…";
    this.kitVersionPaint = (info) => {
      hint.textContent = versionLine(info);
      hint.title = info?.path ?? "";
    };
    return row;
  }

  /// Also not a stored setting: the running version plus the explicit update
  /// check, mirroring the term.hut ▸ Check for Updates… menu item for anyone
  /// who looks in settings first. The check itself lives in Rust
  /// (spawn_manual_update_check) and answers every outcome with a native
  /// dialog, so this row only fires it and comes right back.
  updatesRow(f) {
    const { row, btn, status } = this.actionRow(f, "Check for Updates…");
    btn.addEventListener("click", () => invoke("update_check"));
    window.__TAURI__.app.getVersion().then((v) => {
      status.textContent = `Conch ${v}`;
    });
    return row;
  }

  /// The theme as cards you can see rather than names you have to know:
  /// Default, then every Gogh theme A–Z, in a grid that scrolls in place.
  /// Each card is the theme's base with its accent, green, text and blue
  /// bars and its six ANSI hues as dots; the tooltip names the author.
  ///
  /// Over the grid: a quick search (by name, as you type; Esc clears it),
  /// All / Light / Dark, and a color dot per family (themePicker.js files
  /// each theme by its colors; pick several to see any of them, none or the
  /// rainbow "All colors" dot for every color), with the count of what is shown and an empty
  /// state when nothing is.
  ///
  /// Resting the pointer on a card (~300 ms) previews the whole app in it; a
  /// pointer swept across the grid, or a scroll sliding cards under a still
  /// one, previews nothing (themePicker.js previewGate). A click keeps it,
  /// and leaving the grid puts the kept one back. Arrow keys walk the shown
  /// cards (one tab stop for the grid), and ↓ or Enter in the search box
  /// lands in it. In search results (`query`) found by theme names rather
  /// than the row's own words, the grid holds only the themes so named.
  themesRow(f, query = "") {
    const wrap = div("settings-themes-wrap");
    wrap.dataset.key = f.key;
    const grid = div("settings-themes");
    grid.setAttribute("role", "radiogroup");
    grid.setAttribute("aria-label", f.label);

    // The filter: the search box, the light/dark switch, the family chips.
    const filter = { query: "", variant: "all", families: [] };
    const bar = div("settings-themes-bar");
    const search = el("input", "settings-input settings-theme-search");
    search.type = "search";
    search.spellcheck = false;
    search.autocapitalize = "off";
    search.placeholder = "Search themes";
    search.setAttribute("aria-label", "Search themes");
    const variants = div("settings-seg settings-themes-variant");
    variants.setAttribute("role", "radiogroup");
    variants.setAttribute("aria-label", "Light or dark");
    const count = el("span", "settings-themes-count");
    count.setAttribute("aria-live", "polite");
    bar.append(search, variants, count);
    const chipRow = div("settings-themes-families");
    chipRow.setAttribute("role", "group");
    chipRow.setAttribute("aria-label", "Color family");
    const empty = div("settings-themes-empty");
    empty.hidden = true;
    const emptyText = el("span", null, "No themes match.");
    const clear = mkBtn("Clear filters", "settings-themes-clear", () => {
      search.value = "";
      Object.assign(filter, { query: "", variant: "all", families: [] });
      refilter();
      search.focus();
    });
    clear.type = "button";
    empty.append(emptyText, clear);
    wrap.append(bar, chipRow, grid, empty);

    const segBtns = [];
    for (const [value, label] of [["all", "All"], ["light", "Light"], ["dark", "Dark"]]) {
      const b = mkBtn(label, "settings-seg-btn", () => {
        filter.variant = value;
        refilter();
      });
      b.type = "button";
      b.dataset.value = value;
      b.setAttribute("role", "radio");
      segBtns.push(b);
      variants.appendChild(b);
    }
    const chips = [];
    // Just dots, named by aria-label and tooltip. A multi-select: a click
    // toggles one; the last one off, or the rainbow All dot, is all colors.
    for (const fam of [{ id: "all", label: "All colors" }, ...FAMILIES]) {
      const b = mkBtn("", "settings-themes-chip", () => {
        filter.families = toggleFamily(filter.families, fam.id);
        refilter();
      });
      b.type = "button";
      b.dataset.family = fam.id;
      b.setAttribute("aria-label", fam.label);
      b.title = fam.label;
      if (fam.swatch) b.style.setProperty("--dot", fam.swatch);
      chips.push(b);
      chipRow.appendChild(b);
    }
    search.addEventListener("input", () => {
      filter.query = search.value;
      refilter();
    });
    // Esc in the box clears it (the modal's own Esc, which closes Settings,
    // stands down for a theme search with text in it — see onKey).
    search.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" && e.key !== "Enter") return;
      e.preventDefault();
      focusCard(tabStop());
    });

    // Found by a theme's name, not by the row's own words: just those cards.
    const only = query && !wordsMatch(f, query) ? query : "";
    const sources = new Map(); // id -> source, for the cards shown
    const cards = [];
    const visible = () => cards.filter((c) => !c.hidden);
    const tabStop = () => {
      const on = visible();
      return on.find((c) => c.dataset.theme === settings().theme) ?? on[0] ?? null;
    };
    // One tab stop for the grid: the kept card when shown, else the first.
    const roving = () => {
      const stop = tabStop();
      for (const c of cards) c.tabIndex = c === stop ? 0 : -1;
    };
    const paint = () => {
      for (const c of cards) c.setAttribute("aria-checked", String(c.dataset.theme === settings().theme));
      roving();
    };
    const refilter = () => {
      let n = 0;
      for (const c of cards) {
        c.hidden = !themeMatches(sources.get(c.dataset.theme), filter);
        if (!c.hidden) n++;
      }
      for (const b of segBtns) b.setAttribute("aria-checked", String(b.dataset.value === filter.variant));
      for (const b of chips) {
        const id = b.dataset.family;
        const on = id === "all" ? filter.families.length === 0 : filter.families.includes(id);
        b.setAttribute("aria-pressed", String(on));
      }
      count.textContent = countLabel(n, cards.length);
      empty.hidden = n > 0 || cards.length === 0;
      grid.hidden = !empty.hidden;
      const q = filter.query.trim();
      emptyText.textContent = q ? `No themes match “${q}”.` : "No themes match these filters.";
      roving();
    };

    // The preview. Coalesced to a frame (each paint re-themes every
    // terminal), and only once the gate says the pointer has settled.
    const frame = globalThis.requestAnimationFrame ?? ((fn) => setTimeout(fn, 16));
    const kept = () => resolveTheme(settings().theme, settings().themeSource);
    let shown = settings().theme; // the theme on screen
    let pending = false;
    const show = (id) => {
      if (id === shown) return;
      shown = id;
      if (pending) return;
      pending = true;
      frame(() => {
        pending = false;
        const src = sources.get(shown);
        applyTheme(shown === settings().theme || !src ? kept() : fromSource(src));
      });
    };
    const gate = previewGate({ preview: show, restore: () => show(settings().theme) });
    const cardAt = (e) => e.target?.closest?.(".settings-theme")?.dataset.theme ?? null;
    grid.addEventListener("mouseover", (e) => gate.hover(cardAt(e)));
    grid.addEventListener("mousemove", (e) => gate.hover(cardAt(e)));
    grid.addEventListener("mouseleave", () => gate.leave());
    for (const t of ["wheel", "scroll", "touchmove"]) grid.addEventListener(t, () => gate.scroll(), { passive: true });
    // Typing a search or flipping a chip: what was previewed may be gone.
    for (const t of ["input", "click"]) bar.addEventListener(t, () => gate.leave());
    chipRow.addEventListener("click", () => gate.leave());

    // Arrows walk the cards shown, Home/End jump, ↑ off the top row goes back
    // to the search box. Focus, not selection — Enter or Space keeps (they
    // click the button); a card sat on previews, as a rested pointer does.
    const focusCard = (c) => {
      if (!c) return;
      for (const x of cards) x.tabIndex = x === c ? 0 : -1;
      c.focus();
      c.scrollIntoView?.({ block: "nearest" });
      gate.hover(c.dataset.theme);
    };
    const columns = () => {
      const tpl = (globalThis.getComputedStyle?.(grid)?.gridTemplateColumns ?? "").trim();
      return tpl && tpl !== "none" ? tpl.split(/\s+/).length : 3;
    };
    grid.addEventListener("keydown", (e) => {
      const on = visible();
      const i = on.indexOf(e.target?.closest?.(".settings-theme"));
      if (i < 0) return;
      const cols = columns();
      const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols }[e.key];
      let next = null;
      if (e.key === "ArrowUp" && i < cols) {
        e.preventDefault();
        gate.leave();
        search.focus();
        return;
      }
      if (step) next = on[Math.max(0, Math.min(on.length - 1, i + step))];
      else if (e.key === "Home") next = on[0];
      else if (e.key === "End") next = on[on.length - 1];
      if (!next) return;
      e.preventDefault();
      focusCard(next);
    });
    // Tabbing out of the grid puts the kept theme back, as leaving it does.
    grid.addEventListener("focusout", (e) => {
      if (!grid.contains(e.relatedTarget) && !grid.matches?.(":hover")) gate.leave();
    });

    const add = (list) => {
      for (const src of list) {
        if (only && !src.name.toLowerCase().includes(only)) continue;
        if (sources.has(src.id)) continue;
        sources.set(src.id, src);
        const card = this.themeCard(src);
        card.addEventListener("click", () => {
          gate.cancel();
          shown = src.id;
          setSettings({ [f.key]: src.id, themeSource: src.id === DEFAULT_THEME_ID ? null : src });
          paint();
        });
        cards.push(card);
        grid.appendChild(card);
      }
      paint();
      refilter();
    };
    // Omarchy's own palette, when the desktop is Omarchy (omarchyTheme.js).
    add([DEFAULT_SOURCE, ...(omarchySource() ? [omarchySource()] : [])]);
    // Gogh's arrive with the catalog (loaded as the modal opened).
    const cat = catalogNow();
    if (cat) add(cat);
    else loadCatalog().then(add, () => {});

    // Closing the modal mid-hover (Escape, Done) must not leave a preview
    // painted that nobody kept.
    this.endPreviews.push(() => {
      gate.cancel();
      if (shown !== settings().theme) applyTheme(kept());
      shown = settings().theme;
    });
    return wrap;
  }

  themeCard(src) {
    const card = el("button", "settings-theme");
    card.type = "button";
    card.dataset.theme = src.id;
    card.setAttribute("role", "radio");
    card.title = src.author && !["Conch", "term.hut"].includes(src.author) ? `${src.name} — ${src.author}` : src.name;
    const c = cardColors(src);
    const art = div("settings-theme-art");
    art.style.setProperty("background", c.base);
    for (const [color, w, op] of [[c.accent, 70], [c.green, 45], [c.text, 85, 0.5], [c.blue, 55]]) {
      const bar = el("i");
      bar.style.setProperty("background", color);
      bar.style.setProperty("width", `${w}%`);
      if (op) bar.style.setProperty("opacity", String(op));
      art.appendChild(bar);
    }
    const dots = el("span", "settings-theme-dots");
    for (const i of [1, 3, 2, 6, 4, 5]) {
      const d = el("b");
      d.style.setProperty("background", src.ansi[i]);
      dots.appendChild(d);
    }
    art.appendChild(dots);
    const name = div("settings-theme-name");
    name.append(el("span", null, src.name), el("small", null, src.variant));
    card.append(art, name);
    return card;
  }

  /// Solid ── ● ── Glass, and the value. The glass follows the drag (painted,
  /// not stored); the value is stored on release.
  transparency(f) {
    const wrap = div("settings-glass");
    const input = el("input");
    input.type = "range";
    input.min = 0;
    input.max = 100;
    input.step = 1;
    input.setAttribute("aria-valuetext", "");
    const out = el("output", "settings-glass-value");
    const show = (v) => {
      out.textContent = v === 0 ? "Solid" : `${v}%`;
      input.setAttribute("aria-valuetext", out.textContent);
      input.style.setProperty("--fill", `${v}%`);
    };
    const sync = () => {
      const v = Number(settings()[f.key]) || 0;
      input.value = v;
      show(v);
    };
    input.addEventListener("input", () => {
      const v = Number(input.value);
      show(v);
      paintGlass(v);
    });
    input.addEventListener("change", () => setSettings({ [f.key]: Math.round(Number(input.value)) }));
    this.painting.painters.push(sync); // a Reset, another window
    sync();
    wrap.append(el("span", "settings-glass-end", "Solid"), input, el("span", "settings-glass-end", "Glass"), out);
    return wrap;
  }

  // --- One builder per control type. Each writes through on input. ---

  text(f) {
    const input = el("input", "settings-input");
    input.type = "text";
    input.spellcheck = false;
    input.autocapitalize = "off";
    input.placeholder = f.placeholder ?? "";
    input.value = settings()[f.key];
    // A field with `validate(value) -> message` flags what it would refuse
    // as you type; the value is still stored, so a half-typed path survives.
    // (ariaInvalid reflects the attribute; null removes it.)
    const check = () => {
      const problem = f.validate(input.value);
      input.title = problem;
      input.ariaInvalid = problem ? "true" : null;
    };
    input.addEventListener("input", () => {
      setSettings({ [f.key]: input.value });
      if (f.validate) check();
    });
    if (f.validate) check();
    return input;
  }

  /// A font family menu: `builtIn` (the default first, stored as "") above
  /// every installed family. Filled again when the installed list lands, which
  /// can be after the modal opened.
  font(f) {
    const sel = el("select", "settings-input settings-font");
    const [def, ...rest] = f.builtIn;
    const fill = () => {
      const current = settings()[f.key];
      const taken = new Set(f.builtIn.map((n) => n.toLowerCase()));
      const group = (label, entries) => {
        const g = el("optgroup");
        g.label = label;
        for (const [value, text] of entries) {
          const o = el("option", null, text);
          o.value = value;
          g.appendChild(o);
        }
        return g;
      };
      const groups = [group("Built in", [["", `${def} (default)`], ...rest.map((n) => [n, n])])];
      const others = (installedNames ?? []).filter((n) => !taken.has(n.toLowerCase()));
      if (others.length) groups.push(group("Installed", others.map((n) => [n, n])));
      // A stored family on neither list keeps its place, rather than the
      // menu quietly showing the default over a value it isn't using.
      const known = current === "" || [...rest, ...others].some((n) => n === current);
      if (!known) groups.unshift(group("Current", [[current, current]]));
      sel.replaceChildren(...groups);
      sel.value = current;
    };
    fill();
    // `numeric` keeps a number a number: the options' values are strings.
    sel.addEventListener("change", () => setSettings({ [f.key]: f.numeric ? Number(sel.value) : sel.value }));
    this.painting.painters.push(() => {
      if (document.activeElement !== sel) fill();
    });
    return sel;
  }

  /// A number is a − / value / + stepper (still typeable), or with `slider` a
  /// range with its value beside it. Either way the stored value is clamped
  /// and rounded to the field's bounds.
  number(f) {
    const clamp = (n) => Math.min(f.max ?? Infinity, Math.max(f.min ?? -Infinity, Math.round(n)));
    const step = f.step ?? 1;
    if (f.slider) {
      const wrap = div("settings-slider");
      const input = el("input");
      input.type = "range";
      input.min = f.min;
      input.max = f.max;
      input.step = step;
      input.value = settings()[f.key];
      const out = el("output", "settings-slider-value");
      const paint = () => {
        out.textContent = `${settings()[f.key]}${f.unit ?? ""}`;
      };
      // The label follows the drag; the scale lands on release — applied live,
      // it would resize the modal, and move the thumb, under the pointer.
      input.addEventListener("input", () => {
        out.textContent = `${input.value}${f.unit ?? ""}`;
      });
      input.addEventListener("change", () => {
        setSettings({ [f.key]: clamp(Number(input.value)) });
        paint();
      });
      // ⌘+ / ⌘− move the scale behind the modal's back.
      this.painting.painters.push(() => {
        input.value = settings()[f.key];
        paint();
      });
      paint();
      wrap.append(input, out);
      return wrap;
    }
    const wrap = div("settings-number");
    const input = el("input", "settings-input");
    input.type = "number";
    if (f.min != null) input.min = f.min;
    if (f.max != null) input.max = f.max;
    input.step = step;
    input.value = settings()[f.key];
    // Clamp on change rather than input, so typing "1" on the way to "120"
    // isn't snapped up to the minimum mid-keystroke.
    const commit = (n) => {
      if (!Number.isFinite(n)) return;
      const v = clamp(n);
      input.value = v;
      setSettings({ [f.key]: v });
    };
    input.addEventListener("change", () => commit(Number(input.value)));
    input.addEventListener("blur", () => commit(Number(input.value)));
    const nudge = (dir) => {
      const b = mkBtn(dir < 0 ? "−" : "+", "settings-step", () => commit(Number(input.value) + dir * step));
      b.type = "button";
      b.tabIndex = -1; // the input takes ↑/↓ itself; the buttons are for the pointer
      b.setAttribute("aria-label", `${dir < 0 ? "Decrease" : "Increase"} ${f.label}`);
      return b;
    };
    wrap.append(nudge(-1), input, nudge(1));
    if (f.unit) wrap.append(el("span", "settings-unit", f.unit));
    return wrap;
  }

  select(f) {
    const sel = el("select", "settings-input");
    const options = typeof f.options === "function" ? f.options() : f.options;
    for (const [value, label] of options) {
      const o = el("option", null, label);
      o.value = value;
      sel.appendChild(o);
    }
    sel.value = settings()[f.key];
    // A stored value no longer on the list (a model that went away) would
    // leave the select blank — show the first option instead of nothing.
    if (sel.selectedIndex < 0) sel.selectedIndex = 0;
    sel.addEventListener("change", () => setSettings({ [f.key]: sel.value }));
    return sel;
  }

  /// A short list of choices shown all at once — the cursor shape, where a
  /// dropdown would hide two of three words behind a click.
  segmented(f) {
    const wrap = div("settings-seg");
    wrap.setAttribute("role", "radiogroup");
    wrap.setAttribute("aria-label", f.label);
    const btns = [];
    const paint = () => {
      for (const b of btns) b.setAttribute("aria-checked", String(b.dataset.value === settings()[f.key]));
    };
    for (const [value, label] of f.options) {
      const b = mkBtn(label, "settings-seg-btn", () => {
        setSettings({ [f.key]: value });
        paint();
      });
      b.type = "button";
      b.dataset.value = value;
      b.setAttribute("role", "radio");
      btns.push(b);
      wrap.appendChild(b);
    }
    paint();
    return wrap;
  }

  /// A shortcut recorder: focus it and press the keys. Stores the
  /// accelerator (quickTerm.js), shows the glyphs. Escape still closes the
  /// modal and Tab still moves on, so the keyboard is never trapped in it.
  hotkey(f) {
    const input = el("input", "settings-input settings-hotkey");
    input.type = "text";
    input.readOnly = true;
    input.spellcheck = false;
    const paint = () => {
      input.value = accelLabel(settings()[f.key]);
    };
    paint();
    input.addEventListener("focus", () => {
      input.value = "";
      input.placeholder = "Press keys…";
    });
    input.addEventListener("blur", paint);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) return;
      e.preventDefault();
      const accel = accelFromEvent(e);
      if (!accel) return;
      setSettings({ [f.key]: accel });
      paint();
      openModal?.refreshWarnings(); // the last registration's answer goes stale
    });
    return input;
  }

  /// A checkbox underneath (keyboard, forms and screen readers know it), drawn
  /// as a switch by CSS. `values: [off, on]` stores those instead of false /
  /// true, for a setting with words for its two states ("ports.announce").
  toggle(f) {
    const wrap = div("settings-check");
    const input = el("input", "settings-switch");
    input.type = "checkbox";
    input.setAttribute("role", "switch");
    input.checked = f.values ? settings()[f.key] === f.values[1] : !!settings()[f.key];
    input.addEventListener("change", () =>
      setSettings({ [f.key]: f.values ? f.values[input.checked ? 1 : 0] : input.checked }));
    wrap.appendChild(input);
    // `lock(key)`: why the switch can't move right now (the last sidebar tab
    // on), or "". Disabled, with the reason as its tooltip; repainted on
    // every change, so the lock lifts the moment another tab comes back.
    if (f.lock) {
      const paint = () => {
        const why = f.lock(f.key);
        input.checked = !!settings()[f.key];
        input.disabled = !!why;
        wrap.classList.toggle("locked", !!why);
        wrap.title = why;
        input.title = why;
      };
      paint();
      this.painting.painters.push(paint);
    }
    return wrap;
  }

  close() {
    for (const end of this.endPreviews) end();
    for (const end of this.endModHosts) end();
    document.removeEventListener("keydown", this.onKey, true);
    this.unsubscribe?.();
    this.releaseDialog?.();
    this.endTraceView?.();
    this.overlay.remove();
    openModal = null;
  }

  /// On the design site (devkit's `kit trace`, which defines
  /// __devkitTraceLoaded; the app never does), pins left in Settings belong
  /// to the pane they were left on: the view is "settings:<pane>" and they
  /// sit on the panel, so they show only while that pane is up and the
  /// page's own pins come back when Settings closes. The tracer reads
  /// window.devkitTrace afresh on every draw, hover and click.
  traceView() {
    if (!window.__devkitTraceLoaded) return;
    const had = Object.prototype.hasOwnProperty.call(window, "devkitTrace");
    const prev = window.devkitTrace;
    window.devkitTrace = {
      ...prev,
      view: () => {
        if (this.query) return "settings:search";
        if (isMobile && !this.panel.classList.contains("drilled")) return "settings";
        return `settings:${this.active}`;
      },
      root: () => this.panel,
    };
    // The tracer's own Esc runs before ours and turns comment mode off, so
    // whether it was on is taken first, on the way down from window.
    const before = () => (this.traceWasOn = document.documentElement.classList.contains("dkt-on"));
    window.addEventListener("keydown", before, true);
    this.endTraceView = () => {
      window.removeEventListener("keydown", before, true);
      if (had) window.devkitTrace = prev;
      else delete window.devkitTrace;
    };
  }
}

// A field whose default is missing from DEFAULTS would render as `undefined`
// and persist that; catch it at load rather than in the UI. The unstored rows
// are exempt — none is a stored value itself.
for (const s of SECTIONS) {
  for (const f of s.fields) {
    if (UNSTORED.includes(f.type)) continue;
    for (const k of fieldKeys(f)) if (!(k in DEFAULTS)) console.warn(`settings: no default for "${k}"`);
  }
}
