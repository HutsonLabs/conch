// Pins ui/src/lspAutoInstall.js: which language servers a workspace's files
// imply, which of those need installing, the queue reducer that walks the
// installs one at a time, the words and fraction the titlebar bar shows,
// and the per-session memo / per-server outcome record that keeps a
// workspace from being scanned twice and a failed install from being
// retried until the next launch.
import { test, expect } from "bun:test";
import { SERVERS, BREW_INSTALL, installPlan, installCommand } from "../src/lspStatus.js";
import {
  serversForWorkspace,
  planInstalls,
  unattended,
  EMPTY,
  nextQueue,
  currentStep,
  progressLabel,
  summary,
  summaryToast,
  workspaceKey,
  createMemo,
  skipSet,
  recordOutcomes,
  markHandling,
  clearHandling,
  hintFor,
  markHintShown,
} from "../src/lspAutoInstall.js";

const by = (id) => SERVERS.find((s) => s.id === id);
const PY = by("python");
const RUST = by("rust");
const GO = by("go");
const TS = by("ts");
const CPP = by("cpp");

const have = (...names) => (n) => names.includes(n);
const ids = (list) => list.map((s) => s.id);

// --- serversForWorkspace ----------------------------------------------------

test("serversForWorkspace: one server per language, most files first, unknown extensions ignored", () => {
  const exts = { py: 12, rs: 40, pyi: 1, md: 100, xyz: 3, Makefile: 1 };
  expect(ids(serversForWorkspace(exts))).toEqual(["rust", "python"]);
});

test("serversForWorkspace: a server's extensions pool into one count", () => {
  // ts + js + mjs all belong to typescript-language-server: 2 + 5 + 1 = 8,
  // which outranks the 6 Go files.
  const exts = { ts: 2, js: 5, mjs: 1, go: 6 };
  expect(ids(serversForWorkspace(exts))).toEqual(["ts", "go"]);
});

test("serversForWorkspace: ties keep the table's order, and nothing in means nothing out", () => {
  expect(ids(serversForWorkspace({ go: 3, rs: 3 }))).toEqual(["rust", "go"]);
  expect(serversForWorkspace({})).toEqual([]);
  expect(serversForWorkspace(null)).toEqual([]);
  expect(serversForWorkspace({ py: 0, rs: 0 })).toEqual([]);
});

// --- planInstalls -----------------------------------------------------------

test("planInstalls: only servers that are missing AND have a plan make the queue", () => {
  const needed = [RUST, PY, TS];
  // rust-analyzer is there; ts runs through bun x (no plan); pyright is missing.
  const plan = planInstalls(needed, have("rust-analyzer", "bun"), { hasBrew: true, hasBun: true });
  expect(plan).toEqual([{ server: PY, command: "brew install pyright" }]);
});

test("planInstalls: the brew/bun policy is lspStatus.js's, not a copy", () => {
  // bun present, no brew: pyright goes in through bun's global install.
  const [step] = planInstalls([PY], have("bun"), { hasBrew: false, hasBun: true });
  expect(step.command).toBe(installCommand(installPlan(PY, { hasBrew: false, hasBun: true })));
});

test("planInstalls: nothing that needs a person is run unattended", () => {
  // The Homebrew installer stops at a sudo prompt nobody is there to
  // answer: a plan that starts with it is left to the hint bar.
  expect(unattended([BREW_INSTALL, "brew install pyright"])).toBe(false);
  // A toolchain server on a Mac means xcode-select's GUI dialog. Also not
  // ours to pop.
  expect(planInstalls([CPP], have(), { hasBrew: true, hasBun: true, mac: true })).toEqual([]);
  // Off a Mac it's a download, which is.
  expect(planInstalls([CPP], have(), { hasBrew: true, hasBun: true, mac: false })).toEqual([
    { server: CPP, command: installCommand(installPlan(CPP, { hasBrew: true, hasBun: true, mac: false })) },
  ]);
  // No brew and no bun is no longer a dead end: bun's installer and the
  // package, unattended, on a Linux host or a brew-less Mac alike.
  for (const mac of [true, false]) {
    const [step] = planInstalls([PY], have(), { hasBrew: false, hasBun: false, mac });
    expect(step.command).toMatch(/bun install -g pyright'$/);
    const [rs] = planInstalls([RUST], have(), { hasBrew: false, hasBun: false, mac });
    expect(rs.command).toMatch(/rustup component add rust-analyzer/);
  }
  // With brew, brew.
  expect(planInstalls([PY], have(), { hasBrew: true, hasBun: false })).toEqual([
    { server: PY, command: "brew install pyright" },
  ]);
});

test("planInstalls: declined and failed servers are left alone", () => {
  const plan = planInstalls([PY, GO], have(), { hasBrew: true, hasBun: false },
    { skip: new Set(["python"]) });
  expect(plan).toEqual([{ server: GO, command: "brew install gopls" }]);
});

// --- the queue reducer ------------------------------------------------------

const items2 = [{ server: PY, command: "brew install pyright" }, { server: GO, command: "brew install gopls" }];
const started = () => nextQueue(EMPTY, { type: "start", items: items2, run: "r1" });

test("reducer: start opens the first step with an id per step", () => {
  const s = started();
  expect(s.phase).toBe("running");
  expect(s.index).toBe(0);
  expect(s.items.map((i) => i.id)).toEqual(["r1:python", "r1:go"]);
  expect(currentStep(s)).toMatchObject({ id: "r1:python", server: PY });
  expect(s.line).toBeNull();
  expect(s.outcomes).toEqual({});
});

test("reducer: an empty start is finished at once", () => {
  const s = nextQueue(EMPTY, { type: "start", items: [], run: "r1" });
  expect(s.phase).toBe("finished");
  expect(currentStep(s)).toBeNull();
});

test("reducer: output lines belong to the current step only", () => {
  let s = started();
  s = nextQueue(s, { type: "line", id: "r1:python", line: "Downloading…" });
  expect(s.line).toBe("Downloading…");
  s = nextQueue(s, { type: "line", id: "r1:go", line: "not mine" });
  expect(s.line).toBe("Downloading…");
});

test("reducer: done advances, and a step whose binary never appeared is 'missing', not installed", () => {
  let s = started();
  s = nextQueue(s, { type: "line", id: "r1:python", line: "Pouring…" });
  s = nextQueue(s, { type: "done", id: "r1:python", found: true });
  expect(s.outcomes.python).toEqual({ result: "installed" });
  expect(s.index).toBe(1);
  expect(s.line).toBeNull();
  expect(s.phase).toBe("running");
  s = nextQueue(s, { type: "done", id: "r1:go", found: false });
  expect(s.outcomes.go.result).toBe("missing");
  expect(s.outcomes.go.detail).toMatch(/gopls/);
  expect(s.phase).toBe("finished");
});

test("reducer: failed keeps the exit code and the last line as the reason", () => {
  let s = started();
  s = nextQueue(s, { type: "line", id: "r1:python", line: "Error: No formulae found" });
  s = nextQueue(s, { type: "failed", id: "r1:python", code: 1, detail: null });
  expect(s.outcomes.python).toEqual({ result: "failed", code: 1, detail: "Error: No formulae found" });
  expect(s.index).toBe(1);
  // A reason from the backend outranks the last line.
  s = nextQueue(s, { type: "failed", id: "r1:go", code: 2, detail: "spawn failed" });
  expect(s.outcomes.go).toEqual({ result: "failed", code: 2, detail: "spawn failed" });
  expect(s.phase).toBe("finished");
});

test("reducer: cancel mid-queue cancels the current step and skips the rest", () => {
  const three = [...items2, { server: RUST, command: "brew install rust-analyzer" }];
  let s = nextQueue(EMPTY, { type: "start", items: three, run: "r2" });
  s = nextQueue(s, { type: "done", id: "r2:python", found: true });
  s = nextQueue(s, { type: "cancel" });
  expect(s.phase).toBe("finished");
  expect(s.cancelled).toBe(true);
  expect(s.outcomes).toEqual({
    python: { result: "installed" },
    go: { result: "cancelled" },
    rust: { result: "skipped" },
  });
  // The backend's own "failed" for the killed step arrives later; it changes nothing.
  const after = nextQueue(s, { type: "failed", id: "r2:go", code: 143, detail: "cancelled" });
  expect(after).toEqual(s);
});

test("reducer: skip moves past the current step without an install", () => {
  let s = started();
  s = nextQueue(s, { type: "skip", id: "r1:python" });
  expect(s.outcomes.python).toEqual({ result: "skipped" });
  expect(currentStep(s).id).toBe("r1:go");
});

test("reducer: events for a step that isn't current, or when idle, are no-ops", () => {
  expect(nextQueue(EMPTY, { type: "done", id: "x", found: true })).toBe(EMPTY);
  expect(nextQueue(EMPTY, null)).toBe(EMPTY);
  const s = started();
  expect(nextQueue(s, { type: "done", id: "r1:go", found: true })).toBe(s);
});

// --- progressLabel ----------------------------------------------------------

test("progressLabel: which step of how many, the last line, and servers-done over total", () => {
  const three = [...items2, { server: RUST, command: "brew install rust-analyzer" }];
  let s = nextQueue(EMPTY, { type: "start", items: three, run: "r3" });
  s = nextQueue(s, { type: "done", id: "r3:python", found: true });
  s = nextQueue(s, { type: "line", id: "r3:go", line: "  Downloading…  " });
  const p = progressLabel(s);
  expect(p.text).toBe("Installing gopls (2 of 3) · Downloading…");
  expect(p.fraction).toBeCloseTo(1 / 3);
  expect(p.indeterminate).toBe(true);
  expect(p.hidden).toBe(false);
});

test("progressLabel: no line yet, a long line is cut short, idle is hidden, finished is full", () => {
  let s = started();
  expect(progressLabel(s).text).toBe("Installing pyright (1 of 2)");
  s = nextQueue(s, { type: "line", id: "r1:python", line: "x".repeat(200) });
  const text = progressLabel(s).text;
  expect(text.length).toBeLessThan(90);
  expect(text.endsWith("…")).toBe(true);
  expect(progressLabel(EMPTY)).toMatchObject({ text: "", fraction: 0, hidden: true });
  s = nextQueue(s, { type: "cancel" });
  expect(progressLabel(s)).toMatchObject({ fraction: 1, indeterminate: false });
});

// --- summary / toast --------------------------------------------------------

test("summary and summaryToast: installed names, or the failure with its last line", () => {
  let s = started();
  s = nextQueue(s, { type: "done", id: "r1:python", found: true });
  s = nextQueue(s, { type: "done", id: "r1:go", found: true });
  expect(summary(s)).toMatchObject({ installed: ["pyright", "gopls"], failed: [], cancelled: false });
  expect(summaryToast(s)).toEqual({ message: "pyright, gopls installed", kind: "ok" });

  let f = started();
  f = nextQueue(f, { type: "done", id: "r1:python", found: true });
  f = nextQueue(f, { type: "line", id: "r1:go", line: "Error: gopls: no bottle available" });
  f = nextQueue(f, { type: "failed", id: "r1:go", code: 1, detail: null });
  expect(summaryToast(f)).toEqual({
    message: "pyright installed · gopls failed: Error: gopls: no bottle available", kind: "err",
  });

  let c = started();
  c = nextQueue(c, { type: "cancel" });
  expect(summaryToast(c)).toEqual({ message: "Language-server installs cancelled", kind: "info" });

  let m = nextQueue(EMPTY, { type: "start", items: [{ server: CPP, command: "xcode-select --install" }], run: "r4" });
  m = nextQueue(m, { type: "done", id: "r4:cpp", found: false });
  expect(summaryToast(m).kind).toBe("err");
  expect(summaryToast(m).message).toMatch(/clangd/);
});

// --- memo -------------------------------------------------------------------

test("workspaceKey is host + path, and the memo remembers a key for the session", () => {
  expect(workspaceKey({ path: "/w", connection: null })).toBe("local|/w");
  expect(workspaceKey({ path: "/w", connection: { host: "h", user: "u", port: 22 } })).toBe("u@h:22|/w");
  const memo = createMemo();
  expect(memo.seen("local|/w")).toBe(false);
  memo.mark("local|/w");
  expect(memo.seen("local|/w")).toBe(true);
  expect(memo.seen("local|/other")).toBe(false);
});

// --- persistence ------------------------------------------------------------

test("recordOutcomes: failures are pinned to the session, cancellations are declined for good", () => {
  const three = [...items2, { server: RUST, command: "brew install rust-analyzer" }];
  let s = nextQueue(EMPTY, { type: "start", items: three, run: "r5" });
  s = nextQueue(s, { type: "line", id: "r5:python", line: "boom" });
  s = nextQueue(s, { type: "failed", id: "r5:python", code: 1, detail: null });
  s = nextQueue(s, { type: "cancel" });
  const rec = recordOutcomes({}, s, { session: "s1", now: 5 });
  expect(rec.failed.python).toEqual({ session: "s1", at: 5, detail: "boom" });
  expect(rec.declined).toEqual({ go: true, rust: true });
  // Round trip through ui state: the record is plain JSON.
  const back = JSON.parse(JSON.stringify(rec));
  expect(skipSet(back, "s1")).toEqual(new Set(["python", "go", "rust"]));
  // Next session: the failure may be retried, the declines stand.
  expect(skipSet(back, "s2")).toEqual(new Set(["go", "rust"]));
  // A hint-bar dismissal is a decline too.
  expect(skipSet(back, "s2", { yaml: true })).toEqual(new Set(["go", "rust", "yaml"]));
  expect(skipSet(undefined, "s2")).toEqual(new Set());
});

test("recordOutcomes: an install that succeeded clears an older failure", () => {
  const rec0 = { failed: { python: { session: "s0", at: 1, detail: "old" } }, declined: { python: true } };
  let s = started();
  s = nextQueue(s, { type: "done", id: "r1:python", found: true });
  s = nextQueue(s, { type: "done", id: "r1:go", found: true });
  const rec = recordOutcomes(rec0, s, { session: "s1", now: 9 });
  expect(rec.failed.python).toBeUndefined();
  expect(rec.declined.python).toBeUndefined();
});

test("hintFor: the hint bar stands down while a server is being handled, and shows a failure once", () => {
  let rec = markHandling({}, ["python", "go"], "s1");
  expect(hintFor(rec, "python", "s1")).toEqual({ kind: "handling" });
  // A record left by a session that died is nobody's business now.
  expect(hintFor(rec, "python", "s2")).toBeNull();
  rec = clearHandling(rec, ["python"]);
  expect(hintFor(rec, "python", "s1")).toBeNull();
  expect(hintFor(rec, "go", "s1")).toEqual({ kind: "handling" });

  let s = started();
  s = nextQueue(s, { type: "failed", id: "r1:python", code: 1, detail: "no bottle" });
  s = nextQueue(s, { type: "cancel" });
  rec = recordOutcomes(rec, s, { session: "s1", now: 5 });
  expect(hintFor(rec, "python", "s1")).toEqual({ kind: "failed", detail: "no bottle" });
  rec = markHintShown(rec, "python");
  expect(hintFor(rec, "python", "s1")).toBeNull();
  expect(hintFor(undefined, "python", "s1")).toBeNull();
});
