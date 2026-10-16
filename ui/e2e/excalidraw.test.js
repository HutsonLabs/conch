// .excalidraw in a real browser engine (excali-rust ex-601): a scene opens in
// the vendored <excali-editor> (ui/vendor/excali, excalidrawEditor.js), the
// header's toggle still flips it to its JSON and back, a module that fails to
// load leaves the reason in the pane and the toggle working (there is no
// read-only drawing view to fall back to), and the editor follows the app's
// theme, light and dark (excali-theme.css and the element's `theme`): the
// chrome, the canvas behind a default-background scene, and nothing of the
// element's own theme toggle, while exports keep the scene's background. The
// routing rules are pinned by ui/test/preview.test.js; this suite pins the
// wiring.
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

/// `connection` makes the workspace an SSH one: its files are the host's, and
/// every command names the connection. `solid` boots with Transparency
/// at 0, where the panels (and so the canvas) are opaque --bg;
/// `frost` at 100 — off the Mac the default is solid, so the glass tests ask.
async function boot(files = { [F]: SCENE }, { connection = null, solid = false, frost = false } = {}) {
  const store = new Map(Object.entries(files));
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({
      anchors: [{ id: "a1", name: "drawings", path: ROOT, ...(connection ? { connection } : {}) }],
      activeAnchorId: "a1",
      rev: 1,
    }));
    // The tree lists the store's files, one level at a time.
    b.on("fs_list", ({ path }) => {
      const names = [...store.keys()]
        .filter((p) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes("/"))
        .map((p) => p.slice(path.length + 1))
        .sort();
      return {
        entries: names.map((name) => ({ name, isDir: false, size: store.get(`${path}/${name}`).length, mtime: 0 })),
        capped: false,
        total: names.length,
      };
    });
    // hut-core's create: never clobbers.
    b.on("fs_create", ({ path }) => {
      if (store.has(path)) throw `exists: "${path.split("/").pop()}" already exists`;
      store.set(path, "");
      return null;
    });
    // The trash guard's refusal for anything shallower than three components.
    b.on("fs_trash", ({ path }) => {
      if (path.split("/").filter(Boolean).length < 3) throw "refusing to delete a top-level path";
      store.delete(path);
      return null;
    });
    // The backend's user's home, what `~` means on a local workspace.
    b.on("resolve_local_dir", ({ path }) => (path === "~" ? "/Users/me" : path));
    b.on("fs_read_text", ({ path }) => {
      const text = store.get(path);
      if (text === undefined) throw `not found: ${path}`;
      return text;
    });
    b.on("fs_write_text", ({ path, contents }) => {
      store.set(path, contents);
      return null;
    });
  }, solid || frost
    ? [(v) => localStorage.setItem("termhut.ui.v1", JSON.stringify({ settings: { transparency: v } })), solid ? 0 : 100]
    : undefined);
  const { page, backend } = ui;
  ui.store = store;
  ui.writes = () => backend.callsOf("fs_write_text");
  /// Open `path` the way `th open` does: into the editor, then show the pane.
  ui.open = (path) => page.evaluate(async (p) => {
    await (await import("/src/editor.js")).openInEditor(p);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }, path);
  ui.set = (patch) => page.evaluate(async (p) => (await import("/src/settings.js")).setSettings(p), patch);
  /// Pick a theme by name the way the picker does: Default, or a Gogh theme
  /// with its colors stored beside the id.
  ui.theme = (name) => page.evaluate(async (n) => {
    const { setSettings } = await import("/src/settings.js");
    if (n === "Default") return setSettings({ theme: "default", themeSource: null });
    const src = (await (await import("/src/themes.js")).loadCatalog()).find((s) => s.name === n);
    setSettings({ theme: src.id, themeSource: src });
  }, name);
  /// The mounted editor's getState(), or null while there is none.
  ui.editorState = () => page.evaluate(() => {
    const ed = document.querySelector("#preview-host excali-editor");
    try {
      return ed ? ed.getState() : null;
    } catch {
      return null;
    }
  });
  ui.buffer = () => page.evaluate(async () =>
    (await import("/src/editor.js")).activeEditorView()?.state.doc.toString() ?? null);
  /// Drag in the editor from one scene point to another (scroll 0, zoom 1).
  /// The shapes are unfilled, so upstream selects them by their stroke: a
  /// drag from (40, 80) takes the rectangle by its left edge.
  ui.drag = async ([x0, y0], [x1, y1]) => {
    const box = await page.locator("#preview-host excali-editor").boundingBox();
    await page.mouse.move(box.x + x0, box.y + y0);
    await page.mouse.down();
    await page.mouse.move(box.x + x1, box.y + y1, { steps: 4 });
    await page.mouse.up();
  };
  /// The status line: its text, and whether it wears the unsaved dot.
  ui.status = () => page.evaluate(() => {
    const s = document.getElementById("editor-status");
    return { text: s.textContent, dirty: s.classList.contains("dirty") };
  });
  ui.conflictShown = () => page.evaluate(() => !document.getElementById("editor-conflict").hidden);
  /// The file changed on disk: the store takes `text`, and the watcher says so.
  ui.changeOnDisk = (path, text, { event = true } = {}) => {
    store.set(path, text);
    if (event) backend.emit("fs://file-changed", { paths: [path] });
  };
  await page.waitForFunction(() => document.getElementById("editor-host"));
  // The workspace's first emit empties the editor pane (editor.js
  // followWorkspace → clearEditor), so a drawing opened before it has run is
  // closed again under it — on a slow runner, mid-test. Wait for the anchor
  // to be active and its listeners settled, as openWith.js does.
  await until(() => page.evaluate(async (root) => {
    const anchors = await import("/src/anchors.js");
    if (anchors.activePath() !== root) return false;
    await anchors.anchorsSettled();
    return true;
  }, ROOT));
  return ui;
}

/// The scene with only the ellipse: what another program wrote.
const OTHER = JSON.stringify({ ...JSON.parse(SCENE), elements: [JSON.parse(SCENE).elements[1]] }, null, 2);
/// The rectangle's x in written scene text.
const rectX = (text) => JSON.parse(text).elements.find((e) => e.id === "r1")?.x;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      // Its icon says where it goes: code brackets back to the source…
      expect(await toggle.$eval(".when-rendered", (e) => e.checkVisibility())).toBe(true);
      expect(await toggle.$eval(".when-source", (e) => e.checkVisibility())).toBe(false);
      await toggle.click();
      const src = await until(async () => {
        const b = await ui.buffer();
        return b?.includes('"type": "excalidraw"') ? b : null;
      });
      expect(JSON.parse(src).elements.map((e) => e.id)).toEqual(["r1", "e1"]);
      expect(await ui.page.$("#preview-host excali-editor")).toBe(null);
      expect(await toggle.getAttribute("title")).toBe("Show the drawing");
      // …a monitor back to the rendered view.
      expect(await toggle.$eval(".when-source", (e) => e.checkVisibility())).toBe(true);
      expect(await toggle.$eval(".when-rendered", (e) => e.checkVisibility())).toBe(false);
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
      const request = () => ui.page.evaluate(() => {
        const ed = document.querySelector("#preview-host excali-editor");
        ed.dispatchEvent(new CustomEvent("save-request", { bubbles: true, composed: true }));
      });
      // Nothing to save yet: a clean drawing is not rewritten, as a clean
      // text buffer isn't (ex-602).
      await request();
      await sleep(300);
      expect(ui.writes()).toEqual([]);
      await ui.drag([40, 80], [100, 80]);
      await request();
      const w = await until(() => ui.writes()[0], 500);
      expect(w.path).toBe(F);
      const saved = JSON.parse(w.contents);
      expect(saved.type).toBe("excalidraw");
      expect(saved.elements.map((e) => e.id)).toEqual(["r1", "e1"]);
      expect(rectX(w.contents)).toBe(100);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a module that fails to load says why, and the toggle still opens the JSON", async () => {
    const ui = await boot();
    try {
      // Registered after the harness's route, so it wins for the module.
      await ui.page.route("**/vendor/excali/excali_editor.js", (r) => r.fulfill({ status: 404, body: "" }));
      await ui.open(F);
      expect(await until(async () =>
        (await ui.page.textContent("#preview-host"))?.includes("The drawing editor failed to load"))).toBe(true);
      // The note is all there is: no editor, and no other drawing view.
      expect(await ui.page.$("#preview-host excali-editor")).toBe(null);
      expect(await ui.page.$("#preview-host canvas")).toBe(null);
      const toggle = await ui.page.$("#editor-render");
      expect(await toggle.isHidden()).toBe(false);
      expect(await toggle.getAttribute("title")).toBe("Show the source");
      await toggle.click();
      const src = await until(async () => {
        const b = await ui.buffer();
        return b?.includes('"type": "excalidraw"') ? b : null;
      });
      expect(JSON.parse(src).elements.map((e) => e.id)).toEqual(["r1", "e1"]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the editor follows the app's theme, light and dark", async () => {
    const ui = await boot(undefined, { frost: true });
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      /// The element's `theme`, the app's appearance, and the colors the
      /// editor's chrome and the app's tokens resolve to right now — each
      /// painted onto a probe, so both sides are in the same rgb() spelling.
      const look = () => ui.page.evaluate(() => {
        const ed = document.querySelector("#preview-host excali-editor");
        const island = ed.querySelector(".Island");
        const resolve = (value, prop = "backgroundColor") => {
          const probe = document.createElement("div");
          probe.style[prop] = value;
          document.body.appendChild(probe);
          const got = getComputedStyle(probe)[prop];
          probe.remove();
          return got;
        };
        const container = ed.closest(".excalidraw") ?? ed.querySelector(".excalidraw");
        return {
          theme: ed.getAttribute("theme"),
          appearance: document.documentElement.dataset.appearance,
          island: getComputedStyle(island).backgroundColor,
          panel: resolve("var(--bg-alt)"),
          selection: resolve(getComputedStyle(container).getPropertyValue("--color-selection")),
          accent: resolve("var(--accent)"),
          canvasBg: resolve(getComputedStyle(ed).getPropertyValue("--excali-canvas-background")),
          bg: resolve("var(--bg-alt)"),
        };
      });
      const check = (got, appearance) => {
        expect(got.theme).toBe(appearance);
        expect(got.appearance).toBe(appearance);
        expect(got.island).toBe(got.panel);
        expect(got.selection).toBe(got.accent);
        // On the desktop's glass the canvas is clear: the panel's tint is
        // the scene's background (excali-theme.css).
        expect(got.canvasBg).toBe("rgba(0, 0, 0, 0)");
      };
      // The shipped default, Default, is dark.
      const dark = await look();
      check(dark, "dark");
      // A switch to a light theme flips the attribute and repaints the chrome.
      await ui.theme("Catppuccin Latte");
      await until(async () => (await look()).theme === "light");
      const light = await look();
      check(light, "light");
      expect(light.island).not.toBe(dark.island);
      // Dark to dark changes no attribute value, but the chrome still follows
      // the new tokens.
      await ui.theme("Catppuccin Mocha");
      await until(async () => (await look()).appearance === "dark");
      const neutral = await look();
      check(neutral, "dark");
      expect(neutral.island).not.toBe(dark.island);
      // The editor is still the same live editor, with the scene intact.
      expect(await ui.editorState()).toMatchObject({ elementCount: 2, dirty: false });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("on glass the canvas behind a default-background scene is clear", async () => {
    const ui = await boot(undefined, { frost: true });
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      const corner = () => ui.page.evaluate(() => {
        const c = document.querySelector("#preview-host excali-editor canvas.excalidraw__canvas.static");
        return [...c.getContext("2d").getImageData(c.width - 24, c.height - 24, 1, 1).data];
      });
      expect(await until(async () => (await corner())[3] === 0)).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("solid, the canvas behind a default-background scene is the pane's background, and follows a switch", async () => {
    const ui = await boot(undefined, { solid: true });
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      /// A pixel of the static canvas near its bottom-right corner, well away
      /// from the two shapes, and the app's --bg (the solid panel) painted the same way (a 2D
      /// context's fillStyle, read back), so both are rgb triplets.
      const sample = () => ui.page.evaluate(() => {
        const c = document.querySelector("#preview-host excali-editor canvas.excalidraw__canvas.static");
        const [r, g, b] = c.getContext("2d").getImageData(c.width - 24, c.height - 24, 1, 1).data;
        const probe = document.createElement("canvas").getContext("2d");
        probe.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
        probe.fillRect(0, 0, 1, 1);
        const [br, bg, bb] = probe.getImageData(0, 0, 1, 1).data;
        // The rectangle's left edge (x 40, scroll 0, zoom 1): its lightest
        // and darkest pixels across the stroke.
        const d = devicePixelRatio;
        const row = [];
        for (let x = 34; x < 48; x++) {
          const [pr, pg, pb] = c.getContext("2d").getImageData(Math.round(x * d), Math.round(80 * d), 1, 1).data;
          row.push(pr + pg + pb);
        }
        return { canvas: [r, g, b], bg: [br, bg, bb], ink: { max: Math.max(...row) / 3, min: Math.min(...row) / 3 } };
      });
      // Default's base, unfiltered: the dark transform is for the
      // scene's own ink, not for the host's background.
      const mocha = await until(async () => {
        const got = await sample();
        return String(got.canvas) === String(got.bg) ? got : null;
      });
      expect(mocha).toBeTruthy();
      // The file's #1e1e1e ink goes through the dark transform, so it reads
      // light on the dark background from the first paint on.
      expect(mocha.ink.max).toBeGreaterThan(150);
      await ui.theme("Catppuccin Latte");
      const latte = await until(async () => {
        const got = await sample();
        return String(got.canvas) === String(got.bg) && String(got.bg) !== String(mocha.bg) ? got : null;
      });
      expect(latte).toBeTruthy();
      expect(latte.canvas).not.toEqual(mocha.canvas);
      expect(latte.ink.min).toBeLessThan(60); // and dark on the light one
      // Default to Catppuccin Mocha keeps the attribute's value; setting it again
      // is what repaints, so the canvas still follows.
      await ui.theme("Default");
      await until(async () => String((await sample()).canvas) === String(mocha.bg));
      await ui.theme("Catppuccin Mocha");
      const neutral = await until(async () => {
        const got = await sample();
        return String(got.canvas) === String(got.bg) && String(got.bg) !== String(mocha.bg) ? got : null;
      });
      expect(neutral).toBeTruthy();
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the theme is the app's: no theme item in the main menu, and Alt+Shift+D does nothing", async () => {
    const ui = await boot();
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      const page = ui.page;
      const ed = "#preview-host excali-editor";
      await page.click(`${ed} .main-menu-trigger`);
      const items = await until(async () => {
        const n = await page.$$eval(`${ed} .dropdown-menu-item`, (els) => els.map((e) => e.textContent.trim()));
        return n.length ? n : null;
      });
      // The menu opened (it lists its other items), and none is the theme's.
      expect(items.length).toBeGreaterThan(2);
      expect(items.filter((t) => /dark mode|light mode|theme/i.test(t))).toEqual([]);
      expect(await page.$(`${ed} [data-testid="toggle-dark-mode"]`)).toBe(null);
      await page.keyboard.press("Escape");
      // Upstream's shortcut for the toggle, pressed in the editor's canvas.
      const box = await page.locator(ed).boundingBox();
      await page.mouse.click(box.x + box.width - 40, box.y + box.height - 80);
      await page.keyboard.press("Alt+Shift+D");
      await sleep(200);
      const after = await page.$eval(ed, (e) => ({
        attr: e.getAttribute("theme"),
        dark: e.querySelector(".excalidraw").classList.contains("theme--dark"),
      }));
      expect(after).toEqual({ attr: "dark", dark: true });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("exports and saves keep the scene's own background", async () => {
    const ui = await boot();
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      // An edit, autosaved: the written file keeps its white background.
      await ui.drag([40, 80], [100, 80]);
      const w = await until(() => ui.writes()[0]);
      expect(rectX(w.contents)).toBe(100);
      expect(JSON.parse(w.contents).appState.viewBackgroundColor).toBe("#ffffff");
      const out = await ui.page.evaluate(async () => {
        const ed = document.querySelector("#preview-host excali-editor");
        const svg = await ed.export("svg");
        const png = await ed.export("png");
        const bmp = await createImageBitmap(png);
        const c = document.createElement("canvas");
        c.width = bmp.width;
        c.height = bmp.height;
        const ctx = c.getContext("2d");
        ctx.drawImage(bmp, 0, 0);
        return {
          svgWhite: /fill="#ffffff"|fill="#fff"|fill="white"/i.test(svg),
          svgBg: /hsl\(|rgb\(30, 30, 46\)|#1e1e2e/i.test(svg),
          corner: [...ctx.getImageData(1, 1, 1, 1).data],
        };
      });
      // On Default, with the canvas on the app's background: the SVG and the
      // PNG are still white.
      expect(out.svgWhite).toBe(true);
      expect(out.svgBg).toBe(false);
      expect(out.corner).toEqual([255, 255, 255, 255]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("closing a drawing stops it following the theme", async () => {
    const ui = await boot();
    try {
      // Count the element's theme writes: a closed drawing's editor must not
      // be touched by a theme switch.
      await ui.page.evaluate(() => {
        window.__themeSets = 0;
        const set = Element.prototype.setAttribute;
        Element.prototype.setAttribute = function (name, value) {
          if (this.localName === "excali-editor" && name === "theme") window.__themeSets++;
          return set.call(this, name, value);
        };
      });
      await ui.open(F);
      await until(() => ui.editorState());
      const before = await ui.page.evaluate(() => window.__themeSets);
      expect(before).toBeGreaterThan(0);
      await ui.theme("Catppuccin Latte");
      expect(await until(async () => (await ui.page.evaluate(() => window.__themeSets)) > before)).toBe(true);
      // Flip to the JSON: the editor goes, and with it its listener.
      await ui.page.click("#editor-render");
      await until(async () => (await ui.buffer())?.includes('"type": "excalidraw"'));
      const after = await ui.page.evaluate(() => window.__themeSets);
      await ui.theme("Default");
      await sleep(200);
      expect(await ui.page.evaluate(() => window.__themeSets)).toBe(after);
      expect(ui.errors).toEqual([]);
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

// excali-rust ex-602: the drawing saves like a text file does. An edit wears
// the unsaved dot and autosaves through fs_write_text; leaving the tab flushes
// it; the file is watched, so a change on disk reloads a clean drawing and
// puts the code editor's conflict bar over unsaved edits; and an SSH
// workspace's drawing saves to its host exactly as before.
describe.skipIf(!ready)(".excalidraw saves through fs_write_text", () => {
  test("an edit marks the drawing unsaved, then autosaves it and the dot clears", async () => {
    const ui = await boot();
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      await ui.drag([40, 80], [100, 80]);
      expect(await until(async () => (await ui.status()).dirty)).toBe(true);
      expect(await until(() => ui.writes()[0])).toBeTruthy();
      const w = ui.writes()[0];
      expect(w.path).toBe(F);
      expect(rectX(w.contents)).toBe(100);
      expect(await until(async () => !(await ui.status()).dirty)).toBe(true);
      expect(await ui.editorState()).toMatchObject({ dirty: false });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("⌘S in the editor saves at once, without waiting for the autosave", async () => {
    const ui = await boot();
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      await ui.drag([40, 80], [100, 80]);
      await ui.page.keyboard.press("Meta+s");
      const w = await until(() => ui.writes()[0], 500);
      expect(w && rectX(w.contents)).toBe(100);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("leaving the tab with unsaved edits writes them", async () => {
    const G = `${ROOT}/notes.txt`;
    const ui = await boot({ [F]: SCENE, [G]: "notes\n" });
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      await ui.drag([40, 80], [100, 80]);
      await ui.open(G);
      const w = await until(() => ui.writes().find((c) => c.path === F), 700);
      expect(w && rectX(w.contents)).toBe(100);
      expect(ui.store.get(G)).toBe("notes\n");
      // Back on the drawing: the saved scene, clean.
      await ui.open(F);
      expect(await until(async () => (await ui.editorState())?.elementCount === 2)).toBe(true);
      expect((await ui.status()).dirty).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the drawing's file is watched, and a change on disk reloads a clean drawing", async () => {
    const ui = await boot();
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      const watched = await until(() =>
        ui.backend.callsOf("fs_watch_files").find((c) => c.paths.includes(F)));
      expect(watched.conn).toBe(null);
      ui.changeOnDisk(F, OTHER);
      expect(await until(async () => (await ui.editorState())?.elementCount === 1)).toBe(true);
      expect((await ui.status()).text).toContain("reloaded");
      expect(await ui.conflictShown()).toBe(false);
      expect(ui.writes()).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("our own save's echo does not reload the drawing", async () => {
    const ui = await boot();
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      await ui.drag([40, 80], [100, 80]);
      await ui.page.keyboard.press("Meta+s");
      await until(() => ui.writes()[0]);
      ui.backend.emit("fs://file-changed", { paths: [F] });
      await sleep(400);
      expect((await ui.status()).text).not.toContain("reloaded");
      expect(await ui.conflictShown()).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a change on disk under unsaved edits puts up the conflict bar; nothing is written until Keep mine", async () => {
    const ui = await boot();
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      await ui.drag([40, 80], [100, 80]);
      ui.changeOnDisk(F, OTHER);
      expect(await until(() => ui.conflictShown())).toBe(true);
      expect((await ui.status()).text).toContain("changed on disk");
      // Well past the autosave: it is held, as a text file's is.
      await sleep(1200);
      expect(ui.writes()).toEqual([]);
      expect(ui.store.get(F)).toBe(OTHER);
      expect(await ui.page.textContent("#editor-conflict-keep")).toBe("Keep mine (overwrite)");
      await ui.page.click("#editor-conflict-keep");
      const w = await until(() => ui.writes()[0]);
      expect(rectX(w.contents)).toBe(100);
      expect(await until(async () => !(await ui.conflictShown()))).toBe(true);
      expect(await ui.editorState()).toMatchObject({ elementCount: 2 });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a save that finds the file changed since it was loaded is a conflict; Reload takes the disk's version", async () => {
    const ui = await boot();
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      // No watcher event: the save's own check catches it.
      ui.changeOnDisk(F, OTHER, { event: false });
      await ui.drag([40, 80], [100, 80]);
      expect(await until(() => ui.conflictShown())).toBe(true);
      expect(ui.writes()).toEqual([]);
      await ui.page.click("#editor-conflict-reload");
      expect(await until(async () => (await ui.editorState())?.elementCount === 1)).toBe(true);
      expect(await until(async () => !(await ui.conflictShown()))).toBe(true);
      expect((await ui.status()).dirty).toBe(false);
      await sleep(1000);
      expect(ui.writes()).toEqual([]);
      expect(ui.store.get(F)).toBe(OTHER);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an SSH workspace's drawing saves to its host through fs_write_text with the connection", async () => {
    const BOX = { host: "build-box", user: "dev", port: 22 };
    const ui = await boot({ [F]: SCENE }, { connection: BOX });
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      await ui.drag([40, 80], [100, 80]);
      const w = await until(() => ui.writes()[0]);
      expect(w.conn).toEqual(BOX);
      expect(rectX(w.contents)).toBe(100);
      expect(ui.backend.callsOf("fs_read_text").every((c) => c.conn?.host === "build-box")).toBe(true);
      // A host's files are not in the local watch set.
      expect(ui.backend.callsOf("fs_watch_files").some((c) => c.paths.includes(F))).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  /// Right-click `target` in the tree and pick the menu row `label`.
  const treeMenu = async (ui, target, label) => {
    await ui.page.locator(target).click({ button: "right" });
    await ui.page.locator(".tree-menu button", { hasText: label }).click();
  };
  const row = (path) => `#tree-root .tree-item[data-path="${path}"]`;

  test("the tree's New drawing creates the file, writes upstream's empty scene and opens it in the editor", async () => {
    const ui = await boot();
    try {
      await ui.page.locator(row(F)).waitFor();
      // A file's menu and the blank area's both offer it, beside New file and New folder.
      await ui.page.locator(row(F)).click({ button: "right" });
      expect(await ui.page.locator(".tree-menu button").allTextContents())
        .toEqual(expect.arrayContaining(["New file", "New drawing", "New folder"]));
      await ui.page.keyboard.press("Escape");
      await treeMenu(ui, "#tree-root", "New drawing");
      const field = ui.page.locator("#tree-root .tree-edit");
      await field.fill("plan");
      await field.press("Enter");
      const P = `${ROOT}/plan.excalidraw`;
      expect(await until(() => ui.writes()[0])).toBeTruthy();
      expect(ui.backend.callsOf("fs_create")).toEqual([{ path: P, isDir: false, conn: null }]);
      const [w] = ui.writes();
      expect(w.path).toBe(P);
      expect(w.baseHash).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
      expect(JSON.parse(w.contents)).toEqual({
        type: "excalidraw",
        version: 2,
        source: "http://hut.test",
        elements: [],
        appState: {
          gridSize: 20,
          gridStep: 5,
          gridModeEnabled: false,
          viewBackgroundColor: "#ffffff",
          lockedMultiSelections: {},
        },
        files: {},
      });
      // It opens in the editor, empty and clean, and shows in the tree.
      expect(await until(async () => (await ui.editorState())?.elementCount === 0)).toBe(true);
      expect((await ui.editorState()).dirty).toBe(false);
      await ui.page.locator(row(P)).waitFor();
      await sleep(1000);
      expect(ui.writes().length).toBe(1);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("New drawing on a taken name shows the refusal and writes nothing", async () => {
    const ui = await boot();
    try {
      await ui.page.locator(row(F)).waitFor();
      await treeMenu(ui, "#tree-root", "New drawing");
      const field = ui.page.locator("#tree-root .tree-edit");
      await field.fill("flow");
      await field.press("Enter");
      await ui.page.locator("#tree-root .tree-error:not([hidden])").waitFor();
      expect(await ui.page.textContent("#tree-root .tree-error")).toBe('"flow.excalidraw" already exists');
      expect(ui.writes()).toEqual([]);
      expect(ui.store.get(F)).toBe(SCENE);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an SSH workspace's New drawing creates and writes on its host", async () => {
    const BOX = { host: "build-box", user: "dev", port: 22 };
    const ui = await boot({ [F]: SCENE }, { connection: BOX });
    try {
      await ui.page.locator(row(F)).waitFor();
      await treeMenu(ui, "#tree-root", "New drawing");
      const field = ui.page.locator("#tree-root .tree-edit");
      await field.fill("arch");
      await field.press("Enter");
      const w = await until(() => ui.writes()[0]);
      expect(ui.backend.callsOf("fs_create")).toEqual([{ path: `${ROOT}/arch.excalidraw`, isDir: false, conn: BOX }]);
      expect(w.conn).toEqual(BOX);
      expect(JSON.parse(w.contents).elements).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("deleting a drawing from the tree asks, then trashes it through fs_trash", async () => {
    const ui = await boot();
    try {
      await ui.page.locator(row(F)).waitFor();
      await treeMenu(ui, row(F), "Delete");
      const confirm = ui.page.locator(".confirm-overlay");
      await confirm.waitFor();
      expect(await confirm.locator(".modal-title").textContent()).toBe("Move file “flow.excalidraw” to the Trash?");
      await confirm.getByRole("button", { name: "Move to Trash", exact: true }).click();
      expect(await until(() => ui.backend.callsOf("fs_trash").length === 1)).toBe(true);
      expect(ui.backend.callsOf("fs_trash")).toEqual([{ path: F, conn: null }]);
      expect(await until(async () => (await ui.page.locator(row(F)).count()) === 0)).toBe(true);
      expect(ui.store.has(F)).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a drawing the trash guard refuses stays, open and unwritten, and the refusal is shown", async () => {
    const ui = await boot();
    try {
      // The app's guard (trash_refusal) refuses what it must: here, as for a
      // drawing at the top of a volume, whatever the tree asks.
      ui.backend.on("fs_trash", () => {
        throw "refusing to delete a top-level path";
      });
      await ui.open(F);
      await until(() => ui.editorState());
      await ui.page.locator(row(F)).waitFor();
      await treeMenu(ui, row(F), "Delete");
      const confirm = ui.page.locator(".confirm-overlay");
      await confirm.waitFor();
      await confirm.getByRole("button", { name: "Move to Trash", exact: true }).click();
      const toast = ui.page.locator(".toast.err", { hasText: "Could not delete" });
      await toast.waitFor();
      expect(await toast.textContent()).toBe("Could not delete: refusing to delete a top-level path");
      expect(ui.backend.callsOf("fs_trash")).toEqual([{ path: F, conn: null }]);
      expect(ui.store.get(F)).toBe(SCENE);
      expect(await ui.page.locator(row(F)).count()).toBe(1);
      expect((await ui.editorState())?.elementCount).toBe(2);
      await sleep(1000);
      expect(ui.writes()).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  // --- The personal library (ex-604) ---
  const LIB = "/Users/me/.term-hut/excalidraw/library.excalidrawlib";
  const RAW = "https://raw.githubusercontent.com/excalidraw/excalidraw-libraries/main/libraries/me/shapes.excalidrawlib";
  const ADD_LINK = `https://libraries.excalidraw.com/?theme=dark#addLibrary=${encodeURIComponent(RAW)}&token=abc`;
  const library = (...ids) => JSON.stringify({
    type: "excalidrawlib",
    version: 2,
    source: "https://excalidraw.com",
    libraryItems: ids.map((id, i) => ({
      id,
      status: "published",
      created: 1,
      name: id,
      // With its fractional index, as a library upstream saved has it: an
      // element without one is re-indexed on restore (syncInvalidIndices),
      // which re-versions it, so it would never match a stored copy.
      elements: [{ ...shape(`${id}-el`, "rectangle", 40 + i), index: "a0" }],
    })),
  }, null, 2);
  const libIds = (text) => JSON.parse(text).libraryItems.map((i) => i.id);
  const libWrites = (ui, path = LIB) => ui.writes().filter((w) => w.path === path);
  /// The header's Import library, then the dialog's choice.
  const importVia = async (ui, choice) => {
    await ui.page.locator('#editor-actions button[aria-label="Import library"]').click();
    await ui.page.locator(".confirm-modal .modal-btn", { hasText: choice }).click();
  };
  const pasteLink = async (ui, link) => {
    await importVia(ui, "Paste a link");
    await ui.page.locator(".confirm-modal .prompt-input").fill(link);
    await ui.page.locator(".confirm-modal .modal-btn.primary").click();
  };
  const toasts = (ui) => ui.page.evaluate(() => [...document.querySelectorAll(".toast")].map((t) => t.textContent));

  test("a libraries.excalidraw.com #addLibrary link is fetched from the allow-listed URL and merged into ~/.term-hut's library", async () => {
    const ui = await boot({ [F]: SCENE, [LIB]: library("mine") });
    const fetched = [];
    await ui.page.route("https://raw.githubusercontent.com/**", (route) => {
      fetched.push(route.request().url());
      return route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, body: library("theirs") });
    });
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      // The editor opens with the stored library.
      const opened = await until(() => ui.page.evaluate(() => {
        const ids = JSON.parse(document.querySelector("#preview-host excali-editor").exportLibrary()).libraryItems.map((i) => i.id);
        return ids.length ? ids : null;
      }));
      expect(opened).toEqual(["mine"]);
      await pasteLink(ui, ADD_LINK);
      const w = await until(() => libWrites(ui)[0]);
      expect(fetched).toEqual([RAW]);
      // mergeLibraryItems: the new item first, the stored one kept.
      expect(libIds(w.contents)).toEqual(["theirs", "mine"]);
      expect(JSON.parse(w.contents)).toMatchObject({ type: "excalidrawlib", version: 2 });
      expect(ui.store.get(LIB)).toBe(w.contents);
      expect(await until(async () => (await toasts(ui)).find((t) => t.includes("2 items")))).toContain("~/.term-hut/excalidraw/library.excalidrawlib");
      // The library is not the drawing: the scene stays clean and unwritten.
      await sleep(1000);
      expect((await ui.editorState()).dirty).toBe(false);
      expect(ui.writes().filter((x) => x.path === F)).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the first import makes ~/.term-hut/excalidraw and the library file, never clobbering", async () => {
    const ui = await boot();
    await ui.page.route("https://raw.githubusercontent.com/**", (route) =>
      route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, body: library("theirs") }));
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      await pasteLink(ui, RAW);
      const w = await until(() => libWrites(ui)[0]);
      expect(ui.backend.callsOf("fs_create")).toEqual([
        { path: "/Users/me/.term-hut", isDir: true, conn: null },
        { path: "/Users/me/.term-hut/excalidraw", isDir: true, conn: null },
        { path: LIB, isDir: false, conn: null },
      ]);
      expect(w.baseHash).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
      expect(libIds(w.contents)).toEqual(["theirs"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a URL off upstream's allow-list is refused before any fetch, and nothing is written", async () => {
    const ui = await boot({ [F]: SCENE, [LIB]: library("mine") });
    const fetched = [];
    await ui.page.route("https://evil.example/**", (route) => {
      fetched.push(route.request().url());
      return route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, body: library("bad") });
    });
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      await pasteLink(ui, "https://evil.example/shapes.excalidrawlib");
      const t = await until(async () => (await toasts(ui)).find((x) => x.includes("evil.example")));
      expect(t).toContain("Could not import the library");
      await sleep(500);
      expect(fetched).toEqual([]);
      expect(libWrites(ui)).toEqual([]);
      expect(ui.store.get(LIB)).toBe(library("mine"));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a chosen .excalidrawlib file merges into the library", async () => {
    const ui = await boot({ [F]: SCENE, [LIB]: library("mine") });
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      const chooser = ui.page.waitForEvent("filechooser");
      await importVia(ui, "Choose a file");
      await (await chooser).setFiles({ name: "shapes.excalidrawlib", mimeType: "application/json", buffer: Buffer.from(library("filed", "mine")) });
      const w = await until(() => libWrites(ui)[0]);
      expect(libIds(w.contents)).toEqual(["filed", "mine"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an SSH workspace's library is its host's ~/.term-hut, every call naming the connection", async () => {
    const BOX = { host: "build-box", user: "dev", port: 22 };
    const HOST_LIB = "~/.term-hut/excalidraw/library.excalidrawlib";
    const ui = await boot({ [F]: SCENE, [HOST_LIB]: library("hosted") }, { connection: BOX });
    await ui.page.route("https://raw.githubusercontent.com/**", (route) =>
      route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, body: library("theirs") }));
    try {
      await ui.open(F);
      await until(() => ui.editorState());
      await pasteLink(ui, ADD_LINK);
      const w = await until(() => libWrites(ui, HOST_LIB)[0]);
      expect(w.conn).toEqual(BOX);
      expect(libIds(w.contents)).toEqual(["theirs", "hosted"]);
      expect(ui.backend.callsOf("resolve_local_dir")).toEqual([]);
      expect(ui.backend.callsOf("fs_read_text").filter((c) => c.path === HOST_LIB).every((c) => c.conn?.host === "build-box")).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
