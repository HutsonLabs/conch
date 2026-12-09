// Copying out of a terminal through the real UI on harness.js's fake backend:
// a program's OSC 52 reaches the clipboard and says what it copied, a read
// request is refused, ⌘C on a selection toasts its first and last lines, and
// ⌥⌘-drag takes a rectangle (the vendored xterm's shouldColumnSelect patch).
// The text helpers are pinned by ui/test/copyText.test.js; this is the wiring.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath() && process.platform === "darwin";
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing, or not a Mac — skipping copy");

const T = 60_000;
const enc = (s) => [...new TextEncoder().encode(s)];
const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The harness origin isn't a secure context, so there is no async clipboard;
// this one records writes, and refuses them all with `refuse` (a browser
// that won't take a copy outside a gesture).
function fakeClipboard(refuse) {
  let text = "";
  // A click's own turn counts as a gesture; Chromium's userActivation would
  // still be live from boot's click, so it can't stand in.
  let inClick = false;
  addEventListener("click", () => {
    inClick = true;
    setTimeout(() => { inClick = false; });
  }, true);
  Object.defineProperty(navigator, "clipboard", { value: {
    writeText: async (t) => {
      if (refuse && !inClick) throw new DOMException("no gesture", "NotAllowedError");
      text = t;
    },
    readText: async () => text,
  } });
}

async function boot({ refuse = false } = {}) {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
  }, [fakeClipboard, refuse]);
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  // The xterm can be on the page before its first fit has told the shell a
  // size (a slow CI runner shows it); ui.cell measures from that resize.
  for (const end = Date.now() + 5000; !ui.backend.callsOf("pty_resize").length; await sleep(25))
    if (Date.now() > end) throw new Error("the UI never sent a pty_resize");
  const [a] = ui.backend.callsOf("pty_spawn").map((x) => x.termId);
  ui.out = (s) => ui.backend.emit(`pty://output/${a}`, { gen: 1, bytes: enc(s) });
  ui.clipboard = () => ui.page.evaluate(() => navigator.clipboard.readText());
  ui.toasts = () => ui.page.$$eval("#toasts .toast", (els) => els.map((e) => e.textContent));
  // Cell geometry from the last resize the UI sent the shell.
  ui.cell = async (col, row) => {
    const { cols, rows } = ui.backend.callsOf("pty_resize").at(-1);
    const r = await ui.page.$eval(".term-shell .xterm-screen", (e) => {
      const b = e.getBoundingClientRect();
      return { x: b.x, y: b.y, w: b.width, h: b.height };
    });
    return { x: r.x + (col + 0.5) * (r.w / cols), y: r.y + (row + 0.5) * (r.h / rows) };
  };
  await ui.page.click(".term-shell");
  return ui;
}

describe.skipIf(!ready)("terminal copy", () => {
  test("a program's OSC 52 lands on the clipboard and says what it was", async () => {
    const ui = await boot();
    try {
      ui.out(`\x1b]52;c;${b64("first line\nsecond — ✓\n")}\x07`);
      await ui.page.waitForFunction(() =>
        [...document.querySelectorAll("#toasts .toast")].some((t) => t.textContent.startsWith("The program copied")));
      expect(await ui.clipboard()).toBe("first line\nsecond — ✓\n");
      expect(await ui.toasts()).toContain("The program copied 2 lines: “first line” … “second — ✓”");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a browser that refuses the copy gets a toast to click instead", async () => {
    const ui = await boot({ refuse: true });
    try {
      ui.out(`\x1b]52;c;${b64("npm run build")}\x07`);
      const t = await ui.page.waitForSelector("#toasts .toast.info");
      expect(await t.textContent()).toBe("The program copied “npm run build” — click to put it on the clipboard");
      expect(await ui.clipboard()).toBe("");
      await t.click();
      await ui.page.waitForSelector("#toasts .toast.ok");
      expect(await ui.clipboard()).toBe("npm run build");
    } finally {
      await ui.close();
    }
  }, T);

  test("an OSC 52 read request gets no answer and changes nothing", async () => {
    const ui = await boot();
    try {
      ui.out(`\x1b]52;c;${b64("secret")}\x07`);
      await ui.page.waitForSelector("#toasts .toast.ok");
      await ui.page.$eval("#toasts .toast", (t) => t.click());
      const writes = ui.backend.callsOf("pty_write").length;
      ui.out("\x1b]52;c;?\x07");
      await sleep(300);
      expect(ui.backend.callsOf("pty_write").length).toBe(writes);
      expect(await ui.clipboard()).toBe("secret");
      expect(await ui.toasts()).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("⌘C on a selection copies it and shows how it starts and ends", async () => {
    const ui = await boot();
    try {
      ui.out("alpha one\r\nbravo two\r\ncharlie three\r\n");
      await sleep(200);
      const from = await ui.cell(0, 0);
      const to = await ui.cell(3, 2);
      await ui.page.mouse.move(from.x - 3, from.y);
      await ui.page.mouse.down();
      await ui.page.mouse.move(to.x + 3, to.y, { steps: 8 });
      await ui.page.mouse.up();
      await ui.page.keyboard.press("Meta+c");
      await ui.page.waitForSelector("#toasts .toast.ok");
      expect(await ui.clipboard()).toBe("alpha one\nbravo two\nchar");
      expect(await ui.toasts()).toContain("Copied 3 lines: “alpha one” … “char”");
    } finally {
      await ui.close();
    }
  }, T);

  test("⌥⌘-drag selects a rectangle, leaving a TUI's borders behind", async () => {
    const ui = await boot();
    try {
      ui.out("│ alpha │ one\r\n│ bravo │ two\r\n│ delta │ six\r\n");
      await sleep(200);
      const from = await ui.cell(2, 0);
      const to = await ui.cell(6, 2);
      await ui.page.keyboard.down("Alt");
      await ui.page.keyboard.down("Meta");
      await ui.page.mouse.move(from.x - 3, from.y);
      await ui.page.mouse.down();
      await ui.page.mouse.move(to.x + 3, to.y, { steps: 8 });
      await ui.page.mouse.up();
      await ui.page.keyboard.up("Meta");
      await ui.page.keyboard.up("Alt");
      await ui.page.keyboard.press("Meta+c");
      await ui.page.waitForSelector("#toasts .toast.ok");
      expect(await ui.clipboard()).toBe("alpha\nbravo\ndelta");
    } finally {
      await ui.close();
    }
  }, T);
});
