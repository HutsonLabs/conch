// The iPhone's shell (design/iphone/now.html A, B; search.html A;
// accessibility.html B), driven on harness.js's fake backend with
// `?mobile=1` at 390×844: the router (mobileRouter.js) and its views, the
// tab bar — Now · Projects · Settings and the Search circle — with the last
// live session riding above it as the accessory, pushed screens that hide
// both (Q2, Q10), the bar minimizing and the large title going inline on
// scroll, the `m-keyboard` event, Back and the edge swipe, and the bar's
// accessibility (tabs in a tablist, 44pt targets, Reduce Motion, Reduce
// Transparency, the large content viewer's hook).
//
// The first tests are the old IA's, moved here from mobile.test.js and
// rewritten for the new shell (Q32); their screens are still today's, as the
// views' stubs draw them. The rest run on the mockups' world.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, STUDIO, BOX, KEY } from "./mobileFixture.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));
const box = (ui, sel) => ui.page.locator(sel).first().boundingBox();
const view = (ui) => ui.page.evaluate(() => ({ tab: document.body.dataset.mtab, view: document.body.dataset.mview }));

/// Open studio's conch from the Projects tab; resolves once its first
/// shell is up.
async function openProject(ui, id = "p1") {
  ui.connect(STUDIO);
  await ui.page.click("#m-tab-projects");
  await ui.page.click(`.m-prow[data-project="${id}"]`);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
}

/// From a project's screen (mobileProject.js), open its first shell's
/// session and come back: the session is the accessory's last one now.
async function visitSession(ui) {
  await ui.page.click('.m-pj-row[data-kind="shell"]');
  await ui.page.waitForFunction(() => document.body.dataset.mview === "session");
  await ui.page.click(".m-ses-back");
  await ui.page.waitForSelector(".m-pj-title");
}

/// Chromium has no soft keyboard: put one up the way mobileTyping.js reads
/// it (data-mkb and its height in --m-kb).
const keyboard = (ui, kb) => ui.page.evaluate((kb) => {
  document.documentElement.style.setProperty("--m-kb", `${kb}px`);
  document.body.toggleAttribute("data-mkb", kb > 60);
}, kb);

/// A finger drag through CDP's touch events.
async function touchDrag(ui, from, to, steps = 12) {
  const cdp = await ui.page.context().newCDPSession(ui.page);
  const at = (p) => [{ x: p.x, y: p.y }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(from) });
  for (let i = 1; i <= steps; i++) {
    const p = { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(p) });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}

/// Scroll the screen's list to `y`, as a finger would, and let the chrome
/// follow.
async function scrollTo(ui, y) {
  await ui.page.evaluate((y) => {
    const s = document.getElementById("m-screen");
    s.scrollTop = y;
    s.dispatchEvent(new Event("scroll"));
  }, y);
  await sleep(50);
}

/// A list long enough to scroll, under the view's own content (a rule, so
/// it outlives the list redrawing).
const tallList = (ui) => ui.page.addStyleTag({ content: "html.mobile .m-screen::after { content: ''; display: block; height: 2000px; }" });

describe.skipIf(!ready)("the shell, on today's screens (moved from mobile.test.js)", () => {
  test("Now: the tab bar and the Search circle, Filter by server as a glass circle, a chip per server, the agents at work, none of the desktop chrome", async () => {
    const ui = await bootPhone(pw);
    try {
      ui.connect(STUDIO);
      ui.connect(BOX);
      // The fixture's two live agents (agents_list): conch on studio, api on build-box.
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-row").length === 2);
      expect(await ui.page.evaluate(() => document.documentElement.classList.contains("mobile"))).toBe(true);
      expect(await ui.page.isVisible("#titlebar")).toBe(false);
      expect(await view(ui)).toEqual({ tab: "now", view: "now" });
      expect(await ui.page.textContent(".m-ltitle")).toBe("Now");
      // A tab root: nothing to go back to. Settings is a tab now.
      expect(await ui.page.isVisible(".m-nav .m-back")).toBe(false);
      expect(await ui.page.isVisible('.m-nav .m-glass[aria-label="Filter by server"]')).toBe(true);
      // Each server as a chip; one never connected is an empty ring, no word.
      expect(await texts(ui, ".m-now-chip")).toEqual(["studio", "build-box", "m1mini"]);
      expect(await ui.page.$$eval(".m-now-chip .m-glyph", (els) => els.map((e) => e.className))).toEqual([
        "m-glyph ok", "m-glyph ok", "m-glyph pending",
      ]);
      // The agents at work, under Working; the one that exited long ago isn't there.
      expect(await texts(ui, ".m-now-sec h2")).toEqual(["Working"]);
      expect((await texts(ui, ".m-now-row .m-now-title")).sort()).toEqual(["api", "conch"]);
      // The tab bar: three tabs in a glass capsule, Search a circle beside
      // it; no field until Search, and with nowhere to return to, no
      // accessory.
      expect(await texts(ui, ".m-tabs .m-tab .m-tab-label")).toEqual(["Now", "Projects", "Settings"]);
      expect(await ui.page.isVisible(".m-tsearch")).toBe(true);
      expect(await ui.page.isVisible(".m-tsfield")).toBe(false);
      expect(await ui.page.isVisible(".m-tacc")).toBe(false);
      // Geometry (now A): 21 in from the edges, 62 tall, Search a 62 circle.
      const s = await box(ui, ".m-tsearch");
      expect([Math.round(390 - s.x - s.width), Math.round(844 - s.y - s.height), Math.round(s.width), Math.round(s.height)])
        .toEqual([21, 21, 62, 62]);
      const tabs = await box(ui, ".m-tabs");
      expect([Math.round(tabs.x), Math.round(tabs.height), Math.round(s.x - tabs.x - tabs.width)]).toEqual([21, 62, 10]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Settings › a server › a project is a push stack without the tab bar; ‹ and an edge swipe go back up it", async () => {
    const ui = await bootPhone(pw);
    try {
      ui.connect(STUDIO);
      await ui.page.click("#m-tab-settings");
      await ui.page.click('.m-srow[data-server]:has(.m-srow-title:text-is("studio"))');
      // The server's page (mobileSettingsPages.test.js pins it): its state,
      // its projects, its ⋯.
      expect(await ui.page.textContent(".m-ltitle")).toBe("studio");
      expect(await ui.page.textContent('.m-srow[data-row="state"] .m-state')).toBe("Connected");
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Settings");
      expect(await ui.page.isVisible('.m-nav [aria-label="studio: server actions"]')).toBe(true);
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false); // Settings' pages hide the bar (settings B, note 1)
      expect(await texts(ui, ".m-srow[data-project] .m-srow-title")).toEqual(["conch", "excali-rust"]);
      await ui.page.click('.m-srow[data-project="p1"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to studio");
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false); // pushed (Q2)
      // The project screen (mobileProject.test.js): ‹, the name as the large
      // title, ⋯.
      expect(await ui.page.textContent(".m-pj-title")).toBe("conch");
      expect(await ui.page.isVisible(".m-pj-more")).toBe(true);
      expect(await ui.page.isVisible("#main")).toBe(false);
      // An edge swipe goes back to the server.
      await touchDrag(ui, { x: 6, y: 420 }, { x: 260, y: 424 });
      await ui.page.waitForFunction(() => document.body.dataset.mview === "settingsServer");
      expect(await ui.page.textContent(".m-ltitle")).toBe("studio");
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false);
      await ui.page.click(".m-nav .m-back");
      expect(await ui.page.textContent(".m-ltitle")).toBe("Settings");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the device key is read (or made) through ssh_pubkey / ssh_keygen and offered to copy and share; it lives in Settings", async () => {
    let made = false;
    const ui = await bootPhone(pw, {
      doc: { anchors: [], servers: [] },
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
      // No servers: Now is the first run (states A; mobileNow.test.js pins
      // it), its one next step Add server — no longer the old welcome with
      // the key. The key is made on first use, in Settings.
      await ui.page.waitForSelector(".m-now-first h1");
      expect(await ui.page.textContent(".m-now-first h1")).toBe("Your projects, on your own servers");
      expect(await ui.page.isVisible(".m-now-cta .m-now-primary")).toBe(true); // Add server
      expect(await ui.page.locator(".m-hero").count()).toBe(0);
      // Settings › This iPhone › iPhone's key (mobileSettings.test.js pins the row).
      await ui.page.click("#m-tab-settings");
      expect(await ui.page.textContent(".m-ltitle")).toBe("Settings");
      await ui.page.click('[data-row="deviceKey"]');
      // The key's page (mobileSettingsPages.test.js pins it).
      await ui.page.waitForFunction(() => document.querySelector(".m-pubkey")?.textContent.startsWith("ssh-ed25519"));
      expect(await ui.page.textContent('.m-srow[data-row="type"] .m-sval')).toBe("ED25519");
      // Made here, once: the page's reads share the one in flight.
      expect(ui.backend.callsOf("ssh_keygen").length).toBe(1);
      expect(await texts(ui, ".m-srow.add .m-srow-title")).toEqual(["Copy", "Share"]);
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Settings");
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false); // Settings' pages hide the bar (settings B, note 1)
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the accessory: the last session, above the tab bar on tab roots, and one tap back into it under its project", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      // A project opens on Projects, over its root.
      expect(await view(ui)).toEqual({ tab: "projects", view: "project" });
      await visitSession(ui);
      // A file in front isn't a session: the shell before it stays the one.
      await ui.page.click('.m-pj-seg [data-seg="files"]');
      await ui.page.click('.m-fl-row[data-path="README.md"]');
      await ui.page.waitForSelector("#editor-pane", { state: "visible" });
      // Back comes back to Files (PJ2), then leaves the project.
      await ui.page.click(".m-nav .m-back");
      await ui.page.waitForSelector(".m-fl .m-fl-row");
      await ui.page.click(".m-nav .m-back");
      expect(await ui.page.textContent(".m-ltitle")).toBe("Projects");
      await ui.page.waitForSelector(".m-tacc", { state: "visible" });
      expect(await ui.page.textContent(".m-tacc b")).toMatch(/ · conch$/);
      expect(await ui.page.getAttribute(".m-tacc", "aria-label")).toMatch(/^Back to .+ in conch/);
      // 8 above the bar, its width.
      const a = await box(ui, ".m-tacc");
      const bar = await box(ui, ".m-tabbar");
      expect([Math.round(bar.y - a.y - a.height), Math.round(a.height), Math.round(a.width)]).toEqual([8, 52, 390 - 42]);
      // It shows on every tab root but Search.
      await ui.page.click("#m-tab-now");
      expect(await ui.page.isVisible(".m-tacc")).toBe(true);
      await ui.page.click(".m-tacc");
      await ui.page.waitForSelector("#terminal-pane", { state: "visible" });
      expect(await view(ui)).toEqual({ tab: "projects", view: "session" }); // the session screen (mobileSession.test.js)
      expect(await ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")).route.view)).toBe("session");
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false);
      expect(await ui.page.getAttribute(".m-ses-back", "aria-label")).toBe("Back to conch");
      await ui.page.click(".m-ses-back");
      await ui.page.click(".m-nav .m-back");
      expect(await ui.page.textContent(".m-ltitle")).toBe("Projects");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Search: the circle becomes the field at the bottom, the other tabs folded beside it; a result opens on its tab and Back returns to Search", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      await visitSession(ui);
      await ui.page.click(".m-nav .m-back");
      await ui.page.waitForSelector(".m-tacc", { state: "visible" });
      await ui.page.click(".m-tsearch");
      await ui.page.waitForSelector(".m-tsfield", { state: "visible" });
      expect(await view(ui)).toEqual({ tab: "search", view: "search" });
      expect(await ui.page.isVisible(".m-tsearch")).toBe(false);
      expect(await ui.page.isVisible(".m-tabs")).toBe(false);
      expect(await ui.page.isVisible(".m-tacc")).toBe(false); // the field is the one thing in the bar (search A)
      expect(await ui.page.getAttribute(".m-tfold", "aria-label")).toBe("Tabs: Now, Projects, Settings");
      expect(await ui.page.textContent(".m-ltitle")).toBe("Search");
      // search A: the folded circle 50, then the field, 21 in.
      const fold = await box(ui, ".m-tfold");
      const field = await box(ui, ".m-tsfield");
      expect([Math.round(fold.x), Math.round(fold.width), Math.round(field.x - fold.x - fold.width), Math.round(390 - field.x - field.width), Math.round(field.height)])
        .toEqual([21, 50, 10, 21, 50]);
      // Opening Search leaves the keyboard down (search A).
      await sleep(200);
      expect(await ui.page.evaluate(() => document.activeElement?.classList.contains("m-sinput") ?? false)).toBe(false);
      // The results are Search's own (mobileSearch.test.js pins them): the
      // project, its files by name from fs_search on its server, a command;
      // the project's name is the query, so all three answer it.
      await ui.page.fill(".m-sinput", "conch");
      await ui.page.waitForSelector('.m-srow[data-kind="file"]');
      expect(await texts(ui, '.m-srow[data-kind="project"] .m-srow-title')).toEqual(["conch"]);
      expect(await ui.page.textContent('.m-srow[data-kind="file"] mark')).toBe("conch");
      expect(ui.backend.callsOf("fs_search")).toContainEqual({ root: "/Users/hutson/code/conch", query: "conch", conn: STUDIO });
      expect(await texts(ui, '.m-srow[data-kind="command"] .m-srow-title')).toContain("New agent in conch");
      await ui.page.click('.m-srow[data-kind="project"][data-key="p1"]');
      expect((await ui.page.textContent("#status-path")).trim()).toBe("conch");
      expect((await view(ui)).tab).toBe("projects");
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Search");
      await ui.page.click(".m-nav .m-back"); // back where it came from: Search
      expect(await ui.page.textContent(".m-ltitle")).toBe("Search");
      await ui.page.click(".m-tfold");
      await ui.page.waitForSelector(".m-tsearch", { state: "visible" });
      expect(await ui.page.isVisible(".m-tsfield")).toBe(false);
      expect(await ui.page.textContent(".m-ltitle")).toBe("Projects");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Settings on the phone leave out what only works on a desktop", async () => {
    const ui = await bootPhone(pw);
    try {
      // Settings' Terminal row opens today's Terminal pane over the list of
      // panes, with a way back to it (iOS Settings' shape).
      await ui.page.click("#m-tab-settings");
      await ui.page.click('[data-row="terminal"]');
      await ui.page.waitForSelector(".settings-modal");
      expect(await ui.page.isVisible(".settings-rail")).toBe(false);
      expect(await ui.page.textContent(".settings-head .modal-title")).toBe("Terminal");
      const labels = await texts(ui, ".settings-pane .settings-label");
      expect(labels).toContain("Scrollback");
      for (const gone of ["Quick terminal", "Hotkey", "Offer tmux at launch", "tmux"])
        expect(labels).not.toContain(gone);
      await ui.page.click(".settings-back");
      expect(await ui.page.isVisible(".settings-rail")).toBe(true);
      const rail = await texts(ui, ".settings-tab");
      expect(rail.some((t) => /CLI|Updates/.test(t))).toBe(false);
      expect(rail.some((t) => /Terminal/.test(t))).toBe(true);
      await ui.page.click(".settings-tab:has-text('Editor')");
      const ed = await texts(ui, ".settings-pane .settings-label");
      expect(ed).toContain("Word wrap");
      for (const gone of ["Contextual hints", "AI inline completion", "Files the editor can't show"])
        expect(ed).not.toContain(gone);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("with the keyboard up, the search field rides on it and the lists and drawers end on it, still scrolling", async () => {
    const ui = await bootPhone(pw);
    try {
      const KB = 336;
      const top = 844 - KB;
      await ui.page.click(".m-tsearch");
      await keyboard(ui, KB);
      const bar = await box(ui, ".m-tabbar");
      expect(Math.round(bar.y + bar.height)).toBe(top - 10);
      const screen = await box(ui, ".m-screen");
      expect(Math.round(screen.y + screen.height)).toBeLessThanOrEqual(top);
      await ui.page.click(".m-tfold");
      // A drawer stands on the keyboard and scrolls its own content.
      await ui.page.click("#m-tab-settings");
      await ui.page.click('[data-row="terminal"]');
      await ui.page.waitForSelector(".settings-modal");
      await sleep(400); // the sheet's slide-in
      const sheet = await box(ui, ".settings-modal");
      expect(Math.round(sheet.y + sheet.height)).toBeLessThanOrEqual(top);
      // Settings' Terminal row opens the Terminal pane: content to scroll.
      const panes = await ui.page.$eval(".settings-panes", (e) => ({ scroll: e.scrollHeight, client: e.clientHeight, ov: getComputedStyle(e).overflowY }));
      expect(panes.scroll).toBeGreaterThan(panes.client);
      expect(["auto", "scroll"]).toContain(panes.ov);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});

describe.skipIf(!ready)("the shell, on the mockups' world", () => {
  test("the tabs switch, each keeping its own stack; a tab is a tab in a tablist, selected when it's the one", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-chip").length === 3);
      // Roles and names: the capsule's three tabs and the Search circle are
      // one tablist; the selected one says so.
      const tabs = await ui.page.$$eval('.m-tabs[role="tablist"] [role="tab"], #m-tab-search', (els) =>
        els.map((e) => [e.getAttribute("aria-label"), e.getAttribute("aria-selected")]));
      expect(tabs.map(([name]) => name.replace(/,.*/, ""))).toEqual(["Now", "Projects", "Settings", "Search"]);
      expect(tabs.map(([, sel]) => sel)).toEqual(["true", "false", "false", "false"]);
      expect(await ui.page.getAttribute('.m-tabs[role="tablist"]', "aria-owns")).toBe("m-tab-search");
      expect(await ui.page.getAttribute('.m-tabs[role="tablist"]', "aria-label")).toBe("Tabs");
      for (const [tab, title] of [["projects", "Projects"], ["settings", "Settings"], ["search", "Search"]]) {
        await ui.page.click(`#m-tab-${tab}`);
        expect(await view(ui)).toEqual({ tab, view: tab });
        expect(await ui.page.textContent(".m-ltitle")).toBe(title);
        expect(await ui.page.getAttribute(`#m-tab-${tab}`, "aria-selected")).toBe("true");
      }
      // Off Search by its folded circle: back to the tab you were on.
      await ui.page.click(".m-tfold");
      expect(await view(ui)).toEqual({ tab: "settings", view: "settings" });
      // Projects: every server's projects, under its name and its health
      // (the screen itself is pinned in mobileProjects.test.js).
      await ui.page.click("#m-tab-projects");
      expect(await texts(ui, ".m-psec[data-server] h2")).toEqual(["studio", "box", "pi"]);
      expect(await texts(ui, ".m-psec[data-server] .m-health")).toEqual(["Connected", "Connected", "Disconnected"]);
      // Its own stack: a server's page pushed on Settings is still there
      // after a trip to Now; tapping the tab you're on pops it to its root.
      // Settings' pages hide the bar (settings B, note 1), so the trip away
      // is the tab's own click, from script.
      const tab = (t) => ui.page.evaluate((t) => document.getElementById(`m-tab-${t}`).click(), t);
      await ui.page.click("#m-tab-settings");
      await ui.page.click('.m-srow[data-server]:has-text("box")');
      expect(await ui.page.textContent(".m-ltitle")).toBe("box");
      await tab("now");
      expect(await ui.page.textContent(".m-ltitle")).toBe("Now");
      await tab("settings");
      expect(await ui.page.textContent(".m-ltitle")).toBe("box");
      await tab("settings");
      expect(await ui.page.textContent(".m-ltitle")).toBe("Settings");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("pushed screens hide the tab bar and the accessory (Q2, Q10); the accessory opens the last session on Projects, under its project", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      await ui.page.click("#m-tab-projects");
      await ui.page.click('.m-prow[data-project="termhut"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      await visitSession(ui);
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false);
      expect(await ui.page.isVisible(".m-tacc")).toBe(false);
      expect(await ui.page.evaluate(() => document.body.hasAttribute("data-macc"))).toBe(false);
      await ui.page.click(".m-nav .m-back");
      await ui.page.waitForSelector(".m-tacc", { state: "visible" });
      const nav = await ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));
      expect(nav.last.view).toBe("session");
      expect(nav.last.ref).toMatch(/^hutson@studio:\d+\/termhut\/term:/);
      // Settings' pages hide the bar and the accessory (settings B, note 1);
      // Settings' root keeps both.
      await ui.page.click("#m-tab-settings");
      await ui.page.click('[data-row="deviceKey"]');
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false);
      expect(await ui.page.isVisible(".m-tacc")).toBe(false);
      await ui.page.click(".m-nav .m-back");
      expect(await ui.page.isVisible(".m-tabbar")).toBe(true);
      await ui.page.waitForSelector(".m-tacc", { state: "visible" });
      // Tapped: the session, pushed onto Projects under its project.
      await ui.page.click(".m-tacc");
      await ui.page.waitForSelector("#terminal-pane", { state: "visible" });
      expect((await view(ui)).tab).toBe("projects");
      const after = await ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));
      expect(after.route).toEqual(nav.last);
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false);
      expect(await ui.page.getAttribute(".m-ses-back", "aria-label")).toBe("Back to conch");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("scrolled, the chrome steps back: the bar minimizes past 44pt with the accessory inline, the large title goes inline; up brings the bar back (now B)", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      await ui.page.click("#m-tab-projects");
      await ui.page.click('.m-prow[data-project="termhut"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      await visitSession(ui);
      await ui.page.click(".m-nav .m-back");
      await ui.page.waitForSelector(".m-tacc", { state: "visible" });
      await tallList(ui);
      const min = () => ui.page.getAttribute(".m-tabbar", "data-min");
      const inline = () => ui.page.evaluate(() => document.body.hasAttribute("data-mtitle"));
      await scrollTo(ui, 30);
      expect([await min(), await inline()]).toEqual(["", false]);
      expect(await ui.page.$eval(".m-ntitle", (e) => getComputedStyle(e).opacity)).toBe("0");
      await scrollTo(ui, 352);
      expect([await min(), await inline()]).toEqual(["1", true]);
      expect(await ui.page.textContent(".m-ntitle")).toBe("Projects");
      await sleep(400); // the title's fade, the bar's change of shape
      expect(await ui.page.$eval(".m-ntitle", (e) => getComputedStyle(e).opacity)).toBe("1");
      // now B: the tab's 48 circle, the accessory inline, Search; 21 in.
      const tab = await box(ui, ".m-tab.on");
      const acc = await box(ui, ".m-tacc");
      const search = await box(ui, ".m-tsearch");
      expect([Math.round(tab.x), Math.round(tab.width), Math.round(tab.height)]).toEqual([21, 48, 48]);
      expect([Math.round(acc.x - tab.x - tab.width), Math.round(acc.y), Math.round(acc.height)]).toEqual([10, Math.round(tab.y), 48]);
      expect([Math.round(search.x - acc.x - acc.width), Math.round(search.width), Math.round(390 - search.x - search.width)]).toEqual([10, 48, 21]);
      expect(await ui.page.isVisible(".m-tab:not(.on)")).toBe(false);
      // Up a little brings the bar back; the title stays inline until the top.
      await scrollTo(ui, 300);
      expect([await min(), await inline()]).toEqual(["", true]);
      await scrollTo(ui, 352);
      expect(await min()).toBe("1");
      // A tap on the minimized circle brings it back too.
      await ui.page.click(".m-tab.on");
      expect(await min()).toBe("");
      expect((await view(ui)).tab).toBe("projects");
      await scrollTo(ui, 0);
      expect([await min(), await inline()]).toEqual(["", false]);
      // A pushed screen has neither.
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("m-keyboard fires on window as the keyboard shows and hides, and when the screen goes short", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      await ui.page.evaluate(() => {
        window.__kb = [];
        window.addEventListener("m-keyboard", (e) => window.__kb.push(e.detail));
      });
      const vv = (h) => ui.page.evaluate((h) => {
        if (h == null) delete window.visualViewport.height;
        else Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => h });
        window.visualViewport.dispatchEvent(new Event("resize"));
      }, h);
      await vv(844 - 336);
      await vv(844 - 330); // the same keyboard, a little shorter: no news
      await vv(200); // on its side
      await vv(null);
      expect(await ui.page.evaluate(() => window.__kb)).toEqual([
        { up: true, short: false }, { up: true, short: true }, { up: false, short: false },
      ]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("every bar item is at least 44×44 and named, in each of the bar's shapes", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      await ui.page.click("#m-tab-projects");
      await ui.page.click('.m-prow[data-project="termhut"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      await visitSession(ui);
      await ui.page.click(".m-nav .m-back");
      await ui.page.waitForSelector(".m-tacc", { state: "visible" });
      const check = async () => {
        const items = await ui.page.$$eval(".m-tabbar button", (els) => els
          .filter((e) => e.getClientRects().length > 0)
          .map((e) => {
            const r = e.getBoundingClientRect();
            return { name: e.getAttribute("aria-label") ?? e.textContent.trim(), w: r.width, h: r.height };
          }));
        expect(items.length).toBeGreaterThan(0);
        for (const it of items) {
          expect(it.name).toBeTruthy();
          expect(it.w).toBeGreaterThanOrEqual(44);
          expect(it.h).toBeGreaterThanOrEqual(44);
        }
        return items.map((it) => it.name);
      };
      const full = await check();
      // The accessory first: VoiceOver reads it, then the tabs (accessibility H).
      expect(full).toEqual([expect.stringMatching(/^Back to .+ in conch/), expect.stringMatching(/^Now/), "Projects", "Settings", "Search"]);
      await tallList(ui);
      await scrollTo(ui, 30);
      await scrollTo(ui, 352);
      await sleep(400);
      expect((await check()).length).toBe(3); // the tab, the accessory, Search
      await ui.page.click("#m-tab-search");
      expect(await check()).toEqual(["Tabs: Now, Projects, Settings"]);
      expect((await box(ui, ".m-sinput")).height).toBeGreaterThanOrEqual(44);
      expect(Math.round((await box(ui, ".m-tsfield")).height)).toBe(50);
      // The rest of the page names its buttons too.
      expect(await ui.page.locator(".m-tabbar").ariaSnapshot()).not.toMatch(/button\s*$/m);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Reduce Motion: the bar changes shape without a slide; Reduce Transparency: no blur, a 1px border", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      const glass = [".m-tabs", ".m-tsearch"];
      // Reduce Motion: the app cuts every transition to 0.01ms (index.html).
      const look = (sel) => ui.page.$eval(sel, (e) => {
        const s = getComputedStyle(e);
        return { filter: s.backdropFilter, border: s.borderTopWidth, transition: parseFloat(s.transitionDuration) < 0.01 ? "0s" : s.transitionDuration };
      });
      expect((await look(".m-tabs")).filter).toContain("blur");
      expect((await look(".m-tabs")).transition).not.toBe("0s");
      await ui.page.emulateMedia({ reducedMotion: "reduce" });
      for (const sel of glass) expect((await look(sel)).transition).toBe("0s");
      expect(await ui.page.$eval(".m-ntitle", (e) => parseFloat(getComputedStyle(e).transitionDuration))).toBeLessThan(0.01);
      await ui.page.evaluate(async () => (await import("/src/settings.js")).setSettings({ transparency: 0 }));
      await ui.page.waitForFunction(() => document.documentElement.dataset.glass === "solid");
      await ui.page.waitForFunction(() => getComputedStyle(document.querySelector(".m-tabs")).backdropFilter === "none");
      for (const sel of glass) {
        const l = await look(sel);
        expect(l.filter).toBe("none");
        expect(l.border).toBe("1px");
      }
      await ui.page.click("#m-tab-search");
      for (const sel of [".m-tfold", ".m-tsfield"]) {
        const l = await look(sel);
        expect([l.filter, l.border]).toEqual(["none", "1px"]);
      }
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the large content viewer's hook: a long press on a bar item shows it while the viewer applies, follows the finger, and the lift selects", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      await ui.page.evaluate(async () => {
        const { setLargeContentViewer } = await import("/src/mobileTabBar.js");
        window.__lcv = [];
        window.__ax = false;
        setLargeContentViewer({
          when: () => window.__ax,
          show: (it) => window.__lcv.push(["show", it.label, !!it.icon]),
          hide: () => window.__lcv.push(["hide"]),
        });
      });
      const at = async (sel) => {
        const r = await box(ui, sel);
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      };
      const now = await at("#m-tab-now");
      const settings = await at("#m-tab-settings");
      // Not at an accessibility size: a long press does nothing of its own.
      await ui.page.mouse.move(now.x, now.y);
      await ui.page.mouse.down();
      await sleep(650);
      await ui.page.mouse.up();
      expect(await ui.page.evaluate(() => window.__lcv)).toEqual([]);
      await ui.page.evaluate(() => (window.__ax = true));
      await ui.page.mouse.move(now.x, now.y);
      await ui.page.mouse.down();
      await sleep(650);
      await ui.page.mouse.move(settings.x, settings.y, { steps: 4 });
      await ui.page.mouse.up();
      await ui.page.waitForFunction(() => document.body.dataset.mtab === "settings");
      expect(await ui.page.evaluate(() => window.__lcv)).toEqual([
        ["show", "Now", true], ["show", "Projects", true], ["show", "Settings", true], ["hide"],
      ]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
