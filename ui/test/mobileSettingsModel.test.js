// The iPhone's Settings, pure (ui/src/mobileSettingsModel.js;
// design/iphone/settings.html A, B): the root's groups in order, the server
// rows with F3's state words, the device key group, the terminal text
// stepper's bounds, the theme grid filtered by appearance, and the "more"
// rows that open today's settings sections.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import {
  TERM_TEXT, clampTermText, stepTermText, termText, serverRow, deviceKeyGroup, MORE_ROWS,
  themeGrid, FEATURED, appearanceOf, settingsRoot, keyCount, aboutValue,
} from "../src/mobileSettingsModel.js";
import { DEFAULT_SOURCE, fromGogh, LEGACY_CATPPUCCIN } from "../src/themes.js";

const studio = { key: "hutson@studio:0", conn: { host: "studio", user: "hutson" }, name: "studio", address: "hutson@studio" };
const pi = { key: "hutson@pi:0", conn: { host: "pi.tail3c1e.ts.net", user: "hutson" }, name: "pi", address: "hutson@pi.tail3c1e.ts.net" };

// A light and a dark Gogh source beside Default.
const src = (name, v, bg = "ffffff") => ({ ...fromGogh([name, v, "x", bg, "000000", "000000", ...Array(16).fill("336699")]) });
const LATTE = fromGogh(LEGACY_CATPPUCCIN["catppuccin-latte"]);
const MOCHA = fromGogh(LEGACY_CATPPUCCIN["catppuccin-mocha"]);
const SOURCES = [
  DEFAULT_SOURCE, src("Afterglow", "d", "222222"), LATTE, MOCHA, src("Dracula", "d", "282a36"),
  src("One Light", "l"), src("Solarized Light", "l", "fdf6e3"), src("Alabaster", "l"), src("Nord", "d", "2e3440"),
];

test("terminal text: 8 to 32 pt by 1, starting at 13 (Q18); the stepper stops at its bounds", () => {
  expect(TERM_TEXT).toEqual({ min: 8, max: 32, step: 1, start: 13 });
  expect(stepTermText(13, 1)).toBe(14);
  expect(stepTermText(13, -1)).toBe(12);
  expect(stepTermText(32, 1)).toBe(32);
  expect(stepTermText(8, -1)).toBe(8);
  expect(clampTermText(40)).toBe(32);
  expect(clampTermText(2)).toBe(8);
  expect(clampTermText("x")).toBe(13);
  expect(clampTermText(13.4)).toBe(13);
});

test("terminal text reads as points: the stepper's value, its VoiceOver label, which halves still work", () => {
  expect(termText(13)).toEqual({
    size: 13, value: "13 pt", label: "Terminal text size, 13 points", smaller: true, larger: true, at: 5 / 24,
  });
  expect(termText(8).smaller).toBe(false);
  expect(termText(32).larger).toBe(false);
  expect(termText(1).label).toBe("Terminal text size, 8 points");
});

test("a server row says its state in F3's word, then the address it signs in as; SSH is never the word", () => {
  const up = serverRow({ ...studio, entry: { state: "connected" } });
  expect(up).toMatchObject({ key: studio.key, name: "studio", word: "Connected", glyph: "ok", tone: "done", meta: "hutson@studio" });
  expect(up.label).toBe("studio, Connected, hutson@studio");
  expect(serverRow({ ...studio, entry: { state: "connecting" } })).toMatchObject({ word: "Connecting", glyph: "working", tone: "working" });
  const down = serverRow({ ...pi, entry: { state: "disconnected" } });
  expect(down).toMatchObject({ word: "Disconnected", glyph: "error", tone: "error" });
  expect(down.label).toBe("pi, Disconnected, hutson@pi.tail3c1e.ts.net");
  // Reconnecting reads Disconnected (states C); never connected reads Not connected.
  expect(serverRow({ ...pi, entry: { state: "reconnecting" } }).word).toBe("Disconnected");
  expect(serverRow({ ...pi, entry: null }).word).toBe("Not connected");
  for (const s of ["connected", "connecting", "reconnecting", "disconnected"])
    expect(serverRow({ ...pi, entry: { state: s } }).word).not.toMatch(/ssh/i);
});

test("the device key group: '<device>'s key' with its type and short fingerprint, and the footer sentence", () => {
  const g = deviceKeyGroup({ device: "this iPhone", key: { label: "ED25519", fp: "SHA256:q3XfABCDEFGHIJKLMNOL9aK" } });
  expect(g.title).toBe("This iPhone");
  expect(g.row).toEqual({ title: "iPhone's key", meta: "ED25519 · SHA256:q3Xf…L9aK", label: "iPhone's key, ED25519, SHA256:q3Xf…L9aK" });
  expect(g.foot).toBe("Made on this iPhone; it never leaves it. Copy or share the public half to add a server.");
  // Before the key is read: the row is still there, the meta says so.
  expect(deviceKeyGroup({ device: "this iPhone", key: null }).row.meta).toBe("Reading key…");
  expect(deviceKeyGroup({ device: "this iPhone", key: { error: "no key" } }).row.meta).toBe("No key yet");
});

test("the root's groups in order: Servers (with Add server), This iPhone, Display, then the rest", () => {
  const m = settingsRoot({
    servers: [serverRow({ ...studio, entry: { state: "connected" } }), serverRow({ ...pi, entry: { state: "disconnected" } })],
    device: "this iPhone", key: null, themeName: "Default", termFontSize: 13, keys: 15, version: "26.12.15",
  });
  expect(m.sections.map((s) => s.id)).toEqual(["servers", "device", "display", "more"]);
  expect(m.sections.map((s) => s.title)).toEqual(["Servers", "This iPhone", "Display", null]);
  const servers = m.sections[0];
  expect(servers.rows.map((r) => r.name)).toEqual(["studio", "pi"]);
  expect(servers.add).toEqual({ title: "Add server" });
  const display = m.sections[2].rows;
  expect(display.map((r) => r.id)).toEqual(["appearance", "termText", "keyboard"]);
  expect(display[0]).toMatchObject({ title: "Appearance", value: "Default", route: { view: "settingsAppearance" } });
  expect(display[1]).toMatchObject({ title: "Terminal text", value: "13 pt" });
  // Q29: the row is named Keyboard, and pushes settingsKeyboard.
  expect(display[2]).toMatchObject({ title: "Keyboard", value: "15 keys", route: { view: "settingsKeyboard" } });
  expect(m.sections[3].rows.map((r) => r.title)).toEqual(["Terminal", "Editor", "Git", "Claude mods", "Notifications", "About"]);
  expect(m.sections[3].rows.at(-1).value).toBe("26.12.15");
});

test("the more rows open today's settings sections; About shows the version", () => {
  expect(MORE_ROWS.map((r) => [r.id, r.pane])).toEqual([
    ["terminal", "terminal"], ["editor", "editor"], ["git", "git"], ["claudeMods", "claudeMods"], ["notifications", "notifications"], ["about", null],
  ]);
  for (const r of MORE_ROWS) expect(typeof r.icon).toBe("string");
  expect(aboutValue(null)).toBe("");
  expect(aboutValue("26.12.15")).toBe("26.12.15");
});

test("the key count: the terminal row's keys, '1 key' / 'N keys'", () => {
  expect(keyCount(15)).toBe("15 keys");
  expect(keyCount(1)).toBe("1 key");
});

test("a theme's appearance: its variant (Default is dark)", () => {
  expect(appearanceOf(DEFAULT_SOURCE)).toBe("dark");
  expect(appearanceOf(LATTE)).toBe("light");
  expect(appearanceOf(null)).toBe("dark");
});

test("the theme grid: three themes of the appearance picked, the featured first, the current one always in it", () => {
  // Light: featured, in their order, then filled from the catalog.
  const light = themeGrid(SOURCES, { appearance: "light", current: LATTE.id });
  expect(light.appearance).toBe("light");
  expect(light.themes.map((t) => t.name)).toEqual(["Catppuccin Latte", "Solarized Light", "One Light"]);
  expect(light.themes.map((t) => t.on)).toEqual([true, false, false]);
  expect(light.total).toBe(4);
  expect(light.totalLabel).toBe("4 light");
  // Every swatch is drawn from the theme's own colors.
  expect(light.themes[0].swatch).toEqual({ bg: LATTE.background, bars: [expect.any(String), LATTE.ansi[2], LATTE.ansi[4]] });
  // Dark: Default leads, the catalog's order fills in.
  const dark = themeGrid(SOURCES, { appearance: "dark", current: "default" });
  expect(dark.themes.map((t) => t.name)).toEqual(["Default", "Catppuccin Mocha", "Afterglow"]);
  expect(dark.totalLabel).toBe("5 dark");
  // The current theme, not featured, takes the last place.
  const nord = SOURCES.find((s) => s.name === "Nord");
  const mine = themeGrid(SOURCES, { appearance: "dark", current: nord.id });
  expect(mine.themes.map((t) => t.name)).toEqual(["Default", "Catppuccin Mocha", "Nord"]);
  expect(mine.themes.at(-1).on).toBe(true);
  // Without the catalog yet: what there is (Default).
  expect(themeGrid([DEFAULT_SOURCE], { appearance: "light", current: "default" }).themes).toEqual([]);
  expect(FEATURED.dark[0]).toBe("default");
  // Every featured theme ships.
  const shipped = JSON.parse(readFileSync(new URL("../themes/gogh.json", import.meta.url), "utf8")).map((r) => fromGogh(r).id);
  for (const id of [...FEATURED.dark, ...FEATURED.light]) expect(["default", ...shipped]).toContain(id);
});

test("a theme card's VoiceOver label says which is selected", () => {
  const g = themeGrid(SOURCES, { appearance: "light", current: LATTE.id });
  expect(g.themes[0].label).toBe("Catppuccin Latte, selected");
  expect(g.themes[1].label).toBe("Solarized Light");
});
