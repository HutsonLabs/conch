// The demo's jj workspace: two stacked branches the Source control panel can
// really edit (commit, amend, reword, squash, move, split, reorder, drop,
// undo), kept in memory. demo.ts spreads `jjCommands` into its backend.
type File = { status: string; path: string };
type Change = {
  change: string; commit: string; description: string; parents: string[]; empty: boolean; conflict: boolean;
  immutable: boolean; divergent: boolean; current: boolean; files: File[]; moreFiles: number; conflicts: string[];
  bookmarks: string[]; pushed: boolean;
};
type State = { stack: Change[]; op: string };

const BASE = "zyxwvutszyxwvuts";
let made = 0;
const newId = () => {
  let n = ++made * 7919;
  let id = "";
  for (let i = 0; i < 16; i++) {
    id += "klmnopqrstuvwxyz"[(n >> (i % 12)) & 15];
    n += 31;
  }
  return id;
};
const make = (description: string, files: [string, string][] = [], more: Partial<Change> = {}): Change => ({
  change: newId(), commit: "", description, parents: [], empty: !files.length, conflict: false, immutable: false,
  divergent: false, current: false, files: files.map(([status, path]) => ({ status, path })), moreFiles: 0, conflicts: [], bookmarks: [], pushed: false, ...more,
});

let state: State = {
  op: "",
  stack: [
    make("", [], { current: true }),
    make("Sidebar: show the branches of the stack", [["A", "ui/src/changesPanel.js"], ["M", "ui/src/tree.js"], ["M", "ui/index.html"]], { bookmarks: ["source-control"] }),
    make("Rebase the parser onto the new lexer", [["M", "src-tauri/src/lib.rs"], ["M", "README.md"]], { bookmarks: ["parser-lexer"] }),
    make("Tests for the land target", [["A", "ui/test/landTarget.test.js"]], { pushed: true }),
  ],
};
let past: State[] = [];
// DEMO_JJ=conflict or DEMO_JJ=versions starts the demo with a commit to sort out.
if (process.env.DEMO_JJ === "conflict") Object.assign(state.stack[2], { conflict: true, conflicts: ["README.md"] });
if (process.env.DEMO_JJ === "versions") state.stack[2].divergent = true;

const link = (stack: Change[]) => stack.map((c, i) => ({
  ...c, parents: [stack[i + 1]?.change ?? BASE], empty: !c.files.length, commit: c.change,
}));
const at = (id: string) => {
  const i = state.stack.findIndex((c) => c.change === id);
  if (i < 0) throw `Refused: change ${id.slice(0, 8)} is not in this workspace's stack`;
  return i;
};
const union = (a: File[], b: File[]) => [...a, ...b.filter((f) => !a.some((x) => x.path === f.path))];

function edit(op: string, next: Change[]) {
  past.push(state);
  state = { op, stack: next };
}

/// What a split or a move takes and what it leaves, by file: the demo's files
/// have no lines of their own, so a partly chosen one is on both sides.
function chosen(files: File[], a: any): { take: File[]; leave: File[] } {
  const picks: any[] = a.picks ?? a.files.map((path: string) => ({ path }));
  const of = (f: File) => picks.find((p) => p.path === f.path);
  return { take: files.filter(of), leave: files.filter((f) => !of(f) || of(f).units) };
}

function act(a: any): string {
  const s = state.stack.map((c) => ({ ...c, files: [...c.files] }));
  switch (a.op) {
    case "new":
      edit("Started a new commit", [make("", [], { current: true }), ...s.map((c) => ({ ...c, current: false }))]);
      return "New change";
    case "describe":
      s[at(a.change)].description = a.message;
      edit("Reworded a commit", s);
      return "Described";
    case "squash": {
      const i = at(a.change);
      const j = a.into ? at(a.into) : i + 1;
      if (!s[j]) throw "Error: The parent commit is immutable";
      s[j].files = union(s[j].files, s[i].files);
      s[j].description = a.message ?? (s[j].description || s[i].description);
      if (s[i].current) Object.assign(s[i], { files: [], description: "" });
      else s.splice(i, 1);
      edit("Squashed a commit", s);
      return "Squashed";
    }
    case "move": {
      const [from, to] = [s[at(a.change)], s[at(a.into)]];
      const { take, leave } = chosen(from.files, a);
      to.files = union(to.files, take);
      from.files = leave;
      edit("Moved files between commits", s);
      return "Moved";
    }
    case "split": {
      const i = at(a.change);
      const { take, leave } = chosen(s[i].files, a);
      s[i].files = leave;
      s.splice(i + 1, 0, { ...make(a.message), files: take });
      edit("Split a commit", s);
      return "Split";
    }
    case "reorder": {
      const i = at(a.change);
      const j = a.dir === "up" ? i - 1 : i + 1;
      if (j < 1 || j >= s.length) throw "Refused: already at the end of the stack";
      [s[i], s[j]] = [s[j], s[i]];
      edit("Moved a commit", s);
      return "Moved";
    }
    case "abandon": {
      const i = at(a.change);
      if (s[i].current) s[i] = make("", [], { current: true });
      else s.splice(i, 1);
      edit("Dropped a commit", s);
      return "Abandoned";
    }
    case "resolve": {
      const c = s[at(a.change)];
      if (a.how.conflicts?.some((x: unknown) => !x)) throw "Refused: the demo settles a file in one go";
      c.conflicts = c.conflicts.filter((p) => p !== a.path);
      c.conflict = c.conflicts.length > 0;
      edit("Fixed a conflict", s);
      return "Conflict fixed";
    }
    case "goBack": {
      const to = past[Number(a.to.slice(2))];
      if (!to) throw "Refused: That step is too far back, or no longer there";
      edit(`Went back to: ${to.op}`, to.stack);
      return "Went back";
    }
    case "keepVersion":
      s[at(a.change)].divergent = false;
      edit("Kept one of two versions", s);
      return "Kept this version";
    case "restoreVersion":
      edit("Put an earlier version of a commit back", s);
      return "Restored";
    case "absorb":
      return "Nothing changed.";
    case "commit": {
      const own = s[0].files.filter((f) => !a.files.length || a.files.includes(f.path));
      const branch = s[1]?.bookmarks ?? [];
      if (s[1]) s[1].bookmarks = [];
      s.splice(1, 0, { ...make(a.message), files: own, bookmarks: branch });
      s[0] = make("", s[0].files.filter((f) => !own.includes(f)).map((f) => [f.status, f.path]), { current: true });
      edit(`Committed “${a.message.split("\n")[0]}”`, s);
      return "Committed";
    }
    case "amend":
      edit("Added edits to a commit", s);
      return "Amended";
    case "merge":
      throw "Refused: the demo doesn't merge";
    case "undo": {
      const last = past.pop();
      if (!last) throw "Refused: Nothing to undo here yet";
      const label = state.op;
      state = last;
      return `Undid: ${label}`;
    }
  }
  throw `unknown op ${a.op}`;
}

// --- the commit review (hut_core::review), kept in memory --------------------------------

type Mark = "you" | "agent";
type Note = {
  id: string; path: string; side: "old" | "new"; line: number; placed: boolean; text: string; body: string;
  author: Mark; time: string; state: string; resolvedBy?: Mark;
};
type Kept = { marks: Record<string, Mark>; notes: Note[] };
const reviews = new Map<string, Kept>();
let wrote = 0;

const unitsOf = (f: File) => [
  { oldStart: 1, newStart: 1, lines: [" # demo", "+a line from this commit", " end"] },
  { oldStart: 20, newStart: 21, lines: [" before", `-the old line of ${f.path}`, `+the new line of ${f.path}`, " after"] },
].map((u, i) => ({ id: `${f.path}#${i}`, ...u }));

const keptOf = (id: string) => reviews.get(id) ?? { marks: {}, notes: [] };

function reviewOf(id: string) {
  const c = state.stack[at(id)];
  const kept = keptOf(id);
  const files = c.files.map((f) => {
    const units = unitsOf(f).map((u) => ({ ...u, mark: kept.marks[u.id] }));
    return { path: f.path, status: f.status, linesPickable: true, units, reviewed: units.every((u) => u.mark), changed: false };
  });
  const done = files.filter((f) => f.reviewed);
  return {
    change: id, commit: c.change, description: c.description, current: c.current, immutable: false, files, notes: kept.notes,
    summary: {
      reviewed: done.length, total: files.length, byAgent: done.filter((f) => f.units.some((u) => u.mark === "agent")).length,
      notes: kept.notes.filter((n) => n.state !== "resolved").length,
    },
  };
}

function editReview(id: string, e: any) {
  const kept = structuredClone(keptOf(id));
  const note = kept.notes.find((n) => n.id === e.id);
  const files = state.stack[at(id)].files;
  if (e.op === "mark" || e.op === "unmark") {
    for (const pick of e.files) {
      unitsOf(files.find((f) => f.path === pick.path)!).forEach((u, i) => {
        if (pick.units && !pick.units.includes(i)) return;
        if (e.op === "mark") kept.marks[u.id] = "you";
        else delete kept.marks[u.id];
      });
    }
  } else if (e.op === "note") {
    kept.notes.push({
      id: `n${++wrote}`, path: e.path, side: e.side, line: e.line, placed: true, text: "", body: e.body, author: "you",
      time: new Date().toISOString(), state: "open",
    });
  } else if (e.op === "editNote") note!.body = e.body;
  else if (e.op === "deleteNote") kept.notes = kept.notes.filter((n) => n !== note);
  else if (e.op === "resolve") Object.assign(note!, { state: "resolved", resolvedBy: "you" });
  else if (e.op === "reopen") Object.assign(note!, { state: "open", resolvedBy: undefined });
  if (e.op !== "refresh") {
    wrote++;
    reviews.set(id, kept);
  }
  return reviewOf(id);
}

// --- a commit's earlier versions (hut_core::versions): made up ---------------------------

const demoVersions = (id: string) => {
  const c = state.stack[at(id)];
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const row = (n: number, what: string, min: number, count = 1) => ({
    commit: n ? `${c.change}-v${n}` : c.change, title: c.description, time: ago(min), what, snapshot: what === "", count,
  });
  return {
    change: id, description: c.description, more: false,
    versions: [row(0, "describe commit", 4), row(3, "", 12, 5), row(2, "rebase commit", 50), row(1, "commit", 95)],
  };
};

const demoCompare = (id: string, from: string, restore: boolean) => {
  const files = state.stack[at(id)].files.slice(0, 1).map((f) => ({ path: f.path, status: "M", linesPickable: true, units: unitsOf(f).slice(1) }));
  const ok = !from.endsWith("-v1");
  const why = ok ? undefined : "The commits below have changed since this version";
  return { to: id, files, message: true, gone: false, restore: restore ? { ok, why, disk: ok ? files.map((f) => f.path) : [] } : undefined };
};

// --- conflicts and two versions (hut_core::conflicts, versions::twins) -----------------------

const demoConflicts = (id: string) => {
  const c = state.stack[at(id)];
  return {
    change: id, commit: c.change, description: c.description, current: c.current,
    files: c.conflicts.map((path) => ({
      path, kind: "text", labels: ["main", `Your commit: ${c.description}`],
      conflicts: [
        { sides: ["Tokens come from the new lexer.\n", "The parser reads tokens one at a time.\n"], original: "The parser reads text.\n", before: "# demo\n\n", after: "\n## Use\n", last: false },
        { sides: ["Run `demo --lex`.\n", "Run `demo`.\nIt prints the tree.\n"], original: "Run it.\n", before: "\n## Use\n", after: "", last: true },
      ],
    })),
  };
};

const demoTwins = (id: string) => {
  const c = state.stack[at(id)];
  const time = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const versions = [{ commit: c.change, description: c.description, author: "You", time: time(5), here: true, stays: "Your working copy is on top of it" }];
  if (c.divergent) versions.push({ commit: `${c.change}-2`, description: `${c.description}, reworded`, author: "You", time: time(40), here: false } as any);
  return { change: id, versions };
};

/// The fields a jj workspace's snapshot adds.
export const jjSnapshot = () => ({ vcs: "jj", access: "jj", jjReady: true, jjOp: `${past.length}.${made}.${wrote}` });

export const jjCommands = {
  jj_changes: () => {
    // Each bookmark's commits run from it down to the next one.
    const branches: any[] = [];
    for (const c of state.stack.filter((c) => !c.current)) {
      if (c.bookmarks[0] || !branches.length) {
        branches.push({ name: c.bookmarks[0] ?? null, integration: false, changes: [], published: true, ahead: 0, incoming: 0, replaced: 0 });
      }
      branches.at(-1).changes.push(c.change);
      if (!c.pushed) branches.at(-1).ahead++;
    }
    return {
      workspace: "default", base: "main", truncated: false, ops: [],
      stack: link(state.stack).map((c) => (reviews.has(c.change) ? { ...c, review: reviewOf(c.change).summary } : c)),
      branches, under: { name: "main", incoming: 0 }, remote: "github.com",
      undo: [state, ...[...past].reverse()].map((s) => s.op).filter(Boolean),
      undoOps: [...past.keys()].map((i) => `op${i + 1}`).reverse(),
      workspaces: [
        { name: "fix-parser", root: "/demo/.worktrees/fix-parser", target: "main", pending: 2, conflict: false, subject: "Parser: accept trailing commas", files: ["README.md"] },
        { name: "lexer", root: "/demo/.worktrees/lexer", target: "main", pending: 1, conflict: true, subject: "Lexer rewrite", files: [] },
      ],
    };
  },
  jj_change_diff: ({ file }: { file?: string }) => {
    const f = file ?? "README.md";
    return `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1,2 +1,3 @@\n # demo\n+a line from this change\n end\n`;
  },
  jj_review: ({ change }: { change: string }) => reviewOf(change),
  jj_review_edit: ({ change, edit }: { change: string; edit: any }) => editReview(change, edit),
  jj_conflicts: ({ change }: { change: string }) => demoConflicts(change),
  jj_twins: ({ change }: { change: string }) => demoTwins(change),
  jj_go_back_plan: ({ op }: { op: string }) => {
    const undone = [state, ...[...past].reverse()].slice(0, past.length - Number(op.slice(2))).map((s) => ({ label: s.op, description: "", snapshot: false }));
    return { op, newest: `op${past.length}`, undone, disk: undone.some((s) => s.label.startsWith("Committed")) ? ["ui/src/tree.js"] : [] };
  },
  jj_versions: ({ change }: { change: string }) => demoVersions(change),
  jj_compare: ({ change, from, restore }: { change: string; from: string; restore: boolean }) => demoCompare(change, from, restore),
  jj_change: ({ action }: { action: any }) => act(action),
};
