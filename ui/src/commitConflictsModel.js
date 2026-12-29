// Settling a commit's conflicts, kept pure so bun can pin it
// (ui/test/commitConflictsModel.test.js); commitConflicts.js draws it.
//
// The data is jj_conflicts' answer (hut_core::conflicts): each file's
// conflicts with their two `sides`, the `original` and the lines around. A
// draft is how one conflict is settled so far: { take: [0 the original, 1, 2
// the sides] } in order, or { text } once it was edited; null is unsettled.
// hut_core puts the file together; `shownText` here says the same.
import { commitTitle } from "./commitReviewModel.js";

/// A text field knows only one kind of line break.
const plain = (t) => t.replaceAll("\r\n", "\n");

const piece = (c, n) => plain(n ? c.sides[n - 1] : c.original);

/// The lines a draft stands for, as the field shows them.
export function shownText(c, draft) {
  if (!draft) return "";
  if (draft.text != null) return draft.text;
  return draft.take.reduce((out, n) => out + (out && !out.endsWith("\n") ? "\n" : "") + piece(c, n), "");
}

/// The draft after the field was edited to `text`: still the choice it was
/// made from while it reads the same.
export function edited(c, draft, text) {
  return draft?.take && shownText(c, draft) === text ? draft : { text };
}

/// A side's label, short enough for a button: "main", "your commit", or the
/// title when both sides are commits of yours.
export function shortLabels(labels) {
  const mine = labels.map((l) => (/^Your commit: /.test(l) ? l.slice("Your commit: ".length) : null));
  const both = mine.every((m) => m != null);
  return labels.map((l, i) => (mine[i] == null ? l : both && mine[0] !== mine[1] ? `“${mine[i]}”` : both ? `side ${i + 1}` : "your commit"));
}

/// What a conflict can be settled with: [{ label, take }].
export function choices(labels) {
  const [a, b] = shortLabels(labels);
  return [
    { label: `Use ${a}`, take: [1] },
    { label: `Use ${b}`, take: [2] },
    { label: `Both, ${a} first`, take: [1, 2] },
    { label: `Both, ${b} first`, take: [2, 1] },
    { label: "Use the original", take: [0] },
  ];
}

/// What names a conflict across a reload: what it is made of.
export const conflictKey = (path, c) => JSON.stringify([path, c.sides, c.original]);

/// How many conflicts are left to settle: every one of a text file without a
/// draft, and each other file as one.
export function leftCount(files, draftOf) {
  return files.reduce((n, f) => n + (f.kind === "text" ? f.conflicts.filter((c) => !draftOf(f.path, c)).length : 1), 0);
}

export function leftText(n) {
  return n ? `${n} conflict${n === 1 ? "" : "s"} left` : "Every conflict is settled";
}

/// A text file's save button: { label, disabled }.
export function saveState(drafts) {
  const done = drafts.filter(Boolean).length;
  if (done && done < drafts.length) return { label: `Save ${done} of ${drafts.length}`, disabled: false };
  return { label: "Save", disabled: !done };
}

/// The buttons of a file settled by side: [{ label, side }].
export function sideChoices(f) {
  return shortLabels(f.labels).map((l, i) => ({ side: i + 1, label: f.deletes === i ? `Delete the file, as ${l} does` : `Use the whole file from ${l}` }));
}

/// What to do about a file only its editor can settle.
export function openHint(current) {
  return current
    ? "Open the file, fix the marked lines and save."
    : "Open the file, fix the marked lines and save. The fix is then an edit of your working copy: use “Move part of this to…” to put it in this commit.";
}

// --- two versions of a commit (hut_core::versions::twins) ------------------------------------

/// What keeping version `keep` comes to: { drop } the others' ids, or { why }
/// it can't be done.
export function keepPlan(versions, keep) {
  const others = versions.filter((v) => v.commit !== keep);
  const stuck = others.find((v) => v.stays);
  return stuck ? { why: `The other version can't be dropped. ${stuck.stays}` } : { drop: others.map((v) => v.commit) };
}

export function keepCopy(v, others) {
  return {
    title: "Keep this version?",
    body: `“${commitTitle(v.description)}” stays, and the other ${others === 1 ? "version goes" : `${others} versions go`}. Undo brings ${others === 1 ? "it" : "them"} back.`,
    confirmLabel: "Keep this one",
  };
}
