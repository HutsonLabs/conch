// The session's ⋯ menu, pure (design/iphone/session.html C, L; SES2; pinned
// by ui/test/sessionMenuModel.test.js): what it lists for this session and
// what Close session may do. mobileSessionMenu.js draws it on F6's menu.
//
// The terminal's text size is its own setting (termFontSize, Q18), stepped
// inline by A− · 13 pt · A+ within Settings' bounds (mobileSettingsModel.js).
// Close session ends the shell in front, whichever device started it, and
// asks exactly once (mobileEndSession.js): its holder through
// shellPersist.stopSessions as the desktop's Sessions view does (Q8), a
// plain shell by closing its tab. No row approves,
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
/// name), "other" (a watched shell, or another device's holder: `foreign`,
/// or its card says so),
/// "plain" (this phone's shell with no holder).
export function sessionKind({ watch = null, own = null, foreign = false, card = null } = {}) {
  if (watch || foreign) return "other";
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

/// Close session's row. Any session with a shell behind it here can be
/// ended, wherever it started (`holder`: its shell has a host-side name);
/// another device's says so. The last tab is no exception.
export function closeEntry({ kind, agent = null, holder = false }) {
  const what = agent ? `Ends the shell ${agent} runs in` : "Ends this shell";
  if (kind !== "other") return { disabled: false, sub: what };
  if (!holder) return { disabled: true, sub: "Started on another device" };
  return { disabled: false, sub: `${what}, on every device` };
}

/// Close tab: another device's session this phone attached (a watched tab)
/// closes its tab here and nothing else — the session runs on where it
/// started. Not for a pane shown here any other way.
export const canDetach = ({ kind, watch = null } = {}) => kind === "other" && !!watch;

const DOING = { waiting: "waiting on you", working: "working" };

/// The confirmation before Close session (always asked, as the desktop's
/// Sessions view asks: an agent's context goes with its shell).
export function closePrompt({ title, agent = null, project = "", status = null, other = false }) {
  const where = project ? ` in ${project}` : "";
  const head = agent
    ? `This ends the shell ${agent} runs in,${where}, and closes its tab.`
    : `This ends the shell${where} and closes its tab.`;
  const doing = agent && DOING[status] ? ` ${agent} is ${DOING[status]}.` : "";
  return { title: `Close “${title}”?`, body: head + (other ? " It was started on another device, and ends there too." : "") + doing, confirmLabel: "Close session" };
}

/// The confirmation before Close all sessions: how many, and which agents
/// are in the middle of something.
export function closeAllPrompt(targets, project = "") {
  const n = targets.length;
  const busy = targets.filter((t) => t.agent && DOING[t.status]).length;
  return {
    title: `Close ${n} sessions?`,
    body: `This ends every shell${project ? ` in ${project}` : ""}, and the agents in them, on every device.`
      + (busy ? ` ${busy === 1 ? "1 agent is" : `${busy} agents are`} still working or waiting on you.` : ""),
    confirmLabel: "Close all",
  };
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
