// The start screen's decisions, kept pure so they can be pinned in tests:
// what a workspace with every panel closed offers, and the shell counts it
// reports. startScreen.js does the DOM and the IO.
//
// The counts are the point. Closing the terminal panel hides it and nothing
// more — every shell keeps running in its holder — so the screen says how
// many are still there, per project, which is also the only place the app
// shows every shell on this machine at a glance.

/// Live shells per project, from parseWindows rows (shellReconcile.js).
/// Only windows that are ours (a pane key) and still alive count: a user's
/// own window in a project session is not a term.hut shell, and a dead one
/// is a window the pane-died hook is about to collect.
export function countShells(rows) {
  const counts = new Map();
  for (const w of rows ?? []) {
    if (!w?.paneKey || w.dead || !w.project) continue;
    counts.set(w.project, (counts.get(w.project) ?? 0) + 1);
  }
  return counts;
}

/// "1 shell running" / "3 shells running"; empty for none.
export function shellLabel(n) {
  if (!n) return "";
  return `${n} shell${n === 1 ? "" : "s"} running`;
}

const baseName = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || String(p ?? "");

/// The workspace's recent files, front file first, deduped, at most `limit`.
/// Reads the editor's own memory (editor.js): `editorFiles[key].file` is the
/// file in front (kept after the last tab closes, as the most recent one),
/// `editorOpen[key]` the workspace's other open tabs.
export function recentFiles(ui, key, limit = 5) {
  const out = [];
  const add = (p) => {
    if (typeof p === "string" && p && !out.includes(p)) out.push(p);
  };
  add(ui?.editorFiles?.[key]?.file);
  for (const p of ui?.editorOpen?.[key] ?? []) add(p);
  return out.slice(0, limit).map((path) => ({ path, label: relLabel(path, key) }));
}

/// A path as it reads under its project: relative when inside it, else whole.
export function relLabel(path, root) {
  const r = String(root ?? "").replace(/\/+$/, "");
  if (r && path.startsWith(r + "/")) return path.slice(r.length + 1);
  return path;
}

/// Whether the welcome is owed: a new install (main.js writes welcomeDone
/// false on its first launch; an older install has no key and never sees
/// it) that has no project yet. A project, or asking for the terminal, ends
/// it for good.
export function welcomeDue(ui, projects) {
  return ui?.welcomeDone === false && !projects;
}

/// The welcome's two lines: what a project is, and what not having one means.
/// The anchored model is the one idea a terminal user hasn't met before
/// (PRODUCT.md, Users); this is the only place it is said up front.
export const WELCOME_LINES = [
  "A project is a folder, on this Mac or on a server, that its terminals, " +
    "files, editor, git branch and agents all follow. Switch projects and all of it switches.",
  "Without one, Conch is a plain terminal. Shells and agents keep running after the window closes.",
];

/// Everything the screen shows, from plain inputs.
///
///   anchor        — the active anchor, or null ("No project")
///   anchors       — every anchor, for the switcher
///   shellsOf      — anchor → live shells for it, or null when unknown
///                   (no holders there, or a host not probed yet)
///   appShells     — the terminal panel's own panes in this workspace, the
///                   count used when the listing can't answer for it
///   localCounts   — the local server's Map project → shells, or null; its
///                   projects no local anchor claims are listed as strays
///   projectOf     — anchor → its project name (shellPersist projectFor)
///   recent        — recentFiles(...) for this workspace
///   editorHasFile — whether the editor has something to show
///   notch         — { on } where the notch can be switched (the desktop
///                   app), else null; offered only with no project
export function startModel({
  anchor = null,
  anchors = [],
  shellsOf = () => null,
  appShells = 0,
  localCounts = null,
  projectOf = () => null,
  recent = [],
  editorHasFile = false,
  notch = null,
}) {
  const shells = anchor ? (shellsOf(anchor) ?? appShells) : appShells;
  // No project anywhere yet: the welcome — what a project is, and the three
  // ways to one (a folder here, a server, an agent's TUI) before the plain
  // terminal.
  if (!anchor && !anchors.length) {
    return {
      title: "Welcome to Conch",
      intro: WELCOME_LINES,
      actions: [
        { id: "add-project", label: "Open a folder as a project…", keys: "", meta: "" },
        { id: "connect", label: "Connect to a server…", keys: "", meta: "" },
        { id: "agent", label: "Start an agent", keys: "⌥⌘T", meta: "" },
        { id: "terminal", label: "Open terminal", keys: "⌘1", meta: shellLabel(shells) },
      ],
      recent: [],
      projects: [],
      strays: [...(localCounts ?? [])].filter(([, n]) => n > 0)
        .map(([p, n]) => ({ id: null, label: p, meta: shellLabel(n), shells: n })),
      notch: notch ? { on: !!notch.on } : null,
    };
  }
  const actions = [
    { id: "terminal", label: "Open terminal", keys: "⌘1", meta: shellLabel(shells) },
    { id: "agent", label: "Start an agent", keys: "⌥⌘T", meta: "" },
  ];
  if (anchor) actions.push({ id: "quick-open", label: "Open file…", keys: "⌘O", meta: "" });
  if (anchor && editorHasFile) actions.push({ id: "editor", label: "Show editor", keys: "⌘2", meta: "" });
  actions.push({ id: "add-project", label: "Open project…", keys: "", meta: "" });
  // Every project's shells together, and where they are stopped
  // (shellSessionsUi.js). Only once there is more than this workspace's to
  // see: otherwise the terminal row above already says it all.
  const total = [...(localCounts ?? new Map()).values()].reduce((s, n) => s + n, 0);
  if (total > shells) actions.push({ id: "sessions", label: "Shell sessions…", keys: "", meta: shellLabel(total) });

  // Other projects: every anchor that isn't this one, with its shell count
  // (busy ones first, otherwise the anchors' own order)...
  const projects = anchors
    .filter((a) => !anchor || a.id !== anchor.id)
    .map((a) => {
      const n = shellsOf(a) ?? 0;
      return { id: a.id, label: baseName(a.path), remote: !!a.connection, meta: shellLabel(n), shells: n };
    })
    .sort((x, y) => (y.shells > 0) - (x.shells > 0));

  // ...then local projects no local anchor accounts for (opened from
  // another client, or a workspace since removed). Informational: there is
  // no workspace to switch to.
  const claimed = new Set(
    anchors.filter((a) => !a.connection).map((a) => projectOf(a)).filter(Boolean),
  );
  const strays = [];
  for (const [p, n] of localCounts ?? []) {
    if (!claimed.has(p) && n > 0) strays.push({ id: null, label: p, meta: shellLabel(n), shells: n });
  }

  return {
    title: anchor ? baseName(anchor.path) : "No project open",
    intro: [],
    actions,
    recent: anchor ? recent : [],
    projects: projects.slice(0, 8),
    strays,
    notch: null,
  };
}
