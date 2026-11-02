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
  lastPlace,
  rememberPlace,
  clonePlaces,
  defaultPlace,
  serverFolder,
  keyOwner,
  sheetWords,
  chosenFolder,
  placeLabel,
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

// --- Where the clone goes (one sheet, smart defaults) ---

const STUDIO = { host: "studio", user: "hutson" };
const BOX = { host: "build-box", user: "dev", port: 2222 };

test("the places are this computer where there is one, then every saved server once", () => {
  const all = clonePlaces({ local: true, localLabel: "This Mac", servers: [STUDIO, BOX, { ...STUDIO }] });
  expect(all.map((p) => [p.key, p.label])).toEqual([
    ["local", "This Mac"], ["hutson@studio:0", "studio"], ["dev@build-box:2222", "build-box"],
  ]);
  expect(all[0].conn).toBe(null);
  expect(all[2].conn).toEqual(BOX);
  // The iPad: no local machine, so servers only.
  expect(clonePlaces({ local: false, servers: [STUDIO] }).map((p) => p.key)).toEqual(["hutson@studio:0"]);
  expect(clonePlaces()).toEqual([]);
});

test("the sheet starts on the forge's last place, then the active project's, then the only server", () => {
  const ipad = clonePlaces({ servers: [STUDIO, BOX] });
  const mac = clonePlaces({ local: true, localLabel: "This Mac", servers: [STUDIO, BOX] });
  const key = (p) => p?.key ?? null;
  expect(key(defaultPlace(ipad, { last: "dev@build-box:2222", active: "hutson@studio:0" }))).toBe("dev@build-box:2222");
  // A last place since forgotten falls through to the active project's.
  expect(key(defaultPlace(ipad, { last: "x@gone:0", active: "hutson@studio:0" }))).toBe("hutson@studio:0");
  expect(key(defaultPlace(mac, { active: "local" }))).toBe("local");
  expect(key(defaultPlace(mac, { active: "dev@build-box:2222" }))).toBe("dev@build-box:2222");
  // No local place to be the active one's: the only server.
  const one = clonePlaces({ servers: [BOX] });
  expect(key(defaultPlace(one, { active: "local" }))).toBe("dev@build-box:2222");
  // Several and nothing to go on: the first (this computer on a desktop).
  expect(key(defaultPlace(mac, {}))).toBe("local");
  expect(key(defaultPlace(ipad, {}))).toBe("hutson@studio:0");
  expect(defaultPlace([], {})).toBe(null);
});

test("the place and the folder are remembered per forge, the folder per place", () => {
  const s = memoryStorage();
  expect(lastPlace(s, FORGE)).toBe(null);
  rememberPlace(s, FORGE, "hutson@studio:0");
  rememberPlace(s, "http://localhost:3000/", "local");
  expect(lastPlace(s, FORGE)).toBe("hutson@studio:0");
  expect(lastPlace(s, "http://localhost:3000/")).toBe("local");
  rememberFolder(s, FORGE, "~/src", "hutson@studio:0");
  rememberFolder(s, FORGE, "/Users/me/code");
  expect(lastFolder(s, FORGE, "hutson@studio:0")).toBe("~/src");
  expect(lastFolder(s, FORGE, "dev@build-box:2222")).toBe(null);
  // This computer's folder is kept where it was before servers were a place.
  expect(lastFolder(s, FORGE)).toBe("/Users/me/code");
  expect(lastFolder(s, FORGE, "local")).toBe("/Users/me/code");
  expect(JSON.parse(s.getItem("hut.spaces.lastFolder"))[FORGE]).toBe("/Users/me/code");
});

test("a server's default folder is its first usual checkout root, else ~/code", () => {
  const d = (name) => ({ name, isDir: true });
  expect(serverFolder("/home/dev", [d("Desktop"), d("src"), d("code"), { name: "projects", isDir: false }])).toBe("~/code");
  expect(serverFolder("/home/dev/", [d("projects"), d("src")])).toBe("~/src");
  expect(serverFolder("/home/dev", [])).toBe("~/code");
  expect(serverFolder(null)).toBe("~/code");
});

test("the sheet is one line and one button; a forge's first link folds the trust line in", () => {
  const [mac, studio] = clonePlaces({ local: true, localLabel: "This Mac", servers: [STUDIO] });
  expect(sheetWords({ forge: FORGE, place: studio, folder: "~/code", trusted: false })).toEqual({
    title: "Open from Spaces",
    line: "Clone from spaces.hutson.cloud onto studio in ~/code",
    trust: "term.hut will add studio's key to your account at spaces.hutson.cloud.",
    primary: "Trust & Clone",
  });
  const local = sheetWords({ forge: FORGE, place: mac, folder: "/Users/me/code", trusted: true });
  expect(local.line).toBe("Clone from spaces.hutson.cloud onto This Mac in /Users/me/code");
  expect([local.trust, local.primary]).toEqual([null, "Clone"]);
  expect(keyOwner(mac)).toBe("this Mac's");
  expect(sheetWords({ forge: FORGE, place: studio, folder: "", trusted: true }).line).toBe(
    "Clone from spaces.hutson.cloud onto studio in …");
  expect(placeLabel(studio)).toBe("hutson@studio");
  expect(placeLabel(mac)).toBe("This Mac");
});

test("the folder sent is the field's, its ~ expanded when the server's home is known", () => {
  expect(chosenFolder("  ~/code ", "/home/dev")).toBe("/home/dev/code");
  expect(chosenFolder("~/code")).toBe("~/code"); // the server expands it (remote_dir_word)
  expect(chosenFolder("/srv/git", "/home/dev")).toBe("/srv/git");
  expect(chosenFolder("   ")).toBe(null);
});
