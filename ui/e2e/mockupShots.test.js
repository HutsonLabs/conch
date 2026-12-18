// The side-by-side shots' state table (mockupStates.js) and letters
// (mockupShots.js), pure: what a mockup's .phone draws becomes the app's
// state, a page's default sits under each letter's entry, A′ is A-prime.
import { test, expect } from "bun:test";
import { derivedState, stateFor, PAGES, MOCKUP_STATES } from "./mockupStates.js";
import { normLetter, fileLetter, MOCKUP_INSETS } from "./mockupShots.js";

test("the phone's classes and keyboard become the state", () => {
  expect(derivedState({ classes: ["phone", "land", "rt"] })).toEqual({ landscape: true, glass: "solid" });
  expect(derivedState({ classes: ["phone", "rv", "ic"] })).toEqual({ contrast: "more" });
  expect(derivedState({ classes: ["phone", "rm"] })).toEqual({ reducedMotion: true });
  expect(derivedState({ classes: ["phone", "ax3"] })).toEqual({ ax: "AX3" });
  expect(derivedState({ classes: ["phone", "rv", "ax"] })).toEqual({ ax: "AX1" });
  expect(derivedState({ classes: ["phone", "light"], keyboard: 300 })).toEqual({ appearance: "light", keyboard: 300 });
});

test("a letter's entry wins over the page's default, which wins over what's drawn", () => {
  const table = { p: { _: { nav: { tab: "now" }, keyboard: false }, B: { nav: { tab: "search" } } } };
  expect(stateFor("p", "A", { classes: ["light"], keyboard: 300 }, table))
    .toEqual({ appearance: "light", keyboard: false, nav: { tab: "now" } });
  expect(stateFor("p", "B", {}, table)).toEqual({ appearance: "dark", keyboard: false, nav: { tab: "search" } });
  expect(stateFor("nowhere", "A", {}, table)).toEqual({ appearance: "dark" });
});

test("every page has an entry, and the routes sit on the tab they belong to", () => {
  expect(Object.keys(MOCKUP_STATES).sort()).toEqual([...PAGES].sort());
  for (const page of PAGES)
    for (const [letter, e] of Object.entries(MOCKUP_STATES[page])) {
      const view = e.nav?.route?.view;
      if (["project", "session", "review"].includes(view)) expect([page, letter, e.nav.tab]).toEqual([page, letter, "projects"]);
    }
});

test("A′ and A' are one letter, written A-prime", () => {
  expect(normLetter("A'")).toBe("A′");
  expect(normLetter(" A′ ")).toBe("A′");
  expect(fileLetter("A′")).toBe("A-prime");
  expect(fileLetter("F")).toBe("F");
});

test("the mockup's insets: 59pt top and 34pt bottom; on its side 59pt ears", () => {
  expect(MOCKUP_INSETS.portrait).toEqual({ top: 59, bottom: 34, left: 0, right: 0 });
  expect(MOCKUP_INSETS.landscape).toEqual({ top: 0, bottom: 21, left: 59, right: 59 });
});
