// Pins shell identity (ui/src/shellKeys.js). These keys are the hinge the
// whole persistence ladder turns on: they name a pane across launches, they
// become the host's session name, and they are interpolated into an argv.
// Getting the namespace or the guard wrong means either stranding a daemon
// per pane per launch or reaping a session the user created themselves.
import { test, expect } from "bun:test";
import {
  mintPaneKey, isPaneKey, sessionName, paneKeyOf, isOurSession, isInstallId,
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

// --- Install-id scoping (remote hosts) -------------------------------------
//
// The whole point of these: a remote host can carry sessions from several
// term.hut installs at once, and each one reconciles against a localStorage
// that knows nothing about the others' panes. Getting the naming wrong here
// means one machine's boot sweep kills another machine's live shells.

test("isInstallId accepts what Rust mints and rejects what it doesn't", () => {
  expect(isInstallId("k3f9x2m1p0qa")).toBe(true); // 12 chars, base36 lowercase
  expect(isInstallId("abcd")).toBe(true); // the floor
  expect(isInstallId("abc")).toBe(false); // one short
  expect(isInstallId("A3f9x2m1p0qa")).toBe(false); // uppercase
  expect(isInstallId("k3f9-x2m1")).toBe(false); // separator
  expect(isInstallId("a".repeat(25))).toBe(false); // over the ceiling
  expect(isInstallId(null)).toBe(false);
  expect(isInstallId(undefined)).toBe(false);
});

test("a scoped session name carries the install that minted it", () => {
  expect(sessionName("sh_abc123", "k3f9x2m1p0qa")).toBe("hut_k3f9x2m1p0qa_sh_abc123");
  // No id (a local pane) keeps the original shape, so sessions minted by
  // every previous version of the app are still found and re-attached.
  expect(sessionName("sh_abc123")).toBe("hut_sh_abc123");
  expect(sessionName("sh_abc123", null)).toBe("hut_sh_abc123");
  // A malformed id must not become part of a name we could never parse back.
  expect(sessionName("sh_abc123", "no-good")).toBe("hut_sh_abc123");
});

test("paneKeyOf only claims sessions bearing OUR install id", () => {
  const mine = "k3f9x2m1p0qa";
  const theirs = "z8w4v6n2r5tb";
  expect(paneKeyOf("hut_k3f9x2m1p0qa_sh_abc123", mine)).toBe("sh_abc123");
  // THE test. Another machine's session on a shared host is not ours to
  // touch — it must read exactly like a stranger's `zmx attach dev`.
  expect(paneKeyOf(`hut_${theirs}_sh_abc123`, mine)).toBe(null);
  // Nor is an unscoped name, which on a remote host can only have come from
  // some other install's local-shaped run.
  expect(paneKeyOf("hut_sh_abc123", mine)).toBe(null);
  // And scoped names are invisible to the unscoped (local) reader, so the
  // local sweep can never reach across at a remote name either.
  expect(paneKeyOf("hut_k3f9x2m1p0qa_sh_abc123")).toBe(null);
});

test("scoped parsing still rejects anything that isn't a pane key", () => {
  const mine = "k3f9x2m1p0qa";
  expect(paneKeyOf(`hut_${mine}_dev`, mine)).toBe(null);
  expect(paneKeyOf(`hut_${mine}_`, mine)).toBe(null);
  expect(paneKeyOf(`hut_${mine}_ag_abc123`, mine)).toBe(null); // an agent
  expect(paneKeyOf("dev", mine)).toBe(null);
  expect(paneKeyOf(null, mine)).toBe(null);
});

test("scoped names still pass the argv guard", () => {
  // isOurSession is what Rust's check_session mirrors; a name we mint that
  // failed it would be rejected at the boundary and the pane would silently
  // lose persistence.
  expect(isOurSession(sessionName("sh_abc123", "k3f9x2m1p0qa"))).toBe(true);
  // The longest name the shapes allow must still fit the 64-char ceiling.
  const longest = sessionName("sh_" + "a".repeat(32), "b".repeat(24));
  expect(longest.length).toBeLessThanOrEqual(64);
  expect(isOurSession(longest)).toBe(true);
});
