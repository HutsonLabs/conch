// Typing on the phone (docs/mockups/ios 08/09): while a terminal or a file
// has the keyboard, the tab strip steps aside and one glass key row docks on
// the keyboard's top edge, with the hide-keyboard circle at its right. The
// active tab picks the row: a shell gets the terminal row (esc, sticky ctrl
// and alt, tab, arrows, the TUI symbols, ^C ^D ^Z ^R), a file the editor's
// (indent, arrows, undo, the brackets iOS hides). Both are the user's to
// customise (settings mobile.keyRow.terminal / .editor, mobileKeyEditor.js);
// the settings slider is the last item in each row.
//
// At a shell prompt the compose line rides above the row. The bytes, the
// rows and the sticky modifiers are keyRow.js's; when the compose line shows
// is composeLine.js's; this module owns the DOM, the keyboard's height, and
// getting keys into the focused xterm or editor.
//
// Terminal keys go in through xterm's own `input()`, as if typed: the bytes
// take exactly the path a keystroke does (the size claim, the
// paste gate). Editor keys run through CodeMirror: text as an input
// transaction, arrows and recorded combos through the view's own keymap
// (vim and emacs included), indent and undo as its commands.
import { el, div, mkBtn } from "./dom.js";
import { ROW_SETTING, normalizeRow, rowButtons, createKeyRow, editorAction } from "./keyRow.js";
import { composeVisible, composeSubmit, createComposeHistory } from "./composeLine.js";
import { activeTerm, promptState, runCommandInShell } from "./terminals.js";
import { activeEditorView } from "./editor.js";
import { getSetting, onSettingsChange } from "./settings.js";
import { undo, redo, indentMore, indentLess, runScopeHandlers } from "../vendor/codemirror/codemirror.js";
import { ICONS } from "./mobileIcons.js";
import { keyboardHeight, keyboardUp, shortScreen } from "./mobileViewport.js";

const XTERM_INPUT = ".xterm-helper-textarea";
const EDITOR_INPUT = "#editor-pane .cm-content";

/// Build the row into `host` and start following the keyboard. `customize(kind)`
/// opens the key-row editor on that row. `guardFocus` (the phone) lets a
/// terminal or the editor keep the focus only when the user reached for it;
/// the iPad's desktop shell passes false, since there the focus a tab switch
/// gives is what a hardware keyboard types into. Returns `{ refresh(),
/// wants(), kind() }` — call refresh when the tab in front may have changed.
export function initTyping(host, { customize = () => {}, guardFocus = true } = {}) {
  const root = document.documentElement;
  const mods = createKeyRow();
  const history = createComposeHistory();

  // --- the compose line ---------------------------------------------------
  const compose = div("m-compose m-glass");
  const field = el("input", "m-compose-field");
  field.type = "text";
  field.placeholder = "command";
  field.spellcheck = false;
  field.autocapitalize = "off";
  field.autocomplete = "off";
  field.setAttribute("autocorrect", "off");
  field.setAttribute("enterkeyhint", "send");
  field.setAttribute("aria-label", "Command line");
  const send = mkBtn("", "m-compose-send", () => submit());
  send.innerHTML = ICONS.ret;
  send.setAttribute("aria-label", "Run");
  keepFocus(send);
  compose.append(field, send);
  compose.hidden = true;

  function submit() {
    const st = promptState();
    const { line } = composeSubmit(field.value);
    field.value = "";
    history.add(line);
    if (!st) return;
    if (line) runCommandInShell(st.termId, line, { focus: false });
    else activeTerm()?.input("\r", true);
  }
  field.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      submit();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      field.value = history.up(field.value);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      field.value = history.down(field.value);
    }
  });

  // --- the key row ----------------------------------------------------------
  const row = div("m-keyrow");
  const capsule = div("m-keys m-glass");
  const strip = div("m-ks");
  strip.setAttribute("role", "toolbar");
  capsule.appendChild(strip);
  const hide = mkBtn("", "m-gc m-glass m-khide", () => document.activeElement?.blur?.());
  hide.innerHTML = ICONS.kbdDown;
  hide.setAttribute("aria-label", "Hide keyboard");
  keepFocus(hide);
  row.append(capsule, hide);
  host.append(compose, row);

  let drawn = null; // the kind the row was last built for
  let buttons = new Map(); // key -> button
  const ids = (kind) => normalizeRow(kind, getSetting(ROW_SETTING[kind]));

  function build(kind) {
    drawn = kind;
    strip.replaceChildren();
    buttons = new Map();
    strip.setAttribute("aria-label", kind === "editor" ? "Editor keys" : "Terminal keys");
    strip.dataset.kind = kind;
    for (const b of rowButtons(kind, ids(kind))) {
      if (b.bar) {
        strip.appendChild(div("m-kbar"));
        continue;
      }
      const btn = mkBtn("", "m-key" + (b.combo ? " combo" : ""), () => press(b.key));
      if (b.icon && ICONS[b.icon]) btn.innerHTML = ICONS[b.icon];
      else btn.textContent = b.label;
      btn.dataset.key = b.key;
      if (b.aria && b.aria !== b.label) btn.setAttribute("aria-label", b.aria);
      if (b.sticky) btn.setAttribute("aria-pressed", "false");
      keepFocus(btn);
      buttons.set(b.key, btn);
      strip.appendChild(btn);
    }
    strip.appendChild(div("m-kbar"));
    const cfg = mkBtn("", "m-key m-kcfg", () => {
      const k = drawn;
      document.activeElement?.blur?.();
      customize(k);
    });
    cfg.innerHTML = ICONS.sliders;
    cfg.dataset.key = "customize";
    cfg.setAttribute("aria-label", "Customize key row");
    keepFocus(cfg);
    strip.appendChild(cfg);
    strip.scrollLeft = 0;
    paintEnds();
    paintMods();
  }
  const paintEnds = () => {
    const end = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 2;
    strip.toggleAttribute("data-end", end && strip.scrollLeft > 2);
    strip.toggleAttribute("data-all", end && strip.scrollLeft <= 2);
  };
  strip.addEventListener("scroll", paintEnds, { passive: true });

  function paintMods() {
    for (const m of ["ctrl", "alt"]) {
      const b = buttons.get(m);
      if (!b) continue;
      b.classList.toggle("on", mods[m] !== "off");
      b.classList.toggle("lock", mods[m] === "lock");
      b.setAttribute("aria-pressed", String(mods[m] !== "off"));
    }
  }

  function press(key) {
    if (drawn === "editor") return pressEditor(key);
    // In the compose line, the arrows edit it rather than the shell, and the
    // symbols type into it.
    if (document.activeElement === field) {
      if (key === "up" || key === "down") {
        field.value = key === "up" ? history.up(field.value) : history.down(field.value);
        return;
      }
      const ch = buttons.get(key)?.textContent;
      if (ch && ch.length === 1 && !buttons.get(key).classList.contains("combo")) {
        insert(field, ch);
        return;
      }
    }
    const bytes = mods.press(key, { appCursor: !!promptState()?.appCursor });
    paintMods();
    if (bytes) activeTerm()?.input(bytes, true);
  }

  function pressEditor(key) {
    const v = activeEditorView();
    const act = editorAction(key);
    if (!v || !act) return;
    if (act.text) {
      v.dispatch({ ...v.state.replaceSelection(act.text), scrollIntoView: true, userEvent: "input.type" });
    } else if (act.cmd) {
      ({ indent: indentMore, outdent: indentLess, undo, redo })[act.cmd]?.(v);
    } else if (act.key) {
      const ev = new KeyboardEvent("keydown", {
        key: act.key, ctrlKey: !!act.ctrl, altKey: !!act.alt, shiftKey: !!act.shift, bubbles: true, cancelable: true,
      });
      if (!runScopeHandlers(v, ev, "editor")) v.contentDOM.dispatchEvent(ev);
    }
    v.focus();
  }

  // Ctrl or Alt armed + a key typed on the system keyboard: the chord
  // instead of the letter. Capture phase on the document, ahead of xterm's
  // own listeners on its textarea. iOS's soft keyboard often sends no usable
  // keydown, so its `beforeinput` is caught too.
  const chord = (e, text) => {
    if (!e.target?.matches?.(XTERM_INPUT) || (mods.ctrl === "off" && mods.alt === "off")) return;
    const b = mods.consume(text);
    if (b === null) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    paintMods();
    activeTerm()?.input(b, true);
  };
  document.addEventListener("keydown", (e) => {
    if (e.key?.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) chord(e, e.key);
  }, true);
  document.addEventListener("beforeinput", (e) => {
    if (e.inputType === "insertText" && e.data) chord(e, e.data);
  }, true);

  // A customised row redraws at once.
  onSettingsChange((patch) => {
    if (drawn && ROW_SETTING[drawn] in patch) build(drawn);
  });

  // --- who may raise the keyboard ---------------------------------------------
  // The desktop focuses the terminal (and the editor) whenever it switches a
  // tab or a workspace; on a phone that focus is the keyboard sliding up over
  // what you came to read. Here a terminal or an editor keeps the focus only
  // when the user just reached for it: a tap in it, or on the row itself.
  let intent = 0;
  const wants = () => {
    intent = Date.now();
  };
  document.addEventListener("pointerdown", (e) => {
    if (e.target?.closest?.("#terminal-stack, #editor-host, .m-kacc, .find-bar")) wants();
  }, true);
  if (guardFocus) document.addEventListener("focusin", (e) => {
    if (e.target?.matches?.(`${XTERM_INPUT}, ${EDITOR_INPUT}`) && Date.now() - intent > 1500) e.target.blur();
  }, true);

  // --- when the row shows --------------------------------------------------
  // Typing = the caret in a terminal (or the compose line), or in the editor.
  const typingNow = () => {
    const a = document.activeElement;
    if (a === field || (!!a?.matches?.(XTERM_INPUT) && !!a.closest("#terminal-pane"))) return "terminal";
    if (a?.matches?.(EDITOR_INPUT) || (!!a?.closest?.(".cm-editor") && !!a.closest("#editor-pane"))) return "editor";
    return null;
  };
  let typing = null;
  const sync = () => {
    const now = typingNow();
    if (now !== typing) {
      typing = now;
      if (typing) document.body.dataset.mtyping = typing;
      else delete document.body.dataset.mtyping;
      if (!typing) {
        mods.reset();
        paintMods();
      }
      window.dispatchEvent(new Event("resize"));
    }
    if (typing && typing !== drawn) build(typing);
    const st = typing === "terminal" ? promptState() : null;
    const show = document.activeElement === field || (typing === "terminal" && composeVisible(st ?? {}));
    if (compose.hidden === show) {
      compose.hidden = !show;
      window.dispatchEvent(new Event("resize"));
    }
    // The panel ends where the row starts.
    if (typing) root.style.setProperty("--m-kacc-h", `${host.offsetHeight}px`);
  };
  document.addEventListener("focusin", () => sync());
  document.addEventListener("focusout", () => setTimeout(sync, 0));
  // The prompt comes and goes as commands run: cheap to ask, so ask often
  // while typing, never otherwise.
  setInterval(() => typing && sync(), 400);

  // --- the keyboard's height --------------------------------------------------
  // WKWebView doesn't shrink the layout viewport for the keyboard; the visual
  // viewport does. The row sits at --m-kb from the bottom, and the panel ends
  // above it.
  const vv = window.visualViewport;
  let lastKb = 0;
  let announced = { up: false, short: false };
  const onViewport = () => {
    const kb = keyboardHeight(window.innerHeight, vv);
    const up = keyboardUp(kb);
    const short = shortScreen(kb, vv ? vv.height : window.innerHeight);
    root.style.setProperty("--m-kb", `${kb}px`);
    document.body.toggleAttribute("data-mkb", up);
    // A phone on its side with the keyboard up: the top bar steps aside so
    // the terminal keeps more than a few rows (mobileViewport.js).
    document.body.toggleAttribute("data-mshort", short);
    // Announced for the screens that follow the keyboard without living
    // here (the D-pad): `m-keyboard` on window, `{ up, short }`, on change.
    if (up !== announced.up || short !== announced.short) {
      announced = { up, short };
      window.dispatchEvent(new CustomEvent("m-keyboard", { detail: { up, short } }));
    }
    // The row may only now be showing (the iPad shows it on the keyboard
    // alone): the panel ends where it starts.
    if (typing) root.style.setProperty("--m-kacc-h", `${host.offsetHeight}px`);
    // iOS scrolls the page to bring the caret into view; the layout is fixed,
    // so put it back.
    if (window.scrollY) window.scrollTo(0, 0);
    // ...and does it ourselves instead: the screens and drawers now end on
    // the keyboard (mobile.css), so the field being typed in scrolls into
    // view inside its own list or form.
    if (keyboardUp(kb) && kb !== lastKb) requestAnimationFrame(revealField);
    lastKb = kb;
  };
  document.addEventListener("focusin", () => {
    if (document.body.hasAttribute("data-mkb")) requestAnimationFrame(revealField);
  });
  vv?.addEventListener("resize", onViewport);
  vv?.addEventListener("scroll", onViewport);
  onViewport();
  build("terminal");
  sync();

  return { refresh: sync, row: mods, wants, kind: () => typing };
}

/// The focused form field, scrolled into view within whatever scrolls it.
/// Not the terminal's input, the editor or the compose line: those sit on
/// the keyboard.
function revealField() {
  const a = document.activeElement;
  if (!a?.matches?.("input, textarea, select") || a.matches(`${XTERM_INPUT}, .m-compose-field`)) return;
  a.scrollIntoView({ block: "nearest" });
  if (window.scrollY) window.scrollTo(0, 0);
}

/// A button on the row must not take focus from the xterm or the editor:
/// that would drop the keyboard. Its click still fires.
export function keepFocus(b) {
  b.tabIndex = -1;
  b.addEventListener("pointerdown", (e) => e.preventDefault());
  b.addEventListener("mousedown", (e) => e.preventDefault());
}

function insert(input, text) {
  const s = input.selectionStart ?? input.value.length;
  const e = input.selectionEnd ?? s;
  input.value = input.value.slice(0, s) + text + input.value.slice(e);
  input.selectionStart = input.selectionEnd = s + text.length;
}
