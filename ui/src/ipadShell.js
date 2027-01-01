// The iPad (docs/mockups/ipad-parity): the Mac's shell with no local
// machine. The titlebar keeps the Mac's server › project › branch crumbs and
// their menus (anchors.js drops "this machine" and "No project" from them via
// platform.js hasLocalMachine), the main area takes the Mac's panels in a
// window with room and shows one at a time in a compact one (panels.js
// panelLimit), and tabs get the Mac's menu on a long-press
// (tabstrip.js onLongPress). What is the iPad's own lives here: coming back
// from the background, the phone's key row over the software keyboard,
// scrolling a terminal by finger or trackpad (termScroll.js), and the top
// row laid out around the system's window controls.
import { anchorsSnapshot } from "./anchors.js";
import { serverGroups } from "./servers.js";
import { remoteStatus } from "./remoteUi.js";
import { retryIfDown } from "./remoteStatus.js";
import { invoke, listen } from "./tauri.js";
import { div } from "./dom.js";
import { initTyping } from "./mobileTyping.js";
import { openKeyEditor } from "./mobileKeyEditor.js";
import { initTermScroll } from "./termScroll.js";
import { isCompact, onMac } from "./platform.js";
import { getSetting } from "./settings.js";
import { setFilesSidebar } from "./tree.js";
import { DRAG_REGION } from "./sidebarDrag.js";

export function initIpad() {
  // Back from the background (the shell's app://resumed), as on the phone
  // (mobileUi.js): iOS froze the sockets meanwhile, so the terminals whose
  // link died re-attach now rather than at their next backoff (terminals.js
  // nudges lost panes on `online`), and a server whose session gave up is
  // retried.
  Promise.resolve(
    listen("app://resumed", () => {
      window.dispatchEvent(new Event("online"));
      const s = anchorsSnapshot();
      for (const g of serverGroups(s.servers, s.anchors)) {
        retryIfDown(g.conn, { invoke, store: remoteStatus }).catch(() => {});
      }
    }),
  ).catch(() => {});
  // A Mac has no software keyboard for the row to sit on.
  if (!onMac) initKeyRow();
  initTermScroll();
  initWindowControls();
  if (onMac) {
    document.documentElement.classList.add("on-mac");
    initDragArea();
  }
  initCompact();
}

/// A window dragged narrow (Stage Manager, Split View) gives the sidebar's
/// room to the panels, and gets the sidebar back as it is pinned once it is
/// wide again (platform.js isCompact).
function initCompact() {
  let was = isCompact();
  window.addEventListener("resize", () => {
    const now = isCompact();
    if (now === was) return;
    was = now;
    setFilesSidebar(!now && !!getSetting("sidebarPinned"));
  });
}

/// The window controls (docs/mockups/ipad-parity #10, #12). Windowed, iPadOS
/// draws its close / minimise / tile buttons in the window's top-left corner,
/// over whatever the page put there. The shell measures them
/// (ios_window_controls: their centre's y and their right edge, CSS px, or
/// null when the window is full screen and shows none), and mobile.css lays
/// the top row out around them, as the Mac does around its traffic lights:
/// the sidebar's buttons and the crumbs centred on the controls' row, the
/// bell's right inset the controls' top inset. Re-measured on every resize
/// (entering or leaving a window is one) and on coming back to the front.
function initWindowControls() {
  const root = document.documentElement;
  const apply = (wc) => {
    if (!wc || !(wc.cy > 0)) {
      delete root.dataset.wc;
      root.style.removeProperty("--wc-cy");
      root.style.removeProperty("--wc-right");
      return;
    }
    root.style.setProperty("--wc-cy", `${Math.round(wc.cy)}px`);
    root.style.setProperty("--wc-right", `${Math.round(wc.right)}px`);
    root.dataset.wc = "";
  };
  const measure = () => invoke("ios_window_controls").then(apply, () => {});
  let timer = 0;
  // A resize reports the new size before UIKit has placed the controls for
  // it, so measure again once the window has settled.
  const later = () => {
    measure();
    clearTimeout(timer);
    timer = setTimeout(measure, 400);
  };
  measure();
  window.addEventListener("resize", later);
  Promise.resolve(listen("app://resumed", later)).catch(() => {});
}

/// On a Mac the window's title bar is clear and lies over the top row, and the
/// shell passes the mouse through it to the page (src-tauri/src/
/// ios_mac_window.rs). Over an empty part of the row (the Mac app's drag
/// regions) it must not, so macOS drags and zooms the window there: say so as
/// the pointer crosses from one to the other. The sidebar's empty space is the
/// same (sidebarDrag.js). The page never sees a press that drags, so with a
/// menu open there is none: the press closes the menu.
const OPEN_MENU = ".title-menu.open, body > .tree-menu";
function initDragArea() {
  let was = false;
  const say = (on) => {
    if (on === was) return;
    was = on;
    invoke("ios_window_drag_area", { on }).catch(() => {});
  };
  window.addEventListener("pointermove", (e) => say(!!e.target?.hasAttribute?.(DRAG_REGION) && !document.querySelector(OPEN_MENU)), {
    capture: true,
    passive: true,
  });
  document.documentElement.addEventListener("mouseleave", () => say(false));
}

/// The phone's key row (mobileTyping.js), docked on the software keyboard:
/// esc, sticky ctrl and alt, the arrows… for a terminal, the editor's row for
/// a file, the settings slider last (mobileKeyEditor.js). It shows only
/// while the keyboard shrinks the viewport (data-mkb, mobile.css), so a
/// hardware keyboard, which doesn't, never sees it. The desktop shell's own
/// focusing stays as it is: no focus guard.
function initKeyRow() {
  if (document.getElementById("m-kacc")) return;
  const kacc = div("m-kacc");
  kacc.id = "m-kacc";
  document.body.appendChild(kacc);
  initTyping(kacc, { customize: (kind) => openKeyEditor(kind), guardFocus: false });
}
