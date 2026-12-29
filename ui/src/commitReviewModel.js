// The commit review's rules, kept pure so bun can pin them
// (ui/test/commitReviewModel.test.js); commitReview.js draws it.
//
// The data is jj_review's answer (hut_core::review): the commit's files, each
// with its units (a hunk, or the file as a whole where there are no lines to
// show), who marked them, and the notes. A unit is named by its place in the
// commit the answer is for, so every edit carries that commit's id.
import { hunkExcerpt } from "./agentReview.js";

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/// The first line of a commit's message, or what stands in for it.
export const commitTitle = (description) =>
  String(description ?? "").split("\n")[0].trim() || "No commit message";

/// How the backend refuses a write drawn from an older version of the commit
/// (hut_core::changes::MOVED).
export const commitMoved = (e) => /This commit changed; showing the new version/.test(String(e ?? ""));

/// An error in the user's words: a host's server from before a command
/// existed says "unknown command".
export function plainError(e) {
  const text = String(e ?? "").replace(/^Error: /, "");
  return /unknown command/i.test(text)
    ? "The Conch server on this host is older than this Conch and can't do this yet. Reconnect to the host to update it."
    : text;
}

// --- units ------------------------------------------------------------------------------

/// A line as the view shows it. CodeMirror takes a CR for a line break, so
/// one is shown: as a sign where only some lines of the hunk have it.
function shownText(line, mixed) {
  const cr = line.endsWith("\r");
  const text = (cr ? line.slice(0, -1) : line).replaceAll("\r", "␍");
  return cr && mixed ? `${text}␍` : text;
}

/// A hunk's lines as agentReview.js rows: { kind, text, o, n } with 0-based
/// line numbers, null on the side a line isn't on.
export function unitRows(unit) {
  const bodies = (unit.lines ?? []).map((l) => l.slice(1));
  const mixed = bodies.some((l) => l.endsWith("\r")) && bodies.some((l) => !l.endsWith("\r"));
  let o = unit.oldStart - 1;
  let n = unit.newStart - 1;
  return (unit.lines ?? []).map((l, i) => {
    const kind = l[0] === "+" ? "add" : l[0] === "-" ? "del" : "ctx";
    const row = { kind, text: shownText(bodies[i], mixed), o: kind === "add" ? null : o, n: kind === "del" ? null : n };
    if (kind !== "add") o++;
    if (kind !== "del") n++;
    return row;
  });
}

export function unitHeader(unit) {
  if (unit.whole) return unit.whole;
  const rows = unitRows(unit);
  const len = (k) => rows.filter((r) => r[k] != null).length;
  return `@@ -${unit.oldStart},${len("o")} +${unit.newStart},${len("n")} @@`;
}

export function unitStat(unit) {
  const count = (c) => (unit.lines ?? []).filter((l) => l[0] === c).length;
  return { added: count("+"), deleted: count("-") };
}

/// One unit as an excerpt of the multibuffer; `data` is handed back with
/// `rows` beside it.
export function unitExcerpt(unit, data = {}) {
  const rows = unitRows(unit);
  if (!rows.length) {
    return {
      startLine: 0, endLine: 0, text: unit.whole ?? "", hiddenBefore: 0, readOnly: true,
      lineClasses: [{ line: 0, class: "cm-cr-whole" }], marks: [], data: { ...data, unit, hunk: { rows: [] } },
    };
  }
  const hunk = { rows, lines: rows.map((r) => (r.kind === "add" ? "+" : r.kind === "del" ? "-" : " ") + r.text) };
  return hunkExcerpt(hunk, { ...data, unit, hunk });
}

/// The files to show: [{ file, units: [index] }], all of them or only what
/// has no mark yet. A file that changed since its review stays in the list
/// even with every unit left marked.
export function shownUnits(review, onlyLeft) {
  return (review?.files ?? []).flatMap((file) => {
    const all = file.units.map((_, i) => i);
    if (!onlyLeft) return [{ file, units: all }];
    if (file.reviewed) return [];
    const left = all.filter((i) => !file.units[i].mark);
    return [{ file, units: left.length ? left : all }];
  });
}

/// The files to show of what changed since your last review: `cmp` is
/// jj_compare's answer. Each says how the commit's own file stands, so it can
/// be marked; `gone` when the commit no longer has it.
export function sinceShown(review, cmp, onlyLeft) {
  return cmp.files.flatMap((f) => {
    const now = review.files.find((x) => x.path === f.path);
    if (onlyLeft && now?.reviewed) return [];
    const units = f.units.map((_, i) => i);
    return [{ file: { ...f, since: true, gone: !now, reviewed: !!now?.reviewed, changed: !!now?.changed && !now.reviewed }, units }];
  });
}

/// What the view says of that comparison: { note } above it, { empty } in
/// place of the files.
export function sinceText(cmp, onlyLeft) {
  if (cmp?.gone) {
    return { note: "The version you last reviewed is no longer in this repo, so this is the whole commit." };
  }
  const note = cmp?.message ? "The commit message changed too." : undefined;
  if (cmp?.files.length) return { note, empty: onlyLeft ? "Everything that changed is reviewed." : undefined };
  return { empty: cmp?.message ? "Only the commit message changed since your last review." : "Nothing changed since your last review." };
}

// --- words ------------------------------------------------------------------------------

/// A file's state in the list: { key, text }, key also naming its glyph.
export function fileState(file) {
  const marked = file.units.filter((u) => u.mark).length;
  if (file.changed) return { key: "changed", text: "Changed since review" };
  if (file.reviewed) {
    const agent = file.units.some((u) => u.mark === "agent");
    return { key: agent ? "agent" : "reviewed", text: agent ? "Marked by an agent" : "Reviewed" };
  }
  if (marked) return { key: "partial", text: `${marked} of ${plural(file.units.length, "part")}` };
  return { key: "pending", text: "" };
}

export const markWord = (mark) => (mark === "agent" ? "Marked by an agent" : mark ? "Reviewed" : "");

/// "2 of 4 reviewed (1 by an agent)".
export function progressText(s) {
  if (!s?.total) return "No files to review";
  const agent = s.byAgent ? ` (${s.byAgent} by an agent)` : "";
  return `${s.reviewed} of ${s.total} reviewed${agent}`;
}

/// What a commit's row in the panel says of its review, null for nothing:
/// { text, title, done }.
export function reviewBadge(s) {
  if (!s) return null;
  const notes = s.notes ? plural(s.notes, "note") : "";
  const files = s.reviewed || !s.notes ? `${s.reviewed}/${s.total}` : "";
  return {
    text: [files, notes].filter(Boolean).join(" · "),
    title: [progressText(s), notes && `${notes} to work through`].filter(Boolean).join(", "),
    done: s.total > 0 && s.reviewed === s.total && !s.notes,
  };
}

const NOTE_STATES = {
  open: "",
  outdated: "Outdated: this line, or what is around it, changed since",
  lost: "This commit no longer changes the file",
  resolved: "Resolved",
};

/// Under a note: who wrote it and where it stands.
export function noteLine(n) {
  const by = n.author === "agent" ? "An agent" : "You";
  const state = n.state === "resolved" && n.resolvedBy
    ? `Resolved by ${n.resolvedBy === "agent" ? "an agent" : "you"}` : NOTE_STATES[n.state] ?? "";
  return [by, state].filter(Boolean).join(" · ");
}

/// Notes in the list's order: what is left to do first, then by place.
export function sortNotes(notes) {
  const rank = (n) => (n.state === "resolved" ? 1 : 0);
  return [...(notes ?? [])].sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path) || a.line - b.line);
}

/// The prompt "Copy notes for Claude" puts on the clipboard. It names the
/// CLI, so the notes are read as they are when Claude gets to them.
export function notesPrompt(review) {
  const n = review.summary.notes;
  const rev = review.change.slice(0, 12);
  return [
    `I left ${plural(n, "note")} on commit ${rev} (“${commitTitle(review.description)}”).`,
    `Read ${n === 1 ? "it" : "them"} with \`conch review notes -r ${rev}\`, make each fix in that commit, `
      + `and after each one run \`conch review resolve NOTE -r ${rev}\`.`,
    "If a note is a question or you disagree, answer it here and leave it open.",
  ].join("\n");
}

// --- places -----------------------------------------------------------------------------

/// Where a note goes in the shown files: { path, unit, row }, or null when
/// its line isn't among them.
export function notePlace(note, shown) {
  if (!note.placed) return null;
  const f = shown.find((s) => s.file.path === note.path);
  // The removed lines of a comparison are the older version's, not the commit's.
  if (f?.file.since && note.side === "old") return null;
  for (const unit of f?.units ?? []) {
    const row = unitRows(f.file.units[unit]).findIndex((r) => (note.side === "old" ? r.o : r.n) === note.line - 1);
    if (row >= 0) return { path: note.path, unit, row };
  }
  return null;
}

/// The side and line a note on `row` is about: the new side, except for a
/// line the commit removes.
export function noteTarget(row) {
  if (!row) return null;
  return row.n != null ? { side: "new", line: row.n + 1 } : { side: "old", line: row.o + 1 };
}
