import { test, expect } from "bun:test";
import { dragsWindow } from "../src/sidebarDrag.js";

const short = { scrollHeight: 400, clientHeight: 400 };
const long = { scrollHeight: 900, clientHeight: 400 };

test("the sidebar's empty space drags the window on a plain press", () => {
  expect(dragsWindow(short)).toBe(true);
  expect(dragsWindow(short, { button: 0, detail: 1 })).toBe(true);
});

test("a scrolling list, a double-click and the other buttons don't", () => {
  expect(dragsWindow(long)).toBe(false);
  expect(dragsWindow(short, { button: 0, detail: 2 })).toBe(false);
  expect(dragsWindow(short, { button: 2, detail: 1 })).toBe(false);
});
