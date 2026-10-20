// Open in term.hut from Spaces (ui/src/spacesLink.js): the panel's words and
// steps, the folder remembered per forge, and what opens at the end
// (docs/plans/spaces-open.md, "term.hut").
import { test, expect } from "bun:test";
import {
  LINK_STEPS,
  stepRows,
  panelTitle,
  pickerTitle,
  forgeHost,
  trustQuestion,
  lastFolder,
  rememberFolder,
  openTarget,
  dirtyNote,
} from "../src/spacesLink.js";

const REPO = {
  owner: "HutsonLabs", name: "spaces", full_name: "HutsonLabs/spaces",
  clone_url: "https://spaces.hutson.cloud/HutsonLabs/spaces.git",
  ssh_url: "ssh://git@spaces.hutson.cloud:2222/HutsonLabs/spaces.git",
};
const LAUNCH = { action: "open", ref: "main", path: null, line: null, fetch: null, branch: null };
const FORGE = "https://spaces.hutson.cloud/";

/// A localStorage stand-in.
function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}

test("the steps are the contract's four, in order", () => {
  expect(LINK_STEPS.map((s) => s.label)).toEqual(["Setting up your key", "Choosing a folder", "Cloning", "Opening"]);
});

test("rows before the current step are done, after it pending; a failure marks its row", () => {
  const states = (rows) => rows.map((r) => r.state);
  expect(states(stepRows(0))).toEqual(["active", "pending", "pending", "pending"]);
  expect(states(stepRows(2, true))).toEqual(["done", "done", "failed", "pending"]);
  expect(states(stepRows(LINK_STEPS.length))).toEqual(["done", "done", "done", "done"]);
});

test("the panel and the picker name the repository", () => {
  expect(panelTitle(REPO)).toBe("Opening HutsonLabs/spaces from Spaces");
  expect(panelTitle(null)).toBe("Opening from Spaces");
  expect(pickerTitle(REPO)).toBe("Where should HutsonLabs/spaces go?");
});

test("a forge is asked about by its host", () => {
  expect(forgeHost(FORGE)).toBe("spaces.hutson.cloud");
  expect(forgeHost("http://localhost:3000/")).toBe("localhost:3000");
  expect(trustQuestion(FORGE)).toBe("Open repositories from Spaces at spaces.hutson.cloud?");
});

test("the folder chosen is remembered per forge", () => {
  const s = memoryStorage();
  expect(lastFolder(s, FORGE)).toBe(null);
  rememberFolder(s, FORGE, "/Users/me/code/HutsonLabs");
  rememberFolder(s, "http://localhost:3000/", "/tmp/dev");
  expect(lastFolder(s, FORGE)).toBe("/Users/me/code/HutsonLabs");
  expect(lastFolder(s, "http://localhost:3000/")).toBe("/tmp/dev");
  rememberFolder(s, FORGE, "/Volumes/work");
  expect(lastFolder(s, FORGE)).toBe("/Volumes/work");
  // A store that is garbage, or none at all, just has nothing remembered.
  const bad = memoryStorage();
  bad.setItem("hut.spaces.lastFolder", "{nope");
  expect(lastFolder(bad, FORGE)).toBe(null);
  expect(lastFolder(null, FORGE)).toBe(null);
  expect(() => rememberFolder(null, FORGE, "/x")).not.toThrow();
});

test("open opens the folder; edit_file opens the file at its line too", () => {
  const root = "/Users/me/code/HutsonLabs/spaces";
  expect(openTarget(LAUNCH, root)).toEqual({ folder: root, file: null, line: null });
  const edit = { ...LAUNCH, action: "edit_file", path: "src/main.rs", line: 42 };
  expect(openTarget(edit, root)).toEqual({ folder: root, file: `${root}/src/main.rs`, line: 42 });
  expect(openTarget({ ...edit, path: "/src/x.rs", line: null }, root + "/")).toEqual({
    folder: root, file: `${root}/src/x.rs`, line: null,
  });
  // Other actions, and an edit_file with no path, open the repository.
  expect(openTarget({ ...edit, action: "checkout_pr" }, root).file).toBe(null);
  expect(openTarget({ ...edit, path: null }, root).file).toBe(null);
});

test("a dirty checkout says it was left as it is", () => {
  expect(dirtyNote("/r")).toBe("/r has uncommitted changes, so term.hut opened it as it is.");
});
