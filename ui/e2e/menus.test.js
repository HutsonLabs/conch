// The titlebar's two menus, as the owner asked for them (2026-09-26): "The
// drop menus don't make sense. The server menu should show all the options.
// The project menu should only show projects based on the selected
// location."
//
// The server button is always there and names where you are — this machine
// ("Local" in the browser build) or a server, with its status badge. Its menu
// lists every location with the selected one checked, the selected server's
// own actions, then + Connect a server…. Choosing a location lands on its
// most recently used project, or opens its folder picker when it has none.
// The project menu lists the selected location's projects only, its own
// + Open folder…, and No project — which keeps the location it was chosen in.
// The pure rules are pinned by ui/test/locations.test.js.
//
// The backend is harness.js's fake: two local projects, two on build-box and
// none on ci. Nothing touches the user's real ~/.ssh or hosts.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const BOX = { host: "build-box", user: "dev", port: 22 };
const CI = { host: "ci", port: 2222 };
const BOX_KEY = "dev@build-box:22";
const CI_KEY = "@ci:2222";

const ANCHORS = [
  { id: "l1", path: "/Users/me/site", lastUsed: 30 },
  { id: "l2", path: "/Users/me/notes", lastUsed: 10 },
  { id: "b1", path: "/home/dev/code/app", connection: BOX, lastUsed: 5 },
  { id: "b2", path: "/home/dev/code/api", connection: BOX, lastUsed: 20 },
];

/// Boot on an anchors doc (the four projects above and both servers unless
/// `doc` says otherwise).
async function boot(doc = {}) {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: ANCHORS, activeAnchorId: "l1", servers: [BOX, CI], ...doc }));
    b.on("ssh_realpath", ({ conn, path }) => {
      const home = conn?.host === "ci" ? "/home/ci" : "/home/dev";
      return path === "~" ? home : path;
    });
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
  });
  await ui.page.waitForFunction(() => document.querySelector("#path-menu .anchor-none"));
  // Everything here is local to the page: a missing row fails in seconds.
  ui.page.setDefaultTimeout(5000);
  const ops = () => ui.backend.callsOf("anchors_apply").flatMap((c) => c.ops);
  return { ...ui, ops };
}

const serverMenu = (ui) => ui.page.locator("#server-menu");
const locRow = (ui, key) => ui.page.locator(`#server-menu .loc-row[data-location="${key}"]`);

async function openServerMenu(ui) {
  await ui.page.click("#status-server");
  await ui.page.waitForSelector("#server-menu.open");
}

/// The project menu's rows as read: project ids, the empty state, the add
/// buttons and No project.
async function projectMenu(ui) {
  await ui.page.click("#status-path");
  await ui.page.waitForSelector("#path-menu.open");
  return ui.page.evaluate(() => {
    const m = document.getElementById("path-menu");
    return {
      ids: [...m.querySelectorAll(".anchor-chip[data-id]")].map((c) => c.dataset.id),
      empty: m.querySelector(".title-menu-empty")?.textContent ?? null,
      adds: [...m.querySelectorAll(".anchor-add")].map((b) => b.textContent),
      sections: m.querySelectorAll(".anchor-sect").length,
      none: !!m.querySelector(".anchor-none"),
    };
  });
}

/// Answer the confirm a chip's × raises.
async function confirmRemove(ui, button) {
  const confirm = ui.page.locator(".confirm-overlay");
  await confirm.waitFor();
  await confirm.getByRole("button", { name: button, exact: true }).click();
  await confirm.waitFor({ state: "detached" });
}

describe.skipIf(!ready)("titlebar menus: server menu lists every location, project menu only the selected one's", () => {
  test("the server button is always shown and names this machine for a local project", async () => {
    const ui = await boot();
    try {
      const btn = ui.page.locator("#status-server");
      expect(await btn.isVisible()).toBe(true);
      expect(await btn.getAttribute("data-location")).toBe("local");
      expect(await ui.page.textContent("#status-server-host")).toBe("Local");
      expect(await btn.getAttribute("aria-haspopup")).toBe("menu");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the server menu lists every location, the selected one checked, then + Connect a server…", async () => {
    const ui = await boot();
    try {
      await openServerMenu(ui);
      const menu = serverMenu(ui);
      expect(await menu.getAttribute("role")).toBe("menu");
      expect(await ui.page.getAttribute("#status-server", "aria-expanded")).toBe("true");
      const rows = await ui.page.$$eval("#server-menu .loc-row", (rs) =>
        rs.map((r) => [
          r.dataset.location,
          r.getAttribute("role"),
          r.getAttribute("aria-checked"),
          r.querySelector(".loc-name").textContent,
          r.querySelector(".loc-detail")?.textContent ?? "",
        ]));
      expect(rows).toEqual([
        ["local", "menuitemradio", "true", "Local", ""],
        [BOX_KEY, "menuitemradio", "false", "build-box", "dev@build-box:22"],
        [CI_KEY, "menuitemradio", "false", "ci", "ci:2222"],
      ]);
      // A server row carries its status badge; this machine has none.
      expect(await locRow(ui, BOX_KEY).locator(".srv-mark").getAttribute("data-tone")).toBe("idle");
      expect(await locRow(ui, "local").locator(".srv-mark").count()).toBe(0);
      // With this machine selected its only action is renaming it.
      const actions = await menu.locator('[role="menuitem"]').allTextContents();
      expect(actions).toEqual(["Rename…", "+ Connect a server…"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a server row's badge follows its connection", async () => {
    const ui = await boot();
    try {
      await openServerMenu(ui);
      ui.backend.emit("remote://state", { conn: BOX, state: "connected", status: null, error: null });
      await ui.page.waitForFunction((key) =>
        document.querySelector(`#server-menu .loc-row[data-location="${key}"] .srv-mark`)?.dataset.tone === "ok", BOX_KEY);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the project menu lists only this machine's projects, its + Open folder… and No project", async () => {
    const ui = await boot();
    try {
      expect(await projectMenu(ui)).toEqual({
        ids: ["l1", "l2"], empty: null, adds: ["+ Open folder…"], sections: 0, none: true,
      });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("choosing a server switches to its most recently used project, and both menus follow", async () => {
    const ui = await boot();
    try {
      await openServerMenu(ui);
      await locRow(ui, BOX_KEY).click();
      await ui.page.waitForFunction(() => document.getElementById("status-path-text").textContent === "api");
      expect(await serverMenu(ui).evaluate((m) => m.classList.contains("open"))).toBe(false);
      expect(await ui.page.textContent("#status-server-host")).toBe("build-box");
      expect(await ui.page.getAttribute("#status-server", "data-location")).toBe(BOX_KEY);
      expect(ui.ops()).toContainEqual({ op: "setActive", id: "b2" });
      expect(ui.ops()).toContainEqual({ op: "setLocation", location: BOX_KEY });
      const stamp = ui.ops().find((o) => o.op === "patch" && o.id === "b2");
      expect(typeof stamp?.patch?.lastUsed).toBe("number");

      expect(await projectMenu(ui)).toEqual({
        ids: ["b1", "b2"], empty: null, adds: ["+ Open folder on build-box…"], sections: 0, none: true,
      });
      await ui.page.click("#status-path"); // close it again

      await openServerMenu(ui);
      expect(await locRow(ui, BOX_KEY).getAttribute("aria-checked")).toBe("true");
      expect(await serverMenu(ui).locator('[role="menuitem"]').allTextContents()).toEqual([
        "Open folder on build-box…", "Reconnect", "Connection…", "Rename…", "Forget server…", "+ Connect a server…",
      ]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("choosing a server with no projects opens its folder picker, and leaves you in No project there", async () => {
    const ui = await boot();
    try {
      await openServerMenu(ui);
      await locRow(ui, CI_KEY).click();
      const picker = ui.page.locator(".server-picker");
      await picker.waitFor();
      await ui.page.keyboard.press("Escape");
      await picker.waitFor({ state: "detached" });
      expect(await ui.page.textContent("#status-server-host")).toBe("ci");
      expect(await ui.page.getAttribute("#status-server", "data-location")).toBe(CI_KEY);
      expect(ui.ops()).toContainEqual({ op: "setActive", id: null });
      expect(ui.ops()).toContainEqual({ op: "setLocation", location: CI_KEY });
      expect(await projectMenu(ui)).toEqual({
        ids: [], empty: "No projects on ci yet", adds: ["+ Open folder on ci…"], sections: 0, none: true,
      });
      expect(await ui.page.getAttribute("#path-menu .anchor-none", "aria-current")).toBe("true");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("choosing this machine with no local projects asks for a folder there", async () => {
    const ui = await boot({ anchors: ANCHORS.filter((a) => a.connection), activeAnchorId: "b1" });
    try {
      const asked = [];
      ui.page.on("dialog", (d) => {
        asked.push(d.message());
        d.dismiss();
      });
      await openServerMenu(ui);
      await locRow(ui, "local").click();
      await ui.page.waitForFunction(() => document.getElementById("status-server").dataset.location === "local");
      expect(asked).toEqual(["Folder path"]);
      expect(await ui.page.textContent("#status-server-host")).toBe("Local");
      expect(await projectMenu(ui)).toEqual({
        ids: [], empty: "No projects on Local yet", adds: ["+ Open folder…"], sections: 0, none: true,
      });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("choosing the location already selected just closes the menu", async () => {
    const ui = await boot();
    try {
      await openServerMenu(ui);
      await locRow(ui, "local").click();
      await ui.page.waitForFunction(() => !document.getElementById("server-menu").classList.contains("open"));
      expect(ui.ops().filter((o) => o.op === "setActive" || o.op === "setLocation")).toEqual([]);
      expect(await ui.page.textContent("#status-path-text")).toBe("site");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("No project on a server keeps that server selected", async () => {
    const ui = await boot({ activeAnchorId: "b1" });
    try {
      await projectMenu(ui);
      await ui.page.click("#path-menu .anchor-none");
      await ui.page.waitForFunction(() => document.getElementById("status-path-text").textContent !== "app");
      expect(ui.ops()).toContainEqual({ op: "setActive", id: null });
      expect(ui.ops()).toContainEqual({ op: "setLocation", location: BOX_KEY });
      expect(await ui.page.textContent("#status-server-host")).toBe("build-box");
      expect(await ui.page.getAttribute("#status-server", "data-location")).toBe(BOX_KEY);
      const menu = await projectMenu(ui);
      expect(menu.ids).toEqual(["b1", "b2"]);
      expect(menu.adds).toEqual(["+ Open folder on build-box…"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a restart in No project on a server comes back on that server", async () => {
    const ui = await boot({ activeAnchorId: null, location: BOX_KEY });
    try {
      expect(await ui.page.textContent("#status-server-host")).toBe("build-box");
      expect((await projectMenu(ui)).ids).toEqual(["b1", "b2"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("switching projects from the project menu stamps lastUsed", async () => {
    const ui = await boot();
    try {
      await projectMenu(ui);
      await ui.page.click('#path-menu .anchor-chip[data-id="l2"]');
      await ui.page.waitForFunction(() => document.getElementById("status-path-text").textContent === "notes");
      const stamp = ui.ops().find((o) => o.op === "patch" && o.id === "l2");
      expect(typeof stamp?.patch?.lastUsed).toBe("number");
      expect(ui.ops()).toContainEqual({ op: "setLocation", location: "local" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  // Sorting the project menu (2026-10-21): Move up / Move down in a chip's
  // menu, ⌥↑ ⌥↓ on a focused chip, or dragging a chip onto another.
  test("projects sort from the chip menu, the keyboard, and by dragging", async () => {
    const ui = await boot({ anchors: [...ANCHORS, { id: "l3", path: "/Users/me/blog" }] });
    try {
      expect((await projectMenu(ui)).ids).toEqual(["l1", "l2", "l3"]);
      const ids = () => ui.page.evaluate(() =>
        [...document.querySelectorAll("#path-menu .anchor-chip[data-id]")].map((c) => c.dataset.id));
      const chip = (id) => ui.page.locator(`#path-menu .anchor-chip[data-id="${id}"]`);

      // The first chip's Move up is dimmed; Move down swaps it with the next.
      await chip("l1").click({ button: "right" });
      expect(await ui.page.locator(".tree-menu button", { hasText: "Move up" }).isDisabled()).toBe(true);
      await ui.page.locator(".tree-menu button", { hasText: "Move down" }).click();
      expect(await ids()).toEqual(["l2", "l1", "l3"]);
      expect(ui.ops()).toContainEqual({ op: "move", id: "l1", before: "l3" });
      expect(await ui.page.locator("#path-menu.open").count()).toBe(1);

      // ⌥↑ on the focused chip moves it back up, and focus stays with it.
      await chip("l1").focus();
      await ui.page.keyboard.press("Alt+ArrowUp");
      expect(await ids()).toEqual(["l1", "l2", "l3"]);
      expect(await ui.page.evaluate(() => document.activeElement?.dataset?.id)).toBe("l1");

      // Drag blog onto the upper half of site: it lands first, the menu stays
      // open, and the drop doesn't switch projects.
      const from = await chip("l3").boundingBox();
      const to = await chip("l1").boundingBox();
      await ui.page.mouse.move(from.x + 20, from.y + from.height / 2);
      await ui.page.mouse.down();
      await ui.page.mouse.move(to.x + 20, to.y + to.height / 2, { steps: 4 });
      await ui.page.mouse.move(to.x + 20, to.y + to.height * 0.25, { steps: 2 });
      expect(await chip("l1").getAttribute("class")).toContain("drop-before");
      await ui.page.mouse.up();
      expect(await ids()).toEqual(["l3", "l1", "l2"]);
      expect(ui.ops()).toContainEqual({ op: "move", id: "l3", before: "l1" });
      expect(await ui.page.locator("#path-menu.open").count()).toBe(1);
      expect(await ui.page.textContent("#status-path-text")).toBe("site");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the chip's × asks first, says the shells stop, and Cancel keeps the project", async () => {
    const ui = await boot({ activeAnchorId: "b2" });
    try {
      await projectMenu(ui);
      await ui.page.click('#path-menu .anchor-chip[data-id="b2"] .anchor-del');
      const confirm = ui.page.locator(".confirm-overlay");
      await confirm.waitFor();
      const body = await confirm.locator(".confirm-body").textContent();
      expect(body).toContain("shells are stopped");
      expect(body).not.toContain("Nothing on the server is deleted");
      await confirmRemove(ui, "Cancel");
      expect(ui.ops().some((o) => o.op === "remove")).toBe(false);
      expect(await ui.page.locator('#path-menu .anchor-chip[data-id="b2"]').count()).toBe(1);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("removing the project you stand on keeps you on its server, in its next most recent project", async () => {
    const ui = await boot({ activeAnchorId: "b2" });
    try {
      await projectMenu(ui);
      await ui.page.click('#path-menu .anchor-chip[data-id="b2"] .anchor-del');
      await confirmRemove(ui, "Remove");
      await ui.page.waitForFunction(() => document.getElementById("status-path-text").textContent === "app");
      expect(await ui.page.getAttribute("#status-server", "data-location")).toBe(BOX_KEY);
      expect(await ui.page.textContent("#status-server-host")).toBe("build-box");
      expect(ui.ops()).toContainEqual({ op: "remove", ids: ["b2"] });
      expect(ui.ops()).toContainEqual({ op: "setActive", id: "b1" });
      expect(ui.ops()).toContainEqual({ op: "setLocation", location: BOX_KEY });
      const stamp = ui.ops().find((o) => o.op === "patch" && o.id === "b1");
      expect(typeof stamp?.patch?.lastUsed).toBe("number");
      expect((await projectMenu(ui)).ids).toEqual(["b1"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("removing a server's last project leaves you in No project on that server", async () => {
    const ui = await boot({ anchors: ANCHORS.filter((a) => a.id !== "b1"), activeAnchorId: "b2" });
    try {
      await projectMenu(ui);
      await ui.page.click('#path-menu .anchor-chip[data-id="b2"] .anchor-del');
      await confirmRemove(ui, "Remove");
      await ui.page.waitForFunction(() => !document.querySelector('#path-menu .anchor-chip[data-id="b2"]'));
      expect(await ui.page.getAttribute("#status-server", "data-location")).toBe(BOX_KEY);
      expect(ui.ops()).toContainEqual({ op: "setActive", id: null });
      expect(ui.ops()).toContainEqual({ op: "setLocation", location: BOX_KEY });
      expect(await projectMenu(ui)).toEqual({
        ids: [], empty: "No projects on build-box yet", adds: ["+ Open folder on build-box…"], sections: 0, none: true,
      });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the server menu works from the keyboard: focus starts on the checked row, arrows move, Escape closes", async () => {
    const ui = await boot();
    try {
      await openServerMenu(ui);
      const focused = () => ui.page.evaluate(() =>
        document.activeElement?.dataset?.location ?? document.activeElement?.textContent ?? null);
      expect(await focused()).toBe("local");
      await ui.page.keyboard.press("ArrowDown");
      expect(await focused()).toBe(BOX_KEY);
      await ui.page.keyboard.press("ArrowUp");
      expect(await focused()).toBe("local");
      await ui.page.keyboard.press("Escape");
      await ui.page.waitForFunction(() => !document.getElementById("server-menu").classList.contains("open"));
      expect(await ui.page.getAttribute("#status-server", "aria-expanded")).toBe("false");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
