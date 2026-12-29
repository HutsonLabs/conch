// The Source control panel's rules, kept pure so bun can pin them
// (ui/test/changesModel.test.js); changesPanel.js draws it.
//
// The data is jj_changes' answer (hut_core::changes): the stack `base..@`
// with `@` first, the branches its commits belong to (hut_core::branches),
// and the repo's other workspaces. The panel says all of it in git's words.
// It is read without snapshotting, so `@`'s own files there can be stale:
// they come from the git status snapshot's entries instead (withLiveFiles).

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const shortId = (id) => String(id ?? "").slice(0, 8);

export const firstLine = (text) => String(text ?? "").split("\n")[0].trim();

/// The status snapshot's entries as a commit's files: one row per path,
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

/// A commit's title in its row, and whether it stands in for a missing one.
export function changeTitle(c) {
  const t = firstLine(c?.description);
  return t ? { text: t, missing: false } : { text: "No message", missing: true };
}

/// The panel's branches with their commits' rows, the top one first. `i` is
/// a commit's place in the stack, for changeCan. `unnamed`: what to call a
/// workspace's commits that have no branch yet.
export function branchRows(data, stack, unnamed) {
  const at = new Map(stack.map((c, i) => [c.change, i]));
  return (data?.branches ?? []).map((b) => ({
    ...b,
    title: b.name ?? unnamed,
    rows: b.changes.filter((id) => at.has(id)).map((id) => ({ c: stack[at.get(id)], i: at.get(id) })),
  }));
}

/// The header's button: the one next step with the remote, and its count.
/// Pull comes before push, so nobody's commits are pushed over.
export function syncStep(data, stack) {
  const all = data?.branches ?? [];
  // Main's own commits go only from main.
  const mine = all[0]?.integration ? all : all.filter((b) => !b.integration);
  const sum = (list, k) => list.reduce((n, b) => n + b[k], 0);
  const under = data?.under?.incoming ?? 0;
  const incoming = sum(all, "incoming");
  const ahead = sum(mine, "ahead");
  const replaced = sum(mine, "replaced");
  const fresh = mine.some((b) => b.changes.length && !b.published);
  const step = (kind, n, title, on = true) => ({ kind, n, title, on });
  if (!data?.remote) return step("fetch", 0, "This repo has no remote to push to or pull from", false);
  if (incoming) return step("pull", incoming + under, `${plural(incoming + under, "new commit")} on the remote`);
  if (ahead || replaced || fresh) {
    if (stack.some((c) => c.conflict && !c.current)) return step("push", ahead || replaced, "Fix the conflict first", false);
    return step("push", ahead || replaced, replaced
      ? `Send your commits. Replaces ${plural(replaced, "commit")} on the remote`
      : "Send your commits to the remote");
  }
  if (under) return step("pull", under, `${plural(under, "new commit")} on ${data.under.name}`);
  return step("fetch", 0, "Check the remote for new commits");
}

/// path → the other checkouts that have changed it too.
export function overlaps(workspaces) {
  const out = new Map();
  for (const w of workspaces ?? []) {
    for (const f of w.files ?? []) out.set(f, [...(out.get(f) ?? []), w.name]);
  }
  return out;
}

/// The branches to switch to: this repo's, then the remote's that aren't
/// here. `current` is the one you're on; kit's worktree-* aren't offered.
export function switchTargets(branches, current) {
  const local = (branches?.local ?? []).map((b) => b.name).filter((n) => !n.startsWith("worktree-"));
  const here = new Set(local);
  const remote = (branches?.remote ?? [])
    .map((r) => (typeof r === "string" ? r : r.name))
    .filter((r) => {
      const short = r.slice(r.indexOf("/") + 1);
      return r.includes("/") && short !== "HEAD" && !here.has(short) && !short.startsWith("worktree-");
    });
  return { local: local.filter((n) => n !== current), remote };
}

/// A typed branch name, with spaces as dashes.
export const branchSlug = (text) => String(text ?? "").trim().replace(/\s+/g, "-");

/// A push the remote refused because someone else's got there first, in words.
export const pushRefused = (err) =>
  /unexpectedly moved|stale info|non-fast-forward|fetch first|\(rejected|remote rejected.*(stale|lock)/i.test(String(err ?? ""));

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

/// The mark after a commit's title.
export function changeBadge(c) {
  if (c.conflict) {
    const list = c.conflicts ?? [];
    return { kind: "conflict", text: "conflict", title: list.length ? `Conflicts in ${list.join(", ")}` : "This commit has conflicts" };
  }
  if (c.divergent) return { kind: "conflict", text: "two versions", title: "This commit was changed in two places. Keep one of its versions" };
  return c.pushed ? null : { kind: "ahead", text: "↑", title: "Not pushed yet" };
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
    split: free && c.files.length > 0,
    up: free && !c.current && linear(above, c) && !above.current,
    down: free && !c.current && linear(c, below) && !below.immutable,
    abandon: free,
  };
}

/// The changes `id`'s files or the whole of it may go to.
export function targetsFor(stack, id) {
  return stack.filter((c) => c.change !== id && !c.immutable && !c.divergent);
}

/// What a squash does with two descriptions. Null: nothing to ask (jj keeps
/// the only one there is). Else the combined text to offer.
export function squashMessage(from, into) {
  const a = String(from?.description ?? "").trim();
  const b = String(into?.description ?? "").trim();
  if (!a || !b || a === b) return null;
  return `${b}\n\n${a}`;
}

/// The confirmation before a commit is dropped.
export function dropCopy(c) {
  const n = (c.files?.length ?? 0) + (c.moreFiles ?? 0);
  return {
    title: `Drop “${changeTitle(c).text}”?`,
    body: n
      ? `Its edits to ${plural(n, "file")} go with it; the commits above it stay. Undo brings it back.`
      : "It has no edits. Undo brings it back.",
    confirmLabel: "Drop commit",
    danger: true,
  };
}

/// The backend's refusal of an undo that would take file edits off the disk
/// (hut_core::changes::UNDO_EDITS): the panel asks, then undoes with `edits`.
export const undoTakesEdits = (err) => /undo would take back file edits/i.test(String(err ?? ""));

/// The card a repo shows that Conch can't change yet, or null: jj is missing
/// on its host (`jjReady` false), or the repo doesn't use it.
export function accessCard(access, { remote = false, jjReady = true } = {}) {
  if (access === "needs-jj" || (access === "read-only" && !jjReady)) {
    return {
      kind: "install",
      title: "Source control needs jj",
      body: remote
        ? "jj 0.48 or newer isn't installed on this server. Install it there with:"
        : "jj isn't installed on this computer. Turn on kit in Settings and it installs jj for you.",
      command: remote ? "cargo install --locked --bin jj jj-cli" : null,
      action: remote ? null : "Open Settings",
    };
  }
  if (access === "read-only") {
    return {
      kind: "adopt",
      title: "Turn on source control",
      body: remote
        ? "Conch uses jj, which works alongside Git in the same folder. Run this in the repo on its server:"
        : "Conch uses jj, which works alongside Git in the same folder. Your history, branches and remotes stay as they are.",
      command: remote ? "kit jj adopt" : null,
      action: remote ? null : "Use jj",
    };
  }
  return null;
}
