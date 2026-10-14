// The tree's "Show in Finder" (File Manager off a Mac) drives the backend
// machine's file manager, so it's offered only where that machine is the one
// in front of you: a local workspace in the desktop app or a browser over
// loopback. On an SSH workspace there's no local file to show, and from a
// browser across the LAN the window would open on the server's screen. A
// failed reveal says so instead of doing nothing — on Linux it used to run
// macOS's `open -R` and fail silently.
//
// The backend is harness.js's fake; nothing touches the real file manager.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/home/me/proj";
const F = `${ROOT}/notes.md`;
const BOX = { host: "build-box", user: "dev", port: 22 };
const LOOPBACK = "http://localhost:6767";

async function boot({ connection = null, origin, reveal = () => null } = {}) {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({
      anchors: [{ id: "a1", name: "proj", path: ROOT, ...(connection ? { connection } : {}) }],
      activeAnchorId: "a1",
      rev: 1,
    }));
    b.on("ssh_realpath", ({ path }) => path);
    b.on("fs_list", ({ path }) => (path === ROOT
      ? { entries: [{ name: "notes.md", isDir: false, size: 1, mtime: 0 }], capped: false, total: 1 }
      : { entries: [], capped: false, total: 0 }));
    b.on("fs_reveal", reveal);
  }, null, origin ? { origin } : {});
  ui.page.setDefaultTimeout(10_000);
  return ui;
}

const until = async (fn, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    const v = await fn();
    if (v) return v;
  }
  return null;
};

const row = `#tree-root .tree-item[data-path="${F}"]`;
async function menuLabels(ui) {
  await ui.page.locator(row).click({ button: "right" });
  return ui.page.locator(".tree-menu button").allTextContents();
}

describe.skipIf(!ready)("tree: Show in file manager", () => {
  test("a local workspace over loopback offers it and reveals the file with no connection", async () => {
    const ui = await boot({ origin: LOOPBACK });
    try {
      const labels = await menuLabels(ui);
      // Chromium headless reports the host's platform: Finder on a Mac.
      const name = process.platform === "darwin" ? "Finder" : "File Manager";
      expect(labels).toContain(`Show in ${name}`);
      await ui.page.locator(".tree-menu button", { hasText: `Show in ${name}` }).click();
      expect(await until(() => ui.backend.callsOf("fs_reveal")[0])).toEqual({ path: F, conn: null });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a failed reveal says so in a toast", async () => {
    const ui = await boot({ origin: LOOPBACK, reveal: () => { throw "no file manager answered"; } });
    try {
      await ui.page.locator(row).click({ button: "right" });
      await ui.page.locator(".tree-menu button", { hasText: "Show in" }).click();
      await ui.page.getByText("no file manager answered").waitFor();
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an SSH workspace doesn't offer it", async () => {
    const ui = await boot({ origin: LOOPBACK, connection: BOX });
    try {
      const labels = await menuLabels(ui);
      expect(labels).toContain("Rename…");
      expect(labels.filter((l) => l.startsWith("Show in"))).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a browser across the LAN doesn't offer it", async () => {
    const ui = await boot();
    try {
      const labels = await menuLabels(ui);
      expect(labels).toContain("Rename…");
      expect(labels.filter((l) => l.startsWith("Show in"))).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
