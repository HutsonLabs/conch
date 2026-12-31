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
});
