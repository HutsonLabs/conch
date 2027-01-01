// The sidebar's empty space drags the window, as the top bar's does: below the
// last row, between the buttons, around the filter. The elements carry the
// same mark as the top bar (data-tauri-drag-region), which Tauri's drag
// script reads on the desktop and ipadShell.js on a Mac's iPad app; only the
// element itself drags, never a row or a button in it.
//
// Two differences from the top bar, kept by moving the mark as the pointer
// arrives and presses:
// - A list long enough to scroll doesn't drag: a press on its scrollbar is a
//   press on the list itself.
// - A double-click doesn't zoom the window. That is the title bar's.
export const DRAG_REGION = "data-tauri-drag-region";

const AREAS = ["sidebar", "tree-toolbar", "sb-foot", "tree-root", "git-root"];

/// Whether `el`'s empty space drags for a press with `button`, the `detail`th
/// in a row. Pure, for tests.
export function dragsWindow(el, { button = 0, detail = 1 } = {}) {
  return button === 0 && detail < 2 && el.scrollHeight <= el.clientHeight + 1;
}

/// Wire it. Called as tree.js loads, so its press listener runs ahead of the
/// ones that read the mark.
export function initSidebarDrag() {
  const areas = new Set(AREAS.map((id) => document.getElementById(id)).filter(Boolean));
  const mark = (e) => {
    if (areas.has(e.target)) e.target.toggleAttribute(DRAG_REGION, dragsWindow(e.target, e.type === "mousedown" ? e : {}));
  };
  window.addEventListener("pointerover", mark, { capture: true, passive: true });
  window.addEventListener("mousedown", mark, { capture: true, passive: true });
}
