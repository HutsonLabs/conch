// A headless term.hut page with a fake backend, for the Playwright suites
// under ui/e2e (docs/plans/remote-server.md T5.7 / T8.2: "Covered by bun test
// and Playwright").
//
// No daemon: the page is the working tree's ui/ served by page.route on a
// made-up origin, and the browser transport's WebSocket (tauri.js: invoke and
// listen ride <base>/ws) is answered by page.routeWebSocket. A test scripts
// the backend per command and pushes backend events, so it can drive states a
// real host won't produce on cue — a link cut mid-save, a slow keep-mine —
// and never touches the user's real ~/.term-hut, ~/.ssh or hosts.
//
// Chromium comes from Playwright's cache (~/Library/Caches/ms-playwright on
// macOS, ~/.cache/ms-playwright on Linux); `browserPath()` is null when there
// is none, and the suites skip. HUT_E2E_REQUIRED=1 (CI, .workflows/ui.yml)
// turns a missing playwright-core or Chromium into a failure instead.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, normalize } from "node:path";

const UI = join(import.meta.dir, "..");
const ORIGIN = "http://hut.test";

const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
};

/// Playwright's cached Chromium (the newest headless shell, else the newest
/// full build), or $HUT_CHROMIUM; null when neither exists.
export function browserPath() {
  const path = findBrowser();
  if (!path && process.env.HUT_E2E_REQUIRED) throw new Error("ui/e2e: HUT_E2E_REQUIRED is set and no Chromium was found");
  return path;
}

function findBrowser() {
  if (process.env.HUT_CHROMIUM) return existsSync(process.env.HUT_CHROMIUM) ? process.env.HUT_CHROMIUM : null;
  const cache = join(homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
  if (!existsSync(cache)) return null;
  const pick = (prefix, rel) =>
    readdirSync(cache)
      .filter((d) => d.startsWith(prefix))
      .sort((a, b) => Number(b.split("-").pop()) - Number(a.split("-").pop()))
      .flatMap((d) => rel.map((r) => join(cache, d, r)))
      .find(existsSync) ?? null;
  return (
    pick("chromium_headless_shell-", [
      "chrome-headless-shell-mac-arm64/chrome-headless-shell",
      "chrome-headless-shell-mac-x64/chrome-headless-shell",
      "chrome-headless-shell-linux64/chrome-headless-shell",
    ]) ??
    pick("chromium-", [
      "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
      "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
      "chrome-linux/chrome",
    ])
  );
}

/// playwright-core, or null when ui/e2e's `bun install` hasn't been run.
export async function playwright() {
  try {
    return await import("playwright-core");
  } catch (e) {
    if (process.env.HUT_E2E_REQUIRED) throw e;
    return null;
  }
}

/// A fake backend: `on(cmd, fn(args))` scripts a command (return a value, or
/// throw a string for the `{ err }` reply); unscripted commands answer null.
/// `emit(event, payload)` pushes a backend event; `calls` logs every invoke.
function fakeBackend() {
  // font_faces is asked at boot for a UI or mono family the machine doesn't
  // have (always, on a CI runner), and a real backend answers a list; a null
  // would stop main.js before the editor exists.
  const handlers = new Map([
    ["font_faces", () => []],
  ]);
  const sockets = new Set();
  const calls = [];
  return {
    calls,
    on: (cmd, fn) => handlers.set(cmd, fn),
    emit(event, payload) {
      for (const ws of sockets) ws.send(JSON.stringify({ type: "event", event, payload }));
    },
    callsOf: (cmd) => calls.filter((c) => c.cmd === cmd).map((c) => c.args),
    attach(ws) {
      sockets.add(ws);
      ws.onClose(() => sockets.delete(ws));
      ws.onMessage(async (raw) => {
        let m;
        try {
          m = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (m.type !== "invoke") return;
        calls.push({ cmd: m.cmd, args: m.args });
        const fn = handlers.get(m.cmd);
        try {
          const ok = fn ? await fn(m.args ?? {}) : null;
          ws.send(JSON.stringify({ id: m.id, ok: ok ?? null }));
        } catch (e) {
          ws.send(JSON.stringify({ id: m.id, err: String(e) }));
        }
      });
    },
  };
}

/// Launch Chromium on the working tree's ui/ with a fake backend. Returns
/// `{ browser, page, backend, errors, close }`; `errors` collects uncaught
/// page errors, which a suite should expect to stay empty. `setup(backend)`
/// runs before the page loads, so boot-time commands are already scripted;
/// `init`, a `[fn, arg]` pair, runs in the page before any of its scripts
/// (seeding localStorage as a previous launch left it). `device` replaces
/// the page's context options (a phone: viewport, userAgent, isMobile,
/// hasTouch, deviceScaleFactor) and `query` is appended to the page URL
/// (`?mobile=1`). `origin` is where the page claims to be served from — a
/// LAN host by default; `http://localhost:6767` for a browser on this machine
/// (platform.js backendIsHere). Nothing listens there: every request is
/// answered by the routes below. `fresh` leaves a new install's minimal
/// layout (an unpinned top bar and sidebar, no tab row for one tab); without
/// it the page starts as an install from before those settings did — bar
/// and sidebar pinned — which is the chrome every other suite drives — and
/// with Minimal notifications off, so every toast a suite waits on (the
/// confirmations and progress lines included) still pops up.
export async function openUi(pw, setup, init, { device = null, query = "", origin = ORIGIN, fresh = false } = {}) {
  const browser = await pw.chromium.launch({ executablePath: browserPath(), headless: true });
  const page = await browser.newPage(device ?? { viewport: { width: 1400, height: 900 } });
  if (init) await page.addInitScript(...init);
  if (!fresh)
    await page.addInitScript((key) => {
      // The app's own page only: a sandboxed frame (the HTML viewer) has no
      // storage to read.
      if (window !== window.top) return;
      try {
        const blob = JSON.parse(localStorage.getItem(key) || "{}");
        if (blob.settings?.topbarPinned !== undefined) return;
        blob.settings = { ...(blob.settings || {}), topbarPinned: true, sidebarPinned: true, tabsHideSingle: false,
          "notify.minimal": false };
        localStorage.setItem(key, JSON.stringify(blob));
      } catch {
        // no storage: the page starts as a new install
      }
    }, "termhut.ui.v1");
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e?.stack ?? e)));
  const backend = fakeBackend();
  await setup?.(backend);
  await page.routeWebSocket(/\/ws$/, (ws) => backend.attach(ws));
  await page.route(`${origin}/**`, (route) => {
    const url = new URL(route.request().url());
    const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    const file = normalize(join(UI, rel));
    if (!file.startsWith(UI) || !existsSync(file)) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({
      status: 200,
      contentType: TYPES[extname(file)] ?? "application/octet-stream",
      body: readFileSync(file),
    });
  });
  await page.goto(`${origin}/${query}`);
  return { browser, page, backend, errors, close: () => browser.close() };
}

/// Wait until the page has booted into the workspace at `root`: its anchor
/// active and the anchor listeners settled (the editor's followWorkspace
/// among them). Static markup like #editor-host says nothing about boot —
/// main.js awaits the bundled fonts before any init runs, so a file opened
/// as soon as #editor-host exists reaches an editor with no group yet, and
/// one opened before the first emit is closed again under it.
/// (Polled with evaluate: waitForFunction takes a returned Promise as
/// truthy rather than awaiting it.)
export async function workspaceReady(page, root, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const ok = await page.evaluate(async (r) => {
      const anchors = await import("/src/anchors.js");
      if (anchors.activePath() !== r) return false;
      await anchors.anchorsSettled();
      return true;
    }, root);
    if (ok) return;
    if (Date.now() > end) throw new Error(`workspace ${root} never became active`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/// A host with a local history (hut_core::history), in memory, for the file
/// timeline (⌘⌥Y): `files` (path -> text) answers fs_read_text and takes
/// fs_write_text, every save is recorded as hut-core records it (never the
/// same text twice in a row), and history_list / history_read /
/// history_record answer from the recorded versions. `seed(path, text,
/// extra)` adds a version as if made earlier (an agent turn, a change on
/// disk); `entries(path)` is the index, oldest first.
export function fakeHistory(backend, files) {
  const blobs = new Map();
  const index = new Map();
  const hash = (t) => createHash("sha256").update(t, "utf8").digest("hex");
  const record = (path, text, origin, extra = {}) => {
    const list = index.get(path) ?? [];
    const h = hash(text);
    if (list.at(-1)?.hash === h) return null;
    blobs.set(h, text);
    const e = { ts: Date.now(), path, hash: h, size: text.length, origin, added: 0, deleted: 0, ...extra };
    list.push(e);
    index.set(path, list);
    return e;
  };
  backend.on("fs_read_text", ({ path, withHash }) => {
    const text = files.get(path);
    if (text === undefined) throw `No such file or directory: ${path}`;
    return withHash ? { text, hash: hash(text) } : text;
  });
  // history_record announces a restore; the save of exactly that text is
  // recorded as it (hut_core::history::announce_restore / after_save), and
  // a restore whose save never lands records nothing.
  const pending = new Map(); // path -> { hash, from }
  backend.on("fs_write_text", ({ path, contents }) => {
    files.set(path, contents);
    const p = pending.get(path);
    if (p?.hash === hash(contents)) {
      pending.delete(path);
      record(path, contents, "restore", { from: p.from });
    } else {
      record(path, contents, "saved");
    }
    return null;
  });
  backend.on("history_list", ({ path }) => ({
    entries: [...(index.get(path) ?? [])].reverse(),
    bytes: [...blobs.values()].reduce((n, t) => n + t.length, 0),
    cap: 256 * 1024 * 1024,
    days: 30,
    dir: "/Users/me/.term-hut/history",
  }));
  backend.on("history_read", ({ hash: h }) => {
    if (!blobs.has(h)) throw `No such file or directory (os error 2)`;
    return blobs.get(h);
  });
  backend.on("history_record", ({ path, contents, from }) => {
    const h = hash(contents);
    blobs.set(h, contents);
    pending.set(path, { hash: h, from });
    return { pending: true, hash: h };
  });
  return {
    seed: (path, text, extra = {}) => record(path, text, extra.origin ?? "external", extra),
    entries: (path) => index.get(path) ?? [],
  };
}
