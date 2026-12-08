// The top bar's pin and reveal (Settings ▸ Appearance ▸ Layout).
//
// Pinned, the bar holds its row above the panels as it always has. Unpinned
// (a new install's default) the panels take the window's top and the bar
// waits off screen: the pointer in the window's top EDGE px drops it in over
// the content — crumbs, bell, settings, and the window's controls
// (the macOS traffic lights through `window_buttons`, our own buttons off
// macOS in CSS) — and it leaves again a moment after the pointer moves off
// it. An open titlebar menu or keyboard focus inside the bar holds it out.
// Unpinning (the chevron, ⌥⌘B) takes the bar away at once, even from under
// the pointer, and the top edge can't bring it back until the pointer has
// left the bar's zone.
// A chevron at the bar's right pins it (down) or unpins it (up), by ⌥⌘B's
// path; a double-click on the bar is the window's — zoom, maximize — in
// every state.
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
/// whether it's showing and how tall the bar is. `suppressed`: just unpinned
/// under the pointer, so the top edge doesn't bring it in. Pure, for tests.
export function revealAction({ y, overKeep, shown, barBottom, suppressed = false }) {
  if (y <= EDGE && !suppressed) return "show";
  if (!shown) return "keep";
  if (overKeep || y <= barBottom) return "keep";
  return "hide";
}

/// Whether an unpin's hold on the reveal still stands: the pointer (`p`,
/// null once out of the window) still in the zone the bar held, down to
/// `zoneBottom`. Pure, for tests.
export function unpinHolds(p, zoneBottom) {
  return !!p && p.y <= zoneBottom;
}

/// The pin button's face for the bar pinned or not, with the chord that does
/// the same (`keys`, "" unbound): pinned, an up chevron that unpins it;
/// unpinned, a down chevron that pins it. Pure, for tests.
export function pinButton(pinned, keys = "") {
  const label = `${pinned ? "Unpin" : "Pin"} the top bar${keys ? ` (${keys})` : ""}`;
  return { dir: pinned ? "up" : "down", label };
}

/// The traffic lights' row centre at 100% (lib.rs; index.html's --sb-row,
/// 1.625rem), CSS px — the same as AppKit's points, the page being unzoomed.
export const LIGHTS_ROW = 26;

/// The macOS traffic lights for the chrome showing at the window's top-left:
/// on the top bar's row while it shows (pinned, or brought in), on the
/// sidebar's header row (the same row) with the bar away and the sidebar
/// open or peeking, and gone with nothing there. `yCenter` is the row's
/// centre, which grows with the UI scale (percent) as --sb-row does. Pure,
/// for tests.
export function lightsFor({ scale = 100, barShown, sidebarOpen }) {
  return { visible: !!(barShown || sidebarOpen), yCenter: (LIGHTS_ROW * scale) / 100 };
}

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
  // The macOS chrome: the real app asks AppKit; the design site's stand-in
  // lights (design/routes.ts) read body[data-lights], as the real ones would.
  const mac = root.classList.contains("mac");
  const native = mac && !!window.__TAURI__;

  const auto = () => body.dataset.topbar === "auto";
  const shown = () => body.hasAttribute("data-tb-show");
  const sidebarShown = () => body.dataset.files === "on" || body.dataset.peek !== undefined;

  // The traffic lights: out with the bar, except over an open (or peeking)
  // sidebar, whose top row is theirs; centred on the row at the UI scale.
  // Asked only on a change (`force`: again anyway — AppKit can put them back
  // on its own).
  let lights = "";
  const syncLights = (force) => {
    if (!mac) return;
    const want = lightsFor({ scale: getSetting("uiScale") ?? 100, barShown: !auto() || shown(), sidebarOpen: sidebarShown() });
    const key = `${want.visible} ${want.yCenter}`;
    if (key === lights && force !== true) return;
    lights = key;
    body.dataset.lights = want.visible ? "on" : "off";
    if (native) invoke("window_buttons", { visible: want.visible, center: want.yCenter }).catch(() => {});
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
  // Just unpinned under the pointer: the bottom of the zone the bar held,
  // which the pointer must leave before the top edge brings the bar back.
  // null with no hold.
  let hold = null;
  const zoneBottom = () => (bar?.getBoundingClientRect().bottom ?? 0) + 4;
  const actionAt = (p) =>
    p ? revealAction({ ...p, shown: shown(), barBottom: zoneBottom(), suppressed: hold !== null }) : "hide";
  const hideSoon = () => {
    if (timer || !shown()) return;
    timer = setTimeout(() => {
      timer = null;
      if (auto() && !held() && actionAt(last) === "hide") reveal(false);
    }, LINGER);
  };

  // The pin: its chevron and label follow the setting, whoever changed it
  // (this button, ⌥⌘B, Settings), and the label the chord as bound now.
  const pin = document.getElementById("tb-pin");
  let keysMod = null;
  const paintPin = () => {
    if (!pin) return;
    const p = pinButton(!auto(), keysMod?.topbarKeys() ?? "");
    pin.dataset.dir = p.dir;
    pin.title = p.label;
    pin.setAttribute("aria-label", p.label);
  };
  import("./keys.js").then((m) => {
    keysMod = m;
    paintPin();
  });
  // A rebind since: read it again as the pointer or focus arrives.
  pin?.addEventListener("pointerenter", paintPin);
  pin?.addEventListener("focus", paintPin);
  pin?.addEventListener("click", async () => {
    keysMod ??= await import("./keys.js");
    if (auto()) {
      keysMod.pinTopbar();
      return;
    }
    keysMod.toggleTopbar();
    // Unpinned under the pointer, the bar is already gone (apply's hold);
    // the button lets go of focus, which would otherwise hold it out.
    pin.blur();
  });

  const apply = () => {
    // Unpinning goes at once, whoever did it (the chevron, ⌥⌘B, Settings):
    // measured while still pinned, a pointer on the bar's row holds the
    // reveal off until it leaves.
    const wasPinned = body.dataset.topbar === "pinned";
    const zone = wasPinned ? zoneBottom() : 0;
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
    if (!auto()) {
      hold = null;
      reveal(false);
    } else if (wasPinned) {
      reveal(false);
      hold = unpinHolds(last, zone) ? zone : null;
    }
    paintPin();
    syncLights();
    // The panels gained or gave up the bar's row.
    window.dispatchEvent(new Event("resize"));
  };
  apply();
  onSettingsChange((changed) => {
    if (KEYS.some((k) => k in changed)) apply();
    // The row grew or shrank with the scale (⌘+/⌘−, Settings).
    else if ("uiScale" in changed) syncLights();
  });

  window.addEventListener(
    "pointermove",
    (e) => {
      last = { y: e.clientY, overKeep: !!e.target?.closest?.(KEEP) };
      if (hold !== null && !unpinHolds(last, hold)) hold = null;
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
    hold = null;
    if (auto()) hideSoon();
  });
  // A menu closing, or focus leaving the bar, ends a hold.
  document.addEventListener("focusout", () => auto() && shown() && hideSoon());
  document.addEventListener("click", () => auto() && shown() && setTimeout(() => !held() && hideSoon(), 0));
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
  new MutationObserver(() => syncLights()).observe(body, { attributes: true, attributeFilter: ["data-files", "data-peek"] });
  // Fullscreen and back can bring AppKit's buttons back, or back to its own
  // spot, on their own: ask again.
  window.addEventListener("resize", () => native && syncLights(true));
}
