// The iPhone's Projects tab (ui/src/mobileProjects.js over
// mobileProjectsModel.js; design/iphone/projects.html A, B, C), on the fake
// backend with the iPhone world at 390×844. Pinned: a section per server with
// its health as shape + word; each project's row with its branch, ↑/↓ and
// its agents' counts, read by VoiceOver as one sentence; a tap pushes the
// project; pi, unreachable, collapsed to its head and the inline error row
// (Q14: no project rows); a server reconnecting keeps its projects (C); the
// server's ⋯ with Add project first (Q15); Add server in the toolbar; 44pt
// targets, names, Reduce Motion, Reduce Transparency and contrast, dark and
// light.
//
// The old Projects stub's test (each server's "name · state" heading) moved
// here from mobileShell.test.js, rewritten for this screen.
//
// The pure parts are pinned in ui/test/mobileProjectsModel.test.js.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";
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
const SEC = (name) => `.m-psec:has(h2:text-is("${name}"))`;

/// Boot on Projects with the mockup's insets; `states` overrides the world's
/// server states (iphoneWorld `states`).
async function openProjects(states = {}) {
  const ui = await bootPhone(pw, { world: "iphone", worldOpts: { states } });
  await ui.page.addStyleTag({ content: "html.mobile { --m-sat: 59px; --m-sab: 34px; }" });
  await ui.page.click("#m-tab-projects");
  await ui.page.waitForSelector(".m-psec");
  // The world's projects answer their branches (anchors.js git_status).
  await ui.page.waitForFunction(() => document.querySelectorAll(".m-prow .m-branch").length >= 5);
  return ui;
}

/// The status service's snapshot for term.hut (it's the watched project):
/// what ↑/↓ reads from.
const termhutSnapshot = (ui) => {
  const p = ui.world.projects.find((x) => x.id === "termhut");
  ui.backend.emit("git://status", { root: p.path, snapshot: ui.world.snapshot(p) });
};

/// The agents' counts the shared read gives, per project id, from the page's
/// own agentStore (the world's agent shapes are D1's to settle).
const countsInPage = (ui) => ui.page.evaluate(async () => {
  const { agentCards } = await import("/src/agentStore.js");
  const { projectCounts } = await import("/src/agentModel.js");
  const { anchorsSnapshot, connKey } = await import("/src/anchors.js");
  return Object.fromEntries(projectCounts(agentCards(), anchorsSnapshot().anchors, connKey));
});

describe.skipIf(!ready)("the iPhone's Projects tab", () => {
  test("projects B: a section per server with its health as shape + word; pi collapsed to its head and the inline error row (Q14)", async () => {
    const ui = await openProjects();
    try {
      expect(await ui.page.textContent(".m-ltitle")).toBe("Projects");
      expect(await texts(ui, ".m-psec h2")).toEqual(["studio", "box", "pi"]);
      expect(await texts(ui, ".m-psec .m-health")).toEqual(["Connected", "Connected", "Disconnected"]);
      // Shape as well as word: a dot when connected, a triangle when not.
      expect(await ui.page.$$eval(".m-health .m-glyph", (els) => els.map((e) => e.className))).toEqual([
        "m-glyph ok", "m-glyph ok", "m-glyph error",
      ]);
      // Projects A's rows, in order, under their servers.
      expect(await texts(ui, `${SEC("studio")} .m-prow-title`)).toEqual(["term.hut", "hut-docs", "dotfiles"]);
      expect(await texts(ui, `${SEC("box")} .m-prow-title`)).toEqual(["hut-server", "vtparse"]);
      expect(await texts(ui, `${SEC("studio")} .m-branch`)).toEqual(["ios-now", "main", "main"]);
      expect(await texts(ui, `${SEC("box")} .m-branch`)).toEqual(["fix/attach-resize", "perf/table"]);
      // pi: the head, the error row, and no project rows — not even dimmed ones.
      expect(await ui.page.locator(`${SEC("pi")} .m-prow`).count()).toBe(0);
      expect(await ui.page.getAttribute(`${SEC("pi")} .m-perr`, "role")).toBe("alert");
      expect(await ui.page.textContent(`${SEC("pi")} .m-perr-title`)).toBe("Can't reach pi");
      expect(await ui.page.textContent(`${SEC("pi")} .m-perr-why`)).toBe("pi.tail3c1e.ts.net:22 timed out after 10 s");
      expect(await ui.page.textContent(`${SEC("pi")} .m-perr-acts small`)).toBe("Is Tailscale on?");
      expect(await ui.page.textContent(`${SEC("pi")} .m-perr-btn`)).toBe("Reconnect");
      const btn = await ui.page.locator(`${SEC("pi")} .m-perr-btn`).boundingBox();
      expect(btn.height).toBeGreaterThanOrEqual(44);
      // The other servers keep working: nothing over the whole tab.
      expect(await ui.page.locator(".m-psec .m-perr").count()).toBe(1);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a row: the branch, ↑/↓ from the status service, its agents' counts as shape + number, and one VoiceOver sentence", async () => {
    const ui = await openProjects();
    try {
      termhutSnapshot(ui);
      await ui.page.waitForSelector('.m-prow[data-project="termhut"] .m-ahead');
      expect(await ui.page.textContent('.m-prow[data-project="termhut"] .m-ahead')).toBe("↑2 ↓1");
      expect(await ui.page.getAttribute('.m-prow[data-project="termhut"]', "aria-description")).toBe("2 ahead of upstream, 1 behind");
      // The counts are the shared agent read's (agentStore → projectCounts).
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-prow .m-counts").length > 0);
      const counts = await countsInPage(ui);
      for (const id of ["termhut", "hutdocs", "dotfiles", "hutserver", "vtparse"]) {
        const c = counts[id] ?? { waiting: 0, working: 0 };
        const row = `.m-prow[data-project="${id}"]`;
        const shown = await ui.page.$$eval(`${row} .m-counts .m-state`, (els) => els.map((e) => [e.dataset.count, e.textContent.trim(), e.className]));
        const want = [];
        if (c.waiting) want.push(["waiting", String(c.waiting), "m-state waiting pill"]);
        if (c.working) want.push(["working", String(c.working), "m-state working"]);
        expect([id, shown]).toEqual([id, want]);
        const name = await ui.page.textContent(`${row} .m-prow-title`);
        const branch = await ui.page.textContent(`${row} .m-branch`);
        const parts = [name, `branch ${branch}`];
        if (c.waiting) parts.push(`${c.waiting} waiting on you`);
        if (c.working) parts.push(`${c.working} working`);
        if (!c.waiting && !c.working) parts.push("nothing running");
        expect(await ui.page.getAttribute(row, "aria-label")).toBe(parts.join(", "));
      }
      // The world's working agents (term.hut's and vtparse's) are counted.
      expect(counts.termhut?.working).toBe(1);
      expect(counts.vtparse?.working).toBe(1);
      // A quiet project shows nothing but its chevron.
      expect(await ui.page.locator('.m-prow[data-project="dotfiles"] .m-counts').count()).toBe(0);
      expect(await ui.page.getAttribute('.m-prow[data-project="hutdocs"]', "aria-label")).toBe("hut-docs, branch main, nothing running");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a tap pushes the project (sessions), its screen over the tab; Back returns to the list", async () => {
    const ui = await openProjects();
    try {
      await ui.page.click('.m-prow[data-project="vtparse"]');
      await ui.page.waitForFunction(() => document.body.dataset.mview === "project");
      const nav = await ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));
      expect(nav.tab).toBe("projects");
      expect(nav.route).toMatchObject({ view: "project", id: "vtparse", seg: "sessions" });
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false);
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Projects");
      await ui.page.click(".m-nav .m-back");
      await ui.page.waitForSelector(".m-psec");
      expect(await view(ui)).toEqual({ tab: "projects", view: "projects" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("projects A and C: pi back is three servers listed; box reconnecting keeps its projects with a turning ring and Connecting…, and says why", async () => {
    const ui = await openProjects({ pi: "connected" });
    try {
      expect(await texts(ui, ".m-psec .m-health")).toEqual(["Connected", "Connected", "Connected"]);
      expect(await texts(ui, `${SEC("pi")} .m-prow-title`)).toEqual(["homelab", "sensors"]);
      expect(await ui.page.locator(".m-perr").count()).toBe(0);
      // box's session drops and comes back (a wake).
      ui.backend.emit("remote://state", { conn: connOf("box"), state: "reconnecting" });
      await ui.page.waitForSelector(`${SEC("box")} .m-health.working`);
      expect(await ui.page.textContent(`${SEC("box")} .m-health`)).toBe("Connecting…");
      expect(await ui.page.getAttribute(`${SEC("box")} .m-health`, "role")).toBe("status");
      expect(await ui.page.getAttribute(`${SEC("box")} .m-health .m-glyph`, "class")).toBe("m-glyph working");
      expect(await texts(ui, `${SEC("box")} .m-prow-title`)).toEqual(["hut-server", "vtparse"]);
      expect(await ui.page.getAttribute('.m-prow[data-project="hutserver"]', "aria-label")).toMatch(/, updating$/);
      expect(await ui.page.textContent(`${SEC("box")} .m-psec-foot`)).toBe("Back from the background: box is picking up where it left off.");
      // projects C is drawn in light: the ring's word and the footnote read in both.
      await assertContrast(ui.page, [".m-health.working", ".m-psec-foot"]);
      // Under Reduce Motion the ring stands still; the word still says it.
      await ui.page.waitForSelector(".m-counts .m-glyph.working");
      await assertReducedMotion(ui.page, [".m-health .m-glyph.working", ".m-counts .m-glyph"]);
      // Then it's down: the error row takes over, the rows go (Q14).
      ui.backend.emit("remote://state", { conn: connOf("box"), state: "disconnected", error: { stage: "connect", kind: "transient", detail: "box.tail3c1e.ts.net:22 timed out after 10 s" } });
      await ui.page.waitForSelector(`${SEC("box")} .m-perr`);
      expect(await ui.page.locator(`${SEC("box")} .m-prow`).count()).toBe(0);
      expect(await ui.page.textContent(`${SEC("box")} .m-perr-title`)).toBe("Can't reach box");
      // And back: its rows return.
      ui.backend.emit("remote://state", { conn: connOf("box"), state: "connected" });
      await ui.page.waitForSelector(`${SEC("box")} .m-prow`);
      expect(await texts(ui, `${SEC("box")} .m-prow-title`)).toEqual(["hut-server", "vtparse"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the server's ⋯: Add project first (Q15), Edit server, Install key, Forget server; Add server is the toolbar's +", async () => {
    const ui = await openProjects();
    try {
      // The ⋯ is the router's menu (ctx.menu, or mobileSheet.js's until it's wired).
      await ui.page.click(`${SEC("box")} .m-psec-more`);
      await ui.page.waitForSelector('.m-menu[role="menu"]');
      expect(await ui.page.getAttribute('.m-menu[role="menu"]', "aria-label")).toBe("box: server actions");
      expect(await texts(ui, '.m-menu [role="menuitem"]')).toEqual(["Add project", "Edit server", "Install key", "Forget server"]);
      // Add project opens the server's folder picker.
      await ui.page.click('.m-menu [role="menuitem"]:has-text("Add project")');
      await ui.page.waitForFunction(() => !document.querySelector('.m-menu[role="menu"]'));
      // Install key asks for the password once, in a sheet.
      await ui.page.keyboard.press("Escape");
      await sleep(300);
      await ui.page.evaluate(() => document.querySelectorAll(".modal-overlay, .m-scrim").forEach((e) => e.remove()));
      await ui.page.click(`${SEC("studio")} .m-psec-more`);
      await ui.page.click('.m-menu [role="menuitem"]:has-text("Install key")');
      await ui.page.waitForSelector('.m-sheet input[type="password"]');
      expect(await ui.page.getAttribute('.m-sheet input[type="password"]', "aria-label")).toBe("Password for studio");
      await ui.page.fill('.m-sheet input[type="password"]', "hunter2");
      await ui.page.click('.m-sheet button[aria-label="Install"]');
      await ui.page.waitForFunction(() => !document.querySelector('.m-sheet input[type="password"]'));
      await sleep(200);
      const installs = ui.backend.callsOf("ssh_install_key");
      expect(installs.length).toBe(1);
      expect([installs[0].conn.host, installs[0].password]).toEqual(["studio", "hunter2"]);
      // Add server: the toolbar's glass +, opening the Add server sheet.
      expect(await ui.page.getAttribute(".m-nav-right .m-padd", "aria-label")).toBe("Add server");
      await ui.page.click(".m-nav-right .m-padd");
      await ui.page.waitForSelector(".m-sheet.m-add-server");
      // Nothing on this tab answers, stops or removes an agent.
      const labels = await ui.page.$$eval(".m-screen button, .m-nav-right button", (els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent));
      for (const l of labels) expect(l).not.toMatch(/approve|stop agent|kill|delete agent/i);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Reconnect in pi's error row runs the connect probe for pi", async () => {
    const ui = await openProjects();
    try {
      await ui.page.click(`${SEC("pi")} .m-perr-btn`);
      await ui.page.waitForSelector(".m-sheet.m-add-server");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("no servers: Projects is Now's first run too (states A), not the old welcome; Add server opens the sheet", async () => {
    const ui = await bootPhone(pw, { world: "iphone", doc: { anchors: [], servers: [] } });
    try {
      await ui.page.click("#m-tab-projects");
      await ui.page.waitForSelector(".m-now-first h1");
      expect(await view(ui)).toEqual({ tab: "projects", view: "projects" });
      expect(await ui.page.textContent(".m-now-first h1")).toBe("Your projects, on your own servers");
      expect(await ui.page.getAttribute(".m-now-tree", "role")).toBe("img");
      expect(await ui.page.locator(".m-hero, .m-psec, .m-ltitle").count()).toBe(0);
      expect(await ui.page.isVisible(".m-tabbar")).toBe(true);
      await assertTargets(ui.page, ".m-now-first");
      await assertNames(ui.page.locator("#m-screen"));
      await ui.page.click(".m-now-cta .m-now-primary");
      await ui.page.waitForSelector(".m-sheet.m-add-server");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility: 44pt targets, every control named, Reduce Transparency, Increase Contrast, contrast dark and light", async () => {
    const ui = await openProjects();
    try {
      termhutSnapshot(ui);
      await ui.page.waitForSelector(".m-ahead");
      await assertTargets(ui.page, ".m-screen");
      await assertTargets(ui.page, ".m-nav-right");
      await assertNames(ui.page.locator(".m-screen"));
      await assertNames(ui.page.locator(".m-nav"));
      // Each row is one element: its parts are never spoken on their own.
      const snap = await ui.page.locator(`${SEC("studio")} .m-plist`).ariaSnapshot();
      expect(snap).toContain('button "term.hut, branch ios-now');
      expect(snap).not.toContain("ios-now\n");
      // Section heads are headings; the menu button says it opens a menu.
      expect(await ui.page.$$eval(".m-psec h2", (els) => els.length)).toBe(3);
      expect(await ui.page.getAttribute(`${SEC("studio")} .m-psec-more`, "aria-haspopup")).toBe("menu");
      const sel = [".m-psec h2", ".m-health", ".m-prow-title", ".m-branch", ".m-ahead", ".m-perr-title", ".m-perr-why", ".m-perr-acts small", ".m-perr-btn span"];
      await assertContrast(ui.page, sel);
      await withIncreaseContrast(ui.page, () => assertContrast(ui.page, sel));
      await assertReducedTransparency(ui.page, [".m-nav-right .m-padd"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Larger Text: the rows' text grows with --m-type and wraps rather than truncating at the AX sizes", async () => {
    const ui = await openProjects();
    try {
      const size = () => ui.page.$eval('.m-prow[data-project="hutserver"] .m-prow-title', (e) => parseFloat(getComputedStyle(e).fontSize));
      expect(await size()).toBe(17);
      await ui.page.evaluate(() => {
        document.documentElement.style.setProperty("--m-type", "2");
        document.documentElement.dataset.ax = "AX3";
      });
      expect(await size()).toBe(34);
      expect(await ui.page.$eval('.m-prow[data-project="hutserver"] .m-prow-title', (e) => getComputedStyle(e).whiteSpace)).toBe("normal");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
