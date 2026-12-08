// The commit guard (ui/src/pullGuard.js) in the page: the git view's Commit
// on a branch behind its upstream stops on the blurred modal, which lists
// what's incoming; "Commit anyway" commits, "Merge & commit" pulls (a merge
// when diverged) and then commits, a failed merge stays in the modal with
// git's words and commits nothing, and Escape cancels.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/proj";

async function boot({ ahead = 0, behind = 2, pull = () => "Fast-forward" } = {}) {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: ROOT, lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    b.on("git_branches", () => ({ local: [{ name: "main", current: true, upstream: "origin/main", ahead, behind }], remote: [] }));
    b.on("git_log", (a) => (a.rev ? [
      { hash: "a".repeat(40), shortHash: "aaaaaaa", author: "Ada", subject: "fix: the parser", date: 0, refs: [] },
      { hash: "b".repeat(40), shortHash: "bbbbbbb", author: "Grace", subject: "feat: <b>markup</b> stays text", date: 0, refs: [] },
    ] : []));
    b.on("git_pull", pull);
    b.on("git_commit", () => "[main 1234567] the change");
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  // One staged file, so the commit box will commit.
  ui.backend.emit("git://status", { root: ROOT, snapshot: { branch: "main", upstream: "origin/main", ahead, behind,
    entries: [{ path: "a.txt", status: "M", index: "M", work: "", conflicted: false, orig: null }] } });
  await ui.page.waitForFunction(() => document.getElementById("git-count")?.hidden === false);
  ui.commit = () => ui.page.evaluate(() => {
    const msg = document.getElementById("git-commit-msg");
    msg.value = "the change";
    msg.dispatchEvent(new Event("input"));
    document.getElementById("git-commit-btn").click();
  });
  ui.modal = () => ui.page.waitForSelector(".guard-overlay .guard-modal");
  return ui;
}

describe.skipIf(!ready)("commit guard", () => {
  test("behind: the modal lists what's incoming, and Commit anyway commits", async () => {
    const ui = await boot();
    try {
      await ui.commit();
      await ui.modal();
      expect(await ui.page.textContent(".guard-title")).toBe("main is 2 commits behind origin/main");
      const subjects = await ui.page.$$eval(".guard-subject", (n) => n.map((e) => e.textContent));
      expect(subjects).toEqual(["fix: the parser", "feat: <b>markup</b> stays text"]);
      expect(ui.backend.callsOf("git_fetch").map((a) => a.path)).toEqual([ROOT]);
      expect(ui.backend.callsOf("git_log").at(-1)).toMatchObject({ rev: "HEAD..@{u}" });
      // The disruptive part: the backdrop blurs — except under solid glass
      // (a browser page's default, as Reduce transparency's), where it's a
      // scrim alone.
      const filter = () => ui.page.$eval(".guard-overlay", (e) => getComputedStyle(e).backdropFilter);
      await ui.page.evaluate(() => { document.documentElement.dataset.glass = "solid"; });
      expect(await filter()).toBe("none");
      await ui.page.evaluate(() => { document.documentElement.dataset.glass = "frost"; });
      expect(await filter()).toContain("blur");
      // A click on the backdrop doesn't dismiss it.
      await ui.page.mouse.click(5, 5);
      expect(await ui.page.$(".guard-overlay")).not.toBe(null);
      expect(ui.backend.callsOf("git_commit").length).toBe(0);
      await ui.page.click("text=Commit anyway");
      await ui.page.waitForFunction(() => !document.querySelector(".guard-overlay"));
      await ui.page.waitForFunction(() => document.getElementById("git-commit-msg").value === "");
      expect(ui.backend.callsOf("git_pull").length).toBe(0);
      expect(ui.backend.callsOf("git_commit").map((a) => a.message)).toEqual(["the change"]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Enter merges (fast-forward when only behind), then commits", async () => {
    const ui = await boot();
    try {
      await ui.commit();
      await ui.modal();
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForFunction(() => !document.querySelector(".guard-overlay"));
      await ui.page.waitForFunction(() => document.getElementById("git-commit-msg").value === "");
      expect(ui.backend.callsOf("git_pull")).toEqual([expect.objectContaining({ path: ROOT, merge: false })]);
      expect(ui.backend.callsOf("git_commit").length).toBe(1);
    } finally {
      await ui.close();
    }
  }, T);

  test("diverged: a failed merge shows git's error and commits nothing; Escape cancels", async () => {
    const ui = await boot({ ahead: 1, behind: 3, pull: () => { throw "error: Your local changes to the following files would be overwritten by merge:\n  a.txt"; } });
    try {
      await ui.commit();
      await ui.modal();
      await ui.page.click(".guard-actions .primary");
      await ui.page.waitForSelector(".guard-error:not([hidden])");
      expect(await ui.page.textContent(".guard-error")).toContain("would be overwritten by merge");
      expect(ui.backend.callsOf("git_pull")).toEqual([expect.objectContaining({ merge: true })]);
      expect(ui.backend.callsOf("git_commit").length).toBe(0);
      await ui.page.keyboard.press("Escape");
      await ui.page.waitForFunction(() => !document.querySelector(".guard-overlay"));
      expect(ui.backend.callsOf("git_commit").length).toBe(0);
      expect(await ui.page.$eval("#git-commit-msg", (e) => e.value)).toBe("the change");
    } finally {
      await ui.close();
    }
  }, T);

  test("in step with the upstream: no modal, straight to the commit", async () => {
    const ui = await boot({ behind: 0 });
    try {
      await ui.commit();
      await ui.page.waitForFunction(() => document.getElementById("git-commit-msg").value === "");
      expect(await ui.page.$(".guard-overlay")).toBe(null);
      expect(ui.backend.callsOf("git_commit").length).toBe(1);
    } finally {
      await ui.close();
    }
  }, T);
});
