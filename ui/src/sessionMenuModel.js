// The session's ⋯ menu, pure (design/iphone/session.html C, L; SES2; pinned
// by ui/test/sessionMenuModel.test.js): what it lists for this session and
// what Close session may do. mobileSessionMenu.js draws it on F6's menu.
//
// The terminal's text size is its own setting (termFontSize, Q18), stepped
// inline by A− · 13 pt · A+ within Settings' bounds (mobileSettingsModel.js).
// Close session ends only a session this phone may end — its own holder,
// through shellPersist.stopSessions as the desktop's Sessions view does
// (Q8), or its own plain shell by closing the tab — and asks exactly once.
// Another device's session is never this phone's to end. No row approves,
// stops or deletes an agent (noAgentControl.test.js).
import { TERM_TEXT, clampTermText, stepTermText } from "./mobileSettingsModel.js";
import { parseHolder } from "./hostLayout.js";

/// The terminal text bounds and the phone's start (Q18).
export const FONT = TERM_TEXT;

/// The palette's value and what VoiceOver reads for it, and which halves
/// still do something.
export function fontSize(size) {
  const s = clampTermText(size);
  return {
    size: s,
    value: `${s} pt`,
    label: `Font size, ${s} points`,
    smaller: s > FONT.min,
    larger: s < FONT.max,
  };
}

/// One tap of A− (-1) or A+ (1).
export const stepFont = stepTermText;

/// Whose session it is: "own" (a holder this phone started: `own` is its
/// name), "other" (a watched shell, or a card for another device's holder),
/// "plain" (this phone's shell with no holder).
export function sessionKind({ watch = null, own = null, card = null } = {}) {
  if (watch) return "other";
  if (own) return "own";
  if (card?.session && card.holder?.mine === false) return "other";
  return "plain";
}

/// The agent card behind the session: the one whose tab is this pane, else
/// the one whose holder is this pane's key on the same server. Null for none.
export function cardFor(cards, { paneId = null, key = null, hostKey = null } = {}) {
  const list = cards ?? [];
  if (paneId != null) {
    const byTab = list.find((c) => c?.tab?.termId != null && c.tab.termId === paneId);
    if (byTab) return byTab;
  }
  if (!key) return null;
  return list.find((c) => c?.session && c.hostKey === hostKey && parseHolder(c.session)?.key === key) ?? null;
}

/// Close session's row and what it does. `confirm`: "menu" (this menu asks),
/// "tab" (the tab's own close asks: terminals.js closeTab, busy with another
/// tab to show), or null (it can't). `stop`: end the holder through
/// stopSessions before the tab goes.
export function closeEntry({ kind, agent = null, tabCount = 1, busy = false }) {
  const sub = agent ? `Ends the shell ${agent} runs in` : "Ends this shell";
  if (kind === "other") return { disabled: true, sub: "Started on another device", confirm: null, stop: false };
  if (kind === "own") return { disabled: false, sub, confirm: "menu", stop: true };
  // A plain shell ends with its tab, and the phone keeps its last tab.
  if (tabCount < 2) return { disabled: true, sub: "The only terminal here", confirm: null, stop: false };
  return { disabled: false, sub, confirm: busy ? "tab" : "menu", stop: false };
}

/// Close tab: another device's session this phone attached (a watched tab)
/// closes its tab here and nothing else — the session runs on where it
/// started. Not for a pane shown here any other way.
export const canDetach = ({ kind, watch = null } = {}) => kind === "other" && !!watch;

const DOING = { waiting: "waiting on you", working: "working" };

/// The confirmation before Close session (always asked, as the desktop's
/// Sessions view asks: an agent's context goes with its shell).
export function closePrompt({ title, agent = null, project = "", status = null }) {
  const where = project ? ` in ${project}` : "";
  const head = agent
    ? `This ends the shell ${agent} runs in,${where}, and closes its tab.`
    : `This ends the shell${where} and closes its tab.`;
  const doing = agent && DOING[status] ? ` ${agent} is ${DOING[status]}.` : "";
  return { title: `Close “${title}”?`, body: head + doing, confirmLabel: "Close session" };
}

/// The menu's rows, in session C's order (with L's D-pad beside Customize
/// keys, Review changes for an agent, and Close tab before Close session
/// for another device's session attached here): `"-"` between groups.
export function menuEntries({ font, dpad = false, review = false, detach = false, close }) {
  const out = [
    {
      id: "font",
      label: font.label,
      smaller: { label: "Smaller text", text: "A", size: 13, disabled: !font.smaller },
      value: { value: "Font size", detail: font.value },
      larger: { label: "Larger text", text: "A", size: 19, disabled: !font.larger },
    },
    "-",
    { id: "rename", label: "Rename", icon: "pencil" },
    { id: "copy", label: "Copy screen", icon: "copy" },
    { id: "select", label: "Select text", icon: "text-cursor" },
    "-",
    { id: "keys", label: "Customize keys", sub: "Terminal key row", icon: "sliders" },
    { id: "dpad", label: "D-pad", sub: "When the keyboard is closed", icon: "dpad", checked: !!dpad },
  ];
  if (review) out.push("-", { id: "review", label: "Review changes", icon: "diff" });
  out.push("-");
  if (detach) out.push({ id: "detach", label: "Close tab", sub: "The session keeps running", icon: "xmark" });
  out.push({
    id: "close", label: "Close session", sub: close.sub, icon: "xmark-circle", role: "destructive", disabled: !!close.disabled,
  });
  return out;
}

/// The text in view: buffer rows `top` to `top + rows`, a wrapped row joined
/// to the line it continues (starting at the line a wrapped first row
/// belongs to), trailing blank rows dropped.
export function visibleText(buffer, top, rows) {
  const end = Math.min(buffer.length, Math.max(0, top) + Math.max(0, rows));
  let start = Math.max(0, top);
  while (start > 0 && buffer.getLine(start)?.isWrapped) start--;
  const lines = [];
  for (let i = start; i < end; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join("\n");
}
