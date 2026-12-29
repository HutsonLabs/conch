// Claude Code's mods on touch (mobileMods.js, claudeModsBar.js), on harness.js's
// fake backend. The phone: a button under ⋯ on a Claude session's screen, its
// sheet with Chat / Terminal and the cards, a held edit answered there, and
// the terminal given its mods back when the screen goes. The iPad: the Mac's
// button, column of cards and chat switch.
import { test, expect, describe } from "bun:test";
import { mkdirSync } from "fs";
import { DemoChat } from "../../design/app/chat.ts";
import { browserPath, playwright } from "./harness.js";
import { bootIpad, bootPhone, phoneInsets } from "./mobileFixture.js";
import { assertNames, assertTargets } from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");
const T = 60_000;
const SHOTS = process.env.HUT_SHOTS;
const shot = async (page, name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

const NAMES = ["conch-status-bridge", "conch-cache-keeper", "conch-collision-guard", "conch-touch-map", "conch-chat", "conch-subagents", "conch-quiet", "conch-process-dock"];
const held = { path: "ui/src/main.js", by: "bear", session: "s2", tool: "Edit", mins: 4, stat: "+2 −1", diff: ["+one", "-two"], inTerminal: false };

/// The mods in pane `term()`, reporting as conch-server passes them on.
function mods(term) {
  let ui = null, pending = null;
  const typed = [];
  const off = new Set();
  const list = () => ({
    claude: { installed: true, version: "2.1.358" }, dir: "", bundled: true, reload: false, error: null,
    mods: NAMES.map((name) => ({ name, title: name, description: "What it does.", defaultEnabled: true, enabled: !off.has(name), installed: true })),
  });
  const emit = () => ui && term() && ui.backend.emit(`pty://mods/${term()}`, {
    gen: 1, now: Date.now(), mods: [
      { id: "conch-status-bridge", state: "working", tool: "Bash", detail: "bun test", title: "Fix the minimap", since: Date.now() - 9000, turns: 3, inTurn: true, turnAt: Date.now() - 9000, model: "claude-opus-5-6", version: "2.1.358" },
      { id: "conch-cache-keeper", ctx: { usedK: 80, windowK: 400 }, limits: [{ label: "Weekly", kind: "seven_day", pct: 31, resets: "Fri 9:00" }], cache: { coldAt: Date.now() + 1800_000, ttl: 3600 } },
      { id: "conch-collision-guard", pending, last: null },
      { id: "conch-touch-map", base: "/home/me/site", total: 1, files: [{ path: "ui/src/main.js", kinds: ["edited"], at: Date.now(), count: 1 }] },
      { id: "conch-subagents", problem: null, transcript: null, agents: [{ id: "a1", description: "Look for other unclamped rows", type: "Explore", status: "running",
        startedAt: Date.now() - 65_000, tokens: 12_400, task: "Search ui/src.", steps: [{ at: Date.now(), label: "Read: ui/src/scrollbar.js" }], calls: 4, files: [], lastAt: Date.now() }] },
      { id: "conch-quiet", line: "~/code/site main" },
      { id: "conch-process-dock", log: null, procs: [{ id: "dev", cmd: "bun run dev", port: 5173, pid: 4, status: "ready", since: Date.now() - 754_000 }] },
      { id: "conch-chat", ...chat.report() },
    ],
  });
  const chat = new DemoChat(() => emit(), (ms) => new Promise((r) => setTimeout(r, ms / 4)));
  return {
    typed, chat, emit,
    hold(p) {
      pending = p;
      emit();
    },
    on(u) {
      ui = u;
      emit();
    },
    extra(b) {
      b.on("claude_mods_list", list);
      b.on("claude_mods_set", ({ name, enabled }) => {
        enabled ? off.delete(name) : off.add(name);
        return list();
      });
      b.on("pty_write", ({ data }) => {
        typed.push(data);
        chat.typed(data);
        return null;
      });
      b.on("claude_mod_action", ({ mod, action, target }) => {
        if (mod === "conch-chat") return chat.act(action, target ?? "");
        if (mod === "conch-collision-guard") queueMicrotask(() => (pending = null, emit()));
        return true;
      });
    },
  };
}
const shows = (ui) => ui.backend.callsOf("claude_mods_shown").at(-1)?.mods;

async function phone() {
  let ui = null;
  const m = mods(() => ui?.ids()[0]);
  const last = { view: "session", id: "termhut/term:tab1", ref: "hutson@studio:0/termhut/term:tab1" };
  ui = await bootPhone(pw, {
    world: "iphone", extra: m.extra,
    init: [(nav) => localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), { v: 2, tab: "now", route: null, last }],
  });
  await phoneInsets(ui.page);
  await ui.page.click(".m-tacc");
  await ui.page.waitForSelector(".term-shell .xterm");
  await ui.page.waitForSelector(".m-ses-title");
  ui.out(ui.ids()[0], "\x1b]0;✳ Claude Code\x07\x1b[?2004h⏺ Working on the minimap\r\n");
  return { ...ui, m };
}

describe.skipIf(!ready)("the mods on a phone", () => {
  test("a button under ⋯ opens the cards; there is none without mods, and none count as shown when the screen goes", async () => {
    const ui = await phone();
    try {
      const p = ui.page;
      expect(await p.isVisible(".m-ses-mods")).toBe(false);
      ui.m.on(ui);
      await p.waitForSelector(".m-ses-mods:not([hidden])");
      const [more, mine] = await Promise.all([".m-ses-more", ".m-ses-mods"].map((s) => p.locator(s).boundingBox()));
      expect([mine.width, mine.height, mine.x]).toEqual([44, 44, more.x]);
      expect(mine.y).toBeGreaterThanOrEqual(more.y + more.height);
      expect(await p.getAttribute(".m-ses-mods", "data-tone")).toBe("working");
      expect(await p.getAttribute(".m-ses-mods", "aria-label")).toContain("Working");
      await p.waitForFunction(() => true);
      expect(shows(ui)).toEqual(["conch-status-bridge", "conch-cache-keeper", "conch-collision-guard", "conch-touch-map", "conch-process-dock"]);
      await shot(p, "phone-button");
      await p.click(".m-ses-mods");
      await p.waitForSelector(".m-mods .mods-card[data-card=claude]");
      expect(await p.locator(".m-mods .mods-card").evaluateAll((l) => l.map((c) => c.dataset.card))).toEqual(["claude", "agents", "running", "changes"]);
      // The terminal's own lines go only while the sheet says them.
      for (let i = 0; !shows(ui).includes("conch-quiet") && i < 40; i++) await p.waitForTimeout(50);
      expect(shows(ui)).toEqual(expect.arrayContaining(["conch-quiet", "conch-subagents"]));
      expect(await p.locator(".m-mods :is(.mods-card-h .mods-x, .mods-grip, [data-act=settings])").evaluateAll((l) => l.filter((e) => e.offsetParent).length)).toBe(0);
      await p.waitForTimeout(500);
      await assertTargets(p, ".m-sheet");
      await assertNames(p, ".m-sheet");
      await shot(p, "phone-sheet");
      // A subagent opened, its buttons big enough too; its message is asked for over the sheet.
      await p.click(".m-mods .mods-agent-h");
      await p.waitForSelector('.m-mods .mods-agent [data-act="say"]');
      await assertTargets(p, ".m-sheet");
      await p.locator('.m-mods .mods-agent [data-act="say"]').evaluate((e) => e.scrollIntoView({ block: "center" }));
      await shot(p, "phone-agent");
      await p.click('.m-mods .mods-agent [data-act="say"]');
      await p.getByText("It reads this at its next step.").waitFor();
      await shot(p, "phone-message");
      await p.locator("dialog[open] input, .modal input").last().fill("check the gutter too");
      await p.getByRole("button", { name: "Send", exact: true }).click();
      for (let i = 0; !ui.backend.callsOf("claude_mod_action").length && i < 40; i++) await p.waitForTimeout(50);
      expect(ui.backend.callsOf("claude_mod_action").at(-1)).toMatchObject({ mod: "conch-subagents", action: "say", target: "a1 check the gutter too" });
      // Folding survives the redraws a report and the clock bring.
      await p.click('.m-mods [data-act=fold][data-card=agents]');
      ui.m.emit();
      await p.waitForSelector(".m-mods .mods-card.folded[data-card=agents]");
      await p.keyboard.press("Escape");
      await p.waitForSelector(".m-mods", { state: "detached" });
      for (let i = 0; shows(ui).includes("conch-quiet") && i < 40; i++) await p.waitForTimeout(50);
      expect(shows(ui)).not.toContain("conch-quiet");
      await p.click(".m-ses-back");
      await p.waitForSelector(".m-ses", { state: "detached" });
      await p.waitForTimeout(100);
      expect(shows(ui)).toBeNull();
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Chat takes the terminal's place without raising the keyboard, sends, and gives it back", async () => {
    const ui = await phone();
    try {
      const p = ui.page;
      ui.m.on(ui);
      await p.click(".m-ses-mods");
      await p.click('.m-mods [data-view="chat"]');
      await p.waitForSelector(".cchat-row.user >> text=the minimap jumps a row");
      await p.waitForSelector(".m-mods", { state: "detached" });
      expect(await p.evaluate(() => document.activeElement.className)).not.toContain("cchat-input");
      expect(shows(ui)).toContain("conch-chat");
      // At the last thing said, its styles in.
      await p.waitForTimeout(500);
      expect(await p.evaluate(() => {
        const l = document.querySelector(".cchat-log");
        return l.scrollHeight - l.scrollTop - l.clientHeight;
      })).toBeLessThan(2);
      await shot(p, "phone-chat");
      await p.click(".m-ses-kbd");
      expect(await p.evaluate(() => document.activeElement.className)).toContain("cchat-input");
      ui.m.typed.length = 0;
      await p.keyboard.type("go on");
      await p.click(".cchat-send");
      await p.waitForSelector(".cchat-live .msg");
      expect(ui.m.typed).toEqual(["\x1b[200~go on\x1b[201~", "\r"]);
      await p.click(".m-ses-mods");
      expect(await p.getAttribute('.m-mods [data-view="chat"]', "aria-pressed")).toBe("true");
      await p.click('.m-mods [data-view="terminal"]');
      await p.waitForSelector(".cchat", { state: "detached" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Mods settings switches the session's server's mods, and a card goes with its mod", async () => {
    const ui = await phone();
    try {
      const p = ui.page;
      ui.m.on(ui);
      await p.click(".m-ses-mods");
      await p.waitForSelector(".m-mods .mods-card[data-card=claude] .mods-ring");
      expect((await p.locator("[data-settings]").boundingBox()).height).toBeGreaterThanOrEqual(44);
      await p.click("[data-settings]");
      await p.waitForSelector(".m-mods", { state: "detached" });
      const sw = "#set-claudeMods-conch-cache-keeper";
      await p.waitForSelector(sw);
      expect(await p.textContent(".settings-head .modal-title")).toBe("Claude mods");
      expect(await p.textContent(".settings-pane")).not.toContain("Hidden cards");
      expect(await p.textContent(".settings-pane")).not.toContain("this machine");
      await p.waitForTimeout(300);
      await shot(p, "phone-settings");
      await p.click(sw);
      await p.waitForFunction((s) => document.querySelector(s)?.checked === false && !document.querySelector(s).disabled, sw);
      const [set] = ui.backend.callsOf("claude_mods_set");
      expect(set).toMatchObject({ name: "conch-cache-keeper", enabled: false, conn: { host: "studio", user: "hutson" } });
      expect(ui.backend.callsOf("claude_mods_list").every((a) => a?.conn)).toBe(true);
      expect(shows(ui)).not.toContain("conch-cache-keeper");
      await p.click(".settings-done");
      await p.click(".m-ses-mods");
      await p.waitForSelector(".m-mods .mods-card[data-card=claude]");
      expect(await p.locator(".m-mods .mods-ring").count()).toBe(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an agent's cards come back after the connection is lost, though its screen is back first", async () => {
    const ui = await phone();
    try {
      const p = ui.page;
      const JOB = "d7fe4c93";
      const id = ui.ids()[0];
      // The backend: a watch per attachment, which knows the session only once told.
      let viewing = null;
      const reports = () => ui.backend.emit(`pty://mods/${id}`, {
        gen: 1, now: Date.now(), job: viewing, mods: viewing ? [{ id: "conch-status-bridge", state: "idle", turns: 1, title: "Fix the minimap" }] : [],
      });
      ui.backend.on("claude_mods_viewing", ({ job }) => {
        viewing = job;
        queueMicrotask(reports);
        return true;
      });
      const screen = `\x1b[2J\x1b[H\r\n  conch:${JOB} ~/code main\r\n`;
      ui.out(id, screen);
      await p.click(".m-ses-mods");
      await p.waitForSelector(".m-mods .mods-card[data-card=claude]");
      const spawns = ui.ids().length;
      ui.backend.on("pty_spawn", async () => {
        ui.out(id, screen);
        await new Promise((r) => setTimeout(r, 600));
        viewing = null; // the new attachment's
        return 1;
      });
      ui.backend.emit(`pty://exit/${id}`, { gen: 1, lost: true });
      for (let i = 0; ui.ids().length === spawns && i < 100; i++) await p.waitForTimeout(100);
      expect(ui.ids().length).toBe(spawns + 1);
      await p.waitForTimeout(900);
      expect(viewing).toBe(JOB);
      if (!(await p.isVisible(".m-mods"))) await p.click(".m-ses-mods");
      await p.waitForSelector(".m-mods .mods-card[data-card=claude]");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("on Claude's list of agents the sheet says to open one, and has Mods settings", async () => {
    const ui = await phone();
    try {
      const p = ui.page;
      ui.out(ui.ids()[0], "\x1b]0;claude agents\x07");
      await p.waitForSelector(".m-ses-mods:not([hidden])");
      await p.click(".m-ses-mods");
      await p.waitForSelector(".m-mods .mods-none >> text=Open an agent to see its cards.");
      expect(await p.isVisible("[data-settings]")).toBe(true);
      await p.waitForTimeout(500);
      await assertTargets(p, ".m-sheet");
      await shot(p, "phone-list");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an edit that waits opens the sheet by itself, once, and is answered there", async () => {
    const ui = await phone();
    try {
      const p = ui.page;
      ui.m.on(ui);
      await p.waitForSelector(".m-ses-mods:not([hidden])");
      ui.m.hold(held);
      await p.waitForSelector(".m-mods .mods-guard >> text=Edit waits on you");
      await p.waitForTimeout(500);
      const allow = await p.locator('.m-mods [data-op="allow"]').boundingBox();
      expect(allow.y + allow.height).toBeLessThanOrEqual(844);
      await shot(p, "phone-held");
      await p.keyboard.press("Escape");
      await p.waitForSelector(".m-mods", { state: "detached" });
      await p.waitForTimeout(1300);
      expect(await p.locator(".m-mods").count()).toBe(0);
      await p.click(".m-ses-mods");
      await p.click('.m-mods [data-op="allow"]');
      await p.waitForSelector(".m-mods .mods-guard >> text=Edit waits on you", { state: "detached" });
      expect(ui.backend.callsOf("claude_mod_action").filter((a) => a.mod === "conch-collision-guard").map((a) => a.action)).toEqual(["allow"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});

describe.skipIf(!ready)("the mods on an iPad", () => {
  test("the Mac's button opens the column of cards beside the panel, and Chat is offered", async () => {
    let ui = null;
    const term = () => ui?.backend.callsOf("pty_spawn")[0]?.termId;
    const m = mods(term);
    ui = await bootIpad(pw, { extra: m.extra });
    try {
      const p = ui.page;
      await p.waitForSelector(".term-shell .xterm");
      m.on(ui);
      await p.waitForSelector("#tb-claude-cap:not([hidden])");
      expect(await p.isVisible("#mods-sidebar")).toBe(false);
      await p.click("#claude-btn");
      await p.waitForSelector("#mods-sidebar .mods-card");
      await p.waitForTimeout(500);
      const [panes, side] = await Promise.all(["#panes", "#mods-sidebar"].map((s) => p.locator(s).boundingBox()));
      expect(panes.x + panes.width).toBeLessThanOrEqual(side.x);
      expect(side.x + side.width).toBeLessThanOrEqual(1180);
      await shot(p, "ipad-cards");
      await p.click('#tb-chat-cap [data-view="chat"]');
      await p.waitForSelector(".cchat-row.user >> text=the minimap jumps a row");
      await shot(p, "ipad-chat");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
