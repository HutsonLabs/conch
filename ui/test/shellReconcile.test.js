// Pins boot reconciliation (ui/src/shellReconcile.js) — the intersection of
// "panes that want a shell" with "shells the host actually has". The parsers
// are pinned against real `zmx` 0.7.0 output; the reconcile rules are pinned
// against the two mistakes that cost the most (reaping a session the user
// created, and reaping a parked workspace's live shells).
import { test, expect } from "bun:test";
import {
  parseSessions, parseSessionNames, reconcileShells,
} from "../src/shellReconcile.js";

// Verbatim `zmx ls` output, captured from zmx 0.7.0: leading space, tab
// separated k=v, `ended`/`exit_code` only once the process is gone.
const LS_LONG = [
  " name=hut_sh_abc123\tpid=82712\tclients=1\tcreated=1786220402\tstart_dir=/Users/h/repos/term.hut",
  " name=hut_sh_def456\tpid=82718\tclients=0\tcreated=1786220402\tstart_dir=/Users/h\tended=1786220402\texit_code=127",
  " name=dev\tpid=82724\tclients=0\tcreated=1786220402\tstart_dir=/Users/h",
].join("\n");

test("parseSessions reads zmx 0.7.0 long-form output", () => {
  const rows = parseSessions(LS_LONG);
  expect(rows.length).toBe(3);
  expect(rows[0]).toEqual({
    name: "hut_sh_abc123",
    paneKey: "sh_abc123",
    pid: 82712,
    clients: 1,
    created: 1786220402,
    cwd: "/Users/h/repos/term.hut",
    ended: false,
    exitCode: null,
  });
  // A session that exited still appears in the list — zmx keeps the
  // scrollback — so "listed" and "alive" are different questions.
  expect(rows[1].ended).toBe(true);
  expect(rows[1].exitCode).toBe(127);
  // Not ours: no pane key, and reconcile must leave it alone.
  expect(rows[2].paneKey).toBe(null);
});

test("parseSessions skips junk instead of failing the boot", () => {
  expect(parseSessions("")).toEqual([]);
  expect(parseSessions(null)).toEqual([]);
  expect(parseSessions("no sessions found in /tmp/zmx-501")).toEqual([]);
  expect(parseSessions("garbage\n\n name=hut_sh_a1b2c3\tpid=1").length).toBe(1);
});

test("parseSessionNames reads the --short form", () => {
  expect(parseSessionNames("hut_sh_abc123\nhut_sh_def456\ndev\n")).toEqual([
    "hut_sh_abc123", "hut_sh_def456", "dev",
  ]);
  expect(parseSessionNames("")).toEqual([]); // no sessions: empty, rc 0
});

// --- Reconcile ---

test("panes with a live session attach; panes without one fall back to replay", () => {
  const r = reconcileShells(
    ["sh_abc123", "sh_def456"],
    ["hut_sh_abc123"],
  );
  expect(r.attach).toEqual(["sh_abc123"]);
  expect(r.replay).toEqual(["sh_def456"]);
  expect(r.orphans).toEqual([]);
});

test("our sessions no pane wants are orphans", () => {
  const r = reconcileShells(["sh_abc123"], ["hut_sh_abc123", "hut_sh_zzz999"]);
  expect(r.orphans).toEqual(["hut_sh_zzz999"]);
});

/// Rule 1. A user's own `zmx attach dev` shares the socket dir. Collecting it
/// would be us destroying state we never created.
test("sessions outside the hut_ namespace are never orphans", () => {
  const r = reconcileShells([], ["dev", "notes", "hut_sh_abc123"]);
  expect(r.orphans).toEqual(["hut_sh_abc123"]);
});

/// A session minted by an older version may not match today's key shape, but
/// it is still ours — and no future pane can ever claim it, so leaving it out
/// of the sweep leaks it permanently.
test("our sessions with an unrecognisable key shape are still collected", () => {
  const r = reconcileShells(["sh_abc123"], ["hut_LEGACY_7", "hut_sh_abc123"]);
  expect(r.orphans).toEqual(["hut_LEGACY_7"]);
  expect(r.attach).toEqual(["sh_abc123"]);
});

/// Rule 2, and the expensive one. Split trees are persisted per anchor path
/// and parked workspaces restore lazily, so their panes are absent from the
/// booting tree while their sessions are alive. Scoping the sweep to the
/// active workspace empties every workspace you are not currently looking at.
test("passing the union across workspaces spares a parked workspace's shells", () => {
  const bootingWorkspace = ["sh_aaa111"];
  const parkedWorkspace = ["sh_bbb222"];
  const live = ["hut_sh_aaa111", "hut_sh_bbb222"];

  const scoped = reconcileShells(bootingWorkspace, live);
  expect(scoped.orphans).toEqual(["hut_sh_bbb222"]); // the bug, pinned

  const union = reconcileShells([...bootingWorkspace, ...parkedWorkspace], live);
  expect(union.orphans).toEqual([]);
  expect(union.attach.sort()).toEqual(["sh_aaa111", "sh_bbb222"]);
});

test("a first launch wants everything replayed and orphans nothing", () => {
  const r = reconcileShells(["sh_abc123", "sh_def456"], []);
  expect(r.attach).toEqual([]);
  expect(r.replay).toEqual(["sh_abc123", "sh_def456"]);
  expect(r.orphans).toEqual([]);
});

test("a repeated pane key is reconciled once", () => {
  const r = reconcileShells(["sh_abc123", "sh_abc123"], ["hut_sh_abc123"]);
  expect(r.attach).toEqual(["sh_abc123"]);
});
