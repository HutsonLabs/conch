import { test, expect } from "bun:test";
import { parseButtonLayout, titlebarAction, applyButtonLayout, pinningTopbar } from "../src/desktopChrome.js";

test("GNOME's default layout: the three buttons on the right, appmenu dropped", () => {
  expect(parseButtonLayout("appmenu:minimize,maximize,close")).toEqual({
    left: [],
    right: ["minimize", "maximize", "close"],
  });
});

test("Tweaks' left placement, and a layout with buttons switched off", () => {
  expect(parseButtonLayout("close,minimize,maximize:appmenu")).toEqual({
    left: ["close", "minimize", "maximize"],
    right: [],
  });
  // GNOME's own default since 3.x: close alone.
  expect(parseButtonLayout("appmenu:close")).toEqual({ left: [], right: ["close"] });
});

test("no colon is all left side, as GTK reads it; spaces, unknowns and repeats are tolerated", () => {
  expect(parseButtonLayout("close")).toEqual({ left: ["close"], right: [] });
  expect(parseButtonLayout("icon, close :spacer,minimize,close")).toEqual({
    left: ["close"],
    right: ["minimize"],
  });
  expect(parseButtonLayout(null)).toEqual({ left: [], right: [] });
});

test("titlebar clicks map to what the page can do, and leave the rest alone", () => {
  const c = { doubleClick: "toggle-maximize", middleClick: "none", rightClick: "menu" };
  expect(titlebarAction(c, 0, 2)).toBe("maximize");
  expect(titlebarAction(c, 0, 1)).toBe(null); // a plain click drags
  expect(titlebarAction(c, 1, 1)).toBe("none");
  expect(titlebarAction(c, 2, 1)).toBe(null); // the window menu is the desktop's
  expect(titlebarAction({ doubleClick: "minimize" }, 0, 2)).toBe("minimize");
  expect(titlebarAction({ doubleClick: "toggle-maximize-vertically" }, 0, 2)).toBe("maximize");
  expect(titlebarAction({ doubleClick: "none" }, 0, 2)).toBe("none");
  expect(titlebarAction({ doubleClick: "lower" }, 0, 2)).toBe(null);
});

test("applying a layout moves, orders and hides the buttons", () => {
  const box = () => ({ kids: [], append(b) { for (const k of [left, right]) k.kids = k.kids.filter((x) => x !== b); this.kids.push(b); } });
  const left = box();
  const right = box();
  const btn = { "win-min": { id: "win-min", hidden: false }, "win-max": { id: "win-max", hidden: false }, "win-close": { id: "win-close", hidden: false } };
  const doc = { getElementById: (id) => ({ "win-controls-left": left, "win-controls": right })[id] ?? btn[id] };
  applyButtonLayout("close,minimize:", doc);
  expect(left.kids.map((b) => b.id)).toEqual(["win-close", "win-min"]);
  expect(btn["win-max"].hidden).toBe(true);
  expect(btn["win-close"].hidden).toBe(false);
  applyButtonLayout("appmenu:minimize,maximize,close", doc);
  expect(left.kids).toEqual([]);
  expect(right.kids.map((b) => b.id)).toEqual(["win-min", "win-max", "win-close"]);
  expect(btn["win-max"].hidden).toBe(false);
});

test("a double-click on the revealed, unpinned top bar pins it rather than running the desktop's action", () => {
  const body = (topbar, show) => ({ dataset: { topbar }, hasAttribute: (n) => n === "data-tb-show" && show });
  const onBar = { closest: (sel) => (sel === "#titlebar" ? {} : null) };
  const e = { button: 0, detail: 2, target: onBar };
  expect(pinningTopbar(e, body("auto", true))).toBe(true);
  expect(pinningTopbar(e, body("pinned", false))).toBe(false); // pinned: the desktop's
  expect(pinningTopbar(e, body("auto", false))).toBe(false);
  expect(pinningTopbar({ ...e, detail: 1 }, body("auto", true))).toBe(false); // a drag
  expect(pinningTopbar({ ...e, target: { closest: () => null } }, body("auto", true))).toBe(false);
});
