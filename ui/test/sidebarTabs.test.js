// Pins ui/src/sidebarTabs.js: which of the sidebar's Files / Git tabs show
// (Settings ▸ Appearance ▸ Layout), whether the switcher shows at all, where a
// hidden view sends the sidebar, and the all-off guard.
import { test, expect } from "bun:test";
import { visibleViews, showSwitcher, activeView, lockedKey, guardSidebarTabs, thumbIndex, TAB_KEYS } from "../src/sidebarTabs.js";

const all = { sidebarFiles: true, sidebarGit: true };

test("both tabs show by default, in the switcher's order", () => {
  expect(visibleViews(all)).toEqual(["files", "git"]);
  expect(visibleViews({})).toEqual(["files", "git"]); // unset = on
  expect(TAB_KEYS).toEqual({ files: "sidebarFiles", git: "sidebarGit" });
});

test("a tab switched off leaves the other", () => {
  expect(visibleViews({ ...all, sidebarGit: false })).toEqual(["files"]);
  expect(visibleViews({ ...all, sidebarFiles: false })).toEqual(["git"]);
});

test("a stored sidebarSessions, from when there was a Sessions tab, is ignored", () => {
  expect(visibleViews({ ...all, sidebarSessions: true })).toEqual(["files", "git"]);
  expect(visibleViews({ sidebarFiles: false, sidebarGit: false, sidebarSessions: true })).toEqual(["files"]);
  expect(lockedKey({ ...all, sidebarGit: false, sidebarSessions: true })).toBe("sidebarFiles");
  // Sessions was the only tab on: Files comes back.
  expect(guardSidebarTabs({ sidebarFiles: false, sidebarGit: false, sidebarSessions: true })?.sidebarFiles).toBe(true);
});

test("all off is never honoured: Files stays", () => {
  expect(visibleViews({ sidebarFiles: false, sidebarGit: false })).toEqual(["files"]);
});

test("the switcher shows only with two tabs", () => {
  expect(showSwitcher(["files", "git"])).toBe(true);
  expect(showSwitcher(["git"])).toBe(false);
});

test("a hidden active view gives way to the visible one", () => {
  expect(activeView("git", ["files", "git"])).toBe("git");
  expect(activeView("git", ["files"])).toBe("files");
  expect(activeView("files", ["git"])).toBe("git");
  expect(activeView("sessions", ["files", "git"])).toBe("files");
  expect(activeView(undefined, ["git"])).toBe("git");
});

test("the thumb sits over the active view's place among the visible ones", () => {
  expect(thumbIndex("git", ["files", "git"])).toBe(1);
  expect(thumbIndex("files", ["files", "git"])).toBe(0);
  expect(thumbIndex("git", ["files"])).toBe(0);
});

test("the last tab on is locked: its switch can't turn it off", () => {
  expect(lockedKey(all)).toBe(null);
  expect(lockedKey({ ...all, sidebarGit: false })).toBe("sidebarFiles");
  expect(lockedKey({ ...all, sidebarFiles: false })).toBe("sidebarGit");
});

test("the loader puts Files back on a stored all-off, and leaves anything else alone", () => {
  expect(guardSidebarTabs({ sidebarFiles: false, sidebarGit: false, theme: "x" }))
    .toEqual({ sidebarFiles: true, sidebarGit: false, theme: "x" });
  expect(guardSidebarTabs({ sidebarGit: false })).toBe(null);
  expect(guardSidebarTabs(null)).toBe(null);
});
