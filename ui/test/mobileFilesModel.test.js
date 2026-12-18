// Pins ui/src/mobileFilesModel.js: a project's Files on the iPhone
// (design/iphone/project.html B; design/plans/iphone-redesign.md §3
// "Project B", PJ2). Breadcrumbs from the folder you're in (each a 44pt
// target, the last one where you are), folders first and then files, a
// folder's item count, a file's size and age (24-hour times past the
// hour), its git letter from the status snapshot (the shape; VoiceOver says
// the word), the one sentence VoiceOver reads per row, and the language
// server's short label and state.
import { test, expect } from "bun:test";
import {
  normPath, parentPath, childPath, absPath, crumbs, sizeText, ageText, itemsText, marksFor, fileRows, rowLabel,
  searchRows, lspServerFor, lspLabel, LSP_SHORT,
} from "../src/mobileFilesModel.js";
import { SERVERS } from "../src/lspStatus.js";

const KB = 1024;
// 18 December 2026, 15:00 local: the tests read local time, as the phone does.
const NOW = new Date(2026, 11, 18, 15, 0, 0).getTime();
const ago = (min) => Math.floor((NOW - min * 60_000) / 1000);

test("paths: a folder is relative to the project, '' at its root; parent, child, absolute", () => {
  expect(normPath(undefined)).toBe("");
  expect(normPath("/ui/src/")).toBe("ui/src");
  expect(normPath("ui//src")).toBe("ui/src");
  expect(parentPath("ui/src")).toBe("ui");
  expect(parentPath("ui")).toBe("");
  expect(parentPath("")).toBe("");
  expect(childPath("", "ui")).toBe("ui");
  expect(childPath("ui", "src")).toBe("ui/src");
  expect(absPath("/Users/hutson/code/term.hut/", "ui/src")).toBe("/Users/hutson/code/term.hut/ui/src");
  expect(absPath("/Users/hutson/code/term.hut", "")).toBe("/Users/hutson/code/term.hut");
  // An absolute path inside the project is taken as it is.
  expect(absPath("/Users/hutson/code/term.hut", "/Users/hutson/code/term.hut/README.md")).toBe("/Users/hutson/code/term.hut/README.md");
});

test("breadcrumbs: the project, then each folder down to where you are (aria-current)", () => {
  expect(crumbs("term.hut", "ui/src")).toEqual([
    { name: "term.hut", path: "", here: false, label: "term.hut" },
    { name: "ui", path: "ui", here: false, label: "ui" },
    { name: "src", path: "ui/src", here: true, label: "src, current folder" },
  ]);
  expect(crumbs("term.hut", "")).toEqual([{ name: "term.hut", path: "", here: true, label: "term.hut, current folder" }]);
});

test("sizes: bytes, then whole KB, then MB and GB with one decimal under 10", () => {
  expect(sizeText(0)).toEqual({ text: "0 B", spoken: "0 bytes" });
  expect(sizeText(1)).toEqual({ text: "1 B", spoken: "1 byte" });
  expect(sizeText(900)).toEqual({ text: "900 B", spoken: "900 bytes" });
  expect(sizeText(1023)).toEqual({ text: "1 KB", spoken: "1 KB" });
  expect(sizeText(11 * KB)).toEqual({ text: "11 KB", spoken: "11 KB" });
  expect(sizeText(180 * KB)).toEqual({ text: "180 KB", spoken: "180 KB" });
  expect(sizeText(1.25 * KB * KB)).toEqual({ text: "1.3 MB", spoken: "1.3 MB" });
  expect(sizeText(42 * KB * KB)).toEqual({ text: "42 MB", spoken: "42 MB" });
  expect(sizeText(3 * KB * KB * KB)).toEqual({ text: "3 GB", spoken: "3 GB" });
  expect(sizeText(null)).toBeNull();
});

test("ages: minutes, then the time of day (24-hour), yesterday, days, then the date", () => {
  expect(ageText(ago(0.2), NOW)).toEqual({ text: "now", spoken: "edited just now" });
  expect(ageText(ago(1), NOW)).toEqual({ text: "1m ago", spoken: "edited 1 minute ago" });
  expect(ageText(ago(2), NOW)).toEqual({ text: "2m ago", spoken: "edited 2 minutes ago" });
  expect(ageText(ago(40), NOW)).toEqual({ text: "40m ago", spoken: "edited 40 minutes ago" });
  // Past the hour, today: the time, 24-hour.
  expect(ageText(ago(60), NOW)).toEqual({ text: "14:00", spoken: "edited at 14:00" });
  expect(ageText(ago(14 * 60 + 55), NOW)).toEqual({ text: "00:05", spoken: "edited at 00:05" });
  expect(ageText(ago(26 * 60), NOW)).toEqual({ text: "yesterday", spoken: "edited yesterday" });
  expect(ageText(ago(3 * 24 * 60), NOW)).toEqual({ text: "3 days ago", spoken: "edited 3 days ago" });
  expect(ageText(ago(9 * 24 * 60), NOW)).toEqual({ text: "9 Dec", spoken: "edited on 9 December" });
  expect(ageText(Math.floor(new Date(2025, 4, 2, 9, 0).getTime() / 1000), NOW))
    .toEqual({ text: "2 May 2025", spoken: "edited on 2 May 2025" });
  // A clock that's ahead is "now", not the future.
  expect(ageText(ago(-5), NOW)).toEqual({ text: "now", spoken: "edited just now" });
  expect(ageText(0, NOW)).toBeNull();
  expect(ageText(null, NOW)).toBeNull();
});

test("a folder's count", () => {
  expect(itemsText(14)).toBe("14 items");
  expect(itemsText(1)).toBe("1 item");
  expect(itemsText(0)).toBe("Empty");
  expect(itemsText(null)).toBe("");
  expect(itemsText(1200, { capped: true })).toBe("1200+ items");
});

// iphoneWorld.js CHANGES, as the status service sends it.
const entry = (status, path, side) => ({
  path, status, index: side === "staged" ? status : "", work: side === "unstaged" ? status : "", conflicted: false, orig: null,
});
const SNAP = {
  branch: "ios-now",
  entries: [
    entry("M", "ui/src/mobileNav.js", "staged"),
    entry("A", "design/iphone/projects.html", "staged"),
    entry("M", "ui/src/keyRow.js", "unstaged"),
    entry("M", "ui/mobile.css", "unstaged"),
    entry("D", "ui/src/mobileTabs.js", "unstaged"),
    entry("U", "design/iphone/project.html", "unstaged"),
    entry("?", "ui/src/scratch/", "unstaged"),
  ],
};

test("git marks: each file's letter (the shape), tone and word, by path from the project's root", () => {
  const m = marksFor(SNAP);
  expect(m.get("ui/src/keyRow.js")).toEqual({ letter: "M", tone: "m", word: "modified" });
  expect(m.get("design/iphone/projects.html")).toEqual({ letter: "A", tone: "a", word: "added" });
  expect(m.get("design/iphone/project.html")).toEqual({ letter: "?", tone: "u", word: "untracked" });
  expect(m.get("ui/src/mobileTabs.js")).toEqual({ letter: "D", tone: "d", word: "deleted" });
  // An untracked folder is untracked to the bottom.
  expect(m.of("ui/src/scratch/notes.md")).toEqual({ letter: "?", tone: "u", word: "untracked" });
  expect(m.of("ui/src/scratch")).toEqual({ letter: "?", tone: "u", word: "untracked" });
  expect(m.of("ui/src/mobileUi.js")).toBeNull();
  // A conflicted path says so.
  const c = marksFor({ entries: [{ ...entry("M", "a.txt", "unstaged"), conflicted: true }] });
  expect(c.of("a.txt")).toEqual({ letter: "!", tone: "d", word: "conflicted" });
  expect(marksFor(null).of("x")).toBeNull();
});

// fs_list's entries for term.hut/ui/src (iphoneWorld.js FILES), shuffled:
// the model sorts.
const LIST = [
  { name: "mobileUi.js", isDir: false, size: 52 * KB, mtime: ago(27 * 60) },
  { name: "workers", isDir: true, size: null, mtime: 0 },
  { name: "keyRow.js", isDir: false, size: 11 * KB, mtime: ago(40) },
  { name: "mobileViewport.js", isDir: false, size: 4 * KB, mtime: ago(3 * 24 * 60) },
  { name: "themes", isDir: true, size: null, mtime: 0 },
  { name: "mobileNav.js", isDir: false, size: 18 * KB, mtime: ago(2) },
  { name: "mobileStore.js", isDir: false, size: 6 * KB, mtime: ago(26 * 60) },
];

test("rows: folders first with their counts, then files with size · age and the git letter", () => {
  const rows = fileRows(LIST, {
    path: "ui/src", marks: marksFor(SNAP), counts: new Map([["ui/src/themes", { n: 14 }], ["ui/src/workers", { n: 3 }]]), nowMs: NOW,
  });
  expect(rows.map((r) => [r.kind, r.name])).toEqual([
    ["folder", "themes"], ["folder", "workers"],
    ["file", "keyRow.js"], ["file", "mobileNav.js"], ["file", "mobileStore.js"], ["file", "mobileUi.js"], ["file", "mobileViewport.js"],
  ]);
  expect(rows[0]).toMatchObject({ kind: "folder", name: "themes", path: "ui/src/themes", meta: ["14 items"], mark: null, icon: "projects" });
  expect(rows[1].meta).toEqual(["3 items"]);
  expect(rows[2]).toMatchObject({
    kind: "file", name: "keyRow.js", path: "ui/src/keyRow.js", meta: ["11 KB", "40m ago"], icon: "doc",
    mark: { letter: "M", tone: "m", word: "modified" },
  });
  expect(rows[3].meta).toEqual(["18 KB", "2m ago"]);
  expect(rows[4]).toMatchObject({ meta: ["6 KB", "yesterday"], mark: null });
  expect(rows[6].meta).toEqual(["4 KB", "3 days ago"]);
  // A folder whose count isn't in yet has no meta, not a wrong one.
  expect(fileRows(LIST, { path: "ui/src", nowMs: NOW })[0].meta).toEqual([]);
});

test("sorting: case-insensitive, numbers in order, dotfiles where their names put them", () => {
  const names = ["b10.txt", "B2.txt", "a.txt", ".zshrc", "Zeta", "alpha"].map((name) => ({ name, isDir: name === "Zeta" || name === "alpha", size: 1, mtime: 0 }));
  expect(fileRows(names, { nowMs: NOW }).map((r) => r.name)).toEqual(["alpha", "Zeta", ".zshrc", "a.txt", "B2.txt", "b10.txt"]);
});

test("VoiceOver: one sentence per row — name, kind or change, size or count, age", () => {
  const rows = fileRows(LIST, { path: "ui/src", marks: marksFor(SNAP), counts: new Map([["ui/src/themes", { n: 14 }]]), nowMs: NOW });
  expect(rows.map(rowLabel)).toEqual([
    "themes, folder, 14 items",
    "workers, folder",
    "keyRow.js, modified, 11 KB, edited 40 minutes ago",
    "mobileNav.js, modified, 18 KB, edited 2 minutes ago",
    "mobileStore.js, 6 KB, edited yesterday",
    "mobileUi.js, 52 KB, edited yesterday",
    "mobileViewport.js, 4 KB, edited 3 days ago",
  ]);
  expect(rows[0].hint).toBe("Opens the folder");
  expect(rows[2].hint).toBe("Opens the file");
});

test("search: a hit is its name, its folder as the meta, its letter; one sentence", () => {
  const rows = searchRows(["ui/src/keyRow.js", "README.md"], { marks: marksFor(SNAP), project: "term.hut" });
  expect(rows).toEqual([
    { kind: "file", name: "keyRow.js", path: "ui/src/keyRow.js", meta: ["ui/src"], icon: "doc", mark: { letter: "M", tone: "m", word: "modified" }, hint: "Opens the file", label: "keyRow.js, modified, in ui/src" },
    { kind: "file", name: "README.md", path: "README.md", meta: ["term.hut"], icon: "doc", mark: null, hint: "Opens the file", label: "README.md, in term.hut" },
  ]);
});

test("the language server: the one most of the folder's files need; none for none", () => {
  const ts = lspServerFor(LIST.map((e) => e.name));
  expect(ts.id).toBe("ts");
  expect(lspServerFor(["main.rs", "lib.rs", "Cargo.toml", "build.sh"]).id).toBe("rust");
  expect(lspServerFor(["README.md", "PRODUCT.md"])).toBeNull();
  expect(lspServerFor([])).toBeNull();
  // Every server has a short label.
  for (const s of SERVERS) expect(typeof LSP_SHORT[s.id]?.short).toBe("string");
});

test("the language server's label: a dot when ready, a ring while starting; the words are VoiceOver's", () => {
  const ts = SERVERS.find((s) => s.id === "ts");
  expect(lspLabel(ts, { phase: "ready" })).toEqual({
    short: "TS", kind: "ready", glyph: "ok", word: "ready", label: "TypeScript language server, ready",
  });
  expect(lspLabel(ts, { phase: "starting" })).toMatchObject({ kind: "starting", glyph: "starting", label: "TypeScript language server, starting" });
  expect(lspLabel(ts, { phase: "failed", detail: "crashed" })).toMatchObject({ kind: "failed", glyph: "error", label: "TypeScript language server, crashed" });
  expect(lspLabel(ts, { phase: "failed", detail: "spawn" })).toMatchObject({ kind: "failed", glyph: "error", label: "TypeScript language server, failed" });
  expect(lspLabel(ts, { phase: "exited" })).toMatchObject({ kind: "off", glyph: "off", label: "TypeScript language server, not running" });
  expect(lspLabel(ts, null)).toMatchObject({ kind: "off", glyph: "off", label: "TypeScript language server, not running" });
  expect(lspLabel(SERVERS.find((s) => s.id === "rust"), { phase: "ready" })).toMatchObject({ short: "Rust", label: "Rust language server, ready" });
  expect(lspLabel(null, { phase: "ready" })).toBeNull();
});
