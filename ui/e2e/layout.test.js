// The minimal first start (topbar.js, Settings ▸ Appearance ▸ Layout) through
// the real UI on harness.js's fake backend: a new install opens with the top
// bar and the sidebar out of the way and no tab row for its one tab; the
// window's top 10px brings the bar in and moving off lets it go, and the
// chevron at its right pins and unpins it (a double-click is the window's);
// the pins in
// Settings put the old chrome back live; and an install from before the
// settings keeps it.
import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath() && process.platform === "darwin";
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing, or not a Mac — skipping layout");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(opts) {
  let pid = 0;
  const ui = await openUi(
    pw,
    (b) => {
      b.on("font_families", () => []);
      b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }],
        activeAnchorId: "l1", servers: [] }));
      b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
      b.on("pty_spawn", () => ++pid);
      b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
      b.on("fs_read_text", ({ withHash }) => (withHash ? { text: "let a = 1;\n", hash: "h" } : "let a = 1;\n"));
    },
    opts?.init ?? null,
    opts,
  );
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForSelector("body[data-topbar]");
  await ui.page.waitForSelector(".panel:not([hidden])");
  ui.attr = (name) => ui.page.evaluate((n) => document.body.getAttribute(n), name);
  ui.headerShown = () =>
    ui.page.$eval(".panel:not([hidden]) .panel-header", (e) => getComputedStyle(e).display !== "none");
  ui.setting = (patch) => ui.page.evaluate(async (p) => (await import("/src/settings.js")).setSettings(p), patch);
  return ui;
}

// The macOS app's chrome (html.mac, the traffic lights at --wc-pad, centred
// on --sb-row) in the harness's plain browser: the class goes on as soon as
// <html> exists, and html.web, which the head script adds, comes off.
const MAC = [
  () => {
    const fix = () => {
      const h = document.documentElement;
      if (!h) return false;
      h.classList.add("mac");
      h.classList.remove("web");
      return true;
    };
    if (!fix()) new MutationObserver((_, o) => fix() && o.disconnect()).observe(document, { childList: true });
    document.addEventListener("DOMContentLoaded", fix);
  },
];

/// Where the outer panels' first lines sit: per visible panel, its frame,
/// its tab row's first item and last button (when shown), the shell's
/// first row centre, text start and the right edge its text may reach
/// (FitAddon keeps the scrollbar's strip clear), and the editor header's
/// row centre, first item and content end.
const lines = (ui) => ui.page.evaluate(async () => {
  const T = await import("/src/terminals.js");
  const shown = (e) => !!e && e.getClientRects().length > 0;
  const box = (e) => e.getBoundingClientRect();
  return [...document.querySelectorAll(".panel:not([hidden])")].map((f) => {
    const F = box(f);
    const inside = (e) => {
      const b = box(e);
      return b.width > 0 && b.left >= F.left - 1 && b.right <= F.right + 1;
    };
    const o = { frame: { left: F.left, top: F.top, right: F.right } };
    const head = f.querySelector(".panel-header");
    if (shown(head)) {
      const items = [...head.children].filter((e) => shown(e) && box(e).width > 0);
      const tab = head.querySelector(".pane-tab");
      o.head = { left: box(items[0]).left, right: box(items.at(-1)).right, mid: box(tab).top + box(tab).height / 2 };
    }
    const host = [...document.querySelectorAll(".term-tab.shown")].find(inside);
    if (host) {
      const s = host.querySelector(".xterm-screen");
      const t = T.termAt(s);
      const cell = t._core._renderService.dimensions.css.cell;
      const sw = t.options.scrollback === 0 ? 0 : t.options.overviewRuler?.width || 14;
      const v = host.querySelector(".xterm-viewport");
      o.term = { mid: box(s).top + cell.height / 2, cell: cell.height, left: box(s).left, right: box(host).right - sw,
        fits: box(s).left + t.cols * cell.width <= box(host).right - sw + 0.5 && v.scrollWidth <= v.clientWidth };
    }
    const ed = [...document.querySelectorAll("#panes .shown#editor-pane, #panes .ed-clone.shown")].find(inside);
    if (ed) {
      const h = ed.querySelector("#editor-header");
      const lead = ed.querySelector("#editor-lead");
      const first = [...lead.children].find((e) => shown(e) && box(e).width > 0);
      o.ed = { mid: box(lead).top + box(lead).height / 2, left: box(first).left,
        right: box(h).right - parseFloat(getComputedStyle(h).paddingRight) };
    }
    return o;
  });
});
const expectNear = (a, b, tol = 1) => {
  if (!(Math.abs(a - b) <= tol)) throw new Error(`expected ${a} within ${tol}px of ${b}`);
};

describe.skipIf(!ready)("layout", () => {
  test("a new install starts minimal, and the top edge brings the bar in", async () => {
    const ui = await boot({ fresh: true });
    try {
      expect(await ui.attr("data-topbar")).toBe("auto");
      expect(await ui.attr("data-files")).toBe("off");
      expect(await ui.attr("data-tb-show")).toBe(null);
      // The panels take the bar's row.
      expect(await ui.page.$eval("#panes", (e) => e.getBoundingClientRect().top)).toBeLessThan(20);
      // One tab: no header row.
      expect(await ui.headerShown()).toBe(false);
      // Flush to the window's top, the lone panel keeps the sidebar's top rim,
      // its top-left corner square against the window's edge.
      const look = () => ui.page.$eval(".panel:not([hidden])", (e) => {
        const s = getComputedStyle(e);
        return { shadow: s.boxShadow, corner: s.borderTopLeftRadius };
      });
      expect((await look()).shadow).toContain("inset");
      expect((await look()).corner).toBe("0px");

      await ui.page.mouse.move(700, 400);
      await ui.page.mouse.move(700, 4);
      expect(await ui.attr("data-tb-show")).toBe("");
      await ui.page.waitForFunction(() => getComputedStyle(document.getElementById("titlebar")).opacity === "1");
      // Under the bar it draws its top edge; the sidebar closed, it runs to
      // the window's left edge, so that corner stays square.
      expect((await look()).shadow).toContain("inset");
      expect((await look()).corner).toBe("0px");
      // Onto the bar holds it; well clear lets it go after a moment.
      await ui.page.mouse.move(700, 30);
      await sleep(600);
      expect(await ui.attr("data-tb-show")).toBe("");
      await ui.page.mouse.move(700, 500);
      await sleep(700);
      expect(await ui.attr("data-tb-show")).toBe(null);

      // A second tab brings the header back.
      await ui.page.keyboard.press("Meta+t");
      await ui.page.waitForFunction(() => !document.body.classList.contains("solo-tab"));
      expect(await ui.headerShown()).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the pins put the bar and the sidebar back, live; ⌘B keeps the sidebar's", async () => {
    const ui = await boot({ fresh: true });
    try {
      await ui.setting({ topbarPinned: true, sidebarPinned: true });
      expect(await ui.attr("data-topbar")).toBe("pinned");
      expect(await ui.attr("data-files")).toBe("on");
      await ui.page.waitForFunction(() => getComputedStyle(document.getElementById("titlebar")).opacity === "1");
      expect(await ui.page.$eval("#panes", (e) => e.getBoundingClientRect().top)).toBeGreaterThan(40);
      // Under the bar, the lone panel's top-left corner rounds like a split
      // card's (--r-panel), in the glass of its left gap.
      const corner = () => ui.page.$eval(".panel:not([hidden])", (e) => getComputedStyle(e).borderTopLeftRadius);
      expect(await corner()).toBe("12px");
      // Without the bar, flush to the window's top: square.
      await ui.setting({ topbarPinned: false });
      await ui.page.mouse.move(700, 500);
      await ui.page.waitForFunction(() => !document.body.hasAttribute("data-tb-show"));
      expect(await corner()).toBe("0px");
      await ui.setting({ topbarPinned: true });
      expect(await corner()).toBe("12px");
      await ui.page.click("#files-toggle");
      expect(await ui.attr("data-files")).toBe("off");
      // Without the sidebar it runs to the window's left edge: square.
      expect(await corner()).toBe("0px");
      expect(await ui.page.evaluate(async () => (await import("/src/settings.js")).getSetting("sidebarPinned"))).toBe(false);
      // What the bar carries switches off one by one.
      await ui.setting({ topbarCrumbs: false, topbarBell: false });
      expect(await ui.page.$eval("#session-status", (e) => getComputedStyle(e).display)).toBe("none");
      expect(await ui.page.$eval("#notify-btn", (e) => getComputedStyle(e).display)).toBe("none");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the language server status is off by default; Settings ▸ Layout brings it back, live", async () => {
    const ui = await boot({ fresh: true });
    try {
      await ui.setting({ topbarPinned: true });
      expect(await ui.attr("data-tb-lsp")).toBe("off");
      // Whatever lspStatusUi.js has to say, the bar doesn't carry it.
      await ui.page.evaluate(() => { document.getElementById("status-lsp").hidden = false; });
      const display = () => ui.page.$eval("#status-lsp", (e) => getComputedStyle(e).display);
      expect(await display()).toBe("none");
      await ui.page.click("#settings-btn");
      await ui.page.waitForSelector("#set-topbarLsp");
      expect(await ui.page.$eval("#set-topbarLsp", (e) => e.checked)).toBe(false);
      await ui.page.click("#set-topbarLsp");
      await ui.page.waitForSelector("body[data-tb-lsp='on']");
      expect(await display()).toBe("flex");
      expect(await ui.page.evaluate(async () => (await import("/src/settings.js")).getSetting("topbarLsp"))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("⌥⌘B pins and unpins the bar, ⌘⇧T opens a shell in a new panel, and the sheet filters", async () => {
    const ui = await boot({ fresh: true });
    try {
      await ui.page.keyboard.press("Alt+Meta+KeyB");
      expect(await ui.attr("data-topbar")).toBe("pinned");
      await ui.page.keyboard.press("Alt+Meta+KeyB");
      expect(await ui.attr("data-topbar")).toBe("auto");
      expect(await ui.page.evaluate(async () => (await import("/src/settings.js")).getSetting("topbarPinned"))).toBe(false);

      const panels = () => ui.page.evaluate(() => document.querySelectorAll(".panel:not([hidden])").length);
      expect(await panels()).toBe(1);
      await ui.page.keyboard.press("Meta+Shift+KeyT");
      await ui.page.waitForFunction(() => document.querySelectorAll(".panel:not([hidden])").length === 2);
      expect(await ui.page.$$eval(".panel:not([hidden]) .pane-tab[data-tab^='term:']", (t) => t.length)).toBe(2);

      await ui.page.keyboard.press("Meta+Shift+Slash");
      await ui.page.waitForSelector(".keys-modal .keys-filter:focus");
      const visible = () => ui.page.$$eval(".keys-row:not([hidden]) .keys-label", (r) => r.map((e) => e.textContent));
      const all = (await visible()).length;
      await ui.page.keyboard.type("top bar");
      expect((await visible()).some((l) => l.startsWith("Toggle the top bar"))).toBe(true);
      expect((await visible()).length).toBeLessThan(all);
      // A chord typed out finds its row, whatever order the modifiers come in.
      await ui.page.fill(".keys-filter", "shift+cmd+t");
      expect(await visible()).toEqual(["New shell in a new panel"]);
      await ui.page.keyboard.press("Escape");
      expect(await ui.page.$(".keys-modal")).toBe(null);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the chevron at the bar's right unpins it (up) and pins it (down), with a toast", async () => {
    const ui = await boot({ fresh: true });
    try {
      await ui.setting({ topbarPinned: true });
      await ui.page.waitForSelector("body[data-topbar='pinned']");
      const pin = () =>
        ui.page.$eval("#tb-pin", (b) => {
          const r = b.getBoundingClientRect();
          const items = [...document.querySelectorAll("#titlebar > *")].filter((e) => {
            const q = e.getBoundingClientRect();
            return getComputedStyle(e).display !== "none" && q.width > 0;
          });
          const rights = items.map((e) => e.getBoundingClientRect().right);
          const shown = [...b.querySelectorAll("svg")].filter((s) => getComputedStyle(s).display !== "none");
          return {
            x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height,
            right: b.parentElement.getBoundingClientRect().right, rightmost: Math.max(...rights), bar: document.getElementById("titlebar").getBoundingClientRect().right, win: innerWidth,
            dir: b.dataset.dir, label: b.getAttribute("aria-label"), title: b.title,
            icon: shown.length === 1 ? shown[0].getAttribute("class") : null,
            drag: b.closest("[data-tauri-drag-region]") !== null && b.hasAttribute("data-tauri-drag-region"),
            region: getComputedStyle(b).webkitAppRegion ?? getComputedStyle(b).getPropertyValue("-webkit-app-region"),
            well: b.parentElement.classList.contains("tb-cap"),
          };
        });
      // Pinned: the bar's last item, inside its right inset, an up chevron.
      let p = await pin();
      expect(p.rightmost).toBe(p.right);
      expect(p.right).toBeLessThanOrEqual(p.bar);
      expect(p.right).toBeLessThan(p.win - 4);
      expect(p.w).toBeCloseTo(26, 1);
      expect(p.h).toBeCloseTo(26, 1);
      expect(p.well).toBe(true);
      expect(p.drag).toBe(false);
      expect(p.dir).toBe("up");
      expect(p.icon).toBe("tb-pin-up");
      expect(p.label).toBe("Unpin the top bar (⌥⌘B)");
      expect(p.title).toBe("Unpin the top bar (⌥⌘B)");
      // A click unpins it by ⌥⌘B's path: the setting, and no toast.
      await ui.page.mouse.move(p.x, p.y);
      await ui.page.mouse.click(p.x, p.y);
      await ui.page.waitForSelector("body[data-topbar='auto']");
      expect(await ui.page.evaluate(async () => (await import("/src/settings.js")).getSetting("topbarPinned"))).toBe(false);
      expect(await ui.page.evaluate(() => /Top bar/.test(document.getElementById("toasts")?.textContent ?? ""))).toBe(false);
      // It goes at once, even from under the pointer, flipped to pin; and
      // the top edge can't bring it back until the pointer leaves the bar.
      expect(await ui.attr("data-tb-show")).toBe(null);
      expect((await pin()).dir).toBe("down");
      await ui.page.mouse.move(p.x, 2, { steps: 4 });
      await sleep(300);
      expect(await ui.attr("data-tb-show")).toBe(null);
      await ui.page.waitForFunction(() => getComputedStyle(document.getElementById("titlebar")).opacity === "0");
      await ui.page.mouse.move(p.x, 400, { steps: 4 });

      // Revealed: a down chevron that pins it.
      await ui.page.mouse.move(700, 4);
      await ui.page.waitForFunction(() => getComputedStyle(document.getElementById("titlebar")).opacity === "1");
      p = await pin();
      expect(p.dir).toBe("down");
      expect(p.icon).toBe("tb-pin-down");
      expect(p.label).toBe("Pin the top bar (⌥⌘B)");
      expect(p.rightmost).toBe(p.right);
      await ui.page.mouse.move(p.x, p.y, { steps: 4 });
      await ui.page.mouse.click(p.x, p.y);
      await ui.page.waitForSelector("body[data-topbar='pinned']");
      expect(await ui.page.evaluate(() => /Top bar/.test(document.getElementById("toasts")?.textContent ?? ""))).toBe(false);
      expect((await pin()).dir).toBe("up");
      // Settings and ⌥⌘B keep it in step.
      await ui.page.keyboard.press("Alt+Meta+KeyB");
      await ui.page.waitForSelector("body[data-topbar='auto']");
      expect((await pin()).dir).toBe("down");
      await ui.setting({ topbarPinned: true });
      await ui.page.waitForSelector("body[data-topbar='pinned']");
      expect((await pin()).label).toBe("Unpin the top bar (⌥⌘B)");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a double-click on the bar is the window's: it neither pins nor unpins, nor is it swallowed", async () => {
    const ui = await boot({ fresh: true });
    try {
      await ui.page.evaluate(() => {
        window.__dbl = [];
        document.addEventListener("mousedown", (e) => e.detail === 2 && window.__dbl.push(e.defaultPrevented));
        document.addEventListener("mouseup", (e) => e.detail === 2 && window.__dbl.push("up"));
      });
      const spacer = () =>
        ui.page.$eval("#titlebar .tb-sp", (e) => {
          const r = e.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        });
      // Revealed, unpinned.
      await ui.page.mouse.move(700, 400);
      await ui.page.mouse.move(700, 4);
      await ui.page.waitForSelector("body[data-tb-show]");
      let sp = await spacer();
      await ui.page.mouse.dblclick(sp.x, sp.y);
      await sleep(200);
      expect(await ui.attr("data-topbar")).toBe("auto");
      // Pinned.
      await ui.setting({ topbarPinned: true });
      await ui.page.waitForSelector("body[data-topbar='pinned']");
      sp = await spacer();
      await ui.page.mouse.dblclick(sp.x, sp.y);
      await sleep(200);
      expect(await ui.attr("data-topbar")).toBe("pinned");
      // Both second clicks reached the document, default intact.
      expect(await ui.page.evaluate(() => window.__dbl)).toEqual([false, "up", false, "up"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  // Settings ▸ Layout's windowControlsKeep: on (the default) the lights stay
  // on their row with both bars hidden and the corner panel's tab row clears
  // them; off they go out with the bar and the content takes the corner.
  // Wherever the bar or the sidebar shows, the two are the same.
  for (const keep of [true, false])
  test(`the outer panels' first line lines up with the window's controls, in every layout (controls ${keep ? "kept" : "off"})`, async () => {
    const ui = await boot({ fresh: true, init: MAC });
    try {
      const p = ui.page;
      if (!keep) await ui.setting({ windowControlsKeep: false });
      expect(await ui.attr("data-wc-keep")).toBe(keep ? "on" : "off");
      const W = await p.evaluate(() => innerWidth);
      const ROW = 26; // the traffic lights' centre (lib.rs), --sb-row
      const PAD = 20; // their left edge, --wc-pad
      const CLEAR = PAD + 63; // past them, where the closed toggle sits: --wc-clear-l
      const LIGHTS_BOTTOM = ROW + 6; // 12px circles
      const GAP = 8; // the split's wells, --sb-gap; a shell's text sits 10px in
      const settle = () => sleep(450);
      const cellH = () => p.evaluate(() => +document.getElementById("terminal-stack").dataset.cellH);
      // Where the sidebar's boxes stop (--sb-inset-r, 4px inside its edge): the
      // panels keep --sb-gap past them.
      const sidebarRight = () => p.$eval("#sidebar", (e) => e.getBoundingClientRect().right - 4);
      await p.waitForFunction(() => +document.getElementById("terminal-stack").dataset.cellH > 0);
      await settle();

      // Both hidden (a new install), one tab. Kept, the lights stay on
      // their row, so the tab row is forced in beside them — centred on that
      // row, from the closed toggle's spot — and the text starts below them,
      // from their left edge. Off, they go out with the bar, nothing sits
      // over the text: the first row on the lights' row. Either way the
      // right margin mirrors the left.
      const corner = (one) => {
        if (keep) {
          expect(one.head).toBeDefined();
          expectNear(one.head.mid, ROW);
          expectNear(one.head.left, CLEAR);
          expect(one.term.mid - one.term.cell / 2).toBeGreaterThanOrEqual(LIGHTS_BOTTOM);
        } else {
          expect(one.head).toBeUndefined();
          expectNear(one.term.mid, ROW);
        }
      };
      let [one] = await lines(ui);
      corner(one);
      expectNear(one.term.left, PAD);
      expectNear(W - one.term.right, PAD);
      expect(one.term.fits).toBe(true);

      // A bigger font: still placed, and re-fitted.
      const was = await cellH();
      await ui.setting({ termFontSize: 18 });
      await p.waitForFunction((h) => +document.getElementById("terminal-stack").dataset.cellH > h, was);
      await settle();
      [one] = await lines(ui);
      corner(one);
      expect(one.term.fits).toBe(true);
      await ui.setting({ termFontSize: 13 });
      await p.waitForFunction((h) => +document.getElementById("terminal-stack").dataset.cellH === h, was);
      await settle();

      // The sidebar open, the bar hidden: centred on the row of the
      // sidebar's header icons; the left keeps the split's spacing.
      await ui.setting({ sidebarPinned: true });
      await settle();
      [one] = await lines(ui);
      const sb = await sidebarRight();
      expectNear(one.term.mid, ROW);
      expectNear(one.term.left, sb + GAP + 10);
      expectNear(W - one.term.right, PAD);

      // Both shown: the panel's top is level with the sidebar switcher's.
      await ui.setting({ topbarPinned: true });
      await settle();
      const tops = () => p.evaluate(() => [...document.querySelectorAll(".panel:not([hidden])")]
        .map((e) => e.getBoundingClientRect().top).concat(document.getElementById("tree-tabs").getBoundingClientRect().top));
      const level = async () => {
        const t = await tops();
        for (const top of t.slice(0, -1)) expectNear(top, t.at(-1), 0.5);
      };
      await level();
      [one] = await lines(ui);
      expectNear(one.term.left, sb + GAP + 10);
      expectNear(W - one.term.right, PAD);

      // The sidebar closed, the bar shown: the text starts at the lights'
      // left edge.
      await p.click("#files-toggle");
      await settle();
      [one] = await lines(ui);
      expectNear(one.term.left, PAD);
      expectNear(W - one.term.right, PAD);

      // The editor alone in the panel: its header row takes the same places.
      await p.evaluate(async () => {
        await (await import("/src/editor.js")).openInEditor("/Users/me/site/a.js");
        window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
      });
      await p.waitForSelector("#panes .shown #editor-lead");
      await p.click(".panel:not([hidden]) .pane-tab[data-tab^='term:'] .tab-x");
      await p.waitForFunction(() => document.body.classList.contains("solo-tab"));
      await settle();
      [one] = await lines(ui);
      expectNear(one.ed.left, PAD);
      expectNear(W - one.ed.right, PAD);
      await ui.setting({ topbarPinned: false });
      await p.mouse.move(700, 500);
      await p.waitForFunction(() => !document.body.hasAttribute("data-tb-show"));
      await settle();
      [one] = await lines(ui);
      if (keep) {
        // The editor's tab row forced in beside the lights, its header below.
        expectNear(one.head.mid, ROW);
        expectNear(one.head.left, CLEAR);
        expect(one.ed.mid).toBeGreaterThan(LIGHTS_BOTTOM);
      } else {
        expect(one.head).toBeUndefined();
        expectNear(one.ed.mid, ROW);
      }
      expectNear(one.ed.left, PAD);

      // Two panels, both bars hidden: their tab rows on the lights' row,
      // the first panel's row from the lights' left edge (past them, kept),
      // the second's ending at the mirror; between them, the split's own
      // spacing.
      await p.keyboard.press("Meta+Shift+KeyT");
      await p.waitForFunction(() => document.querySelectorAll(".panel:not([hidden])").length === 2);
      await p.click(".panel[data-i='0'] .pane-tab[data-tab^='editor:']");
      await settle();
      let [a, b] = await lines(ui);
      expectNear(a.head.mid, ROW);
      expectNear(b.head.mid, ROW);
      expectNear(a.head.left, keep ? CLEAR : PAD);
      expectNear(W - b.head.right, PAD);
      expectNear(a.ed.left, PAD);
      expectNear(b.term.left, b.frame.left + 10);
      expect(b.term.fits).toBe(true);

      // Both shown again: the top panels level with the switcher, dropped
      // in or pinned.
      await ui.setting({ sidebarPinned: true });
      await p.mouse.move(700, 400);
      await p.mouse.move(700, 4);
      await p.waitForSelector("body[data-tb-show]");
      await p.mouse.move(700, 30);
      await settle();
      await level();
      await ui.setting({ topbarPinned: true });
      await settle();
      await level();
      [a, b] = await lines(ui);
      expectNear(a.ed.left, (await sidebarRight()) + GAP + 16); // the split's own spacing
      expectNear(W - b.head.right, PAD);
      // One sidebar tab on: no switcher, and the panels keep the bar's row.
      await ui.setting({ sidebarGit: false, sidebarSessions: false });
      await p.waitForSelector("#sidebar[data-tabs='1']");
      await settle();
      const [panelTop, barBottom] = await p.evaluate(() => [document.querySelector(".panel:not([hidden])"),
        document.getElementById("titlebar")].map((e, i) => e.getBoundingClientRect()[i ? "bottom" : "top"]));
      expectNear(panelTop, barBottom, 0.5);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  for (const keep of [true, false])
  test(`on macOS the top bar grows with the UI scale: its row, the wells' gap above, and the lights follow (controls ${keep ? "kept" : "off"})`, async () => {
    // The design site's stand-in lights (design/routes.ts DEVICE_POST), put
    // on the page as the design does, so the mockup's are checked with the
    // app's.
    const routes = readFileSync(join(import.meta.dir, "../../design/routes.ts"), "utf8");
    const demo = routes.match(/<style>\n(html\.demo-mac[\s\S]*?)<\/style>/)[1];
    const ui = await boot({ fresh: true, init: MAC });
    try {
      const p = ui.page;
      await p.evaluate((css) => {
        document.documentElement.classList.add("demo-mac");
        const st = document.createElement("style");
        st.textContent = css;
        document.head.appendChild(st);
      }, demo);
      await p.waitForFunction(() => +document.getElementById("terminal-stack").dataset.cellH > 0);
      const settle = () => sleep(450);
      // The stand-in: shown, and its circles' centre (12px) from the top.
      const standIn = () => p.evaluate(() => {
        const s = getComputedStyle(document.documentElement, "::after");
        return { shown: s.visibility !== "hidden" && s.display !== "none", mid: parseFloat(s.top) + 6,
          left: parseFloat(s.left) };
      });
      const row = () => p.$eval("#chrome-probe", (e) => parseFloat(getComputedStyle(e).paddingTop));
      // Each well's top (the gap above it) and centre, and the bar's height.
      const wells = () => p.evaluate(() => {
        const out = {};
        for (const id of ["session-status", "sb-lead", "tb-pin"]) {
          const r = document.getElementById(id).getBoundingClientRect();
          out[id] = { top: r.top, mid: r.top + r.height / 2 };
        }
        out.bar = document.getElementById("titlebar").getBoundingClientRect().height;
        return out;
      });
      if (!keep) await ui.setting({ windowControlsKeep: false });
      await ui.setting({ topbarPinned: true, sidebarPinned: true });
      await settle();
      const at100 = await wells();
      for (const scale of [100, 125, 150]) {
        const k = scale / 100;
        await ui.setting({ uiScale: scale, topbarPinned: true, sidebarPinned: true });
        await settle();
        // The row's centre is --sb-row: 26px × the scale, the bar twice it.
        const ROW = 26 * k;
        expectNear(await row(), ROW, 0.5);
        const w = await wells();
        expectNear(w.bar, 52 * k, 0.5);
        for (const id of ["session-status", "sb-lead", "tb-pin"]) {
          // Every well on the row, and the gap above it grows with the scale.
          expectNear(w[id].mid, ROW, 1);
          expectNear(w[id].top, at100[id].top * k, 1);
          expect(w[id].top).toBeGreaterThanOrEqual(10 * k - 0.5);
        }
        // Both shown: the lights on the row, --wc-pad in.
        expect(await ui.attr("data-lights")).toBe("on");
        let li = await standIn();
        expect(li.shown).toBe(true);
        expectNear(li.mid, ROW, 0.5);
        expectNear(li.left, 20, 0.5);

        // The bar away, the sidebar open: its header row holds them.
        await ui.setting({ topbarPinned: false });
        await p.mouse.move(700, 500);
        await p.waitForFunction(() => !document.body.hasAttribute("data-tb-show"));
        await settle();
        expect(await ui.attr("data-lights")).toBe("on");
        li = await standIn();
        expect(li.shown).toBe(true);
        expectNear(li.mid, ROW, 0.5);
        const lead = await p.$eval("#sb-lead", (e) => { const r = e.getBoundingClientRect(); return r.top + r.height / 2; });
        expectNear(lead, ROW, 1);
        // The panel's first line, with the bar away, on the same row.
        const [one] = await lines(ui);
        expectNear(one.term.mid, ROW);

        // Nothing else at the top-left. Kept, they stay on the row, the
        // panel's tab row beside them (on it, past the closed toggle's spot)
        // and its text below; off, they go and the text takes the row…
        await ui.setting({ sidebarPinned: false });
        await settle();
        const alone = keep ? "on" : "off";
        expect(await ui.attr("data-lights")).toBe(alone);
        li = await standIn();
        expect(li.shown).toBe(keep);
        const [solo] = await lines(ui);
        if (keep) {
          expectNear(li.mid, ROW, 0.5);
          expectNear(li.left, 20, 0.5);
          expectNear(solo.head.mid, ROW);
          expectNear(solo.head.left, 20 + 63);
          expect(solo.term.mid - solo.term.cell / 2).toBeGreaterThanOrEqual(ROW + 6);
        } else {
          expect(solo.head).toBeUndefined();
          expectNear(solo.term.mid, ROW);
        }
        // …on with the bar brought in by the pointer, and as they were once
        // it leaves.
        await p.mouse.move(700, 4);
        await p.waitForSelector("body[data-tb-show]");
        expect(await ui.attr("data-lights")).toBe("on");
        expect((await standIn()).shown).toBe(true);
        await p.mouse.move(700, 500);
        await p.waitForFunction(() => !document.body.hasAttribute("data-tb-show"));
        expect(await ui.attr("data-lights")).toBe(alone);
      }
      if (process.env.SHOTS) {
        await ui.setting({ topbarPinned: true, sidebarPinned: true });
        for (const scale of [100, 150]) {
          await ui.setting({ uiScale: scale });
          await settle();
          await p.screenshot({ path: `${process.env.SHOTS}/mac-${scale}.png`, clip: { x: 0, y: 0, width: 640, height: 140 } });
        }
      }
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("off macOS the outer panels' text starts at the toggle group's well", async () => {
    const ui = await boot({ fresh: true });
    try {
      const p = ui.page;
      await p.waitForFunction(() => +document.getElementById("terminal-stack").dataset.cellH > 0);
      await ui.setting({ topbarPinned: true });
      await sleep(450);
      const [one] = await lines(ui);
      const well = await p.$eval("#sb-lead", (e) => e.getBoundingClientRect().left);
      expectNear(one.term.left, well);
      expect(one.term.fits).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("split panels sit on the sidebar's and the bar's surface: the gaps are that surface", async () => {
    const ui = await boot();
    try {
      // The pixel at (x, y) of a screenshot, as [r, g, b].
      const pixels = async (pts) => {
        const png = (await ui.page.screenshot()).toString("base64");
        return ui.page.evaluate(async ([src, pts]) => {
          const img = new Image();
          img.src = `data:image/png;base64,${src}`;
          await img.decode();
          const c = document.createElement("canvas");
          c.width = img.width;
          c.height = img.height;
          const g = c.getContext("2d");
          g.drawImage(img, 0, 0);
          const k = img.width / innerWidth;
          return pts.map(([x, y]) => [...g.getImageData(Math.round(x * k), Math.round(y * k), 1, 1).data].slice(0, 3));
        }, [png, pts]);
      };
      const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 3);
      // Opaque (the browser's default): one plain colour.
      expect(await ui.page.evaluate(() => document.documentElement.dataset.glass)).toBe("solid");
      await ui.page.keyboard.press("Meta+Shift+KeyT");
      await ui.page.waitForFunction(() => document.querySelectorAll(".panel:not([hidden])").length === 2);
      await ui.page.mouse.move(700, 500);
      // The solid cards' soft drop shadow falls across the narrow gaps; it is
      // the cards', not the ground's, so it is lifted to read the ground.
      await ui.page.addStyleTag({ content: ".panel { box-shadow: none !important; }" });
      await sleep(500);
      const geo = await ui.page.evaluate(() => {
        const r = (e) => e.getBoundingClientRect();
        const sb = r(document.getElementById("sidebar"));
        const [a, b] = [...document.querySelectorAll(".panel:not([hidden])")].map(r);
        return { sb: { right: sb.right }, a: { left: a.left, right: a.right, top: a.top, bottom: a.bottom },
          b: { left: b.left, right: b.right }, h: innerHeight, w: innerWidth };
      });
      const y = (geo.a.top + geo.a.bottom) / 2;
      const [sidebar, beside, between, right, below] = await pixels([
        [geo.sb.right - 12, geo.h - 12], // the sidebar's empty foot
        [(geo.sb.right + geo.a.left) / 2, y], // the gap at the sidebar's edge
        [(geo.a.right + geo.b.left) / 2, y], // between the panels
        [(geo.b.right + geo.w) / 2, y], // at the window's right
        [(geo.a.left + geo.a.right) / 2, (geo.a.bottom + geo.h) / 2], // under them
      ]);
      for (const p of [beside, between, right, below]) expect(near(p, sidebar)).toBe(true);
      // Frosted: the one sheet (body::before) covers the window under the
      // cards; nothing between it and them frosts a second copy of the wall.
      await ui.setting({ transparency: 100, reduceTransparency: "off" });
      await ui.page.waitForFunction(() => document.documentElement.dataset.glass === "frost");
      const frost = await ui.page.evaluate(() => {
        const s = getComputedStyle(document.body, "::before");
        return { sheet: s.backdropFilter, arm: s.getPropertyValue("--sb-arm").trim(),
          under: ["#main", "#panes", ".panel-grid"].map((q) => getComputedStyle(document.querySelector(q)).backdropFilter),
          bg: ["#main", "#panes", ".panel-grid"].map((q) => getComputedStyle(document.querySelector(q)).backgroundColor) };
      });
      expect(frost.sheet).not.toBe("none");
      expect(frost.arm).toBe("100%");
      expect(frost.under).toEqual(["none", "none", "none"]);
      expect(frost.bg).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]);
      // Back to one panel, the sheet still runs under it: the lone panel's
      // left gap is the same surface.
      await ui.page.click(".panel[data-i='1'] .panel-close");
      await ui.page.waitForFunction(() => document.querySelectorAll(".panel:not([hidden])").length === 1);
      expect(await ui.page.evaluate(() => getComputedStyle(document.body, "::before").getPropertyValue("--sb-arm").trim()))
        .toBe("100%");
      await ui.setting({ transparency: 0 });
      await ui.page.waitForFunction(() => document.documentElement.dataset.glass === "solid");
      await sleep(500);
      const lone = await ui.page.$eval(".panel:not([hidden])", (e) => e.getBoundingClientRect().left);
      const [foot, gap] = await pixels([[geo.sb.right - 12, geo.h - 12], [(geo.sb.right + lone) / 2, y]]);
      expect(near(gap, foot)).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a lone panel's left edge lines up with the crumb capsule's well, or the window's with the sidebar closed, on every chrome", async () => {
    for (const init of [MAC, null]) {
      const ui = await boot({ fresh: true, init });
      try {
        const p = ui.page;
        const settle = () => sleep(450);
        const left = (q) => p.$eval(q, (e) => e.getBoundingClientRect().left);
        const panel = () => left(".panel:not([hidden])");
        const show = async () => {
          await p.mouse.move(700, 400);
          await p.mouse.move(700, 4);
          await p.waitForSelector("body[data-tb-show]");
          await p.mouse.move(700, 30);
          await settle();
        };
        const hide = async () => {
          await p.mouse.move(700, 500);
          await p.waitForFunction(() => !document.body.hasAttribute("data-tb-show"));
          await settle();
        };
        // The sidebar open: pinned, dropped in and hidden, the panel's left
        // edge is the capsule's well's, --sb-gap past the sidebar's boxes
        // (--sb-inset-r, 4px inside its edge).
        await ui.setting({ sidebarPinned: true, topbarPinned: true });
        await settle();
        const sb = await p.$eval("#sidebar", (e) => e.getBoundingClientRect().right - 4);
        expectNear(await panel(), await left("#session-status"), 0.5);
        expectNear(await panel(), sb + 8, 0.5);
        await ui.setting({ topbarPinned: false });
        await show();
        expectNear(await panel(), await left("#session-status"), 0.5);
        await hide();
        expectNear(await panel(), sb + 8, 0.5); // the same edge with the bar away
        // Closed: nothing at its left but the window, so it runs to the
        // window's edge, the gap inside it; the crumb row keeps --sb-gap
        // (the capsule slides on past the toggle).
        await p.evaluate(() => document.getElementById("files-toggle").click());
        await p.waitForFunction(() => document.body.dataset.files !== "on");
        await settle();
        expect(await panel()).toBe(0);
        await show();
        expect(await panel()).toBe(0);
        expectNear(await left("#titlebar"), 8, 0.5);
        // It runs on to the window's right edge.
        expect(await p.$eval(".panel:not([hidden])", (e) => innerWidth - e.getBoundingClientRect().right)).toBe(0);
        expect(ui.errors).toEqual([]);
      } finally {
        await ui.close();
      }
    }
  }, T);

  test("an install from before the layout settings keeps its chrome", async () => {
    const ui = await boot({ fresh: true, query: "" });
    try {
      // A previous launch's blob, then a restart.
      await ui.page.evaluate(() => localStorage.setItem("termhut.ui.v1", JSON.stringify({ settings: { theme: "default" } })));
      await ui.page.reload();
      await ui.page.waitForSelector("body[data-topbar]");
      await ui.page.waitForSelector(".panel:not([hidden])");
      expect(await ui.attr("data-topbar")).toBe("pinned");
      expect(await ui.attr("data-files")).toBe("on");
      expect(await ui.attr("data-tabs-single")).toBe("show");
    } finally {
      await ui.close();
    }
  }, T);
});
