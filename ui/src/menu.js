// Shared right-click context menu (styled by .tree-menu in index.html).
// One menu at a time; any click, blur, or Escape dismisses it.

let openMenuEl = null;
// Called if the open menu goes away without a row being chosen. A caller that
// is *waiting* on the answer (anchors.js picks a device this way) would
// otherwise wait forever on a menu the user dismissed with Escape.
let onDismiss = null;

export function closeMenu() {
  openMenuEl?.remove();
  openMenuEl = null;
  const dismissed = onDismiss;
  onDismiss = null;
  dismissed?.();
}

export function showMenu(x, y, entries, dismissed = null) {
  closeMenu();
  onDismiss = dismissed;
  const menu = document.createElement("div");
  menu.className = "tree-menu";
  for (const entry of entries) {
    if (entry === "-") {
      menu.appendChild(document.createElement("hr"));
      continue;
    }
    const b = document.createElement("button");
    // A dimmed row keeps its place (and explains itself via `label`) rather
    // than vanishing — e.g. the split entries at the shell cap.
    if (entry.disabled) b.disabled = true;
    if (entry.danger) b.classList.add("danger");
    if (entry.selected) b.classList.add("selected");
    if (entry.check) {
      // Row with a right-side ✓ affordance: always shown when `check.on`,
      // revealed on hover otherwise. Clicking it runs check.run instead of
      // entry.run (a span, since buttons can't nest).
      b.classList.add("has-check");
      b.appendChild(document.createTextNode(entry.label));
      const chk = document.createElement("span");
      chk.className = "menu-check" + (entry.check.on ? " on" : "");
      chk.textContent = "✓";
      if (entry.check.title) chk.title = entry.check.title;
      chk.addEventListener("click", (ev) => {
        ev.stopPropagation();
        onDismiss = null;
        closeMenu();
        entry.check.run();
      });
      b.appendChild(chk);
    } else {
      b.textContent = entry.label;
    }
    b.addEventListener("click", (ev) => {
      // A row that acts in place (a project chip's Move up / Move down) keeps
      // its click from reaching the window, whose listeners would close the
      // titlebar dropdown the menu was opened from.
      if (entry.keepsDropdown) ev.stopPropagation();
      // Chosen, not dismissed: drop the cancel callback before closeMenu runs
      // it, or picking a row would answer the caller twice.
      onDismiss = null;
      closeMenu();
      entry.run();
    });
    menu.appendChild(b);
  }
  menu.style.visibility = "hidden";
  document.body.appendChild(menu);
  // Keep the menu on screen when opened near the bottom/right edge.
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - r.width - 6)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - r.height - 6)}px`;
  menu.style.visibility = "";
  openMenuEl = menu;
}

/// Open a menu just under a trigger button, from that button's click event.
/// Stops the event so the window click listener doesn't immediately close it.
export function showMenuBelow(ev, btn, entries) {
  ev.stopPropagation();
  const r = btn.getBoundingClientRect();
  showMenu(r.left, r.bottom + 4, entries);
}

window.addEventListener("click", closeMenu);
window.addEventListener("blur", closeMenu);
window.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeMenu(); });

/// Suppress the webview's own context menu everywhere it has nothing to offer.
///
/// WKWebView's default menu on a plain surface is essentially one item —
/// Reload — and reloading is the most destructive thing this app can be asked
/// to do: it kills every workspace's shells to fix, usually, one of them. It
/// sat one right-click away from every square inch of chrome. ⌘R / ⌘⇧R do the
/// scoped version of what people were reaching for it to do (see reset.js).
///
/// Where the native menu is genuinely useful it is left alone: an editable
/// field (Cut/Copy/Paste/spelling) and any right-click over a selection
/// (Copy, Look Up). That covers copying out of the terminal and
/// the editor — the reasons to want it — without keeping the footgun. The
/// app's own menus (tree rows, tabs) preventDefault before this runs.
function nativeMenuIsUseful(target) {
  if (target.closest("input, textarea, [contenteditable=''], [contenteditable=true]")) return true;
  const sel = window.getSelection();
  return !!sel && !sel.isCollapsed && target.contains(sel.anchorNode);
}

export function initNativeMenuGuard() {
  window.addEventListener("contextmenu", (ev) => {
    if (ev.defaultPrevented) return; // a module below us is showing its own
    if (nativeMenuIsUseful(ev.target)) return;
    ev.preventDefault();
  });
}
