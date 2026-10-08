// Pins shell identity (ui/src/shellKeys.js). These keys are the hinge the
// whole persistence ladder turns on: they name a pane across launches, they
// become the host's tmux window name, and they are interpolated into an argv.
// Getting the namespace or the guard wrong means either stranding a shell
// per pane per launch or reaping a window the user created themselves.
import { test, expect } from "bun:test";
import {
  mintPaneKey, isPaneKey, sessionName, paneKeyOf, isOurSession, isInstallId,
  projectSession, isProjectName, quickSession, isQuickSession, isScopedSession,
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

/// The namespace rule: a user can open their own window in a project session,
/// and mistaking it for ours means reaping or resizing state we never made.
test("paneKeyOf refuses windows outside our namespace", () => {
  expect(paneKeyOf("dev")).toBe(null);
  expect(paneKeyOf("tmux_sh_abc123")).toBe(null);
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
// The whole point of these: a remote host can carry windows from several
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
  // No id (a local pane) keeps the original shape, so windows minted by
  // every previous version of the app are still found and re-attached.
  expect(sessionName("sh_abc123")).toBe("hut_sh_abc123");
  expect(sessionName("sh_abc123", null)).toBe("hut_sh_abc123");
  // A malformed id must not become part of a name we could never parse back.
  expect(sessionName("sh_abc123", "no-good")).toBe("hut_sh_abc123");
});

test("paneKeyOf only claims windows bearing OUR install id", () => {
  const mine = "k3f9x2m1p0qa";
  const theirs = "z8w4v6n2r5tb";
  expect(paneKeyOf("hut_k3f9x2m1p0qa_sh_abc123", mine)).toBe("sh_abc123");
  // THE test. Another machine's window on a shared host is not ours to
  // touch — it must read exactly like a window the user opened themselves.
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

// --- Project sessions --------------------------------------------------------
//
// One tmux session per project, named after the folder. The name has to be
// (a) something tmux accepts, (b) something a shell script can carry as a
// bare word, and (c) the same on every launch — it is how the session is
// found again, and what the user types after `tmux -L hut attach -t`.

test("projectSession is the folder's name, made tmux-safe", () => {
  expect(projectSession("/Users/h/code/term.hut")).toBe("term-hut"); // tmux forbids '.'
  expect(projectSession("/srv/my_app")).toBe("my_app");
  expect(projectSession("/srv/My App/")).toBe("My-App"); // trailing slash, space
  expect(projectSession("/x/a:b")).toBe("a-b"); // tmux forbids ':'
  expect(projectSession("/x/naïve")).toBe("na-ve"); // ASCII only: it is an argv
  expect(projectSession("/x/--flags--")).toBe("flags"); // never starts with '-'
});

test("projectSession is deterministic and never empty", () => {
  expect(projectSession("/a/b")).toBe(projectSession("/a/b"));
  expect(projectSession("/")).toBe("workspace");
  expect(projectSession("")).toBe("workspace");
  expect(projectSession(null)).toBe("workspace");
  expect(projectSession("/x/...")).toBe("workspace");
});

test("projectSession keeps out of the window namespace and under the ceiling", () => {
  // A folder literally called hut_sh_… would collide with a window name.
  expect(projectSession("/x/hut_sh_abc123")).toBe("p-hut_sh_abc123");
  expect(projectSession("/x/" + "a".repeat(100)).length).toBe(48);
  expect(isProjectName(projectSession("/x/" + "a".repeat(100)))).toBe(true);
});

/// Mirrors Rust's check_project; a name the sanitiser produces that failed
/// it would be rejected at the boundary and the pane would silently lose
/// persistence.
test("isProjectName agrees with what projectSession produces", () => {
  for (const p of ["/a/term.hut", "/a/b c", "/a/hut_x", "/", "/a/-x-", "/a/ü"]) {
    expect(isProjectName(projectSession(p))).toBe(true);
  }
  expect(isProjectName("term.hut")).toBe(false);
  expect(isProjectName("a:b")).toBe(false);
  expect(isProjectName("a b")).toBe(false);
  expect(isProjectName("-x")).toBe(false);
  expect(isProjectName("hut_sh_abc")).toBe(false);
  expect(isProjectName("")).toBe(false);
  expect(isProjectName(null)).toBe(false);
});

test("a project's quick terminal window is one argv-safe name per project", () => {
  expect(quickSession("term-hut")).toBe("hut_quick_term_hut");
  expect(quickSession("workspace", "k3f9x2m1p0qa")).toBe("hut_k3f9x2m1p0qa_quick_workspace");
  expect(quickSession("")).toBe("hut_quick_workspace");
  const long = quickSession("p".repeat(48), "z".repeat(24));
  expect(long.length).toBe(64);
  for (const name of [quickSession("term-hut"), quickSession("a-b_c", "k3f9x2m1p0qa"), long]) {
    expect(isOurSession(name)).toBe(true); // what the Rust guard lets through to tmux
    expect(isQuickSession(name)).toBe(true);
    expect(paneKeyOf(name)).toBeNull(); // never mistaken for a pane
    expect(isScopedSession(name)).toBe(false);
  }
});

test("only quick windows read as quick", () => {
  expect(isQuickSession("hut_sh_abc123")).toBe(false);
  expect(isQuickSession("hut_k3f9x2m1p0qa_sh_abc123")).toBe(false);
  expect(isQuickSession("quick_term")).toBe(false);
  expect(isQuickSession("hut_quick_")).toBe(false);
  expect(isQuickSession(null)).toBe(false);
});
