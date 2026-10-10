// Typing on the phone (docs/mobile.md "Typing"): while a terminal has the
// keyboard, the project toolbar gives way to a strip docked on the keyboard's
// top edge — the compose line at a shell prompt, then the key row. The bytes
// and the Ctrl state are keyRow.js's, when the line shows is composeLine.js's;
// this module owns the DOM, the keyboard's height, and getting keys into the
// focused xterm.
//
// Keys go in through xterm's own `input()`, as if typed: the bytes take
// exactly the path a keystroke does (the tmux stream, broadcast, the paste
// gate), so nothing here has to know how a pane reaches its shell.
import { el, div, mkBtn } from "./dom.js";
import { KEYS, createKeyRow } from "./keyRow.js";
import { composeVisible, composeSubmit, createComposeHistory } from "./composeLine.js";
import { activeTerm, promptState, runCommandInShell, claimSize } from "./terminals.js";
import { ICONS } from "./mobileIcons.js";

const XTERM_INPUT = ".xterm-helper-textarea";

/// Build the strip into `host` and start following the keyboard. Returns
/// `{ refresh() }` — call it when the pane in front may have changed.
export function initTyping(host) {
  const root = document.documentElement;
  const row = createKeyRow();
  const history = createComposeHistory();

  // --- the compose line ---------------------------------------------------
  const compose = div("m-compose");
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
  const keys = div("m-keyrow");
  keys.setAttribute("role", "toolbar");
  keys.setAttribute("aria-label", "Terminal keys");
  const buttons = new Map();
  for (const k of KEYS) {
    const b = mkBtn(k.label, "m-key", () => press(k.id));
    b.dataset.key = k.id;
    if (k.aria) b.setAttribute("aria-label", k.aria);
    if (k.sticky) b.setAttribute("aria-pressed", "false");
    keepFocus(b);
    buttons.set(k.id, b);
    keys.appendChild(b);
  }
  const hide = mkBtn("", "m-key m-key-hide", () => document.activeElement?.blur?.());
  hide.innerHTML = ICONS.kbdDown;
  hide.setAttribute("aria-label", "Hide keyboard");
  keepFocus(hide);
  keys.appendChild(hide);

  function paintCtrl() {
    const b = buttons.get("ctrl");
    b.classList.toggle("on", row.ctrl !== "off");
    b.classList.toggle("lock", row.ctrl === "lock");
    b.setAttribute("aria-pressed", String(row.ctrl !== "off"));
  }

  function press(id) {
    // In the compose line, the arrows edit it rather than the shell.
    if (document.activeElement === field && (id === "up" || id === "down")) {
      field.value = id === "up" ? history.up(field.value) : history.down(field.value);
      return;
    }
    if (document.activeElement === field && (id === "pipe" || id === "tilde")) {
      insert(field, id === "pipe" ? "|" : "~");
      return;
    }
    const bytes = row.press(id, { appCursor: !!promptState()?.appCursor });
    paintCtrl();
    if (bytes) activeTerm()?.input(bytes, true);
  }

  // Ctrl armed + a key typed on the system keyboard: the chord instead of
  // the letter. Capture phase on the document, ahead of xterm's own
  // listeners on its textarea. iOS's soft keyboard often sends no usable
  // keydown, so its `beforeinput` is caught too.
  const chord = (e, text) => {
    if (!e.target?.matches?.(XTERM_INPUT) || row.ctrl === "off") return;
    const b = row.consume(text);
    if (b === null) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    paintCtrl();
    activeTerm()?.input(b, true);
  };
  document.addEventListener("keydown", (e) => {
    if (e.key?.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) chord(e, e.key);
  }, true);
  document.addEventListener("beforeinput", (e) => {
    if (e.inputType === "insertText" && e.data) chord(e, e.data);
  }, true);

  host.append(compose, keys);

  // --- who may raise the keyboard ---------------------------------------------
  // The desktop focuses the terminal whenever it switches a tab or a
  // workspace; on a phone that focus is the keyboard sliding up over what you
  // came to read. Here a terminal keeps the focus only when the user just
  // reached for it: a tap in the terminal, on the keyboard button, or on the
  // strip itself.
  let intent = 0;
  // Reaching for a terminal is also using it: its window takes this
  // screen's size (terminals.js claimSize).
  const wants = () => {
    intent = Date.now();
    claimSize();
  };
  document.addEventListener("pointerdown", (e) => {
    if (e.target?.closest?.("#terminal-stack, .m-ctx, .m-kacc, .find-bar")) wants();
  }, true);
  document.addEventListener("focusin", (e) => {
    if (e.target?.matches?.(XTERM_INPUT) && Date.now() - intent > 1500) e.target.blur();
  }, true);

  // --- when the strip shows --------------------------------------------------
  // Typing = the caret in a terminal (or in the compose line). The project
  // toolbar hides and the strip takes its place, on the keyboard.
  const typingNow = () => {
    const a = document.activeElement;
    return a === field || (!!a?.matches?.(XTERM_INPUT) && !!a.closest("#terminal-pane"));
  };
  let typing = false;
  const sync = () => {
    const now = typingNow();
    if (now !== typing) {
      typing = now;
      document.body.toggleAttribute("data-mtyping", typing);
      if (!typing) {
        row.reset();
        paintCtrl();
      }
      window.dispatchEvent(new Event("resize"));
    }
    const st = typing ? promptState() : null;
    const show = document.activeElement === field || composeVisible(st ?? {});
    if (compose.hidden === show) {
      compose.hidden = !show;
      window.dispatchEvent(new Event("resize"));
    }
    // The panes end where the strip starts.
    if (typing) root.style.setProperty("--m-kacc-h", `${host.offsetHeight}px`);
  };
  document.addEventListener("focusin", () => sync());
  document.addEventListener("focusout", () => setTimeout(sync, 0));
  // The prompt comes and goes as commands run: cheap to ask, so ask often
  // while typing, never otherwise.
  setInterval(() => typing && sync(), 400);

  // --- the keyboard's height --------------------------------------------------
  // WKWebView doesn't shrink the layout viewport for the keyboard; the visual
  // viewport does. The strip sits at --m-kb from the bottom, and the panes end
  // above it.
  const vv = window.visualViewport;
  let lastKb = 0;
  const onViewport = () => {
    const kb = vv ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
    root.style.setProperty("--m-kb", `${kb}px`);
    document.body.toggleAttribute("data-mkb", kb > 60);
    // iOS scrolls the page to bring the caret into view; the layout is fixed,
    // so put it back.
    if (window.scrollY) window.scrollTo(0, 0);
    // ...and does it ourselves instead: the screens and sheets now end on
    // the keyboard (mobile.css), so the field being typed in scrolls into
    // view inside its own list or form.
    if (kb > 60 && kb !== lastKb) requestAnimationFrame(revealField);
    lastKb = kb;
  };
  document.addEventListener("focusin", () => {
    if (document.body.hasAttribute("data-mkb")) requestAnimationFrame(revealField);
  });
  vv?.addEventListener("resize", onViewport);
  vv?.addEventListener("scroll", onViewport);
  onViewport();
  sync();

  return { refresh: sync, row, wants };
}

/// The focused form field, scrolled into view within whatever scrolls it.
/// Not the terminal's input or the compose line: those sit on the keyboard.
function revealField() {
  const a = document.activeElement;
  if (!a?.matches?.("input, textarea, select") || a.matches(`${XTERM_INPUT}, .m-compose-field`)) return;
  a.scrollIntoView({ block: "nearest" });
  if (window.scrollY) window.scrollTo(0, 0);
}

/// A button on the strip must not take focus from the xterm: that would drop
/// the keyboard. Its click still fires.
function keepFocus(b) {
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
