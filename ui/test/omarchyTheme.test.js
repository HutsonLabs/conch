import { test, expect, afterEach } from "bun:test";
import { omarchyPatch, OMARCHY_ID, initOmarchyTheme, omarchySource, forgetOmarchySource } from "../src/omarchyTheme.js";
import { resolveTheme } from "../src/themes.js";

afterEach(forgetOmarchySource);

const src = (bg = "#1a1b26") => ({
  id: "omarchy", name: "Omarchy · Tokyo Night", variant: "dark", author: "Omarchy",
  background: bg, foreground: "#a9b1d6", cursor: "#c0caf5",
  ansi: ["#1a1b26", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#ad8ee6", "#449dab", "#a9b1d6",
    "#414868", "#ff7a93", "#b9f27c", "#ff9e64", "#7da6ff", "#bb9af7", "#0db9d7", "#c0caf5"],
  accent: "#7aa2f7",
});

test("first launch under Omarchy moves an untouched Default to it, once", () => {
  expect(omarchyPatch({ theme: "default", themeSource: null, omarchyAdopted: false }, src())).toEqual({
    theme: OMARCHY_ID, themeSource: src(), omarchyAdopted: true,
  });
  // Picked Default again afterwards: it stays.
  expect(omarchyPatch({ theme: "default", themeSource: null, omarchyAdopted: true }, src())).toBeNull();
});

test("a chosen theme is kept; Omarchy's only waits in the picker", () => {
  expect(omarchyPatch({ theme: "gogh:dracula", themeSource: {}, omarchyAdopted: false }, src())).toEqual({
    omarchyAdopted: true,
  });
  expect(omarchyPatch({ theme: "gogh:dracula", themeSource: {}, omarchyAdopted: true }, src())).toBeNull();
});

test("while Omarchy is the theme, a switch rewrites the stored source", () => {
  const s = { theme: OMARCHY_ID, themeSource: src(), omarchyAdopted: true };
  expect(omarchyPatch(s, src())).toBeNull();
  expect(omarchyPatch(s, src("#191724"))).toEqual({ themeSource: src("#191724") });
});

test("junk from the backend changes nothing", () => {
  const s = { theme: "default", themeSource: null, omarchyAdopted: false };
  expect(omarchyPatch(s, null)).toBeNull();
  expect(omarchyPatch(s, { ...src(), ansi: [] })).toBeNull();
  expect(omarchyPatch(s, { ...src(), id: "gogh:x" })).toBeNull();
});

test("the stored source resolves at boot like any other theme", () => {
  const t = resolveTheme(OMARCHY_ID, src());
  expect(t.id).toBe(OMARCHY_ID);
  expect(t.tokens["--accent"]).toBe("#7aa2f7");
  expect(t.tokens["--ansi-0"]).toBe("#1a1b26");
});

test("init applies the answer and each push", async () => {
  let store = { theme: "default", themeSource: null, omarchyAdopted: false };
  let push;
  initOmarchyTheme(
    { invoke: async () => src(), listen: (_, fn) => (push = fn) },
    { settings: () => store, setSettings: (p) => (store = { ...store, ...p }) },
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(store.theme).toBe(OMARCHY_ID);
  expect(omarchySource().background).toBe("#1a1b26");
  push({ payload: src("#191724") });
  expect(store.themeSource.background).toBe("#191724");
});
