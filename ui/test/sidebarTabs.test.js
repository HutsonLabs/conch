// Pins ui/src/sidebarTabs.js: which of the sidebar's Files / Git / Sessions
// tabs show (Settings ▸ Appearance ▸ Layout), whether the switcher shows at
// all, where a hidden view sends the sidebar, and the all-off guard.
import { test, expect } from "bun:test";
import { visibleViews, showSwitcher, activeView, lockedKey, guardSidebarTabs, thumbIndex, TAB_KEYS } from "../src/sidebarTabs.js";

const all = { sidebarFiles: true, sidebarGit: true, sidebarSessions: true };

test("every tab shows by default, in the switcher's order", () => {
  expect(visibleViews(all)).toEqual(["files", "git", "sessions"]);
  expect(visibleViews({})).toEqual(["files", "git", "sessions"]); // unset = on
  expect(TAB_KEYS).toEqual({ files: "sidebarFiles", git: "sidebarGit", sessions: "sidebarSessions" });
});

test("a tab switched off leaves the others", () => {
  expect(visibleViews({ ...all, sidebarGit: false })).toEqual(["files", "sessions"]);
  expect(visibleViews({ ...all, sidebarFiles: false, sidebarSessions: false })).toEqual(["git"]);
});

test("all off is never honoured: Files stays", () => {
  expect(visibleViews({ sidebarFiles: false, sidebarGit: false, sidebarSessions: false })).toEqual(["files"]);
});

test("the switcher shows only with two or more tabs", () => {
  expect(showSwitcher(["files", "git", "sessions"])).toBe(true);
  expect(showSwitcher(["files", "sessions"])).toBe(true);
  expect(showSwitcher(["sessions"])).toBe(false);
});

test("a hidden active view gives way to the first visible one", () => {
  expect(activeView("git", ["files", "git"])).toBe("git");
  expect(activeView("git", ["files", "sessions"])).toBe("files");
  expect(activeView("files", ["git", "sessions"])).toBe("git");
  expect(activeView(undefined, ["sessions"])).toBe("sessions");
});

test("the thumb sits over the active view's place among the visible ones", () => {
  expect(thumbIndex("sessions", ["files", "git", "sessions"])).toBe(2);
  expect(thumbIndex("sessions", ["files", "sessions"])).toBe(1);
  expect(thumbIndex("git", ["files", "sessions"])).toBe(0);
});

test("the last tab on is locked: its switch can't turn it off", () => {
  expect(lockedKey(all)).toBe(null);
  expect(lockedKey({ ...all, sidebarGit: false })).toBe(null);
  expect(lockedKey({ ...all, sidebarFiles: false, sidebarGit: false })).toBe("sidebarSessions");
});

test("the loader puts Files back on a stored all-off, and leaves anything else alone", () => {
  expect(guardSidebarTabs({ sidebarFiles: false, sidebarGit: false, sidebarSessions: false, theme: "x" }))
    .toEqual({ sidebarFiles: true, sidebarGit: false, sidebarSessions: false, theme: "x" });
  expect(guardSidebarTabs({ sidebarGit: false })).toBe(null);
  expect(guardSidebarTabs({ sidebarFiles: false, sidebarGit: false })).toBe(null); // Sessions unset = on
  expect(guardSidebarTabs(null)).toBe(null);
});
