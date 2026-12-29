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
        mods: [{ id: "conch-touch-map", total, files: [{ path: `${job ?? "own"}.rs`, kinds: ["edited"], at: Date.now(), count: 1 }] }] });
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

  test("every card acts: its buttons reach the mods, Release and Stop ask first, and nothing runs out of a card", async () => {
    const MODS = ["conch-handoff", "conch-detach", "conch-kit-desk", "conch-process-dock", "conch-touch-map", "conch-cache-keeper", "conch-subagents", "conch-quiet"];
    const ui = await boot((b) => {
      b.on("claude_mods_list", () => ({ claude: { installed: true, version: "2.1.355" }, dir: "/m", bundled: true, reload: false, error: null,
        agentView: { off: false, elsewhere: null }, mods: MODS.map((name) => ({ name, title: name, description: "", defaultEnabled: true, enabled: true, installed: true })) }));
      b.on("claude_mod_action", () => true);
    });
    try {
      await until("the shell", () => ui.backend.callsOf("pty_spawn").length === 1);
      const id = ui.backend.callsOf("pty_spawn")[0].termId;
      const now = Date.now(), H = 3_600_000;
      const long = Array.from({ length: 40 }, (_, i) => ({ who: i ? "agent" : "you", text: `line ${i} of what it said`, tools: ["Read: ui/src/minimap.js"] }));
      const emit = () => ui.backend.emit(`pty://mods/${id}`, { gen: 1, now: Date.now(), job: null, mods: [
        { id: "conch-handoff", phase: "watching", isOff: true, blocked: null, usedK: 88, windowK: 200, startK: 120, latestK: 150, count: 0, held: 0, putOff: null },
        { id: "conch-detach", agent: null, isStarting: false, problem: null },
        { id: "conch-kit-desk", repo: "conch", worktree: "wt", isUnlanded: true, unpushed: 2, actions: ["merge", "push", "release"], problem: null,
          failed: [{ id: "push:1", kind: "push", name: "", note: "rejected: the remote has work this checkout does not", at: now - 90_000 }],
          pins: [{ id: "fa258b", page: "/app/", target: "Toggle sidebar", text: "<b>make</b> this icon blue", at: now - 60_000, isNew: true }],
          jobs: [{ kind: "merge", name: "agent-ab1e7b12ce4b0d60e", state: "running", note: "rebasing onto main", startedAt: now - 12_000, finishedAt: null }] },
        { id: "conch-process-dock", procs: [{ id: "dev", cmd: "bun run dev", port: 5173, pid: 4, status: "ready", since: now - 754_000 }], log: { id: "dev", lines: ["VITE ready"] } },
        { id: "conch-touch-map", base: "/Users/me/site", total: 1, files: [{ path: "ui/src/minimap.js", kinds: ["edited"], at: now, count: 1, note: "+1 −1" }] },
        { id: "conch-cache-keeper", ctx: { usedK: 124, windowK: 200 }, cache: { coldAt: now + 252_000, ttl: 300 }, limits: [
          { kind: "five_hour", label: "5-hour", pct: 41, at: now + 2 * H }, { kind: "seven_day", label: "Weekly", pct: 27, resets: "Fri 9:00", at: now + 86 * H }] },
        { id: "conch-subagents", problem: null, transcript: { id: "a1", rows: long }, agents: [
          { id: "a1", description: "Look for other unclamped rows in every editor module", type: "Explore", status: "running", startedAt: now - 65_000, model: "haiku", tokens: 12_400,
            task: "Search ui/src.", steps: [{ at: now, label: "Read: ui/src/scrollbar.js" }], calls: 4, files: ["/Users/me/site/a.js"], lastAt: now },
          { id: "a2", parent: "a1", description: "Check the gutter", type: "Explore", status: "completed", answer: "It clamps already.", startedAt: now - 60_000, endedAt: now - 30_000, tokens: 9000, steps: [], calls: 2, files: [], lastAt: now - 30_000 }] },
        { id: "conch-quiet", line: "~/code/site main" },
      ] });
      emit();
      const card = (name) => ui.page.locator(`.mods-card[data-card="${name}"]`);
      const press = (c, name) => c.getByRole("button", { name, exact: true }).click();
      const inside = (c) => c.evaluate((el) => [...el.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().right > el.getBoundingClientRect().right + 1
        && !e.closest(".mods-touch .p, [data-scroll]")).length);
      const calls = () => ui.backend.callsOf("claude_mod_action").map((c) => [c.mod, c.action, c.target ?? null]);
      const next = async (what, want) => {
        const n = calls().length;
        await what();
        await until(`${want}`, () => calls().length === n + 1);
        expect(calls().at(-1)).toEqual(want);
      };
      await card("needs").waitFor();
      const shown = () => ui.page.locator("#mods-sidebar .mods-card").evaluateAll((l) => l.map((c) => c.dataset.card));
      expect(await shown()).toEqual(["needs", "claude", "agents", "ship", "running", "changes"]);
      // The terminal's own lines go while these cards say them.
      const says = () => ui.backend.callsOf("claude_mods_shown").filter((c) => c.termId === id).at(-1)?.mods ?? [];
      await until("the shown mods", () => says().includes("conch-quiet") && says().includes("conch-subagents"));

      const needs = card("needs");
      // A pin is a stranger's text: drawn as text.
      expect(await needs.textContent()).toContain("<b>make</b> this icon blue");
      await next(() => press(needs, "Fix with Claude"), ["conch-kit-desk", "fix", "push:1"]);
      await next(() => press(needs, "Work on this"), ["conch-kit-desk", "work", "fa258b"]);

      const session = card("claude");
      expect(await session.locator(".mods-ring").count()).toBe(4);
      expect(await session.textContent()).toContain("~/code/site main");
      await next(() => press(session, "Handoff"), ["conch-handoff", "now", null]);
      await next(() => press(session, "Detach"), ["conch-detach", "detach", null]);

      const ship = card("ship");
      await next(() => press(ship, "Merge"), ["conch-kit-desk", "merge", null]);
      await next(() => press(ship, "Push"), ["conch-kit-desk", "push", null]);
      const before = calls().length;
      await press(ship, "Release");
      expect(calls().length).toBe(before);
      await next(() => ship.getByRole("button", { name: /Confirm/ }).click(), ["conch-kit-desk", "release", null]);

      const running = card("running");
      expect(await running.locator("pre").textContent()).toBe("VITE ready");
      await next(() => press(running, "Restart"), ["conch-process-dock", "restart", "dev"]);

      // A subagent opens to its transcript, at its end; read back, it stays
      // where it was over a redraw.
      const agents = card("agents");
      await agents.locator(".mods-agent-h").first().click();
      const log = agents.locator(".mods-transcript");
      await log.waitFor();
      const left = () => log.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight);
      expect(await left()).toBeLessThan(4);
      await log.evaluate((e) => (e.scrollTop = 30));
      emit();
      await sleep(1200);
      expect(await log.evaluate((e) => e.scrollTop)).toBe(30);
      if (process.env.SHOT) {
        await ui.page.setViewportSize({ width: 1400, height: 1900 });
        await ui.page.locator("#mods-sidebar").screenshot({ path: process.env.SHOT });
      }
      await press(agents, "Message");
      await ui.page.locator("dialog[open] input, .modal input").last().fill("check the gutter  too");
      await next(() => ui.page.getByRole("button", { name: "Send", exact: true }).click(), ["conch-subagents", "say", "a1 check the gutter too"]);
      const n = calls().length;
      await press(agents, "Stop");
      await ui.page.getByText("It ends where it is.").waitFor();
      expect(calls().length).toBe(n);
      if (process.env.SHOT) await ui.page.screenshot({ path: process.env.SHOT.replace(".png", "-stop.png") });
      await next(() => ui.page.getByRole("button", { name: "Stop", exact: true }).last().click(), ["conch-subagents", "stop", "a1"]);

      for (const name of await shown()) expect([name, await inside(card(name))]).toEqual([name, 0]);

      // Folded, or with the sidebar closed, a card no longer stands in for the terminal's lines.
      await agents.locator(".mods-fold").click();
      await until("the subagent rows back", () => says().includes("conch-quiet") && !says().includes("conch-subagents"));
      await ui.page.click("#claude-btn");
      await until("the status line back", () => !says().includes("conch-quiet"));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a changed file opens as its diff, and as itself where there is none", async () => {
    const ui = await boot((b) => {
      b.on("claude_mods_list", () => ({ claude: { installed: true, version: "2.1.355" }, dir: "/m", bundled: true, reload: false, error: null,
        agentView: { off: false, elsewhere: null }, mods: [{ name: "conch-touch-map", title: "", description: "", defaultEnabled: true, enabled: true, installed: true }] }));
      b.on("git_file_diff", ({ file }) => (file === "a.js" ? "--- a/ui/a.js\n+++ b/ui/a.js\n@@ -1 +1 @@\n-old line\n+new line\n" : ""));
      b.on("fs_read", () => ({ content: "the whole file", size: 14 }));
    });
    try {
      await until("the shell", () => ui.backend.callsOf("pty_spawn").length === 1);
      const id = ui.backend.callsOf("pty_spawn")[0].termId;
      ui.backend.emit(`pty://mods/${id}`, { gen: 1, now: Date.now(), job: null, mods: [
        { id: "conch-touch-map", base: "/Users/me/site", total: 1, files: [{ path: "ui/a.js", kinds: ["edited"], at: Date.now(), count: 1 }] }] });
      await ui.page.locator(".mods-card[data-card=changes] .mods-touch .p").click();
      await until("the diff asked for", () => ui.backend.callsOf("git_file_diff").length === 1);
      expect(ui.backend.callsOf("git_file_diff")[0]).toMatchObject({ path: "/Users/me/site/ui", file: "a.js", staged: false });
      await ui.page.getByText("new line").first().waitFor();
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
