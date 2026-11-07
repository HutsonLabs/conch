// A terminal window the desktop asked for (ui/term.html): Super+Return under
// Omarchy, or any `xdg-terminal-exec` — see src-tauri/src/term_window.rs.
//
// One xterm on one plain login shell in the requested directory, or on the
// requested command (`-e`), which closes the window when it ends unless the
// request said `--hold`. The request arrives as window.__HUT_TERM__ (term_window.rs
// Launch). Same painting as the quick terminal: themes.js, settings.js,
// theme.js — so the Omarchy theme follows here too, through the settings the
// main window keeps.
const { Terminal } = window;
const { FitAddon } = window.FitAddon;
const { WebglAddon } = window.WebglAddon;
const { WebLinksAddon } = window.WebLinksAddon;
import { invoke, listen, ownLabel } from "./tauri.js";
import { copyOutsideGesture, copyText, readClipboard } from "./clipboard.js";
import { parseOsc52 } from "./copyText.js";
import { settings, onSettingsChange, applyCssSettings, termFontPx, monoStack } from "./settings.js";
import { applyTheme, resolveTheme } from "./themes.js";
import { terminalTheme } from "./theme.js";
import { ensureFontLoaded } from "./fontloader.js";
import { openExternal } from "./links.js";
import { createSpawnGate } from "./spawnGate.js";
import { clipboardKey, exitAction } from "./termWindowKeys.js";
import { initOmarchyTheme } from "./omarchyTheme.js";
import { setSettings } from "./settings.js";

const launch = window.__HUT_TERM__ ?? {};
// Its own session id, from its own window label (term-<n>): no pane key, so
// no workspace sweep counts it, and closing the window ends it
// (release_gui_window).
const TERM_ID = `tw-${ownLabel}`;
const me = window.__TAURI__?.window?.getCurrentWindow?.();

applyTheme(resolveTheme(settings().theme, settings().themeSource));
applyCssSettings();
// With no workspace window open, this window is the one that hears Omarchy's
// theme switches.
initOmarchyTheme({ invoke, listen }, { settings, setSettings });
await ensureFontLoaded(monoStack());

const host = document.getElementById("term");
const term = new Terminal({
  fontFamily: monoStack(),
  fontSize: termFontPx(),
  cursorStyle: settings().termCursorStyle,
  cursorBlink: settings().termCursorBlink,
  scrollback: settings().termScrollback,
  theme: terminalTheme(),
  allowTransparency: true,
});
const fit = new FitAddon();
term.loadAddon(fit);
term.loadAddon(new WebLinksAddon((_e, uri) => openExternal(uri)));
term.open(host);
try {
  const webgl = new WebglAddon();
  webgl.onContextLoss(() => webgl.dispose());
  term.loadAddon(webgl);
} catch {
  // No WebGL: the DOM renderer draws it.
}
fit.fit();

// A Linux terminal's clipboard keys (Ctrl+Shift+C/V, and Ctrl/Shift+Insert,
// which Omarchy's Super+C/V send): taken here, every other key is the
// program's.
term.attachCustomKeyEventHandler((e) => {
  const key = clipboardKey(e);
  if (!key) return true;
  if (e.type === "keydown") {
    e.preventDefault();
    if (key === "copy") copyText(term.getSelection());
    else readClipboard().then((t) => t && term.paste(t));
  }
  return false;
});

const gate = createSpawnGate();
term.onData((data) => invoke("pty_write", { termId: TERM_ID, data }).catch(() => {}));
term.onResize(({ cols, rows }) => invoke("pty_resize", { termId: TERM_ID, cols, rows }).catch(() => {}));
new ResizeObserver(() => fit.fit()).observe(host);
// The program names the window (OSC 0/2), as the compositor's title shows it.
term.onTitleChange((t) => t && me?.setTitle?.(t).catch?.(() => {}));

listen(`pty://output/${TERM_ID}`, (e) => {
  if (!gate.passesOutput(e.payload.gen)) return;
  term.write(new Uint8Array(e.payload.bytes));
});
term.parser.registerOscHandler(52, (data) => {
  const text = parseOsc52(data);
  if (text) copyOutsideGesture(text);
  return true;
});
listen(`pty://exit/${TERM_ID}`, (e) => {
  if (!gate.passesExit(e.payload?.gen)) return;
  if (exitAction(launch) === "hold") {
    term.write("\r\n[process exited — close the window when done]\r\n");
    return;
  }
  me?.close?.().catch?.(() => {});
});

onSettingsChange((patch, all) => {
  if ("theme" in patch || "themeSource" in patch) {
    applyTheme(resolveTheme(all.theme, all.themeSource));
    term.options.theme = terminalTheme();
  }
  if ("fontMono" in patch || "termFontSize" in patch || "uiScale" in patch) {
    applyCssSettings();
    ensureFontLoaded(monoStack()).then(() => {
      term.options.fontFamily = monoStack();
      term.options.fontSize = termFontPx();
      fit.fit();
    });
  }
  if ("termCursorStyle" in patch) term.options.cursorStyle = all.termCursorStyle;
  if ("termCursorBlink" in patch) term.options.cursorBlink = all.termCursorBlink;
});

const token = gate.begin();
try {
  const command = Array.isArray(launch.command) && launch.command.length ? launch.command : null;
  const gen = await invoke("pty_spawn", {
    termId: TERM_ID,
    cwd: launch.dir ?? null,
    cols: term.cols,
    rows: term.rows,
    conn: null,
    session: null,
    project: null,
    command,
  });
  gate.settle(token, gen);
} catch (e) {
  if (gate.isCurrent(token)) term.write(`\r\n[terminal error: ${e}]\r\n`);
}
term.focus();
