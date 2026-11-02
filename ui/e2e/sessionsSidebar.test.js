// The sidebar's third segment, Sessions (docs/plans/sessions-sidebar.md; the
// approved mockup was docs/mockups/agent-sidebar.html, at f4d14f9): Files | Git |
// Sessions as icons and counts with a third-wide thumb, and the Sessions view's
// cards — one per shell running an agent, read off harness.js's fake tmux
// (tmux_sessions for the listing, tmux_capture for each agent's screen). A
// waiting card shows its ask and opens its terminal; selecting a card in
// another project switches the workspace and the title bar's capsule; the
// card's menu and the ⋯ options hold no agent control. The pure rules are
// pinned by ui/test/agentSessions.test.js.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const enc = (s) => [...new TextEncoder().encode(s)];
const now = () => Math.floor(Date.now() / 1000);

const ASK = [
  "⏺ Bash(cargo test -p provenance)",
  "  ⎿  test result: ok. 48 passed; 0 failed",
  "╭────────────────────────────────────────────╮",
  "│ Bash command                               │",
  "│                                            │",
  "│   cargo publish -p provenance              │",
  "│   Publish provenance 0.4.2 to crates.io    │",
  "│                                            │",
  "│ Do you want to proceed?                    │",
  "│ ❯ 1. Yes                                   │",
  "│   2. Yes, and don't ask again              │",
  "│   3. No, and tell Claude what to do (esc)  │",
  "╰────────────────────────────────────────────╯",
].join("\n");
const WORKING = [
  "⏺ Task(Explore: find every reconnect call site)",
  "  ⎿  Searching… (14 tool uses)",
  "⏺ Task(Check keepalive defaults on Linux)",
  "  ⎿  Reading ssh_config(5)…",
  "",
  "✶ Waddling… (4m 12s · esc to interrupt)",
].join("\n");

const DELETED = ["agent_answer_permission", "agent_answer_text", "agent_stop", "agent_forget", "sessions_list", "session_delete"];

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
};

async function boot() {
  let spawned = null; // the first pane's { termId, session, project }
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, activeAnchorId: "a1", servers: [],
      anchors: [
        { id: "a1", name: "provenance", path: "/Users/h/provenance", lastUsed: 2 },
        { id: "a2", name: "term.hut", path: "/Users/h/term.hut", lastUsed: 1 },
      ] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", (a) => {
      spawned ??= a;
      return 1;
    });
    b.on("tmux_probe", () => ({ available: true, version: "3.5", install_hint: "", socket: "hut" }));
    b.on("tmux_list", () => "");
    b.on("resolve_local_dir", () => "/Users/h");
    const win = (session, project, command, ago) => ({
      window: `@${session}`, session, project, dead: false, pid: 1, activity: now() - ago, clients: 1, command,
      cwd: `/Users/h/${project}`,
    });
    b.on("tmux_sessions", () => [
      ...(spawned ? [win(spawned.session, spawned.project, "claude", 5)] : []),
      win("hut_zsh1", spawned?.project ?? "provenance", "zsh", 900),
      win("hut_other", "term-hut", "2.1.296", 1),
      win("hut_old", "term-hut", "claude", 7200),
    ]);
    b.on("tmux_capture", ({ session }) => (session === spawned?.session ? ASK : session === "hut_other" ? WORKING : "> "));
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
  await until(() => spawned);
  // Claude Code titles its task (OSC 0).
  ui.backend.emit(`pty://output/${spawned.termId}`, { gen: 1, bytes: enc("\x1b]0;✳ Publish provenance 0.4.2\x07") });
  return { ...ui, spawned: () => spawned };
}

const cards = (ui) => ui.page.$$eval("#sessions-root .scard", (els) => els.map((e) => ({
  name: e.querySelector(".nm").textContent,
  text: e.textContent,
  cls: e.className,
})));

const thumb = (ui) => ui.page.evaluate(() => {
  const tabs = document.getElementById("tree-tabs");
  const s = getComputedStyle(tabs, "::before");
  return { left: parseFloat(s.left), width: parseFloat(s.width), tabs: tabs.getBoundingClientRect().width };
});

describe.skipIf(!ready)("sessions in the sidebar", () => {
  test("Files | Git | Sessions: icons and counts, labels named but hidden, a thumb a third wide", async () => {
    const ui = await boot();
    try {
      const segs = await ui.page.$$eval("#tree-tabs > button", (els) => els.map((e) => e.id));
      expect(segs).toEqual(["files-view", "git-toggle", "sessions-view"]);
      // Labels: still the buttons' names, but clipped out of sight.
      for (const name of ["Files", "Git", "Sessions"]) {
        expect(await ui.page.getByRole("button", { name, exact: true }).count()).toBe(1);
      }
      const label = await ui.page.$eval("#sessions-view .seg-label", (e) => {
        const r = e.getBoundingClientRect();
        return { w: r.width, display: getComputedStyle(e).display };
      });
      expect(label.w).toBeLessThanOrEqual(1);
      expect(label.display).not.toBe("none");
      // The segment keeps its height.
      expect(await ui.page.$eval("#sessions-view", (e) => e.getBoundingClientRect().height)).toBe(26);
      expect(await ui.page.$eval("#sessions-view svg", (e) => e.getAttribute("viewBox"))).toBe("0 0 32 32");

      // The waiting count on the Sessions segment, before it is ever opened.
      await until(async () => (await ui.page.textContent("#sessions-count")) === "1", 12_000);
      expect(await ui.page.$eval("#sessions-count", (e) => e.hidden)).toBe(false);

      const at = async (view) => {
        await ui.page.waitForTimeout(400); // the thumb's slide
        const t = await thumb(ui);
        expect(Math.abs(t.width - (t.tabs - 4) / 3)).toBeLessThan(1);
        const i = ["files", "git", "sessions"].indexOf(view);
        expect(Math.abs(t.left - (2 + ((t.tabs - 4) * i) / 3))).toBeLessThan(1);
        expect(await ui.page.$eval("#sidebar", (e) => e.dataset.view)).toBe(view);
      };
      await at("files");
      await ui.page.click("#sessions-view");
      await at("sessions");
      expect(await ui.page.$eval("#sessions-view", (e) => e.classList.contains("active"))).toBe(true);
      expect(await ui.page.isVisible("#sessions-root")).toBe(true);
      expect(await ui.page.isVisible("#tree-root")).toBe(false);
      expect(await ui.page.getAttribute("#tree-filter-input", "placeholder")).toBe("Filter sessions");
      await ui.page.click("#files-view");
      await at("files");
      expect(await ui.page.isVisible("#sessions-root")).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("cards: the waiting one first with its ask; selecting switches the panel and the capsule", async () => {
    const ui = await boot();
    try {
      await ui.page.click("#sessions-view");
      await until(async () => (await cards(ui)).length === 3);
      const [wait, work, old] = await cards(ui);
      expect(wait.name).toBe("Publish provenance 0.4.2");
      expect(wait.cls).toContain("waiting");
      // The chip qualifies the status; the plain one is its tooltip.
      expect(wait.text).toContain("approve Bash");
      expect(await ui.page.getAttribute("#sessions-root .scard.waiting .chip", "title")).toBe("waiting on you");
      expect(wait.text).toContain("Local"); // localLabel(): "This Mac" in the Mac app
      expect(wait.text).toContain("cargo publish -p provenance");
      expect(wait.text).toContain("Answer it in the session's terminal");
      expect(await ui.page.textContent("#sessions-root .scard.waiting .ask")).toContain("Bash wants to run");
      expect(work.name).toBe("Claude Code · term-hut");
      expect(work.text).toContain("working");
      // Two subagents (the robot) and the project's two shells (the window).
      expect(await ui.page.$eval("#sessions-root .scard.working .cnt.live", (e) => e.textContent)).toBe("2");
      expect(await ui.page.$eval("#sessions-root .scard.working .cnt:not(.live)", (e) => e.textContent)).toBe("2");
      expect(old.text).toContain("idle");
      // Nothing on a card answers it.
      expect(await ui.page.$$("#sessions-root .scard button:not(.more)")).toEqual([]);

      // The filter bar filters cards.
      await ui.page.fill("#tree-filter-input", "term");
      await until(async () => (await cards(ui)).length === 2);
      await ui.page.fill("#tree-filter-input", "");
      await until(async () => (await cards(ui)).length === 3);

      // Selecting a session in another project switches the workspace.
      expect(await ui.page.textContent("#status-path-text")).toBe("provenance");
      await ui.page.click("#sessions-root .scard.working");
      await ui.page.waitForFunction(() => document.getElementById("status-path-text").textContent === "term.hut");
      await until(async () => (await cards(ui)).find((c) => c.cls.includes("working"))?.cls.includes("sel"));
      // Selecting is not answering: the keyboard stays on the list, so a ↵
      // can't land in the agent's prompt by accident.
      await until(() => ui.page.evaluate(() => !!document.activeElement?.closest("#sessions-root")), 3000);

      // The waiting card's ask opens its terminal: back to its project, its shell focused.
      await ui.page.click("#sessions-root .scard.waiting .ask");
      await ui.page.waitForFunction(() => document.getElementById("status-path-text").textContent === "provenance");
      await until(() => ui.page.evaluate(() => !!document.activeElement?.closest(".term-split")));
      // ↵ on a selected card does the same.
      await ui.page.click("#sessions-root .scard.waiting .nm");
      await ui.page.keyboard.press("Enter");
      await until(() => ui.page.evaluate(() => !!document.activeElement?.closest(".term-split")));

      // Its menu: End session (since 2026-11-01), no Remove, nothing that answers.
      await ui.page.click("#sessions-root .scard.waiting", { button: "right" });
      const items = await ui.page.$$eval(".tree-menu button", (els) => els.map((e) => e.textContent.trim()));
      expect(items).toEqual(["Open terminal", "Show changes", "Rename…", "New shell in this session", "End session…  ⌫"]);
      await ui.page.keyboard.press("Escape");

      // Rename… names the card here, and keeps it.
      await ui.page.click("#sessions-root .scard.waiting", { button: "right" });
      await ui.page.click(".tree-menu button:has-text('Rename…')");
      await ui.page.fill("#sessions-root .scard.waiting .nm input", "Ship provenance");
      await ui.page.keyboard.press("Enter");
      await until(async () => (await cards(ui))[0].name === "Ship provenance");

      // ⋯: the view's options, persisted.
      await ui.page.click("#tree-more-btn");
      const opts = await ui.page.$$eval(".tree-menu button", (els) => els.map((e) => e.firstChild.textContent.trim()));
      expect(opts).toEqual(["Group by server", "Show the ask on waiting cards", "Show subagent and shell counts", "New session…  ⌘⇧N",
        "End finished and idle sessions (1)…", "Manage all sessions and shells…  ⌘⇧U"]);
      await ui.page.click(".tree-menu button:has-text('Show the ask on waiting cards')");
      await until(async () => !(await ui.page.$("#sessions-root .scard .ask")));
      await ui.page.click("#tree-more-btn");
      await ui.page.click(".tree-menu button:has-text('Group by server')");
      await ui.page.waitForSelector("#sessions-root .grp");
      expect(await ui.page.$$eval("#sessions-root .grp", (els) => els.map((e) => e.textContent))).toEqual(["Local3"]);
      expect(await ui.page.evaluate(async () => {
        const { getSetting } = await import("/src/settings.js");
        return [getSetting("sessionsGroup"), getSetting("sessionsShowAsk"), getSetting("sessionsShowCounts")];
      })).toEqual([true, false, true]);

      // ⋯ › End finished and idle: the idle claude, behind a confirm, by its tmux shell.
      await ui.page.click("#tree-more-btn");
      await ui.page.click(".tree-menu button:has-text('End finished and idle sessions')");
      await ui.page.waitForSelector(".confirm-overlay");
      expect(await ui.page.textContent(".confirm-overlay")).toContain("This stops claude and its shell in term-hut.");
      await ui.page.click(".confirm-overlay .modal-btn.primary");
      await until(() => ui.backend.callsOf("tmux_kill").length === 1);
      expect(ui.backend.callsOf("tmux_kill")[0].sessions).toEqual(["hut_old"]);

      for (const cmd of DELETED) expect(ui.backend.callsOf(cmd)).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
