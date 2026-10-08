// Inline images in a real browser engine: the vendored addon-image drawing a
// sixel and an iTerm2 OSC 1337 picture into a live terminal pane, next to the
// WebGL renderer, and the PTY being told its pixel size (termImages.js).
//
// The backend is a fake (harness.js): one local workspace, and the shell's
// output is whatever the test pushes as pty://output events.
//
// Needs ui/e2e's `bun install` (playwright-core) and a Chromium in
// Playwright's cache; without either the suite is skipped, not failed.
import { test, expect, describe } from "bun:test";
import { deflateSync } from "node:zlib";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/tmp/app";

/// A 64 x 48 sixel in solid red: 8 bands of 6 rows.
const SIXEL = `\x1bPq"1;1;64;48#0;2;100;0;0${"#0!64~-".repeat(8)}\x1b\\`;

/// A 32 x 32 solid green PNG, as OSC 1337 File=.
function iip() {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const W = 32;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(W).fill([0, 200, 0]).flat())]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(W, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(Array(W).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `\x1b]1337;File=inline=1;size=${png.length}:${png.toString("base64")}\x07`;
}

async function boot(init) {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({
      anchors: [{ id: "a1", name: "app", path: ROOT, connection: null }],
      activeAnchorId: "a1",
      rev: 1,
    }));
    b.on("fs_list", () => ({ entries: [] }));
    b.on("pty_spawn", () => 1);
  }, init);
  const until = async (fn, ms = 10_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  };
  const spawn = await until(() => ui.backend.callsOf("pty_spawn")[0]);
  const write = (text) =>
    ui.backend.emit(`pty://output/${spawn.termId}`, { gen: 1, bytes: [...Buffer.from(text, "latin1")] });
  // The colour 10px into the top-left corner — where an image written after
  // a clear lands — read off the image layer's own canvas (the text renderer
  // underneath isn't part of it).
  const layerPixel = () =>
    ui.page.evaluate(() => {
      const c = [...document.querySelectorAll("#terminal-stack .xterm-image-layer")]
        .find((el) => el.offsetParent !== null);
      return c ? [...c.getContext("2d").getImageData(10, 10, 1, 1).data] : null;
    });
  return { ...ui, spawn, write, until, layerPixel };
}

describe.skipIf(!ready)("inline images", () => {
  test("a sixel and an OSC 1337 image draw in the pane, and the PTY is told its pixel size", async () => {
    const ui = await boot();
    try {
      // pty_spawn carries the pixel size the tmux client reads once, at attach.
      expect(ui.spawn.pxWidth).toBeGreaterThan(ui.spawn.cols * 4);
      expect(ui.spawn.pxHeight).toBeGreaterThan(ui.spawn.rows * 8);
      ui.write(`\x1b[H\x1b[2J${SIXEL}\r\n`);
      const red = await ui.until(async () => {
        const p = await ui.layerPixel();
        return p && p[0] > 200 && p[1] < 50 && p[3] === 255 ? p : null;
      });
      expect(red).not.toBeNull();
      ui.write(`\x1b[H\x1b[2J${iip()}\r\n`);
      const green = await ui.until(async () => {
        const p = await ui.layerPixel();
        return p && p[1] > 150 && p[0] < 50 && p[3] === 255 ? p : null;
      });
      expect(green).not.toBeNull();
      // The DA1 reply now advertises sixel (the 4), which is what tmux keys on.
      ui.write("\x1b[c");
      const da = await ui.until(() =>
        ui.backend.callsOf("pty_write").find((c) => c.data?.startsWith("\x1b[?62;4")));
      expect(da).not.toBeNull();
      // The setting applies live: off takes the layer (and its pictures)
      // away, on brings the addon back for the next one.
      const setImages = (on) =>
        ui.page.evaluate(async (on) => (await import("/src/settings.js")).setSettings({ termImages: on }), on);
      await setImages(false);
      expect(await ui.page.locator("#terminal-stack .xterm-image-layer").count()).toBe(0);
      await setImages(true);
      ui.write(`\x1b[H\x1b[2J${SIXEL}\r\n`);
      expect(await ui.until(async () => (await ui.layerPixel())?.[0] > 200)).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a new cell size on the same grid still reaches the PTY", async () => {
    const ui = await boot();
    try {
      await new Promise((r) => setTimeout(r, 400)); // any startup resize settles
      const resizes = () => ui.backend.callsOf("pty_resize");
      const before = resizes().length;
      // A font change that leaves cols x rows alone: the renderer's cell
      // (what ptyPixels reads) moves by a few px over the whole pane, while
      // the fit still lands on the same grid — term.onResize never fires.
      // Which way has room depends on the pane's slack, so both are tried.
      const moved = await ui.page.evaluate(async () => {
        const m = await import("/src/terminals.js");
        const term = m.activeTerm();
        const cell = term._core._renderService.dimensions.css.cell;
        const { cols, rows } = term;
        for (const px of [3, -3, 2, -2, 1, -1, 6, -6]) {
          const h = cell.height;
          cell.height = h + px / rows;
          m.fitNow();
          if (term.cols === cols && term.rows === rows)
            return { cols, rows, pxHeight: Math.round(rows * cell.height) };
          cell.height = h;
          m.fitNow();
        }
        return null;
      });
      expect(moved).not.toBeNull();
      const sent = await ui.until(() => resizes().slice(before).at(-1));
      expect(sent).toMatchObject({ cols: moved.cols, rows: moved.rows, pxHeight: moved.pxHeight });
      // Refitting again with nothing changed sends nothing more.
      const n = resizes().length;
      await ui.page.evaluate(async () => (await import("/src/terminals.js")).fitNow());
      await new Promise((r) => setTimeout(r, 400));
      expect(resizes().length).toBe(n);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("with Inline images off the sequences are swallowed and nothing is drawn", async () => {
    const ui = await boot([
      () => localStorage.setItem("termhut.ui.v1", JSON.stringify({ settings: { termImages: false } })),
    ]);
    try {
      ui.write(`\x1b[H\x1b[2J${SIXEL}${iip()}\r\nafter\r\n`);
      await new Promise((r) => setTimeout(r, 500));
      expect(await ui.page.locator("#terminal-stack .xterm-image-layer").count()).toBe(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
