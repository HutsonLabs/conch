// Content-aware folding for tool results.
//
// A tool result used to be one thing to the transcript: characters. The first
// TOOL_RESULT_CLIP of them rendered, the rest waited behind "show N more"
// (clip.js). That is honest but blind — the 4,000th character of a 40-line
// diff, a 300-file grep and a test run that failed twice all get cut in the
// same place, and in every one of those cases the part worth reading is
// *structurally* identifiable and usually short. Five failing assertions are
// the whole message of a 200KB test log; the clip shows whichever 4,000
// characters happened to come first.
//
// So results are classified and rendered per kind, with the folding placed
// where the content says it belongs: hunks for diffs, failures-first for test
// runs, per-file groups for grep hits, a tree for JSON, message-plus-top-frames
// for a stack trace. Everything else — the great majority — takes exactly the
// old path, byte for byte.
//
// Three rules hold the design together:
//
//   1. Unknown is the default, and misclassifying costs more than not
//      classifying. Every detector wants a strong marker (a @@ hunk header, a
//      framework's own summary line, a parse that actually succeeded); a
//      renderer that finds less than it expected returns null and the caller
//      falls back to setClippedText. Nothing can be lost by guessing wrong,
//      only by guessing right and hiding the wrong half.
//   2. Nothing becomes unreachable. Every fold opens, and every classified
//      result carries a "raw" toggle that swaps in the untouched text under
//      the same clip the unknown case gets.
//   3. Classification is cheap. It runs on *every* tool result, some of them
//      megabytes, on the same thread that is painting a live stream — so the
//      detectors read a bounded head sample (SNIFF_CHARS / SNIFF_LINES) rather
//      than regexing the whole string, and anything past CLASSIFY_MAX is
//      declared unknown without being looked at at all.
//
// The classifier and the per-kind parsers are pure and pinned by
// ui/test/resultFold.test.js; DOM construction is the second half of the file,
// mirroring focusFold.js and shellBlock.js.
import { div, el, mkBtn } from "./dom.js";
import { asButton } from "./a11y.js";
import { setClippedText, TOOL_RESULT_CLIP } from "./clip.js";
import { renderHunkDiff } from "./diff.js";
import { parseUnifiedDiff } from "./gitHunks.js";

// --- Cost bounds -----------------------------------------------------------

/// Past this, a result is unknown by fiat. The rich renderers walk every line
/// of what they accept, so the ceiling on classification is also the ceiling
/// on rendering — and a result this big is one nobody reads top to bottom
/// anyway, which is precisely what the clip's "show more" is for.
export const CLASSIFY_MAX = 200_000;
/// How much of the head the shape detectors look at. Output that is going to
/// be a diff/test/grep listing announces itself immediately; a marker that
/// only shows up 8KB in is not the shape of the result, it's a passenger.
const SNIFF_CHARS = 8_000;
const SNIFF_LINES = 80;
/// JSON.parse is fast, but the *tree* is DOM, and a 100KB document is already
/// thousands of nodes. Bigger than this stays text.
const JSON_MAX = 100_000;
/// Below this there is nothing to fold — the whole thing already fits.
const MIN_LEN = 60;

/// The head sample every shape detector works from: at most SNIFF_LINES lines
/// out of at most SNIFF_CHARS characters, with the final line dropped when the
/// slice cut it in half (a half-line matches nothing honestly).
export function sniffLines(text) {
  const s = typeof text === "string" ? text : String(text ?? "");
  const head = s.length > SNIFF_CHARS ? s.slice(0, SNIFF_CHARS) : s;
  const lines = head.split("\n");
  if (head.length < s.length) lines.pop();
  return lines.length > SNIFF_LINES ? lines.slice(0, SNIFF_LINES) : lines;
}

// --- Classification --------------------------------------------------------

/// What kind of thing this result is: "diff" | "test" | "matches" | "json" |
/// "trace" | "unknown". Conservative by construction — see rule 1 above.
export function classifyResult(text) {
  const s = typeof text === "string" ? text : "";
  if (s.length < MIN_LEN || s.length > CLASSIFY_MAX) return "unknown";
  // JSON first: it's the one test that is a single character before it is
  // anything else, and a JSON document can contain lines that look like any
  // of the others (a diff in a "patch" field, paths in an array).
  if (parseJson(s) !== undefined) return "json";
  const lines = sniffLines(s);
  if (looksDiff(lines)) return "diff";
  // Before "trace": a failing test run *contains* stack frames, and the test
  // view is the one that puts them next to the test that produced them.
  if (looksTest(lines)) return "test";
  if (looksTrace(lines)) return "trace";
  if (looksMatches(lines)) return "matches";
  return "unknown";
}

// --- JSON ------------------------------------------------------------------

/// The parsed value when `text` is a whole JSON object or array, else
/// undefined. Only containers count: a bare `true`, `42` or `"hi"` is valid
/// JSON and folding it into a tree would be theatre.
export function parseJson(text) {
  const s = typeof text === "string" ? text : "";
  if (s.length > JSON_MAX) return undefined;
  const t = s.trim();
  const a = t[0];
  const b = t[t.length - 1];
  // Cheap enough to run on every result: two character reads, and JSON.parse
  // only when the brackets actually agree.
  if (!((a === "{" && b === "}") || (a === "[" && b === "]"))) return undefined;
  try {
    const v = JSON.parse(t);
    return v && typeof v === "object" ? v : undefined;
  } catch {
    return undefined;
  }
}

// --- Diff ------------------------------------------------------------------

const HUNK_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

function looksDiff(lines) {
  if (lines.some((l) => HUNK_RE.test(l))) return true;
  // A diff whose first hunk is past the sample (many files, long headers) is
  // still unmistakable from its file headers.
  return (
    lines.some((l) => l.startsWith("diff --git ")) &&
    lines.some((l) => l.startsWith("+++ ") || l.startsWith("--- "))
  );
}

/// Added/removed line counts and hunk total for a parsed diff — the header
/// line ("3 hunks · +12 −4"). Counts body lines only; `+++`/`---` file headers
/// never reach here because parseUnifiedDiff keeps them out of hunk bodies.
export function diffStats(files) {
  let hunks = 0;
  let added = 0;
  let removed = 0;
  for (const f of files ?? []) {
    for (const h of f.hunks ?? []) {
      hunks++;
      for (const l of h.lines) {
        if (l.startsWith("+")) added++;
        else if (l.startsWith("-")) removed++;
      }
    }
  }
  return { hunks, added, removed };
}

// --- Test output -----------------------------------------------------------

// The framework-owned summary lines. Every one of these is a line a test
// runner prints about itself, which is why matching one is enough to claim
// "this is a test run" — no ordinary program output says "test result: ok."
const TEST_SUMMARY_RES = [
  /^Tests?:\s+\d+\s+(failed|passed|skipped|total)/, // jest
  /^\s*Test Files\s+\d+\s+(failed|passed)/, // vitest
  /^\s*Tests\s+\d+\s+(failed|passed)/, // vitest
  /^test result:\s+(ok|FAILED)\./, // cargo test
  /^Ran \d+ tests? across \d+ files?\./, // bun test
  /^\s*\d+ (pass|fail|skip)\b/, // bun test tallies
  /^=+ .*\b\d+ (passed|failed)\b/, // pytest
  /^(ok|FAIL)\s+\S+\s+[\d.]+s$/, // go test package line
];

const TEST_FAIL_RES = [
  /^\s*(✗|✕|×|✘)\s+\S/, // vitest / bun / mocha
  /^FAIL\s+\S/, // jest file header
  /^\s*--- FAIL: \S/, // go
  /^test .+ \.\.\. FAILED$/, // cargo
  /^not ok \d+/, // TAP
];

const TEST_PASS_RES = [
  /^\s*(✓|√|✔)\s+\S/,
  /^PASS\s+\S/,
  /^\s*--- PASS: \S/,
  /^test .+ \.\.\. (ok|ignored)$/,
  /^ok \d+ /,
];

/// One line's role in a test run: "summary" | "fail" | "pass" | null.
export function classifyTestLine(line) {
  const l = String(line ?? "").trimEnd();
  if (!l) return null;
  if (TEST_SUMMARY_RES.some((re) => re.test(l))) return "summary";
  if (TEST_FAIL_RES.some((re) => re.test(l))) return "fail";
  if (TEST_PASS_RES.some((re) => re.test(l))) return "pass";
  return null;
}

function looksTest(lines) {
  let hits = 0;
  for (const l of lines) {
    const k = classifyTestLine(l);
    if (k === "summary") return true; // a runner naming its own totals: certain
    if (k) hits++;
  }
  // No summary in the sample (a long failure dump pushes it past the head), so
  // demand several agreeing per-test lines instead of one lucky match.
  return hits >= 3;
}

// A failing test's detail is the untagged lines under it — the assertion, the
// expected/actual, the frames. Capped per failure so one runaway dump can't
// own the whole view; the raw toggle has the rest.
const DETAIL_CAP = 40;

/// Split test output into failures (each carrying the detail printed beneath
/// it), passes, the runner's own summary lines, and everything left over.
/// Returns null when the output isn't confidently a test run.
///
/// `other` exists so the rich view is not lossy in spirit: any line that
/// wasn't claimed by a test is still reachable, one fold away.
export function parseTestOutput(text) {
  const lines = String(text ?? "").split("\n");
  const entries = [];
  const summary = [];
  const other = [];
  let passed = 0;
  let failed = 0;
  let cur = null; // the failure currently collecting detail
  for (const line of lines) {
    const kind = classifyTestLine(line);
    if (kind === "summary") {
      summary.push(line.trim());
      cur = null;
      continue;
    }
    if (kind === "fail" || kind === "pass") {
      cur = kind === "fail" ? { text: line.trim(), detail: [] } : null;
      if (kind === "fail") {
        entries.push(cur);
        failed++;
      } else {
        entries.push({ pass: line.trim() });
        passed++;
      }
      continue;
    }
    if (cur) {
      // Leading blank lines between the failure header and its detail are
      // noise; blank lines *inside* the detail are structure.
      if (cur.detail.length < DETAIL_CAP && (line.trim() || cur.detail.length)) {
        cur.detail.push(line);
      }
      continue;
    }
    if (line.trim()) other.push(line);
  }
  if (!summary.length && passed + failed < 3) return null;
  const failures = entries.filter((e) => e.detail);
  const passes = entries.filter((e) => e.pass).map((e) => e.pass);
  return { failures, passes, summary, other, passed, failed };
}

/// The header line for a test result: failures first, because that is the
/// question being asked. Mirrors focusFold's summary builders.
export function testSummaryText({ failed = 0, passed = 0 } = {}) {
  const parts = [];
  if (failed) parts.push(`${failed} failed`);
  if (passed) parts.push(`${passed} passed`);
  return parts.length ? parts.join(" · ") : "no tests reported";
}

// --- Grep / ripgrep matches ------------------------------------------------

// `path:line:text`, with ripgrep's optional `:column:`. The path may not
// contain a colon, which is what keeps timestamps ("12:34:56 boot") and
// prefixed log lines ("Error: 42") from parsing as hits — plus the shape guard
// below, which insists the path actually look like one.
const MATCH_RE = /^([^\s:][^:]*):(\d+):(?:(\d+):)?(.*)$/;

function looksPath(p) {
  // A bare number is a timestamp field, not a file; a path has a separator or
  // an extension, and at least one character that isn't a digit.
  return /\D/.test(p) && (p.includes("/") || /\.[A-Za-z0-9_]+$/.test(p));
}

/// Group `path:line:text` output by file. Returns { files: [{ file, hits:
/// [{ line, col, text }] }], total } or null when the output doesn't read as a
/// match listing: fewer than three hits, or too many lines that don't parse
/// (which means it's prose that happens to contain a couple of them).
export function parseMatchLines(text) {
  const lines = String(text ?? "").split("\n");
  const files = new Map();
  let total = 0;
  let misses = 0;
  for (const raw of lines) {
    if (!raw.trim()) continue;
    if (raw === "--") continue; // ripgrep's context separator
    const m = MATCH_RE.exec(raw);
    if (!m || !looksPath(m[1])) {
      misses++;
      continue;
    }
    const hit = { line: Number(m[2]), col: m[3] ? Number(m[3]) : null, text: m[4] };
    const list = files.get(m[1]);
    if (list) list.push(hit);
    else files.set(m[1], [hit]);
    total++;
  }
  if (total < 3) return null;
  if (misses > total * 0.25) return null;
  return {
    files: [...files.entries()].map(([file, hits]) => ({ file, hits })),
    total,
  };
}

function looksMatches(lines) {
  // Same decision on the head sample only. parseMatchLines re-runs over the
  // whole text once the kind is settled.
  return parseMatchLines(lines.join("\n")) !== null;
}

// --- Stack traces / panics -------------------------------------------------

const FRAME_RES = [
  /^\s+at\s+\S/, // JS, Java
  /^\s+File ".+", line \d+/, // Python
  /^\s+\d+:\s+\S/, // Rust backtrace
  /^\s+#\d+\s+\S/, // gdb / lldb / PHP
];

const TRACE_HEAD_RES = [
  /^Traceback \(most recent call last\):/,
  /^thread '.*' panicked at/,
  /^panic: /,
  /^\s*\w*(Error|Exception)\b.*:/,
];

const isFrame = (l) => FRAME_RES.some((re) => re.test(l));

function looksTrace(lines) {
  let frames = 0;
  for (const l of lines) if (isFrame(l)) frames++;
  if (frames >= 3) return true;
  return frames >= 1 && lines.some((l) => TRACE_HEAD_RES.some((re) => re.test(l)));
}

// What a trace's message is allowed to be before it stops being a message.
const MSG_CAP = 10;

/// Split a trace into the part a human reads and the part they scroll past:
/// { message, frames } where `message` is everything above the first frame
/// (capped) and `frames` is that line and everything after it. Null when there
/// are no frames — with nothing to fold, the plain clip is a better answer.
export function parseTrace(text) {
  const lines = String(text ?? "").split("\n");
  const at = lines.findIndex(isFrame);
  if (at < 0) return null;
  const message = lines.slice(0, at).filter((l) => l.trim()).slice(0, MSG_CAP);
  const frames = lines.slice(at);
  // The trailing newline every process leaves behind would otherwise count as
  // a frame in the header ("4 frames" for three).
  while (frames.length && !frames[frames.length - 1].trim()) frames.pop();
  if (!frames.length) return null;
  return { message, frames };
}

// --- DOM -------------------------------------------------------------------

const KIND_LABEL = {
  diff: "diff",
  test: "tests",
  matches: "matches",
  json: "json",
  trace: "trace",
};

// Per-section render caps. The raw toggle backs all of them, so a cap costs
// the reader one click and saves the DOM thousands of nodes.
const MAX_HUNKS = 120;
const MAX_PASS_ROWS = 400;
const MAX_HITS_PER_FILE = 200;
const MAX_FILES = 100;
const MAX_FRAMES = 400;
const TRACE_HEAD_FRAMES = 6;
const JSON_NODE_BUDGET = 1500;
const JSON_MAX_DEPTH = 6;
const JSON_CHILD_CAP = 200;

/// A disclosure section: caret + label, body hidden until opened. `open`
/// starts it expanded. The click is stopped here because these nest inside
/// tool rows and shell blocks, both of which toggle on click.
function foldSection(label, open = false) {
  const sec = div("rf-sec" + (open ? " expanded" : ""));
  const head = div("rf-sechead");
  head.appendChild(el("span", "rf-caret", "▸"));
  head.appendChild(el("span", "rf-seclabel", label));
  const body = div("rf-secbody");
  sec.append(head, body);
  head.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const o = sec.classList.toggle("expanded");
    head.setAttribute("aria-expanded", String(o));
  });
  asButton(head, { expanded: open });
  return { sec, body };
}

// A single output row. Named for the element it makes, not for the text it
// carries — "line" is the loop variable of half the parsers above.
const lineRow = (text, cls = "") => div("rf-line" + (cls ? " " + cls : ""), text);

// Rule 2's teeth: whatever the classifier decided, the untouched text is one
// click away, under the same clip the unknown case would have used. Built
// lazily — a 200KB string costs the DOM nothing until asked for.
function rawToggle(wrap, body, text, limit) {
  let raw = null;
  let showing = false;
  const btn = mkBtn("raw", "rf-raw", (ev) => {
    ev.stopPropagation();
    showing = !showing;
    if (showing && !raw) {
      raw = div("rf-rawbody");
      setClippedText(raw, text, limit);
      wrap.appendChild(raw);
    }
    if (raw) raw.hidden = !showing;
    body.hidden = showing;
    btn.textContent = showing ? "folded" : "raw";
    btn.setAttribute("aria-pressed", String(showing));
  });
  btn.title = "Show the untouched tool output";
  btn.setAttribute("aria-pressed", "false");
  return btn;
}

// --- Per-kind bodies -------------------------------------------------------
// Each fills `body` and returns a summary string, or null to decline — which
// sends the caller back to the plain clip. Declining is always safe.

function buildDiff(body, text) {
  const files = parseUnifiedDiff(text);
  const { hunks, added, removed } = diffStats(files);
  // A "diff" with no hunks is a mode change or a binary-file notice: nothing
  // to fold, and renderHunkDiff would print "no changes" over the real text.
  if (!hunks || hunks > MAX_HUNKS) return null;
  // Reuses the one diff renderer in the app (diff.js), asking it for the
  // collapsible variant — hunk bars that toggle their own body, and context
  // runs folded to a "N unchanged lines" row.
  renderHunkDiff(body, text, { collapsible: true, foldContext: true });
  const fileCount = files.filter((f) => f.hunks.length).length;
  const where = fileCount > 1 ? ` in ${fileCount} files` : "";
  return `${hunks} hunk${hunks === 1 ? "" : "s"}${where} · +${added} −${removed}`;
}

function buildTest(body, text) {
  const t = parseTestOutput(text);
  if (!t) return null;
  // Failures first and open: they are the answer to the question that made
  // someone run the tests.
  for (const f of t.failures) {
    const row = div("rf-fail");
    row.appendChild(lineRow(f.text, "fail"));
    if (f.detail.length) {
      const d = div("rf-detail");
      for (const l of f.detail) d.appendChild(lineRow(l));
      row.appendChild(d);
    }
    body.appendChild(row);
  }
  if (t.passes.length) {
    const { sec, body: pb } = foldSection(`${t.passed} passed`);
    for (const p of t.passes.slice(0, MAX_PASS_ROWS)) pb.appendChild(lineRow(p, "pass"));
    if (t.passes.length > MAX_PASS_ROWS) {
      pb.appendChild(lineRow(`… ${t.passes.length - MAX_PASS_ROWS} more`, "rf-muted"));
    }
    body.appendChild(sec);
  }
  if (t.other.length) {
    const { sec, body: ob } = foldSection(`${t.other.length} other output lines`);
    for (const l of t.other.slice(0, MAX_PASS_ROWS)) ob.appendChild(lineRow(l));
    if (t.other.length > MAX_PASS_ROWS) {
      ob.appendChild(lineRow(`… ${t.other.length - MAX_PASS_ROWS} more`, "rf-muted"));
    }
    body.appendChild(sec);
  }
  for (const s of t.summary) body.appendChild(lineRow(s, "rf-sumline"));
  return testSummaryText(t);
}

function buildMatches(body, text) {
  const m = parseMatchLines(text);
  if (!m) return null;
  const files = m.files.slice(0, MAX_FILES);
  // A single-file search has no grouping to do — opening it saves the reader
  // a click that buys them nothing.
  const openAll = files.length === 1;
  for (const f of files) {
    const { sec, body: fb } = foldSection(
      `${f.file} · ${f.hits.length} hit${f.hits.length === 1 ? "" : "s"}`,
      openAll
    );
    for (const h of f.hits.slice(0, MAX_HITS_PER_FILE)) {
      const row = div("rf-hit");
      row.appendChild(el("span", "rf-hitno", String(h.line)));
      row.appendChild(el("span", "rf-hittext", h.text));
      fb.appendChild(row);
    }
    if (f.hits.length > MAX_HITS_PER_FILE) {
      fb.appendChild(lineRow(`… ${f.hits.length - MAX_HITS_PER_FILE} more`, "rf-muted"));
    }
    body.appendChild(sec);
  }
  if (m.files.length > MAX_FILES) {
    body.appendChild(lineRow(`… ${m.files.length - MAX_FILES} more files`, "rf-muted"));
  }
  const n = m.files.length;
  return `${m.total} match${m.total === 1 ? "" : "es"} in ${n} file${n === 1 ? "" : "s"}`;
}

// A scalar, short enough to sit on one line. Strings keep their quotes so a
// numeric string still reads as a string.
function jsonLeafText(value) {
  const s = typeof value === "string" ? JSON.stringify(value) : String(value);
  return s.length > 160 ? s.slice(0, 160) + "…" : s;
}

// One node of the tree. `budget` is shared by reference across the whole
// render so a pathological document (deep, wide, or both) can't out-spend the
// frame; what it cuts off is still in the raw view.
function jsonNode(key, value, depth, budget) {
  const label = key == null ? "" : key + ": ";
  if (value === null || typeof value !== "object") {
    return lineRow(label + jsonLeafText(value));
  }
  const entries = Array.isArray(value)
    ? value.map((v, i) => [String(i), v])
    : Object.entries(value);
  const brief = Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`;
  if (depth >= JSON_MAX_DEPTH || budget.n <= 0) {
    return lineRow((key == null ? "" : key + " ") + brief + " …");
  }
  // Depth 0 and 1 open by default: the top level is the document's shape, one
  // level in is usually the payload. Deeper is a drill-down.
  const { sec, body } = foldSection((key == null ? "" : key + " ") + brief, depth < 1);
  for (const [k, v] of entries.slice(0, JSON_CHILD_CAP)) {
    budget.n--;
    if (budget.n <= 0) break;
    body.appendChild(jsonNode(k, v, depth + 1, budget));
  }
  const shown = Math.min(entries.length, JSON_CHILD_CAP);
  if (entries.length > shown) {
    body.appendChild(lineRow(`… ${entries.length - shown} more`, "rf-muted"));
  }
  return sec;
}

function buildJson(body, text) {
  const value = parseJson(text);
  if (value === undefined) return null;
  const budget = { n: JSON_NODE_BUDGET };
  const entries = Array.isArray(value)
    ? value.map((v, i) => [String(i), v])
    : Object.entries(value);
  // The root renders as its children, not as a fold around them — a single
  // "{7}" row you must open to see anything is a worse start than the clip.
  for (const [k, v] of entries.slice(0, JSON_CHILD_CAP)) {
    budget.n--;
    if (budget.n <= 0) break;
    body.appendChild(jsonNode(k, v, 1, budget));
  }
  if (entries.length > JSON_CHILD_CAP) {
    body.appendChild(lineRow(`… ${entries.length - JSON_CHILD_CAP} more`, "rf-muted"));
  }
  return Array.isArray(value)
    ? `array · ${entries.length} item${entries.length === 1 ? "" : "s"}`
    : `object · ${entries.length} key${entries.length === 1 ? "" : "s"}`;
}

function buildTrace(body, text) {
  const t = parseTrace(text);
  if (!t) return null;
  for (const l of t.message) body.appendChild(lineRow(l, "rf-msg"));
  const head = t.frames.slice(0, TRACE_HEAD_FRAMES);
  for (const f of head) body.appendChild(lineRow(f));
  const rest = t.frames.slice(TRACE_HEAD_FRAMES, MAX_FRAMES);
  if (rest.length) {
    const { sec, body: fb } = foldSection(`${t.frames.length - head.length} more frames`);
    for (const f of rest) fb.appendChild(lineRow(f));
    if (t.frames.length > MAX_FRAMES) {
      fb.appendChild(lineRow(`… ${t.frames.length - MAX_FRAMES} more`, "rf-muted"));
    }
    body.appendChild(sec);
  }
  return `${t.frames.length} frame${t.frames.length === 1 ? "" : "s"}`;
}

const BUILDERS = {
  diff: buildDiff,
  test: buildTest,
  matches: buildMatches,
  json: buildJson,
  trace: buildTrace,
};

/// Render `text` into `node` under the folding its content asks for, falling
/// back to the plain clipped text (clip.js) for anything unrecognised — and
/// for anything a renderer declines on closer inspection. Returns the kind
/// actually rendered, so callers can tell whether the fallback fired.
///
/// Drop-in for `setClippedText(node, text, limit)`: it clears `node` and owns
/// only what it appends, so images appended afterwards still land after the
/// text exactly as before.
export function renderToolResult(node, text, limit = TOOL_RESULT_CLIP) {
  const s = typeof text === "string" ? text : String(text ?? "");
  const kind = classifyResult(s);
  const build = BUILDERS[kind];
  if (build) {
    const wrap = div("rfold");
    const body = div("rf-body");
    let summary = null;
    try {
      summary = build(body, s);
    } catch {
      // A renderer throwing is a bug, but a tool result disappearing over it
      // would be a worse one. Fall through to the text.
      summary = null;
    }
    if (summary != null) {
      wrap.dataset.kind = kind;
      const head = div("rf-head");
      head.appendChild(el("span", "rf-kind", KIND_LABEL[kind]));
      head.appendChild(el("span", "rf-sum", summary));
      head.appendChild(rawToggle(wrap, body, s, limit));
      wrap.append(head, body);
      node.textContent = "";
      node.appendChild(wrap);
      return kind;
    }
  }
  setClippedText(node, s, limit);
  return "unknown";
}
