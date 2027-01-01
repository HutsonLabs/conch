// This Mac on the iPad app running on a Mac (ui/src/thisMacSheet.js), on the
// fake backend: Add server starts with it, the pasted line reaches the
// backend, a failure is said in the sheet, and once connected it is saved as
// one more server, without ssh_probe ever being asked.
//
// HUT_MOCKUP_SHOTS=1 also writes the sheet to .scratch/mockup-shots/.
import { test, expect, describe } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { browserPath, playwright } from "./harness.js";
import { bootIpad } from "./mobileFixture.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const COMMAND = "conch-server link ed25519:PRKMIzHQeFMCkmMzArnPV5PtPOJMbZPtqBQbhsZzZzE=";
const LINE = '{"key":"ed25519:AA","addresses":["127.0.0.1"],"port":7488,"cert":"AA"}';

describe.skipIf(!ready)("This Mac", () => {
  test("Add server links it from the pasted line and saves it", async () => {
    let linked = false;
    let probes = 0;
    const pasted = [];
    const ui = await bootIpad(pw, {
      extra: (b) => {
        b.on("this_mac", ({ identity }) => {
          if (identity) {
            pasted.push(identity);
            if (identity !== LINE) throw new Error("Paste the line conch-server printed.");
            linked = true;
          }
          return { available: true, linked, host: "this-mac.invalid", command: COMMAND };
        });
        b.on("ssh_probe", () => void probes++);
        b.on("ssh_realpath", () => "/Users/hutson");
      },
    });
    try {
      const open = () => ui.page.evaluate(async () => {
        const m = await import("./src/mobileServerSheet.js");
        window.__sheet = m.openServerSheet().then((c) => (window.__conn = c));
      });
      await open();
      await ui.page.waitForSelector(".m-this-mac");
      expect(await ui.page.textContent(".m-this-mac-cmd")).toBe(COMMAND);
      const go = ui.page.locator(".m-this-mac button.primary");
      expect(await go.isDisabled()).toBe(true);
      if (process.env.HUT_MOCKUP_SHOTS === "1") {
        const dir = join(import.meta.dir, "..", "..", ".scratch", "mockup-shots");
        mkdirSync(dir, { recursive: true });
        await ui.page.waitForTimeout(500);
        await ui.page.screenshot({ path: join(dir, "this-mac.app.png") });
      }

      await ui.page.fill(".m-this-mac textarea", "nonsense");
      await go.click();
      await ui.page.waitForSelector(".m-this-mac .m-note.bad");
      expect(await ui.page.textContent(".m-this-mac .m-note-detail")).toContain("Paste the line");

      await ui.page.fill(".m-this-mac textarea", LINE);
      await go.click();
      await ui.page.waitForSelector(".m-this-mac", { state: "detached" });
      await ui.page.waitForFunction(() => window.__conn);
      expect(await ui.page.evaluate(() => window.__conn.host)).toBe("this-mac.invalid");
      expect(pasted).toEqual(["nonsense", LINE]);
      const saved = (ui.backend.applied ?? []).filter((o) => o.op === "upsertServer").map((o) => o.server.host);
      expect(saved).toEqual(["this-mac.invalid"]);
      expect(probes).toBe(0);

      // Saved now: Add server is the ordinary form again.
      await open();
      await ui.page.waitForSelector('.modal.m-server-sheet[aria-label="New server"]');
    } finally {
      await ui.close();
    }
  }, T);

  test("on a Mac, a first launch is the Mac's welcome, and Open terminal sets This Mac up and starts a shell there", async () => {
    let linked = false;
    const ui = await bootIpad(pw, {
      mac: true,
      extra: (b) => {
        b.on("anchors_load", () => ({ rev: 0, anchors: [], activeAnchorId: null, servers: [], location: null }));
        b.on("this_mac", ({ identity }) => {
          if (identity) linked = true;
          return { available: true, linked, host: "this-mac.invalid", command: COMMAND };
        });
        b.on("ssh_realpath", () => "/Users/hutson");
        b.on("install_id", () => "ipadmac1");
        b.on("holders_probe_remote", () => null);
        b.on("pane_list_remote", () => "");
      },
    });
    try {
      const { page, backend } = ui;
      await page.waitForSelector("#start-screen .ss-title");
      expect(await page.textContent("#start-screen .ss-title")).toBe("Welcome to Conch");
      expect(await page.textContent("#status-server")).toContain("This Mac");
      expect(backend.callsOf("pty_spawn")).toEqual([]);

      // The server menu has it first, as the Mac app has its own.
      await page.click("#status-server");
      const rows = await page.$$eval("#server-menu .loc-row", (els) => els.map((e) => [e.querySelector(".loc-name").textContent, !!e.querySelector(".loc-mark")]));
      expect(rows).toEqual([["This Mac", true]]);
      expect(await page.textContent("#server-menu")).toContain("Set up This Mac…");
      expect(await page.$("#server-menu .loc-forget")).toBe(null);
      await page.keyboard.press("Escape");

      // Dismissing the setup opens nothing.
      await page.click('.ss-row:has-text("Open terminal")');
      await page.click('.m-this-mac button:has-text("Cancel")');
      await page.waitForSelector(".m-this-mac", { state: "detached" });
      expect(backend.callsOf("pty_spawn")).toEqual([]);

      await page.click('.ss-row:has-text("Open terminal")');
      await page.fill(".m-this-mac textarea", LINE);
      await page.click(".m-this-mac button.primary");
      await page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      await page.waitForTimeout(500);
      const spawned = backend.callsOf("pty_spawn");
      expect(spawned.map((s) => [s.conn?.host, s.cwd])).toEqual([["this-mac.invalid", null]]);

      // ⌘T opens another there, with nothing more to ask.
      await page.keyboard.press("Meta+t");
      await page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 2);
      expect(backend.callsOf("pty_spawn").every((s) => s.conn?.host === "this-mac.invalid")).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the command's answer connects it with nothing pasted, and a key that can't be read is said, then asked for again", async () => {
    let state = "nokey";
    const ui = await bootIpad(pw, {
      mac: true,
      extra: (b) => {
        b.on("anchors_load", () => ({ rev: 0, anchors: [], activeAnchorId: null, servers: [], location: null }));
        b.on("this_mac", () => {
          if (state === "nokey") throw "device key: Keychain read failed";
          return { available: true, linked: state === "linked", host: "this-mac.invalid", command: COMMAND };
        });
        b.on("ssh_realpath", () => "/Users/hutson");
      },
    });
    try {
      await ui.page.click('.ss-row:has-text("Open terminal")');
      await ui.page.waitForSelector('.m-this-mac-text:has-text("Keychain read failed")');
      expect(await ui.page.locator(".m-this-mac-cmd").isVisible()).toBe(false);
      state = "ready";
      await ui.page.waitForSelector(`.m-this-mac-cmd:has-text("conch-server link")`);
      state = "linked";
      await ui.page.waitForSelector(".m-this-mac", { state: "detached" });
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      expect(ui.backend.callsOf("this_mac").every((a) => !a.identity)).toBe(true);
      expect(ui.backend.callsOf("pty_spawn").map((s) => s.conn?.host)).toEqual(["this-mac.invalid"]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a server too old to update itself brings the setup back, and the command run again connects; a failed update is said", async () => {
    let status = { linked: true, outdated: true };
    const ui = await bootIpad(pw, {
      mac: true,
      extra: (b) => {
        b.on("anchors_load", () => ({ rev: 0, anchors: [], activeAnchorId: null, servers: [{ host: "this-mac.invalid" }], location: "local" }));
        b.on("this_mac", () => ({ available: true, host: "this-mac.invalid", command: COMMAND, ...status }));
        b.on("ssh_realpath", () => "/Users/hutson");
      },
    });
    try {
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      ui.backend.emit("this-mac://update", { state: "setup" });
      await ui.page.waitForSelector('.m-this-mac-text:has-text("too old")');
      expect(await ui.page.locator(".m-this-mac button.primary").isDisabled()).toBe(true);
      status = { linked: true, outdated: false, taken: true };
      await ui.page.waitForSelector(".m-this-mac", { state: "detached" });
      status = { linked: true, outdated: false };
      ui.backend.emit("this-mac://update", { state: "failed", error: "no network" });
      await ui.page.waitForFunction(() => document.body.textContent.includes("This Mac: no network"));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("on a Mac already set up, launch goes straight to a shell on it", async () => {
    const ui = await bootIpad(pw, {
      mac: true,
      extra: (b) => {
        b.on("anchors_load", () => ({ rev: 0, anchors: [], activeAnchorId: null, servers: [{ host: "this-mac.invalid" }], location: "local" }));
        b.on("this_mac", () => ({ available: true, linked: true, host: "this-mac.invalid", command: COMMAND }));
      },
    });
    try {
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      await ui.page.waitForTimeout(500);
      expect(ui.backend.callsOf("pty_spawn").map((s) => s.conn?.host)).toEqual(["this-mac.invalid"]);
      await ui.page.click("#status-server");
      expect(await ui.page.$$eval("#server-menu .loc-name", (els) => els.map((e) => e.textContent))).toEqual(["This Mac"]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Add another server goes on to the form", async () => {
    const ui = await bootIpad(pw, {
      extra: (b) => b.on("this_mac", () => ({ available: true, linked: false, host: "this-mac.invalid", command: COMMAND })),
    });
    try {
      await ui.page.evaluate(async () => {
        (await import("./src/mobileServerSheet.js")).openServerSheet();
      });
      await ui.page.click('.m-this-mac button:has-text("Add another server")');
      await ui.page.waitForSelector('.m-server-sheet[aria-label="New server"]');
    } finally {
      await ui.close();
    }
  }, T);

  test("on a Mac the empty part of the top row drags the window, and there is no keyboard row", async () => {
    const said = [];
    const ui = await bootIpad(pw, {
      mac: true,
      extra: (b) => {
        b.on("ios_window_controls", () => ({ cy: 26, right: 78 }));
        b.on("ios_window_drag_area", ({ on }) => void said.push(on));
      },
    });
    try {
      const at = (sel) => ui.page.evaluate((sel) => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, sel);
      const empty = await at("#titlebar .tb-sp");
      const button = await at("#sb-lead button");
      await ui.page.mouse.move(empty.x, empty.y);
      await ui.page.mouse.move(empty.x - 4, empty.y);
      await ui.page.waitForTimeout(50);
      expect(said).toEqual([true]);
      await ui.page.mouse.move(button.x, button.y);
      await ui.page.waitForTimeout(50);
      expect(said).toEqual([true, false]);
      // The sidebar's empty space is the same; a row in it isn't.
      const gap = await ui.page.evaluate(() => {
        const r = document.getElementById("tree-root").getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.bottom - 20 };
      });
      await ui.page.mouse.move(gap.x, gap.y);
      await ui.page.waitForTimeout(50);
      expect(said).toEqual([true, false, true]);
      const row = await at("#tree-root .tree-item");
      await ui.page.mouse.move(row.x, row.y);
      await ui.page.waitForTimeout(50);
      expect(said).toEqual([true, false, true, false]);
      // With a menu open the press is the page's, to close it.
      await ui.page.mouse.click(gap.x, gap.y, { button: "right" });
      await ui.page.waitForSelector("body > .tree-menu");
      await ui.page.mouse.move(gap.x + 2, gap.y + 30);
      await ui.page.waitForTimeout(50);
      expect(said.at(-1)).toBe(false);
      await ui.page.keyboard.press("Escape");
      expect(await ui.page.locator("#m-kacc").count()).toBe(0);
      // No status bar to clear, window controls measured or not (full screen).
      const sat = () => ui.page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--m-sat").trim());
      expect(await sat()).toBe("0px");
      await ui.page.evaluate(() => delete document.documentElement.dataset.wc);
      expect(await sat()).toBe("0px");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("on a Mac the sidebar and the top bar slide with one resize of the panels, and land where they belong", async () => {
    const ui = await bootIpad(pw, { mac: true, extra: (b) => b.on("ios_window_controls", () => ({ cy: 26, right: 78 })) });
    try {
      await ui.page.waitForSelector("#tree-root .tree-item");
      const toggle = (id) => ui.page.evaluate(async (id) => {
        const panes = document.getElementById("panes");
        const sizes = [];
        const ro = new ResizeObserver(() => sizes.push(`${panes.offsetWidth}x${panes.offsetHeight}`));
        ro.observe(panes);
        await new Promise((r) => setTimeout(r, 100));
        sizes.length = 0; // its first report is the size as it was
        document.getElementById(id).click();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const moving = panes.getAnimations().length;
        await new Promise((r) => setTimeout(r, 700));
        ro.disconnect();
        const r = panes.getBoundingClientRect();
        return { sizes: sizes.length, moving, style: panes.getAttribute("style") ?? "", left: r.left, top: r.top, right: r.right, w: innerWidth };
      }, id);
      const open = await ui.page.evaluate(() => document.getElementById("panes").getBoundingClientRect().left);
      const shut = await toggle("files-toggle");
      expect(shut).toMatchObject({ sizes: 1, moving: 1 });
      expect(shut.left).toBeLessThan(open);
      const back = await toggle("files-toggle");
      expect(back).toMatchObject({ sizes: 1, moving: 1, left: open });
      expect(back.right).toBeLessThanOrEqual(back.w);
      expect(back.style).not.toMatch(/right: ?-|bottom: ?-/);
      const unpinned = await toggle("tb-pin");
      expect(unpinned).toMatchObject({ sizes: 1, moving: 1 });
      expect(unpinned.top).toBeLessThan(back.top);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
