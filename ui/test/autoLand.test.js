// Auto-land (autoLand.js): which paths are landing workspaces, when an agent
// counts as gone idle, one land per busy → idle transition, the toasts, and
// the breadcrumb's "land onto" menu.
import { describe, expect, test } from "bun:test";
import {
  agentPhase, cardPhase, idleTransitions, landLabel, landToast, landerNote, targetRows, workspaceOf,
} from "../src/autoLand.js";
import { DEFAULTS } from "../src/settings.js";

describe("workspaceOf", () => {
  test("a dir under .worktrees/, at its root or deeper", () => {
    const want = { root: "/r/app/.worktrees/fix-1", repo: "/r/app", slug: "fix-1" };
    expect(workspaceOf("/r/app/.worktrees/fix-1")).toEqual(want);
    expect(workspaceOf("/r/app/.worktrees/fix-1/")).toEqual(want);
    expect(workspaceOf("/r/app/.worktrees/fix-1/src/deep")).toEqual(want);
  });

  test("anything else is not one", () => {
    expect(workspaceOf("/r/app")).toBe(null);
    expect(workspaceOf("/r/app/.worktrees")).toBe(null);
    expect(workspaceOf("/r/app/.claude/worktrees/x")).toBe(null);
    expect(workspaceOf("")).toBe(null);
    expect(workspaceOf(null)).toBe(null);
  });
});

describe("phases", () => {
  test("a card: working or waiting is busy, finished or idle is idle", () => {
    expect(cardPhase("working")).toBe("busy");
    expect(cardPhase("waiting")).toBe("busy");
    expect(cardPhase("done")).toBe("idle");
    expect(cardPhase("idle")).toBe("idle");
    expect(cardPhase("error")).toBe(null);
  });

  test("a detached agent: mid-turn is busy, between turns is idle", () => {
    expect(agentPhase({ live: true, midTurn: true, turns: 0 })).toBe("busy");
    expect(agentPhase({ live: true, midTurn: false, turns: 1 })).toBe("idle");
    expect(agentPhase({ live: false, midTurn: false, turns: 2 })).toBe("idle");
    // Nothing finished yet, died mid-turn, or an older backend: neither.
    expect(agentPhase({ live: true, midTurn: false, turns: 0 })).toBe(null);
    expect(agentPhase({ live: false, midTurn: true, turns: 1 })).toBe(null);
    expect(agentPhase({ live: true })).toBe(null);
  });
});

describe("idleTransitions", () => {
  const ws = "/r/app/.worktrees/w";
  const e = (key, phase, cwd = ws, connKey = "") => ({ key, phase, cwd, conn: null, connKey });

  test("lands on busy → idle only, once per transition", () => {
    let prev = new Map();
    let r = idleTransitions(prev, [e("a", "busy")]);
    expect(r.land).toEqual([]);
    r = idleTransitions(r.next, [e("a", "busy")]);
    expect(r.land).toEqual([]);
    r = idleTransitions(r.next, [e("a", "idle")]);
    expect(r.land.map((x) => x.workspace.root)).toEqual([ws]);
    // Still idle: no second land.
    r = idleTransitions(r.next, [e("a", "idle")]);
    expect(r.land).toEqual([]);
    // Another turn, another land.
    r = idleTransitions(r.next, [e("a", "busy")]);
    r = idleTransitions(r.next, [e("a", "idle")]);
    expect(r.land.length).toBe(1);
  });

  test("never on a first sighting, never mid-turn, never outside a workspace", () => {
    expect(idleTransitions(new Map(), [e("a", "idle")]).land).toEqual([]);
    expect(idleTransitions(new Map([["a", "busy"]]), [e("a", "busy")]).land).toEqual([]);
    expect(idleTransitions(new Map([["a", "busy"]]), [e("a", "idle", "/r/app")]).land).toEqual([]);
    // An error in between forgets nothing but lands nothing.
    expect(idleTransitions(new Map([["a", "busy"]]), [e("a", null)]).land).toEqual([]);
  });

  test("one land per workspace per host", () => {
    const prev = new Map([["a", "busy"], ["b", "busy"], ["c", "busy"]]);
    const r = idleTransitions(prev, [e("a", "idle"), e("b", "idle", `${ws}/src`), e("c", "idle", ws, "box")]);
    expect(r.land.map((x) => `${x.connKey}|${x.key}`)).toEqual(["|a", "box|c"]);
  });
});

describe("landToast", () => {
  const base = { workspace: "w", target: "main", root: "/r/.worktrees/w", changes: [] };

  test("landed names the workspace and the target", () => {
    expect(landToast({ ...base, outcome: "landed" })).toEqual({ text: "landed w → main", tone: "ok" });
  });

  test("a conflict lists the changes and says where to resolve them", () => {
    const t = landToast({
      ...base, outcome: "conflict",
      changes: [{ change: "kxryzmorabcd", subject: "fix: parser", paths: ["a.txt"] }],
    });
    expect(t.tone).toBe("err");
    expect(t.text).toContain("1 change conflict: kxryzmor fix: parser (a.txt)");
    expect(t.text).toContain("Resolve them in /r/.worktrees/w");
  });

  test("a missing bookmark points at the breadcrumb", () => {
    const t = landToast({ ...base, target: "gone", outcome: "missingBookmark" });
    expect(t.tone).toBe("err");
    expect(t.text).toContain("gone is not a local bookmark");
  });

  test("nothing to land is quiet unless asked", () => {
    expect(landToast({ ...base, outcome: "nothing" })).toBe(null);
    expect(landToast({ ...base, outcome: "pending" })).toBe(null);
    expect(landToast({ ...base, outcome: "nothing" }, { manual: true }).tone).toBe("info");
    expect(landToast(null)).toBe(null);
  });
});

describe("the land menu", () => {
  const info = { workspace: "w", target: "feat", integration: "main", bookmarks: ["feat", "main"], missing: false };

  test("every bookmark, the target checked, the integration branch marked", () => {
    expect(targetRows(info)).toEqual([
      { name: "feat", checked: true, integration: false, missing: false },
      { name: "main", checked: false, integration: true, missing: false },
    ]);
    expect(landLabel(info)).toBe("→ feat");
  });

  test("a missing target is listed and flagged", () => {
    const gone = { ...info, target: "gone", missing: true };
    expect(targetRows(gone)[0]).toEqual({ name: "gone", checked: true, integration: false, missing: true });
    expect(landLabel(gone)).toBe("→ gone (missing)");
    expect(targetRows(null)).toEqual([]);
    expect(landLabel(null)).toBe("");
  });

  test("the note says who lands it", () => {
    expect(landerNote(info, false)).toContain("Land now");
    expect(landerNote({ ...info, kitHooks: true }, true)).toContain("kit's Claude hooks");
    expect(landerNote({ ...info, kit: true }, true)).toContain("kit merge");
  });

  test("auto-land is on by default", () => {
    expect(DEFAULTS.autoLand).toBe(true);
  });
});
