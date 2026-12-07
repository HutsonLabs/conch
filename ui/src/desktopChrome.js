// The Linux titlebar, behaving like the desktop's (src-tauri/src/desktop_chrome.rs).
//
// GTK mirrors the settings a titlebar needs from GNOME — Tweaks' button
// placement and which buttons show (`gtk-decoration-layout`), and what a
// double, middle or right click on the bar does — and the backend hands them
// over (`desktop_chrome`) and pushes every change (`desktop://chrome`). This
// lays our window controls out by them and runs the click actions. It also
// keeps html.square in step with the window being maximized, tiled or
// fullscreen (`desktop://window-state`), which squares the corners html.round
// otherwise rounds.
//
// No imports: the transport comes in as initDesktopChrome's arguments, so the
// layout rules load (and test) without a window.

const BUTTONS = { minimize: "win-min", maximize: "win-max", close: "win-close" };

/// GTK's decoration layout ("appmenu:minimize,maximize,close") as the window
/// buttons on each side, in order. Only the three we draw are kept — appmenu,
/// menu, icon and spacer have nothing to stand for here. A layout with no
/// colon is all left side, as GTK reads it; a button named twice keeps its
/// first place.
export function parseButtonLayout(layout) {
  const [left = "", right = ""] = String(layout ?? "").split(":");
  const seen = new Set();
  const side = (s) =>
    s
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t in BUTTONS && !seen.has(t) && seen.add(t));
  return { left: side(left), right: side(right) };
}

/// What a titlebar click does under this desktop's settings: "maximize",
/// "minimize", "none", or null for "leave it be" — the drag region's own
/// double-click maximize, or an action (lower, the window menu) a page can't
/// perform. `button` and `detail` are the mousedown's.
export function titlebarAction(chrome, button, detail) {
  const raw =
    button === 0 && detail === 2
      ? chrome?.doubleClick
      : button === 1
        ? chrome?.middleClick
        : null;
  if (raw == null) return null;
  if (raw === "none") return "none";
  if (raw === "minimize") return "minimize";
  if (String(raw).startsWith("toggle-maximize")) return "maximize";
  return null;
}

/// Put #win-min / #win-max / #win-close where the layout says. A button the
/// layout leaves out is hidden, not removed, so a later layout can bring it
/// back.
export function applyButtonLayout(layout, doc = document) {
  const { left, right } = parseButtonLayout(layout);
  const leftBox = doc.getElementById("win-controls-left");
  const rightBox = doc.getElementById("win-controls");
  if (!leftBox || !rightBox) return;
  const shown = new Set([...left, ...right]);
  for (const [name, id] of Object.entries(BUTTONS)) {
    const b = doc.getElementById(id);
    if (!b) continue;
    b.hidden = !shown.has(name);
    if (!shown.has(name)) rightBox.append(b);
  }
  for (const name of left) leftBox.append(doc.getElementById(BUTTONS[name]));
  for (const name of right) rightBox.append(doc.getElementById(BUTTONS[name]));
}

/// Is this mousedown on the titlebar's drag region itself (not a control in
/// it)? Same rule as Tauri's drag script: the element carrying the attribute
/// must be the target.
const onDragRegion = (e) => e.target instanceof Element && e.target.hasAttribute("data-tauri-drag-region");

/// A double-click on the top bar while it's unpinned and revealed pins it
/// (topbar.js) instead of running the desktop's action. topbar.js stops the
/// event first when it's listening first; this covers the other order.
export function pinningTopbar(e, body = document.body) {
  return (
    e.button === 0 && e.detail === 2 &&
    body?.dataset.topbar === "auto" && body.hasAttribute("data-tb-show") &&
    !!e.target?.closest?.("#titlebar")
  );
}

/// Wire it all for the window `win` (Tauri's current window), over tauri.js's
/// `invoke` and `listen`. Linux only —
/// the backend has no `desktop_chrome` elsewhere, and the invoke's failure
/// leaves the default layout (minimize, maximize, close on the right).
export function initDesktopChrome(win, { invoke, listen }) {
  let chrome = null;
  const square = (on) => document.documentElement.classList.toggle("square", !!on);
  const apply = (c) => {
    if (!c) return;
    chrome = c;
    // A tiling compositor (Hyprland under Omarchy) owns the frame: no
    // buttons (the layout comes empty) and square corners, always.
    document.documentElement.classList.toggle("tiling", !!c.tiling);
    applyButtonLayout(c.layout);
    // Only the first answer carries it; the pushes are desktop-wide.
    if ("square" in c) square(c.square);
  };
  invoke("desktop_chrome").then(apply, () => {});
  listen("desktop://chrome", (e) => apply(e.payload));
  listen("desktop://window-state", (e) => square(e.payload?.square));
  // Capture on window, ahead of the drag script's document listener, so a
  // double-click set to anything but maximize never reaches it.
  window.addEventListener(
    "mousedown",
    (e) => {
      if (!chrome || !onDragRegion(e) || pinningTopbar(e)) return;
      const action = titlebarAction(chrome, e.button, e.detail);
      if (!action) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (action === "maximize") win.toggleMaximize?.().catch?.(() => {});
      else if (action === "minimize") win.minimize?.().catch?.(() => {});
    },
    true,
  );
}
