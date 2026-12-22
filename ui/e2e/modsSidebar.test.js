// Claude's card sidebar (claudeModsBar.js, #mods-sidebar) makes room for
// itself: open, the panels end left of its column instead of running under
// it (design/claude-mods-chrome.html, `.win[data-rsb="open"] .panes`). A lone
// panel runs flush to the window's right edge (index.html, body.panels
// #panes[data-count="1"] { right: 0 }), and that rule once outweighed the
// sidebar's, so with one panel the cards covered the terminal. On
// harness.js's fake backend, through the page's own CSS. Its right side
// then meets glass, so it rounds there and draws a hairline as its left does.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;

async function boot() {
  let pid = 0;
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => ++pid);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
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
});
