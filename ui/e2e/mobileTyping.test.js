// Typing on the iPhone (design/iphone/session.html B, D; accessibility E;
// SES3), driven on harness.js's fake backend with `?mobile=1` on the
// mockups' world: the keyboard only on purpose; the compose line at a shell
// prompt and at Claude's own input box (Q5), never at a permission or a
// choice prompt; the bytes it and the key row write; the chords as filled
// chips (Q7); the top folded into its capsule while typing, and a tap on
// the capsule for the toolbar; on its side with the keyboard up, no chrome
// and no compose line (Q6), and `m-keyboard` as the keyboard comes and
// goes; compose(prefill); and the accessibility checks (accessibility E).
//
// The pure parts are pinned in ui/test (composeLine, mobileViewport,
// keyRow); this is the wiring.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, phoneInsets, OSC } from "./mobileFixture.js";
import { SCREENS } from "./iphoneWorld.js";
import { CLAUDE_REPLY } from "./mockupStates.js";
import { assertTargets, assertNames, assertReducedTransparency, assertContrast, withIncreaseContrast } from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STUDIO_KEY = "hutson@studio:0";
const REF = (tab) => `${STUDIO_KEY}/termhut/term:${tab}`;
const writes = (ui) => ui.backend.callsOf("pty_write").map((w) => w.data).join("");
const box = (ui, sel) => ui.page.locator(sel).first().boundingBox();
/// Is the keyboard up (the caret in a terminal)?
const typing = (ui) => ui.page.evaluate(() => !!document.activeElement?.matches?.(".xterm-helper-textarea"));
const composeShown = (ui) => ui.page.evaluate(() => {
  const c = document.querySelector(".m-kacc .m-compose");
  return !!c && !c.hidden && getComputedStyle(c).display !== "none" && c.getClientRects().length > 0;
});
const CLEAR = "\x1b[2J\x1b[3J\x1b[H";

/// Boot on Now with term.hut's first shell as the last session and open it
/// from the accessory. `landscape`: on its side first.
async function openSession({ landscape = false } = {}) {
  const last = { view: "session", id: "termhut/term:tab1", ref: REF("tab1") };
  const ui = await bootPhone(pw, {
    world: "iphone",
    init: [(nav) => localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), { v: 2, tab: "now", route: null, last }],
  });
  if (landscape) await ui.page.setViewportSize({ width: 844, height: 390 });
  await phoneInsets(ui.page);
  // On its side: no status bar, the island's ear and its twin, a thinner home strip.
  if (landscape) await ui.page.addStyleTag({ content: "html.mobile { --m-sat: 0px; --m-sab: 21px; --m-sal: 59px; --m-sar: 59px; }" });
  await ui.page.click(".m-tacc");
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  await ui.page.waitForSelector(".m-ses-title");
  return ui;
}
const pty = (ui) => ui.backend.callsOf("pty_spawn")[0].termId;

/// The session's keyboard button: the keyboard, on purpose.
async function keyboardButton(ui) {
  await ui.page.click(".m-ses-kbd");
  await ui.page.waitForFunction(() => document.body.dataset.mtyping === "terminal");
}

/// Pretend iOS's keyboard through the visual viewport, as WKWebView reports
/// it: the visible height (null: the whole window again).
const visible = (ui, h) => ui.page.evaluate((h) => {
  const vv = window.visualViewport;
  if (h == null) delete vv.height;
  else Object.defineProperty(vv, "height", { configurable: true, get: () => h });
  vv.dispatchEvent(new Event("resize"));
}, h);

describe.skipIf(!ready)("typing on the iPhone (session B, D; accessibility E)", () => {
  test("the keyboard only on purpose; at a shell prompt the compose line runs the command, then Return", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      ui.out(pty(ui), `\x1b]0;zsh\x07${OSC("A")}$ ${OSC("B")}`);
      await sleep(300);
      // Nothing raises it by itself: not the output, not a focus from code.
      await p.evaluate(async () => (await import("/src/terminals.js")).focusTerminal());
      await sleep(100);
      expect(await typing(ui)).toBe(false);
      expect(await p.isVisible(".m-kacc")).toBe(false);
      // The keyboard button does.
      await keyboardButton(ui);
      expect(await typing(ui)).toBe(true);
      await p.waitForSelector(".m-compose:not([hidden])");
      expect(await p.getAttribute(".m-compose-field", "aria-label")).toBe("Command line");
      expect(await p.getAttribute(".m-compose-send", "aria-label")).toBe("Run");
      expect(await p.getAttribute(".m-compose-field", "enterkeyhint")).toBe("send");
      expect(await p.getAttribute(".m-compose-field", "autocorrect")).toBe("off");
      await p.fill(".m-compose-field", "git status");
      await p.press(".m-compose-field", "Enter");
      await p.waitForFunction(() => document.querySelector(".m-compose-field").value === "");
      await sleep(150);
      expect(writes(ui)).toContain("git status");
      expect(writes(ui).endsWith("\r")).toBe(true);
      // Hide keyboard: the row goes, the bar comes back.
      await p.click('.m-kacc [aria-label="Hide keyboard"]');
      await p.waitForSelector(".m-ses-bar", { state: "visible" });
      expect(await p.isVisible(".m-kacc")).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Q5: the compose line at Claude's input box, never at its permission prompt or a choice; it sends what you type", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      const id = pty(ui);
      // Claude asking to edit: the prompt is answered in the TUI, no compose line.
      ui.out(id, `\x1b]0;✳ Claude Code\x07${SCREENS.hut_sh_termhutwait.replace(/\n/g, "\r\n")}`);
      await sleep(300);
      await keyboardButton(ui);
      await sleep(900);
      expect(await composeShown(ui)).toBe(false);
      // Refused (3): Claude asks what to do instead, at its own input box.
      ui.out(id, CLEAR + CLAUDE_REPLY);
      await p.waitForSelector(".m-compose:not([hidden])");
      expect(await p.getAttribute(".m-compose-field", "aria-label")).toBe("Reply to claude");
      expect(await p.getAttribute(".m-compose-field", "placeholder")).toBe("Reply to claude");
      expect(await p.getAttribute(".m-compose-send", "aria-label")).toBe("Send");
      // Nothing is written until you send.
      const before = writes(ui).length;
      await p.fill(".m-compose-field", "drop stale claims in claim()");
      await sleep(100);
      expect(writes(ui).slice(before)).toBe("");
      await p.click(".m-compose-send");
      await p.waitForFunction(() => document.querySelector(".m-compose-field").value === "");
      await sleep(200);
      const sent = writes(ui).slice(before);
      expect(sent).toContain("drop stale claims in claim()");
      expect(sent.endsWith("\r")).toBe(true);
      // The caret goes back to the terminal: a choice (AskUserQuestion) on
      // screen, and the line steps aside.
      await p.evaluate(async () => (await import("/src/mobileTyping.js")).showKeyboard());
      ui.out(id, CLEAR + ["⏺ Which reconnect policy should I use?", "", " ❯ 1. Exponential backoff", "   2. Fixed 5s", "", " Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\r\n"));
      await p.waitForSelector(".m-compose", { state: "hidden" });
      expect(await composeShown(ui)).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the key row: the chords are filled chips, not peach (Q7); ctrl locks and says so; the keys write their bytes", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      await keyboardButton(ui);
      await p.waitForSelector(".m-kacc .m-keyrow", { state: "visible" });
      const keys = await p.$$eval(".m-ks .m-key", (els) => els.map((e) => e.dataset.key));
      expect(keys).toEqual(["esc", "ctrl", "alt", "tab", "left", "up", "down", "right", "slash", "bang", "pipe",
        "tilde", "dash", "colon", "ctrl-c", "ctrl-d", "ctrl-z", "ctrl-r", "customize"]);
      const look = await p.evaluate(() => {
        const probe = document.createElement("i");
        probe.style.color = "var(--ctp-peach)";
        document.body.append(probe);
        const peach = getComputedStyle(probe).color;
        probe.remove();
        const of = (sel) => {
          const s = getComputedStyle(document.querySelector(sel));
          return { bg: s.backgroundColor, color: s.color };
        };
        return { peach, combo: of('.m-key[data-key="ctrl-c"]'), plain: of('.m-key[data-key="slash"]'), label: getComputedStyle(document.body).getPropertyValue("--m-label") };
      });
      expect(look.combo.color).not.toBe(look.peach);
      expect(look.combo.color).toBe(look.plain.color);
      expect(look.combo.bg).not.toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
      expect(look.plain.bg).toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
      // Sticky ctrl: once, then locked — shape and words.
      await p.click('.m-key[data-key="ctrl"]');
      expect(await p.getAttribute('.m-key[data-key="ctrl"]', "aria-label")).toBe("Control, next key");
      await p.click('.m-key[data-key="ctrl"]');
      expect(await p.getAttribute('.m-key[data-key="ctrl"]', "aria-label")).toBe("Control, locked");
      expect(await p.getAttribute('.m-key[data-key="ctrl"]', "class")).toContain("lock");
      await p.keyboard.press("a");
      await p.keyboard.press("e");
      await sleep(150);
      expect(writes(ui)).toBe("\x01\x05");
      await p.click('.m-key[data-key="ctrl"]');
      expect(await p.getAttribute('.m-key[data-key="ctrl"]', "aria-label")).toBe("Control");
      await p.click('.m-key[data-key="esc"]');
      await p.$eval(".m-ks", (ks) => (ks.scrollLeft = ks.scrollWidth));
      await p.click('.m-key[data-key="ctrl-c"]');
      await sleep(150);
      expect(writes(ui)).toBe("\x01\x05\x1b\x03");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("typing folds the top into the 30pt capsule; a tap on it brings the toolbar back and keeps the keyboard", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      ui.out(pty(ui), "\x1b]0;✳ Claude Code\x07");
      await p.waitForFunction(() => document.querySelector(".m-ses-state")?.textContent === "Waiting on you");
      const rows0 = await p.evaluate(() => document.querySelector("#terminal-stack").getBoundingClientRect().height);
      await keyboardButton(ui);
      await p.waitForSelector(".m-ses-mini", { state: "visible" });
      expect(await p.isVisible(".m-ses-top")).toBe(false);
      expect(await p.isVisible(".m-ses-bar")).toBe(false);
      const mini = await box(ui, ".m-ses-mini");
      expect([mini.height, Math.round(mini.x + mini.width / 2)]).toEqual([30, 195]);
      expect(await p.getAttribute(".m-ses-mini", "role")).toBe("button");
      expect(await p.getAttribute(".m-ses-mini", "aria-label")).toBe("claude in term.hut, waiting on you");
      expect(await p.getAttribute(".m-ses-mini", "aria-description")).toBe("Double-tap for the toolbar");
      // The terminal ends on the dock, and starts just under the capsule.
      const stack = await box(ui, "#terminal-stack");
      const dock = await box(ui, ".m-kacc");
      expect(stack.y + stack.height).toBeLessThanOrEqual(dock.y);
      expect(Math.round(stack.y)).toBe(47 + 44);
      expect(rows0).toBeGreaterThan(0);
      // A tap on the capsule: the full top, and the keyboard stays up.
      await p.click(".m-ses-mini");
      await p.waitForSelector(".m-ses-top", { state: "visible" });
      expect(await p.isVisible(".m-ses-mini")).toBe(false);
      expect(await typing(ui)).toBe(true);
      // Hide keyboard: unfolded, the bar back.
      await p.click('.m-kacc [aria-label="Hide keyboard"]');
      await p.waitForSelector(".m-ses-bar", { state: "visible" });
      expect(await p.evaluate(async () => (await import("/src/mobileSession.js")).topCollapsed())).toBe(false);
      // Typing again folds it again.
      await keyboardButton(ui);
      await p.waitForSelector(".m-ses-mini", { state: "visible" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Q6, on its side with the keyboard up: no chrome, no compose line even at a prompt, the key row only; m-keyboard says so", async () => {
    const ui = await openSession({ landscape: true });
    try {
      const p = ui.page;
      await p.evaluate(() => {
        window.__kb = [];
        window.addEventListener("m-keyboard", (e) => window.__kb.push(e.detail));
      });
      ui.out(pty(ui), `\x1b]0;zsh\x07${OSC("A")}$ ${OSC("B")}`);
      await sleep(300);
      await keyboardButton(ui);
      await p.waitForSelector(".m-compose:not([hidden])"); // a prompt: the line, while there's room
      // iOS's keyboard takes 190 of the 390.
      await visible(ui, 200);
      await p.waitForFunction(() => document.body.hasAttribute("data-mshort"));
      expect(await p.evaluate(() => window.__kb)).toEqual([{ up: true, short: true }]);
      await sleep(500);
      expect(await composeShown(ui)).toBe(false);
      for (const sel of [".m-ses-top", ".m-ses-mini", ".m-ses-bar"]) expect(await p.isVisible(sel)).toBe(false);
      expect(await p.isVisible(".m-kacc .m-keyrow")).toBe(true);
      // The terminal from the top to the row, inside the ears; the row on the keyboard.
      const stack = await box(ui, "#terminal-stack");
      const row = await box(ui, ".m-kacc");
      expect(Math.round(stack.y)).toBeLessThanOrEqual(8);
      expect(stack.y + stack.height).toBeLessThanOrEqual(row.y);
      expect(Math.round(row.y + row.height)).toBe(390 - 190 - 6);
      expect([Math.round(row.x), Math.round(844 - row.x - row.width)]).toEqual([64, 64]);
      expect(Math.round(stack.x)).toBeGreaterThanOrEqual(59);
      expect(row.height).toBe(48);
      // The keyboard goes: everything comes back.
      await visible(ui, null);
      await p.waitForFunction(() => !document.body.hasAttribute("data-mshort"));
      expect((await p.evaluate(() => window.__kb)).at(-1)).toEqual({ up: false, short: false });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("compose(prefill) opens the line with the text, ready to edit; it sends only on Return", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      ui.out(pty(ui), `\x1b]0;✳ Claude Code\x07${CLAUDE_REPLY}`);
      await sleep(300);
      await p.evaluate(async () => (await import("/src/mobileTyping.js")).compose("ui/src/keyRow.js:42 "));
      await p.waitForSelector(".m-compose:not([hidden])");
      const f = await p.evaluate(() => {
        const el = document.querySelector(".m-compose-field");
        return { value: el.value, focused: document.activeElement === el, caret: el.selectionStart };
      });
      expect(f).toEqual({ value: "ui/src/keyRow.js:42 ", focused: true, caret: 20 });
      expect(writes(ui)).toBe("");
      await p.type(".m-compose-field", "why a sticky alt?");
      await p.press(".m-compose-field", "Enter");
      await sleep(200);
      expect(writes(ui)).toContain("ui/src/keyRow.js:42 why a sticky alt?");
      expect(writes(ui).endsWith("\r")).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility E: 44pt targets, names, the row's 48pt hit height, Reduce Transparency and Increase Contrast, contrast", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      ui.out(pty(ui), `\x1b]0;✳ Claude Code\x07${CLAUDE_REPLY}`);
      await sleep(300);
      await keyboardButton(ui);
      await p.waitForSelector(".m-compose:not([hidden])");
      await assertTargets(p, ".m-kacc .m-compose");
      await assertTargets(p, ".m-kacc .m-khide");
      await assertTargets(p, ".m-ses-mini");
      // The keys: 38pt to the eye, the row's 48pt to the finger (session B, note 4).
      const hits = await p.$$eval(".m-ks .m-key", (els) => els.map((e) => {
        const a = getComputedStyle(e, "::after");
        return { key: e.dataset.key, w: e.getBoundingClientRect().width, h: parseFloat(a.height), drawn: e.getBoundingClientRect().height };
      }));
      for (const h of hits) {
        expect(h.drawn).toBe(38);
        expect(h.h).toBe(48);
        expect(h.w).toBeGreaterThanOrEqual(34);
      }
      await assertNames(p.locator(".m-kacc"));
      await assertNames(p.locator(".m-ses"));
      expect(await p.getAttribute(".m-ks", "aria-label")).toBe("Terminal keys");
      expect(await p.getAttribute(".m-ks", "role")).toBe("toolbar");
      await assertContrast(p, [".m-key[data-key='esc']", ".m-key[data-key='ctrl-c']", ".m-compose-field"]);
      await assertReducedTransparency(p, [".m-kacc .m-compose", ".m-kacc .m-keys", ".m-kacc .m-khide", ".m-ses-mini"]);
      // Same shapes and sizes under the setting: only the material changes.
      const solid = await box(ui, ".m-kacc .m-compose");
      await p.evaluate(() => delete document.documentElement.dataset.glass);
      const glass = await box(ui, ".m-kacc .m-compose");
      expect(solid).toEqual(glass);
      // Increase Contrast: the chips and the glass get an edge you can see.
      await withIncreaseContrast(p);
      const edges = await p.evaluate(() => ({
        chip: getComputedStyle(document.querySelector('.m-key[data-key="ctrl-c"]')).boxShadow,
        keys: getComputedStyle(document.querySelector(".m-kacc .m-keys")).boxShadow,
      }));
      expect(edges.chip).toMatch(/inset/);
      expect(edges.keys).toMatch(/1px/);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
