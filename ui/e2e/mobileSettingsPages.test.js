// Settings' pushed pages (ui/src/mobileSettingsServer.js, mobileDeviceKey.js
// over mobileSettingsServerModel.js; design/iphone/settings.html A's pushes,
// in settings A/B's grouped list as neither is drawn), on the fake backend
// with the iPhone world at 390×844. Pinned: Settings › studio says its state
// in F3's word (Connected, never SSH), its address, its projects (a tap
// pushes the project) and the server's ⋯ as Projects has it (Add project,
// Edit server, Install key, Forget server); pi says Disconnected, why, and
// Reconnect, with no project rows (Q14); Settings › This iPhone's key shows
// the key, its fingerprint and what it's for, Copy copies the public half,
// and a key is made once (ssh_keygen); neither page has the tab bar
// (settings B, note 1); 44pt targets, names, Reduce Motion, Reduce
// Transparency and contrast, dark and light.
//
// The pure parts are pinned in ui/test/mobileSettingsServerModel.test.js.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, KEY } from "./mobileFixture.js";
import { connOf } from "./iphoneWorld.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast, withIncreaseContrast,
} from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));
const view = (ui) => ui.page.evaluate(() => ({ tab: document.body.dataset.mtab, view: document.body.dataset.mview }));
const ROW = (id) => `.m-srow[data-row="${id}"]`;

async function openSettings(opts = {}) {
  const ui = await bootPhone(pw, { world: "iphone", ...opts });
  await ui.page.addStyleTag({ content: "html.mobile { --m-sat: 59px; --m-sab: 34px; }" });
  await ui.page.click("#m-tab-settings");
  await ui.page.waitForSelector(".m-settings .m-srow[data-server]");
  return ui;
}

async function openServer(ui, name) {
  await ui.page.click(`.m-srow[data-server]:has(.m-srow-title:text-is("${name}"))`);
  await ui.page.waitForSelector(".m-sserver .m-sset");
}

describe.skipIf(!ready)("Settings › a server, Settings › This iPhone's key", () => {
  test("studio: Connected, its address, its projects; no tab bar; a project's tap pushes it, Back comes back", async () => {
    const ui = await openSettings();
    try {
      await openServer(ui, "studio");
      expect(await view(ui)).toEqual({ tab: "settings", view: "settingsServer" });
      expect(await ui.page.textContent(".m-ltitle")).toBe("studio");
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Settings");
      // Pushed into Settings: the list gets the screen (settings B, note 1).
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false);
      expect(await ui.page.isVisible(".m-tacc")).toBe(false);
      // F3's word, as shape + word; hut-server's connection, never "SSH".
      expect(await ui.page.textContent(`${ROW("state")} .m-state`)).toBe("Connected");
      expect(await ui.page.getAttribute(`${ROW("state")} .m-glyph`, "class")).toBe("m-glyph ok");
      expect(await ui.page.getAttribute(ROW("state"), "aria-label")).toBe("Status, Connected");
      expect(await ui.page.textContent(`${ROW("address")} .m-sval`)).toBe("hutson@studio");
      expect(await ui.page.textContent(".m-sserver")).not.toMatch(/\bSSH\b/);
      expect(await ui.page.locator(ROW("connect")).count()).toBe(0);
      // Its projects, with their branches.
      expect(await texts(ui, ".m-sset-head")).toEqual(["Projects"]);
      expect(await texts(ui, ".m-srow[data-project] .m-srow-title")).toEqual(["term.hut", "hut-docs", "dotfiles"]);
      await ui.page.waitForFunction(() => document.querySelector('.m-srow[data-project="termhut"] .m-saddr')?.textContent === "ios-now");
      expect(await ui.page.getAttribute('.m-srow[data-project="termhut"]', "aria-label")).toBe("term.hut, branch ios-now");
      // A tap pushes the project, onto Settings' stack.
      await ui.page.click('.m-srow[data-project="termhut"]');
      await ui.page.waitForFunction(() => document.body.dataset.mview === "project");
      expect(await view(ui)).toEqual({ tab: "settings", view: "project" });
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to studio");
      await ui.page.click(".m-nav .m-back");
      await ui.page.waitForSelector(".m-sserver");
      expect(await ui.page.textContent(".m-ltitle")).toBe("studio");
      await ui.page.click(".m-nav .m-back");
      expect(await ui.page.textContent(".m-ltitle")).toBe("Settings");
      expect(await ui.page.isVisible(".m-tabbar")).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the server's ⋯ is Projects': Add project, Edit server, Install key, Forget server", async () => {
    const ui = await openSettings();
    try {
      await openServer(ui, "studio");
      const more = '.m-nav [aria-label="studio: server actions"]';
      expect(await ui.page.getAttribute(more, "aria-haspopup")).toBe("menu");
      await ui.page.click(more);
      await ui.page.waitForSelector('.m-menu[role="menu"]');
      expect(await ui.page.getAttribute('.m-menu[role="menu"]', "aria-label")).toBe("studio: server actions");
      expect(await texts(ui, '.m-menu [role="menuitem"]')).toEqual(["Add project", "Edit server", "Install key", "Forget server"]);
      // Install key asks for the password once, in a sheet.
      await ui.page.click('.m-menu [role="menuitem"]:has-text("Install key")');
      await ui.page.waitForSelector('.m-sheet input[type="password"]');
      expect(await ui.page.getAttribute('.m-sheet input[type="password"]', "aria-label")).toBe("Password for studio");
      await ui.page.fill('.m-sheet input[type="password"]', "hunter2");
      await ui.page.click('.m-sheet button[aria-label="Install"]');
      await ui.page.waitForFunction(() => !document.querySelector('.m-sheet input[type="password"]'));
      await sleep(200);
      const installs = ui.backend.callsOf("ssh_install_key");
      expect([installs.length, installs[0].conn.host, installs[0].password]).toEqual([1, "studio", "hunter2"]);
      // Edit server: ADD1's sheet, for this server.
      await ui.page.click(more);
      await ui.page.click('.m-menu [role="menuitem"]:has-text("Edit server")');
      await ui.page.waitForSelector(".m-sheet.m-add-server");
      // Nothing here answers, stops or removes an agent.
      const labels = await ui.page.$$eval(".m-screen button, .m-nav-right button", (els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent));
      for (const l of labels) expect(l).not.toMatch(/approve|stop agent|kill|delete agent/i);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Forget server, confirmed, takes the page back to Settings without it", async () => {
    const ui = await openSettings();
    try {
      await openServer(ui, "box");
      await ui.page.click('.m-nav [aria-label="box: server actions"]');
      await ui.page.click('.m-menu [role="menuitem"]:has-text("Forget server")');
      await ui.page.click(".confirm-modal .modal-btn.primary");
      await ui.page.waitForFunction(() => document.body.dataset.mview === "settings");
      expect(await texts(ui, ".m-srow[data-server] .m-srow-title")).toEqual(["studio", "pi"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("pi: Disconnected, why and the likely fix, Reconnect; no project rows (Q14)", async () => {
    const ui = await openSettings();
    try {
      await openServer(ui, "pi");
      expect(await ui.page.textContent(`${ROW("state")} .m-state`)).toBe("Disconnected");
      expect(await ui.page.getAttribute(`${ROW("state")} .m-glyph`, "class")).toBe("m-glyph error");
      expect(await ui.page.textContent(`${ROW("address")} .m-sval`)).toBe("hutson@pi.tail3c1e.ts.net");
      expect(await ui.page.textContent(`${ROW("error")} .m-srow-title`)).toBe("Can't reach pi");
      expect(await ui.page.textContent(".m-sserr-why")).toBe("pi.tail3c1e.ts.net:22 timed out after 10 s");
      expect(await ui.page.textContent(".m-sserr-hint")).toBe("Is Tailscale on?");
      expect(await ui.page.textContent(`${ROW("connect")} .m-srow-title`)).toBe("Reconnect");
      expect(await ui.page.getAttribute(ROW("connect"), "aria-label")).toBe("Reconnect pi");
      expect(await ui.page.locator(".m-srow[data-project]").count()).toBe(0);
      expect(await ui.page.textContent('.m-sset[data-group="projects"] .m-sset-foot')).toBe("Its projects show once pi is back.");
      // Reconnect runs the connect check (ADD1's sheet, probing first).
      await ui.page.click(ROW("connect"));
      await ui.page.waitForSelector(".m-sheet.m-add-server");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("This iPhone's key: made once on first use, the type, fingerprint and public half; Copy copies it; no tab bar", async () => {
    let made = false;
    const ui = await openSettings({
      extra: (b) => {
        b.on("ssh_pubkey", () => {
          if (!made) throw "could not read the public key";
          return KEY;
        });
        b.on("ssh_keygen", () => {
          made = true;
          return "~/.ssh/id_ed25519";
        });
      },
    });
    try {
      await ui.page.evaluate(() => {
        window.__copied = [];
        // A plain-http page has no navigator.clipboard: stand one in.
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => void window.__copied.push(t) } });
        // Nor WebCrypto (the app's tauri:// origin has it): a digest of zeros.
        Object.defineProperty(crypto, "subtle", { configurable: true, value: { digest: async () => new Uint8Array(32).buffer } });
      });
      await ui.page.click('[data-row="deviceKey"]');
      expect(await view(ui)).toEqual({ tab: "settings", view: "deviceKey" });
      expect(await ui.page.textContent(".m-ltitle")).toBe("iPhone's key");
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Settings");
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false);
      expect(await ui.page.isVisible(".m-tacc")).toBe(false);
      await ui.page.waitForFunction(() => document.querySelector(".m-pubkey")?.textContent.startsWith("ssh-ed25519"));
      expect(await ui.page.textContent(".m-pubkey")).toBe(KEY.trim());
      expect(await ui.page.textContent(`${ROW("type")} .m-sval`)).toBe("ED25519");
      expect(await ui.page.textContent(`${ROW("fingerprint")} .m-sval`)).toBe(`SHA256:${"A".repeat(43)}`);
      expect(await texts(ui, ".m-skey .m-sset-head")).toEqual(["Public key", "Install with a password, once"]);
      expect(await ui.page.textContent('.m-sset[data-group="key"] .m-sset-foot')).toMatch(/^This iPhone signs in to your servers with this key\./);
      expect(await texts(ui, ".m-skey .m-srow[data-server] .m-srow-title")).toEqual(["studio", "box", "pi"]);
      // Made here, once.
      expect(ui.backend.callsOf("ssh_keygen").length).toBe(1);
      // Copy: the public half, on the clipboard.
      expect(await texts(ui, ".m-srow.add .m-srow-title")).toEqual(["Copy", "Share"]);
      await ui.page.click(ROW("copy"));
      await ui.page.waitForFunction(() => window.__copied.length === 1);
      expect(await ui.page.evaluate(() => window.__copied[0])).toBe(KEY.trim());
      // Back and in again: the key is read once, not made again.
      await ui.page.click(".m-nav .m-back");
      await ui.page.click('[data-row="deviceKey"]');
      await ui.page.waitForFunction(() => document.querySelector(".m-pubkey")?.textContent.startsWith("ssh-ed25519"));
      expect(ui.backend.callsOf("ssh_keygen").length).toBe(1);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility: 44pt targets, every control named, Reduce Motion, Reduce Transparency, contrast dark and light", async () => {
    const ui = await openSettings();
    try {
      // A server's page.
      await openServer(ui, "pi");
      await assertTargets(ui.page, ".m-screen");
      await assertTargets(ui.page, ".m-nav");
      await assertNames(ui.page.locator(".m-screen"));
      await assertNames(ui.page.locator(".m-nav"));
      const sel = [".m-sset-head", ".m-sset-foot", ".m-srow-title", ".m-srow-trail .m-state", ".m-sval", ".m-sserr-why", ".m-sserr-hint"];
      await assertContrast(ui.page, sel);
      await withIncreaseContrast(ui.page, () => assertContrast(ui.page, sel));
      await assertReducedTransparency(ui.page, [".m-nav .m-back", ".m-nav-right .m-gc"]);
      // Connecting's ring stands still under Reduce Motion, and says so as a status.
      ui.backend.emit("remote://state", { conn: connOf("pi"), state: "connecting" });
      await ui.page.waitForSelector(`${ROW("state")} .m-glyph.working`);
      expect(await ui.page.getAttribute(ROW("state"), "role")).toBe("status");
      await assertReducedMotion(ui.page, [`${ROW("state")} .m-glyph.working`]);
      await ui.page.emulateMedia({ reducedMotion: null });
      // studio's page, with projects.
      await ui.page.click(".m-nav .m-back");
      await openServer(ui, "studio");
      await assertTargets(ui.page, ".m-screen");
      await assertNames(ui.page.locator(".m-screen"));
      const snap = await ui.page.locator('.m-sset[data-group="projects"]').ariaSnapshot();
      expect(snap).toContain('button "term.hut, branch');
      await assertContrast(ui.page, [".m-srow-title", ".m-srow-trail .m-state", ".m-sval", ".m-saddr"]);
      // The key's page.
      await ui.page.click(".m-nav .m-back");
      await ui.page.click('[data-row="deviceKey"]');
      await ui.page.waitForFunction(() => document.querySelector(".m-pubkey")?.textContent.startsWith("ssh-ed25519"));
      await assertTargets(ui.page, ".m-screen");
      await assertNames(ui.page.locator(".m-screen"));
      const ksel = [".m-sset-head", ".m-sset-foot", ".m-srow-title", ".m-sval", ".m-pubkey", ".m-saddr"];
      await assertContrast(ui.page, ksel);
      await withIncreaseContrast(ui.page, () => assertContrast(ui.page, ksel));
      await assertReducedTransparency(ui.page, [".m-nav .m-back"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
