// The phone's tab bar (design/iphone/now.html A, B; search.html A): a
// floating glass capsule with Now · Projects · Settings, the separate Search
// circle at the trailing end, and the bottom accessory (the last live
// session) riding above it. Scrolled down, the bar minimizes to the current
// tab's circle and the accessory goes inline between it and Search. On the
// Search tab the bar becomes the search field, the other tabs folded into one
// circle on the leading side.
//
// Thin DOM over state mobileUi.js computes (mobileRouter.js chromeFor,
// scrollChrome); the rules are ui/mobile/tabbar.css. Nothing here navigates:
// taps go to the callbacks.
//
// The large content viewer (accessibility B) is a hook: a long press on a
// tab, the Search circle or the accessory calls `setLargeContentViewer`'s
// `show(item)` while `when()` says the text is at an accessibility size,
// follows the finger along the bar, and on lifting selects the item under it.
// A11Y2 supplies the viewer.
import { div, el, mkBtn } from "./dom.js";
import { KIT_ICONS } from "./mobileIcons.js";

/// The tabs in the capsule, in order; Search is the circle after it.
export const BAR_TABS = [
  { tab: "now", label: "Now", icon: "now" },
  { tab: "projects", label: "Projects", icon: "projects" },
  { tab: "settings", label: "Settings", icon: "settings" },
];

/// How long a press is held before the large content viewer shows (ms).
export const LONG_PRESS_MS = 500;

let viewer = null;

/// Install the large content viewer (A11Y2): `when()` — whether it applies
/// now (the accessibility text sizes); `show({ label, icon, el })` — show or
/// move to that item; `hide()`. Null uninstalls it.
export function setLargeContentViewer(v) {
  viewer = v && typeof v.show === "function" ? v : null;
}

/// Build the bar. `on.tab(name)`: a tab or the Search circle was tapped;
/// `on.expand()`: the minimized circle was tapped; `on.accessory()`;
/// `on.fold()`: the folded tabs on the Search bar; `on.search(text)`.
export function createTabBar(on) {
  const bar = div("m-tabbar");
  bar.id = "m-tabbar";

  const tabs = el("nav", "m-tabs m-glass");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Tabs");
  tabs.setAttribute("aria-owns", "m-tab-search");
  const items = new Map();
  for (const t of BAR_TABS) {
    const b = mkBtn("", "m-tab", () => (bar.dataset.min === "1" && b.classList.contains("on") ? on.expand() : on.tab(t.tab)));
    b.dataset.tab = t.tab;
    b.id = `m-tab-${t.tab}`;
    b.setAttribute("role", "tab");
    b.innerHTML = KIT_ICONS[t.icon];
    const badge = el("b", "m-badge");
    badge.hidden = true;
    badge.setAttribute("aria-hidden", "true"); // the tab's label says it
    b.append(el("span", "m-tab-label", t.label), badge);
    b.dataset.label = t.label;
    tabs.appendChild(b);
    items.set(t.tab, b);
  }

  const acc = mkBtn("", "m-tacc m-glass", () => on.accessory());
  acc.id = "m-tacc";
  acc.hidden = true;

  const search = mkBtn("", "m-tsearch m-glass", () => on.tab("search"));
  search.id = "m-tab-search";
  search.dataset.tab = "search";
  search.dataset.label = "Search";
  search.setAttribute("role", "tab");
  search.setAttribute("aria-label", "Search");
  search.innerHTML = KIT_ICONS.search;
  items.set("search", search);

  // The Search bar: the other tabs folded into a circle, then the field.
  const fold = mkBtn("", "m-tfold m-glass", () => on.fold());
  fold.setAttribute("aria-label", "Tabs: Now, Projects, Settings");
  const field = el("label", "m-tsfield m-glass");
  field.setAttribute("role", "search");
  field.innerHTML = KIT_ICONS.search;
  const input = el("input", "m-sinput");
  input.type = "search";
  input.placeholder = "Search all servers";
  input.spellcheck = false;
  input.autocapitalize = "off";
  input.setAttribute("autocorrect", "off");
  input.setAttribute("aria-label", "Search");
  input.addEventListener("input", () => on.search(input.value));
  field.appendChild(input);

  bar.append(acc, tabs, search, fold, field); // VoiceOver reads the accessory, then the tabs (accessibility H)
  initLongPress(bar);

  /// Paint the bar: `tab` the current tab, `show` whether the bar is up at
  /// all, `min` minimized, `waiting` Now's badge, `back` the tab the fold
  /// returns to, `accessory` null or `{ title, sub, state, label }`.
  function paint({ tab, show, min = false, waiting = 0, back = "now", accessory = null }) {
    bar.hidden = !show;
    const searching = tab === "search";
    bar.dataset.mode = searching ? "search" : "tabs";
    bar.dataset.min = min && !searching ? "1" : "";
    for (const [name, b] of items) {
      const on = name === tab;
      b.classList.toggle("on", on);
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
    }
    const now = items.get("now");
    const badge = now.querySelector(".m-badge");
    badge.textContent = waiting ? String(waiting) : "";
    badge.hidden = !waiting;
    now.setAttribute("aria-label", waiting ? `Now, ${waiting} waiting` : "Now");
    for (const t of BAR_TABS) if (t.tab !== "now") items.get(t.tab).setAttribute("aria-label", t.label);
    fold.innerHTML = KIT_ICONS[BAR_TABS.find((t) => t.tab === back)?.icon ?? "now"];
    paintAccessory(acc, searching ? null : accessory);
  }

  return { el: bar, acc, input, paint, items };
}

function paintAccessory(acc, a) {
  acc.hidden = !a;
  if (!a) return;
  const glyph = el("i", `m-glyph ${a.state ?? "pending"}`);
  glyph.setAttribute("aria-hidden", "true");
  const body = div("m-tacc-body");
  body.append(el("b", null, a.title), el("span", null, a.sub ?? ""));
  const go = div("m-tacc-go");
  go.innerHTML = KIT_ICONS["chevron-right"];
  acc.replaceChildren(glyph, body, go);
  acc.dataset.state = a.state ?? "";
  acc.setAttribute("aria-label", a.label ?? a.title);
  acc.dataset.label = a.title;
}

/// The large content viewer's gesture: press and hold an item, slide along
/// the bar, lift to select.
function initLongPress(bar) {
  let timer = null;
  let on = null; // the item shown
  const itemAt = (x, y) => document.elementFromPoint(x, y)?.closest?.(".m-tab, .m-tsearch, .m-tacc");
  const show = (b) => {
    if (!b || b === on) return;
    on = b;
    viewer.show({ label: b.dataset.label ?? b.getAttribute("aria-label") ?? "", icon: b.querySelector("svg")?.outerHTML ?? "", el: b });
  };
  bar.addEventListener("pointerdown", (e) => {
    const b = e.target.closest(".m-tab, .m-tsearch, .m-tacc");
    if (!b || !viewer || !viewer.when?.()) return;
    b.setPointerCapture?.(e.pointerId); // the lift is heard off the bar too (a touch's own; a mouse's needs it)
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      show(b);
    }, LONG_PRESS_MS);
  });
  bar.addEventListener("pointermove", (e) => {
    if (on) show(itemAt(e.clientX, e.clientY));
  });
  const end = (e, select) => {
    clearTimeout(timer);
    timer = null;
    if (!on) return;
    const b = (select && itemAt(e.clientX, e.clientY)) || null;
    on = null;
    viewer?.hide?.();
    // The lift selects the item under the finger, once; the click the lift
    // makes is swallowed so it doesn't select twice (or the first item).
    const swallow = (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
    };
    document.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => document.removeEventListener("click", swallow, { capture: true }), 600);
    if (b) setTimeout(() => b.click(), 650);
  };
  bar.addEventListener("pointerup", (e) => end(e, true));
  bar.addEventListener("pointercancel", (e) => end(e, false));
}
