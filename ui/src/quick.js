// The quick terminal's page (ui/quick.html): one xterm on one shell, in the
// borderless window src-tauri/src/quick.rs drops down on the global hotkey.
//
// The shell is the active project's quick window on the `-L hut` tmux server
// (shellKeys.js quickSession), so hiding the window, quitting the app or
// switching projects and back all come back to the same shell. Each press
// re-reads the active project (quick://shown); a different one re-attaches
// this one xterm to that project's quick window, and the old window keeps
// running in tmux for when it is active again. Without tmux it is a plain
// login shell that lives as long as the app does.
//
// None of the main window's boot runs here — no layout, no sweep, no
// anchors UI — which is why this is its own page rather than index.html with
// a flag. The same modules paint it: themes.js, settings.js, theme.js.
const { Terminal } = window;
const { FitAddon } = window.FitAddon;
const { WebglAddon } = window.WebglAddon;
const { WebLinksAddon } = window.WebLinksAddon;
import { invoke, listen } from "./tauri.js";
import { copyOutsideGesture } from "./clipboard.js";
import { parseOsc52 } from "./copyText.js";
import {
  settings, onSettingsChange, applyCssSettings, termFontPx, monoStack,
} from "./settings.js";
import { applyTheme, resolveTheme } from "./themes.js";
import { terminalTheme } from "./theme.js";
import { ensureFontLoaded } from "./fontloader.js";
import { openExternal } from "./links.js";
import { createSpawnGate } from "./spawnGate.js";
import { connLabel } from "./hostPaths.js";
import { projectSession, quickSession } from "./shellKeys.js";
import { tmuxStyle } from "./tmuxStyle.js";
import { createTmuxStream, createTmuxSync, resizeLikeTmux, REFRESH_KEY, DROP_OSC } from "./tmuxStream.js";
import { accelLabel, activeAnchorOf, targetKey, whereLabel } from "./quickTerm.js";

// The backend's session id for this shell. Not a pane key (`sh_…`), so no
// window's sweep or snapshot pass ever counts it as one of theirs.
const TERM_ID = "quick";

applyTheme(resolveTheme(settings().theme, settings().themeSource));
applyCssSettings();
// Before xterm measures its cell grid (see main.js).
await ensureFontLoaded(monoStack());

const host = document.getElementById("quick-term");
const term = new Terminal({
  fontFamily: monoStack(),
  fontSize: termFontPx(),
  cursorStyle: settings().termCursorStyle,
  cursorBlink: settings().termCursorBlink,
  macOptionIsMeta: true,
  macOptionClickForcesSelection: true, // see terminals.js makePane
  scrollback: settings().termScrollback,
  theme: terminalTheme("--ctp-mantle"), // quick.html paints the page mantle
  allowTransparency: true, // the page behind is the background (theme.js)
});
let viaTmux = false; // a tmux client is on the PTY (attach)
// How much of the scrollback is tmux's history line for line (tmuxStream.js).
const sync = createTmuxSync(term);
// Resized the way tmux resizes the pane behind it (tmuxStream.js).
const plainResize = term.resize.bind(term);
term.resize = (cols, rows) =>
  viaTmux
    ? resizeLikeTmux(term, plainResize, cols, rows, {
      statusRows: tmuxStyle().status ? 1 : 0, known: sync.known, more: sync.more, onOverwrite: () => sync.overwritten(),
    })
    : plainResize(cols, rows);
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

const gate = createSpawnGate();
let attached = null; // targetKey of the shell on screen; null: none yet, or it ended
// A tmux client's bytes go through the same filter as a pane's (see
// tmuxStream.js): a full-screen program gets xterm's alternate screen.
const tstream = createTmuxStream({
  rows: () => term.rows,
  statusRows: () => (tmuxStyle().status ? 1 : 0),
  onRefresh: () => {
    if (viaTmux) invoke("pty_write", { termId: TERM_ID, data: REFRESH_KEY }).catch(() => {});
  },
});

term.onData((data) => invoke("pty_write", { termId: TERM_ID, data }).catch(() => {}));
term.onResize(({ cols, rows }) =>
  invoke("pty_resize", { termId: TERM_ID, cols, rows }).catch(() => {}),
);
new ResizeObserver(() => fit.fit()).observe(host);

listen(`pty://output/${TERM_ID}`, (e) => {
  if (!gate.passesOutput(e.payload.gen)) return;
  const bytes = new Uint8Array(e.payload.bytes);
  if (viaTmux) term.write(tstream.feed(bytes), () => sync.drawn());
  else term.write(bytes);
});
// OSC 52: a program's copy (vim, tmux copy mode, Claude Code) — see
// terminals.js. This window is always native, so the app path is there.
term.parser.registerOscHandler(52, (data) => {
  const text = parseOsc52(data);
  if (text) copyOutsideGesture(text);
  return true;
});
// Where tmux skipped lines on screen: its history is ahead of the scrollback.
term.parser.registerOscHandler(DROP_OSC, () => {
  if (viaTmux) sync.skipped();
  return true;
});
listen(`pty://exit/${TERM_ID}`, (e) => {
  if (!gate.passesExit(e.payload?.gen)) return;
  attached = null;
  // A dropped SSH link keeps the screen; the next press reconnects.
  if (e.payload?.lost) {
    term.write("\r\n[connection lost — press the hotkey again to reconnect]\r\n");
    return;
  }
  // The shell ended (`exit`, ^D): nothing left to look at. The next press
  // starts a fresh one.
  invoke("quick_terminal_hide").catch(() => {});
});

/// The tmux window to attach for `anchor`, or null for a plain login shell.
/// A remote host is probed where it lives, which also writes its config.
async function sessionFor(anchor, project) {
  const conn = anchor?.connection ?? null;
  try {
    if (!conn) return (await invoke("tmux_probe"))?.available ? quickSession(project) : null;
    const id = await invoke("install_id");
    const probe = await invoke("tmux_probe_remote", { conn, style: tmuxStyle() });
    return probe?.available ? quickSession(project, id) : null;
  } catch {
    return null;
  }
}

async function attach(anchor) {
  const project = projectSession(anchor?.path);
  const session = await sessionFor(anchor, project);
  const token = gate.begin();
  term.reset();
  viaTmux = !!session;
  tstream.reset();
  sync.reset();
  term.options.scrollOnEraseInDisplay = viaTmux; // see terminals.js spawn
  try {
    const gen = await invoke("pty_spawn", {
      termId: TERM_ID,
      cwd: anchor?.path ?? null,
      cols: term.cols,
      rows: term.rows,
      conn: anchor?.connection ?? null,
      session,
      project: session ? project : null,
    });
    gate.settle(token, gen);
  } catch (e) {
    attached = null;
    if (gate.isCurrent(token)) term.write(`\r\n[terminal error: ${e}]\r\n`);
  }
}

function paintWhere(anchor) {
  const where = document.getElementById("quick-where");
  where.textContent = whereLabel(anchor, connLabel);
  where.title = anchor?.path ?? "";
}

function paintHint() {
  const hint = document.getElementById("quick-hint");
  hint.replaceChildren();
  const kbd = document.createElement("kbd");
  kbd.textContent = accelLabel(settings().quickHotkey);
  hint.append(kbd, " hide");
}

/// The window just came down: be on the active project's shell, sized to
/// the window, with the caret in it. One at a time — a press that lands while
/// the first boot is still attaching must not attach twice.
let busy = Promise.resolve();
function onShown() {
  busy = busy.then(async () => {
    const doc = await invoke("anchors_load").catch(() => null);
    const anchor = activeAnchorOf(doc);
    paintWhere(anchor);
    fit.fit();
    const key = targetKey(anchor);
    if (key !== attached) {
      attached = key;
      await attach(anchor);
    }
    term.focus();
  });
  return busy;
}

paintHint();
listen("quick://shown", onShown);

// Preferences changed in another window (theme, font, cursor, the hotkey the
// bar names): settings.js hears it through the storage event.
onSettingsChange((patch, all) => {
  if ("theme" in patch || "themeSource" in patch) {
    applyTheme(resolveTheme(all.theme, all.themeSource));
    term.options.theme = terminalTheme("--ctp-mantle");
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
  if ("termScrollback" in patch) term.options.scrollback = all.termScrollback;
  if ("quickHotkey" in patch) paintHint();
});

// The first press builds this window and shows it before this page has
// loaded, so its quick://shown can go unheard: catch up if already on screen.
// Built ahead of time (quick.rs, at enable), the shell waits for the press.
const me = window.__TAURI__?.window?.getCurrentWindow?.();
if (await me?.isVisible?.().catch(() => false)) onShown();
