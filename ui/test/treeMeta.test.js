// Pins the tree row metadata formatters (ui/src/treeMeta.js): human sizes
// pick the right unit and precision, and the tooltip composes name, size and
// relative age (mtime in unix seconds, "now" injected).
import { test, expect } from "bun:test";
import { humanSize, fileTooltip } from "../src/treeMeta.js";

test("humanSize units and precision", () => {
  expect(humanSize(0)).toBe("0 B");
  expect(humanSize(512)).toBe("512 B");
  expect(humanSize(1024)).toBe("1.0 KB");
  expect(humanSize(4300)).toBe("4.2 KB");
  expect(humanSize(10 * 1024)).toBe("10 KB");
  expect(humanSize(13 * 1024 * 1024)).toBe("13 MB");
  expect(humanSize(2.5 * 1024 * 1024 * 1024)).toBe("2.5 GB");
  expect(humanSize(null)).toBe("");
});

test("tooltip is name + size · age", () => {
  const now = 1_000_000;
  expect(fileTooltip("main.rs", 4300, now - 3 * 3600, now)).toBe("main.rs\n4.2 KB · 3h ago");
});

test("tooltip degrades gracefully when metadata is missing", () => {
  const now = 1_000_000;
  expect(fileTooltip("a.txt", null, null, now)).toBe("a.txt");
  expect(fileTooltip("a.txt", 100, null, now)).toBe("a.txt\n100 B");
  expect(fileTooltip("a.txt", null, now - 120, now)).toBe("a.txt\n2m ago");
  // An mtime in the future (clock skew) clamps to "now" rather than negative.
  expect(fileTooltip("a.txt", null, now + 999, now)).toBe("a.txt\nnow");
});
