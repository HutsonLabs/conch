// Pins ui/src/sessionMenuModel.js: the session's ⋯ menu (design/iphone/
// session.html C, L; SES2): the terminal's own text size inline (A− · 13 pt ·
// A+, Q18), Rename, Copy screen, Select text, Customize keys, the D-pad as a
// checkable item, Review changes for an agent, and Close session last, red,
// saying what it ends, whichever device started it, and behind
// one confirmation (Q8: shellPersist.stopSessions, as the desktop's Sessions
// view). Nothing here approves, stops or deletes an agent.
import { test, expect } from "bun:test";
import {
  FONT, fontSize, stepFont, sessionKind, cardFor, closeEntry, closePrompt, closeAllPrompt, menuEntries, visibleText, canDetach,
} from "../src/sessionMenuModel.js";

test("the text size: 13pt to start (Q18), the settings' 8–32 bounds, what the palette and VoiceOver say", () => {
  expect(FONT).toMatchObject({ min: 8, max: 32, start: 13 });
  expect(fontSize(13)).toEqual({ size: 13, value: "13 pt", label: "Font size, 13 points", smaller: true, larger: true });
  expect(fontSize(8)).toMatchObject({ smaller: false, larger: true });
  expect(fontSize(32)).toMatchObject({ smaller: true, larger: false });
  expect(fontSize(99).size).toBe(32);
  expect(fontSize("x").size).toBe(13);
  expect(stepFont(13, 1)).toBe(14);
  expect(stepFont(13, -1)).toBe(12);
  expect(stepFont(32, 1)).toBe(32);
  expect(stepFont(8, -1)).toBe(8);
});

test("what kind of session it is: this phone's holder, this phone's plain shell, another device's", () => {
  expect(sessionKind({ own: "hut_ph01_sh_abc" })).toBe("own");
  expect(sessionKind({})).toBe("plain");
  // A watched shell is its owner's (terminals.js watchShell).
  expect(sessionKind({ watch: "rw" })).toBe("other");
  expect(sessionKind({ watch: "ro" })).toBe("other");
  expect(sessionKind({ foreign: true })).toBe("other"); // a tab of the host's layout, on another device's holder
  // A card for another device's holder, shown in a tab here.
  expect(sessionKind({ card: { session: "hut_sh_x", holder: { mine: false } } })).toBe("other");
  expect(sessionKind({ own: "hut_ph01_sh_abc", card: { session: "hut_ph01_sh_abc", holder: { mine: true } } })).toBe("own");
});

test("the agent card behind the session: by its tab's pane, else by its holder's pane key on that server", () => {
  const cards = [
    { id: "s|hut_sh_termwait", hostKey: "s", session: "hut_sh_termwait", tab: null },
    { id: "s|hut_ph01_sh_minehere", hostKey: "s", session: "hut_ph01_sh_minehere", tab: { termId: "p9" } },
    { id: "b|hut_sh_termwait", hostKey: "b", session: "hut_sh_termwait", tab: null },
    { id: "claude|s|bg", hostKey: "s", session: null, tab: null },
  ];
  expect(cardFor(cards, { paneId: "p9" })?.id).toBe("s|hut_ph01_sh_minehere");
  expect(cardFor(cards, { paneId: "p1", key: "sh_termwait", hostKey: "s" })?.id).toBe("s|hut_sh_termwait");
  expect(cardFor(cards, { paneId: "p1", key: "sh_termwait", hostKey: "b" })?.id).toBe("b|hut_sh_termwait");
  expect(cardFor(cards, { paneId: "p1", key: "sh_nothere", hostKey: "s" })).toBeNull();
  expect(cardFor(cards, { paneId: null, key: null, hostKey: "s" })).toBeNull();
});

test("Close session ends any session with a shell behind it here, the last one and another device's too", () => {
  expect(closeEntry({ kind: "own", agent: "claude", holder: true })).toEqual({ disabled: false, sub: "Ends the shell claude runs in" });
  expect(closeEntry({ kind: "own", holder: true })).toEqual({ disabled: false, sub: "Ends this shell" });
  // A plain shell (no holder): closing its tab ends it.
  expect(closeEntry({ kind: "plain" })).toEqual({ disabled: false, sub: "Ends this shell" });
  expect(closeEntry({ kind: "other", agent: "claude", holder: true }))
    .toEqual({ disabled: false, sub: "Ends the shell claude runs in, on every device" });
  // No shell of it here to name: nothing to end.
  expect(closeEntry({ kind: "other", agent: "claude" })).toEqual({ disabled: true, sub: "Started on another device" });
});

test("Close all sessions says how many go, and which agents are in the middle of something", () => {
  const shell = { title: "zsh", agent: null, status: null };
  const agent = (status) => ({ title: "claude", agent: "claude", status });
  expect(closeAllPrompt([shell, agent("done")], "conch")).toEqual({
    title: "Close 2 sessions?",
    body: "This ends every shell in conch, and the agents in them, on every device.",
    confirmLabel: "Close all",
  });
  expect(closeAllPrompt([shell, agent("working")], "conch").body).toContain("1 agent is still working or waiting on you.");
  expect(closeAllPrompt([agent("waiting"), agent("working")]).body).toContain("2 agents are still");
});

test("the confirmation says what goes: the shell, the agent in it, and what it's in the middle of", () => {
  expect(closePrompt({ title: "claude", agent: "claude", project: "term.hut", status: "waiting" })).toEqual({
    title: "Close “claude”?",
    body: "This ends the shell claude runs in, in term.hut, and closes its tab. claude is waiting on you.",
    confirmLabel: "Close session",
  });
  expect(closePrompt({ title: "claude", agent: "claude", project: "term.hut", status: "working" }).body)
    .toBe("This ends the shell claude runs in, in term.hut, and closes its tab. claude is working.");
  expect(closePrompt({ title: "claude", agent: "claude", project: "conch", status: "waiting", other: true }).body)
    .toBe("This ends the shell claude runs in, in conch, and closes its tab. It was started on another device, and ends there too. claude is waiting on you.");
  expect(closePrompt({ title: "zsh", agent: null, project: "term.hut", status: null })).toEqual({
    title: "Close “zsh”?",
    body: "This ends the shell in term.hut and closes its tab.",
    confirmLabel: "Close session",
  });
});

const ids = (entries) => entries.map((e) => (e === "-" ? "-" : e.id));

test("the menu, an agent's: session C's rows in order, the D-pad beside Customize keys (L), Review, Close last and red", () => {
  const entries = menuEntries({
    font: fontSize(13), dpad: false, agent: "claude", review: true,
    close: closeEntry({ kind: "own", agent: "claude" }),
  });
  expect(ids(entries)).toEqual(["font", "-", "rename", "copy", "select", "-", "keys", "dpad", "-", "review", "-", "close"]);
  const by = Object.fromEntries(entries.filter((e) => e !== "-").map((e) => [e.id, e]));
  expect(by.font).toMatchObject({
    label: "Font size, 13 points",
    smaller: { label: "Smaller text", text: "A", size: 13, disabled: false },
    value: { value: "Font size", detail: "13 pt" },
    larger: { label: "Larger text", text: "A", size: 19, disabled: false },
  });
  expect([by.rename.label, by.rename.icon]).toEqual(["Rename", "pencil"]);
  expect([by.copy.label, by.copy.icon]).toEqual(["Copy screen", "copy"]);
  expect([by.select.label, by.select.icon]).toEqual(["Select text", "text-cursor"]);
  expect([by.keys.label, by.keys.sub, by.keys.icon]).toEqual(["Customize keys", "Terminal key row", "sliders"]);
  expect([by.dpad.label, by.dpad.sub, by.dpad.icon, by.dpad.checked]).toEqual(["D-pad", "When the keyboard is closed", "dpad", false]);
  expect([by.review.label, by.review.icon]).toEqual(["Review changes", "diff"]);
  expect(by.close).toMatchObject({ label: "Close session", sub: "Ends the shell claude runs in", icon: "xmark-circle", role: "destructive", disabled: false });
  // No row approves, stops or deletes an agent.
  const words = entries.filter((e) => e !== "-").map((e) => e.label).join(" ");
  expect(words).not.toMatch(/approve|allow|deny|stop|delete|kill/i);
});

test("the menu, a shell's: no Review; the D-pad's check follows the setting; the bounds disable A− or A+", () => {
  const entries = menuEntries({
    font: fontSize(32), dpad: true, agent: null, review: false,
    close: closeEntry({ kind: "plain", agent: null }),
  });
  expect(ids(entries)).toEqual(["font", "-", "rename", "copy", "select", "-", "keys", "dpad", "-", "close"]);
  const by = Object.fromEntries(entries.filter((e) => e !== "-").map((e) => [e.id, e]));
  expect(by.dpad.checked).toBe(true);
  expect(by.font.larger.disabled).toBe(true);
  expect(by.font.smaller.disabled).toBe(false);
  expect(by.close.sub).toBe("Ends this shell");
  // Another device's: Close is there, greyed, and says why.
  const other = menuEntries({
    font: fontSize(13), dpad: false, agent: "claude", review: true,
    close: closeEntry({ kind: "other", agent: "claude" }),
  });
  expect(other.at(-1)).toMatchObject({ id: "close", disabled: true, sub: "Started on another device", role: "destructive" });
});

test("Copy screen copies what's on screen: the rows in view, wrapped rows joined, trailing blanks dropped", () => {
  const rows = [
    ["old line", false],
    ["$ echo a very long", false],
    [" command", true],
    ["done", false],
    ["", false],
    ["", false],
  ];
  const buffer = {
    length: rows.length,
    getLine: (i) => (rows[i] ? { isWrapped: rows[i][1], translateToString: () => rows[i][0] } : undefined),
  };
  expect(visibleText(buffer, 1, 5)).toBe("$ echo a very long command\ndone");
  // A view that starts mid-line starts at the line.
  expect(visibleText(buffer, 2, 2)).toBe("$ echo a very long command\ndone");
  expect(visibleText(buffer, 0, 1)).toBe("old line");
});

test("Close tab: another device's session attached here closes its tab on this phone only, and never ends it", () => {
  // Only another device's session that this phone attached (a watched tab).
  expect(canDetach({ kind: "other", watch: "rw" })).toBe(true);
  expect(canDetach({ kind: "other", watch: "ro" })).toBe(true);
  // Shown here some other way (a host layout's pane): not this phone's tab to drop.
  expect(canDetach({ kind: "other", watch: null })).toBe(false);
  // This phone's own: Close session is the way.
  expect(canDetach({ kind: "own", watch: null })).toBe(false);
  expect(canDetach({ kind: "plain", watch: null })).toBe(false);
  const entries = menuEntries({
    font: fontSize(13), dpad: false, review: true, detach: true,
    close: closeEntry({ kind: "other", agent: "claude" }),
  });
  expect(ids(entries)).toEqual(["font", "-", "rename", "copy", "select", "-", "keys", "dpad", "-", "review", "-", "detach", "close"]);
  const by = Object.fromEntries(entries.filter((e) => e !== "-").map((e) => [e.id, e]));
  // Not destructive, not greyed: it says the session goes on.
  expect(by.detach).toEqual({ id: "detach", label: "Close tab", sub: "The session keeps running", icon: "xmark" });
  expect(by.close).toMatchObject({ disabled: true, sub: "Started on another device", role: "destructive" });
  // Without it, no Close tab.
  expect(ids(menuEntries({ font: fontSize(13), close: closeEntry({ kind: "own", tabCount: 2 }) }))).not.toContain("detach");
});
