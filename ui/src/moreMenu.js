// The titlebar's More… menu (#more-btn): the two panels and the app actions,
// per shell.html — a panels section (Terminal ⌘1 / Editor ⌘2) and an app
// section (Settings… ⌘, / About term.hut). It is how the panels and Settings
// are reached by pointer.
//
// main.js owns panel visibility and paints it onto <body> as data-terminal /
// data-editor; this module only reads those flags when the menu opens, and
// asks main.js to change them through the `toggle-panel` event. The model is
// pure, so a caller (or a test) can hand it any state; the popover renderer
// and the titlebar wiring sit on top of it. Styles are in index.html
// (#more-btn, .more-menu).
import { div, el } from "./dom.js";
import { toast } from "./toast.js";

/// Which panels are on screen right now, straight from the body flags main.js
/// paints.
export function panelStates() {
  const ds = document.body?.dataset ?? {};
  return { terminal: ds.terminal === "on", editor: ds.editor === "on" };
}

/// The menu as data: sections of { label, kbd?, action, checked? }. Built from
/// the two panels by name, so a stray key in `state` adds no row.
export function moreMenuModel(state = panelStates()) {
  return [
    {
      title: "panels",
      items: [
        { label: "Terminal", kbd: "⌘1", action: "panel:terminal", checked: !!state.terminal },
        { label: "Editor", kbd: "⌘2", action: "panel:editor", checked: !!state.editor },
      ],
    },
    {
      title: "app",
      items: [
        { label: "Settings…", kbd: "⌘,", action: "settings" },
        { label: "About term.hut", action: "about" },
      ],
    },
  ];
}

/// Run one menu action. A panel row is a toggle, because it is drawn as one:
/// the model puts a ✓ on every panel that's open, and a checked row that only
/// ever opens is a control that lies about itself. So it rides "toggle-panel"
/// (main.js listens) rather than the tree's open-only "show-panel". Settings
/// rides the titlebar gear so the modal keeps its one entry point.
export function runMenuAction(action) {
  if (action.startsWith("panel:")) {
    window.dispatchEvent(new CustomEvent("toggle-panel", { detail: action.slice(6) }));
    return;
  }
  if (action === "settings") {
    const btn = document.getElementById("settings-btn");
    if (btn) btn.click();
    else toast("settings are unavailable here", "info");
    return;
  }
  if (action === "about") {
    const v = window.__TAURI__?.app?.getVersion?.();
    Promise.resolve(v)
      .then((ver) => toast(ver ? `term.hut ${ver}` : "term.hut", "info"))
      .catch(() => toast("term.hut", "info"));
  }
}

let menuEl = null; // non-null exactly while the menu is open
let dismiss = null; // its outside-click listener, removed with it

export function closeMoreMenu() {
  menuEl?.remove();
  menuEl = null;
  if (dismiss) window.removeEventListener("mousedown", dismiss, true);
  dismiss = null;
}

/// Build the popover from the model. Pure DOM — positioning and dismissal
/// belong to toggleMoreMenu.
export function renderMoreMenu(model = moreMenuModel(), onAction = runMenuAction) {
  const pop = div("pop more-menu");
  for (const sect of model) {
    pop.appendChild(div("pop-sect", sect.title));
    for (const it of sect.items) {
      const row = div("pop-row");
      row.appendChild(el("span", "lbl", it.label));
      if (it.checked) row.appendChild(el("span", "ck", "✓"));
      if (it.kbd) row.appendChild(el("kbd", null, it.kbd));
      row.addEventListener("click", () => {
        closeMoreMenu();
        onAction(it.action);
      });
      pop.appendChild(row);
    }
  }
  return pop;
}

/// Toggle the menu under its titlebar button, right-aligned to it. A press
/// anywhere else closes it; a press on the button itself is left to the
/// button's own click, which is the toggle.
function toggleMoreMenu(anchorBtn) {
  if (menuEl) {
    closeMoreMenu();
    return;
  }
  menuEl = renderMoreMenu();
  document.body.appendChild(menuEl);
  const r = anchorBtn.getBoundingClientRect();
  const mw = menuEl.getBoundingClientRect?.()?.width || 220;
  menuEl.style.left = Math.max(6, Math.min(r.right - mw, window.innerWidth - mw - 6)) + "px";
  menuEl.style.top = r.bottom + 6 + "px";
  dismiss = (e) => {
    if (e.target === anchorBtn || anchorBtn.contains?.(e.target)) return;
    if (!menuEl?.contains?.(e.target)) closeMoreMenu();
  };
  window.addEventListener("mousedown", dismiss, true);
}

/// main.js bootstrap: wire the titlebar button.
export function initMoreMenu() {
  const btn = document.getElementById("more-btn");
  btn?.addEventListener("click", (e) => {
    e.stopPropagation?.();
    toggleMoreMenu(btn);
  });
}
