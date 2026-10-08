// The run / test gutter's (#9) results half (ui/src/testResults.js): a run's
// report read into per-test outcomes and put back on the file's runnables.
// The bun fixtures (support/run-bun.txt / .xml) are bun 1.4.2's own output
// for one file — the terminal rows as xterm holds them (ANSI gone), and the
// JUnit file --reporter=junit wrote; the cargo text is rustc 1.9x's; jest,
// vitest, pytest and go are their documented default shapes.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import {
  parseJUnit, parseJestJson, parseJsText, parseCargo, parsePytest, parseGo, parseOutput, parseReport,
  combine, failureLocation, shortMessage, summaryText, matchResult, mergeResults, fixMessage, sameFile,
  isRunCommand, watchTick, IDLE_TICKS,
} from "../src/testResults.js";
import { findRunnables, buildRun } from "../src/runnables.js";

const fixture = (n) => readFileSync(join(import.meta.dir, "support", n), "utf8");
const brief = (rs) => rs.map((r) => `${r.status} ${r.chain.join(" > ")}${r.line ? ` @${r.line}` : ""}`);

describe("bun", () => {
  test("the terminal's rows: ✓/✗ lines, each failure's report above its ✗", () => {
    const rs = parseJsText(fixture("run-bun.txt"));
    expect(brief(rs)).toEqual([
      "pass splitTree > splits a leaf",
      "fail splitTree > resizes the ratio @8",
      "fail splitTree > nested > deep one @11",
      "pass top level",
      "fail throws @15",
    ]);
    expect(shortMessage(rs[1].message)).toBe("Expected 0.85 · Received 0.9");
    expect(shortMessage(rs[4].message)).toBe("boom here");
    expect(rs[1].durationMs).toBe(0);
  });

  test("without colour bun says (pass) / (fail)", () => {
    const rs = parseJsText("a.test.js:\n(pass) s > one [0.10ms]\nerror: nope\n      at a.test.js:4:3\n(fail) s > two [1.20ms]\n(skip) s > three\n");
    expect(brief(rs)).toEqual(["pass s > one", "fail s > two @4", "skip s > three"]);
  });

  test("the JUnit file: nested suites become the chain, file + line + message kept", () => {
    const rs = parseJUnit(fixture("run-bun.xml"));
    expect(brief(rs)).toEqual([
      "pass splitTree > splits a leaf",
      "fail splitTree > resizes the ratio @8",
      "fail splitTree > nested > deep one @11",
      "pass top level",
      "fail throws @15",
    ]);
    expect(rs[1].file).toBe("a.test.js");
    expect(shortMessage(rs[1].message)).toBe("Expected 0.85 · Received 0.9");
    expect(rs[4].message).toContain("boom here");
  });
});

describe("jest", () => {
  const TEXT = [
    " FAIL  src/splitTree.test.js",
    "  splitTree",
    "    ✓ splits a leaf into a row (2 ms)",
    "    ✕ resizes the ratio within bounds (3 ms)",
    "    nested",
    "      ○ skipped deep one",
    "  ✓ top level (1 ms)",
    "",
    "  ● splitTree › resizes the ratio within bounds",
    "",
    "    expect(received).toBe(expected) // Object.is equality",
    "",
    "    Expected: 0.85",
    "    Received: 0.9",
    "",
    "       7 |   test('resizes the ratio within bounds', () => {",
    "       8 |     const n = resize(row(0.8), 0.1);",
    "    >  9 |     expect(n.ratio).toBe(0.85);",
    "         |                     ^",
    "      10 |   });",
    "",
    "      at Object.toBe (src/splitTree.test.js:9:21)",
    "",
    "Test Suites: 1 failed, 1 total",
    "Tests:       1 failed, 1 skipped, 2 passed, 4 total",
  ].join("\n");

  test("describes by indentation, the ● section's message and frame", () => {
    const rs = parseJsText(TEXT);
    expect(brief(rs)).toEqual([
      "pass splitTree > splits a leaf into a row",
      "fail splitTree > resizes the ratio within bounds @9",
      "skip splitTree > nested > deep one",
      "pass top level",
    ]);
    expect(shortMessage(rs[1].message)).toBe("Expected 0.85 · Received 0.9");
  });

  test("--json --outputFile", () => {
    const json = {
      testResults: [{
        name: "/r/src/splitTree.test.js",
        assertionResults: [
          { ancestorTitles: ["splitTree"], title: "splits", status: "passed", duration: 2, failureMessages: [] },
          { ancestorTitles: ["splitTree"], title: "resizes", status: "failed", duration: 3,
            failureMessages: ["Error: expect(received).toBe(expected)\n\nExpected: 0.85\nReceived: 0.9\n    at Object.toBe (/r/src/splitTree.test.js:9:21)"] },
          { ancestorTitles: [], title: "later", status: "pending", failureMessages: [] },
        ],
      }],
    };
    expect(brief(parseJestJson(JSON.stringify(json)))).toEqual([
      "pass splitTree > splits", "fail splitTree > resizes @9", "skip later",
    ]);
    expect(parseJestJson("{not json")).toEqual([]);
  });
});

describe("vitest", () => {
  test("the default reporter's tree and FAIL sections", () => {
    const text = [
      " ❯ src/splitTree.test.ts (3 tests | 1 failed) 6ms",
      "   ✓ splitTree > splits a leaf 1ms",
      "   × splitTree > resizes the ratio 3ms",
      "     → expected 0.9 to be 0.85 // Object.is equality",
      "   ↓ splitTree > later",
      "",
      "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯",
      "",
      " FAIL  src/splitTree.test.ts > splitTree > resizes the ratio",
      "AssertionError: expected 0.9 to be 0.85 // Object.is equality",
      " ❯ src/splitTree.test.ts:9:21",
      "      7|   test('resizes the ratio', () => {",
      "",
      "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯",
      "",
      " Test Files  1 failed (1)",
    ].join("\n");
    const rs = parseJsText(text);
    expect(brief(rs)).toEqual([
      "pass splitTree > splits a leaf",
      "fail splitTree > resizes the ratio @9",
      "skip splitTree > later",
    ]);
    expect(shortMessage(rs[1].message)).toBe("expected 0.9 to be 0.85 // Object.is equality");
  });

  test("its JUnit file carries the chain in the name", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="2" failures="1" errors="0" time="0.01">
    <testsuite name="src/splitTree.test.ts" timestamp="2026-10-07T09:14:00" hostname="m" tests="2" failures="1" errors="0" skipped="0" time="0.004">
        <testcase classname="src/splitTree.test.ts" name="splitTree &gt; splits a leaf" time="0.001">
        </testcase>
        <testcase classname="src/splitTree.test.ts" name="splitTree &gt; resizes the ratio" time="0.003">
            <failure message="expected 0.9 to be 0.85 // Object.is equality" type="AssertionError">
AssertionError: expected 0.9 to be 0.85 // Object.is equality
 ❯ src/splitTree.test.ts:9:21
            </failure>
        </testcase>
    </testsuite>
</testsuites>`;
    expect(brief(parseReport("vitest", "junit", xml))).toEqual([
      "pass splitTree > splits a leaf", "fail splitTree > resizes the ratio @9",
    ]);
  });
});

describe("cargo", () => {
  const TEXT = [
    "   Compiling cr v0.1.0 (/r)",
    "    Finished `test` profile [unoptimized + debuginfo] target(s) in 0.11s",
    "     Running unittests src/lib.rs (target/debug/deps/cr-752f11846973a3b8)",
    "",
    "running 4 tests",
    "test tests::later ... ignored",
    "test tests::splits ... ok",
    "test tests::panics ... FAILED",
    "test tests::resizes ... FAILED",
    "",
    "failures:",
    "",
    "---- tests::panics stdout ----",
    "",
    "thread 'tests::panics' (1644935) panicked at src/lib.rs:19:9:",
    "boom here",
    "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
    "",
    "---- tests::resizes stdout ----",
    "",
    "thread 'tests::resizes' (1644936) panicked at src/lib.rs:14:9:",
    "assertion `left == right` failed",
    "  left: 0.9",
    " right: 0.85",
    "",
    "",
    "failures:",
    "    tests::panics",
    "    tests::resizes",
    "",
    "test result: FAILED. 1 passed; 2 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s",
    "",
    "error: test failed, to rerun pass `--lib`",
  ].join("\n");

  test("the ... ok / FAILED / ignored lines and each panic's place and words", () => {
    const rs = parseCargo(TEXT);
    expect(brief(rs)).toEqual([
      "skip tests > later", "pass tests > splits", "fail tests > panics @19", "fail tests > resizes @14",
    ]);
    expect(rs[3].file).toBe("src/lib.rs");
    expect(shortMessage(rs[3].message)).toBe("left 0.9 · right 0.85");
    expect(shortMessage(rs[2].message)).toBe("boom here");
  });

  test("the pre-1.73 panic format", () => {
    const rs = parseCargo("test a::b ... FAILED\n\nfailures:\n\n---- a::b stdout ----\nthread 'a::b' panicked at 'nope', src/a.rs:3:5\n\nfailures:\n");
    expect(rs[0]).toMatchObject({ status: "fail", message: "nope", file: "src/a.rs", line: 3 });
  });
});

describe("pytest", () => {
  const TEXT = [
    "============================= test session starts ==============================",
    "collected 3 items",
    "",
    "tests/test_a.py::test_ratio FAILED                                       [ 33%]",
    "tests/test_a.py::TestSplit::test_close PASSED                            [ 66%]",
    "tests/test_a.py::test_param[2-3] PASSED                                  [100%]",
    "",
    "=================================== FAILURES ===================================",
    "__________________________________ test_ratio __________________________________",
    "",
    "    def test_ratio():",
    ">       assert resize(0.8) == 0.85",
    "E       assert 0.9 == 0.85",
    "E        +  where 0.9 = resize(0.8)",
    "",
    "tests/test_a.py:9: AssertionError",
    "=========================== short test summary info ============================",
    "FAILED tests/test_a.py::test_ratio - assert 0.9 == 0.85",
    "========================= 1 failed, 2 passed in 0.12s ==========================",
  ].join("\n");

  test("-v lines, the failure section's E lines and file:line", () => {
    const rs = parsePytest(TEXT);
    expect(brief(rs)).toEqual(["fail test_ratio @9", "pass TestSplit > test_close", "pass test_param[2-3]"]);
    expect(shortMessage(rs[0].message)).toBe("assert 0.9 == 0.85");
  });

  test("the default (quiet) output still has the summary's FAILED lines", () => {
    const quiet = "tests/test_a.py F..\n" + TEXT.split("\n").slice(7).join("\n");
    const rs = parsePytest(quiet);
    expect(brief(rs)).toEqual(["fail test_ratio @9"]);
  });

  test("--junitxml (xunit2: no file/line; the class from classname)", () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" errors="0" failures="1" skipped="0" tests="2" time="0.05" timestamp="2026-10-07T09:14:00" hostname="m"><testcase classname="tests.test_a" name="test_ratio" time="0.001"><failure message="assert 0.9 == 0.85">def test_ratio():
&gt;       assert resize(0.8) == 0.85
E       assert 0.9 == 0.85

tests/test_a.py:9: AssertionError</failure></testcase><testcase classname="tests.test_a.TestSplit" name="test_close" time="0.001" /></testsuite></testsuites>`;
    const rs = parseReport("pytest", "junit", xml);
    expect(brief(rs)).toEqual(["fail test_ratio @9", "pass TestSplit > test_close"]);
    expect(shortMessage(rs[0].message)).toBe("assert 0.9 == 0.85");
  });
});

describe("go", () => {
  test("go test -v: RUN / PASS / FAIL, t.Errorf's file:line, subtests", () => {
    const text = [
      "=== RUN   TestSplit",
      "--- PASS: TestSplit (0.00s)",
      "=== RUN   TestResize",
      "    split_test.go:14: got 0.9, want 0.85",
      "--- FAIL: TestResize (0.00s)",
      "=== RUN   TestTable",
      "=== RUN   TestTable/case_one",
      "    split_test.go:22: bad",
      "--- FAIL: TestTable (0.01s)",
      "    --- FAIL: TestTable/case_one (0.00s)",
      "FAIL",
      "FAIL\texample.com/split\t0.002s",
    ].join("\n");
    const rs = parseGo(text);
    expect(brief(rs)).toEqual([
      "pass TestSplit", "fail TestResize @14", "fail TestTable", "fail TestTable > case_one @22",
    ]);
    expect(rs[1].message).toBe("got 0.9, want 0.85");
    expect(rs[2].durationMs).toBe(10);
  });
});

describe("combining and matching", () => {
  test("parseOutput / parseReport route by runner; an empty report is nothing", () => {
    expect(parseOutput("cargo", "test a ... ok")).toHaveLength(1);
    expect(parseOutput("just", "anything")).toEqual([]);
    expect(parseReport("bun", "junit", "")).toEqual([]);
  });

  test("the report's outcomes win; a failure without words borrows the text's", () => {
    const report = [{ chain: ["a"], status: "fail", message: "", file: null, line: null }];
    const text = [{ chain: ["a"], status: "fail", message: "Expected: 1\nReceived: 2", file: "x.test.js", line: 4 }];
    expect(combine(report, text)[0]).toMatchObject({ status: "fail", line: 4, message: "Expected: 1\nReceived: 2" });
    expect(combine([], text)).toBe(text);
  });

  test("matchResult: exact chain, else an unambiguous tail (cargo's module path), else the parent (go subtests)", () => {
    const tests = [
      { chain: ["tests", "resizes"] }, { chain: ["TestTable"] }, { chain: ["test_param"] },
      { chain: ["a", "same"] }, { chain: ["b", "same"] },
    ];
    expect(matchResult(tests, ["ports", "tests", "resizes"])).toBe(tests[0]);
    expect(matchResult(tests, ["TestTable", "case_one"])).toBe(tests[1]);
    expect(matchResult(tests, ["test_param[2-3]"])).toBe(tests[2]);
    expect(matchResult(tests, ["same"])).toBe(null); // two candidates
    expect(matchResult(tests, ["nope"])).toBe(null);
  });

  test("failureLocation / sameFile", () => {
    expect(failureLocation("at <anonymous> (/r/ui/test/a.test.js:8:15)")).toEqual({ file: "/r/ui/test/a.test.js", line: 8 });
    expect(failureLocation("at foo (node_modules/x/y.js:1:1)\n at a.test.js:3:1")).toEqual({ file: "a.test.js", line: 3 });
    expect(failureLocation("no frames")).toBe(null);
    expect(sameFile("ui/test/a.test.js", "/r/ui/test/a.test.js")).toBe(true);
    expect(sameFile("./a.test.js", "/r/a.test.js")).toBe(true);
    expect(sameFile("b.test.js", "/r/ab.test.js")).toBe(false);
  });

  test("summaryText", () => {
    expect(summaryText({ passed: 2, failed: 1, durationMs: 400 })).toBe("2 passed · 1 failed · 0.4s");
    expect(summaryText({ passed: 3 })).toBe("3 passed · 0 failed");
    expect(summaryText({ passed: 1, skipped: 2 })).toBe("1 passed · 2 skipped");
  });
});

describe("mergeResults — results onto the file's runnables", () => {
  const SRC = [
    "describe('splitTree', () => {",
    "  test('splits a leaf into a row', () => {",
    "    expect(1).toBe(1);",
    "  });",
    "  test('closes a pane', () => {",
    "  });",
    "  test('resizes the ratio within bounds', () => {",
    "    const n = resize(row(0.8), 0.1);",
    "    expect(n.ratio).toBe(0.85);",
    "  });",
    "});",
  ].join("\n");
  const path = "/r/ui/test/splitTree.test.js";
  const runnables = findRunnables(SRC, path);
  const id = (name) => runnables.find((r) => r.name === name).id;
  const all = new Set(runnables.map((r) => r.id));

  test("✓/✗ per test, the failure's line relative to its test, the describe's summary", () => {
    const results = [
      { chain: ["splitTree", "splits a leaf into a row"], status: "pass", durationMs: 100 },
      { chain: ["splitTree", "closes a pane"], status: "pass", durationMs: 100 },
      { chain: ["splitTree", "resizes the ratio within bounds"], status: "fail", durationMs: 200,
        message: "Expected: 0.85\nReceived: 0.9\n at (/r/ui/test/splitTree.test.js:9:21)", file: "/r/ui/test/splitTree.test.js", line: 9 },
    ];
    const m = mergeResults({ runnables, scope: all, results, exit: 1, path, at: 1, durationMs: 1234 });
    expect(m.get(id("splits a leaf into a row")).status).toBe("pass");
    const bad = m.get(id("resizes the ratio within bounds"));
    expect(bad).toMatchObject({ status: "fail", short: "Expected 0.85 · Received 0.9", failLine: 2 });
    expect(m.get(id("splitTree"))).toMatchObject({ status: "fail", summary: "2 passed · 1 failed · 0.4s" });
  });

  test("a failure raised in another file stays on the test's own line", () => {
    const results = [{ chain: ["splitTree", "closes a pane"], status: "fail", message: "boom", file: "helpers.js", line: 6 }];
    const m = mergeResults({ runnables, scope: all, results, exit: 1, path, at: 1 });
    expect(m.get(id("closes a pane")).failLine).toBe(null);
  });

  test("only what the run covered is touched", () => {
    const scope = new Set([id("closes a pane")]);
    const m = mergeResults({ runnables, scope, results: [{ chain: ["splitTree", "closes a pane"], status: "pass" }], exit: 0, path, at: 1 });
    expect([...m.keys()]).toEqual([id("closes a pane")]);
  });

  test("nothing parsed (rows gone, no reporter): the exit code speaks for what ran", () => {
    const ok = mergeResults({ runnables, scope: all, results: [], exit: 0, path, at: 1, durationMs: 50 });
    expect(ok.get(id("closes a pane")).status).toBe("pass");
    expect(ok.get(id("splitTree")).summary).toBe("3 passed · 0 failed · 0.1s");
    const bad = mergeResults({ runnables, scope: new Set([id("closes a pane")]), results: [], exit: 1, path, at: 1 });
    expect(bad.get(id("closes a pane"))).toMatchObject({ status: "fail", short: "exit 1", degraded: true });
    // No exit status either (no shell integration's D;n): nothing is claimed.
    expect(mergeResults({ runnables, scope: all, results: [], exit: null, path, at: 1 }).size).toBe(0);
  });

  test("a script / recipe / main is the exit code", () => {
    const rs = findRunnables('{\n  "scripts": {\n    "test": "x"\n  }\n}', "/r/package.json");
    const m = mergeResults({ runnables: rs, scope: new Set([rs[0].id]), results: [], exit: 2, path: "/r/package.json", at: 1 });
    expect(m.get(rs[0].id)).toMatchObject({ status: "fail", short: "exit 2" });
  });
});

test("fixMessage: the test, file:line, the failure fenced, the command", () => {
  const msg = fixMessage({
    name: "splitTree > resizes the ratio", file: "ui/test/splitTree.test.js", line: 9,
    message: "Expected: 0.85\nReceived: 0.9", command: "bun test ./ui/test/splitTree.test.js -t '^x$'", exit: 1,
  });
  expect(msg).toBe([
    "The test `splitTree > resizes the ratio` fails (ui/test/splitTree.test.js:9). Please fix it.",
    "",
    "```console\nExpected: 0.85\nReceived: 0.9\n```",
    "",
    "Reproduce with: bun test ./ui/test/splitTree.test.js -t '^x$' (exit 1)",
  ].join("\n"));
  expect(msg.endsWith("\n")).toBe(false); // the user presses ↩, never the app
  // A failure with backticks in it can't close the fence early.
  expect(fixMessage({ name: "a", file: "f", message: "```x```" })).toContain("````console");
});

// --- Knowing the run's block (runGutterUi.js's nextBlock match) ---------------

describe("isRunCommand", () => {
  const T = (chain, type = "test") => ({ type, chain, name: chain.at(-1) });
  const cargo = buildRun({ runner: "cargo", root: "/r", crate: null }, [], { file: "/r/src/ports.rs", cwd: "/r" });
  const goRun = buildRun({ runner: "go", root: "/r" }, [T(["TestParsePorts"])], { file: "/r/ports/ports_test.go", cwd: "/elsewhere" });
  const bun = buildRun({ runner: "bun", root: "/r" }, [T(["splitTree"], "suite")],
    { file: "/r/ui/test/splitTree.test.js", cwd: "/r", reporter: "/tmp/term-hut-run-abc1.xml" });

  test("the rows exactly as typed", () => {
    expect(cargo && goRun && bun).toBeTruthy();
    expect(isRunCommand(cargo.typed, cargo)).toBe(true);
    expect(isRunCommand(goRun.typed, goRun)).toBe(true);
    expect(isRunCommand(bun.typed, bun)).toBe(true);
  });

  test("a zsh RPROMPT trailing the command on its row", () => {
    expect(isRunCommand(`${cargo.typed}                                10:42`, cargo)).toBe(true);
    expect(isRunCommand(`${goRun.typed}            main ✚ 1  10:42:07`, goRun)).toBe(true);
    expect(isRunCommand(`${bun.typed}     ⏎ 1`, bun)).toBe(true);
  });

  test("a leading prompt the shell didn't mark with B", () => {
    expect(isRunCommand(`~/r on main ❯ ${cargo.typed}`, cargo)).toBe(true);
    expect(isRunCommand(`$ ${goRun.typed}   10:42`, goRun)).toBe(true);
  });

  test("a long command wrapped over rows, joined with or without the space the break fell on", () => {
    const t = goRun.typed;
    const cut = t.indexOf(" ", 12);
    expect(isRunCommand(`${t.slice(0, cut)}${t.slice(cut + 1)}`, goRun)).toBe(true); // space lost at the wrap
    expect(isRunCommand(`${t.slice(0, 20)}\n${t.slice(20)}`, goRun)).toBe(true); // a hard row break
    expect(isRunCommand(t.replace(/ /g, "   "), goRun)).toBe(true);
  });

  test("another command isn't the run; the reporter's path alone is", () => {
    expect(isRunCommand("ls -la", cargo)).toBe(false);
    expect(isRunCommand("cargo build", cargo)).toBe(false);
    expect(isRunCommand("bun test ./other.test.js", bun)).toBe(false);
    // The rows lost the head of a wrapped command but kept the reporter path.
    expect(isRunCommand("…-outfile=/tmp/term-hut-run-abc1.xml   10:42", bun)).toBe(true);
  });

  test("rows that couldn't be read are the run's (the shell was idle when it was typed)", () => {
    expect(isRunCommand("", cargo)).toBe(true);
    expect(isRunCommand(null, cargo)).toBe(true);
  });
});

describe("watchTick", () => {
  const ticks = (rows) => {
    let state = null;
    for (const [i, row] of rows.entries()) {
      const r = watchTick(state, row);
      state = r.state;
      if (r.stop) return { at: i, stop: r.stop };
    }
    return { at: -1, stop: null };
  };
  const idle = { running: false };
  const busy = { running: true };

  test("a closed shell stops at once", () => {
    expect(ticks([busy, null])).toEqual({ at: 1, stop: "closed" });
  });

  test("running keeps it waiting however long", () => {
    expect(ticks(Array(100).fill(busy)).stop).toBe(null);
  });

  test("back at the prompt after running, with nothing recognised: a short grace", () => {
    expect(ticks([busy, busy, ...Array(IDLE_TICKS.afterRun).fill(idle)])).toEqual({ at: 1 + IDLE_TICKS.afterRun, stop: "idle" });
    // A blip back to running resets the count.
    expect(ticks([busy, idle, busy, idle]).stop).toBe(null);
  });

  test("never seen running (no shell integration, or too quick to catch): a longer grace", () => {
    expect(ticks(Array(IDLE_TICKS.neverRan - 1).fill(idle)).stop).toBe(null);
    expect(ticks(Array(IDLE_TICKS.neverRan).fill(idle))).toEqual({ at: IDLE_TICKS.neverRan - 1, stop: "idle" });
  });
});
