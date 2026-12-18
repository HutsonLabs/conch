// A project's Files on the iPhone, pure (design/iphone/project.html B;
// design/plans/iphone-redesign.md §3 "Project B", PJ2): what
// mobileProjectFiles.js draws and what VoiceOver says, with no DOM.
//
//   - the folder you're in is a path relative to the project ("" at its
//     root), kept in the project's route (`path`);
//   - breadcrumbs: the project, then each folder down to where you are;
//   - rows: folders first (with their item counts), then files (size and
//     age as quiet meta, and the git letter of a changed file: the letter
//     is the shape, the tint backs it up, VoiceOver says the word);
//   - ages: minutes, then the time of day (24-hour), yesterday, days, then
//     the date;
//   - the language server for the folder (the one most of its files need),
//     its short label and its state, from lspStatus.js's table and reducer.
import { SERVERS, extOf, serverForExt } from "./lspStatus.js";
import { statusOf } from "./mobileChangesModel.js";

// --- paths ---------------------------------------------------------------------------

/// A folder relative to the project: no leading, trailing or double slashes.
export const normPath = (p) => String(p ?? "").split("/").filter(Boolean).join("/");
export const parentPath = (p) => normPath(p).split("/").slice(0, -1).join("/");
export const childPath = (p, name) => [normPath(p), name].filter(Boolean).join("/");
const baseOf = (p) => normPath(p).split("/").pop() ?? "";

/// The absolute path of `rel` in the project at `root`; an absolute `rel`
/// is taken as it is.
export function absPath(root, rel) {
  const r = String(rel ?? "");
  if (r.startsWith("/")) return r;
  const base = String(root ?? "").replace(/\/+$/, "");
  const n = normPath(r);
  return n ? `${base}/${n}` : base;
}

/// The breadcrumbs: the project, then each folder down to `path`; the last
/// is where you are.
export function crumbs(project, path) {
  const parts = normPath(path).split("/").filter(Boolean);
  const out = [{ name: project, path: "" }];
  parts.forEach((name, i) => out.push({ name, path: parts.slice(0, i + 1).join("/") }));
  return out.map((c, i) => {
    const here = i === out.length - 1;
    return { ...c, here, label: here ? `${c.name}, current folder` : c.name };
  });
}

// --- sizes, ages, counts --------------------------------------------------------------

const KB = 1024;
const UNITS = ["KB", "MB", "GB", "TB"];

/// A file's size as the meta line shows it and VoiceOver reads it.
export function sizeText(bytes) {
  if (bytes == null || !Number.isFinite(bytes)) return null;
  if (bytes < 1000) return { text: `${bytes} B`, spoken: `${bytes} byte${bytes === 1 ? "" : "s"}` };
  let n = bytes / KB;
  let u = 0;
  while (n >= 1000 && u < UNITS.length - 1) {
    n /= KB;
    u++;
  }
  const shown = u > 0 && n < 10 ? String(Math.round(n * 10) / 10) : String(Math.max(1, Math.round(n)));
  const text = `${shown} ${UNITS[u]}`;
  return { text, spoken: text };
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const pad2 = (n) => String(n).padStart(2, "0");
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/// When a file was last changed (`mtime` in seconds), as the meta line
/// shows it and VoiceOver reads it. Local time, 24-hour.
export function ageText(mtime, nowMs) {
  if (!mtime || !Number.isFinite(mtime)) return null;
  const ms = mtime * 1000;
  const min = Math.floor((nowMs - ms) / 60_000);
  if (min < 1) return { text: "now", spoken: "edited just now" };
  if (min < 60) return { text: `${min}m ago`, spoken: `edited ${plural(min, "minute")} ago` };
  const then = new Date(ms);
  const now = new Date(nowMs);
  const days = Math.round((dayStart(now) - dayStart(then)) / 86_400_000);
  if (days <= 0) {
    const t = `${pad2(then.getHours())}:${pad2(then.getMinutes())}`;
    return { text: t, spoken: `edited at ${t}` };
  }
  if (days === 1) return { text: "yesterday", spoken: "edited yesterday" };
  if (days < 7) return { text: `${days} days ago`, spoken: `edited ${days} days ago` };
  const month = MONTHS[then.getMonth()];
  const year = then.getFullYear() === now.getFullYear() ? "" : ` ${then.getFullYear()}`;
  return { text: `${then.getDate()} ${month.slice(0, 3)}${year}`, spoken: `edited on ${then.getDate()} ${month}${year}` };
}

/// A folder's count (fs_list's total); "" while it isn't known.
export function itemsText(n, { capped = false } = {}) {
  if (n == null) return "";
  if (capped) return `${n}+ items`;
  return n === 0 ? "Empty" : plural(n, "item");
}

// --- git marks ---------------------------------------------------------------------------

/// The status snapshot's letters by path from the repo's root, and `of(path)`
/// which also knows a file inside an untracked folder.
export function marksFor(snap) {
  const map = new Map();
  const dirs = [];
  for (const e of snap?.entries ?? []) {
    const full = String(e.path ?? "");
    const st = statusOf(e.status, { conflicted: !!e.conflicted });
    if (full.endsWith("/")) {
      dirs.push([full.slice(0, -1), st]);
      continue;
    }
    // Staged and unstaged both: a conflict, else the first one seen.
    if (!map.has(full) || st.word === "conflicted") map.set(full, st);
  }
  const of = (path) => {
    const p = normPath(path);
    if (map.has(p)) return map.get(p);
    for (const [d, st] of dirs) if (p === d || p.startsWith(`${d}/`)) return st;
    return null;
  };
  return { get: (p) => map.get(p), of };
}

// --- rows --------------------------------------------------------------------------------

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/// fs_list's entries for the folder at `path` as rows: folders first, then
/// files, each by name. `counts` maps a folder's path to `{ n, capped }`
/// once its listing is in; `marks` is marksFor's.
export function fileRows(entries, { path = "", marks = null, counts = null, nowMs = Date.now() } = {}) {
  const sorted = [...(entries ?? [])].sort((a, b) => (a.isDir === b.isDir ? collator.compare(a.name, b.name) : a.isDir ? -1 : 1));
  return sorted.map((e) => {
    const rel = childPath(path, e.name);
    if (e.isDir) {
      const c = counts?.get(rel) ?? null;
      const items = c ? itemsText(c.n, c) : "";
      return { kind: "folder", name: e.name, path: rel, icon: "projects", meta: items ? [items] : [], spoken: items ? [items] : [], mark: null, hint: "Opens the folder" };
    }
    const size = sizeText(e.size);
    const age = ageText(e.mtime, nowMs);
    return {
      kind: "file", name: e.name, path: rel, icon: "doc",
      meta: [size?.text, age?.text].filter(Boolean),
      spoken: [size?.spoken, age?.spoken].filter(Boolean),
      mark: marks?.of(rel) ?? null,
      hint: "Opens the file",
    };
  });
}

/// The sentence VoiceOver reads for a row: the name, "folder" or the
/// change, then the count or the size and age.
export function rowLabel(r) {
  const parts = [r.name, r.kind === "folder" ? "folder" : r.mark?.word, ...(r.spoken ?? [])];
  return parts.filter(Boolean).join(", ");
}

/// fs_search's hits (paths from the project's root) as rows: the name, its
/// folder (the project's name at its root) as the meta.
export function searchRows(hits, { marks = null, project = "" } = {}) {
  return (hits ?? []).map((p) => {
    const path = normPath(p);
    const dir = parentPath(path) || project;
    const mark = marks?.of(path) ?? null;
    const name = baseOf(path);
    return {
      kind: "file", name, path, meta: [dir], icon: "doc", mark, hint: "Opens the file",
      label: [name, mark?.word, `in ${dir}`].filter(Boolean).join(", "),
    };
  });
}

// --- the language server -------------------------------------------------------------------

/// Each server's short label (the chip in the field) and its spoken name.
export const LSP_SHORT = {
  rust: { short: "Rust", name: "Rust" },
  go: { short: "Go", name: "Go" },
  java: { short: "Java", name: "Java" },
  zig: { short: "Zig", name: "Zig" },
  lua: { short: "Lua", name: "Lua" },
  python: { short: "Py", name: "Python" },
  ts: { short: "TS", name: "TypeScript" },
  yaml: { short: "YAML", name: "YAML" },
  bash: { short: "Sh", name: "Shell" },
  web: { short: "Web", name: "HTML and CSS" },
  cpp: { short: "C", name: "C and C++" },
  swift: { short: "Swift", name: "Swift" },
};

/// The server most of `names`' files need (ties: the table's order); null
/// when none of them has one.
export function lspServerFor(names, servers = SERVERS) {
  const n = new Map();
  for (const name of names ?? []) {
    const s = serverForExt(extOf(name), servers);
    if (s) n.set(s, (n.get(s) ?? 0) + 1);
  }
  let best = null;
  for (const s of servers) if ((n.get(s) ?? 0) > (best ? n.get(best) : 0)) best = s;
  return best;
}

/// The chip for `server` in reducer state `st` (lspStatus.js nextState):
/// ready is a dot, starting a ring, failed the error shape, anything else
/// (never started here, exited) a hollow dot, "not running".
export function lspLabel(server, st) {
  if (!server) return null;
  const s = LSP_SHORT[server.id] ?? { short: server.name, name: server.name };
  const phase = st?.phase ?? "idle";
  const [kind, glyph, word] =
    phase === "ready" ? ["ready", "ok", "ready"]
      : phase === "starting" || phase === "installing" ? ["starting", "starting", phase === "installing" ? "installing" : "starting"]
        : phase === "failed" ? ["failed", "error", st?.detail === "crashed" ? "crashed" : "failed"]
          : ["off", "off", "not running"];
  return { short: s.short, kind, glyph, word, label: `${s.name} language server, ${word}` };
}
