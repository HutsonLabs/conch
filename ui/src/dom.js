// Tiny shared DOM helpers. All text lands via textContent, never innerHTML.
import { joinComposer } from "./handoff.js";

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

export function div(cls, text) {
  return el("div", cls, text);
}

export function mkBtn(label, cls, onClick) {
  const b = el("button", cls, label);
  b.addEventListener("click", onClick);
  return b;
}

/// A drawer section header: the label, plus right-aligned bulk actions.
/// Actions are `{ label, title, danger, onClick }`; the irreversible ones put a
/// confirmDialog in front of themselves in their own handler.
export function sectionHeader(label, actions = []) {
  const row = div("drawer-section drawer-head");
  row.appendChild(el("span", "dhead-label", label));
  if (!actions.length) return row;
  const acts = div("dhead-acts");
  for (const a of actions) {
    const b = mkBtn(a.label, "bulk-act" + (a.danger ? " danger" : ""), (e) => {
      e.stopPropagation();
      a.onClick?.();
    });
    if (a.title) b.title = a.title;
    acts.appendChild(b);
  }
  row.appendChild(acts);
  return row;
}

// Inline checkmark icon (safe static markup, set via innerHTML).
export const CHECK_SVG =
  '<svg width="12" height="12" viewBox="0 0 12 12" fill="none">' +
  '<path d="M2 6L5 9L10 3" stroke="currentColor" stroke-width="2" ' +
  'stroke-linecap="round" stroke-linejoin="round"/></svg>';

/// Shorten a home-rooted path for display ("/Users/x/repos/y" → "~/repos/y").
export function tildify(p) {
  return p ? p.replace(/^\/Users\/[^/]+/, "~") : "";
}

/// The composer, plus the notification every insertion owes it: claude.js's
/// "input" listener is what resizes the box, mirrors the text into the
/// conversation's draft and re-evaluates the @/ typeahead. Setting `.value`
/// from script fires nothing, so a programmatic insert that skipped this left
/// a one-line composer holding text the draft store had never seen.
function composerInsert(text) {
  const input = document.getElementById("chat-input");
  if (!input || !text) return;
  input.value = text;
  input.setSelectionRange(input.value.length, input.value.length);
  input.focus();
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/// Append an @-mention to the chat composer and focus it (used by the file
/// tree's dblclick and the editor's "mention" button). `rel` may carry a line
/// range (`path#L12-40`) — handoff.js builds those.
export function mentionInComposer(rel) {
  const input = document.getElementById("chat-input");
  composerInsert((input.value ? input.value + " " : "") + "@" + rel + " ");
}

/// Append a multi-line block (a quoted terminal selection, a failed command)
/// to the composer. Separated from the draft by a blank line and followed by
/// one, so the caret lands under it ready to type — see joinComposer.
export function blockInComposer(text) {
  const input = document.getElementById("chat-input");
  if (!input) return;
  composerInsert(joinComposer(input.value, text));
}

/// Coarse relative-time label ("now", "5m ago", "2h ago", "3d ago") from an
/// age in seconds.
export function timeAgo(seconds) {
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}
