// Remote servers, Zed-style (owner request 2026-09-26): a server is logged
// into once and then lives in the server menu beside this machine; with it
// selected, the project menu's "+ Open folder on {server}…" opens a picker on
// that server with no host to type, listing the git repositories it
// discovered; the titlebar reads server (glyph + status badge), folder,
// branch, stats. The menus themselves are pinned by menus.test.js.
//
// The backend is harness.js's fake: a home directory on build-box with two
// checkouts under ~/code, one of them a git repository. Nothing touches the
// user's real ~/.ssh or hosts.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const BOX = { host: "build-box", user: "dev", port: 22 };
const HOME = "/home/dev";
const APP = `${HOME}/code/app`;

const dir = (name) => ({ name, isDir: true, size: null, mtime: 0 });
const TREE = {
  [HOME]: [dir("code"), dir("notes"), dir(".cache"), { name: ".bashrc", isDir: false, size: 1, mtime: 0 }],
  [`${HOME}/code`]: [dir("app"), dir("scratch")],
};

/// Boot on `doc` (the anchors doc) with build-box's home behind it.
async function boot(doc) {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, ...doc }));
    b.on("ssh_realpath", ({ path }) => {
      const full = path === "~" ? HOME : path.startsWith("~/") ? HOME + path.slice(1) : path;
      if (!(full in TREE) && !TREE[`${HOME}/code`].some((e) => `${HOME}/code/${e.name}` === full) && full !== `${HOME}/notes`) {
        throw `no such directory: ${path}`;
      }
      return full;
    });
    b.on("fs_list", ({ path }) => {
      const entries = TREE[path] ?? [];
      return { entries, capped: false, total: entries.length };
    });
    b.on("git_status", ({ path }) => ({ branch: path === APP ? "main" : null, dirty: false, op: null }));
  });
  await ui.page.waitForFunction(() => document.querySelector("#path-menu .anchor-none"));
  const ops = () => ui.backend.callsOf("anchors_apply").flatMap((c) => c.ops);
  return { ...ui, ops };
}

const BOX_KEY = "dev@build-box:22";
const openMenu = (ui) => ui.page.click("#status-path");
const openServerMenu = (ui) => ui.page.click("#status-server");

describe.skipIf(!ready)("remote servers", () => {
  test("a saved server with no project open is still listed, with a way to open a folder there", async () => {
    const ui = await boot({ anchors: [], activeAnchorId: null, servers: [BOX], location: BOX_KEY });
    try {
      await openServerMenu(ui);
      const row = ui.page.locator(`#server-menu .loc-row[data-location="${BOX_KEY}"]`);
      expect(await row.locator(".loc-name").textContent()).toBe("build-box");
      expect(await row.locator(".srv-mark").getAttribute("data-tone")).toBe("idle");
      expect(await ui.page.locator("#path-menu .anchor-add").allTextContents())
        .toEqual(["+ Open folder on build-box…"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("opening a folder on a saved server needs no host: the picker lists the repos it found, and opens one", async () => {
    const ui = await boot({ anchors: [], activeAnchorId: null, servers: [BOX], location: BOX_KEY });
    try {
      await openMenu(ui);
      await ui.page.getByRole("button", { name: "+ Open folder on build-box…" }).click();
      const picker = ui.page.locator(".server-picker");
      await picker.waitFor();
      expect(await ui.page.locator(".ssh-modal").count()).toBe(0);
      const found = picker.locator(".sp-row", { has: ui.page.locator(".sp-tag.tag-git") });
      await found.first().waitFor({ timeout: 5000 });
      expect(await found.locator(".sp-name").allTextContents()).toEqual(["app"]);
      expect(await found.locator(".sp-tag").textContent()).toBe("main");
      await found.first().click();
      await picker.waitFor({ state: "detached" });
      const upsert = ui.ops().find((o) => o.op === "upsert");
      expect(upsert.anchor.path).toBe(APP);
      expect(upsert.anchor.connection).toEqual(BOX);
      expect(ui.backend.callsOf("ssh_probe")).toEqual([]);
      expect(await ui.page.textContent("#status-path-text")).toBe("app");
      expect(await ui.page.textContent("#status-server-host")).toBe("build-box");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("typing completes against the server's folders, and Tab steps into one", async () => {
    const ui = await boot({ anchors: [], activeAnchorId: null, servers: [BOX] });
    try {
      await ui.page.evaluate(async (conn) => {
        (await import("/src/anchors.js")).openFolderOnServer(conn);
      }, BOX);
      const input = ui.page.locator(".server-picker .sp-input");
      await input.waitFor();
      await input.fill("~/co");
      const names = () => ui.page.locator(".server-picker .sp-row .sp-name").allTextContents();
      await ui.page.waitForFunction(() =>
        [...document.querySelectorAll(".server-picker .sp-name")].some((n) => n.textContent === "code"));
      expect(await names()).toEqual(["code"]);
      await input.press("Tab");
      expect(await input.inputValue()).toBe("~/code/");
      await ui.page.waitForFunction(() =>
        [...document.querySelectorAll(".server-picker .sp-name")].some((n) => n.textContent === "scratch"));
      expect(await names()).toEqual(["app", "scratch"]);
      await input.press("Escape");
      await ui.page.locator(".server-picker").waitFor({ state: "detached" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("connecting a server saves it, then opens the folder picker on its home", async () => {
    const ui = await boot({ anchors: [], activeAnchorId: null });
    try {
      ui.backend.on("ssh_probe", () => ({
        user: "dev", hostname: "build-box", port: 22, identities: ["~/.ssh/id_ed25519"], fromConfig: false,
        diagnosis: { kind: "ok", method: "publickey" },
      }));
      await openServerMenu(ui);
      await ui.page.getByRole("menuitem", { name: "+ Connect a server…" }).click();
      const modal = ui.page.locator(".ssh-modal");
      await modal.waitFor();
      expect(await modal.locator(".ssh-field label").allTextContents()).toEqual(["Host", "User", "Port", "Name"]);
      await ui.page.fill(".ssh-modal input", "dev@build-box");
      await modal.locator(".ssh-field input").last().fill("Build box");
      await ui.page.getByRole("button", { name: "Connect", exact: true }).click();
      await ui.page.locator(".server-picker").waitFor({ timeout: 8000 });
      // The name rides apart from the descriptor, which stays bare.
      expect(ui.ops()).toContainEqual({ op: "upsertServer", server: { host: "build-box", user: "dev" } });
      expect(ui.ops()).toContainEqual({ op: "nameServer", server: { host: "build-box", user: "dev" }, name: "Build box" });
      const row = ui.page.locator('#server-menu .loc-row[data-location="dev@build-box:0"]');
      expect(await row.count()).toBe(1);
      expect(await row.locator(".loc-name").textContent()).toBe("Build box");
      expect(await row.locator(".loc-detail").textContent()).toBe("dev@build-box");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Rename… names a server on this device: the menu, the titlebar, and its projects' connection untouched", async () => {
    const anchor = { id: "a1", path: APP, connection: BOX };
    const ui = await boot({ anchors: [anchor], activeAnchorId: null, servers: [BOX], location: BOX_KEY });
    try {
      await openServerMenu(ui);
      await ui.page.getByRole("menuitem", { name: "Rename…" }).click();
      const prompt = ui.page.locator(".confirm-overlay");
      await prompt.waitFor();
      expect(await prompt.locator(".prompt-input").getAttribute("placeholder")).toBe("build-box");
      await prompt.locator(".prompt-input").fill("  Build box ");
      await prompt.getByRole("button", { name: "Rename" }).click();
      await prompt.waitFor({ state: "detached" });
      expect(ui.ops()).toContainEqual({ op: "nameServer", server: BOX, name: "Build box" });
      expect(ui.ops().some((o) => o.op === "patch")).toBe(false);
      expect(await ui.page.locator("#status-server-host").textContent()).toBe("Build box");
      const row = ui.page.locator(`#server-menu .loc-row[data-location="${BOX_KEY}"]`);
      expect(await row.locator(".loc-name").textContent()).toBe("Build box");
      expect(await row.locator(".loc-detail").textContent()).toBe("dev@build-box:22");
      expect(await ui.page.locator(`#server-menu .loc-item:has(.loc-row[data-location="${BOX_KEY}"]) .loc-forget`).getAttribute("title"))
        .toBe("Forget Build box");

      // Empty: back to its host.
      await openServerMenu(ui);
      await ui.page.getByRole("menuitem", { name: "Rename…" }).click();
      await prompt.waitFor();
      expect(await prompt.locator(".prompt-input").inputValue()).toBe("Build box");
      await prompt.locator(".prompt-input").fill("");
      await prompt.getByRole("button", { name: "Rename" }).click();
      await prompt.waitFor({ state: "detached" });
      expect(ui.ops()).toContainEqual({ op: "nameServer", server: BOX, name: "" });
      expect(await row.locator(".loc-name").textContent()).toBe("build-box");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("this machine is renamed the same way, its usual label left under the name", async () => {
    const ui = await boot({ anchors: [], activeAnchorId: null, servers: [BOX], serverNames: { [BOX_KEY]: "Build box" } });
    try {
      const local = ui.page.locator('#server-menu .loc-row[data-location="local"]');
      await openServerMenu(ui);
      expect(await ui.page.locator(`#server-menu .loc-row[data-location="${BOX_KEY}"] .loc-name`).textContent()).toBe("Build box");
      const usual = await local.locator(".loc-name").textContent();
      await ui.page.getByRole("menuitem", { name: "Rename…" }).click();
      const prompt = ui.page.locator(".confirm-overlay");
      await prompt.waitFor();
      await prompt.locator(".prompt-input").fill("Studio");
      await prompt.locator(".prompt-input").press("Enter");
      await prompt.waitFor({ state: "detached" });
      expect(ui.ops()).toContainEqual({ op: "nameServer", server: "local", name: "Studio" });
      expect(await local.locator(".loc-name").textContent()).toBe("Studio");
      expect(await local.locator(".loc-detail").textContent()).toBe(usual);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("forgetting a server takes it and its projects out of the list, after asking", async () => {
    const anchor = { id: "a1", path: APP, connection: BOX };
    const ui = await boot({ anchors: [anchor], activeAnchorId: null, servers: [BOX], location: BOX_KEY });
    try {
      await openServerMenu(ui);
      await ui.page.getByRole("menuitem", { name: "Forget server…" }).click();
      const confirm = ui.page.locator(".confirm-overlay");
      await confirm.waitFor();
      expect(await confirm.locator(".confirm-body").textContent()).toContain("No files on the server are touched");
      await confirm.getByRole("button", { name: "Forget server" }).click();
      await confirm.waitFor({ state: "detached" });
      expect(ui.ops()).toContainEqual({ op: "remove", ids: ["a1"] });
      expect(ui.ops()).toContainEqual({ op: "removeServer", server: BOX });
      expect(await ui.page.locator(`#server-menu .loc-row[data-location="${BOX_KEY}"]`).count()).toBe(0);
      // Forgetting the server you stood on puts you back on this machine.
      expect(await ui.page.getAttribute("#status-server", "data-location")).toBe("local");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a server row's × forgets it without selecting it first", async () => {
    const anchor = { id: "a1", path: APP, connection: BOX };
    const ui = await boot({ anchors: [anchor], activeAnchorId: null, servers: [BOX] });
    try {
      await openServerMenu(ui);
      expect(await ui.page.getAttribute("#status-server", "data-location")).toBe("local");
      const x = ui.page.locator(`#server-menu .loc-item:has(.loc-row[data-location="${BOX_KEY}"]) .loc-forget`);
      expect(await x.isVisible()).toBe(true);
      expect(await ui.page.locator('#server-menu .loc-row[data-location="local"] ~ .loc-forget').count()).toBe(0);
      await x.click();
      const confirm = ui.page.locator(".confirm-overlay");
      await confirm.waitFor();
      await confirm.getByRole("button", { name: "Forget server" }).click();
      await confirm.waitFor({ state: "detached" });
      expect(ui.ops()).toContainEqual({ op: "removeServer", server: BOX });
      expect(ui.ops()).not.toContainEqual(expect.objectContaining({ op: "setActive", id: "a1" }));
      expect(await ui.page.locator(`#server-menu .loc-row[data-location="${BOX_KEY}"]`).count()).toBe(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("outside a git repo the git tab is disabled with a tooltip, not a banner", async () => {
    const anchor = { id: "a1", path: APP, connection: BOX };
    const ui = await boot({ anchors: [anchor], activeAnchorId: "a1", servers: [BOX] });
    try {
      const tab = ui.page.locator("#git-toggle");
      await tab.click();
      await ui.page.waitForFunction(() => document.getElementById("sidebar").dataset.view === "git");
      ui.backend.emit("git://status", {
        root: APP,
        snapshot: { error: "fatal: not a git repository (or any of the parent directories): .git" },
      });
      await ui.page.waitForSelector('#git-toggle[aria-disabled="true"]');
      // Back on the files, with no banner, and the tab stays inert.
      expect(await ui.page.evaluate(() => document.getElementById("sidebar").dataset.view)).toBe("files");
      expect(await ui.page.locator("#git-banner").isHidden()).toBe(true);
      await tab.hover();
      const tip = tab.locator(".hut-tip");
      await ui.page.waitForFunction(() =>
        getComputedStyle(document.querySelector("#git-toggle .hut-tip")).opacity === "1");
      expect(await tip.textContent()).toContain("git init");
      await tab.click({ force: true }); // aria-disabled: Playwright won't click it otherwise
      expect(await ui.page.evaluate(() => document.getElementById("sidebar").dataset.view)).toBe("files");
      // A repo again (git init ran): the tab comes back.
      ui.backend.emit("git://status", { root: APP, snapshot: { branch: "main", entries: [] } });
      await ui.page.waitForSelector('#git-toggle[aria-disabled="false"]');
      expect(await tip.isHidden()).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the stats button carries ahead/behind and churn, and opens the git view", async () => {
    const anchor = { id: "a1", path: APP, connection: BOX };
    const ui = await boot({ anchors: [anchor], activeAnchorId: "a1", servers: [BOX] });
    try {
      const stats = ui.page.locator("#status-stats");
      expect(await stats.isHidden()).toBe(true);
      ui.backend.emit("git://status", {
        root: APP,
        snapshot: { branch: "main", ahead: 2, behind: 1, upstream: "origin/main", stats: { files_changed: 3, added: 38, deleted: 12 } },
      });
      await stats.waitFor({ state: "visible" });
      expect(await ui.page.textContent("#status-branch")).toBe("main");
      expect(await ui.page.textContent("#status-diff")).toBe("+38−12");
      await stats.click();
      await ui.page.waitForFunction(() => document.getElementById("sidebar").dataset.view === "git");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
