// The phone's wiring to real agent data (slice D1), on the iPhone world
// (iphoneWorld.js) at `?mobile=1`: the world answers as real servers do —
// every holder in pane_list_remote, each screen by pane_capture_remote, the
// server's Claude Code by claude_state — and the phone turns that into a card
// for every agent on every server: other devices' panes (studio's own
// desktop's, the Mac's on box) and box's background Claude session. A card's
// ref opens it through the router's ctx: a pane attaches the way
// terminals.js watchShell attaches another device's shell, read-write on the
// phone (a waiting agent is answered right there); a paneless agent gets a
// new shell in its project on its server, running the user's own
// `mobile.agentsCommand`. ctx.sheet and ctx.menu are F6's, ctx.compose
// SES3's. The desktop, on the same world, shows none of those new cards.
//
// Nothing here approves, stops or deletes an agent (noAgentControl.test.js).
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";
import { connOf, installWorld } from "./iphoneWorld.js";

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

/// The desktop on the same world: the Mac's own window (no `?mobile`), its
/// servers connected, the install id another device's (none of the world's
/// panes is its own).
async function bootDesktop() {
  let built = null;
  const ui = await openUi(pw, (b) => {
    built = installWorld(b);
    b.on("font_families", () => []);
    b.on("anchors_apply", () => null);
    b.on("pty_spawn", () => 1);
    b.on("install_id", () => "laptop1");
    // The Mac's own shells: none running.
    b.on("pane_sessions", () => []);
    b.on("pane_list", () => "");
  });
  // Each server's state once the page listens (as each server's session
  // reports it once the app has tried it).
  const until = Date.now() + 10_000;
  for (;;) {
    for (const s of built.servers) ui.backend.emit("remote://state", { conn: s.conn, state: s.state, error: s.error ?? null });
    const up = await ui.page.evaluate(async (conns) => {
      const { remoteStatus } = await import("/src/remoteUi.js");
      return conns.filter((c) => remoteStatus.get(c)?.state === "connected").length;
    }, built.servers.map((s) => s.conn)).catch(() => 0);
    if (up >= 2 || Date.now() > until) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return ui;
}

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
      // Now's quotes, off the panes' real screens: the waiting one's, and
      // the ended one's (its screen read once, kept).
      expect(cards.find((c) => c.key === "hut_sh_termhutwait").lastLine).toBe("Allow edit to src/lib.rs?");
      expect(cards.find((c) => c.key === "hut_mac0001_sh_hutserverended").lastLine).toBe("Opened PR #212: wake holders on SSH reconnect");
      expect(cards.find((c) => c.key === "hut_mac0001_sh_vtparsework").agent).toBe("codex");

      // The cost of a pass: one listing per connected server (none for pi,
      // which is down), and one screen read per live agent pane — never the
      // plain shell's, and the ended pane's not again (it was read once).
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

  test("the desktop is unchanged: no other device's pane and no server's background session among its cards; the phone has both", async () => {
    const read = (ui) => ui.page.evaluate(async () => {
      const s = await import("/src/agentStore.js");
      await s.refreshAgentCards();
      await s.refreshAgentCards();
      return s.agentCards().map((c) => ({ id: c.id, holder: c.holder ?? null, background: !!c.background, hostKey: c.hostKey }));
    });
    const desk = await bootDesktop();
    try {
      await desk.page.waitForFunction(() => !document.documentElement.classList.contains("mobile"));
      const until = Date.now() + 10_000;
      // The pass reached both connected servers (their detached agents are
      // read, as before)…
      while (Date.now() < until) {
        await read(desk);
        const asked = desk.backend.callsOf("agents_list").map((a) => a.conn?.host);
        if (asked.includes("studio") && asked.includes("box.tail3c1e.ts.net")) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(desk.backend.callsOf("agents_list").map((a) => a.conn?.host)).toEqual(expect.arrayContaining(["studio", "box.tail3c1e.ts.net"]));
      // …but shows neither another device's panes nor box's background session.
      const cards = await read(desk);
      expect(cards.filter((c) => c.holder?.mine === false)).toEqual([]);
      expect(cards.filter((c) => c.background && c.hostKey)).toEqual([]);
      // Nor lists every holder on a server it opened no shell on.
      expect(desk.backend.callsOf("pane_list_remote")).toEqual([]);
      expect(desk.errors).toEqual([]);
    } finally {
      await desk.close();
    }
    const phone = await bootPhone(pw, { world: "iphone" });
    try {
      const cards = await cardsIn(phone);
      expect(cards.filter((c) => c.holder?.mine === false).length).toBe(6);
      expect(cards.filter((c) => c.background && c.hostKey).map((c) => c.key)).toEqual(["hutserver-wait-session"]);
    } finally {
      await phone.close();
    }
  }, T);

  test("openSession on another device's pane attaches it read-write (answered from the phone, no Allow typing step) and lands on its tab; again, the same tab", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      const cards = await cardsIn(ui);
      await grabCtx(ui);
      const ref = cards.find((c) => c.key === "hut_mac0001_sh_vtparsework").ref;
      await ui.page.evaluate((ref) => window.__ctx.openSession(ref), ref);
      await ui.page.waitForFunction(() => document.body.dataset.mview === "session" && !!document.querySelector(".term-shell .xterm"));
      const attach = ui.backend.callsOf("pty_spawn").filter((s) => s.session === "hut_mac0001_sh_vtparsework");
      expect(attach).toHaveLength(1);
      expect(attach[0]).toMatchObject({ watch: "rw", conn: connOf("box"), cwd: "/home/dev/code/vtparse" });
      const route = (await nav(ui)).route;
      expect(route.view).toBe("session");
      expect(route.ref).toMatch(new RegExp(`^${BOX.replace(/\./g, "\\.")}/vtparse/term:tab\\d+$`));
      expect((await ui.page.evaluate(() => document.body.dataset.mtab))).toBe("projects");
      // Opened again (from Now): the tab that shows it, no second attach.
      await ui.page.click(".m-ses-back");
      await ui.page.click(".m-nav .m-back");
      await ui.page.click("#m-tab-now");
      expect((await nav(ui)).route).toBeFalsy();
      await ui.page.evaluate((ref) => window.__ctx.openSession(ref), ref);
      await ui.page.waitForFunction((want) => JSON.parse(localStorage.getItem("hut.mobile.nav")).route?.ref === want, route.ref);
      expect(ui.backend.callsOf("pty_spawn").filter((s) => s.session === "hut_mac0001_sh_vtparsework")).toHaveLength(1);
      // Nothing was typed into it by opening it.
      const wrote = () => ui.backend.callsOf("pty_write").filter((w) => w.termId === attach[0].termId).map((w) => w.data).join("");
      expect(wrote()).toBe("");
      // What you type reaches the agent's pane.
      await ui.page.evaluate(async () => (await import("/src/mobileTyping.js")).showKeyboard());
      await ui.page.waitForFunction(() => document.activeElement?.matches?.(".xterm-helper-textarea"));
      await ui.page.keyboard.type("1");
      const until = Date.now() + 3000;
      while (!wrote() && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      expect(wrote()).toBe("1");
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
      const fresh = ui.backend.callsOf("pty_spawn").slice(spawned).filter((s) => s.cwd === "/home/dev/code/conch-server");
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

  test("ctx.sheet and ctx.menu are F6's sheet and menu, the menu's icons by their kit names", async () => {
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
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("ctx.compose(prefill) is SES3's compose: the line opens over the terminal in front with the prefill, and Return sends it there", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      const cards = await cardsIn(ui);
      await grabCtx(ui);
      await ui.page.evaluate((ref) => window.__ctx.openSession(ref), cards.find((c) => c.key === "hut_sh_termhutwork").ref);
      await ui.page.waitForFunction(() => document.body.dataset.mview === "session" && !!document.querySelector(".term-shell .xterm"));
      const term = ui.backend.callsOf("pty_spawn").find((s) => s.session === "hut_sh_termhutwork").termId;
      const wrote = () => ui.backend.callsOf("pty_write").filter((w) => w.termId === term).map((w) => w.data).join("");
      await ui.page.evaluate(() => window.__ctx.compose("ui/src/keyRow.js:12 "));
      await ui.page.waitForSelector(".m-compose:not([hidden])");
      expect(await ui.page.inputValue(".m-compose-field")).toBe("ui/src/keyRow.js:12 ");
      // Nothing is sent until Return.
      expect(wrote()).toBe("");
      await ui.page.focus(".m-compose-field");
      await ui.page.keyboard.press("End");
      await ui.page.keyboard.type("why?");
      await ui.page.keyboard.press("Enter");
      const until = Date.now() + 3000;
      while (!wrote().endsWith("\r") && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      expect(wrote()).toContain("ui/src/keyRow.js:12 why?");
      expect(wrote().endsWith("\r")).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
