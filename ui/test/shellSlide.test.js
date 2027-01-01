import { test, expect } from "bun:test";
import { slideFrom } from "../src/shellSlide.js";

const rect = (left, top, width, height) => ({ left, top, width, height });

test("panels that shrink keep their old size until they land", () => {
  expect(slideFrom(rect(8, 52, 1000, 740), rect(268, 52, 740, 740))).toEqual({ x: -260, y: 0, keepW: 260, keepH: 0 });
});

test("panels that grow take their new size at once", () => {
  expect(slideFrom(rect(268, 52, 740, 740), rect(8, 8, 1000, 784))).toEqual({ x: 260, y: 44, keepW: 0, keepH: 0 });
});
