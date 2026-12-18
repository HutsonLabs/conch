// The iOS app's icon master (src-tauri/icons/conch/masters/midnight-ios-1024.png,
// tauri.ios.conf.json bundle.icon): Tauri's iOS build wants RGBA, and App
// Store Connect wants it opaque. scripts/render-app-icons.sh writes it as
// PNG32 (an alpha channel, every pixel opaque) and checks it after.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";

const ROOT = join(import.meta.dir, "..", "..");
const MASTER = join(ROOT, "src-tauri/icons/conch/masters/midnight-ios-1024.png");

/// A PNG's header and its pixels, unfiltered (8-bit, non-interlaced).
function readPng(buf) {
  expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  let at = 8;
  let head = null;
  const idat = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString("latin1", at + 4, at + 8);
    const data = buf.subarray(at + 8, at + 8 + len);
    if (type === "IHDR") head = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] };
    if (type === "IDAT") idat.push(data);
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = { 6: 4, 2: 3 }[head.color];
  const stride = head.width * bpp;
  const px = Buffer.alloc(stride * head.height);
  for (let y = 0; y < head.height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = px.subarray(y * stride, (y + 1) * stride);
    const up = y ? px.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = up[i];
      const c = i >= bpp ? up[i - bpp] : 0;
      let p = 0;
      if (f === 1) p = a;
      else if (f === 2) p = b;
      else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) {
        const q = a + b - c;
        const [pa, pb, pc] = [Math.abs(q - a), Math.abs(q - b), Math.abs(q - c)];
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      row[i] = (src[i] + p) & 0xff;
    }
  }
  return { ...head, px, bpp };
}

test("the iOS master is 1024² RGBA, and every pixel opaque", () => {
  const png = readPng(readFileSync(MASTER));
  expect([png.width, png.height, png.depth, png.interlace]).toEqual([1024, 1024, 8, 0]);
  expect(png.color).toBe(6); // RGBA: Tauri's iOS icon step refuses RGB
  let clear = 0;
  for (let i = 3; i < png.px.length; i += 4) if (png.px[i] !== 255) clear++;
  expect(clear).toBe(0);
});

test("render-app-icons.sh writes it as PNG32 and checks it is RGBA", () => {
  const sh = readFileSync(join(ROOT, "scripts/render-app-icons.sh"), "utf8");
  const line = sh.split("\n").find((l) => l.includes('"$MASTERS/midnight-ios-1024.png"') && l.startsWith("magick "));
  expect(line).toContain('-alpha off PNG32:"$MASTERS/midnight-ios-1024.png"');
  expect(sh).toMatch(/srgba[\s\S]*midnight-ios-1024\.png/i);
});
