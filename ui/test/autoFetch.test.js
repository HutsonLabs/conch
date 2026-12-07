// Background fetching (autoFetch.js): which repos a pass visits, when one is
// due, and the fetcher's promises — one pass at a time, one fetch per repo at
// a time, quiet failures, and "not a repo" remembered rather than re-asked.
import { describe, expect, test } from "bun:test";
import { createAutoFetcher, fetchTargets, isDue, neverFetches, repoKey, NOT_A_REPO_MS } from "../src/autoFetch.js";

const box = { user: "me", host: "box", port: 22 };

describe("fetchTargets", () => {
  test("one per host and path, in anchor order", () => {
    const got = fetchTargets([
      { path: "/a" },
      { path: "/b" },
      { path: "/a", connection: null },
      { path: "/a", connection: box },
      { path: "/a", connection: { ...box } },
      { path: "" },
    ]);
    expect(got.map((t) => t.key)).toEqual(["local|/a", "local|/b", "me@box:22|/a"]);
  });

  test("a remote project whose host isn't up is left out", () => {
    const got = fetchTargets([{ path: "/a" }, { path: "/r", connection: box }], () => false);
    expect(got.map((t) => t.path)).toEqual(["/a"]);
  });

  test("the key spells a conn's defaults like anchors.js connKey", () => {
    expect(repoKey("/r", { host: "h" })).toBe("@h:0|/r");
  });
});

test("isDue: none yet, then once the interval has passed", () => {
  expect(isDue(null, 0, 5)).toBe(true);
  expect(isDue(0, 4 * 60_000, 5)).toBe(false);
  expect(isDue(0, 5 * 60_000, 5)).toBe(true);
  expect(isDue(0, 60_000, "garbage")).toBe(false); // falls back to 5
});

test("neverFetches knows git's no-repo and no-remote answers", () => {
  expect(neverFetches("fatal: not a git repository (or any of the parent directories): .git")).toBe(true);
  expect(neverFetches("fatal: No remote repository specified.")).toBe(true);
  expect(neverFetches("fatal: unable to access 'https://x/': Could not resolve host")).toBe(false);
});

function rig(targets, answer = () => null) {
  let t = 1000;
  const calls = [];
  const logs = [];
  const pokes = [];
  const pending = [];
  const f = createAutoFetcher({
    invoke: (cmd, args) => {
      calls.push(args.path);
      const a = answer(args);
      if (a === "hold") return new Promise((r) => pending.push(r));
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
    },
    targets: () => targets,
    now: () => t,
    log: (l) => logs.push(l),
    poke: (p) => pokes.push(p.path),
  });
  return { f, calls, logs, pokes, pending, tick: (ms) => (t += ms) };
}

describe("createAutoFetcher", () => {
  const two = fetchTargets([{ path: "/a" }, { path: "/b" }]);

  test("a pass fetches each repo in turn and pokes each one that landed", async () => {
    const r = rig(two, ({ path }) => (path === "/b" ? new Error("offline") : null));
    await r.f.pass();
    expect(r.calls).toEqual(["/a", "/b"]);
    expect(r.pokes).toEqual(["/a"]);
    expect(r.f.fetchedAt("/a")).toBe(1000);
    expect(r.f.fetchedAt("/b")).toBe(null);
  });

  test("passes never overlap, and fetches run one at a time", async () => {
    const r = rig(two, () => "hold");
    const p1 = r.f.pass();
    expect(r.f.pass()).toBe(p1);
    await Promise.resolve();
    expect(r.calls).toEqual(["/a"]);
    r.pending.shift()();
    await new Promise((res) => setTimeout(res, 0));
    expect(r.calls).toEqual(["/a", "/b"]);
    r.pending.shift()();
    await p1;
    await new Promise((res) => setTimeout(res, 0));
    expect(r.f.running()).toBe(false);
  });

  test("a fetch already running for a repo is joined", async () => {
    const r = rig(two, () => "hold");
    const a = r.f.fetchRepo("/a");
    expect(r.f.fetchRepo("/a")).toBe(a);
    r.pending.shift()(null);
    expect(await a).toBe(true);
    expect(r.calls).toEqual(["/a"]);
  });

  test("a repeated failure is logged once; a different one again", async () => {
    let msg = "offline";
    const r = rig(fetchTargets([{ path: "/a" }]), () => new Error(msg));
    await r.f.pass();
    await r.f.pass();
    msg = "auth failed";
    await r.f.pass();
    expect(r.logs.length).toBe(2);
    expect(r.logs[1]).toContain("auth failed");
  });

  test("not a repo is skipped until NOT_A_REPO_MS has passed, and never logged", async () => {
    const r = rig(fetchTargets([{ path: "/x" }]), () => new Error("fatal: not a git repository"));
    await r.f.pass();
    await r.f.pass();
    expect(r.calls).toEqual(["/x"]);
    r.tick(NOT_A_REPO_MS);
    await r.f.pass();
    expect(r.calls).toEqual(["/x", "/x"]);
    expect(r.logs).toEqual([]);
  });

  test("turning off mid-pass stops before the next repo", async () => {
    const r = rig(two);
    let on = true;
    const p = r.f.pass(() => on);
    on = false;
    await p;
    expect(r.calls).toEqual(["/a"]);
  });
});
