// The session's ⋯ menu (design/iphone/session.html C, L; SES2), on F6's
// pull-down menu (mobileSheet.js), registered as the session screen's ⋯
// handler (mobileSession.js setSessionMenu). What it lists is
// sessionMenuModel.js's:
//
//   A− · 13 pt · A+   the terminal's own text size (termFontSize, Q18); the
//                     pane reflows and the phone claims the pty's new size
//   Rename            the tab's name on this phone (mobileStore tabNames)
//   Copy screen       the rows in view, as text
//   Select text       the screen in a sheet iOS selects in (selectText.js)
//   Customize keys    the key row editor on the terminal row (mobileKeyEditor.js)
//   D-pad             checkable (mobileDpad.js setDpadOn)
//   Review changes    an agent's: the review route for its card (ctx.openReview)
//   Close tab         another device's session attached here: its tab closes
//                     on this phone (detached, terminals.js closeTabQuietly
//                     keeping its session) and the screen pops; it runs on
//   Close session     last and red; this phone's own session only, behind one
//                     confirmation: its holder ends through
//                     shellPersist.stopSessions, as the desktop's Sessions
//                     view ends one (Q8), the tab closes without asking
//                     again (terminals.js closeTabQuietly), and the screen pops
//
// Close session is not an agent control: nothing here approves, stops or
// deletes an agent, and no removed agent command is called
// (noAgentControl.test.js).
import { attachSession, setSessionMenu } from "./mobileSession.js";
import { menu as sheetMenu } from "./mobileSheet.js";
import { watchStrips } from "./tabstrip.js";
import { keyOf } from "./mobileTabs.js";
import { setTabName } from "./mobileStore.js";
import { sessionOf } from "./mobileRouter.js";
import { anchorsSnapshot, connKey } from "./anchors.js";
import { agentCards } from "./agentStore.js";
import { reviewTarget } from "./agentModel.js";
import { getSetting, setSettings } from "./settings.js";
import { activeTerm, activeTermId, tabStates, persistentPanes, scheduleFit, claimFront, closeTabQuietly } from "./terminals.js";
import { sessionFor, stopSessions } from "./shellPersist.js";
import { openKeyEditor } from "./mobileKeyEditor.js";
import { dpadOn, setDpadOn } from "./mobileDpad.js";
import { copyText } from "./clipboard.js";
import { toast, confirmDialog, promptDialog } from "./toast.js";
import {
  fontSize, stepFont, sessionKind, cardFor, closeEntry, closePrompt, menuEntries, visibleText, canDetach,
} from "./sessionMenuModel.js";

// The terminal's strip as last rendered: the tab's stable key (renames),
// whether it watches another device's shell, how many tabs there are.
let term = { strip: null, list: [] };
watchStrips((strip, list) => {
  if (strip.paneId !== "terminal-pane") return;
  term = { strip, list: list ?? [] };
});

// The session screen's ctx (openReview, pop, menu), from its last draw.
let ctx = null;
attachSession(({ ctx: c }) => {
  ctx = c;
});

const baseName = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || p;

/// What the menu needs to know about the session in front.
function facts(session) {
  const s = sessionOf(session?.ref);
  const tabId = String(session?.tab ?? "").replace(/^term:/, "");
  const item = term.list.find((t) => String(t.id) === tabId) ?? null;
  const anchor = s ? anchorsSnapshot().anchors.find((a) => a.id === s.project) ?? null : null;
  const conn = anchor?.connection ?? null;
  const hostKey = s?.conn ?? (conn ? connKey(conn) : "");
  // This phone's own holder for the tab: named by its pane key, and live in a tab here.
  const name = item?.key && !item.watch ? sessionFor(item.key, { conn }) : null;
  const own = name && persistentPanes().has(`${conn ? connKey(conn) : ""}|${name}`) ? name : null;
  const card = cardFor(agentCards(), { paneId: activeTermId(), key: item?.key ?? null, hostKey });
  const st = item ? tabStates().get(item.id) ?? null : null;
  const agent = session?.agent ?? card?.agent ?? st?.agent ?? null;
  const kind = sessionKind({ watch: item?.watch ?? null, own, card });
  const close = closeEntry({ kind, agent, tabCount: term.list.length, busy: !!(st?.running || st?.agent) });
  const detach = canDetach({ kind, watch: item?.watch ?? null });
  return {
    item, anchor, conn, own, card, agent, kind, close, detach,
    title: session?.title ?? item?.title ?? "Session",
    project: anchor ? baseName(anchor.path) : "",
    review: card && reviewTarget(card) ? card.id : null,
  };
}

/// ⋯ on the session screen: the menu, hanging off the button.
export function openSessionMenu(button, session) {
  const f = facts(session);
  const font = fontSize(getSetting("termFontSize"));
  const entries = menuEntries({ font, dpad: dpadOn(), review: !!f.review, detach: f.detach, close: f.close });
  let handle = null;

  /// Step the text size; the palette's value, its name and the halves follow.
  const step = (dir) => {
    const next = fontSize(stepFont(getSetting("termFontSize"), dir));
    setSettings({ termFontSize: next.size });
    // main.js re-measures the cells (scheduleFit) on the change; the phone
    // is using this pane, so its new size is claimed for the pty.
    requestAnimationFrame(() => {
      scheduleFit();
      requestAnimationFrame(() => claimFront());
    });
    paintPalette(next);
    return next.value;
  };
  const paintPalette = (fs) => {
    const row = handle?.el.querySelector(".m-menu-palette");
    if (!row) return;
    row.setAttribute("aria-label", fs.label);
    const [smaller, larger] = row.querySelectorAll(".m-menu-pal");
    for (const [b, on] of [[smaller, fs.smaller], [larger, fs.larger]]) {
      if (!b) continue;
      b.disabled = !on;
      if (on) b.removeAttribute("aria-disabled");
      else b.setAttribute("aria-disabled", "true");
    }
  };

  const run = {
    rename: () => rename(f),
    copy: () => copyScreen(),
    select: () => selectText(),
    keys: () => openKeyEditor("terminal"),
    dpad: () => setDpadOn(!dpadOn()),
    review: () => f.review && ctx?.openReview(f.review),
    detach: () => closeTab(f),
    close: () => closeSession(f),
  };
  const shaped = entries.map((e) => {
    if (e === "-") return e;
    if (e.id === "font") {
      return {
        label: e.label,
        palette: [
          { ...e.smaller, onSelect: () => step(-1) },
          e.value,
          { ...e.larger, onSelect: () => step(1) },
        ],
      };
    }
    const { id, ...rest } = e;
    return { ...rest, onSelect: run[id] };
  });
  const open = ctx?.menu ?? sheetMenu;
  handle = open(button, shaped, { label: "Session" });
  paintPalette(font);
  return handle;
}

async function rename(f) {
  if (!f.item) return;
  const name = await promptDialog({ title: "Rename", value: f.title, confirmLabel: "Rename" });
  if (name === null || name === undefined) return;
  setTabName(keyOf("term", f.item), String(name).trim());
}

async function copyScreen() {
  const t = activeTerm();
  if (!t) return;
  const b = t.buffer.active;
  const text = visibleText(b, b.viewportY, t.rows);
  if (await copyText(text)) toast("Screen copied", "ok");
  else toast("Couldn't copy the screen", "err");
}

async function selectText() {
  const t = activeTerm();
  if (t) (await import("./selectText.js")).openSelectText(t);
}

/// Close session: one question, then the holder ends through stopSessions
/// (this phone's own), the screen goes back, and the tab closes.
async function closeSession(f) {
  const c = f.close;
  if (c.disabled || !f.item) return;
  const tid = f.item.id;
  const strip = term.strip;
  if (c.confirm === "menu") {
    const ask = closePrompt({ title: f.title, agent: f.agent, project: f.project, status: f.card?.status ?? null });
    if (!(await confirmDialog({ ...ask, danger: true }))) return;
  }
  if (c.stop) {
    try {
      await stopSessions([f.own], f.conn);
    } catch (e) {
      toast(`Couldn't close the session — ${e}`, "err");
      return;
    }
    ctx?.pop();
    // Asked once already: the tab goes without its own busy question.
    closeTabQuietly(tid);
    return;
  }
  // A plain shell: closing its tab ends it (terminals.js closeTab, which
  // asks itself when the shell is busy — then that is the one question).
  await strip?.onClose?.(tid);
  if (!term.list.some((t) => t.id === tid)) ctx?.pop();
}

/// Close tab: another device's session, detached here. Its tab closes on
/// this phone with its session kept (nothing stopped or killed: it runs on
/// where it started), and the screen goes back.
function closeTab(f) {
  if (!f.detach || !f.item) return;
  ctx?.pop();
  closeTabQuietly(f.item.id, { keepSession: true });
}

setSessionMenu(openSessionMenu);
