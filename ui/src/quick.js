// The quick terminal's page (ui/quick.html): one xterm on one shell, in the
// borderless window src-tauri/src/quick.rs drops down on the global hotkey.
//
// The shell is the active project's quick pane, held by a shell holder
// (shellKeys.js quickSession), so hiding the window, quitting the app or
// switching projects and back all come back to the same shell. Each press
// re-reads the active project (quick://shown); a different one re-attaches
// this one xterm to that project's quick pane, and the old one keeps running
// in its holder for when it is active again. On a host that can't hold
// panes it is a plain login shell that lives as long as the app does.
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
import { ensureFontLoaded, onFontFacesLoaded } from "./fontloader.js";
import { openExternal } from "./links.js";
import { createSpawnGate } from "./spawnGate.js";
import { makeInputQueue, outputBytes } from "./ptyIo.js";
import { webglTerminals } from "./termRenderer.js";
import { trackOption, optionIsMeta } from "./termKeys.js";
import { connLabel } from "./hostPaths.js";
import { projectSession, quickSession } from "./shellKeys.js";
import { accelLabel, activeAnchorOf, targetKey, whereLabel } from "./quickTerm.js";

// The backend's session id for this shell. Not a pane key (`sh_…`), so no
// window's sweep or snapshot pass ever counts it as one of theirs.
const TERM_ID = "quick";

applyTheme(resolveTheme(settings().theme, settings().themeSource));
applyCssSettings();
// Before xterm measures its cell grid (see main.js). Regular only; bold and
// italic land after, and the glyphs drawn in a fallback are dropped then
// (onFontFacesLoaded below).
await ensureFontLoaded(monoStack());

const host = document.getElementById("quick-term");
const term = new Terminal({
  fontFamily: monoStack(),
  fontSize: termFontPx(),
  cursorStyle: settings().termCursorStyle,
  cursorBlink: settings().termCursorBlink,
  macOptionIsMeta: optionIsMeta(settings().termOptionMeta), // kept current below
  macOptionClickForcesSelection: true, // see terminals.js makePane
  scrollback: settings().termScrollback,
  theme: terminalTheme("--ctp-mantle"), // quick.html paints the page mantle
  allowTransparency: true, // the page behind is the background (theme.js)
});
onFontFacesLoaded(() => term.clearTextureAtlas());
const fit = new FitAddon();
term.loadAddon(fit);
term.loadAddon(new WebLinksAddon((_e, uri) => openExternal(uri)));
term.open(host);
// Which Option is Meta, per keystroke: Settings ▸ Terminal ▸ Option as Meta,
// "left" included (termKeys.js; terminals.js onTermKey does the same).
const optionHeld = { left: false, right: false };
term.attachCustomKeyEventHandler((ev) => {
  const meta = optionIsMeta(settings().termOptionMeta, trackOption(optionHeld, ev));
  if (term.options.macOptionIsMeta !== meta) term.options.macOptionIsMeta = meta;
  return true;
});
if (webglTerminals()) {
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch {
    // No WebGL: the DOM renderer draws it.
  }
}

const gate = createSpawnGate();
let attached = null; // targetKey of the shell on screen; null: none yet, or it ended

// In order, one write in flight (ptyIo.js); a refusal is printed in place,
// once per run, since this window has no toasts.
const input = makeInputQueue((data) => invoke("pty_write", { termId: TERM_ID, data }), {
  onError: (err, { first }) => {
    if (first) term.write(`\r\n\x1b[2m[input not sent: ${err}]\x1b[0m\r\n`);
  },
});
term.onData((data) => input.send(data));
term.onResize(({ cols, rows }) =>
  invoke("pty_resize", { termId: TERM_ID, cols, rows }).catch(() => {}),
);
new ResizeObserver(() => fit.fit()).observe(host);

listen(`pty://output/${TERM_ID}`, (e) => {
  if (!gate.passesOutput(e.payload.gen)) return;
  term.write(outputBytes(e.payload));
});
// OSC 52: a program's copy (vim, Claude Code) — see
// terminals.js. This window is always native, so the app path is there.
term.parser.registerOscHandler(52, (data) => {
  const text = parseOsc52(data);
  if (text) copyOutsideGesture(text);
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

/// The pane to attach for `anchor`, or null for a plain login shell. This
/// machine always holds panes; a remote host is asked whether it can (which
/// installs conch-server there if it isn't yet).
async function sessionFor(anchor, project) {
  const conn = anchor?.connection ?? null;
  try {
    if (!conn) return quickSession(project);
    const id = await invoke("install_id");
    const probe = await invoke("holders_probe_remote", { conn });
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
