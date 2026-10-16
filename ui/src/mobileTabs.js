// The phone's one panel and its mixed tab strip (docs/mockups/ios 04/05):
// terminals, Claude sessions and files are all tabs of one panel, in one thin
// glass strip at the bottom. The terminal and the editor still own their tabs
// (terminals.js, editor.js) and render them to their TabStrips; the phone
// hears those renders (tabstrip.js watchStrips) and merges the two lists here.
//
// Pure, so ui/test/mobileTabs.test.js can pin it: the order (the user's own,
// by long-press reorder, new tabs at the end), a tab's look (panels.js's
// tabLook, injected — a shell, an agent and a file look as they do on the
// desktop), the user's renames, and the state dot after the title.
import { hasFrame } from "./termTitle.js";

/// A ref names one tab across both owners: "term:<id>" / "editor:<id>".
export const refOf = (owner, id) => `${owner}:${id}`;
export const ownerOf = (ref) => ref.slice(0, ref.indexOf(":"));
export const idOf = (ref) => ref.slice(ref.indexOf(":") + 1);

/// Merge the owners' lists into the strip. `term` / `editor`: `{ list }`
/// as each owner rendered it; `order`: the strip's order so far (refs);
/// `names`: the user's renames (a tab's stable key → name); `look(owner, item)`
/// → { title, icon, iconColor, agent }. Returns `{ order, tabs }`: the order
/// with gone tabs dropped and new ones appended, and one entry per tab.
export function mergeTabs({ term = { list: [] }, editor = { list: [] }, order = [], names = {}, look = null }) {
  const items = new Map();
  for (const [owner, src] of [["term", term], ["editor", editor]]) {
    for (const it of src?.list ?? []) items.set(refOf(owner, it.id), { owner, it });
  }
  const next = order.filter((r) => items.has(r));
  for (const r of items.keys()) if (!next.includes(r)) next.push(r);
  const tabs = next.map((ref) => {
    const { owner, it } = items.get(ref);
    const l = look ? look(owner, it) : { title: it.title };
    const key = keyOf(owner, it);
    const named = key && names[key];
    return {
      ref, owner, id: it.id, key,
      title: named || l.title || it.title || "",
      renamed: !!named,
      icon: l.icon ?? "",
      iconColor: l.iconColor ?? "",
      agent: l.agent ?? null,
      dirty: !!it.dirty || !!it.conflict,
      path: it.path ?? null,
    };
  });
  return { order: next, tabs };
}

/// The key a rename is kept under: the owner's stable key (a shell's pane
/// key, a file's path), else the ref.
export function keyOf(owner, it) {
  return it.key != null ? `${owner}:${it.key}` : refOf(owner, it.id);
}

/// Which tab is in front: the shown owner's active tab, or — when that
/// owner has none — the other's.
export function frontRef(shown, active) {
  const pick = (o) => (active[o] != null ? refOf(o, active[o]) : null);
  return shown === "editor" ? pick("editor") ?? pick("term") : pick("term") ?? pick("editor");
}

/// The dot after a tab's title: "wait" (an agent waiting on you, yellow),
/// "run" (an agent working, or a shell running a command; green), "dirty"
/// (a file with unsaved edits; grey), or "".
/// `state`, for a terminal: terminals.js tabStates()'s { title, running }.
export function tabDot(tab, state = null) {
  if (tab.owner === "editor") return tab.dirty ? "dirty" : "";
  const title = String(state?.title ?? "").trim();
  if (hasFrame(title)) return /^[✳✲]/.test(title) ? "wait" : "run";
  return state?.running ? "run" : "";
}

/// The order with `ref` moved one place left (-1) or right (+1).
export function moveRef(order, ref, dir) {
  const i = order.indexOf(ref);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= order.length) return [...order];
  const out = [...order];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

/// Where the strip should scroll to bring tab `i` into view: `lefts` and
/// `widths` of the tabs, `scroll` the strip's scrollLeft, `view` its width.
/// Returns the new scrollLeft (unchanged when the tab is already in view).
export function scrollToShow({ left, width, scroll, view, pad = 12 }) {
  if (left - pad < scroll) return Math.max(0, left - pad);
  if (left + width + pad > scroll + view) return left + width + pad - view;
  return scroll;
}
