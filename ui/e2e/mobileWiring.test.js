// The phone's wiring to real agent data (slice D1), on the iPhone world
// (iphoneWorld.js) at `?mobile=1`: the world answers as real servers do —
// every holder in pane_list_remote, each screen by pane_capture_remote, the
// server's Claude Code by claude_state — and the phone turns that into a card
// for every agent on every server: other devices' panes (studio's own
// desktop's, the Mac's on box) and box's background Claude session. A card's
// ref opens it through the router's ctx: a pane attaches the way
// terminals.js watchShell attaches another device's shell; a paneless agent
// gets a new shell in its project on its server, running the user's own
// `mobile.agentsCommand`. ctx.sheet and ctx.menu are F6's.
//
// Nothing here approves, stops or deletes an agent (noAgentControl.test.js).
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";
import { connOf } from "./iphoneWorld.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const STUDIO = "hutson@studio:0";
const BOX = "dev@box.tail3c1e.ts.net:0";
const AGENTS_COMMAND = "claude agents --dangerously-skip-permissions";

/// The cards once every connected server's agents are in (studio's three,
/// box's three and its background session).
async function cardsIn(ui) {
  const read = () => ui.page.evaluate(async () => (await import("/src/agentStore.js")).agentCards().map((c) => ({
    key: c.session ?? c.claudeId, status: c.status, hostKey: c.hostKey, host: c.host, holder: c.holder, ref: c.ref,
    anchorId: c.anchorId, lastLine: c.lastLine, ended: c.ended ?? false, background: !!c.background, agent: c.agent,
  })));
  const until = Date.now() + 15_000;
  for (;;) {
    const cards = await read();
    if (cards.filter((c) => c.hostKey).length >= 7 || Date.now() > until) return cards;
    await new Promise((r) => setTimeout(r, 150));
  }
}

/// The router's ctx, as a view gets it: the Now view is wrapped to keep it,
/// then drawn again.
async function grabCtx(ui) {
  await ui.page.evaluate(async () => {
    const r = await import("/src/mobileRouter.js");
    const now = r.viewFor({ view: "now" });
    r.registerView("now", { ...now, render: (screen, route, ctx) => ((window.__ctx = ctx), now.render(screen, route, ctx)) });
  });
  await ui.page.click("#m-tab-projects");
  await ui.page.click("#m-tab-now");
  await ui.page.waitForFunction(() => !!window.__ctx);
}

const nav = (ui) => ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));

describe.skipIf(!ready)("every agent on every server, and opening any of them", () => {
  test("cards for other devices' panes and box's background Claude session, with their states, lines and refs; one listing per server per pass", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      const cards = await cardsIn(ui);
      const row = (c) => [c.key, c.status, c.hostKey, c.holder?.install ?? null, c.ended, c.ref];
      expect(cards.map(row)).toEqual([
        ["hut_sh_termhutwait", "waiting", STUDIO, null, false, `${STUDIO}/termhut/holder:hut_sh_termhutwait`],
        ["hut_sh_termhutwork", "working", STUDIO, null, false, `${STUDIO}/termhut/holder:hut_sh_termhutwork`],
        ["hut_sh_termhutdone", "idle", STUDIO, null, false, `${STUDIO}/termhut/holder:hut_sh_termhutdone`],
        ["hut_mac0001_sh_vtparsework", "working", BOX, "mac0001", false, `${BOX}/vtparse/holder:hut_mac0001_sh_vtparsework`],
        ["hut_mac0001_sh_hutserverended", "error", BOX, "mac0001", true, `${BOX}/hutserver/holder:hut_mac0001_sh_hutserverended`],
        ["hut_mac0001_sh_vtparsedone", "idle", BOX, "mac0001", false, `${BOX}/vtparse/holder:hut_mac0001_sh_vtparsedone`],
        ["hutserver-wait-session", "waiting", BOX, null, false, `${BOX}/hutserver/agent:hutserver-wait-session`],
      ]);
      // The panes are other devices'; the background session is box's,
      // named by the server and filed under its project.
      expect(cards.filter((c) => c.holder).every((c) => c.holder.mine === false)).toBe(true);
      const bg = cards.find((c) => c.background);
      expect([bg.host, bg.anchorId, bg.lastLine]).toEqual(["box", "hutserver", "Run cargo test -p hut-proto? (y/n)"]);
      expect(cards.find((c) => c.key === "hut_sh_termhutwork").lastLine).toBe("Reading ui/src/mobileNav.js");
      expect(cards.find((c) => c.key === "hut_mac0001_sh_vtparsework").agent).toBe("codex");

      // The cost of a pass: one listing per connected server (none for pi,
      // which is down), and one screen read per live agent pane — never the
      // plain shell's, never the ended pane's.
      const count = () => {
        const by = (cmd) => ui.backend.callsOf(cmd).map((a) => `${a.conn?.user}@${a.conn?.host}:${a.conn?.port ?? 0}`);
        const tally = (xs) => xs.reduce((m, k) => ((m[k] = (m[k] ?? 0) + 1), m), {});
        return { lists: tally(by("pane_list_remote")), reads: ui.backend.callsOf("pane_capture_remote").map((a) => a.session) };
      };
      const refresh = () => ui.page.evaluate(async () => (await import("/src/agentStore.js")).refreshAgentCards());
      await refresh();
      const before = count();
      await refresh();
      const after = count();
      expect(after.lists[STUDIO] - before.lists[STUDIO]).toBe(1);
      expect(after.lists[BOX] - before.lists[BOX]).toBe(1);
      expect(Object.keys(after.lists).some((k) => k.includes("pi."))).toBe(false);
      expect(after.reads.slice(before.reads.length).sort()).toEqual([
        "hut_mac0001_sh_vtparsedone", "hut_mac0001_sh_vtparsework", "hut_sh_termhutdone", "hut_sh_termhutwait", "hut_sh_termhutwork",
      ]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("openSession on another device's pane attaches it read-only, as watchShell does, and lands on its tab; again, the same tab", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      const cards = await cardsIn(ui);
      await grabCtx(ui);
      const ref = cards.find((c) => c.key === "hut_mac0001_sh_vtparsework").ref;
      await ui.page.evaluate((ref) => window.__ctx.openSession(ref), ref);
      await ui.page.waitForFunction(() => document.body.dataset.mview === "project" && !!document.querySelector(".term-shell .xterm"));
      const attach = ui.backend.callsOf("pty_spawn").filter((s) => s.session === "hut_mac0001_sh_vtparsework");
      expect(attach).toHaveLength(1);
      expect(attach[0]).toMatchObject({ watch: "ro", conn: connOf("box"), cwd: "/home/dev/code/vtparse" });
      const route = (await nav(ui)).route;
      expect(route.view).toBe("session");
      expect(route.ref).toMatch(new RegExp(`^${BOX.replace(/\./g, "\\.")}/vtparse/term:tab\\d+$`));
      expect((await ui.page.evaluate(() => document.body.dataset.mtab))).toBe("projects");
      // Opened again (from Now): the tab that shows it, no second attach.
      await ui.page.click(".m-nav .m-back");
      await ui.page.click(".m-nav .m-back");
      await ui.page.click("#m-tab-now");
      expect((await nav(ui)).route).toBeFalsy();
      await ui.page.evaluate((ref) => window.__ctx.openSession(ref), ref);
      await ui.page.waitForFunction((want) => JSON.parse(localStorage.getItem("hut.mobile.nav")).route?.ref === want, route.ref);
      expect(ui.backend.callsOf("pty_spawn").filter((s) => s.session === "hut_mac0001_sh_vtparsework")).toHaveLength(1);
      // Nothing was typed into it.
      expect(ui.backend.callsOf("pty_write").filter((w) => w.termId === attach[0].termId)).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("openSession on a paneless agent: a new shell in its project on its server, running the user's agents command", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      const cards = await cardsIn(ui);
      await grabCtx(ui);
      const ref = cards.find((c) => c.key === "hutserver-wait-session").ref;
      const spawned = ui.backend.callsOf("pty_spawn").length;
      await ui.page.evaluate((ref) => window.__ctx.openSession(ref), ref);
      await ui.page.waitForFunction(() => JSON.parse(localStorage.getItem("hut.mobile.nav")).route?.view === "session");
      const fresh = ui.backend.callsOf("pty_spawn").slice(spawned).filter((s) => s.cwd === "/home/dev/code/hut-server");
      expect(fresh.length).toBeGreaterThanOrEqual(1);
      const shell = fresh[fresh.length - 1];
      expect(shell).toMatchObject({ conn: connOf("box"), watch: null });
      const typed = ui.backend.callsOf("pty_write").filter((w) => w.termId === shell.termId).map((w) => w.data).join("");
      expect(typed).toBe(`${AGENTS_COMMAND}\r`);
      expect((await nav(ui)).route.ref).toMatch(new RegExp(`^${BOX.replace(/\./g, "\\.")}/hutserver/term:tab\\d+$`));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("ctx.sheet and ctx.menu are F6's sheet and menu, the menu's icons by their kit names; ctx.compose is still to come", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      await grabCtx(ui);
      await ui.page.evaluate(() => {
        window.__sheet = window.__ctx.sheet({ title: "Wired", content: "A sheet from a view" });
      });
      await ui.page.waitForSelector('.m-sheet[role="dialog"]');
      expect(await ui.page.textContent(".m-sheet .m-sheet-title")).toBe("Wired");
      await ui.page.evaluate(() => window.__sheet.dismiss());
      await ui.page.waitForFunction(() => !document.querySelector(".m-sheet"));
      await ui.page.evaluate(() => {
        window.__picked = null;
        const anchor = document.querySelector("#m-tab-now");
        window.__ctx.menu(anchor, [
          { label: "Select text", icon: "text-cursor", onSelect: () => (window.__picked = "select") },
          { label: "Copy screen", icon: "copy" },
          "-",
          { label: "Clear", icon: "xmark-circle" },
        ]);
      });
      await ui.page.waitForSelector('.m-menu[role="menu"]');
      expect(await ui.page.$$eval('.m-menu [role="menuitem"] .txt', (els) => els.map((e) => e.textContent))).toEqual(["Select text", "Copy screen", "Clear"]);
      expect(await ui.page.$$eval(".m-menu .ic svg", (els) => els.length)).toBe(3);
      expect(await ui.page.$(".m-menu .ic svg.ki-text-cursor")).not.toBeNull();
      expect(await ui.page.$(".m-menu .ic svg.ki-xmark-circle")).not.toBeNull();
      await ui.page.click('.m-menu [role="menuitem"]:has-text("Select text")');
      expect(await ui.page.evaluate(() => window.__picked)).toBe("select");
      expect(await ui.page.evaluate(() => {
        try {
          window.__ctx.compose("x");
          return "wired";
        } catch (e) {
          return String(e.message);
        }
      })).toMatch(/not wired yet/);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
