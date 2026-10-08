// The run / test gutter's (#9) pure half (ui/src/runnables.js): which lines of
// a file get a ▶ (bun/jest/vitest, cargo, pytest, go, package.json scripts,
// justfile recipes), which runner the project's files name, and the command
// typed for each — name filters escaped for the runner's regex AND quoted for
// the shell, `cd` only when the shell is elsewhere, the reporter flag on the
// typed command but never on the one "Copy command" copies.
import { describe, expect, test } from "bun:test";
import {
  fileKind, findRunnables, runnableAt, childrenOf, detectRunner, buildRun, jsNamePattern,
  regexEscape, rustTarget, relPath,
} from "../src/runnables.js";

const names = (list) => list.map((r) => `${r.line}${r.end !== r.line ? `-${r.end}` : ""} ${r.type} ${r.chain.join(" > ")}`);

describe("fileKind", () => {
  test("test files, sources, manifests", () => {
    expect(fileKind("/p/ui/test/splitTree.test.js")).toBe("js");
    expect(fileKind("/p/src/a.spec.tsx")).toBe("js");
    expect(fileKind("/p/src/__tests__/a.ts")).toBe("js");
    expect(fileKind("/p/src/a.mts")).toBe(null); // not a test file
    expect(fileKind("/p/src/lib.rs")).toBe("rust");
    expect(fileKind("/p/tests/test_a.py")).toBe("python");
    expect(fileKind("/p/split_test.go")).toBe("go");
    expect(fileKind("/p/package.json")).toBe("package");
    expect(fileKind("/p/justfile")).toBe("just");
    expect(fileKind("/p/Justfile")).toBe("just");
    expect(fileKind("/p/README.md")).toBe(null);
  });
});

describe("findRunnables — JS", () => {
  const SRC = [
    'import { describe, test, expect } from "bun:test";',
    "",
    "describe('splitTree', () => {",
    '  test("splits a leaf into a row", () => {',
    "    expect(split(leaf('a'), 'row').dir).toBe('row');",
    "  });",
    '  it.only("closes a pane", () => {',
    "    // …",
    "  });",
    "  describe(`nested`, () => {",
    '    test("deep one", () => { expect(1).toBe(1); });',
    "  });",
    '  test.each([1, 2])("table %d", (n) => {});',
    "  test(`templ ${x}`, () => {});",
    '  test("it\'s \\"quoted\\"", () => {});',
    "});",
    'test("top level", () => {});',
  ].join("\n");

  test("suites and tests, nested by indentation, each with its span", () => {
    expect(names(findRunnables(SRC, "/p/a.test.js"))).toEqual([
      "3-16 suite splitTree",
      "4-6 test splitTree > splits a leaf into a row",
      "7-9 test splitTree > closes a pane",
      "10-12 suite splitTree > nested",
      "11 test splitTree > nested > deep one",
      "15 test splitTree > it's \"quoted\"",
      "17 test top level",
    ]);
  });

  test("ids are the chain, stable when lines move", () => {
    const a = findRunnables(SRC, "/p/a.test.js");
    const b = findRunnables("\n\n" + SRC, "/p/a.test.js");
    expect(a.map((r) => r.id)).toEqual(b.map((r) => r.id));
    expect(b[0].line).toBe(a[0].line + 2);
  });

  test("runnableAt: the ▶ on the line, else the innermost body, else null", () => {
    const list = findRunnables(SRC, "/p/a.test.js");
    expect(runnableAt(list, 4).name).toBe("splits a leaf into a row");
    expect(runnableAt(list, 5).name).toBe("splits a leaf into a row");
    expect(runnableAt(list, 11).name).toBe("deep one");
    expect(runnableAt(list, 13).name).toBe("splitTree"); // the .each line has no ▶ of its own
    expect(runnableAt(list, 1)).toBe(null);
    expect(childrenOf(list, list[0]).map((r) => r.name)).toEqual(
      ["splits a leaf into a row", "closes a pane", "nested", "deep one", "it's \"quoted\""]);
  });

  test("a file that isn't a test file has none", () => {
    expect(findRunnables(SRC, "/p/a.js")).toEqual([]);
  });
});

describe("findRunnables — Rust", () => {
  const SRC = [
    "pub fn r(x: f64) -> f64 { x + 0.1 }",
    "",
    "#[cfg(test)]",
    "mod tests {",
    "    use super::*;",
    "",
    "    #[test]",
    "    fn splits() {",
    "        assert_eq!(1, 1);",
    "    }",
    "",
    "    #[test]",
    "    #[should_panic(expected = \"boom\")]",
    "    /// docs",
    "    fn panics() {",
    "        panic!(\"boom\");",
    "    }",
    "",
    "    #[tokio::test]",
    "    async fn talks() {}",
    "",
    "    fn helper() {}",
    "",
    "    mod deeper {",
    "        #[test]",
    "        fn inner() {}",
    "    }",
    "}",
    "",
    "mod empty {",
    "    fn not_a_test() {}",
    "}",
    "",
    "fn main() {}",
  ].join("\n");

  test("#[test] fns (any attribute ending in test) and the mods that hold them", () => {
    expect(names(findRunnables(SRC, "/p/src/split.rs"))).toEqual([
      "4-28 suite tests",
      "8-10 test tests > splits",
      "15-17 test tests > panics",
      "20 test tests > talks",
      "24-27 suite tests > deeper",
      "26 test tests > deeper > inner",
    ]);
  });

  test("fn main is a runnable only where cargo builds a binary from it", () => {
    expect(names(findRunnables(SRC, "/p/src/main.rs")).at(-1)).toBe("34 main main");
    expect(names(findRunnables(SRC, "/p/src/bin/tool.rs")).at(-1)).toBe("34 main main");
    expect(names(findRunnables(SRC, "/p/src/split.rs")).some((n) => n.includes("main"))).toBe(false);
  });

  test("rustTarget: the target a file builds into and its module path", () => {
    expect(rustTarget("src/lib.rs")).toEqual({ target: "crate", name: null, mod: [] });
    expect(rustTarget("src/ports.rs")).toEqual({ target: "crate", name: null, mod: ["ports"] });
    expect(rustTarget("src/web/mod.rs")).toEqual({ target: "crate", name: null, mod: ["web"] });
    expect(rustTarget("src/web/dispatch.rs")).toEqual({ target: "crate", name: null, mod: ["web", "dispatch"] });
    expect(rustTarget("tests/command_caps.rs")).toEqual({ target: "test", name: "command_caps", mod: [] });
    expect(rustTarget("src/bin/thsd.rs")).toEqual({ target: "bin", name: "thsd", mod: [] });
    expect(rustTarget("examples/demo.rs")).toEqual({ target: "example", name: "demo", mod: [] });
  });
});

describe("findRunnables — Python", () => {
  const SRC = [
    "import pytest",
    "",
    "def test_ratio():",
    "    assert resize(0.8) == 0.85",
    "",
    "async def test_async():",
    "    def test_inner_helper():",
    "        pass",
    "",
    "class TestSplit:",
    "    def test_close(self):",
    "        assert True",
    "",
    "    def helper(self):",
    "        pass",
    "",
    "class Helper:",
    "    def test_not_collected(self):",
    "        pass",
    "",
    'if __name__ == "__main__":',
    "    main()",
  ].join("\n");

  test("module-level test_ fns, Test* classes and their test_ methods, __main__", () => {
    expect(names(findRunnables(SRC, "/p/tests/test_a.py"))).toEqual([
      "3-4 test test_ratio",
      "6-8 test test_async",
      "10-15 suite TestSplit",
      "11-12 test TestSplit > test_close",
      "21-22 main __main__",
    ]);
  });
});

describe("findRunnables — Go", () => {
  const SRC = [
    "package split",
    "",
    'import "testing"',
    "",
    "func TestResize(t *testing.T) {",
    "\tif got := resize(0.8); got != 0.85 {",
    '\t\tt.Errorf("got %v, want 0.85", got)',
    "\t}",
    "}",
    "",
    "func TestTable(t *testing.T) {}",
    "func helper(t *testing.T) {}",
    "func BenchmarkX(b *testing.B) {}",
  ].join("\n");

  test("func TestX(t *testing.T) in _test.go files", () => {
    expect(names(findRunnables(SRC, "/p/split/split_test.go"))).toEqual([
      "5-9 test TestResize",
      "11 test TestTable",
    ]);
    expect(findRunnables(SRC, "/p/split/split.go")).toEqual([]);
  });

  test("func main in package main", () => {
    const main = "package main\n\nfunc main() {\n\trun()\n}\n";
    expect(names(findRunnables(main, "/p/cmd/hut/main.go"))).toEqual(["3-5 main main"]);
  });
});

describe("findRunnables — scripts and recipes", () => {
  test("package.json: each scripts entry", () => {
    const pkg = JSON.stringify({ name: "x", scripts: { test: "bun test", "build:ui": "x", "a\"b": "y" }, devDependencies: { scripts: "1" } }, null, 2);
    expect(names(findRunnables(pkg, "/p/package.json"))).toEqual([
      "4 script test", "5 script build:ui", '6 script a"b',
    ]);
    expect(findRunnables('{ "scripts": {} }', "/p/package.json")).toEqual([]);
  });

  test("justfile: recipes that run bare — not private, not needing an argument", () => {
    const just = [
      "set shell := [\"bash\", \"-c\"]",
      "version := `git describe`",
      "",
      "# Run the tests",
      "test:",
      "    bun test ui/test",
      "",
      "@build target='release': test",
      "    cargo build --{{target}}",
      "",
      "deploy host:",
      "    ssh {{host}}",
      "",
      "lint *files:",
      "    eslint {{files}}",
      "",
      "_helper:",
      "    true",
      "",
      "[private]",
      "hidden:",
      "    true",
      "alias t := test",
    ].join("\n");
    expect(names(findRunnables(just, "/p/justfile"))).toEqual([
      "5-6 recipe test", "8-9 recipe build", "14-15 recipe lint",
    ]);
  });
});

// --- detection -----------------------------------------------------------------

/// A fake host: `tree` maps absolute file paths to their text.
function fakeFs(tree) {
  const lists = [];
  return {
    lists,
    list: async (dir) => {
      lists.push(dir);
      const pre = dir === "/" ? "/" : dir + "/";
      const out = new Set();
      for (const p of Object.keys(tree)) if (p.startsWith(pre) && !p.slice(pre.length).includes("/")) out.add(p.slice(pre.length));
      return out;
    },
    read: async (p) => tree[p] ?? null,
  };
}

describe("detectRunner", () => {
  test("bunfig.toml at the repo root: bun, run from there (its preload applies)", async () => {
    const fs = fakeFs({
      "/r/bunfig.toml": "[test]\npreload = []\n",
      "/r/ui/test/splitTree.test.js": "",
      "/r/package.json": "{}",
    });
    const det = await detectRunner("/r/ui/test/splitTree.test.js", { top: "/r", fs });
    expect(det).toMatchObject({ runner: "bun", root: "/r", source: "bunfig.toml" });
    expect(fs.lists).toEqual(["/r/ui/test", "/r/ui", "/r"]); // never past the workspace
  });

  test("vitest / jest from package.json devDependencies; the lockfile picks the exec", async () => {
    const vi = fakeFs({
      "/r/web/package.json": JSON.stringify({ devDependencies: { vitest: "^2" } }),
      "/r/web/src/a.test.ts": "",
      "/r/pnpm-lock.yaml": "",
    });
    expect(await detectRunner("/r/web/src/a.test.ts", { top: "/r", fs: vi }))
      .toMatchObject({ runner: "vitest", root: "/r/web", pm: "pnpm", source: "package.json devDependencies" });
    const je = fakeFs({ "/r/package.json": JSON.stringify({ scripts: { test: "jest --ci" } }), "/r/a.spec.js": "" });
    expect(await detectRunner("/r/a.spec.js", { top: "/r", fs: je })).toMatchObject({ runner: "jest", pm: "npm" });
  });

  test("the file's own import decides when no config does", async () => {
    const fs = fakeFs({ "/r/package.json": "{}", "/r/t/a.test.js": "" });
    expect(await detectRunner("/r/t/a.test.js", { text: 'import { test } from "bun:test";', top: "/r", fs }))
      .toMatchObject({ runner: "bun", root: "/r", source: "imports bun:test" });
    expect(await detectRunner("/r/t/a.test.js", { text: "", top: "/r", fs })).toBe(null);
  });

  test("cargo: the nearest [package] manifest, past a virtual workspace", async () => {
    const fs = fakeFs({
      "/r/Cargo.toml": "[workspace]\nmembers = [\"crates/*\"]\n",
      "/r/crates/core/Cargo.toml": "[package]\nname = \"core\"\n",
      "/r/crates/core/src/history.rs": "",
    });
    expect(await detectRunner("/r/crates/core/src/history.rs", { top: "/r", fs })).toEqual({
      runner: "cargo", root: "/r/crates/core", source: "Cargo.toml",
      crate: { target: "crate", name: null, mod: ["history"] },
    });
  });

  test("pytest: pyproject with [tool.pytest…], uv.lock makes it `uv run`", async () => {
    const fs = fakeFs({
      "/r/pyproject.toml": "[project]\nname='x'\n[tool.pytest.ini_options]\naddopts='-q'\n",
      "/r/uv.lock": "",
      "/r/tests/test_a.py": "",
    });
    expect(await detectRunner("/r/tests/test_a.py", { top: "/r", fs }))
      .toMatchObject({ runner: "pytest", root: "/r", source: "pyproject.toml", launcher: "uv" });
    expect(await detectRunner("/r/tests/test_a.py", { type: "main", top: "/r", fs }))
      .toMatchObject({ runner: "python", root: "/r" });
  });

  test("go.mod; scripts and recipes run where their file is", async () => {
    const fs = fakeFs({ "/r/go.mod": "module x\n", "/r/pkg/split/split_test.go": "", "/r/web/package.json": "{}", "/r/bun.lock": "" });
    expect(await detectRunner("/r/pkg/split/split_test.go", { top: "/r", fs })).toMatchObject({ runner: "go", root: "/r" });
    expect(await detectRunner("/r/web/package.json", { top: "/r", fs })).toMatchObject({ runner: "script", root: "/r/web", pm: "bun" });
    expect(await detectRunner("/r/justfile", { top: "/r", fs })).toMatchObject({ runner: "just", root: "/r" });
  });
});

// --- the command ---------------------------------------------------------------

const T = (chain, type = "test") => ({ type, chain, name: chain.at(-1) });

describe("buildRun", () => {
  const bun = { runner: "bun", root: "/r", source: "bunfig.toml" };

  test("bun: ./path and an anchored, regex-escaped, shell-quoted -t", () => {
    const r = buildRun(bun, [T(["splitTree", "resizes the ratio"])], { file: "/r/ui/test/splitTree.test.js", cwd: "/r" });
    expect(r.command).toBe("bun test ./ui/test/splitTree.test.js -t '^splitTree resizes the ratio$'");
    expect(r.typed).toBe(r.command);
    expect(r.reporter).toBe(null);
  });

  test("a name full of regex and shell metacharacters survives both", () => {
    const name = "it's $HOME (a|b) [x]*? `ls` \\ done";
    const r = buildRun(bun, [T([name])], { file: "/r/a.test.js", cwd: "/r" });
    expect(r.command).toBe(`bun test ./a.test.js -t '^it'\\''s \\$HOME \\(a\\|b\\) \\[x\\]\\*\\? \`ls\` \\\\ done$'`);
    // And the regex, unquoted, matches exactly that name.
    expect(new RegExp(jsNamePattern([T([name])])).test(name)).toBe(true);
    expect(new RegExp(jsNamePattern([T([name])])).test(name + "x")).toBe(false);
  });

  test("a suite runs everything under it; several targets alternate", () => {
    expect(jsNamePattern([T(["splitTree"], "suite")])).toBe("^splitTree ");
    const p = jsNamePattern([T(["a", "b"]), T(["c"], "suite")]);
    expect(p).toBe("^(?:a b$|c )");
    expect(new RegExp(p).test("c d")).toBe(true);
    expect(new RegExp(p).test("a bc")).toBe(false);
  });

  test("cd first only when the shell is elsewhere; the reporter flag is typed, never copied", () => {
    const r = buildRun(bun, [], { file: "/r/my dir/a.test.js", cwd: "/elsewhere", reporter: "/tmp/term-hut-run-1.xml" });
    expect(r.command).toBe("bun test './my dir/a.test.js'");
    expect(r.typed).toBe("cd /r && bun test './my dir/a.test.js' --reporter=junit --reporter-outfile=/tmp/term-hut-run-1.xml");
    expect(r.reporter).toEqual({ path: "/tmp/term-hut-run-1.xml", format: "junit" });
    // No OSC 7 yet: the cwd is unknown, so cd.
    expect(buildRun(bun, [], { file: "/r/a.test.js" }).typed).toBe("cd /r && bun test ./a.test.js");
  });

  test("jest / vitest through the package manager's exec, with their reporters", () => {
    const j = buildRun({ runner: "jest", root: "/r", pm: "npm" }, [T(["x"])], { file: "/r/a.test.js", cwd: "/r", reporter: "/tmp/j.json" });
    expect(j.typed).toBe("npx jest a.test.js -t '^x$' --json --outputFile=/tmp/j.json");
    const v = buildRun({ runner: "vitest", root: "/r", pm: "pnpm" }, [], { file: "/r/a.test.ts", cwd: "/r", reporter: "/tmp/v.xml" });
    expect(v.typed).toBe("pnpm exec vitest run a.test.ts --reporter=default --reporter=junit --outputFile.junit=/tmp/v.xml");
  });

  test("cargo: the module path, --exact for tests, a target flag for tests/ and bins", () => {
    const det = { runner: "cargo", root: "/r/src-tauri", crate: rustTarget("src/ports.rs") };
    const f = "/r/src-tauri/src/ports.rs";
    expect(buildRun(det, [T(["tests", "resizes"])], { file: f, cwd: "/r/src-tauri" }).command)
      .toBe("cargo test ports::tests::resizes -- --exact");
    expect(buildRun(det, [T(["tests"], "suite")], { file: f, cwd: "/r/src-tauri" }).command)
      .toBe("cargo test ports::tests::");
    expect(buildRun(det, [T(["tests", "a"]), T(["tests", "b"])], { file: f, cwd: "/r/src-tauri" }).command)
      .toBe("cargo test -- --exact ports::tests::a ports::tests::b");
    expect(buildRun(det, [], { file: f, cwd: "/r/src-tauri" }).command).toBe("cargo test ports::");
    const it = { runner: "cargo", root: "/r", crate: rustTarget("tests/command_caps.rs") };
    expect(buildRun(it, [T(["every_command"])], { file: "/r/tests/command_caps.rs", cwd: "/r" }).command)
      .toBe("cargo test --test command_caps every_command -- --exact");
    const bin = { runner: "cargo", root: "/r", crate: rustTarget("src/bin/thsd.rs") };
    expect(buildRun(bin, [T(["main"], "main")], { file: "/r/src/bin/thsd.rs", cwd: "/r" }).command).toBe("cargo run --bin thsd");
    // Never a reporter: cargo has no stable one.
    expect(buildRun(det, [], { file: f, cwd: "/r/src-tauri", reporter: "/tmp/x.xml" }).reporter).toBe(null);
  });

  test("pytest: node ids, quoted; the launcher; --junitxml", () => {
    const det = { runner: "pytest", root: "/r", launcher: null };
    const r = buildRun(det, [T(["TestSplit", "test_close"]), T(["test_ratio"])], { file: "/r/tests/test_a.py", cwd: "/r", reporter: "/tmp/p.xml" });
    expect(r.command).toBe("python3 -m pytest tests/test_a.py::TestSplit::test_close tests/test_a.py::test_ratio");
    expect(r.typed).toBe(`${r.command} --junitxml=/tmp/p.xml`);
    expect(buildRun({ ...det, launcher: "uv" }, [], { file: "/r/tests/test_a.py", cwd: "/r" }).command).toBe("uv run pytest tests/test_a.py");
    expect(buildRun({ runner: "python", root: "/r", launcher: null }, [T(["__main__"], "main")], { file: "/r/tool.py", cwd: "/r" }).command)
      .toBe("python3 tool.py");
  });

  test("go: the package directory and an anchored -run", () => {
    const det = { runner: "go", root: "/r" };
    expect(buildRun(det, [T(["TestResize"])], { file: "/r/pkg/split/split_test.go", cwd: "/r" }).command)
      .toBe("go test -v -run '^TestResize$' ./pkg/split");
    expect(buildRun(det, [T(["TestA"]), T(["TestB"])], { file: "/r/a_test.go", cwd: "/r" }).command)
      .toBe("go test -v -run '^(TestA|TestB)$' .");
    expect(buildRun(det, [T(["main"], "main")], { file: "/r/cmd/x/main.go", cwd: "/r" }).command).toBe("go run ./cmd/x");
  });

  test("scripts and recipes", () => {
    expect(buildRun({ runner: "script", root: "/r", pm: "bun" }, [T(["build:ui"], "script")], { file: "/r/package.json", cwd: "/r" }).command)
      .toBe("bun run build:ui");
    expect(buildRun({ runner: "script", root: "/r", pm: "npm" }, [T(["it's"], "script")], { file: "/r/package.json", cwd: "/r" }).command)
      .toBe("npm run 'it'\\''s'");
    expect(buildRun({ runner: "just", root: "/r" }, [T(["test"], "recipe")], { file: "/r/justfile", cwd: "/r" }).command).toBe("just test");
    expect(buildRun({ runner: "just", root: "/r" }, [], { file: "/r/justfile", cwd: "/r" })).toBe(null);
  });

  test("helpers", () => {
    expect(regexEscape("a.b*c")).toBe("a\\.b\\*c");
    expect(relPath("/r/a/b.js", "/r/")).toBe("a/b.js");
    expect(relPath("/x/b.js", "/r")).toBe("/x/b.js");
  });
});
