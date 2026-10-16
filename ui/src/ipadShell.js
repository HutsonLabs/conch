// The iPad (docs/mockups/ios "iPad: the Mac shell, one panel"): it keeps the
// desktop's glass sidebar, because there's room for it, and the main area is
// one panel of mixed tabs, never side by side (panels.js MAX_PANELS). The
// title is the project's name only — the titlebar's own #status-path as a
// glass capsule — and tapping it opens Projects: every server's projects, a
// way to add one, and a way to add a server. The sidebar already shows
// Files / Changes, so the branch and server crumbs stay out of the title.
//
// Like the phone, the iPad has no "this machine": Projects lists servers
// only, and a new server is added through the same drawer the phone uses.
import { showMenu } from "./menu.js";
import { anchorsSnapshot, activeAnchor, setActiveAnchor, connKey, openFolderOnServer } from "./anchors.js";
import { serverGroups } from "./servers.js";
import { hostName, remoteStatus } from "./remoteUi.js";
import { retryIfDown } from "./remoteStatus.js";
import { invoke, listen } from "./tauri.js";
import { serverNames } from "./mobileStore.js";
import { openServerSheet } from "./mobileServerSheet.js";
import { ICONS } from "./mobileIcons.js";
import { div } from "./dom.js";
import { initTyping } from "./mobileTyping.js";
import { openKeyEditor } from "./mobileKeyEditor.js";

const baseName = (p) => p.replace(/\/+$/, "").split("/").pop() || p;
const serverLabel = (conn) => serverNames()[connKey(conn)] || hostName(conn);

/// Wire the title. `hooks.openSettings()` opens the settings sheet.
export function initIpad(hooks = {}) {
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
  const title = document.getElementById("status-path");
  const status = document.getElementById("session-status");
  if (!title || !status) return;
  if (!title.querySelector(".mi")) title.insertAdjacentHTML("beforeend", ICONS.down);
  title.removeAttribute("title");
  title.setAttribute("aria-label", "Projects");
  title.setAttribute("aria-haspopup", "menu");
  // The titlebar's own handler opens its folder menu; the iPad's title opens
  // Projects instead, so the click is taken before it reaches the button.
  status.addEventListener("click", (e) => {
    if (!e.target.closest("#status-path")) return;
    e.stopPropagation();
    e.preventDefault();
    openProjects(title, hooks);
  }, true);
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

/// The Projects popover: each server's projects under its name.
export function openProjects(anchorEl, hooks = {}) {
  const s = anchorsSnapshot();
  const here = activeAnchor()?.id ?? null;
  const entries = [];
  for (const g of serverGroups(s.servers, s.anchors)) {
    entries.push({ label: serverLabel(g.conn), disabled: true });
    for (const a of g.projects) {
      entries.push({ label: `    ${baseName(a.path)}`, selected: a.id === here, run: () => a.id !== here && setActiveAnchor(a.id) });
    }
    entries.push({ label: `    Add a project on ${serverLabel(g.conn)}…`, run: () => openFolderOnServer(g.conn) });
  }
  if (entries.length) entries.push("-");
  entries.push({ label: "Add a server…", run: () => openServerSheet() });
  if (hooks.openSettings) entries.push({ label: "Settings", run: () => hooks.openSettings() });
  const r = anchorEl.getBoundingClientRect();
  showMenu(r.left, r.bottom + 6, entries);
  document.querySelector("body > .tree-menu:last-of-type")?.classList.add("m-projects");
}
