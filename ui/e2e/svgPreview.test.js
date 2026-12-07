// SVGs open as the picture (#13): a tree click (openInEditor with no
// position) shows the image, the header's toggle flips to the markup and
// back, and a jump to a position in the file (a search hit, a definition)
// opens the markup directly. The routing rules are pinned by
// ui/test/preview.test.js; this suite pins the wiring.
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
const ROOT = "/Users/me/art";
const F = `${ROOT}/logo.svg`;
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40">\n  <circle cx="20" cy="20" r="16" fill="#cba6f7"/>\n</svg>\n`;

const until = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
};

async function boot() {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({
      anchors: [{ id: "a1", name: "art", path: ROOT }],
      activeAnchorId: "a1",
      rev: 1,
    }));
    b.on("fs_list", () => ({
      entries: [{ name: "logo.svg", isDir: false, size: SVG.length, mtime: 0 }],
      capped: false,
      total: 1,
    }));
    b.on("resolve_local_dir", ({ path }) => (path === "~" ? "/Users/me" : path));
    b.on("fs_read_text", ({ path }) => {
      if (path !== F) throw `not found: ${path}`;
      return SVG;
    });
    // web::dispatch's wrapping for bytes (tauri.js decodeOk).
    b.on("fs_read_bytes", ({ path }) => {
      if (path !== F) throw `not found: ${path}`;
      return { $bin: Buffer.from(SVG).toString("base64") };
    });
  });
  const { page } = ui;
  ui.open = (path, cursor) => page.evaluate(async ([p, c]) => {
    await (await import("/src/editor.js")).openInEditor(p, c ?? undefined);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }, [path, cursor ?? null]);
  ui.buffer = () => page.evaluate(async () =>
    (await import("/src/editor.js")).activeEditorView()?.state.doc.toString() ?? null);
  // The image on show: flipping to the markup hides #preview-host but leaves
  // its last render in place (editor.js showPane), so a bare
  // `#preview-host img` still matches behind the editor.
  ui.img = () => page.$("#preview-host:not([hidden]) img.preview-img");
  // The workspace's first emit empties the editor pane, so wait for the
  // project before opening anything (see multibuffer.test.js).
  await until(() => page.evaluate(async (root) => {
    const anchors = await import("/src/anchors.js");
    if (anchors.activePath() !== root) return false;
    await anchors.anchorsSettled();
    return true;
  }, ROOT));
  return ui;
}

describe.skipIf(!ready)("SVG files", () => {
  test("open as the image, and the toggle flips to the markup and back", async () => {
    const ui = await boot();
    try {
      await ui.open(F);
      const img = await until(() => ui.img());
      expect(img).not.toBe(null);
      expect(await img.getAttribute("alt")).toBe("logo.svg");
      const toggle = await ui.page.$("#editor-render");
      expect(await toggle.isHidden()).toBe(false);
      expect(await toggle.getAttribute("title")).toBe("Show the source");
      await toggle.click();
      expect(await until(async () => ((await ui.buffer()) === SVG ? true : null))).toBe(true);
      expect((await ui.img()) === null).toBe(true);
      expect(await toggle.getAttribute("title")).toBe("Show the image");
      await toggle.click();
      expect((await until(() => ui.img())) !== null).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a jump to a position opens the markup", async () => {
    const ui = await boot();
    try {
      await ui.open(F, SVG.indexOf("<circle"));
      expect(await until(async () => ((await ui.buffer()) === SVG ? true : null))).toBe(true);
      const head = await ui.page.evaluate(async () =>
        (await import("/src/editor.js")).activeEditorView().state.selection.main.head);
      expect(head).toBe(SVG.indexOf("<circle"));
      expect((await ui.img()) === null).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
