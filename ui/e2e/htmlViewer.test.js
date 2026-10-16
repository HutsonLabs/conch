// HTML pages open as their source; the header's toggle switches to the
// rendered page, and a page drawn by its own script shows up — switching to
// the viewer is the asking, so scripts run (preview.js renderHtml). They run
// sandboxed: allow-scripts, never allow-same-origin, so the page can't reach
// the app. The header's scripts button stops them and starts them again.
//
// The backend is harness.js's fake. Needs ui/e2e's `bun install`
// (playwright-core) and a Chromium in Playwright's cache; without either the
// suite is skipped, not failed.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/site";
const F = `${ROOT}/mockup.html`;
// Blank without its script, like a mockup that builds its DOM from data; the
// script also tries the app's storage, which an opaque origin must refuse.
const PAGE = `<!doctype html><html><head><title>m</title></head><body><main id="m"></main>
<script>
  let reach = "blocked";
  try { localStorage.getItem("x"); reach = "open"; } catch {}
  document.getElementById("m").textContent = "drawn by script · storage " + reach;
</script></body></html>
`;

const until = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
};

// The Linux app's flag (index.html's head script adds it under Tauri on
// Linux); the harness is a plain browser, so a test adds it as <html> appears.
const ROUND = [
  () => {
    const add = () => document.documentElement?.classList.add("csd", "round") ?? null;
    if (document.documentElement) return add();
    new MutationObserver((_, o) => {
      if (!document.documentElement) return;
      add();
      o.disconnect();
    }).observe(document, { childList: true });
  },
];
const GLASS = `<!doctype html><html><head><style>#m{backdrop-filter:blur(20px)}</style></head><body><main id="m">glass</main></body></html>`;

async function boot({ init = null, page: html = PAGE } = {}) {
  const PAGE_TEXT = html;
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ anchors: [{ id: "a1", name: "site", path: ROOT }], activeAnchorId: "a1", rev: 1 }));
    b.on("fs_list", () => ({ entries: [{ name: "mockup.html", isDir: false, size: PAGE_TEXT.length, mtime: 0 }], capped: false, total: 1 }));
    b.on("resolve_local_dir", ({ path }) => (path === "~" ? "/Users/me" : path));
    b.on("fs_read_text", ({ path, withHash }) => {
      if (path !== F) throw `not found: ${path}`;
      return withHash ? { text: PAGE_TEXT, hash: "h" } : PAGE_TEXT;
    });
  }, init);
  const { page } = ui;
  ui.open = (path) => page.evaluate(async (p) => {
    await (await import("/src/editor.js")).openInEditor(p);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }, path);
  await until(() => page.evaluate(async (root) => {
    const anchors = await import("/src/anchors.js");
    if (anchors.activePath() !== root) return false;
    await anchors.anchorsSettled();
    return true;
  }, ROOT));
  return ui;
}

/// The text the page's own script wrote, or "" while it hasn't (or can't).
const drawn = (ui) => until(async () => {
  const frame = ui.page.frames().find((f) => f.parentFrame() && f.url() === "about:srcdoc");
  return (await frame?.evaluate(() => document.getElementById("m")?.textContent).catch(() => "")) ?? "";
}, 4000);

/// The previewed page's #m backdrop-filter, as the frame computes it.
const backdrop = (ui) => until(async () => {
  const frame = ui.page.frames().find((f) => f.parentFrame() && f.url() === "about:srcdoc");
  return (await frame?.evaluate(() => {
    const m = document.getElementById("m");
    return m && getComputedStyle(m).backdropFilter;
  }).catch(() => null)) ?? null;
}, 4000);

async function viewer(ui) {
  await ui.open(F);
  const toggle = await until(() => ui.page.$("#editor-render"));
  await until(() => ui.page.evaluate(async () => !!(await import("/src/editor.js")).activeEditorView()));
  await toggle.click();
  await until(() => ui.page.$("iframe.html-frame"));
}

describe.skipIf(!ready)("HTML viewer", () => {
  test("in the Linux app a page's backdrop-filter is off (it hangs WebKitGTK), and the header says so", async () => {
    const ui = await boot({ init: ROUND, page: GLASS });
    try {
      await viewer(ui);
      expect(await backdrop(ui)).toBe("none");
      expect(await until(() => ui.page.evaluate(() => document.body.textContent.includes("blur off")))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("everywhere else the page keeps its blur", async () => {
    const ui = await boot({ page: GLASS });
    try {
      await viewer(ui);
      expect(await backdrop(ui)).toBe("blur(20px)");
      expect(await ui.page.evaluate(() => document.body.textContent.includes("blur off"))).toBe(false);
    } finally {
      await ui.close();
    }
  }, T);

  test("switching to the viewer runs the page's scripts, sandboxed; the button stops them", async () => {
    const ui = await boot();
    try {
      await ui.open(F);
      // Source first.
      const toggle = await until(() => ui.page.$("#editor-render"));
      expect(await until(() => ui.page.evaluate(async () =>
        (await import("/src/editor.js")).activeEditorView()?.state.doc.toString().includes("drawn by script")))).toBe(true);
      await toggle.click();

      const frame = await until(() => ui.page.$("iframe.html-frame"));
      expect(await frame.getAttribute("sandbox")).toBe("allow-scripts");
      expect(await drawn(ui)).toBe("drawn by script · storage blocked");

      // The button says they're running, and stops them.
      const btn = await until(() => ui.page.$('[data-action="html-scripts"], [data-id="html-scripts"], button[title^="Scripts are running"]'));
      expect(await btn.getAttribute("title")).toStartWith("Scripts are running");
      await btn.click();
      expect(await until(async () => (await (await ui.page.$("iframe.html-frame"))?.getAttribute("sandbox")) === "")).toBe(true);
      expect(await drawn(ui)).toBe("");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
