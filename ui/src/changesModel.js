// The Changes panel's rules for a jj workspace, kept pure so bun can pin
// them (ui/test/changesModel.test.js); changesPanel.js draws it.
//
// The data is jj_changes' answer (hut_core::changes): the stack `base..@`
// with `@` first, the operation log, and the repo's other workspaces. It is
// read without snapshotting, so `@`'s own files there can be stale: they
// come from the git status snapshot's entries instead (withLiveFiles).

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const shortId = (id) => String(id ?? "").slice(0, 8);

export const firstLine = (text) => String(text ?? "").split("\n")[0].trim();

/// The status snapshot's entries as a change's files: one row per path,
/// whichever of git's columns it shows up in.
export function liveFiles(entries) {
  return (entries ?? [])
    .map((e) => ({ path: e.path, status: e.work || e.index || e.status || "M", conflicted: !!e.conflicted }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/// The stack with `@`'s files (and so its "empty") taken from the live
/// status, and each file marked when it is in conflict.
export function withLiveFiles(stack, entries) {
  return (stack ?? []).map((c) => {
    if (c.current) {
      const files = liveFiles(entries);
      return { ...c, files, moreFiles: 0, empty: !files.length };
    }
    const bad = new Set(c.conflicts ?? []);
    return { ...c, files: (c.files ?? []).map((f) => ({ ...f, conflicted: bad.has(f.path) })) };
  });
}

/// A change's title in its row, and whether it stands in for a missing one.
export function changeTitle(c) {
  const t = firstLine(c?.description);
  return t ? { text: t, missing: false } : { text: "No description", missing: true };
}

/// The stack narrowed by the view's filter: a change whose title or id
/// matches keeps all its files, any other only its matching ones, and goes
/// when it has none. Each keeps its place in the stack (`i`) for changeCan.
export function filterStack(stack, query, match) {
  const rows = stack.map((c, i) => ({ c, i }));
  if (!query) return rows;
  return rows.flatMap(({ c, i }) => {
    if (match(query, firstLine(c.description)) || c.change.startsWith(query)) return [{ c, i }];
    const files = c.files.filter((f) => match(query, f.path));
    return files.length ? [{ c: { ...c, files, moreFiles: 0 }, i }] : [];
  });
}

/// The badges after a change's title.
export function changeBadges(c) {
  const out = [];
  if (c.conflict) out.push({ kind: "conflict", text: "conflict", title: conflictTitle(c) });
  if (c.divergent) out.push({ kind: "conflict", text: "divergent", title: "Two versions of this change exist" });
  if (c.immutable) out.push({ kind: "", text: "immutable", title: "jj won't rewrite this change" });
  if (c.empty) out.push({ kind: "", text: "empty", title: "No file changes" });
  return out;
}

function conflictTitle(c) {
  const list = c.conflicts ?? [];
  return list.length ? `Conflicts in ${list.join(", ")}` : "This change has conflicts";
}

/// What the stack lets each change do. `i`: its place, 0 is the top. `@`
/// stays on top (its files are the ones on disk), so it doesn't move and
/// nothing moves above it.
export function changeCan(stack, i) {
  const c = stack[i];
  const free = !!c && !c.immutable && !c.divergent;
  const below = stack[i + 1];
  const above = stack[i - 1];
  const linear = (child, parent) => !!child && !!parent && child.parents?.length === 1 && child.parents[0] === parent.change;
  return {
    describe: free,
    squash: free && linear(c, below) && !below.immutable,
    squashInto: free && stack.some((x) => x !== c && !x.immutable),
    move: free && c.files.length > 0 && stack.some((x) => x !== c && !x.immutable),
    absorb: free && !c.empty && i < stack.length - 1,
    split: free && c.files.length > 1,
    up: free && !c.current && linear(above, c) && !above.current,
    down: free && !c.current && linear(c, below) && !below.immutable,
    abandon: free,
  };
}

/// The changes `id`'s files or the whole of it may go to.
export function targetsFor(stack, id) {
  return stack.filter((c) => c.change !== id && !c.immutable && !c.divergent);
}

/// A change in a menu: "kxyzkxyz  its title".
export const menuLabel = (c) => `${shortId(c.change)}  ${c.current && !firstLine(c.description) ? "working copy" : changeTitle(c).text}`;

/// What a squash does with two descriptions. Null: nothing to ask (jj keeps
/// the only one there is). Else the combined text to offer.
export function squashMessage(from, into) {
  const a = String(from?.description ?? "").trim();
  const b = String(into?.description ?? "").trim();
  if (!a || !b || a === b) return null;
  return `${b}\n\n${a}`;
}

/// The confirmation before a change is abandoned.
export function abandonCopy(c) {
  const n = (c.files?.length ?? 0) + (c.moreFiles ?? 0);
  const what = firstLine(c.description) || shortId(c.change);
  return {
    title: `Abandon “${what}”?`,
    body: n
      ? `Its edits to ${plural(n, "file")} leave the stack${c.current ? " and the disk" : ""}; the changes above it stay. Undo brings it back.`
      : "It has no edits. Undo brings it back.",
    confirmLabel: "Abandon",
    danger: true,
  };
}

/// The backend's refusal of an undo that would take file edits off the disk
/// (hut_core::changes::UNDO_EDITS): the panel asks, then undoes with `edits`.
export const undoTakesEdits = (err) => /undo would take back file edits/i.test(String(err ?? ""));

/// An operation's words for the timeline: jj's, without the full ids.
export function opText(op) {
  if (op?.snapshot) return "Edited files";
  const t = firstLine(op?.description).replace(/\b[0-9a-f]{40,}\b/g, (id) => id.slice(0, 8));
  return t ? t[0].toUpperCase() + t.slice(1) : "(no description)";
}

/// jj's RFC 3339 time as the seconds gitFormat.js relDate takes.
export function opSeconds(op) {
  const ms = Date.parse(op?.time ?? "");
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/// A workspace lane: what it has, and whether Land shows.
export function laneView(l) {
  const n = l?.pending ?? 0;
  return {
    text: n ? `${plural(n, "change")} pending` : "nothing pending",
    land: !!l?.target && n > 0,
    target: l?.target ?? null,
    conflict: !!l?.conflict,
    quiet: !n,
  };
}

/// What the git view shows, by the snapshot's `access`: the jj panel, git's
/// staging (a git worktree an adopted repo still has), or a read-only list
/// under a card saying why.
export function accessCard(access, { remote = false } = {}) {
  if (access === "read-only") {
    return {
      kind: "adopt",
      title: "Read-only in plain git",
      body: remote
        ? "Conch makes changes with jj. Run this in the repo on its host, and the stack shows here:"
        : "Conch makes changes with jj. Your git history, remotes and branches stay as they are.",
      command: remote ? "kit jj adopt" : null,
      action: remote ? null : "Use jj",
    };
  }
  if (access === "needs-jj") {
    return {
      kind: "install",
      title: "jj isn't installed",
      body: `This repo uses jj, and jj 0.48 or newer isn't on ${remote ? "its host's" : "this Mac's"} PATH. Until it is, Conch only reads the repo. Install it with:`,
      command: remote ? "cargo install --locked --bin jj jj-cli" : "brew install jj",
      action: null,
    };
  }
  return null;
}
