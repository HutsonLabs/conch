// "Select text" on a touch screen (the terminal's long-press menu).
//
// xterm draws its selection itself, from mouse drags; on a phone a drag is
// the terminal's scroll (termScroll.js) and a long press is its menu, so
// nothing could make a selection and the menu's Copy never showed. Instead
// the menu offers this: the screen and recent scrollback as plain text in a
// sheet over the terminal, where iOS's own selection works — long-press a
// word, drag the handles, the system's Copy (and Select All) — and Done
// puts the terminal back. Scrolling the terminal is untouched.
//
// `screenText` is pure (ui/test pins it); `openSelectText` is the DOM.
import { el, div, mkBtn } from "./dom.js";

/// Rows of scrollback above the screen that come along.
export const SCROLLBACK = 1000;

/// The text of `buffer` (an xterm buffer: `length`, `getLine(i)` with
/// `isWrapped` and `translateToString(trimRight)`): its last `rows` +
/// `scrollback` rows, a wrapped row joined to the line it continues (so a
/// long command copies as one line), trailing blank rows dropped.
export function screenText(buffer, { rows = 0, scrollback = SCROLLBACK } = {}) {
  const end = buffer.length;
  let start = Math.max(0, end - rows - scrollback);
  // Don't start halfway through a wrapped line.
  while (start > 0 && buffer.getLine(start)?.isWrapped) start--;
  const lines = [];
  for (let i = start; i < end; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join("\n");
}

let open = null;

/// Show `term`'s text in a selectable sheet. Returns its `close()`.
export function openSelectText(term) {
  open?.close();
  // The keyboard would cover half the sheet: it goes down while selecting.
  document.activeElement?.blur?.();
  const sheet = div("m-select");
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-label", "Select text");
  const head = div("m-select-head");
  const title = el("span", "m-select-title", "Select text");
  const done = mkBtn("Done", "m-select-done", () => close());
  head.append(title, done);
  const body = el("pre", "m-select-text", screenText(term.buffer.active, { rows: term.rows }));
  body.style.fontFamily = term.options?.fontFamily ?? "";
  if (term.options?.fontSize) body.style.fontSize = `${term.options.fontSize}px`;
  sheet.append(head, body);
  const onKey = (e) => {
    if (e.key === "Escape") close();
  };
  function close() {
    if (open?.sheet !== sheet) return;
    open = null;
    document.removeEventListener("keydown", onKey, true);
    window.getSelection?.()?.removeAllRanges?.();
    sheet.remove();
  }
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(sheet);
  // Open on the screen as it was: the bottom, with the scrollback above.
  body.scrollTop = body.scrollHeight;
  open = { sheet, close };
  return close;
}
