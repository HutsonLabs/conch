// Claude's card sidebar (claudeModsBar.js, #mods-sidebar) makes room for
// itself: open, the panels end left of its column instead of running under
// it (design/claude-mods-chrome.html, `.win[data-rsb="open"] .panes`). A lone
// panel runs flush to the window's right edge (index.html, body.panels
// #panes[data-count="1"] { right: 0 }), and that rule once outweighed the
// sidebar's, so with one panel the cards covered the terminal. On
// harness.js's fake backend, through the page's own CSS. Its right side
// then meets glass, so it rounds there and draws a hairline as its left does.
//
// And a tab that runs `claude agents`: which session it shows is read off
// the real terminal's screen (claudeJob.js), the backend is told, and the
// cards are that session's.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;

const enc = (s) => [...new TextEncoder().encode(s)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, f) {
  for (const end = Date.now() + 5000; !(await f()); await sleep(25)) if (Date.now() > end) throw new Error(`timed out: ${what}`);
}

async function boot(more = () => {}) {
  let pid = 0;
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => ++pid);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    more(b);
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForSelector(".panel:not([hidden])");
  // No slide: the boxes are read where they end up.
  await ui.page.addStyleTag({ content: "#panes, #mods-sidebar { transition: none !important; }" });
  return ui;
}

/// The sidebar shown or not, as claudeModsBar.js's render leaves the page
/// (body[data-mods], the aside's hidden), and the boxes then.
function boxes(page, open) {
  return page.evaluate((open) => {
    const aside = document.getElementById("mods-sidebar");
    document.body.dataset.mods = open ? "open" : "closed";
    aside.hidden = !open;
    const r = (el) => el.getBoundingClientRect().toJSON();
    const panel = getComputedStyle(document.querySelector(".panel:not([hidden])"));
    return { panes: r(document.getElementById("panes")), aside: r(aside), count: document.getElementById("panes").dataset.count,
      width: innerWidth, corner: parseFloat(panel.borderTopRightRadius), shadow: panel.boxShadow };
  }, open);
}

describe.skipIf(!ready)("the Claude card sidebar", () => {
  test("open, it pushes a lone panel left; closed, the panel runs to the window's edge again", async () => {
    const ui = await boot();
    try {
      const shut = await boxes(ui.page, false);
      expect(shut.count).toBe("1");
      expect(shut.panes.right).toBe(shut.width);
      const open = await boxes(ui.page, true);
      expect(open.aside.width).toBeGreaterThan(200);
      expect(open.panes.right).toBeLessThanOrEqual(open.aside.left);
      expect(open.aside.right).toBeLessThanOrEqual(open.width);
      // Its right side meets glass now: rounded at the top, a hairline down it.
      expect(open.corner).toBeGreaterThan(0);
      expect(open.shadow).toContain("-1px 0px 0px");
      expect(shut.corner).toBe(0);
      const again = await boxes(ui.page, false);
      expect(again.panes.right).toBe(again.width);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a tab on `claude agents` shows the open agent's cards, and asks for one on the list", async () => {
    const MODS = ["conch-touch-map", "conch-kit-guard"];
    const agentView = { off: false, elsewhere: null };
    const state = () => ({ claude: { installed: true, version: "2.1.355" }, dir: "/m", bundled: true, reload: false, error: null, agentView,
      mods: MODS.map((name) => ({ name, title: name, description: "", defaultEnabled: true, enabled: true, installed: true })) });
    const ui = await boot((b) => {
      b.on("claude_mods_list", state);
      b.on("claude_mods_viewing", () => true);
    });
    try {
      await until("the shell", () => ui.backend.callsOf("pty_spawn").length === 1);
      const id = ui.backend.callsOf("pty_spawn")[0].termId;
      const out = (t) => ui.backend.emit(`pty://output/${id}`, { gen: 1, bytes: enc(t) });
      const mods = (job, total) => ui.backend.emit(`pty://mods/${id}`, { gen: 1, now: Date.now(), job,
        mods: [{ id: "conch-touch-map", total, files: [{ path: `${job ?? "own"}.rs`, kinds: ["read"], at: Date.now(), count: 1 }] }] });
      const text = () => ui.page.$eval("#mods-sidebar", (a) => (a.hidden ? null : a.textContent));
      const viewing = () => ui.backend.callsOf("claude_mods_viewing").map((c) => c.job);
      const session = (job) => `\x1b[2J\x1b[H❯ hi\r\n\r\n❯ \r\n  \x1b[2mconch:${job}\x1b[22m ~/code main\r\n`;
      const list = "\x1b]0;\x07\x1b]0;claude agents\x07\x1b[?1049h\x1b[2J\x1b[HWorking 2\r\n";

      out(list);
      await until("the list's note", async () => (await text())?.includes("Open an agent to see its cards."));
      out(session("d7fe4c93"));
      await until("the job told", () => viewing().at(-1) === "d7fe4c93");
      // The pane's own set, late: not this agent's.
      mods(null, 9);
      mods("d7fe4c93", 1);
      // Activity's Files line, opened, stays open from session to session.
      await ui.page.click('#mods-sidebar .mods-card[data-card=activity] [data-act="line"]');
      await until("its cards", async () => (await text())?.includes("d7fe4c93.rs"));
      expect(await text()).not.toContain("own.rs");

      // Another agent, straight from the first; then the list, at once.
      out(session("0a1b2c3d"));
      await until("the other job", () => viewing().at(-1) === "0a1b2c3d");
      mods("d7fe4c93", 2);
      mods("0a1b2c3d", 1);
      await until("the other's cards", async () => (await text())?.includes("0a1b2c3d.rs"));
      expect(await text()).not.toContain("d7fe4c93.rs");
      out(list);
      await until("the list again", async () => (await text())?.includes("Open an agent") && !(await text()).includes("0a1b2c3d.rs"));
      expect(viewing().at(-1)).toBeNull();

      // Back at the shell: no Claude here.
      out("\x1b[?1049l\x1b]0;\x07\x1b]133;A\x07$ ");
      await until("no sidebar", async () => (await text()) === null);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Quick Actions, Activity and Usage: their buttons reach the mods, Release asks twice, and nothing runs out of a card", async () => {
    const MODS = ["conch-handoff", "conch-kit-desk", "conch-kit-guard", "conch-process-dock", "conch-touch-map", "conch-pane-mentions", "conch-cache-keeper"];
    const ui = await boot((b) => {
      b.on("claude_mods_list", () => ({ claude: { installed: true, version: "2.1.355" }, dir: "/m", bundled: true, reload: false, error: null,
        agentView: { off: false, elsewhere: null }, mods: MODS.map((name) => ({ name, title: name, description: "", defaultEnabled: true, enabled: true, installed: true })) }));
      b.on("claude_mod_action", () => true);
    });
    try {
      await until("the shell", () => ui.backend.callsOf("pty_spawn").length === 1);
      const id = ui.backend.callsOf("pty_spawn")[0].termId;
      const now = Date.now(), H = 3_600_000;
      ui.backend.emit(`pty://mods/${id}`, { gen: 1, now, job: null, mods: [
        { id: "conch-handoff", phase: "watching", isOff: false, blocked: null, usedK: 88, windowK: 200, startK: 120, latestK: 150, count: 0, held: 0, putOff: null, file: null, keepDays: 14 },
        { id: "conch-kit-desk", repo: "conch", actions: ["merge", "push", "release"],
          pins: [{ id: "fa258b", page: "/app/", target: "Toggle sidebar", text: "<b>make</b> this icon blue", at: now - 60_000, isNew: true }],
          jobs: [{ kind: "merge", name: "agent-ab1e7b12ce4b0d60e", state: "running", note: "rebasing onto main", startedAt: now - 12_000, finishedAt: null }] },
        { id: "conch-kit-guard", deny: { at: now, command: 'git commit -am "fix(minimap): await the first frame"', instead: "use jj", jj: 'jj commit -m "fix(minimap): await the first frame"' }, decisions: [] },
        { id: "conch-process-dock", procs: [{ id: "dev", cmd: "bun run dev", port: 5173, pid: 4, status: "ready", since: now - 754_000 }] },
        { id: "conch-touch-map", total: 1, files: [{ path: "ui/src/minimap.js", kinds: ["edited"], at: now, count: 1, note: "+1 −1" }] },
        { id: "conch-pane-mentions", draft: null, attached: [{ pane: "tests", desc: "bun", lines: 14 }], problem: null },
        { id: "conch-cache-keeper", ctx: { usedK: 124, windowK: 200 }, cache: { coldAt: now + 252_000, ttl: 300 }, limits: [
          { kind: "five_hour", label: "5-hour", pct: 41, at: now + 2 * H }, { kind: "seven_day", label: "Weekly", pct: 27, resets: "Fri 9:00", at: now + 86 * H }] },
      ] });
      const card = (name) => ui.page.locator(`.mods-card[data-card="${name}"]`);
      const inside = (c) => c.evaluate((el) => [...el.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().right > el.getBoundingClientRect().right + 1).length);
      const calls = () => ui.backend.callsOf("claude_mod_action").map((c) => [c.mod, c.action, c.target ?? null]);
      await card("actions").waitFor();
      expect(await ui.page.locator("#mods-sidebar .mods-card").evaluateAll((l) => l.map((c) => c.dataset.card))).toEqual(["claude", "usage", "actions", "activity"]);

      if (process.env.SHOT) await ui.page.locator("#mods-sidebar").screenshot({ path: process.env.SHOT });
      const quick = card("actions");
      for (const name of ["Handoff", "Merge", "Push"]) await quick.getByRole("button", { name, exact: true }).click();
      await quick.getByRole("button", { name: "Release", exact: true }).click();
      expect(calls().map((c) => c[1])).toEqual(["now", "merge", "push"]);
      await quick.getByRole("button", { name: /Confirm/ }).click();
      await until("the release", () => calls().length === 4);
      expect(calls().map((c) => c.slice(0, 2))).toEqual([["conch-handoff", "now"], ["conch-kit-desk", "merge"], ["conch-kit-desk", "push"], ["conch-kit-desk", "release"]]);

      // Activity: a line each, that opens to its detail.
      const act = card("activity");
      const lines = act.locator('[data-act="line"]');
      expect(await lines.count()).toBe(5);
      for (let i = 0; i < 5; i++) await lines.nth(i).click();
      // A pin is a stranger's text: drawn as text.
      expect(await act.textContent()).toContain("<b>make</b> this icon blue");
      await act.getByRole("button", { name: "Work on this" }).click();
      await until("the pin", () => calls().length === 5);
      expect(calls().at(-1)).toEqual(["conch-kit-desk", "work", "fa258b"]);

      const usage = card("usage");
      expect(await usage.locator(".mods-ring").count()).toBe(4);
      expect(await usage.textContent()).toContain("resets Fri 9:00");
      for (const c of [quick, act, usage]) expect(await inside(c)).toBe(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Settings › Claude mods turns the agent view off and on, on the host's own answer", async () => {
    const agentView = { off: false, elsewhere: null };
    const state = () => ({ claude: { installed: true, version: "2.1.355" }, dir: "/m", bundled: true, reload: false, error: null, agentView, mods: [] });
    const ui = await boot((b) => {
      b.on("claude_mods_list", state);
      b.on("claude_agent_view_set", ({ off }) => { agentView.off = off; return state(); });
    });
    try {
      const { page, backend } = ui;
      await page.click("#settings-btn");
      await page.click("#set-tab-claudeMods");
      await page.waitForSelector("#set-claudeMods-agentView");
      const on = () => page.$eval("#set-claudeMods-agentView", (i) => i.checked && !i.disabled);
      expect(await on()).toBe(true);
      await page.click("#set-claudeMods-agentView");
      await until("the switch", () => backend.callsOf("claude_agent_view_set").length === 1);
      await until("off", async () => !(await on()));
      await page.click("#set-claudeMods-agentView");
      await until("on", on);
      expect(backend.callsOf("claude_agent_view_set")).toEqual([{ off: true }, { off: false }]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
