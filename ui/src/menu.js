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
    b.textContent = entry.label;
    if (entry.danger) b.className = "danger";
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

window.addEventListener("click", closeMenu);
window.addEventListener("blur", closeMenu);
window.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeMenu(); });
