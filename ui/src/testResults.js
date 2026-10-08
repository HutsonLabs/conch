// The run / test gutter (#9) — the pure half of "what happened": a run's
// report, in whichever form the runner left it, read into per-test results,
// and those results put back on the runnables (runnables.js) they belong to.
// No DOM, no Tauri; ui/test/testResults.test.js feeds it real-shaped bun,
// jest, vitest, cargo, pytest and go output.
//
// Two sources, best first:
//   1. The reporter file the run asked for (runnables.js REPORTERS): JUnit
//      XML from bun / vitest / pytest, jest's --json. Written by the runner,
//      read back with fs_read_text on the file's host, so it is whole even
//      when the terminal's rows aren't — under tmux (the persistent tier) a
//      long run's early rows may already be gone from xterm's buffer when
//      OSC 133 D arrives.
//   2. The block's output (#2's block.output()), parsed per runner — the
//      only source for cargo and go, and the fallback for the rest. Where a
//      reporter file had the outcomes but not the words, the text's failure
//      messages are merged in by name.
// With neither, the exit code still says pass or fail for what was run
// (mergeResults' degrade): the gutter never claims more than it knows.
//
// A result is { chain, status, message, file, line, durationMs }:
//   chain     names from the outermost suite down, as the runner reports them
//   status    "pass" | "fail" | "skip"
//   message   the failure text (plain, ANSI already gone in the terminal's
//             rows; the XML entities decoded), "" otherwise
//   file/line where the failure was raised, when the report says

import { fmtDur, fenceFor } from "./blocks.js";

// --- JUnit XML --------------------------------------------------------------

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s) => String(s ?? "").replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] === "#") {
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : m;
  }
  return ENT[e] ?? m;
});

function attrs(s) {
  const out = {};
  for (const m of String(s).matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) out[m[1]] = decode(m[3] ?? m[4]);
  return out;
}

/// A suite whose name is a file (or the runner's own wrapper) is not a
/// describe: it never appears in a test's chain.
const fileSuite = (a) => !a.name || a.name === a.file || /[/\\]/.test(a.name) ||
  /\.(?:[cm]?[jt]sx?|py|rs|go)$/.test(a.name) || /^(?:bun test|pytest|vitest tests|jest tests)$/.test(a.name);

/// pytest's classname is "pkg.module.TestClass" (or just the module): the
/// class is the last segment when it looks like one.
const pyClass = (classname) => {
  const last = String(classname ?? "").split(".").pop();
  return /^Test/.test(last) ? [last] : [];
};

/// JUnit XML → results. `nameSep` splits a test name that carries its own
/// chain (vitest writes "outer > inner > test" into one name); `flavor`
/// "pytest" reads the class out of classname.
export function parseJUnit(xml, { nameSep = null, flavor = null } = {}) {
  const out = [];
  const stack = [];
  let cur = null;
  let body = null; // collecting a <failure>/<error> text
  const re = /<(\/?)(testsuites|testsuite|testcase|failure|error|skipped|system-out|system-err)\b([^>]*?)(\/?)>|<!\[CDATA\[([\s\S]*?)\]\]>|([^<]+)/g;
  for (const m of String(xml ?? "").matchAll(re)) {
    const [, close, tag, rest, selfClose, cdata, text] = m;
    if (cdata != null || text != null) {
      if (body) body.text += cdata ?? decode(text);
      continue;
    }
    if (tag === "testsuite") {
      if (close) stack.pop();
      else if (!selfClose) {
        const a = attrs(rest);
        stack.push(fileSuite(a) ? null : a.name);
      }
    } else if (tag === "testcase") {
      if (close) {
        if (cur) out.push(cur);
        cur = null;
        continue;
      }
      const a = attrs(rest);
      let chain = [...stack.filter((s) => s != null)];
      if (flavor === "pytest") chain = pyClass(a.classname);
      const names = nameSep && a.name?.includes(nameSep) ? a.name.split(nameSep) : [a.name ?? ""];
      chain.push(...names);
      const t = {
        chain, status: "pass", message: "",
        file: a.file ?? null, line: null,
        durationMs: a.time != null && a.time !== "" ? Math.round(parseFloat(a.time) * 1000) : null,
      };
      if (selfClose) out.push(t);
      else cur = t;
    } else if ((tag === "failure" || tag === "error") && cur) {
      if (close) {
        if (body) finishFailure(cur, body);
        body = null;
        continue;
      }
      cur.status = "fail";
      const a = attrs(rest);
      body = { message: a.message ?? "", text: "" };
      if (selfClose) {
        finishFailure(cur, body);
        body = null;
      }
    } else if (tag === "skipped" && cur) {
      cur.status = "skip";
    }
  }
  return out;
}

function finishFailure(t, { message, text }) {
  const full = text.trim() || message.trim();
  t.message = message.trim() && text.trim() && !text.includes(message.trim().split("\n")[0])
    ? `${message.trim()}\n${text.trim()}` : full;
  const at = failureLocation(full);
  if (at) Object.assign(t, at);
}

/// The last "file:line" in a failure's text that names a source file — the
/// frame nearest the assertion is the first one a stack prints, a pytest
/// report puts it at the end; both forms are tried. Returns { file, line }.
export function failureLocation(text) {
  const s = String(text ?? "");
  // "at <anonymous> (/abs/a.test.js:8:15)", "at a.test.js:8:15", "❯ a.test.js:8:15",
  // "panicked at src/lib.rs:14:9:", "split_test.go:14:", "tests/test_a.py:9: AssertionError"
  const frame = /(?:\(|\bat\s+|❯\s+|^\s*)((?:[\w.@~-]*\/)*[\w.@-]+\.(?:[cm]?[jt]sx?|py|rs|go)):(\d+)(?::\d+)?/gm;
  const hits = [...s.matchAll(frame)].filter((m) => !/node_modules|node:internal/.test(m[1]));
  if (!hits.length) return null;
  // Jest / bun / vitest print the assertion's frame first; pytest's "file:N:
  // Error" line closes its section.
  const pick = /^\s*[\w./-]+\.py:\d+: \w/m.test(s) ? hits[hits.length - 1] : hits[0];
  return { file: pick[1], line: parseInt(pick[2], 10) };
}

// --- jest --json --------------------------------------------------------------

export function parseJestJson(json) {
  let data;
  try {
    data = typeof json === "string" ? JSON.parse(json) : json;
  } catch {
    return [];
  }
  const out = [];
  for (const f of data?.testResults ?? []) {
    for (const a of f.assertionResults ?? []) {
      const message = (a.failureMessages ?? []).join("\n").trim();
      const t = {
        chain: [...(a.ancestorTitles ?? []), a.title],
        status: a.status === "passed" ? "pass" : a.status === "failed" ? "fail" : "skip",
        message, file: f.name ?? null, line: null, durationMs: a.duration ?? null,
      };
      const at = message ? failureLocation(message) : null;
      if (at) Object.assign(t, at);
      out.push(t);
    }
  }
  return out;
}

// --- bun / jest / vitest text -------------------------------------------------
//
//   bun     ✓ splitTree > splits a leaf [0.02ms]        (pass) … without color
//           ✗ splitTree > resizes the ratio [0.08ms]    (fail) …
//           with the failure's frame and message printed just above its line
//   jest    splitTree                                   (a describe, by indent)
//             ✓ splits a leaf (2 ms)
//             ✕ resizes the ratio (3 ms)
//           and later  ● splitTree › resizes the ratio  + the message
//   vitest  ✓ a.test.js > splitTree > splits a leaf
//           × a.test.js > splitTree > resizes the ratio 3ms
//           and later  FAIL  a.test.js > splitTree > resizes the ratio + message

const PASS = /^(\s*)(?:✓|✔|√|\(pass\))\s+(.*)$/;
const FAIL = /^(\s*)(?:✗|✕|×|✘|\(fail\))\s+(.*)$/;
const SKIP = /^(\s*)(?:»|○|↓|✎|\(skip\)|\(todo\))\s+(?:skipped\s+|todo\s+)?(.*)$/;
// Trailing timings: bun "[0.08ms]", jest "(3 ms)", vitest "3ms".
const timing = /\s+(?:\[([\d.]+)(ms|s)\]|\(([\d.]+) ?(ms|s)\)|([\d.]+)(ms|s))\s*$/;

function stripTiming(s) {
  const m = timing.exec(s);
  if (!m) return { name: s.trim(), ms: null };
  const n = parseFloat(m[1] ?? m[3] ?? m[5]);
  const unit = m[2] ?? m[4] ?? m[6];
  return { name: s.slice(0, m.index).trim(), ms: Math.round(unit === "s" ? n * 1000 : n) };
}

const splitChain = (name) => {
  for (const sep of [" > ", " › "]) if (name.includes(sep)) return name.split(sep).map((x) => x.trim());
  return [name];
};
const dropFileHead = (chain) => (chain.length > 1 && /\.[cm]?[jt]sx?$/.test(chain[0]) ? chain.slice(1) : chain);

export function parseJsText(text) {
  const lines = String(text ?? "").replace(/\r/g, "").split("\n");
  const out = [];
  const headers = []; // jest: describe names by indent
  let pending = []; // bun: the lines since the last result — a failure's report
  const failures = new Map(); // chain key → message, from jest ● / vitest FAIL sections
  let section = null;
  const closeSection = () => {
    if (section) failures.set(section.key, section.lines.join("\n").trim());
    section = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\s+$/, "");
    // jest's "● a › b" / vitest's " FAIL  file > a > b" open a failure's text.
    let m = /^\s*●\s+(.+)$/.exec(line) ?? /^\s*FAIL\s+(\S.*>\s.*)$/.exec(line);
    if (m && !/Test suite failed to run/.test(m[1])) {
      closeSection();
      section = { key: dropFileHead(splitChain(m[1].trim())).join("\u0000"), lines: [] };
      continue;
    }
    if (section) {
      if (/^\s*(?:Test Suites:|Tests:|Test Files|⎯{3,}|Snapshots:)/.test(line)) closeSection();
      else {
        section.lines.push(line);
        continue;
      }
    }
    const kind = (m = PASS.exec(line)) ? "pass" : (m = FAIL.exec(line)) ? "fail" : (m = SKIP.exec(line)) ? "skip" : null;
    if (kind) {
      const indent = m[1].length;
      const { name, ms } = stripTiming(m[2]);
      // vitest's file line ("✓ a.test.js (3 tests) 5ms") is a file, not a test.
      if (/^\S+\.[cm]?[jt]sx?\s+\(\d+ tests?/.test(name)) {
        pending = [];
        continue;
      }
      let chain = dropFileHead(splitChain(name));
      if (chain.length === 1) {
        while (headers.length && headers[headers.length - 1].indent >= indent) headers.pop();
        chain = [...headers.map((h) => h.name), chain[0]];
      }
      const t = { chain, status: kind, message: "", file: null, line: null, durationMs: ms };
      if (kind === "fail" && pending.length) {
        t.message = pending.join("\n").trim();
        const at = failureLocation(t.message);
        if (at) Object.assign(t, at);
      }
      out.push(t);
      pending = [];
      continue;
    }
    // A file's own line (jest's " FAIL  src/a.test.js", bun's "a.test.js:")
    // starts a new tree.
    if (/^\s*(?:PASS|FAIL)\s+\S/.test(line) || /^\S.*\.[cm]?[jt]sx?:$/.test(line)) {
      headers.length = 0;
      pending = [];
      continue;
    }
    // A bare indented line with results below it is a jest describe header.
    const h = /^(\s+)(\S.*)$/.exec(line);
    if (h && headers.length < 16 && !/^\s*(?:\d+\s*\||at\s|Expected|Received|error:|>|\^|[-+]\s)/.test(line) && inJestTree(lines, i)) {
      const indent = h[1].length;
      while (headers.length && headers[headers.length - 1].indent >= indent) headers.pop();
      headers.push({ indent, name: h[2].trim() });
      pending = [];
      continue;
    }
    pending.push(line);
  }
  closeSection();
  for (const t of out) {
    const msg = failures.get(t.chain.join("\u0000"));
    if (t.status === "fail" && msg && !t.message) {
      t.message = msg;
      const at = failureLocation(msg);
      if (at) Object.assign(t, at);
    }
  }
  return out;
}

/// Whether line `i` sits in a jest result tree: the next non-blank line
/// after it is a result mark or another (deeper) header.
function inJestTree(lines, i) {
  for (let j = i + 1; j < lines.length && j < i + 40; j++) {
    const s = lines[j].replace(/\s+$/, "");
    if (!s) continue;
    if (PASS.test(s) || FAIL.test(s) || SKIP.test(s)) return /^\s*(?:✓|✕|○|✔)/.test(s) && !/[>›]/.test(s);
    if (!/^\s+\S/.test(s)) return false;
  }
  return false;
}

// --- cargo test ---------------------------------------------------------------

export function parseCargo(text) {
  const lines = String(text ?? "").replace(/\r/g, "").split("\n");
  const out = [];
  const byName = new Map();
  for (const line of lines) {
    const m = /^test (\S+) \.\.\. (ok|FAILED|ignored)\b/.exec(line);
    if (!m) continue;
    const t = {
      chain: m[1].split("::"), status: m[2] === "ok" ? "pass" : m[2] === "FAILED" ? "fail" : "skip",
      message: "", file: null, line: null, durationMs: null,
    };
    out.push(t);
    byName.set(m[1], t);
  }
  // ---- name stdout ---- sections carry the panic.
  let cur = null;
  let buf = [];
  const flush = () => {
    if (!cur) return;
    const t = byName.get(cur);
    if (t) {
      const body = buf.join("\n").replace(/\nnote: run with `RUST_BACKTRACE=1`[^\n]*/, "").trim();
      // 1.73+: "thread 'x' (123) panicked at src/lib.rs:14:9:\nmessage"
      // before: "thread 'x' panicked at 'message', src/lib.rs:14:9"
      const nu = /panicked at ([^\s:]+\.rs):(\d+):\d+:\n([\s\S]*)/.exec(body);
      const old = /panicked at '([\s\S]*?)', ([^\s:]+\.rs):(\d+):\d+/.exec(body);
      if (nu) Object.assign(t, { file: nu[1], line: +nu[2], message: nu[3].trim() });
      else if (old) Object.assign(t, { file: old[2], line: +old[3], message: old[1].trim() });
      else t.message = body;
    }
    cur = null;
    buf = [];
  };
  for (const line of lines) {
    const h = /^---- (\S+) stdout ----$/.exec(line);
    if (h) {
      flush();
      cur = h[1];
      continue;
    }
    if (cur && (/^failures:$/.test(line) || /^test result:/.test(line))) {
      flush();
      continue;
    }
    if (cur) buf.push(line);
  }
  flush();
  return out;
}

// --- pytest -------------------------------------------------------------------

export function parsePytest(text) {
  const lines = String(text ?? "").replace(/\r/g, "").split("\n");
  const out = [];
  const byKey = new Map();
  const chainOf = (nodeid) => nodeid.split("::").slice(1);
  const add = (nodeid, status) => {
    const chain = chainOf(nodeid);
    if (!chain.length) return null;
    const key = chain.join("\u0000");
    let t = byKey.get(key);
    if (!t) {
      t = { chain, status, message: "", file: nodeid.split("::")[0], line: null, durationMs: null };
      byKey.set(key, t);
      out.push(t);
    } else if (status === "fail") t.status = "fail";
    return t;
  };
  for (const line of lines) {
    // -v:  tests/test_a.py::TestSplit::test_close PASSED   [ 50%]
    const v = /^(\S+\.py::\S+)\s+(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\b/.exec(line);
    if (v) add(v[1], v[2] === "PASSED" || v[2] === "XFAIL" || v[2] === "XPASS" ? "pass" : v[2] === "SKIPPED" ? "skip" : "fail");
    // short summary:  FAILED tests/test_a.py::test_ratio - assert 0.9 == 0.85
    const s = /^(FAILED|ERROR) (\S+\.py::\S+)(?: - (.*))?$/.exec(line);
    if (s) {
      const t = add(s[2], "fail");
      if (t && s[3] && !t.message) t.message = s[3];
    }
  }
  // ____ TestSplit.test_close ____ sections: the E lines and the file:line.
  let cur = null;
  let buf = [];
  const flush = () => {
    if (!cur) return;
    const name = cur.split(".");
    const t = out.find((x) => x.chain.join(".") === cur) ??
      out.find((x) => x.chain[x.chain.length - 1] === name[name.length - 1]) ?? add(`?::${name.join("::")}`, "fail");
    if (t.file === "?") t.file = null;
    const body = buf.join("\n").trim();
    t.status = "fail";
    t.message = body;
    const at = failureLocation(body);
    if (at) Object.assign(t, at);
    cur = null;
    buf = [];
  };
  for (const line of lines) {
    const h = /^_{3,} (\S+) _{3,}$/.exec(line);
    if (h) {
      flush();
      cur = h[1];
      continue;
    }
    if (cur && /^={3,}/.test(line)) {
      flush();
      continue;
    }
    if (cur) buf.push(line);
  }
  flush();
  return out;
}

// --- go test -v -----------------------------------------------------------------

export function parseGo(text) {
  const lines = String(text ?? "").replace(/\r/g, "").split("\n");
  const out = [];
  const logs = new Map(); // test → its indented log lines
  let running = null;
  for (const line of lines) {
    const r = /^=== (?:RUN|CONT|PAUSE)\s+(\S+)/.exec(line);
    if (r) {
      running = r[1];
      continue;
    }
    const d = /^\s*--- (PASS|FAIL|SKIP): (\S+) \(([\d.]+)s\)/.exec(line);
    if (d) {
      const message = (logs.get(d[2]) ?? []).join("\n").trim();
      const t = {
        chain: d[2].split("/"), status: d[1] === "PASS" ? "pass" : d[1] === "FAIL" ? "fail" : "skip",
        message, file: null, line: null, durationMs: Math.round(parseFloat(d[3]) * 1000),
      };
      const at = /^\s*([\w.-]+\.go):(\d+): ?([\s\S]*)$/.exec(message);
      if (at) Object.assign(t, { file: at[1], line: +at[2], message: at[3].trim() });
      out.push(t);
      continue;
    }
    if (running && /^\s{4,}\S/.test(line)) {
      if (!logs.has(running)) logs.set(running, []);
      logs.get(running).push(line.trim());
    }
  }
  return out;
}

/// The text parser for a runner.
export function parseOutput(runner, text) {
  switch (runner) {
    case "bun": case "jest": case "vitest": return parseJsText(text);
    case "cargo": return parseCargo(text);
    case "pytest": return parsePytest(text);
    case "go": return parseGo(text);
    default: return [];
  }
}

/// The reporter file for a runner, parsed.
export function parseReport(runner, format, text) {
  if (!text || !String(text).trim()) return [];
  if (format === "jest-json") return parseJestJson(text);
  if (format === "junit") {
    return parseJUnit(text, runner === "vitest" ? { nameSep: " > " } : runner === "pytest" ? { flavor: "pytest" } : {});
  }
  return [];
}

/// Both sources, the report first: its outcomes win, and a failure it
/// recorded without words borrows them (and the line) from the text.
export function combine(report, text) {
  if (!report.length) return text;
  const words = new Map(text.filter((t) => t.status === "fail").map((t) => [t.chain.join("\u0000"), t]));
  return report.map((t) => {
    if (t.status !== "fail") return t;
    const w = words.get(t.chain.join("\u0000"));
    if (!w) return t;
    return { ...t, message: t.message || w.message, file: t.line ? t.file : w.file, line: t.line ?? w.line };
  });
}

// --- Results onto runnables ----------------------------------------------------

/// pytest's parametrized ids ("test_x[1-2]") and go's subtests ("TestX/case")
/// report under the runnable that wrote them.
const norm = (chain) => {
  const c = chain.map((n) => String(n).replace(/\[[^\]]*\]$/, ""));
  return c;
};

const sameTail = (long, short) =>
  long.length >= short.length && short.every((n, i) => long[long.length - short.length + i] === n);

/// The runnable a result belongs to: the test whose chain is the result's,
/// else (cargo's module prefix, go's subtests) one whose chain ends the
/// result's or starts it — and only when that is unambiguous.
export function matchResult(tests, chain) {
  const c = norm(chain);
  const exact = tests.find((t) => t.chain.length === c.length && t.chain.every((n, i) => n === c[i]));
  if (exact) return exact;
  const tail = tests.filter((t) => sameTail(c, t.chain));
  if (tail.length === 1) return tail[0];
  // go's TestTable/case_one → TestTable
  const head = tests.filter((t) => t.chain.length < c.length && t.chain.every((n, i) => n === c[i]));
  if (head.length) return head.sort((a, b) => b.chain.length - a.chain.length)[0];
  return null;
}

/// Is `file` (as a report spelled it: absolute, root-relative, or a bare
/// name) the file at `path`?
export function sameFile(file, path) {
  if (!file) return false;
  const f = String(file).replace(/^\.\//, "");
  return path === f || path.endsWith("/" + f);
}

/// One line of a failure, for the inline note: the assertion's own words
/// rather than the stack.
export function shortMessage(message) {
  const s = String(message ?? "").replace(/\r/g, "");
  const exp = /^\s*Expected:?\s+(.+)$/m.exec(s);
  const rec = /^\s*Received:?\s+(.+)$/m.exec(s);
  let out;
  if (exp && rec) out = `Expected ${exp[1].trim()} · Received ${rec[1].trim()}`;
  else if (rec) out = `Received ${rec[1].trim()}`;
  else {
    const left = /^\s*left:\s+(.+)$/m.exec(s);
    const right = /^\s*right:\s+(.+)$/m.exec(s);
    const e = s.split("\n").filter((l) => /^E\s/.test(l)).map((l) => l.slice(1).trim()).filter(Boolean);
    if (left && right) out = `left ${left[1].trim()} · right ${right[1].trim()}`;
    else if (e.length) out = e[0];
    else {
      const first = s.split("\n").map((l) => l.trim()).find((l) =>
        l && !/^(?:\d+\s*\||>?\s*\d+\s*\||\^|at\s|❯|thread\s|AssertionError$|Error$)/.test(l));
      out = first ?? "";
    }
  }
  out = out.replace(/^(?:AssertionError|Error|error):\s*/, "").replace(/\s+/g, " ").trim();
  return out.length > 140 ? out.slice(0, 139) + "…" : out;
}

/// "2 passed · 1 failed · 0.4s" (nothing for a zero, skipped only when some).
export function summaryText({ passed = 0, failed = 0, skipped = 0, durationMs = null }) {
  const parts = [`${passed} passed`];
  if (failed || !skipped) parts.push(`${failed} failed`);
  if (skipped) parts.push(`${skipped} skipped`);
  if (durationMs != null) parts.push(fmtDur(durationMs));
  return parts.join(" · ");
}

/// A run's results on the file's runnables. Answers a Map id → entry:
///   { status, short, message, failLine, at, durationMs, summary? }
/// `failLine` is the failing line relative to the runnable's own (so it
/// moves with the test as lines are typed above), null when the failure
/// was raised elsewhere (a helper in another file).
///
/// `scope` is the runnables the run covered (the targets and everything
/// in them; every runnable for a whole-file run): only those are replaced.
/// When the parse found nothing for a test in scope, the exit code decides
/// — 0 is a pass for everything run, anything else marks what was run as
/// failed, with "exit N" for its message: the honest floor when neither a
/// reporter file nor the rows survived.
export function mergeResults({ runnables, scope, results, exit, path, at, durationMs }) {
  const tests = runnables.filter((r) => r.type === "test");
  const out = new Map();
  const per = new Map(); // test id → its results
  for (const res of results) {
    const t = matchResult(tests, res.chain);
    if (!t || !scope.has(t.id)) continue;
    if (!per.has(t.id)) per.set(t.id, []);
    per.get(t.id).push(res);
  }
  const parsedAny = per.size > 0;
  for (const t of tests) {
    if (!scope.has(t.id)) continue;
    const rs = per.get(t.id);
    if (!rs) {
      if (parsedAny && exit !== 0) continue; // not reported: filtered out, or never reached
      if (exit == null) continue;
      out.set(t.id, exit === 0
        ? { status: "pass", short: "", message: "", failLine: null, at, durationMs: null }
        : { status: "fail", short: `exit ${exit}`, message: "", failLine: null, at, durationMs: null, degraded: true });
      continue;
    }
    const failed = rs.find((r) => r.status === "fail");
    const status = failed ? "fail" : rs.every((r) => r.status === "skip") ? "skip" : "pass";
    const ms = rs.reduce((n, r) => (r.durationMs == null ? n : (n ?? 0) + r.durationMs), null);
    let failLine = null;
    if (failed?.line && (!failed.file || sameFile(failed.file, path)) && failed.line >= t.line && failed.line <= t.end)
      failLine = failed.line - t.line;
    out.set(t.id, {
      status, short: failed ? shortMessage(failed.message) || "failed" : "",
      message: failed?.message ?? "", failLine, at, durationMs: ms,
    });
  }
  // Suites, and mains / scripts / recipes, which only the exit code speaks for.
  for (const r of runnables) {
    if (!scope.has(r.id) || r.type === "test") continue;
    if (r.type !== "suite") {
      if (exit != null) out.set(r.id, { status: exit === 0 ? "pass" : "fail", short: exit === 0 ? "" : `exit ${exit}`,
        message: "", failLine: null, at, durationMs });
      continue;
    }
    const kids = tests.filter((t) => out.has(t.id) && t.line > r.line && t.line <= r.end &&
      r.chain.every((n, i) => t.chain[i] === n));
    if (!kids.length) {
      if (exit != null && !parsedAny) out.set(r.id, { status: exit === 0 ? "pass" : "fail", short: exit === 0 ? "" : `exit ${exit}`,
        message: "", failLine: null, at, durationMs, degraded: exit !== 0 });
      continue;
    }
    const n = { passed: 0, failed: 0, skipped: 0 };
    let ms = null;
    for (const k of kids) {
      const e = out.get(k.id);
      n[e.status === "pass" ? "passed" : e.status === "fail" ? "failed" : "skipped"]++;
      if (e.durationMs != null) ms = (ms ?? 0) + e.durationMs;
    }
    out.set(r.id, {
      status: n.failed ? "fail" : n.passed ? "pass" : "skip", short: "", message: "", failLine: null, at,
      durationMs: ms ?? durationMs,
      summary: summaryText({ ...n, durationMs: ms ?? durationMs }),
    });
  }
  return out;
}

/// "09:14", the run's wall-clock time as the inline note shows it.
export const clockOf = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/// "Ask agent to fix": the test, where it is, the failure, and the command
/// that reproduces it — one message, typed into the agent's TUI and never
/// submitted, so the user can add to it before pressing ↩.
export function fixMessage({ name, file, line, message = "", command = "", exit = null }) {
  const body = String(message ?? "").trim().split("\n").slice(-80).join("\n");
  const fence = fenceFor(body);
  const where = line ? `${file}:${line}` : file;
  const parts = [`The test \`${name}\` fails (${where}). Please fix it.`];
  if (body) parts.push(`${fence}console\n${body}\n${fence}`);
  if (command) parts.push(`Reproduce with: ${command}${exit != null ? ` (exit ${exit})` : ""}`);
  return parts.join("\n\n");
}

// --- Knowing the run's block when it finishes ---------------------------------

const squash = (s) => String(s ?? "").replace(/\s+/g, "");

/// Is `screen` — a finished block's command as read off the shell's rows
/// (terminals.js readCommandText) — the run that typed `built`
/// (runnables.js buildRun)? The rows are not the typed text: a zsh RPROMPT
/// ("10:42", a git branch) can trail the command on its row, a prompt the
/// shell didn't mark with B can lead it, and a long command wraps, its rows
/// joined with no space where the break fell on one. So whitespace is
/// dropped from both sides and the command only has to appear somewhere in
/// the rows — the reporter's unique /tmp path where the run has one, else
/// the command itself (`typed` contains it). A command the rows couldn't
/// give ("") is taken as the run's: it was typed into a shell that was
/// idle, so the next block to finish there is it.
export function isRunCommand(screen, built) {
  const s = squash(screen);
  if (!s) return true;
  if (built?.reporter?.path && s.includes(squash(built.reporter.path))) return true;
  const cmd = squash(built?.command);
  return !!cmd && s.includes(cmd);
}

/// How many watch ticks a run's shell may sit at its prompt with no result
/// arrived before the gutter stops waiting: a short grace once it was seen
/// running (its D came and wasn't recognised), a longer one when it never
/// was (no shell integration, so no block will ever come — or a run too
/// quick for the watch to catch).
export const IDLE_TICKS = { afterRun: 2, neverRan: 5 };

/// One tick of the watch over a run's shell: `shell` is its runShells() row
/// now, or null once it closed. The next state, and — when the gutter
/// should give up waiting — why: "closed" | "idle".
export function watchTick(state, shell) {
  if (!shell) return { state, stop: "closed" };
  if (shell.running) return { state: { sawRunning: true, idle: 0 }, stop: null };
  const next = { sawRunning: !!state?.sawRunning, idle: (state?.idle ?? 0) + 1 };
  const limit = next.sawRunning ? IDLE_TICKS.afterRun : IDLE_TICKS.neverRan;
  return { state: next, stop: next.idle >= limit ? "idle" : null };
}
