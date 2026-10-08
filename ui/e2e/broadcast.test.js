// Broadcast input (⌘⇧I), driven through the real terminal UI on harness.js's
// fake backend: three splits, one of them running an agent. The pure rules
// (targets, the agent default, the idle limit) are pinned by
// ui/test/broadcast.test.js; this is the wiring — keystrokes and a paste fan
// out as pty_writes to the targets and only them, xterm's own replies don't,
// ⌘-click toggles a pane, the paste dialog runs once and counts the shells,
// and the banner comes and goes. Nothing reaches a real shell.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const enc = (s) => [...new TextEncoder().encode(s)];

async function boot() {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    b.on("claude_complete", () => "<command>ls -la</command>\n<explain>Lists the directory.</explain>");
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
  // Bring the terminal up and split twice: three shells in one tab.
  const ids = () => ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  await ui.page.click(".term-split");
  await ui.page.keyboard.press("Meta+d");
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 2);
  await ui.page.keyboard.press("Meta+d");
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 3);
  const out = (id, s) => ui.backend.emit(`pty://output/${id}`, { gen: 1, bytes: enc(s) });
  const writes = () => ui.backend.callsOf("pty_write");
  return { ...ui, ids, out, writes };
}

const banner = (ui) => ui.page.evaluate(() => {
  const b = document.querySelector(".cast-banner");
  return b && !b.hidden ? b.querySelector(".cast-banner-text").textContent : null;
});
const classes = (ui) => ui.page.evaluate(() =>
  [...document.querySelectorAll(".term-tab.active .term-split")].map((h) =>
    h.classList.contains("cast-on") ? "on" : h.classList.contains("cast-off") ? "off" : "-"));

describe.skipIf(!ready)("broadcast input", () => {
  test("⌘⇧I fans typing out to the targets, leaves the agent out, ⌘-click and paste and Stop work", async () => {
    const ui = await boot();
    try {
      const [a, b, agent] = ui.ids();
      expect(ui.ids().length).toBe(3);
      // The third split is running Claude Code: its animated title says so.
      ui.out(agent, "\x1b]0;✳ Claude Code\x07");
      await new Promise((r) => setTimeout(r, 200));

      // Focus the first split and start broadcasting.
      await ui.page.click(".term-tab.active .term-split >> nth=0");
      await ui.page.keyboard.press("Meta+Shift+I");
      expect(await banner(ui)).toBe("Broadcasting to 2 of 3 panes");
      expect(await classes(ui)).toEqual(["on", "on", "off"]);
      expect(await ui.page.textContent(".cast-tag")).toBe("agent · excluded");

      // Typed keys go to both targets, never to the agent.
      const before = ui.writes().length;
      await ui.page.keyboard.type("y");
      await new Promise((r) => setTimeout(r, 200));
      const typed = ui.writes().slice(before);
      expect(typed.map((w) => w.termId).sort()).toEqual([a, b].sort());
      expect(typed.every((w) => w.data === "y")).toBe(true);

      // A device-attributes query is answered by xterm through onData: that
      // reply is for the asking pane's program only.
      const q = ui.writes().length;
      ui.out(a, "\x1b[c");
      await new Promise((r) => setTimeout(r, 300));
      const replies = ui.writes().slice(q);
      expect(replies.length).toBeGreaterThan(0);
      expect(replies.every((w) => w.termId === a)).toBe(true);

      // ⌘-click the agent pane in: 3 of 3, and focus stays put.
      await ui.page.click(".term-tab.active .term-split >> nth=2", { modifiers: ["Meta"] });
      expect(await banner(ui)).toBe("Broadcasting to 3 of 3 panes");
      expect(await classes(ui)).toEqual(["on", "on", "on"]);

      // A multi-line paste into non-bracketed shells: one dialog, counting 3.
      await ui.page.evaluate(() => {
        const dt = new DataTransfer();
        dt.setData("text/plain", "echo one\necho two");
        const host = document.querySelector(".term-tab.active .term-split.focused");
        host.querySelector("textarea").dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      await ui.page.waitForSelector(".paste-modal");
      expect(await ui.page.textContent(".paste-modal .modal-title")).toBe("Paste into 3 terminals?");
      const p = ui.writes().length;
      await ui.page.click(".paste-modal .modal-btn.primary");
      await new Promise((r) => setTimeout(r, 300));
      const pasted = ui.writes().slice(p);
      expect(pasted.map((w) => w.termId).sort()).toEqual([a, b, agent].sort());
      expect(pasted.every((w) => w.data === "echo one\recho two")).toBe(true);

      // Stop: banner down, outlines gone, typing stays in its pane.
      await ui.page.click(".cast-banner-stop");
      expect(await banner(ui)).toBe(null);
      expect(await classes(ui)).toEqual(["-", "-", "-"]);
      const s = ui.writes().length;
      await ui.page.keyboard.type("z");
      await new Promise((r) => setTimeout(r, 200));
      expect(ui.writes().slice(s).map((w) => w.termId)).toEqual([a]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  // The app's own writes made from inside a keydown — ↩ on the paste dialog,
  // ⌘I's Insert — must not read as typing: each receiver's paste used to fan
  // out again, so a 3-pane paste ran three times in every shell.
  test("a paste confirmed with ↩ lands once per pane, and ⌘I Insert only in the focused one", async () => {
    const ui = await boot();
    try {
      const [a, b, c] = ui.ids();
      await ui.page.click(".term-tab.active .term-split >> nth=0");
      await ui.page.keyboard.press("Meta+Shift+I");
      expect(await banner(ui)).toBe("Broadcasting to 3 of 3 panes");

      await ui.page.evaluate(() => {
        const dt = new DataTransfer();
        dt.setData("text/plain", "echo one\necho two");
        const host = document.querySelector(".term-tab.active .term-split.focused");
        host.querySelector("textarea").dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      });
      await ui.page.waitForSelector(".paste-modal");
      const p = ui.writes().length;
      await ui.page.keyboard.press("Enter");
      await new Promise((r) => setTimeout(r, 300));
      const pasted = ui.writes().slice(p);
      expect(pasted.map((w) => w.termId).sort()).toEqual([a, b, c].sort());
      expect(pasted.every((w) => w.data === "echo one\recho two")).toBe(true);

      // ⌘I → ↩ asks, ↩ on the empty field inserts: typed into the focused
      // shell alone, still broadcasting.
      await ui.page.keyboard.press("Meta+i");
      await ui.page.waitForSelector(".term-ask .ta-input");
      await ui.page.keyboard.type("list the files");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForFunction(() => !document.querySelector(".ta-out")?.hidden);
      const i = ui.writes().length;
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForFunction(() => !document.querySelector(".term-ask"));
      await new Promise((r) => setTimeout(r, 300));
      const inserted = ui.writes().slice(i);
      expect(inserted.map((w) => [w.termId, w.data])).toEqual([[a, "ls -la"]]);
      expect(await banner(ui)).toBe("Broadcasting to 3 of 3 panes");

      // And typing after it still fans out.
      const t = ui.writes().length;
      await ui.page.keyboard.type("x");
      await new Promise((r) => setTimeout(r, 200));
      expect(ui.writes().slice(t).map((w) => w.termId).sort()).toEqual([a, b, c].sort());
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a target that starts an agent drops out, and a new tab doesn't broadcast", async () => {
    const ui = await boot();
    try {
      const [, b] = ui.ids();
      await ui.page.click(".term-tab.active .term-split >> nth=0");
      await ui.page.keyboard.press("Meta+Shift+I");
      expect(await banner(ui)).toBe("Broadcasting to 3 of 3 panes");
      // `claude⏎` reached pane b and it put its title up.
      ui.out(b, "\x1b]2;⠂ Claude Code\x07");
      await ui.page.waitForFunction(() =>
        document.querySelector(".cast-banner-text")?.textContent === "Broadcasting to 2 of 3 panes");
      expect(await classes(ui)).toEqual(["on", "off", "on"]);
      // A fresh tab has no broadcast: banner down there, back on return.
      await ui.page.keyboard.press("Meta+t");
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-tab").length === 2);
      await new Promise((r) => setTimeout(r, 300));
      expect(await banner(ui)).toBe(null);
      await ui.page.keyboard.press("Control+Tab");
      await new Promise((r) => setTimeout(r, 200));
      expect(await banner(ui)).toBe("Broadcasting to 2 of 3 panes");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
