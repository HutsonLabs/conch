// Shared right-click context menu (styled by .tree-menu in index.html).
// One menu at a time; any click, blur, or Escape dismisses it.

let openMenuEl = null;

export function closeMenu() {
  openMenuEl?.remove();
  openMenuEl = null;
}

export function showMenu(x, y, entries) {
  closeMenu();
  const menu = document.createElement("div");
  menu.className = "tree-menu";
  for (const entry of entries) {
    if (entry === "-") {
      menu.appendChild(document.createElement("hr"));
      continue;
    }
    const b = document.createElement("button");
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
        closeMenu();
        entry.check.run();
      });
      b.appendChild(chk);
    } else {
      b.textContent = entry.label;
    }
    b.addEventListener("click", () => { closeMenu(); entry.run(); });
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
