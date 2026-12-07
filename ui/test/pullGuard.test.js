// The commit guard's decisions (pullGuard.js): when a branch counts as
// behind, what the modal says, and guardCommit's order of work — refetch a
// stale repo without letting a dead network stall the commit, and let the
// commit through whenever the standing can't be read.
import { describe, expect, test } from "bun:test";
import { guardCommit, guardCopy, guardState, incomingRows, within, FETCH_WAIT_MS, FRESH_MS } from "../src/pullGuard.js";

const branches = (cur) => ({ local: [{ name: "other", current: false, upstream: "origin/other", ahead: 0, behind: 9 }, { current: true, ...cur }], remote: [] });

describe("guardState", () => {
  test("behind its upstream", () => {
    expect(guardState(branches({ name: "main", upstream: "origin/main", ahead: 0, behind: 3 })))
      .toEqual({ branch: "main", upstream: "origin/main", ahead: 0, behind: 3 });
  });
  test("nothing to guard: in step, only ahead, no upstream, a gone one, detached", () => {
    expect(guardState(branches({ name: "main", upstream: "origin/main", ahead: 0, behind: 0 }))).toBe(null);
    expect(guardState(branches({ name: "main", upstream: "origin/main", ahead: 2, behind: 0 }))).toBe(null);
    expect(guardState(branches({ name: "main", upstream: null, ahead: null, behind: null }))).toBe(null);
    expect(guardState(branches({ name: "main", upstream: "origin/main", ahead: null, behind: null }))).toBe(null);
    expect(guardState({ local: [{ name: "x", current: false, upstream: "o/x", behind: 2 }] })).toBe(null);
    expect(guardState(null)).toBe(null);
  });
});

test("guardCopy names the branch, the count and the kind of merge", () => {
  const behind = guardCopy({ branch: "main", upstream: "origin/main", ahead: 0, behind: 1 });
  expect(behind.title).toBe("main is 1 commit behind origin/main");
  expect(behind.how).toContain("Fast-forwards");
  const diverged = guardCopy({ branch: "main", upstream: "origin/main", ahead: 2, behind: 3 });
  expect(diverged.title).toBe("main is 3 commits behind origin/main");
  expect(diverged.how).toContain("merge commit");
  expect(diverged.primary).toBe("Merge & commit");
});

test("incomingRows caps the list and counts the rest from behind", () => {
  const log = Array.from({ length: 5 }, (_, i) => ({ subject: `c${i}` }));
  expect(incomingRows(log, 12)).toEqual({ rows: log, more: 7 });
  expect(incomingRows(log.slice(0, 2), 2).more).toBe(0);
  expect(incomingRows(null, 4)).toEqual({ rows: [], more: 4 });
});

test("within settles with the fallback when the promise is late", async () => {
  expect(await within(new Promise(() => {}), 5, "late")).toBe("late");
  expect(await within(Promise.resolve("on time"), 50, "late")).toBe("on time");
});

describe("guardCommit", () => {
  const behind3 = branches({ name: "main", upstream: "origin/main", ahead: 0, behind: 3 });
  const rig = ({ br = behind3, fetchedAt = null, now = 1e9, fetchRepo, verdict = "cancel" } = {}) => {
    const calls = [];
    const shown = [];
    const args = {
      path: "/r",
      conn: null,
      now: () => now,
      fetchedAt: () => fetchedAt,
      fetchRepo: fetchRepo ?? ((p) => (calls.push(["fetch", p]), Promise.resolve(true))),
      invoke: async (cmd, a) => {
        calls.push([cmd, a]);
        if (cmd === "git_branches") {
          if (br instanceof Error) throw br;
          return br;
        }
        if (cmd === "git_log") return [{ shortHash: "abc1234", subject: "s", author: "a" }];
        return "ok";
      },
      show: async (state, log, { merge }) => {
        shown.push({ state, log });
        if (verdict === "merge") {
          await merge();
          return "commit";
        }
        return verdict;
      },
    };
    return { args, calls, shown };
  };

  test("a stale repo is fetched first, then the range is listed", async () => {
    const r = rig();
    expect(await guardCommit(r.args)).toBe("cancel");
    expect(r.calls.map((c) => c[0])).toEqual(["fetch", "git_branches", "git_log"]);
    expect(r.calls[2][1]).toMatchObject({ rev: "HEAD..@{u}", limit: 5 });
    expect(r.shown[0].state.behind).toBe(3);
  });

  test("a fresh fetch isn't redone", async () => {
    const r = rig({ fetchedAt: 1e9 - FRESH_MS + 1 });
    await guardCommit(r.args);
    expect(r.calls.map((c) => c[0])).toEqual(["git_branches", "git_log"]);
  });

  test("a fetch that hangs holds the commit FETCH_WAIT_MS at most", async () => {
    const r = rig({ br: branches({ name: "main", upstream: "origin/main", ahead: 0, behind: 0 }), fetchRepo: () => new Promise(() => {}) });
    const t0 = Date.now();
    const realTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms) => realTimeout(fn, ms === FETCH_WAIT_MS ? 1 : ms);
    try {
      expect(await guardCommit(r.args)).toBe("commit");
    } finally {
      globalThis.setTimeout = realTimeout;
    }
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  test("in step, or unreadable: straight through, no modal", async () => {
    const inStep = rig({ br: branches({ name: "main", upstream: "origin/main", ahead: 1, behind: 0 }) });
    expect(await guardCommit(inStep.args)).toBe("commit");
    const broken = rig({ br: new Error("not a git repository") });
    expect(await guardCommit(broken.args)).toBe("commit");
    expect(inStep.shown.length + broken.shown.length).toBe(0);
  });

  test("merge asks git_pull for a merge only when diverged", async () => {
    const ff = rig({ verdict: "merge" });
    await guardCommit(ff.args);
    expect(ff.calls.find((c) => c[0] === "git_pull")[1]).toMatchObject({ path: "/r", merge: false });
    const div = rig({ verdict: "merge", br: branches({ name: "main", upstream: "origin/main", ahead: 2, behind: 1 }) });
    await guardCommit(div.args);
    expect(div.calls.find((c) => c[0] === "git_pull")[1]).toMatchObject({ merge: true });
  });
});
