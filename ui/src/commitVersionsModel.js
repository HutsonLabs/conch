// The earlier versions of a commit, kept pure so bun can pin them
// (ui/test/commitVersionsModel.test.js); commitVersions.js draws it.
//
// The data is jj_versions' answer (hut_core::versions): newest first, with
// the operation that made each version in jj's words. These say it in Git's.
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/// jj's operation descriptions, by how they start.
const WORDS = [
  [/^commit /, "Committed"],
  [/^describe /, "Edited the message"],
  [/^new empty commit/, "Started"],
  [/^rebase /, "Moved onto other commits"],
  [/^squash /, "Combined with another commit"],
  [/^split /, "Split"],
  [/^absorb /, "Took in edits from another commit"],
  [/^undo: |^redo: |^restore to operation |^revert operation /, "Undo or redo"],
  [/^restore /, "Restored files"],
  [/^resolve |^Resolve conflicts/, "Fixed a conflict"],
  [/^duplicate /, "Copied"],
  [/^abandon /, "A commit below was dropped"],
  [/^import git (refs|head)/, "Came from Git"],
  [/^fetch /, "Fetched"],
  [/^edit /, "Opened for editing"],
];

/// What made a version, in a few words.
export function versionText(v) {
  if (v.snapshot) return v.count > 1 ? `Edited files (${v.count} times)` : "Edited files";
  return WORDS.find(([re]) => re.test(v.what ?? ""))?.[1] ?? "Changed";
}

/// Seconds since the epoch, for gitFormat.js relDate; null when unknown.
export function versionSeconds(v) {
  const ms = Date.parse(v?.time ?? "");
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/// What stands in for the difference when it has no files.
export function noDifference(cmp) {
  if (cmp?.gone) return "This version is no longer in this repo.";
  return cmp?.message ? "Only the commit message differs." : "The same as now.";
}

/// The confirmation before a version is put back.
export function restoreCopy(when, disk) {
  const shown = disk.slice(0, 5).join(", ");
  const rest = disk.length > 5 ? ` and ${plural(disk.length - 5, "more file")}` : "";
  return {
    title: "Restore this version?",
    body: `The commit's files go back to how they were ${when}. Its message stays. `
      + (disk.length ? `This changes files on disk: ${shown}${rest}. ` : "Nothing on disk changes. ")
      + "Undo takes it back.",
    confirmLabel: "Restore",
  };
}
