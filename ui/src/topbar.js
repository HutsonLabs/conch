// The top bar's pin and reveal (Settings ▸ Appearance ▸ Layout).
//
// Pinned, the bar holds its row above the panels as it always has. Unpinned
// (a new install's default) the panels take the window's top and the bar
// waits off screen: the pointer in the window's top EDGE px drops it in over
// the content — crumbs, bell, settings, and the window's controls
// (the macOS traffic lights through `window_buttons`, our own buttons off
// macOS in CSS) — and it leaves again a moment after the pointer moves off
// it. An open titlebar menu or keyboard focus inside the bar holds it out.
// A double-click on the revealed bar's empty area pins it (keys.js
// pinTopbar, ⌥⌘B's path); pinned, a double-click there is the window's again
// — zoom on macOS, maximize elsewhere.
//
// The bar's contents (crumbs, bell, tools, the language server's status) and the single-tab row are plain
// body attributes index.html keys off; this paints them from the settings.
import { getSetting, onSettingsChange } from "./settings.js";
import { invoke } from "./tauri.js";

/// The reveal zone: the window's top this many px.
export const EDGE = 10;
/// How long the bar stays after the pointer leaves it, ms.
const LINGER = 450;

const KEEP = "#titlebar, #sb-lead, #win-controls-left, .title-menu, #toasts";

/// Whether a pointer at `y` (with `target` under it) should bring the bar in
/// (`"show"`), keep it as it is (`"keep"`) or let it go (`"hide"`), given
/// whether it's showing and how tall the bar is. Pure, for tests.
export function revealAction({ y, overKeep, shown, barBottom }) {
  if (y <= EDGE) return "show";
  if (!shown) return "keep";
  if (overKeep || y <= barBottom) return "keep";
  return "hide";
}

/// Whether a mousedown should pin the bar: the left button's second click,
/// on the bar's own drag region (`onDrag`: not a crumb, button or menu),
/// while it's unpinned and revealed. Pure, for tests.
export function dblclickPins({ pinned, shown, button, detail, onDrag }) {
  return button === 0 && detail === 2 && !pinned && shown && onDrag;
}

/// The bar's empty area: an element of it carrying the drag-region attribute
/// itself — #titlebar, its spacer, the crumbs' capsule — the same rule as
/// Tauri's drag script and desktopChrome.js.
const onBarDrag = (t) =>
  t instanceof Element && t.hasAttribute("data-tauri-drag-region") && !!t.closest("#titlebar");

/// The body attributes that paint the layout settings. Pure, for tests.
export function layoutAttrs(s) {
  return {
    topbar: s.topbarPinned ? "pinned" : "auto",
    tbCrumbs: s.topbarCrumbs === false ? "off" : "on",
    tbBell: s.topbarBell === false ? "off" : "on",
    tbTools: s.topbarTools === false ? "off" : "on",
    tbLsp: s.topbarLsp === true ? "on" : "off",
    tabsSingle: s.tabsHideSingle ? "hide" : "show",
    sbPeek: s.sidebarPeek === false ? "off" : "on",
  };
}

const KEYS = ["topbarPinned", "topbarCrumbs", "topbarBell", "topbarTools", "topbarLsp", "tabsHideSingle", "sidebarPeek"];

export function initTopbar() {
  const root = document.documentElement;
  const body = document.body;
  if (root.classList.contains("mobile")) return;
  const bar = document.getElementById("titlebar");
  const mac = root.classList.contains("mac") && !!window.__TAURI__;

  const auto = () => body.dataset.topbar === "auto";
  const shown = () => body.hasAttribute("data-tb-show");
  const sidebarShown = () => body.dataset.files === "on" || body.dataset.peek !== undefined;

  // The traffic lights: out with the bar, except over an open (or peeking)
  // sidebar, whose top row is theirs. Asked only on a change.
  let lights = null;
  const syncLights = () => {
    if (!mac) return;
    const want = !auto() || shown() || sidebarShown();
    if (want === lights) return;
    lights = want;
    invoke("window_buttons", { visible: want }).catch(() => {});
  };

  let timer = null;
  const reveal = (on) => {
    clearTimeout(timer);
    timer = null;
    if (on === shown()) return;
    body.toggleAttribute("data-tb-show", on);
    syncLights();
  };
  // Something that holds the bar out: a titlebar menu open, or the keyboard
  // inside the bar.
  const held = () =>
    !!document.querySelector(".title-menu.open") || !!document.activeElement?.closest?.("#titlebar, #sb-lead");
  // Where the pointer was last seen: a hold ending under a pointer that
  // rests on the bar must not take the bar from under it. null once it has
  // left the window.
  let last = null;
  const actionAt = (p) =>
    p
      ? revealAction({ ...p, shown: shown(), barBottom: (bar?.getBoundingClientRect().bottom ?? 0) + 4 })
      : "hide";
  const hideSoon = () => {
    if (timer || !shown()) return;
    timer = setTimeout(() => {
      timer = null;
      if (auto() && !held() && actionAt(last) === "hide") reveal(false);
    }, LINGER);
  };

  const apply = () => {
    const a = layoutAttrs({
      topbarPinned: getSetting("topbarPinned"),
      topbarCrumbs: getSetting("topbarCrumbs"),
      topbarBell: getSetting("topbarBell"),
      topbarTools: getSetting("topbarTools"),
      topbarLsp: getSetting("topbarLsp"),
      tabsHideSingle: getSetting("tabsHideSingle"),
      sidebarPeek: getSetting("sidebarPeek"),
    });
    body.dataset.topbar = a.topbar;
    body.dataset.tbCrumbs = a.tbCrumbs;
    body.dataset.tbBell = a.tbBell;
    body.dataset.tbTools = a.tbTools;
    body.dataset.tbLsp = a.tbLsp;
    body.dataset.tabsSingle = a.tabsSingle;
    body.dataset.sbPeek = a.sbPeek;
    if (!auto()) reveal(false);
    syncLights();
    // The panels gained or gave up the bar's row.
    window.dispatchEvent(new Event("resize"));
  };
  apply();
  onSettingsChange((changed) => {
    if (KEYS.some((k) => k in changed)) apply();
  });

  window.addEventListener(
    "pointermove",
    (e) => {
      last = { y: e.clientY, overKeep: !!e.target?.closest?.(KEEP) };
      if (!auto()) return;
      const act = actionAt(last);
      if (act === "show") reveal(true);
      else if (act === "keep") {
        if (shown()) {
          clearTimeout(timer);
          timer = null;
        }
      } else hideSoon();
    },
    { capture: true, passive: true },
  );
  // Out of the window: let it go (a menu or focus in the bar still holds it).
  document.documentElement.addEventListener("mouseleave", () => {
    last = null;
    if (auto()) hideSoon();
  });
  // A menu closing, or focus leaving the bar, ends a hold.
  document.addEventListener("focusout", () => auto() && shown() && hideSoon());
  document.addEventListener("click", () => auto() && shown() && setTimeout(() => !held() && hideSoon(), 0));
  // A double-click on the revealed bar's empty area pins it. Taken in the
  // capture phase on window, ahead of Tauri's drag script (a document
  // listener) and desktopChrome.js, and stopped there, so this double-click
  // doesn't also zoom or maximize the window: Windows and Linux act on the
  // second mousedown, macOS on the mouseup after it, which is swallowed too.
  // A single click still drags the window from the revealed bar.
  let swallowUp = false;
  window.addEventListener(
    "mousedown",
    (e) => {
      const pin = dblclickPins({
        pinned: !auto(), shown: shown(), button: e.button, detail: e.detail, onDrag: onBarDrag(e.target),
      });
      if (!pin) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      swallowUp = true;
      import("./keys.js").then((m) => m.pinTopbar());
    },
    true,
  );
  window.addEventListener(
    "mouseup",
    (e) => {
      if (!swallowUp || e.button !== 0) return;
      swallowUp = false;
      e.stopImmediatePropagation();
    },
    true,
  );

  // ⇥ into the bar's buttons brings it in, as the pointer would.
  document.addEventListener("focusin", (e) => {
    if (auto() && e.target?.closest?.("#titlebar")) reveal(true);
  });

  // A titlebar menu opened from the keyboard (⌘⇧B, the palette) brings the
  // bar in under it; the last one closing lets it go.
  const menus = new MutationObserver(() => {
    if (!auto()) return;
    if (document.querySelector(".title-menu.open")) reveal(true);
    else hideSoon();
  });
  for (const m of document.querySelectorAll(".title-menu")) menus.observe(m, { attributes: true, attributeFilter: ["class"] });

  // The sidebar opening, closing or peeking moves the lights' home.
  new MutationObserver(syncLights).observe(body, { attributes: true, attributeFilter: ["data-files", "data-peek"] });
  // Fullscreen and back can bring AppKit's buttons back on their own.
  window.addEventListener("resize", () => {
    if (!mac || lights !== false) return;
    lights = null;
    syncLights();
  });
}
