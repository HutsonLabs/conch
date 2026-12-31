// Pins ui/src/thisMac.js: when Add server offers This Mac, what its sheet
// says, and that its reserved host never shows as an address.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { THIS_MAC_HOST, isThisMac, offersThisMac, thisMacConn, thisMacView } from "../src/thisMac.js";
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

test("it reads as This Mac wherever a server is named, unless renamed", () => {
  const conn = thisMacConn();
  expect(connLabel(conn)).toBe("This Mac");
  expect(serverLabel(conn)).toBe("This Mac");
  expect(serverLabel(conn, { [hostKey(conn)]: "Studio" })).toBe("Studio");
});
