// kit (kit.js): the settings switch's states, the ops-managed lock, kit
// status as the titlebar dot and the worktree rows, the jj offer, and the
// polling delay. The fixtures are kit's own JSON shapes (kit/README.md).
import { describe, expect, test } from "bun:test";
import {
  KIT_CHANGES, adoptMessage, adoptOffer, enabledAfter, installConfirm, JJ_CHANGE, jjLine, kitActive, kitInstalled,
  kitToggleIntent, kitToggleView, kitWorktreeBadge, opsManaged, pollDelay, rememberView, statusView,
  verifyDot, versionLine, worktreeBadge,
} from "../src/kit.js";
import { DEFAULTS } from "../src/settings.js";

const info = (profiles = [], extra = {}) => ({
  path: "/Applications/term.hut.app/Contents/MacOS/kit",
  version: "26.12.11",
  installed: { profiles, updated: profiles.length ? "2026-12-13T10:00:00-0600" : null },
  error: null,
  ...extra,
});

const STATUS = {
  name: "term.hut",
  root: "/r/term.hut",
  integration: "main",
  jj: true,
  main: { branch: "main", sha: "d39370d3aa", verify: "green", verify_sha: "d39370d3aa", current: true, failed: [] },
  trace: "http://127.0.0.1:12049/",
  worktrees: [
    { name: "agent-a", path: "/r/term.hut/.worktrees/agent-a", kind: "jj", branch: null, target: "main", pending: 2,
      behind: 3, state: "ahead", dirty: true, conflicted: false, activity: "working", prunable: false },
    { name: "agent-b", path: "/r/term.hut/.worktrees/agent-b/", kind: "git", branch: "worktree-b", target: "release",
      pending: 0, behind: 0, state: "empty", dirty: false, conflicted: true, activity: null, prunable: false },
    { name: "gone", path: "/r/term.hut/.worktrees/gone", kind: "jj", target: "main", prunable: true },
  ],
};

describe("the kitEnabled setting", () => {
  test("is off by default", () => {
    expect(DEFAULTS.kitEnabled).toBe(false);
  });
});

describe("kitToggleView: the switch's state machine", () => {
  test("loading: the setting's word, locked until kit answers", () => {
    expect(kitToggleView({ info: null, enabled: true })).toMatchObject({ checked: true, disabled: true });
  });

  test("nothing installed: off, free to turn on", () => {
    const v = kitToggleView({ info: info(), enabled: false });
    expect(v).toMatchObject({ checked: false, disabled: false, managed: null, tone: "" });
    expect(kitToggleIntent(v, true)).toBe("confirm");
    expect(kitToggleIntent(v, false)).toBe(null);
  });

  test("generic installed: on, and off uninstalls", () => {
    const v = kitToggleView({ info: info(["generic"]), enabled: true });
    expect(v).toMatchObject({ checked: true, disabled: false });
    expect(v.status).toContain("2026-12-13");
    expect(kitToggleIntent(v, false)).toBe("uninstall");
    expect(kitToggleIntent(v, true)).toBe(null);
  });

  test("installed.json wins over the setting both ways", () => {
    // Installed by hand (kit install --profile generic): shows on.
    expect(kitToggleView({ info: info(["generic"]), enabled: false }).checked).toBe(true);
    // On here, but removed outside the app: off, with a warning.
    const gone = kitToggleView({ info: info(), enabled: true });
    expect(gone).toMatchObject({ checked: false, tone: "warn" });
    expect(kitToggleIntent(gone, true)).toBe("confirm");
  });

  test("ops listed: managed by the owner's install, locked, never uninstalled", () => {
    for (const profiles of [["ops"], ["generic", "ops"]]) {
      for (const enabled of [true, false]) {
        const v = kitToggleView({ info: info(profiles), enabled });
        expect(v).toMatchObject({ checked: true, disabled: true, managed: "ops" });
        expect(v.status).toContain("your own kit install");
        expect(kitToggleIntent(v, false)).toBe(null);
        expect(kitToggleIntent(v, true)).toBe(null);
      }
    }
    // Even with an error from an earlier run, still locked.
    expect(kitToggleView({ info: info(["ops"]), enabled: false, error: "x" }).disabled).toBe(true);
  });

  test("no kit in this build: off and locked", () => {
    const v = kitToggleView({ info: { path: null, installed: { profiles: [] }, error: "no kit" }, enabled: true });
    expect(v).toMatchObject({ checked: false, disabled: true });
    expect(kitToggleIntent(v, true)).toBe(null);
  });

  test("busy: locked, showing where it is going", () => {
    expect(kitToggleView({ info: info(), enabled: false, busy: "install" })).toMatchObject({
      checked: true, disabled: true, status: "Installing kit…",
    });
    expect(kitToggleView({ info: info(["generic"]), enabled: true, busy: "uninstall" })).toMatchObject({
      checked: false, disabled: true, status: "Removing kit…",
    });
  });

  test("a failed run says why and stays where installed.json is", () => {
    const v = kitToggleView({ info: info(), enabled: false, error: "kit: git not found" });
    expect(v).toMatchObject({ checked: false, disabled: false, tone: "err", status: "kit: git not found" });
  });

  test("the setting follows a run only when it worked", () => {
    expect(enabledAfter("install", true, false)).toBe(true);
    expect(enabledAfter("uninstall", true, true)).toBe(false);
    expect(enabledAfter("install", false, false)).toBe(false);
    expect(enabledAfter("uninstall", false, true)).toBe(true);
  });

  test("the confirmation names every change", () => {
    const c = installConfirm();
    for (const what of ["~/.claude/settings.json", "jj config", "skills", "merge drivers", "reap"]) {
      expect(c.body).toContain(what);
    }
    expect(KIT_CHANGES.every((x) => c.body.includes(x))).toBe(true);
  });

  test("the confirmation names jj only where it is missing", () => {
    for (const i of [null, info(), info([], { jj: true })]) {
      expect(installConfirm(i).body).not.toContain(JJ_CHANGE);
      expect(installConfirm(i).confirmLabel).toBe("Install kit");
    }
    const c = installConfirm(info([], { jj: false }));
    expect(c.body).toContain(JJ_CHANGE);
    expect(c.body).toContain("jj stays");
    expect(c.confirmLabel).toBe("Install kit and jj");
  });

  test("jj missing where kit is installed: why, and a button", () => {
    expect(jjLine({ info: null })).toBe(null);
    expect(jjLine({ info: info(["generic"]) })).toBe(null);
    expect(jjLine({ info: info(["generic"], { jj: true }) })).toBe(null);
    expect(jjLine({ info: info([], { jj: false }) })).toBe(null); // the switch installs it
    expect(jjLine({ info: info(["ops"], { jj: false }) })).toMatchObject({ tone: "warn", button: true });
    const failed = info(["generic"], { jj: false, jj_error: "offline" });
    expect(jjLine({ info: failed })).toEqual({ text: "jj wasn't installed: offline", tone: "err", button: true });
    expect(jjLine({ info: failed, error: "HTTP 403" }).text).toContain("HTTP 403");
    expect(jjLine({ info: failed, busy: true })).toMatchObject({ text: "Installing jj…", button: false });
  });

  test("the version line", () => {
    expect(versionLine(info())).toBe("kit 26.12.11");
    expect(versionLine({ path: null, error: "no kit" })).toBe("No kit: no kit");
    expect(versionLine(info([], { version: null, error: "exit 1" }))).toBe("kit (version unknown: exit 1)");
    expect(versionLine(null)).toBe("");
  });
});

describe("whether the project surfaces are on", () => {
  test("enabled here, or installed any way, with a kit to run", () => {
    expect(kitActive({ info: info(), enabled: false })).toBe(false);
    expect(kitActive({ info: info(), enabled: true })).toBe(true);
    expect(kitActive({ info: info(["ops"]), enabled: false })).toBe(true);
    expect(kitActive({ info: { path: null, installed: { profiles: ["generic"] } }, enabled: true })).toBe(false);
    expect(kitActive({ info: null, enabled: true })).toBe(false);
    expect(opsManaged(info(["generic", "ops"]))).toBe(true);
    expect(kitInstalled(info(["generic"]))).toBe(true);
  });
});

describe("kit status → view models", () => {
  test("green main", () => {
    expect(verifyDot(STATUS)).toEqual({ tone: "green", title: "main is green (kit verify @ d39370d3)" });
  });

  test("red main names the failed checks", () => {
    const s = { ...STATUS, main: { ...STATUS.main, verify: "red", failed: ["cargo test", "clippy"] } };
    expect(verifyDot(s)).toEqual({ tone: "red", title: "main is red: cargo test, clippy (@ d39370d3)" });
  });

  test("a verify behind main's tip is stale", () => {
    const s = { ...STATUS, main: { ...STATUS.main, sha: "ffff0000aa", current: false } };
    const d = verifyDot(s);
    expect(d.tone).toBe("stale");
    expect(d.title).toContain("not main's tip ffff0000");
  });

  test("running, never, missing and errors", () => {
    expect(verifyDot({ ...STATUS, main: { ...STATUS.main, verify: "running" } }).tone).toBe("running");
    expect(verifyDot({ ...STATUS, main: { ...STATUS.main, verify: "never" } })).toBe(null);
    expect(verifyDot({ root: "/x", error: "not a git checkout" })).toBe(null);
    expect(verifyDot(null)).toBe(null);
    expect(verifyDot({ ...STATUS, main: { ...STATUS.main, verify: "red", failed: null } }).title).toBe(
      "main is red (@ d39370d3)",
    );
  });

  test("worktree badges: target, behind, edited or conflicted", () => {
    expect(worktreeBadge(STATUS.worktrees[0])).toEqual({
      text: "→ main ↓3 edited",
      title: "agent-a (jj): lands on main, 2 unlanded changes, 3 commits behind, uncommitted edits, agent working",
      warn: false,
    });
    expect(worktreeBadge(STATUS.worktrees[1])).toMatchObject({ text: "→ release conflict", warn: true });
    expect(worktreeBadge({ name: "x" })).toEqual({ text: "", title: "x: nothing pending", warn: false });
  });

  test("statusView keys worktrees by path, drops prunable ones, keeps http trace only", () => {
    const v = statusView(STATUS);
    expect(v.root).toBe("/r/term.hut");
    expect(v.dot.tone).toBe("green");
    expect(v.trace).toBe("http://127.0.0.1:12049/");
    expect([...v.worktrees.keys()]).toEqual(["/r/term.hut/.worktrees/agent-a", "/r/term.hut/.worktrees/agent-b"]);
    expect(statusView({ ...STATUS, trace: "file:///etc/passwd" }).trace).toBe(null);
    expect(statusView({ ...STATUS, trace: null }).trace).toBe(null);
    const err = statusView({ root: "/x", error: "not a git checkout" });
    expect(err).toMatchObject({ root: "/x", dot: null, trace: null, jj: null });
    expect(err.worktrees.size).toBe(0);
  });

  test("the project menu reads badges from the last view of each repo", () => {
    rememberView(statusView(STATUS));
    expect(kitWorktreeBadge("/r/term.hut/.worktrees/agent-a/").text).toBe("→ main ↓3 edited");
    expect(kitWorktreeBadge("/r/other/.worktrees/x")).toBe(null);
    expect(kitWorktreeBadge(null)).toBe(null);
  });
});

describe("the jj offer", () => {
  const plain = { ...STATUS, jj: false };
  const base = { active: true, conn: null, path: "/r/term.hut", status: plain, asked: {} };

  test("a plain git repo's main checkout, kit on, local, not asked yet", () => {
    expect(adoptOffer(base)).toEqual({
      root: "/r/term.hut",
      text: "term.hut is plain git. Use jj (Jujutsu) for it, through kit?",
    });
    expect(adoptOffer({ ...base, path: "/r/term.hut/" }).root).toBe("/r/term.hut");
  });

  test("not offered otherwise", () => {
    expect(adoptOffer({ ...base, active: false })).toBe(null);
    expect(adoptOffer({ ...base, conn: { host: "h" } })).toBe(null);
    expect(adoptOffer({ ...base, status: STATUS })).toBe(null); // already jj
    expect(adoptOffer({ ...base, path: "/r/term.hut/.worktrees/agent-a" })).toBe(null); // a worktree
    expect(adoptOffer({ ...base, status: { root: "/r/term.hut", error: "not a git checkout" } })).toBe(null);
    expect(adoptOffer({ ...base, status: null })).toBe(null);
    for (const answer of ["offered", "dismissed", "adopted"]) {
      expect(adoptOffer({ ...base, asked: { "/r/term.hut": answer } })).toBe(null);
    }
  });

  test("adopt results, skip reasons in words", () => {
    expect(adoptMessage({ repo: "/r", status: "adopted", reason: null, detail: "trunk() = main" })).toEqual({
      tone: "ok", text: "Using jj now (trunk() = main)", remember: true,
    });
    expect(adoptMessage({ repo: "/r", status: "already", detail: "trunk() = main" }).remember).toBe(true);
    const nojj = adoptMessage({ repo: "/r", status: "skipped", reason: "no-jj", detail: "jj is not installed" });
    expect(nojj).toEqual({ tone: "warn", text: "Not switched to jj: jj isn't installed (brew install jj)", remember: false });
    expect(adoptMessage({ status: "skipped", reason: "mid-rebase" }).text).toContain("rebase is in progress");
    expect(adoptMessage({ status: "skipped", reason: "mid-merge" }).remember).toBe(false);
    expect(adoptMessage({ status: "skipped", reason: "not-a-repo" }).remember).toBe(true);
    expect(adoptMessage({ status: "skipped", reason: "new-reason", detail: "kit's words" }).text).toBe(
      "Not switched to jj: kit's words",
    );
    expect(adoptMessage(null).tone).toBe("err");
  });
});

describe("pollDelay", () => {
  test("never run: just the settle", () => {
    expect(pollDelay({ lastRun: null, now: 1000 })).toBe(1500);
  });
  test("runs stay a floor apart, events settle", () => {
    expect(pollDelay({ lastRun: 0, now: 1000 })).toBe(14000);
    expect(pollDelay({ lastRun: 0, now: 60000 })).toBe(1500);
    expect(pollDelay({ lastRun: 0, now: 5000, settle: 100, floor: 1000 })).toBe(100);
  });
});
