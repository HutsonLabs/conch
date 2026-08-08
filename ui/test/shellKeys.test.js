// Pins shell identity (ui/src/shellKeys.js). These keys are the hinge the
// whole persistence ladder turns on: they name a pane across launches, they
// become the host's session name, and they are interpolated into an argv.
// Getting the namespace or the guard wrong means either stranding a daemon
// per pane per launch or reaping a session the user created themselves.
import { test, expect } from "bun:test";
import {
  mintPaneKey, isPaneKey, sessionName, paneKeyOf, isOurSession,
} from "../src/shellKeys.js";

test("minted keys are sh_-prefixed and pass their own validator", () => {
  const k = mintPaneKey();
  expect(k.startsWith("sh_")).toBe(true);
  expect(isPaneKey(k)).toBe(true);
});

/// Randomness, not position, is what keeps two clients restoring the same
/// layout from claiming the same shell.
test("minting is collision-free across a burst", () => {
  const keys = new Set(Array.from({ length: 500 }, mintPaneKey));
  expect(keys.size).toBe(500);
});

test("isPaneKey rejects anything we did not mint", () => {
  expect(isPaneKey("t1")).toBe(false); // the old per-run counter id
  expect(isPaneKey("ag_abc123")).toBe(false); // an agent, not a shell
  expect(isPaneKey("sh_")).toBe(false);
  expect(isPaneKey("sh_ABC123")).toBe(false); // we only mint lowercase base36
  expect(isPaneKey("sh_" + "a".repeat(33))).toBe(false);
  expect(isPaneKey(null)).toBe(false);
  expect(isPaneKey(0)).toBe(false);
});

test("sessionName and paneKeyOf round trip", () => {
  const k = mintPaneKey();
  expect(paneKeyOf(sessionName(k))).toBe(k);
});

/// The namespace rule: a user's own `zmx attach dev` shares the socket dir,
/// and mistaking it for ours means reaping or resizing state we never made.
test("paneKeyOf refuses sessions outside our namespace", () => {
  expect(paneKeyOf("dev")).toBe(null);
  expect(paneKeyOf("zmx_sh_abc123")).toBe(null);
  expect(paneKeyOf("hut_dev")).toBe(null); // ours by prefix, not a pane key
  expect(paneKeyOf(null)).toBe(null);
});

/// The argv guard. Wider than isPaneKey on purpose — it must stay true for
/// names an older version minted — but never wide enough to let a shell
/// metacharacter through.
test("isOurSession accepts our namespace and rejects argv-unsafe names", () => {
  expect(isOurSession("hut_sh_abc123")).toBe(true);
  expect(isOurSession("hut_LEGACY_1")).toBe(true);
  expect(isOurSession("dev")).toBe(false);
  expect(isOurSession("hut_")).toBe(false);
  expect(isOurSession("hut_a b")).toBe(false);
  expect(isOurSession("hut_a;rm -rf /")).toBe(false);
  expect(isOurSession("hut_a$(id)")).toBe(false);
  expect(isOurSession("hut_a/../b")).toBe(false);
  expect(isOurSession("hut_a\nb")).toBe(false);
  expect(isOurSession("../hut_a")).toBe(false);
  expect(isOurSession("hut_" + "a".repeat(200))).toBe(false);
  expect(isOurSession(null)).toBe(false);
});
