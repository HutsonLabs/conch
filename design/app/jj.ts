// The demo's jj workspace: a small stack the Changes panel can really edit
// (describe, squash, move, split, reorder, abandon, undo, redo), kept in
// memory. demo.ts spreads `jjCommands` into its backend.
type File = { status: string; path: string };
type Change = {
  change: string; commit: string; description: string; parents: string[]; empty: boolean; conflict: boolean;
  immutable: boolean; divergent: boolean; current: boolean; files: File[]; moreFiles: number; conflicts: string[];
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
  divergent: false, current: false, files: files.map(([status, path]) => ({ status, path })), moreFiles: 0, conflicts: [], ...more,
});

let state: State = {
  op: "snapshot working copy",
  stack: [
    make("", [], { current: true }),
    make("Sidebar: the Changes panel shows the stack", [["A", "ui/src/changesPanel.js"], ["M", "ui/src/tree.js"], ["M", "ui/index.html"]]),
    make("Rebase the parser onto the new lexer", [["M", "src-tauri/src/lib.rs"], ["M", "README.md"]], { conflict: true, conflicts: ["README.md"] }),
    make("Tests for the land target", [["A", "ui/test/landTarget.test.js"]]),
  ],
};
let past: State[] = [];
let future: State[] = [];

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
  future = [];
  state = { op, stack: next };
}

function act(a: any): string {
  const s = state.stack.map((c) => ({ ...c, files: [...c.files] }));
  switch (a.op) {
    case "new":
      edit("new empty commit", [make("", [], { current: true }), ...s.map((c) => ({ ...c, current: false }))]);
      return "New change";
    case "describe":
      s[at(a.change)].description = a.message;
      edit(`describe commit ${a.change}`, s);
      return "Described";
    case "squash": {
      const i = at(a.change);
      const j = a.into ? at(a.into) : i + 1;
      if (!s[j]) throw "Error: The parent commit is immutable";
      s[j].files = union(s[j].files, s[i].files);
      s[j].description = a.message ?? (s[j].description || s[i].description);
      if (s[i].current) Object.assign(s[i], { files: [], description: "" });
      else s.splice(i, 1);
      edit("squash commits", s);
      return "Squashed";
    }
    case "move": {
      const [from, to] = [s[at(a.change)], s[at(a.into)]];
      to.files = union(to.files, from.files.filter((f) => a.files.includes(f.path)));
      from.files = from.files.filter((f) => !a.files.includes(f.path));
      edit("squash commits", s);
      return a.files.length === 1 ? `Moved ${a.files[0]}` : `Moved ${a.files.length} files`;
    }
    case "split": {
      const i = at(a.change);
      const files = s[i].files.filter((f) => a.files.includes(f.path));
      s[i].files = s[i].files.filter((f) => !a.files.includes(f.path));
      s.splice(i + 1, 0, { ...make(a.message), files });
      edit("split commit", s);
      return "Split";
    }
    case "reorder": {
      const i = at(a.change);
      const j = a.dir === "up" ? i - 1 : i + 1;
      if (j < 1 || j >= s.length) throw "Refused: already at the end of the stack";
      [s[i], s[j]] = [s[j], s[i]];
      edit("rebase commit", s);
      return "Moved";
    }
    case "abandon": {
      const i = at(a.change);
      if (s[i].current) s[i] = make("", [], { current: true });
      else s.splice(i, 1);
      edit(`abandon commit ${a.change}`, s);
      return "Abandoned";
    }
    case "absorb":
      return "Nothing changed.";
    case "undo": {
      const last = past.pop();
      if (!last) throw "Error: Cannot undo root operation";
      future.push(state);
      state = last;
      return "Undone";
    }
    case "redo": {
      const next = future.pop();
      if (!next) throw "Error: Nothing to redo";
      past.push(state);
      state = next;
      return "Redone";
    }
  }
  throw `unknown op ${a.op}`;
}

/// The fields a jj workspace's snapshot adds.
export const jjSnapshot = () => ({ vcs: "jj", access: "jj", jjOp: `${past.length}.${made}` });

export const jjCommands = {
  jj_changes: () => {
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const log = [state, ...[...past].reverse()].map((s, i) => ({
      id: `op${past.length - i}`, description: s.op, time: ago(i * 7), snapshot: s.op.startsWith("snapshot"), workspace: "default",
    }));
    return {
      workspace: "default", base: "main", truncated: false, stack: link(state.stack), ops: log,
      workspaces: [
        { name: "fix-parser", root: "/demo/.worktrees/fix-parser", target: "main", pending: 2, conflict: false, subject: "Parser: accept trailing commas" },
        { name: "lexer", root: "/demo/.worktrees/lexer", target: "main", pending: 1, conflict: true, subject: "Lexer rewrite" },
        { name: "notes", root: "/demo/.worktrees/notes", target: "main", pending: 0, conflict: false, subject: "" },
      ],
    };
  },
  jj_change_diff: ({ file }: { file?: string }) => {
    const f = file ?? "README.md";
    return `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1,2 +1,3 @@\n # demo\n+a line from this change\n end\n`;
  },
  jj_change: ({ action }: { action: any }) => act(action),
};
