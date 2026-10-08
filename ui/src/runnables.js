// The run / test gutter (#9) — the pure half of "what can run here, with
// what, and how is it spelled". No DOM, no Tauri, no CodeMirror:
// runGutterView.js draws the ▶s, runGutterUi.js reads the project's files
// and types the command into the anchor's terminal, and ui/test/runnables.test.js
// pins every table below.
//
// The model is Zed's tasks: a small per-language table of what a runnable
// line looks like, read off the text with line regexes rather than a parse
// tree. Cheap enough to redo on every keystroke, it works the same for a
// file whose language support never loaded, and the miss it buys — nesting
// read off indentation, so a describe written all on one line holds nothing —
// is the one formatters already rule out.
//
//   bun / jest / vitest   describe / suite / context, test / it  (*.test.js,
//                         *.spec.ts, __tests__/…)
//   cargo                 #[test] fns (#[tokio::test] and friends), the
//                         `mod`s holding them, fn main in main.rs / bin/ /
//                         examples/
//   pytest                def test_*, class Test*, if __name__ == "__main__"
//   go test               func TestX(t *testing.T), func main in package main
//   package.json          each "scripts" entry
//   justfile              each recipe that needs no argument
//
// The runner comes from the project's own files, found by walking up from
// the file (detectRunner): bunfig.toml / vitest.config.* / jest.config.* /
// package.json's deps and scripts / the lockfile for JS, the nearest
// [package] Cargo.toml, pyproject.toml / pytest.ini / setup.cfg / tox.ini,
// go.mod. The command is spelled relative to the directory that config lives
// in, and `cd` there first only when the shell isn't already in it.

import { shellQuote } from "./editorTerminal.js";

export { shellQuote };

// --- Which table a file uses -------------------------------------------------

const JS_TEST = /(?:^|\/)(?:__tests__\/.*\.[cm]?[jt]sx?|[^/]*\.(?:test|spec)\.[cm]?[jt]sx?)$/;

/// The table a path reads with, or null for a file nothing runs from.
export function fileKind(path) {
  const p = String(path ?? "");
  const base = p.slice(p.lastIndexOf("/") + 1);
  if (base === "package.json") return "package";
  if (/^(?:justfile|Justfile|\.justfile)$/.test(base)) return "just";
  if (JS_TEST.test(p)) return "js";
  if (base.endsWith(".rs")) return "rust";
  if (base.endsWith(".py")) return "python";
  if (base.endsWith(".go")) return "go";
  return null;
}

// --- Finding the runnables ---------------------------------------------------
//
// A runnable is { id, type, name, chain, line, end }:
//   type   "suite" | "test" | "main" | "script" | "recipe"
//   chain  the names from the outermost suite down to this one — what a
//          runner's name filter and its report both speak
//   line   1-based line the ▶ sits on; `end` the last line it covers
//   id     chain joined, stable across edits that don't rename it — results
//          are keyed by it, so a ✓ survives typing above the test

const indentOf = (s) => /^\s*/.exec(s)[0].replace(/\t/g, "    ").length;

/// The last line a block opened on `i` (0-based) covers, read off the
/// indentation: up to the next line indented no deeper, which is the block's
/// own closer (`});`, `}`) when it starts with one.
function blockEnd(lines, i) {
  const ind = indentOf(lines[i]);
  let last = i;
  for (let j = i + 1; j < lines.length; j++) {
    const s = lines[j];
    if (!s.trim()) continue;
    // A closer at a shallower indent is the parent's (a one-line test as the
    // last thing in its describe).
    if (indentOf(s) <= ind) return indentOf(s) === ind && /^\s*[}\])]/.test(s) ? j : last;
    last = j;
  }
  return last;
}

/// Python's blocks: same rule, but nothing closes them — the first line back
/// at the def's own indent (a comment there included) is past the end.
function pyBlockEnd(lines, i) {
  const ind = indentOf(lines[i]);
  let last = i;
  for (let j = i + 1; j < lines.length; j++) {
    const s = lines[j];
    if (!s.trim()) continue;
    if (indentOf(s) <= ind && !/^\s*[)\]}]/.test(s)) return last;
    last = j;
  }
  return last;
}

const mk = (type, chain, i, end) => ({
  id: `${type}:${chain.join("\u0000")}`,
  type, name: chain[chain.length - 1], chain, line: i + 1, end: end + 1,
});

/// Nest by line span: every runnable whose span holds this one is a parent.
function withParents(found) {
  const stack = [];
  const out = [];
  for (const r of found) {
    while (stack.length && stack[stack.length - 1].end < r.line) stack.pop();
    const chain = [...stack.map((s) => s.name), r.name];
    const n = mk(r.type, chain, r.line - 1, r.end - 1);
    out.push(n);
    if (r.type === "suite") stack.push(n);
  }
  return out;
}

// describe("x", …), it.only('y', …), test.skip(`z`, …). `.each` tables are
// left out: their names are templates no report spells the same way.
const JS_CALL = /^(\s*)(describe|suite|context|test|it)((?:\.(?:only|skip|todo|concurrent|serial|failing|sequential))*)\s*\(\s*(["'`])((?:\\.|(?!\4)[^\\])*)\4/;

function jsRunnables(lines) {
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const m = JS_CALL.exec(lines[i]);
    if (!m || (m[4] === "`" && m[5].includes("${"))) continue;
    const name = m[5].replace(/\\(.)/g, "$1");
    const type = /^(?:describe|suite|context)$/.test(m[2]) ? "suite" : "test";
    found.push({ type, name, line: i + 1, end: blockEnd(lines, i) + 1 });
  }
  return withParents(found);
}

// #[test], #[tokio::test], #[test_log::test], #[rstest] — any attribute whose
// last path segment is `test` (or rstest), arguments allowed.
const RS_TEST_ATTR = /^\s*#\[(?:[\w]+::)*(?:test|rstest)(?:\s*\(.*\))?\]/;
const RS_FN = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+(\w+)/;
const RS_MOD = /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*\{/;

function rustRunnables(lines, path) {
  const found = [];
  let pendingTest = false;
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i];
    if (RS_TEST_ATTR.test(s)) {
      pendingTest = true;
      continue;
    }
    const mod = RS_MOD.exec(s);
    if (mod) {
      found.push({ type: "suite", name: mod[1], line: i + 1, end: blockEnd(lines, i) + 1 });
      pendingTest = false;
      continue;
    }
    const fn = RS_FN.exec(s);
    if (fn) {
      if (pendingTest) found.push({ type: "test", name: fn[1], line: i + 1, end: blockEnd(lines, i) + 1 });
      else if (fn[1] === "main" && indentOf(s) === 0 && rustMainFile(path))
        found.push({ type: "main", name: "main", line: i + 1, end: blockEnd(lines, i) + 1 });
      pendingTest = false;
      continue;
    }
    // Other attributes (#[ignore], #[should_panic], doc comments) sit
    // between the test attribute and its fn; anything else ends the wait.
    if (pendingTest && !/^\s*(?:#|\/\/|$)/.test(s)) pendingTest = false;
  }
  // A module is only worth a ▶ when there is a test inside it.
  const nested = withParents(found);
  return nested.filter((r) => r.type !== "suite" || nested.some((t) => t.type === "test" && r.line < t.line && t.line <= r.end));
}

const rustMainFile = (path) => /(?:^|\/)(?:src\/main\.rs|src\/bin\/[^/]+(?:\/main)?\.rs|examples\/[^/]+(?:\/main)?\.rs)$/.test(path);

const PY_DEF = /^(\s*)(?:async\s+)?def\s+(test\w*)\s*\(/;
const PY_CLASS = /^(\s*)class\s+(Test\w*)\s*[(:]/;
const PY_MAIN = /^if\s+__name__\s*==\s*(["'])__main__\1\s*:/;

function pythonRunnables(lines) {
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i];
    let m;
    if ((m = PY_CLASS.exec(s))) found.push({ type: "suite", name: m[2], line: i + 1, end: pyBlockEnd(lines, i) + 1 });
    else if ((m = PY_DEF.exec(s))) found.push({ type: "test", name: m[2], line: i + 1, end: pyBlockEnd(lines, i) + 1, top: !m[1] });
    else if (PY_MAIN.test(s)) found.push({ type: "main", name: "__main__", line: i + 1, end: pyBlockEnd(lines, i) + 1 });
  }
  // pytest collects a test_ function at the top of the module, or directly
  // inside a Test* class; a def nested in anything else isn't a test, and it
  // shows no ▶.
  const top = new Set(found.filter((r) => r.top).map((r) => r.line));
  const nested = withParents(found);
  return nested.filter((r) => r.type !== "test" || (r.chain.length === 1 ? top.has(r.line) : nested.some(
    (c) => c.type === "suite" && c.chain.length === r.chain.length - 1 && c.line < r.line && r.line <= c.end)));
}

const GO_TEST = /^func\s+(Test\w*)\s*\(\s*\w+\s+\*testing\.T\s*\)/;
const GO_MAIN = /^func\s+main\s*\(\s*\)/;

function goRunnables(lines, path) {
  const found = [];
  const isMain = lines.some((s) => /^package\s+main\b/.test(s));
  const isTest = /_test\.go$/.test(path);
  for (let i = 0; i < lines.length; i++) {
    let m;
    if (isTest && (m = GO_TEST.exec(lines[i]))) found.push(mk("test", [m[1]], i, blockEnd(lines, i)));
    else if (isMain && !isTest && GO_MAIN.test(lines[i])) found.push(mk("main", ["main"], i, blockEnd(lines, i)));
  }
  return found;
}

function packageRunnables(lines) {
  const out = [];
  const at = lines.findIndex((s) => /^\s*"scripts"\s*:\s*\{/.test(s));
  if (at < 0) return out;
  const ind = indentOf(lines[at]);
  // `"scripts": {}` on one line has nothing in it.
  if (/\{\s*\}/.test(lines[at])) return out;
  for (let i = at + 1; i < lines.length; i++) {
    const s = lines[i];
    if (/^\s*\}/.test(s) && indentOf(s) <= ind) break;
    const m = /^\s*"((?:\\.|[^"\\])+)"\s*:/.exec(s);
    if (m) out.push(mk("script", [m[1].replace(/\\(.)/g, "$1")], i, i));
  }
  return out;
}

// name param1 param2='x' *rest: deps — at column 0, `@` for a quiet recipe.
const JUST_RECIPE = /^@?([A-Za-z_][\w-]*)((?:\s+[^:]*?)?)\s*:(?!=)/;
const JUST_NOT = /^(?:set|alias|export|import|mod|if|else)\b/;

function justRunnables(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i];
    if (/^\s/.test(s) || JUST_NOT.test(s) || /^[\w-]+\s*:=/.test(s)) continue;
    const m = JUST_RECIPE.exec(s);
    if (!m || m[1].startsWith("_")) continue;
    if (i > 0 && /^\[(?:[^\]]*,\s*)?private\b/.test(lines[i - 1])) continue;
    // Only recipes that run bare: every parameter defaulted, or variadic `*`.
    const params = (m[2] ?? "").trim().split(/\s+/).filter(Boolean);
    if (params.some((p) => !p.includes("=") && !p.startsWith("*") && !p.startsWith("$*"))) continue;
    out.push(mk("recipe", [m[1]], i, blockEnd(lines, i)));
  }
  return out;
}

/// Past this the scan is not worth a keystroke — no test file is this long.
export const MAX_SCAN_LINES = 20_000;

/// Every runnable in `text`, in line order.
export function findRunnables(text, path) {
  const kind = fileKind(path);
  if (!kind) return [];
  const lines = String(text ?? "").split(/\r?\n/);
  if (lines.length > MAX_SCAN_LINES) return [];
  switch (kind) {
    case "js": return jsRunnables(lines);
    case "rust": return rustRunnables(lines, path);
    case "python": return pythonRunnables(lines);
    case "go": return goRunnables(lines, path);
    case "package": return packageRunnables(lines);
    case "just": return justRunnables(lines);
    default: return [];
  }
}

/// The runnable ⌃R means on `line`: the one whose ▶ is on it, else the
/// innermost one whose body holds it, else null (the whole file, in a test
/// file — the caller decides).
export function runnableAt(list, line) {
  const on = list.find((r) => r.line === line);
  if (on) return on;
  let best = null;
  for (const r of list) if (r.line <= line && line <= r.end && (!best || r.line >= best.line)) best = r;
  return best;
}

/// The runnables `parent` holds (suites and tests below it), parent excluded.
export const childrenOf = (list, parent) =>
  list.filter((r) => r !== parent && r.chain.length > parent.chain.length &&
    parent.chain.every((n, i) => r.chain[i] === n) && r.line > parent.line && r.line <= parent.end);

// --- Which runner, found in the project's files -----------------------------
//
// `fs` is { list(dir) → Promise<Set<name> | null>, read(path) → Promise<string | null> },
// so the same walk runs on this Mac or over SSH (runGutterUi.js answers it
// with fs_list / fs_read_text on the file's host). `top` bounds the walk —
// the workspace root; null walks to /.
//
// Answers { runner, root, source, … } or null:
//   runner   "bun" | "jest" | "vitest" | "cargo" | "pytest" | "go" |
//            "script" | "just" | "python"
//   root     the directory the command runs from
//   source   what gave it away, for the menu's "detected from …"

const dirOfPath = (p) => {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
};
const join = (dir, name) => (dir === "/" ? `/${name}` : `${dir}/${name}`);

async function ancestors(path, top, fs) {
  const out = [];
  let dir = dirOfPath(path);
  const stop = top ? top.replace(/\/+$/, "") || "/" : null;
  for (let n = 0; n < 32; n++) {
    out.push({ dir, names: (await fs.list(dir)) ?? new Set() });
    if (dir === "/" || dir === stop || (stop && !dir.startsWith(stop + "/"))) break;
    dir = dirOfPath(dir);
  }
  return out;
}

const firstWith = (dirs, test) => dirs.find((d) => [...d.names].some(test)) ?? null;
const has = (d, name) => d.names.has(name);

async function readJson(fs, path) {
  try {
    return JSON.parse((await fs.read(path)) ?? "null");
  } catch {
    return null;
  }
}

/// bun / pnpm / yarn / npm, from the lockfile nearest the file.
function packageManager(dirs) {
  for (const d of dirs) {
    if (has(d, "bun.lock") || has(d, "bun.lockb")) return "bun";
    if (has(d, "pnpm-lock.yaml")) return "pnpm";
    if (has(d, "yarn.lock")) return "yarn";
    if (has(d, "package-lock.json")) return "npm";
  }
  return "npm";
}

async function detectJs(path, text, dirs, fs) {
  const pm = packageManager(dirs);
  const pkgDir = firstWith(dirs, (n) => n === "package.json");
  const at = (d, runner, source) => ({ runner, root: d?.dir ?? dirOfPath(path), source, pm });
  // The config file nearest the file wins: it is what the runner itself reads.
  for (const d of dirs) {
    if (has(d, "bunfig.toml")) return at(d, "bun", "bunfig.toml");
    const v = [...d.names].find((n) => /^vitest\.config\.[cm]?[jt]s$/.test(n));
    if (v) return at(d, "vitest", v);
    const j = [...d.names].find((n) => /^jest\.config\.[cm]?[jt]s(?:on)?$/.test(n));
    if (j) return at(d, "jest", j);
    if (d === pkgDir) break; // a package's tests don't reach past the package
  }
  // Then what the file imports.
  if (/from\s+["']bun:test["']/.test(text)) return at(pkgDir, "bun", "imports bun:test");
  if (/from\s+["']vitest["']/.test(text)) return at(pkgDir, "vitest", "imports vitest");
  if (/from\s+["']@jest\/globals["']/.test(text)) return at(pkgDir, "jest", "imports @jest/globals");
  if (pkgDir) {
    const pkg = await readJson(fs, join(pkgDir.dir, "package.json"));
    const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };
    const script = String(pkg?.scripts?.test ?? "");
    if (/\bbun test\b/.test(script)) return at(pkgDir, "bun", "package.json scripts.test");
    if (/\bvitest\b/.test(script) || deps.vitest) return at(pkgDir, "vitest", "package.json devDependencies");
    if (/\bjest\b/.test(script) || deps.jest) return at(pkgDir, "jest", "package.json devDependencies");
    if (pm === "bun") return at(pkgDir, "bun", "bun.lock");
  }
  return null;
}

async function detectRust(path, dirs, fs) {
  for (const d of dirs) {
    if (!has(d, "Cargo.toml")) continue;
    const toml = (await fs.read(join(d.dir, "Cargo.toml"))) ?? "";
    if (!/^\s*\[package\]/m.test(toml)) continue; // a virtual workspace manifest
    const rel = path.slice(d.dir === "/" ? 1 : d.dir.length + 1);
    return { runner: "cargo", root: d.dir, source: "Cargo.toml", crate: rustTarget(rel) };
  }
  return null;
}

/// Where a file sits in its crate: the target it builds into (`--test x`,
/// `--bin x`, `--example x`, or the lib / main binary) and its module path,
/// which every test name in that target starts with.
export function rustTarget(rel) {
  let m;
  if ((m = /^tests\/([^/]+)\.rs$/.exec(rel)) || (m = /^tests\/([^/]+)\/main\.rs$/.exec(rel)))
    return { target: "test", name: m[1], mod: [] };
  if ((m = /^src\/bin\/([^/]+)\.rs$/.exec(rel)) || (m = /^src\/bin\/([^/]+)\/main\.rs$/.exec(rel)))
    return { target: "bin", name: m[1], mod: [] };
  if ((m = /^examples\/([^/]+)\.rs$/.exec(rel)) || (m = /^examples\/([^/]+)\/main\.rs$/.exec(rel)))
    return { target: "example", name: m[1], mod: [] };
  if (/^src\/(?:lib|main)\.rs$/.test(rel)) return { target: "crate", name: null, mod: [] };
  if (rel.startsWith("src/")) {
    const parts = rel.slice(4).replace(/\.rs$/, "").split("/");
    if (parts[parts.length - 1] === "mod") parts.pop();
    return { target: "crate", name: null, mod: parts };
  }
  return { target: "crate", name: null, mod: [] };
}

async function detectPython(path, kindOf, dirs, fs) {
  const launcherFor = (d) => {
    for (const x of dirs.slice(dirs.indexOf(d))) {
      if (has(x, "uv.lock")) return "uv";
      if (has(x, "poetry.lock")) return "poetry";
    }
    return null;
  };
  if (kindOf === "main") {
    const d = firstWith(dirs, (n) => n === "pyproject.toml") ?? dirs[dirs.length - 1];
    return { runner: "python", root: d.dir, source: "python", launcher: launcherFor(d) };
  }
  for (const d of dirs) {
    if (has(d, "pytest.ini")) return { runner: "pytest", root: d.dir, source: "pytest.ini", launcher: launcherFor(d) };
    for (const f of ["pyproject.toml", "setup.cfg", "tox.ini"]) {
      if (!has(d, f)) continue;
      const t = (await fs.read(join(d.dir, f))) ?? "";
      if (/^\s*\[(?:tool[.:])?pytest\b/m.test(t) || /\bpytest\b/.test(t))
        return { runner: "pytest", root: d.dir, source: f, launcher: launcherFor(d) };
    }
  }
  // No configuration names pytest: the project root (the nearest pyproject,
  // else the walk's top) and pytest's own discovery.
  const d = firstWith(dirs, (n) => n === "pyproject.toml" || n === "conftest.py") ?? dirs[dirs.length - 1];
  return { runner: "pytest", root: d.dir, source: "test_*.py", launcher: launcherFor(d) };
}

function detectGo(dirs) {
  const d = firstWith(dirs, (n) => n === "go.mod");
  return d ? { runner: "go", root: d.dir, source: "go.mod" } : null;
}

/// The runner for `path`, or null when the project doesn't say.
/// `type` is the runnable's type (a Python file's __main__ runs with python,
/// its tests with pytest).
export async function detectRunner(path, { text = "", type = null, top = null, fs }) {
  const kind = fileKind(path);
  if (!kind) return null;
  const dirs = await ancestors(path, top, fs);
  switch (kind) {
    case "js": return detectJs(path, text, dirs, fs);
    case "rust": return detectRust(path, dirs, fs);
    case "python": return detectPython(path, type, dirs, fs);
    case "go": return detectGo(dirs);
    case "package": return { runner: "script", root: dirOfPath(path), source: "package.json", pm: packageManager(dirs) };
    case "just": return { runner: "just", root: dirOfPath(path), source: path.slice(path.lastIndexOf("/") + 1) };
    default: return null;
  }
}

// --- The command -------------------------------------------------------------

/// `s` as a literal inside a regular expression.
export const regexEscape = (s) => String(s).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/// bun / jest / vitest `-t`: each target's full name (describe names and the
/// test's, joined by a space — what all three match against), anchored at
/// the start; a test ends there, a suite is followed by the space before its
/// tests' names.
export function jsNamePattern(targets) {
  const alts = targets.map((t) => regexEscape(t.chain.join(" ")) + (t.type === "suite" ? " " : "$"));
  return alts.length === 1 ? `^${alts[0]}` : `^(?:${alts.join("|")})`;
}

/// `rel` against `root`; `file` is absolute.
export function relPath(file, root) {
  const r = String(root ?? "").replace(/\/+$/, "");
  if (r && file.startsWith(r + "/")) return file.slice(r.length + 1);
  return file;
}

const exec = (pm, bin) => ({ bun: `bunx ${bin}`, pnpm: `pnpm exec ${bin}`, yarn: `yarn ${bin}` })[pm] ?? `npx ${bin}`;
const pyLauncher = (l, what) => (l === "uv" ? `uv run ${what}` : l === "poetry" ? `poetry run ${what}` : what);

/// Which reporter file a runner can write next to its usual output, and the
/// flag that asks for it. The run reads it back through fs_read_text: the
/// block's rows are the second source, because under tmux (the persistent
/// tier) the rows may be gone from xterm's buffer by the time the run ends.
export const REPORTERS = {
  bun: { format: "junit", ext: "xml", flag: (p) => `--reporter=junit --reporter-outfile=${shellQuote(p)}` },
  vitest: { format: "junit", ext: "xml", flag: (p) => `--reporter=default --reporter=junit --outputFile.junit=${shellQuote(p)}` },
  jest: { format: "jest-json", ext: "json", flag: (p) => `--json --outputFile=${shellQuote(p)}` },
  pytest: { format: "junit", ext: "xml", flag: (p) => `--junitxml=${shellQuote(p)}` },
};

/// The command for `targets` (runnables; empty = the whole file) under
/// detection `det`:
///   command   what a person would type in `det.root` — what "Copy command"
///             copies and the menu shows
///   typed     what is typed into the shell: `cd root && ` when `cwd` isn't
///             root, and the reporter flag when there is a `reporter` path
///   reporter  { path, format } or null
/// Null when the targets can't be run by this runner (nothing to run).
export function buildRun(det, targets, { file, cwd = null, reporter = null } = {}) {
  if (!det) return null;
  const rel = relPath(file, det.root);
  const q = shellQuote;
  const tests = targets.filter((t) => t.type === "test" || t.type === "suite");
  let command = null;
  switch (det.runner) {
    case "bun":
      command = `bun test ${q("./" + rel)}${tests.length ? ` -t ${q(jsNamePattern(tests))}` : ""}`;
      break;
    case "jest":
      command = `${exec(det.pm, "jest")} ${q(rel)}${tests.length ? ` -t ${q(jsNamePattern(tests))}` : ""}`;
      break;
    case "vitest":
      command = `${exec(det.pm, "vitest")} run ${q(rel)}${tests.length ? ` -t ${q(jsNamePattern(tests))}` : ""}`;
      break;
    case "cargo": {
      const c = det.crate ?? rustTarget(rel);
      const main = targets.find((t) => t.type === "main");
      if (main) {
        command = c.target === "bin" ? `cargo run --bin ${q(c.name)}`
          : c.target === "example" ? `cargo run --example ${q(c.name)}` : "cargo run";
        break;
      }
      const sel = c.target === "test" ? ` --test ${q(c.name)}` : c.target === "bin" ? ` --bin ${q(c.name)}`
        : c.target === "example" ? ` --example ${q(c.name)}` : "";
      const full = (t) => [...c.mod, ...t.chain].join("::");
      if (!tests.length) {
        // The whole file: its module path is the filter (a crate root has
        // none, and runs the target's every test).
        command = `cargo test${sel}${c.mod.length ? ` ${q(c.mod.join("::") + "::")}` : ""}`;
      } else if (tests.length === 1 && tests[0].type === "suite") {
        command = `cargo test${sel} ${q(full(tests[0]) + "::")}`;
      } else if (tests.every((t) => t.type === "test")) {
        // --exact: `resizes` must not also run `resizes_back`.
        command = tests.length === 1
          ? `cargo test${sel} ${q(full(tests[0]))} -- --exact`
          : `cargo test${sel} -- --exact ${tests.map((t) => q(full(t))).join(" ")}`;
      } else {
        command = `cargo test${sel} -- ${tests.map((t) => q(full(t) + (t.type === "suite" ? "::" : ""))).join(" ")}`;
      }
      break;
    }
    case "pytest": {
      const ids = tests.length ? tests.map((t) => q(`${rel}::${t.chain.join("::")}`)) : [q(rel)];
      command = `${pyLauncher(det.launcher, det.launcher ? "pytest" : "python3 -m pytest")} ${ids.join(" ")}`;
      break;
    }
    case "python":
      command = `${pyLauncher(det.launcher, "python3")} ${q(rel)}`;
      break;
    case "go": {
      const dir = rel.includes("/") ? `./${rel.slice(0, rel.lastIndexOf("/"))}` : ".";
      if (targets.some((t) => t.type === "main")) {
        command = `go run ${q(dir)}`;
        break;
      }
      // Go test names are identifiers: nothing in them needs escaping.
      const names = tests.map((t) => t.chain[0]);
      const run = !names.length ? "" : names.length === 1 ? ` -run ${q(`^${names[0]}$`)}` : ` -run ${q(`^(${names.join("|")})$`)}`;
      command = `go test -v${run} ${q(dir)}`;
      break;
    }
    case "script": {
      const s = targets.find((t) => t.type === "script");
      if (!s) return null;
      command = det.pm === "yarn" ? `yarn run ${q(s.name)}` : `${det.pm ?? "npm"} run ${q(s.name)}`;
      break;
    }
    case "just": {
      const r = targets.find((t) => t.type === "recipe");
      if (!r) return null;
      command = `just ${q(r.name)}`;
      break;
    }
    default:
      return null;
  }
  const rep = reporter && REPORTERS[det.runner] ? { path: reporter, format: REPORTERS[det.runner].format } : null;
  const withFlag = rep ? `${command} ${REPORTERS[det.runner].flag(rep.path)}` : command;
  const here = cwd && cwd.replace(/\/+$/, "") === det.root.replace(/\/+$/, "");
  // `cd … &&` rather than a subshell: `( … )` is command substitution in fish.
  const typed = here ? withFlag : `cd ${q(det.root)} && ${withFlag}`;
  return { command, typed, reporter: rep };
}

/// How the menu names a runner.
export const RUNNER_LABEL = {
  bun: "bun test", jest: "jest", vitest: "vitest", cargo: "cargo", pytest: "pytest",
  go: "go test", python: "python", script: "package script", just: "just",
};
