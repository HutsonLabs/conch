// Pins boot reconciliation (ui/src/shellReconcile.js) — the intersection of
// "panes that want a shell" with "shells the host actually has". The parser
// is pinned against real `tmux list-windows -a` output in the format
// shells.rs asks for; the reconcile rules are pinned against the two mistakes
// that cost the most (reaping a window the user created, and reaping a
// parked workspace's live shells).
import { test, expect } from "bun:test";
import {
  parseWindows, parseWindowNames, reconcileShells,
} from "../src/shellReconcile.js";

// `list-windows -a -F <LIST_FORMAT>` output from tmux 3.7c: one
// line per window PER SESSION, so the two grouped client sessions repeat the
// project's windows; tab separated; `pane_dead` 1 once the shell has exited
// (remain-on-exit holds the window for the hook that collects it).
const LS = [
  "@0\thut_sh_abc123\tterm-hut\t0\tclaude\t/Users/h/repos/term.hut",
  "@1\thut_sh_def456\tterm-hut\t1\tzsh\t/Users/h",
  "@2\tzsh\tterm-hut\t0\tzsh\t/Users/h", // the user's own window in our session
  "@0\thut_sh_abc123\tterm-hut\t0\tclaude\t/Users/h/repos/term.hut", // as seen from hut_sh_abc123
  "@1\thut_sh_def456\tterm-hut\t1\tzsh\t/Users/h",
  "@2\tzsh\tterm-hut\t0\tzsh\t/Users/h",
  "@3\thut_sh_zzz999\tother\t0\tnvim\t/tmp/it\thas\ttabs", // a cwd with tabs in it
].join("\n");

test("parseWindows reads the list format and dedupes grouped sessions", () => {
  const rows = parseWindows(LS);
  expect(rows.length).toBe(4);
  expect(rows[0]).toEqual({
    id: "@0",
    name: "hut_sh_abc123",
    project: "term-hut",
    paneKey: "sh_abc123",
    dead: false,
    command: "claude",
    cwd: "/Users/h/repos/term.hut",
  });
  // A window whose shell exited is still listed for a beat — "listed" and
  // "alive" are different questions.
  expect(rows[1].dead).toBe(true);
  // Not ours: no pane key, and reconcile must leave it alone.
  expect(rows[2].paneKey).toBe(null);
  expect(rows[3].project).toBe("other");
  expect(rows[3].cwd).toBe("/tmp/it\thas\ttabs");
  expect(rows[3].command).toBe("nvim");
});

test("parseWindows still reads a listing from before the command column", () => {
  const rows = parseWindows("@0\thut_sh_abc123\tp\t0\t/x\ty");
  expect(rows[0].command).toBe(null);
  expect(rows[0].cwd).toBe("/x\ty");
});

test("parseWindows skips junk instead of failing the boot", () => {
  expect(parseWindows("")).toEqual([]);
  expect(parseWindows(null)).toEqual([]);
  expect(parseWindows("no server running on /tmp/tmux-501/hut")).toEqual([]);
  expect(parseWindows("garbage\n\n@7\thut_sh_a1b2c3\tp\t0\t/x").length).toBe(1);
  expect(parseWindows("@7\t\tp\t0\t/x")).toEqual([]); // a window with no name
});

test("parseWindowNames is the deduped name list", () => {
  expect(parseWindowNames(LS)).toEqual([
    "hut_sh_abc123", "hut_sh_def456", "zsh", "hut_sh_zzz999",
  ]);
  expect(parseWindowNames("")).toEqual([]); // no server: empty, rc 0
});

// --- Reconcile ---

test("panes with a live window attach; panes without one fall back to replay", () => {
  const r = reconcileShells(
    ["sh_abc123", "sh_def456"],
    ["hut_sh_abc123"],
  );
  expect(r.attach).toEqual(["sh_abc123"]);
  expect(r.replay).toEqual(["sh_def456"]);
  expect(r.orphans).toEqual([]);
});

test("our windows no pane wants are orphans", () => {
  const r = reconcileShells(["sh_abc123"], ["hut_sh_abc123", "hut_sh_zzz999"]);
  expect(r.orphans).toEqual(["hut_sh_zzz999"]);
});

/// Rule 1. A user can open their own window in a project session (attach
/// from a terminal, prefix-c). Collecting it would be us destroying state we
/// never created.
test("windows outside the hut_ namespace are never orphans", () => {
  const r = reconcileShells([], ["dev", "notes", "hut_sh_abc123"]);
  expect(r.orphans).toEqual(["hut_sh_abc123"]);
});

/// A window minted by an older version may not match today's key shape, but
/// it is still ours — and no future pane can ever claim it, so leaving it out
/// of the sweep leaks it permanently.
test("our windows with an unrecognisable key shape are still collected", () => {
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

// --- Rule 3: a remote host may be shared by several installs ---------------
//
// The local sweep is safe because a machine has exactly one term.hut on it.
// A remote one is not: two machines anchored to the same box each reconcile
// against their own localStorage, so machine A sees every one of machine B's
// windows as "ours, wanted by nobody". These pin that it can't happen.

const MINE = "k3f9x2m1p0qa";
const THEIRS = "z8w4v6n2r5tb";

test("a remote sweep never reaps another install's windows", () => {
  const wanted = ["sh_aaa111"]; // the only pane THIS machine has on the host
  const onHost = [
    `hut_${MINE}_sh_aaa111`, // ours, still wanted → attach
    `hut_${MINE}_sh_bbb222`, // ours, pane closed → orphan
    `hut_${THEIRS}_sh_ccc333`, // another machine's live shell → hands off
    `hut_${THEIRS}_sh_ddd444`,
    "dev", // the user's own window → hands off, as always
  ];
  const { attach, replay, orphans } = reconcileShells(wanted, onHost, MINE);
  expect(attach).toEqual(["sh_aaa111"]);
  expect(replay).toEqual([]);
  expect(orphans).toEqual([`hut_${MINE}_sh_bbb222`]);
});

test("a remote sweep leaves unscoped legacy names alone", () => {
  // On a remote host an unscoped `hut_sh_x` cannot be ours: this install has
  // only ever minted scoped names there. It is some other machine's, and
  // reaping it would be the same mistake one level down.
  const { orphans } = reconcileShells([], ["hut_sh_abc123"], MINE);
  expect(orphans).toEqual([]);
});

test("a remote pane with no window falls back to replay", () => {
  const { attach, replay } = reconcileShells(["sh_aaa111"], [`hut_${THEIRS}_sh_aaa111`], MINE);
  // Same pane key, different install — that window is not ours to attach to,
  // so this pane gets a fresh shell with its snapshot replayed above it.
  expect(attach).toEqual([]);
  expect(replay).toEqual(["sh_aaa111"]);
});

test("the local sweep is unchanged and ignores scoped names", () => {
  // No install id → the local host. Its own `hut_sh_x` reconciles exactly as
  // before, and a scoped name (which a local pane never mints) is invisible.
  const { attach, orphans } = reconcileShells(
    ["sh_aaa111"],
    ["hut_sh_aaa111", "hut_sh_bbb222", `hut_${MINE}_sh_ccc333`],
  );
  expect(attach).toEqual(["sh_aaa111"]);
  expect(orphans).toEqual(["hut_sh_bbb222"]);
});

test("parseWindows resolves pane keys under the same scoping", () => {
  const ls = `@0\thut_${MINE}_sh_abc123\tp\t0\t/x\n@1\thut_${THEIRS}_sh_def456\tp\t0\t/x`;
  const rows = parseWindows(ls, MINE);
  expect(rows[0].paneKey).toBe("sh_abc123");
  expect(rows[1].paneKey).toBe(null); // not ours
});

test("the local sweep spares scoped names — the localhost-over-SSH case", () => {
  // An anchor pointed at this same machine over SSH reaches the SAME tmux
  // server the local panes use, so its scoped windows are really in the
  // local window list. They are reconciled against that host's list, not
  // this one, so the local sweep must leave them exactly where they are.
  const { orphans } = reconcileShells([], [`hut_${MINE}_sh_ccc333`, "hut_sh_bbb222"]);
  expect(orphans).toEqual(["hut_sh_bbb222"]);
});

test("no sweep reaps the quick terminal's windows", () => {
  // No split tree persists them (the hotkey wants them), so to the pane-key
  // reconcile they look like orphans; collecting one would lose exactly the
  // shell the quick terminal exists to keep. Both shapes, on both sweeps —
  // a remote one turns up locally in the localhost-over-SSH case too.
  const quick = ["hut_quick_term_hut", `hut_${MINE}_quick_app`];
  expect(reconcileShells([], [...quick, "hut_sh_bbb222"]).orphans).toEqual(["hut_sh_bbb222"]);
  expect(reconcileShells([], quick, MINE).orphans).toEqual([]);
});
