// The glass sidebar shell (docs/mockups/sidebar/index.html, plan.md): one
// toggle with two homes, the crumb capsule on the main panel's left edge,
// peek from the window's left edge, a 200–420px resize around a 264px
// default, the Files / Changes segmented control with its dirty-file count,
// the always-there filter bar under the tabs and its New menu, the crumb menus as
// popovers under their crumb, the off-macOS (html.csd) toggle group, and
// Transparency at 0 swapping the glass for the solid fallback.
//
// Geometry is read off the live page once the project has booted (the tree
// has listed the root), never off the static HTML: the toggle group's width
// and the --sbw width are applied by script at boot. html.sb-anim is only set
// around a requested slide, so after a toggle we wait for the transition to
// settle before reading boxes.
//
// The backend is harness.js's fake; nothing touches a real host.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/home/me/proj";
const row = (name) => `#tree-root .tree-item[data-path="${ROOT}/${name}"]`;

// html.csd is decided by index.html's head script from __TAURI__ and the UA;
// the harness is a plain browser (html.web), so a test that wants the
// off-macOS chrome adds the class as soon as <html> exists — before the head
// script and before titlebar.js moves search and settings into the group.
const CSD = [
  () => {
    const add = () => document.documentElement?.classList.add("csd") ?? null;
    if (document.documentElement) return add();
    new MutationObserver((_, o) => {
      if (!document.documentElement) return;
      add();
      o.disconnect();
    }).observe(document, { childList: true });
  },
];

async function boot({ init = null } = {}) {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ anchors: [{ id: "a1", name: "proj", path: ROOT }], activeAnchorId: "a1", rev: 1 }));
    b.on("fs_list", ({ path }) => (path === ROOT
      ? {
          entries: [
            { name: "src", isDir: true, size: 0, mtime: 0 },
            { name: "notes.md", isDir: false, size: 1, mtime: 0 },
            { name: "readme.txt", isDir: false, size: 1, mtime: 0 },
          ],
          capped: false,
          total: 3,
        }
      : { entries: [], capped: false, total: 0 }));
    b.on("fs_create", () => null);
    b.on("git_branches", () => ({ local: [{ name: "main", current: true }], remote: [] }));
  }, init);
  // Booted = the project's tree has listed; the toggle group has been
  // measured by then (titlebar.js runs before the tree's first list).
  await ui.page.waitForSelector(row("notes.md"), { timeout: 15_000 });
  ui.page.setDefaultTimeout(5000);
  return ui;
}

/// Wait out the shell's slide: html.sb-anim comes off 450ms after a toggle
/// or a peek (tree.js animateShell); then the boxes are final.
const settle = (ui) =>
  ui.page.waitForFunction(() => !document.documentElement.classList.contains("sb-anim"), null, { timeout: 3000 });

const box = (ui, sel) =>
  ui.page.evaluate((s) => {
    const e = document.querySelector(s);
    if (!e) return null;
    const r = e.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  }, sel);

const shown = (ui, sel) =>
  ui.page.evaluate((s) => {
    const e = document.querySelector(s);
    return !!e && getComputedStyle(e).visibility === "visible" && getComputedStyle(e).display !== "none";
  }, sel);

const state = (ui) =>
  ui.page.evaluate(() => ({
    files: document.body.dataset.files,
    peek: document.body.dataset.peek !== undefined,
    view: document.getElementById("sidebar").dataset.view ?? "files",
  }));

const near = (a, b, tol = 1) => Math.abs(a - b) <= tol;

/// The open sidebar's visible gap to the panels: its glass edge doesn't read,
/// so the gap is from where its rounded boxes stop (the switcher, the toggle
/// group, the filter bar, all on one right inset) to the panels' left edge —
/// the same 8px as the crumbs' bottom to the panels' top. The resize gutter
/// covers exactly that gap.
async function expectEvenGap(ui) {
  const panes = await box(ui, "#panes");
  const tabs = await box(ui, "#tree-tabs");
  const crumb = await box(ui, "#session-status");
  const sb = await box(ui, "#sidebar");
  expect(near((await box(ui, "#sb-lead")).right, tabs.right)).toBe(true);
  expect(near((await box(ui, "#sb-foot-tools")).right, tabs.right)).toBe(true);
  expect(tabs.right).toBeLessThan(sb.right);
  expect(near(panes.left - tabs.right, 8)).toBe(true);
  expect(near(panes.top - crumb.bottom, panes.left - tabs.right)).toBe(true);
  const g = await box(ui, "#sidebar-gutter");
  expect(near(g.left, tabs.right)).toBe(true);
  expect(near(g.right, panes.left)).toBe(true);
}

/// The toggle group (toggle, bell, settings) in its open home: on the
/// sidebar's top row, at its right end.
async function expectOpenHome(ui) {
  const sb = await box(ui, "#sidebar");
  const t = await box(ui, "#sb-lead");
  expect(sb.left).toBe(0);
  expect(t.right).toBeLessThanOrEqual(sb.right);
  expect(sb.right - t.right).toBeLessThanOrEqual(16); // the row's right end, not its middle
  expect(t.top).toBeGreaterThanOrEqual(sb.top);
  expect(t.bottom).toBeLessThanOrEqual(sb.top + 44); // the 44px top row
}

/// The toggle group in its closed home: at the window's edge, left of the crumbs.
async function expectClosedHome(ui) {
  const t = await box(ui, "#sb-lead");
  const cap = await box(ui, "#session-status");
  expect(t.left).toBeLessThan(40);
  expect(t.right).toBeLessThanOrEqual(cap.left);
  expect(near(t.top + t.height / 2, cap.top + cap.height / 2, 2)).toBe(true); // one row
}

describe.skipIf(!ready)("glass sidebar", () => {
  test("the toggle and ⌘B close and reopen it, and the toggle moves between its two homes", async () => {
    const ui = await boot();
    try {
      expect((await state(ui)).files).toBe("on");
      expect(await shown(ui, "#sidebar")).toBe(true);
      await expectOpenHome(ui);
      expect(await ui.page.getAttribute("#files-toggle", "title")).toContain("Hide sidebar");

      await ui.page.click("#files-toggle");
      await settle(ui);
      expect((await state(ui)).files).toBe("off");
      expect(await shown(ui, "#sidebar")).toBe(false);
      expect((await box(ui, "#sidebar")).right).toBeLessThanOrEqual(0); // slid out left
      await expectClosedHome(ui);
      expect(await ui.page.getAttribute("#files-toggle", "title")).toContain("Show sidebar");

      await ui.page.click("#files-toggle");
      await settle(ui);
      expect((await state(ui)).files).toBe("on");
      await expectOpenHome(ui);

      // ⌘B (keys.js) goes through the same toggle.
      await ui.page.keyboard.press("Meta+b");
      await settle(ui);
      expect((await state(ui)).files).toBe("off");
      await expectClosedHome(ui);
      await ui.page.keyboard.press("Meta+b");
      await settle(ui);
      expect((await state(ui)).files).toBe("on");
      await expectOpenHome(ui);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the toggle group (toggle, bell, settings) wears the crumbs' well (.tb-cap) open and closed, as do the switcher, the filter and New / ⋯", async () => {
    const ui = await boot();
    try {
      const capped = () => ui.page.evaluate(() => document.getElementById("sb-lead").classList.contains("tb-cap"));
      const look = (sel) => ui.page.evaluate((s) => {
        const cs = getComputedStyle(document.querySelector(s));
        return { bg: cs.backgroundColor, radius: cs.borderTopLeftRadius, shadow: cs.boxShadow };
      }, sel);
      // Bear's recessed well: a 10px corner, a translucent fill, inset edges.
      const well = await look("#session-status");
      expect(well.radius).toBe("10px");
      expect(well.shadow).toContain("inset");
      expect(await capped()).toBe(true);
      expect(await look("#sb-lead")).toEqual(well);
      // The bell is the group's middle button, in the one well (no capsule of
      // its own on the right), and the group is three buttons wide: 5.375rem.
      expect(await ui.page.evaluate(() => [...document.getElementById("sb-lead").children].map((e) => e.id)))
        .toEqual(["files-toggle", "notify-btn", "settings-btn"]);
      expect(await ui.page.$("#tb-notify")).toBe(null);
      expect(near((await box(ui, "#sb-lead")).width, 86)).toBe(true);
      for (const sel of ["#tree-tabs", "#tree-filter", "#sb-foot-tools"]) expect(await look(sel)).toEqual(well);
      const open = await box(ui, "#sb-lead");
      await ui.page.click("#files-toggle");
      await settle(ui);
      expect(await capped()).toBe(true);
      // Open or closed the group keeps its width and its row's centre, so
      // --lead-w, the slides and the traffic-light centring hold.
      const t = await box(ui, "#sb-lead");
      expect(near(t.width, open.width)).toBe(true);
      expect(near(t.top + t.height / 2, open.top + open.height / 2)).toBe(true);
      expect(await look("#sb-lead")).toEqual(well);
      const cap = await box(ui, "#session-status");
      expect(near(t.height, cap.height)).toBe(true);
      expect(near(t.top, cap.top)).toBe(true);
      await ui.page.click("#files-toggle");
      await settle(ui);
      expect(near((await box(ui, "#sb-lead")).width, open.width)).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the crumb capsule sits on the main panel's left edge, and clears the toggle when closed", async () => {
    const ui = await boot();
    try {
      const open = { cap: await box(ui, "#session-status"), panes: await box(ui, "#panes"), bar: await box(ui, "#titlebar") };
      // One panel keeps the 8px gap past the sidebar's boxes, and the crumb
      // row starts on its edge.
      expect(near(open.cap.left, open.bar.left)).toBe(true);
      await expectEvenGap(ui);
      expect(near(open.bar.left, open.panes.left)).toBe(true);

      await ui.page.click("#files-toggle");
      await settle(ui);
      const closed = { cap: await box(ui, "#session-status"), panes: await box(ui, "#panes"), bar: await box(ui, "#titlebar") };
      // The lone panel runs to the window's edge (its gap inside it); the
      // crumb row keeps --sb-gap, the capsule sliding (by transform, mockup
      // .tbar>.cap:first-child) just past the toggle.
      expect(closed.panes.left).toBe(0);
      expect(closed.bar.left).toBe(8);
      const t = await box(ui, "#sb-lead");
      expect(closed.cap.left).toBeGreaterThanOrEqual(t.right);
      expect(closed.cap.left - t.right).toBeLessThanOrEqual(12);
      expect(await ui.page.evaluate(() => getComputedStyle(document.getElementById("session-status")).transform)).not.toBe("none");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("no crumb's box overlaps a separator, with a branch shown", async () => {
    const ui = await boot();
    try {
      ui.backend.emit("git://status", { root: ROOT, snapshot: { branch: "main", entries: [] } });
      await ui.page.waitForSelector("#status-git-sep:not([hidden])");
      await ui.page.waitForFunction(() => document.getElementById("status-git").getBoundingClientRect().width > 0);
      const gaps = await ui.page.evaluate(() => {
        const cap = document.getElementById("session-status");
        const kids = [...cap.children].filter((e) => !e.hidden && e.getBoundingClientRect().width > 0);
        const out = [];
        kids.forEach((e, i) => {
          if (!e.classList.contains("crumb-sep")) return;
          const s = e.getBoundingClientRect();
          const prev = kids[i - 1].getBoundingClientRect();
          const next = kids[i + 1].getBoundingClientRect();
          out.push({ before: s.left - prev.right, after: next.left - s.right });
        });
        return out;
      });
      expect(gaps.length).toBe(2); // server › project › branch
      for (const g of gaps) {
        expect(g.before).toBeGreaterThanOrEqual(3.5); // the separators' 4px margin
        expect(g.after).toBeGreaterThanOrEqual(3.5);
      }
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the crumbs left of the last one are muted until hovered", async () => {
    const ui = await boot();
    try {
      // Every direct child of a crumb, at rest (opacity settles after 0.15s).
      const dim = (sel) =>
        ui.page.evaluate((s) => [...document.querySelector(s).children]
          .filter((e) => getComputedStyle(e).display !== "none")
          .map((e) => getComputedStyle(e).opacity), sel);
      const settled = (sel, want) =>
        ui.page.waitForFunction(([s, w]) => [...document.querySelector(s).children]
          .filter((e) => getComputedStyle(e).display !== "none")
          .every((e) => getComputedStyle(e).opacity === w), [sel, want], { timeout: 3000 });
      // No repo: the project is last — the server is muted, the project isn't.
      ui.backend.emit("git://status", { root: ROOT, snapshot: { error: "not a git repository" } });
      await ui.page.waitForFunction(() => document.getElementById("status-path-text").textContent === "proj");
      await settled("#status-server", "0.5");
      await settled("#status-path", "1");
      // A branch: server and project muted, the branch full.
      ui.backend.emit("git://status", { root: ROOT, snapshot: { branch: "main", entries: [] } });
      await ui.page.waitForSelector("#status-git-sep:not([hidden])");
      await settled("#status-path", "0.5");
      await settled("#status-server", "0.5");
      expect((await dim("#status-git")).every((o) => o === "1")).toBe(true);
      expect(await ui.page.evaluate(() => getComputedStyle(document.querySelector(".crumb-sep")).opacity)).toBe("0.5");
      // Hover brings a muted crumb back, its pill with it.
      await ui.page.hover("#status-path");
      await settled("#status-path", "1");
      expect(await ui.page.evaluate(() => getComputedStyle(document.getElementById("status-path")).backgroundColor))
        .not.toBe("rgba(0, 0, 0, 0)");
      await ui.page.mouse.move(600, 400);
      await settled("#status-path", "0.5");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("closed, the left edge peeks the sidebar over the content; leaving drops it, the toggle pins it", async () => {
    const ui = await boot();
    try {
      await ui.page.click("#files-toggle");
      await settle(ui);
      const panesClosed = await box(ui, "#panes");
      const edge = await box(ui, "#sb-edge");
      expect(edge.left).toBe(0);
      expect(edge.width).toBeGreaterThan(0);

      // Hover the hot zone: the sidebar slides back in as an overlay.
      await ui.page.mouse.move(400, 400);
      await ui.page.mouse.move(edge.left + 2, edge.top + 200);
      await ui.page.waitForFunction(() => document.body.dataset.peek !== undefined);
      await settle(ui);
      expect(await shown(ui, "#sidebar")).toBe(true);
      expect((await box(ui, "#sidebar")).left).toBe(0);
      expect((await state(ui)).files).toBe("off");
      expect((await box(ui, "#panes")).left).toBe(panesClosed.left); // over, not beside
      await expectOpenHome(ui); // a peek shows the toggle's open home

      // Leave across the sidebar onto the content: it slides away.
      await ui.page.mouse.move(120, edge.top + 200, { steps: 4 });
      await ui.page.mouse.move(800, edge.top + 200, { steps: 6 });
      await ui.page.waitForFunction(() => document.body.dataset.peek === undefined);
      await settle(ui);
      expect(await shown(ui, "#sidebar")).toBe(false);

      // Peek again, then the toggle pins it open.
      await ui.page.mouse.move(edge.left + 2, edge.top + 300);
      await ui.page.waitForFunction(() => document.body.dataset.peek !== undefined);
      await settle(ui);
      await ui.page.click("#files-toggle");
      await settle(ui);
      expect(await state(ui)).toMatchObject({ files: "on", peek: false });
      expect(await shown(ui, "#sidebar")).toBe(true);
      await expectEvenGap(ui);

      // Pinned, leaving no longer hides it.
      await ui.page.mouse.move(800, 400, { steps: 4 });
      await ui.page.waitForTimeout(200);
      expect((await state(ui)).files).toBe("on");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Escape drops a peek", async () => {
    const ui = await boot();
    try {
      await ui.page.click("#files-toggle");
      await settle(ui);
      const edge = await box(ui, "#sb-edge");
      await ui.page.mouse.move(edge.left + 2, edge.top + 200);
      await ui.page.waitForFunction(() => document.body.dataset.peek !== undefined);
      await ui.page.keyboard.press("Escape");
      await ui.page.waitForFunction(() => document.body.dataset.peek === undefined);
      expect((await state(ui)).files).toBe("off");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the gutter drag resizes within 200–420px and a double-click resets to 264px", async () => {
    const ui = await boot();
    try {
      const width = async () => (await box(ui, "#sidebar")).width;
      expect(await width()).toBe(264);
      const g = await box(ui, "#sidebar-gutter");
      const y = g.top + 400;
      const drag = async (fromX, toX) => {
        await ui.page.mouse.move(fromX, y);
        await ui.page.mouse.down();
        await ui.page.mouse.move(toX, y, { steps: 8 });
        await ui.page.mouse.up();
      };
      await drag(g.left + g.width / 2, 330);
      expect(near(await width(), 330)).toBe(true);
      expect(near((await box(ui, "#panes")).left, (await width()) + 4)).toBe(true); // the main column follows
      await expectEvenGap(ui);
      expect(near((await box(ui, "#session-status")).left, (await box(ui, "#panes")).left)).toBe(true);
      await expectOpenHome(ui);

      let gg = await box(ui, "#sidebar-gutter");
      await drag(gg.left + gg.width / 2, 40);
      expect(await width()).toBe(200);
      gg = await box(ui, "#sidebar-gutter");
      await drag(gg.left + gg.width / 2, 900);
      expect(await width()).toBe(420);
      expect(await ui.page.evaluate(() => document.documentElement.style.getPropertyValue("--sbw"))).toBe("420px");
      // No drag state left behind.
      expect(await ui.page.evaluate(() => document.documentElement.classList.contains("sb-dragging"))).toBe(false);

      gg = await box(ui, "#sidebar-gutter");
      await ui.page.mouse.dblclick(gg.left + gg.width / 2, y);
      expect(await width()).toBe(264);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Files / Changes switches the view and Changes counts each dirty file once", async () => {
    const ui = await boot();
    try {
      expect(await ui.page.locator("#git-count").isHidden()).toBe(true);
      ui.backend.emit("git://status", {
        root: ROOT,
        snapshot: {
          branch: "main",
          entries: [
            { path: "notes.md", status: "M", index: "M", work: "M" }, // staged and changed again: one file
            { path: "readme.txt", status: "M", work: "M" },
            { path: "src/new.rs", status: "?", work: "?" },
          ],
        },
      });
      await ui.page.waitForSelector("#git-count:not([hidden])");
      expect(await ui.page.textContent("#git-count")).toBe("3");

      await ui.page.click("#git-toggle");
      await ui.page.waitForFunction(() => document.getElementById("sidebar").dataset.view === "git");
      expect(await ui.page.getAttribute("#git-toggle", "aria-pressed")).toBe("true");
      expect(await ui.page.getAttribute("#files-view", "aria-pressed")).toBe("false");
      await ui.page.waitForSelector("#git-root .gitem[data-path]");
      expect(await ui.page.getAttribute("#tree-filter-input", "placeholder")).toBe("Filter changes");
      // The headers read as the mockup's, stage-all riding on Changes.
      const sections = await ui.page.locator("#git-root .git-section").allTextContents();
      expect(sections.slice(0, 2).map((s) => s.trim())).toEqual(["Staged", "Changes"]);
      expect(await ui.page.locator("#git-root .git-section #git-stage-all").count()).toBe(1);

      await ui.page.click("#files-view");
      await ui.page.waitForFunction(() => document.getElementById("sidebar").dataset.view !== "git");
      expect(await ui.page.getAttribute("#tree-filter-input", "placeholder")).toBe("Filter files");

      // Clean again: the count goes away.
      ui.backend.emit("git://status", { root: ROOT, snapshot: { branch: "main", entries: [] } });
      await ui.page.waitForSelector("#git-count", { state: "hidden" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the commit row is round icon buttons, Commit (codicon git-commit) alone at its right end, named for screen readers", async () => {
    const ui = await boot();
    try {
      ui.backend.emit("git://status", {
        root: ROOT,
        snapshot: { branch: "main", entries: [{ path: "notes.md", status: "M", index: "M" }] },
      });
      await ui.page.waitForSelector("#git-count:not([hidden])");
      await ui.page.click("#git-toggle");
      await ui.page.waitForFunction(() => document.getElementById("sidebar").dataset.view === "git");
      const btn = ui.page.getByRole("button", { name: "Commit", exact: true });
      expect(await btn.getAttribute("id")).toBe("git-commit-btn");
      expect(await btn.getAttribute("title")).toBe("Commit (⌘↵)");
      expect((await btn.textContent()).trim()).toBe(""); // icon only
      expect(await ui.page.locator("#git-commit-btn svg path").count()).toBe(1);
      expect(await ui.page.locator("#git-stash svg path").count()).toBe(1); // codicon git-stash
      // One row of 28px buttons; Commit at the row's right end, after stash.
      const row = await box(ui, "#git-commit-row");
      const c = await box(ui, "#git-commit-btn");
      const st = await box(ui, "#git-stash");
      expect(near(c.width, 28) && near(c.height, 28)).toBe(true);
      expect(near(st.width, 28)).toBe(true);
      expect(near(c.right, row.right)).toBe(true);
      expect(st.right).toBeLessThan(c.left);
      // Disabled with no message; enabled with one; the icon is the full
      // foreground, not the old dark-on-accent label.
      expect(await btn.isDisabled()).toBe(true);
      await ui.page.fill("#git-commit-msg", "fix: a thing");
      expect(await btn.isDisabled()).toBe(false);
      const colors = await ui.page.evaluate(() => {
        const s = (id) => getComputedStyle(document.getElementById(id));
        return { btn: s("git-commit-btn").color, text: s("git-commit-msg").color };
      });
      expect(colors.btn).toBe(colors.text);
      // Amend renames it.
      await ui.page.check("#git-amend");
      await ui.page.getByRole("button", { name: "Amend", exact: true }).waitFor();
      expect(await ui.page.getAttribute("#git-commit-btn", "title")).toBe("Amend (⌘↵)");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the filter bar sits between the tabs and the tree, and narrows both views", async () => {
    const ui = await boot();
    try {
      const input = ui.page.locator("#tree-filter-input");
      expect(await input.isVisible()).toBe(true); // always there on the desktop
      const [tabs, bar, tree] = [await box(ui, "#tree-tabs"), await box(ui, "#sb-foot"), await box(ui, "#tree-root")];
      expect(bar.top).toBeGreaterThanOrEqual(tabs.bottom);
      expect(tree.top).toBeGreaterThanOrEqual(bar.bottom);
      await input.fill("notes");
      await ui.page.waitForFunction((r) => {
        const hidden = (sel) => { const e = document.querySelector(sel); return !e || e.offsetParent === null; };
        return hidden(r.readme) && !hidden(r.notes);
      }, { readme: row("readme.txt"), notes: row("notes.md") });
      await input.press("Escape");
      await ui.page.waitForFunction((sel) => document.querySelector(sel)?.offsetParent !== null, row("readme.txt"));
      expect(await input.inputValue()).toBe("");

      ui.backend.emit("git://status", {
        root: ROOT,
        snapshot: { branch: "main", entries: [
          { path: "notes.md", status: "M", work: "M" },
          { path: "readme.txt", status: "M", work: "M" },
        ] },
      });
      await ui.page.click("#git-toggle");
      await ui.page.waitForFunction(() => document.querySelectorAll("#git-root .gitem[data-path]").length === 2);
      await input.fill("readme");
      await ui.page.waitForFunction(() => {
        const rows = [...document.querySelectorAll("#git-root .gitem[data-path]")].map((e) => e.dataset.path);
        return rows.length === 1 && rows[0].endsWith("readme.txt");
      });
      await input.fill("zzz-nothing");
      await ui.page.waitForSelector("#git-root .git-empty");
      expect(await ui.page.textContent("#git-root .git-empty")).toBe("no matching changes");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("New ▸ New file creates at the project root, opening downward from the filter bar", async () => {
    const ui = await boot();
    try {
      const btn = await box(ui, "#tree-new-btn");
      await ui.page.click("#tree-new-btn");
      const item = ui.page.locator(".tree-menu button", { hasText: "New file" });
      await item.waitFor();
      expect(await ui.page.$$eval("body > .tree-menu button", (bs) => bs.map((b) => b.textContent.trim())))
        .toEqual(["New file", "New folder", "New BPMN diagram", "New drawing"]);
      const menu = await box(ui, "body > .tree-menu");
      expect(menu.top).toBeGreaterThanOrEqual(btn.bottom); // below the button
      await item.click();
      const edit = ui.page.locator("#tree-root .tree-edit input, #tree-root input.tree-edit").first();
      await edit.waitFor();
      await edit.fill("fresh.txt");
      await edit.press("Enter");
      const until = Date.now() + 3000;
      while (!ui.backend.callsOf("fs_create").length && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      expect(ui.backend.callsOf("fs_create")[0]).toMatchObject({ path: `${ROOT}/fresh.txt`, isDir: false });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("New ▸ New BPMN diagram / New drawing start as Untitled, the stem selected", async () => {
    const ui = await boot();
    try {
      const edit = ui.page.locator("#tree-root input.tree-edit").first();
      await ui.page.click("#tree-new-btn");
      await ui.page.locator(".tree-menu button", { hasText: "New drawing" }).click();
      await edit.waitFor();
      expect(await edit.inputValue()).toBe("Untitled.excalidraw");
      expect(await edit.evaluate((e) => [e.selectionStart, e.selectionEnd])).toEqual([0, 8]);
      await edit.press("Escape");
      await ui.page.click("#tree-new-btn");
      await ui.page.locator(".tree-menu button", { hasText: "New BPMN diagram" }).click();
      await edit.waitFor();
      expect(await edit.inputValue()).toBe("Untitled.bpmn");
      await edit.press("Enter");
      const until = Date.now() + 3000;
      while (!ui.backend.callsOf("fs_create").length && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      expect(ui.backend.callsOf("fs_create")[0]).toMatchObject({ path: `${ROOT}/Untitled.bpmn`, isDir: false });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("each crumb opens its menu as a popover anchored under it", async () => {
    const ui = await boot();
    try {
      ui.backend.emit("git://status", { root: ROOT, snapshot: { branch: "main", entries: [] } });
      await ui.page.waitForFunction(() => document.getElementById("status-git").getBoundingClientRect().width > 0);
      for (const [crumb, menu] of [["#status-server", "#server-menu"], ["#status-path", "#path-menu"], ["#status-git", "#branch-menu"]]) {
        await ui.page.click(crumb);
        await ui.page.waitForSelector(`${menu}.open`);
        expect(await ui.page.getAttribute(crumb, "aria-expanded")).toBe("true");
        const c = await box(ui, crumb);
        const m = await box(ui, menu);
        expect(near(m.left, c.left)).toBe(true);
        expect(m.top).toBeGreaterThanOrEqual(c.bottom);
        expect(m.top - c.bottom).toBeLessThanOrEqual(12);
        await ui.page.keyboard.press("Escape");
        await ui.page.mouse.click(900, 600);
        await ui.page.waitForFunction((s) => !document.querySelector(s).classList.contains("open"), menu);
        expect(await ui.page.getAttribute(crumb, "aria-expanded")).toBe("false");
      }
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("in the browser too, settings joins the toggle (no search button) and the tools capsule is gone", async () => {
    const ui = await boot();
    try {
      const inLead = await ui.page.evaluate(() =>
        [...document.getElementById("sb-lead").children].map((e) => e.id));
      expect(inLead).toEqual(["files-toggle", "notify-btn", "settings-btn"]);
      expect(await shown(ui, "#tb-tools")).toBe(false);
      await ui.page.click("#settings-btn");
      await ui.page.waitForSelector(".settings-modal");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("off macOS (html.csd) settings joins the toggle, with no right-hand tools capsule", async () => {
    const ui = await boot({ init: CSD });
    try {
      expect(await ui.page.evaluate(() => document.documentElement.classList.contains("csd"))).toBe(true);
      const inLead = await ui.page.evaluate(() =>
        [...document.getElementById("sb-lead").children].map((e) => e.id));
      expect(inLead).toEqual(["files-toggle", "notify-btn", "settings-btn"]);
      expect(await shown(ui, "#tb-tools")).toBe(false);
      expect((await box(ui, "#tb-tools")).width).toBe(0);

      // Open: the group ends the sidebar's top row.
      const sb = await box(ui, "#sidebar");
      let lead = await box(ui, "#sb-lead");
      expect(lead.right).toBeLessThanOrEqual(sb.right);
      expect(sb.right - lead.right).toBeLessThanOrEqual(16);
      expect(lead.bottom).toBeLessThanOrEqual(44);
      // One row of three, in order: toggle, bell, settings.
      const t = await box(ui, "#files-toggle");
      const b = await box(ui, "#notify-btn");
      const s = await box(ui, "#settings-btn");
      expect(t.right).toBeLessThanOrEqual(b.left);
      expect(b.right).toBeLessThanOrEqual(s.left);
      expect(near(t.top, b.top)).toBe(true);
      expect(near(t.top, s.top)).toBe(true);

      // Closed: the group starts the window's row, the crumbs right after it.
      await ui.page.click("#files-toggle");
      await settle(ui);
      lead = await box(ui, "#sb-lead");
      const cap = await box(ui, "#session-status");
      expect(lead.left).toBeLessThanOrEqual(12);
      expect(cap.left).toBeGreaterThanOrEqual(lead.right);
      expect(cap.left - lead.right).toBeLessThanOrEqual(14);

      // The moved buttons still work: settings opens the modal.
      await ui.page.click("#settings-btn");
      await ui.page.waitForSelector(".settings-modal");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Transparency is solid off the Mac by default; sliding it up frosts the glass and 0 makes it solid again (no backdrop blur)", async () => {
    const ui = await boot();
    try {
      const glass = () => ui.page.evaluate(() => ({
        mode: document.documentElement.dataset.glass,
        // The sidebar's glass is the sheet under it and the top bar (body::before).
        filter: getComputedStyle(document.body, "::before").backdropFilter,
        capsule: getComputedStyle(document.getElementById("session-status")).backdropFilter,
        sidebar: getComputedStyle(document.getElementById("sidebar")).backdropFilter,
        bar: getComputedStyle(document.getElementById("titlebar"), "::before").backdropFilter,
      }));
      // The browser has no desktop vibrancy behind it, so the default is solid.
      const before = await glass();
      expect(before.mode).toBe("solid");
      expect(before.filter).toBe("none");

      await ui.page.click("#settings-btn");
      await ui.page.waitForSelector(".settings-modal");
      await ui.page.locator(".settings-rail button", { hasText: "Appearance" }).first().click();
      const slide = (v) => ui.page.$eval(".settings-glass input", (i, v) => {
        i.value = String(v);
        i.dispatchEvent(new Event("input", { bubbles: true }));
        i.dispatchEvent(new Event("change", { bubbles: true }));
      }, v);
      await slide(100);
      await ui.page.waitForFunction(() => document.documentElement.dataset.glass === "frost");
      const frost = await glass();
      expect(frost.filter).not.toBe("none");
      // One sheet: the pinned sidebar, the bar and the crumbs' well (pressed
      // into the sheet, Bear's recessed glass) frost nothing of their own.
      expect(frost.capsule).toBe("none");
      expect(frost.sidebar).toBe("none");
      expect(frost.bar).toBe("none");

      await slide(0);
      await ui.page.waitForFunction(() => document.documentElement.dataset.glass === "solid");
      const after = await glass();
      expect(after.filter).toBe("none");
      expect(after.capsule).toBe("none");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
