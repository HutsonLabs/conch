// The iPad (docs/mockups/ipad-parity): the Mac's shell with no local
// machine. The titlebar keeps the Mac's server › project › branch crumbs and
// their menus (anchors.js drops "this machine" and "No project" from them via
// platform.js hasLocalMachine), the main area takes two panels in a wide
// window (panels.js panelLimit), and tabs get the Mac's menu on a long-press
// (tabstrip.js onLongPress). What is the iPad's own lives here: coming back
// from the background, and the phone's key row over the software keyboard.
import { anchorsSnapshot } from "./anchors.js";
import { serverGroups } from "./servers.js";
import { remoteStatus } from "./remoteUi.js";
import { retryIfDown } from "./remoteStatus.js";
import { invoke, listen } from "./tauri.js";
import { div } from "./dom.js";
import { initTyping } from "./mobileTyping.js";
import { openKeyEditor } from "./mobileKeyEditor.js";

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
  initKeyRow();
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
