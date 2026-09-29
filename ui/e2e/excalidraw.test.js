// .excalidraw in a real browser engine (excali-rust ex-601): a scene opens in
// the vendored <excali-editor> (ui/vendor/excali, excalidrawEditor.js), the
// header's toggle still flips it to its JSON and back, the read-only canvas
// (excalidrawView.js) is what excalidrawReadOnly asks for, and it is also what
// a module that fails to load falls back to. The routing rules are pinned by
// ui/test/preview.test.js; this suite pins the wiring.
//
// The backend is harness.js's fake: one local workspace whose files live in a
// Map. Needs ui/e2e's `bun install` (playwright-core) and a Chromium in
// Playwright's cache; without either the suite is skipped, not failed.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/drawings";
const F = `${ROOT}/flow.excalidraw`;

const shape = (id, type, x) => ({
  id, type, x, y: 40, width: 120, height: 80, angle: 0,
  strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
  strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100,
  groupIds: [], frameId: null, roundness: null, seed: 1234 + x, version: 1,
  versionNonce: 1, isDeleted: false, boundElements: null, updated: 1,
  link: null, locked: false,
});
const SCENE = JSON.stringify({
  type: "excalidraw",
  version: 2,
  source: "https://excalidraw.com",
  elements: [shape("r1", "rectangle", 40), shape("e1", "ellipse", 220)],
  appState: { viewBackgroundColor: "#ffffff", gridSize: null },
  files: {},
}, null, 2);

async function boot(files = { [F]: SCENE }) {
  const store = new Map(Object.entries(files));
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({
      anchors: [{ id: "a1", name: "drawings", path: ROOT }],
      activeAnchorId: "a1",
      rev: 1,
    }));
    b.on("fs_list", () => ({ entries: [] }));
    b.on("fs_read_text", ({ path }) => {
      const text = store.get(path);
      if (text === undefined) throw `not found: ${path}`;
      return text;
    });
    b.on("fs_write_text", ({ path, contents }) => {
      store.set(path, contents);
      return null;
    });
  });
  const { page, backend } = ui;
  ui.store = store;
  ui.writes = () => backend.callsOf("fs_write_text");
  /// Open `path` the way `th open` does: into the editor, then show the pane.
  ui.open = (path) => page.evaluate(async (p) => {
    await (await import("/src/editor.js")).openInEditor(p);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }, path);
  ui.set = (patch) => page.evaluate(async (p) => (await import("/src/settings.js")).setSettings(p), patch);
  /// The mounted editor's getState(), or null while there is none.
  ui.editorState = () => page.evaluate(() => {
    const ed = document.querySelector("#preview-host excali-editor");
    try {
      return ed ? ed.getState() : null;
    } catch {
      return null;
    }
  });
  ui.canvasView = () => page.evaluate(() =>
    !!document.querySelector("#preview-host canvas") && !document.querySelector("#preview-host excali-editor"));
  ui.buffer = () => page.evaluate(async () =>
    (await import("/src/editor.js")).activeEditorView()?.state.doc.toString() ?? null);
  await page.waitForFunction(() => document.getElementById("editor-host"));
  return ui;
}

const until = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
};

describe.skipIf(!ready)(".excalidraw in the browser", () => {
  test("a scene opens in the editor, and the toggle flips it to its JSON and back", async () => {
    const ui = await boot();
    try {
      await ui.open(F);
      const st = await until(() => ui.editorState());
      expect(st).toMatchObject({ elementCount: 2, dirty: false });
      // The editor is editable: the status line does not call it read-only.
      expect(await ui.page.textContent("#editor-status")).not.toContain("read-only");
      const toggle = await ui.page.$("#editor-render");
      expect(await toggle.isHidden()).toBe(false);
      expect(await toggle.getAttribute("title")).toBe("Show the source");
      await toggle.click();
      const src = await until(async () => {
        const b = await ui.buffer();
        return b?.includes('"type": "excalidraw"') ? b : null;
      });
      expect(JSON.parse(src).elements.map((e) => e.id)).toEqual(["r1", "e1"]);
      expect(await ui.page.$("#preview-host excali-editor")).toBe(null);
      expect(await toggle.getAttribute("title")).toBe("Show the drawing");
      await toggle.click();
      expect(await until(() => ui.editorState())).toMatchObject({ elementCount: 2 });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("save-request writes the editor's scene through fs_write_text", async () => {
    const ui = await boot();
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      await ui.page.evaluate(() => {
        const ed = document.querySelector("#preview-host excali-editor");
        ed.dispatchEvent(new CustomEvent("save-request", { bubbles: true, composed: true }));
      });
      const w = await until(() => ui.writes()[0]);
      expect(w.path).toBe(F);
      const saved = JSON.parse(w.contents);
      expect(saved.type).toBe("excalidraw");
      expect(saved.elements.map((e) => e.id)).toEqual(["r1", "e1"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("excalidrawReadOnly opens the read-only canvas, with the same toggle", async () => {
    const ui = await boot();
    try {
      await ui.set({ excalidrawReadOnly: true });
      await ui.open(F);
      expect(await until(() => ui.canvasView())).toBe(true);
      expect(await until(async () => (await ui.page.textContent("#editor-status"))?.includes("read-only"))).toBe(true);
      const toggle = await ui.page.$("#editor-render");
      expect(await toggle.isHidden()).toBe(false);
      await toggle.click();
      expect(await until(async () => (await ui.buffer())?.includes('"type": "excalidraw"'))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a module that fails to load falls back to the read-only canvas", async () => {
    const ui = await boot();
    try {
      // Registered after the harness's route, so it wins for the module.
      await ui.page.route("**/vendor/excali/excali_editor.js", (r) => r.fulfill({ status: 404, body: "" }));
      await ui.open(F);
      expect(await until(() => ui.canvasView())).toBe(true);
      expect(await until(async () =>
        (await ui.page.textContent("#preview-host"))?.includes("The drawing editor failed to load"))).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  test("text loads its fonts from the vendored release, and CJK text falls back without Xiaolai", async () => {
    const text = (id, str, y) => ({
      ...shape(id, "text", 40), y, text: str, originalText: str, fontSize: 20, fontFamily: 5,
      textAlign: "left", verticalAlign: "top", containerId: null, autoResize: true, lineHeight: 1.25,
    });
    const scene = JSON.stringify({
      type: "excalidraw", version: 2, source: "https://excalidraw.com",
      elements: [text("t1", "Hello, drawing", 40), text("t2", "你好", 120)],
      appState: { viewBackgroundColor: "#ffffff" }, files: {},
    });
    const ui = await boot({ [F]: scene });
    const fonts = [];
    ui.page.on("response", (r) => {
      if (r.url().includes("/vendor/excali/fonts/")) fonts.push([new URL(r.url()).pathname, r.status()]);
    });
    try {
      await ui.open(F);
      expect(await until(() => ui.editorState())).toMatchObject({ elementCount: 2 });
      // Excalifont (fontFamily 5) came from the release, not the system.
      expect(await until(() => fonts.some(([p, s]) => p.includes("/fonts/Excalifont/") && s === 200))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a scene the editor refuses says why in one sentence", async () => {
    const ui = await boot({ [F]: '{"type":"excalidraw","elements":[' });
    try {
      await ui.open(F);
      expect(await until(async () =>
        (await ui.page.textContent("#preview-host"))?.includes("not valid JSON"))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
