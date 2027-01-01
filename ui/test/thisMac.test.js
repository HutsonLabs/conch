// Pins ui/src/thisMac.js: when Add server offers This Mac, what its sheet
// says, and that its reserved host never shows as an address.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { THIS_MAC_HOST, isThisMac, offersThisMac, thisMacConn, thisMacReady, thisMacView } from "../src/thisMac.js";
import { chooseLocation, projectMenuModel, projectPickerModel, removal, selectedLocation, serverMenuEntries } from "../src/locations.js";
import { connLabel, serverLabel, hostKey } from "../src/hostPaths.js";

const on = { available: true, linked: false, command: "conch-server link ed25519:AAAA" };

test("the reserved host is the backend's", () => {
  const rs = readFileSync(new URL("../../src-tauri/src/remote/this_mac.rs", import.meta.url), "utf8");
  expect(rs).toContain(`pub const HOST: &str = "${THIS_MAC_HOST}";`);
  expect(isThisMac(thisMacConn())).toBe(true);
  expect(isThisMac({ host: "localhost" })).toBe(false);
  expect(isThisMac(null)).toBe(false);
});

test("Add server starts with This Mac only on a Mac that has none saved", () => {
  expect(offersThisMac(on, [{ host: "box" }])).toBe(true);
  expect(offersThisMac(on, [thisMacConn()])).toBe(false);
  expect(offersThisMac({ available: false }, [])).toBe(false);
  expect(offersThisMac(null)).toBe(false);
});

test("Connect waits for the pasted line until This Mac is set up", () => {
  expect(thisMacView(on, " \n").connect).toBe(false);
  expect(thisMacView(on, "{}").connect).toBe(true);
  expect(thisMacView({ ...on, linked: true }).connect).toBe(true);
  expect(thisMacView(on).command).toBe(on.command);
});

test("one too old to update itself is set up again, not connected to", () => {
  const old = { ...on, linked: true, outdated: true };
  expect(thisMacReady(old)).toBe(false);
  expect(thisMacView(old).connect).toBe(false);
  expect(thisMacView(old).text).toContain("too old");
  expect(thisMacReady({ ...on, linked: true })).toBe(true);
  // Nothing asks for a Terminal window to be kept open any more.
  for (const s of [on, old, { ...on, linked: true }]) expect(thisMacView(s).text).not.toMatch(/leave it running|keep conch-server running/i);
});

test("it reads as This Mac wherever a server is named, unless renamed", () => {
  const conn = thisMacConn();
  expect(connLabel(conn)).toBe("This Mac");
  expect(serverLabel(conn)).toBe("This Mac");
  expect(serverLabel(conn, { [hostKey(conn)]: "Studio" })).toBe("Studio");
});

test("on a Mac it stands where the Mac app has the local machine", () => {
  const home = thisMacConn();
  const key = hostKey(home);
  const box = { host: "box", user: "dev", port: 22 };
  const L = { localLabel: "This Mac", remoteOnly: false };
  const state = { anchors: [], activeAnchorId: null, servers: [box], location: null, home };
  // The default place, also for a doc that says "local".
  expect(selectedLocation(state)).toBe(key);
  expect(selectedLocation({ ...state, location: "local" })).toBe(key);
  expect(selectedLocation({ ...state, location: "dev@box:22" })).toBe("dev@box:22");
  const rows = (s) => serverMenuEntries(s, L).filter((e) => e.kind === "location").map((e) => [e.name, e.detail, !!e.home]);
  const actions = (s) => serverMenuEntries(s, L).filter((e) => e.kind === "action").map((e) => e.label);
  expect(rows(state)).toEqual([["This Mac", "", true], ["box", "dev@box:22", false]]);
  // Saved as a server too, it is still one row, first.
  expect(rows({ ...state, servers: [box, home] }).map((r) => r[0])).toEqual(["This Mac", "box"]);
  expect(actions(state)).toEqual(["Set up This Mac…", "+ Connect a server…"]);
  expect(actions({ ...state, homeReady: true })).toEqual(["Reconnect", "Connection…", "Rename…", "+ Connect a server…"]);
  expect(projectMenuModel(state, L).open).toEqual({ label: "+ Open folder…", conn: home });
  expect(projectPickerModel(state, "", L).rows.map((r) => r.title)).toEqual(["Open folder…", "No project"]);
  expect(chooseLocation({ ...state, location: "dev@box:22" }, key)).toEqual({ kind: "pick", key, conn: home });
  // Forgetting the server you stood on lands here.
  const gone = { ...state, servers: [], anchors: [{ id: "b", path: "/b", connection: box }], activeAnchorId: "b" };
  expect(removal(gone, ["b"], 1).location).toBe(key);
});
