// Following a termhut://pane link, on any device (docs/mockups/ipad-parity).
//
// lineLinks.js says what a link carries. Here is where it goes:
//
//   1. a shell in the workspace on screen — this device's own, or one it is
//      already watching — scrolls to the line;
//   2. a link with a server (host, project, install): that project opens on
//      that server (anchors.js anchorRemote, reusing one already open), and
//      once its tabs are back the shell is looked for again;
//   3. the project follows its host's layout (#58, terminals.js linkedPane):
//      the link's pane key is looked up there, which names its holder,
//      whichever device opened it; its tab is then shown here, attached to
//      that holder, read-write like any pane of the layout, and the line
//      found in it;
//   4. still not there and made by ANOTHER term.hut: its legacy tmux window is
//      watched in a tab of its own, read-only (terminals.js watchShell), and
//      the line is found by its text once the attach has replayed the scrollback;
//      made by THIS one, the shell has ended.
//
// A link with no server is a shell on the computer that made it, which no
// other device can reach; on that computer it is step 1.
import { parseLineLink, sameServer } from "./lineLinks.js";
import { anchorsSnapshot, activeAnchor, setActiveAnchor, anchorRemote } from "./anchors.js";
import { myInstallId } from "./shellPersist.js";
import { toast } from "./toast.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/// Poll `fn` until it answers something other than false, for up to `ms`.
async function until(fn, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== false || Date.now() > end) return v;
    await sleep(150);
  }
}

function report(how, line) {
  if (how === "trimmed") toast(`Line ${line} has scrolled out of the scrollback — showing the top.`, "info", 6000);
  else if (how === "past") toast(`That terminal hasn't reached line ${line} yet — showing the bottom.`, "info", 6000);
  else if (how === "moved") toast("That line isn't in this terminal's scrollback any more — showing where it was.", "info", 6000);
}

/// The saved connection a link's host names, from the servers and projects.
function serverFor(spelled) {
  const s = anchorsSnapshot();
  return (s.servers ?? []).find((c) => sameServer(c, spelled))
    ?? s.anchors.map((a) => a.connection).find((c) => c && sameServer(c, spelled))
    ?? null;
}

/// Follow a queued link item (`{ pane, line, url }` from the backend).
/// `showTerminal()` brings the terminal panel forward.
export async function followPaneLink(item, { showTerminal = () => {} } = {}) {
  const link = (item.url && parseLineLink(item.url)) || { pane: item.pane, line: item.line };
  const { revealLinked, watchShell, linkedPane } = await import("./terminals.js");
  showTerminal();
  const mine = !link.install || link.install === myInstallId();
  let how = revealLinked(link, { near: mine });
  if (how !== false) return report(how, link.line);
  if (!link.host) {
    toast("That terminal isn't open in this workspace.", "err", 6000);
    return;
  }
  const conn = serverFor(link.host);
  if (!conn) {
    toast(`That shell is on ${link.host}, which isn't one of your servers here yet — add it, then open the link again.`, "err", 8000);
    return;
  }
  const here = activeAnchor();
  const sameProject = here?.connection && sameServer(here.connection, link.host) && here.path === link.path;
  if (!sameProject) {
    const open = anchorsSnapshot().anchors.find((a) => a.connection && sameServer(a.connection, link.host) && a.path === link.path);
    if (open) setActiveAnchor(open.id);
    else await anchorRemote(conn, link.path);
    showTerminal();
    // The project's own tabs come back first; the shell may be one of them.
    how = await until(() => revealLinked(link, { near: mine }), mine ? 4000 : 1500);
    if (how !== false) return report(how, link.line);
  }
  // The host's layout knows every device's panes: one there is shown here,
  // on its holder.
  if (await linkedPane(link).catch(() => null)) {
    how = await until(() => revealLinked(link, { near: mine }), 4000);
    if (how !== false) return report(how, link.line);
  }
  if (mine) {
    toast("That shell has ended.", "err", 6000);
    return;
  }
  const tab = await watchShell(link);
  if (!tab) {
    toast("No room for another terminal — close one and open the link again.", "err", 6000);
    return;
  }
  toast(`Watching a shell from another device — read-only. The tab's menu has "Allow typing".`, "info", 6000);
  // The attach replays the scrollback as it starts: wait for
  // the line's text to arrive rather than settling for the first frame.
  how = await until(() => {
    const v = revealLinked(link, { near: false });
    return v === "moved" ? false : v;
  }, 5000);
  if (how === false) how = revealLinked(link, { near: false });
  report(how, link.line);
}
