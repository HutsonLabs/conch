// Pure logic behind ⌘R, the command history palette (#9), and behind naming
// the tab when a command's output is sent to the editor (#10).
//
// The history itself comes from cmdSpans.js, one tracker per shell. This
// module is what turns several of those into one list a person can search:
// merged newest-first, deduplicated, and filtered by a query typed from
// memory rather than from the scrollback.
//
// No DOM, no terminals — ui/test/cmdHistory.test.js pins all of it.

/// Merge per-pane histories into one newest-first list, keeping each entry's
/// pane so a re-run can go back where it came from.
///
/// Deduplicated by command text: running `make test` forty times is one entry,
/// at its most recent run, because that run's exit code is the one that's
/// still true. Dedup is global rather than per pane for the same reason — the
/// same command in two shells is still the same command.
export function mergeHistory(sources) {
  const all = [];
  for (const src of sources ?? []) {
    for (const e of src.entries ?? []) {
      all.push({ ...e, pane: src.pane, termId: src.termId });
    }
  }
  all.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  const seen = new Set();
  const out = [];
  for (const e of all) {
    if (seen.has(e.command)) continue;
    seen.add(e.command);
    out.push(e);
  }
  return out;
}

/// Filter by a query, matching every whitespace-separated word anywhere in the
/// command, in any order and any case. Word-order independence is the whole
/// point: you remember that you ran make and test, not which came first.
export function filterHistory(entries, query) {
  const words = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...(entries ?? [])];
  return (entries ?? []).filter((e) => {
    const hay = String(e.command ?? "").toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/// The exit codes that have names worth using. Everything else shows its
/// number, and success shows nothing at all — a list where every row is
/// badged "exit 0" has told you nothing.
const EXIT_NAMES = {
  126: "not executable",
  127: "not found",
  130: "interrupted", // SIGINT — ⌃C, which is a choice rather than a failure
  137: "killed",
  143: "terminated",
};

export function exitLabel(exit) {
  if (exit == null || exit === 0) return "";
  return EXIT_NAMES[exit] ?? `exit ${exit}`;
}

/// How long ago a command ran, in the same coarse register as the fleet
/// palette's timestamps — the exact second is never what's being asked.
export function whenLabel(startedAt, now) {
  if (startedAt == null) return "";
  const secs = Math.max(0, Math.round((now - startedAt) / 1000));
  if (secs < 45) return "just now";
  if (secs < 3600) return `${Math.max(1, Math.round(secs / 60))}m ago`;
  if (secs < 86_400) return `${Math.round(secs / 3600)}h ago`;
  return `${Math.round(secs / 86_400)}d ago`;
}

/// How long a tab title may run before it's cut. Long enough for a real
/// command line, short enough to sit in a tab strip.
const TITLE_MAX = 60;

/// Commands whose output has a format the editor can highlight. Matched
/// loosely and deliberately conservatively: a wrong guess here is a file
/// highlighted as the wrong language, so anything unrecognised is plain text.
const DIFF_RE = /\bgit\s+(diff|show|log\b[^|]*\s-p|format-patch)\b/;
const JSON_RE = /\|\s*jq\b|(^|\s)(-o|--output)[ =]json\b|--json\b/;
const YAML_RE = /(^|\s)(-o|--output)[ =]ya?ml\b/;

/// The tab title and extension for a command's output.
export function outputName(command) {
  const cmd = String(command ?? "").trim();
  if (!cmd) return { title: "output", ext: "txt" };
  const ext = DIFF_RE.test(cmd) ? "diff"
    : JSON_RE.test(cmd) ? "json"
    : YAML_RE.test(cmd) ? "yaml"
    : "txt";
  const title = cmd.length > TITLE_MAX ? `${cmd.slice(0, TITLE_MAX - 1)}…` : cmd;
  return { title, ext };
}
