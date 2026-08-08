// Pure formatters for the git history/blame surfaces (#59/#60/#71): commit
// ref → pill mapping, tab titles, and the status-bar blame line. No DOM, no
// invoke — unit-testable.
import { timeAgo } from "./dom.js";

/// Map a git_log entry's refs (["HEAD -> main", "origin/main", "tag: v1.2"])
/// to the tiny pills a history row wears: [{ kind, label }] with kind one of
/// "head" | "branch" | "tag" | "remote". "HEAD -> x" yields a HEAD pill plus
/// a branch pill for x; a bare detached "HEAD" yields just the HEAD pill.
export function refPills(refs) {
  const pills = [];
  for (const raw of refs ?? []) {
    const ref = String(raw).trim();
    if (!ref) continue;
    if (ref.startsWith("HEAD -> ")) {
      pills.push({ kind: "head", label: "HEAD" });
      pills.push({ kind: "branch", label: ref.slice("HEAD -> ".length) });
    } else if (ref === "HEAD") {
      pills.push({ kind: "head", label: "HEAD" });
    } else if (ref.startsWith("tag: ")) {
      pills.push({ kind: "tag", label: ref.slice(5) });
    } else if (ref.includes("/")) {
      pills.push({ kind: "remote", label: ref });
    } else {
      pills.push({ kind: "branch", label: ref });
    }
  }
  return pills;
}

/// Diff-tab title for a commit: "abc1234 subject" (plus the file's basename
/// for a per-file view, so it doesn't collide with the whole-commit tab).
export function commitTitle(meta, file) {
  const base = `${meta.shortHash} ${meta.subject}`;
  if (!file) return base;
  const name = file.slice(file.lastIndexOf("/") + 1);
  return `${base} · ${name}`;
}

/// Relative date for a history row ("3d ago"), from a unix-seconds date.
export function relDate(unixSeconds, nowSeconds = Date.now() / 1000) {
  if (!unixSeconds) return "";
  return timeAgo(Math.max(0, nowSeconds - unixSeconds));
}

/// Status-bar blame readout: "abc1234 Author, 3d ago · subject", or
/// "Uncommitted changes" for a line that isn't committed yet. Null/empty
/// blame yields "" (nothing to show).
export function formatBlame(b, nowSeconds = Date.now() / 1000) {
  if (!b) return "";
  if (b.isUncommitted) return "Uncommitted changes";
  const parts = [b.shortHash, b.author ? ` ${b.author}` : ""].join("");
  const when = b.date ? `, ${timeAgo(Math.max(0, nowSeconds - b.date))}` : "";
  const subject = b.subject ? ` · ${b.subject}` : "";
  return `${parts}${when}${subject}`;
}
