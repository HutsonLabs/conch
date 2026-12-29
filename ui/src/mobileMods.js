// Claude Code's mods on the phone: a Claude button on the session screen,
// under ⋯, with status bridge's state as its dot, and behind it a sheet: Chat
// or Terminal for this session (claudeChat.js, where the conch-chat mod is
// on), the Mac's cards (claudeModsBar.js initModCards) and Mods settings,
// which opens Settings › Claude mods on this session's server.
//
// The phone says it shows a session's cards (claudeModsSay.js) only while that
// session's screen is in front (and that they stand in for the terminal's own
// lines only while the sheet is up): away from it, the collision guard asks on
// another device's card, or in the terminal.
//
// An edit the collision guard holds waits on its card, not in the terminal,
// so the sheet opens by itself for it, once, and not over the keyboard.
import { el, div, mkBtn } from "./dom.js";
import { attachSession } from "./mobileSession.js";
import { sheet } from "./mobileSheet.js";
import { activeShellHost } from "./terminals.js";
import { CLAUDE_SVG, initModCards } from "./claudeModsBar.js";
import { chatShown, hasChat, openChat, openTerminal, syncChat } from "./claudeChat.js";
import { modReportsOf } from "./claudeModsModel.js";
import { openSettings } from "./settingsModal.js";
import { kitIcon } from "./mobileIcons.js";

/// An edit held on its card, by what it is, or null.
export function heldEdit(reports) {
  const p = reports?.mods?.find((r) => r.id === "conch-collision-guard")?.pending;
  return p && !p.inTerminal ? `${p.session ?? p.by}:${p.path}` : null;
}

export function initMobileMods() {
  let button = null; // the session screen's, while one is up
  let open = null; // the sheet: { handle, box }
  let pressing = false;
  let told = null; // the held edit the sheet last opened for
  let tick = null;

  const front = () => (button ? activeShellHost()?.termId ?? null : null);
  const cards = initModCards({
    draw, front,
    sheetOpen: () => !!open,
    async leave() {
      const handle = open?.handle;
      handle?.close();
      await handle?.closed;
    },
  });

  function draw() {
    const at = button ? activeShellHost() : null;
    syncChat(at);
    const v = cards.view(at);
    if (button) {
      button.hidden = !v;
      button.dataset.tone = v?.tone ?? "";
      button.setAttribute("aria-label", v ? `${v.label}. Chat and cards` : "Claude Code");
    }
    clearInterval(tick);
    tick = v ? setInterval(draw, 1000) : null;
    if (!v) {
      told = null;
      open?.handle.close();
      return;
    }
    const held = heldEdit(modReportsOf(v.termId));
    if (!held) told = null;
    else if (held !== told && !open && !document.body.dataset.mtyping) {
      told = held;
      show();
      return;
    }
    fill(v);
  }

  function show() {
    if (open || !button) return;
    const box = div("m-mods");
    box.addEventListener("click", (e) => {
      const view = e.target.closest("[data-view]")?.dataset.view;
      if (view) return pick(view);
      if (e.target.closest("[data-settings]")) return settings();
      const b = e.target.closest("[data-act]");
      if (b && !b.disabled) cards.act(b);
    });
    // A redraw between press and release would swallow the click.
    box.addEventListener("pointerdown", () => (pressing = true));
    const handle = sheet({
      title: "Claude Code", detent: "medium", detents: ["medium", "large"], content: box,
      onClose: () => {
        open = null;
        pressing = false;
        cards.say();
      },
    });
    open = { handle, box };
    draw();
    cards.say();
    // Whatever waits on you, its buttons in reach.
    const waits = box.querySelector(".mods-card.urgent");
    if (waits) requestAnimationFrame(() => waits.scrollIntoView({ block: "end" }));
  }

  function pick(view) {
    const id = front();
    open?.handle.close();
    if (!id) return;
    if (view === "chat") openChat(id, { focus: false });
    else if (chatShown(id)) openTerminal(id);
  }

  async function settings() {
    const { handle } = open;
    const modHost = activeShellHost()?.conn ?? null;
    handle.close();
    // The sheet gives the focus back as it goes; then Settings takes it.
    await handle.closed;
    openSettings("claudeMods", { modHost });
  }

  function fill(v) {
    if (!open || pressing) return;
    const { box } = open;
    const on = document.activeElement;
    const had = box.contains(on) ? (on.dataset.view ? `[data-view="${on.dataset.view}"]` : "settings" in on.dataset ? "[data-settings]" : cards.focusKey(on)) : null;
    const parts = [settingsRow(), cards.list(v)];
    if (hasChat(v.termId)) parts.unshift(viewSwitch(chatShown(v.termId)));
    const back = cards.keepScroll(box);
    box.replaceChildren(...parts);
    back();
    if (had) box.querySelector(had)?.focus();
  }

  for (const up of ["pointerup", "pointercancel"]) {
    window.addEventListener(up, () => {
      if (!pressing) return;
      pressing = false;
      setTimeout(draw, 0);
    });
  }

  const attach = ({ layer }) => {
    const mine = mkBtn("", "m-gc m-glass m-ses-mods", (e) => {
      e.stopPropagation();
      show();
    });
    mine.innerHTML = CLAUDE_SVG;
    mine.appendChild(el("span", "claude-tone"));
    mine.hidden = true;
    button = mine;
    layer.after(mine);
    draw();
    cards.say();
    return () => {
      // The next screen may be drawn before this one goes.
      if (button !== mine) return;
      button = null;
      draw();
      cards.say();
    };
  };
  attachSession(attach);
}

function settingsRow() {
  const b = el("button", "m-mods-settings");
  b.type = "button";
  b.dataset.settings = "";
  b.innerHTML = kitIcon("sliders");
  b.append(el("span", null, "Mods settings"));
  b.insertAdjacentHTML("beforeend", kitIcon("chevron-right"));
  return b;
}

function viewSwitch(chat) {
  const g = div("m-mods-view");
  g.setAttribute("role", "group");
  g.setAttribute("aria-label", "View of this Claude session");
  for (const [view, label] of [["chat", "Chat"], ["terminal", "Terminal"]]) {
    const b = el("button", null, label);
    b.type = "button";
    b.dataset.view = view;
    b.setAttribute("aria-pressed", String((view === "chat") === chat));
    g.appendChild(b);
  }
  return g;
}
