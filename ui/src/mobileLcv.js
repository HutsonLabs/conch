// The large content viewer (design/iphone/accessibility.html B;
// design/plans/iphone-redesign.md, A11Y2). At an accessibility text size the
// bars keep their size (A, note 4); a long press on a tab, the Search circle
// or the accessory shows the item instead, its icon and label large in the
// middle of the screen. It follows the finger along the bar and the lift
// selects (the gesture is mobileTabBar.js's, which calls show and hide).
//
// The top half is pure (ui/test/mobileLcv.test.js). The bottom registers the
// viewer with the tab bar at import, and brings the spoken updates
// (mobileAnnounce.js) with it: the phone loads both through one line in
// mobileViewNow.js. Styles: ui/mobile/a11y.css (.m-lcv).
import { isAx } from "./mobileA11y.js";
import "./mobileAnnounce.js";

/// The viewer's numbers (pt): a 196 square with 34 corners, an 84 icon over a
/// 30 label, centred a little above the middle (46% down).
export const LCV = { size: 196, radius: 34, icon: 84, label: 30, top: 0.46 };

/// Whether the viewer applies at the text size `ax` (html[data-ax]): only at
/// the accessibility sizes, as iOS's does.
export const lcvApplies = (ax) => isAx(ax);

/// What the viewer draws for a bar item: `{ label, icon, glyph }`. A tab or
/// the Search circle shows its icon and word (Now's badge count stays out of
/// it); the accessory, its title over its state's shape (`glyph`, a
/// states.css `.m-glyph` kind), never its chevron.
export function lcvItem({ label = "", aria = "", icon = "", kind = "tab", state = null } = {}) {
  const word = String(label || String(aria ?? "").split(",")[0] || "").trim();
  if (kind === "accessory") return { label: word, icon: "", glyph: state || "pending" };
  return { label: word, icon: icon || "", glyph: null };
}

// ---- The phone (DOM) ----

function install(setLargeContentViewer) {
  let view = null;
  let pressed = null;
  const build = () => {
    view = document.createElement("div");
    view.className = "m-lcv";
    // What VoiceOver needs is the item itself; the viewer is for the eye.
    view.setAttribute("aria-hidden", "true");
    view.hidden = true;
    document.body.appendChild(view);
    return view;
  };
  setLargeContentViewer({
    when: () => lcvApplies(document.documentElement.dataset.ax),
    show(item) {
      const b = item.el ?? null;
      const kind = b?.classList.contains("m-tacc") ? "accessory" : b?.classList.contains("m-tsearch") ? "search" : "tab";
      const m = lcvItem({ label: item.label, aria: b?.getAttribute("aria-label"), icon: item.icon, kind, state: b?.dataset.state || null });
      const v = view ?? build();
      const art = document.createElement("span");
      art.className = "m-lcv-art";
      if (m.glyph) {
        const g = document.createElement("i");
        g.className = `m-glyph lg ${m.glyph}`;
        art.append(g);
      } else art.innerHTML = m.icon;
      const word = document.createElement("b");
      word.textContent = m.label;
      v.replaceChildren(art, word);
      v.dataset.kind = kind;
      v.hidden = false;
      pressed?.classList.remove("m-lcv-press");
      pressed = b;
      b?.classList.add("m-lcv-press");
    },
    hide() {
      if (view) view.hidden = true;
      pressed?.classList.remove("m-lcv-press");
      pressed = null;
    },
  });
}

if (globalThis.document?.documentElement?.classList?.contains("mobile")) {
  import("./mobileTabBar.js").then((m) => install(m.setLargeContentViewer));
}
