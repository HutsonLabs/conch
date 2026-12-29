// "Go back to here" in the undo list, kept pure so bun can pin it
// (ui/test/goBackModel.test.js); goBack.js asks and does it.
//
// The plan is hut_core::go_back's: what would be undone, newest first (a step
// by its name, anything else in jj's words), and the files on disk that would
// change.

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const SHOWN = 8;

/// jj's descriptions of its operations, in Git's words.
const WORDS = [
  [/^commit /, "Committed"],
  [/^describe /, "Edited a commit's message"],
  [/^new empty commit/, "Started a new commit"],
  [/^rebase /, "Moved commits"],
  [/^squash /, "Combined commits, or moved edits between them"],
  [/^split /, "Split a commit"],
  [/^absorb /, "Moved edits into the commits below"],
  [/^restore into /, "Restored files"],
  [/^restore to operation /, "Went back to an earlier step"],
  [/^resolve |^Resolve conflicts/, "Fixed a conflict"],
  [/^abandon /, "Dropped a commit"],
  [/^duplicate /, "Copied a commit"],
  [/^edit /, "Opened a commit for editing"],
  [/^undo: /, "Undo"],
  [/^redo: /, "Redo"],
  [/^create bookmark /, "Made a branch"],
  [/^delete bookmark /, "Deleted a branch"],
  [/^rename bookmark /, "Renamed a branch"],
  [/^point bookmark |^set bookmark |^move bookmark /, "Moved a branch"],
  [/^fetch /, "Fetched"],
  [/^import git /, "Took in what Git did"],
];

export function stepText(op) {
  if (op.label) return op.label;
  if (op.snapshot) return "Edited files";
  return WORDS.find(([re]) => re.test(op.description ?? ""))?.[1] ?? "Another change";
}

/// The refusal that means the list is no longer the newest
/// (hut_core::go_back::NEWER): the view asks again with the new one.
export const isNewer = (e) => /Something else happened since/.test(String(e ?? ""));

/// The confirmation: { title, steps, body }.
export function goBackCopy(plan) {
  const steps = plan.undone.slice(0, SHOWN).map(stepText);
  if (plan.undone.length > SHOWN) steps.push(`and ${plural(plan.undone.length - SHOWN, "earlier step")}`);
  const files = plan.disk.slice(0, 5).join(", ") + (plan.disk.length > 5 ? ` and ${plural(plan.disk.length - 5, "more file")}` : "");
  return {
    title: `Go back ${plural(plan.undone.length, "step")}?`,
    steps,
    body: `${plan.disk.length ? `This changes files on disk: ${files}.` : "No files on disk change."} One Undo brings it all back.`,
  };
}
