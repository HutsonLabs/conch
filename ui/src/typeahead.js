// Composer-autocomplete logic for the chat panel (claude.js). Pure (DOM-free);
// tested in ui/test/typeahead.test.js. The pieces:
//
//   slashQuery       — "/" trigger detection: matches a slash-command token on
//                      the caret's own line, so a command can be completed at
//                      the start of any composer line, not only when it is the
//                      entire input.
//   makeDebouncedSearch — the @-file typeahead's IPC guard: debounces the
//                      per-keystroke fs_search and drops stale responses
//                      (latest-wins sequence token), so a slow early query can
//                      never overwrite the results of a later one.
//   normalizeCommands — the CLI's advertised-command lists (system-init
//                      slash_commands, initialize-handshake commands) in either
//                      shape — bare names or {name, description} objects —
//                      normalized to [{name, desc, src}].
//   commandSource    — the provenance marker the CLI embeds in a command's
//                      description ("cut a release (project)"), split into a
//                      badge source + the clean display description.
//   skillDocTarget   — where a command's SKILL.md must live, by scope
//                      convention, for the popup's ⌘↵ open-in-editor.
//   SLASH_FOOTER     — the popup's hint-footer content, kept here with the
//                      rest of the popup's data model.

/// Detect a slash-command token on the line the caret sits in.
/// Returns null when that line isn't a lone `/word` token, else:
///   query     — the text after the slash, for filtering the command list
///   lineStart — offset of the line's first character in `value`
///   lineEnd   — offset just past the line's last character (before the \n)
///   whole     — true when the composer holds nothing but this token, i.e.
///               the pre-existing "entire input" case: completion may replace
///               the input and dispatch. When false the caller should splice
///               the command into [lineStart, lineEnd) instead.
export function slashQuery(value, caret) {
  const lineStart = value.lastIndexOf("\n", caret - 1) + 1;
  const nl = value.indexOf("\n", caret);
  const lineEnd = nl === -1 ? value.length : nl;
  if (caret < lineStart || caret > lineEnd) return null;
  const m = /^\/([\w:-]*)$/.exec(value.slice(lineStart, lineEnd).trim());
  if (!m) return null;
  return {
    query: m[1],
    lineStart,
    lineEnd,
    whole: value.trim() === value.slice(lineStart, lineEnd).trim(),
  };
}

/// Wrap an async `search(query)` in a debounce + latest-wins guard. Returns
/// `run(query, apply)`: schedules the search after `delay` ms of quiet; when
/// it resolves, `apply(results)` fires only if no newer run (or cancel)
/// superseded it — stale responses are dropped, never applied out of order.
/// `run.cancel()` voids both the pending timer and any in-flight response
/// (for when the popup context changes to non-@ before the search lands).
/// `timers` is injectable for tests; defaults to the real setTimeout pair.
export function makeDebouncedSearch(search, { delay = 120, timers } = {}) {
  const t = timers ?? {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (id) => clearTimeout(id),
  };
  let timer = null;
  let seq = 0;
  const run = (query, apply) => {
    const token = ++seq;
    if (timer != null) t.clear(timer);
    timer = t.set(async () => {
      timer = null;
      const results = await search(query);
      if (token === seq) apply(results);
    }, delay);
  };
  run.cancel = () => {
    seq++;
    if (timer != null) t.clear(timer);
    timer = null;
  };
  return run;
}

// The provenance markers the CLI's own serializer appends to a command's
// description before putting it on the wire (the initialize handshake's
// commands array carries no structured source field — the marker in the
// description text is the only source signal a client gets). Trailing-marker
// map: wire text → badge source. "project, gitignored" is the CLI's label for
// .claude/settings.local.json-scoped entries; "claude.ai sync" is a skill
// synced from the user's claude.ai account — both still user/project scope.
// Markers with no badge of their own (cli flag, managed, dynamic workflow)
// are deliberately absent: they stay in the visible description, since
// stripping them would hide provenance instead of badging it.
const SRC_MARKERS = new Map([
  ["user", "user"],
  ["project", "project"],
  ["project, gitignored", "project"],
  ["plugin", "plugin"],
  ["claude.ai sync", "user"],
]);

/// Split a CLI-provided description into its provenance and its display text.
/// Returns {src, desc, plugin?}:
///   src    — "project" | "user" | "plugin" | null (null: builtin, or a
///            marker we don't badge)
///   desc   — the description with a recognized marker stripped
///   plugin — the plugin's display name, when the CLI prefixed one
/// Recognized shapes (exactly what the CLI emits, nothing fuzzier):
///   "…desc (user)"            → user       (likewise the other SRC_MARKERS)
///   "(Plugin Name) desc…"     → plugin, named
/// Any other parenthetical is prose and passes through untouched.
export function commandSource(desc) {
  const d = String(desc ?? "").trim();
  const tail = /^(.*?)\s*\(([^()]+)\)$/.exec(d);
  if (tail && SRC_MARKERS.has(tail[2])) {
    return { src: SRC_MARKERS.get(tail[2]), desc: tail[1] };
  }
  const head = /^\(([^()]{1,64})\)\s+(\S.*)$/.exec(d);
  if (head) return { src: "plugin", desc: head[2], plugin: head[1] };
  return { src: null, desc: d };
}

/// Normalize a CLI-advertised command list to [{name, desc, src}]. Tolerates
/// both wire shapes: the system init's slash_commands (bare name strings
/// today; objects would also be accepted) and the initialize handshake's
/// commands (objects with description / argumentHint). The description's
/// provenance marker is split off into src (commandSource above); entries
/// marked not user-invocable are dropped — same filter the CLI applies when
/// it builds the init message's name list.
export function normalizeCommands(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const c of list) {
    if (typeof c === "string") {
      out.push({ name: c, desc: "", src: null });
    } else if (c && typeof c.name === "string" && c.userInvocable !== false) {
      const { src, desc, plugin } = commandSource(c.description ?? c.argumentHint ?? "");
      out.push({ name: c.name, desc, src, ...(plugin ? { plugin } : {}) });
    }
  }
  return out;
}

/// Where ⌘↵ should look for the selected command's SKILL.md. The wire carries
/// no path, so this is the scope convention the CLI itself loads from:
///   project → <cwd>/.claude/skills/<name>/SKILL.md, then the single-file
///             .claude/commands/<name>.md form; a "dir:name"-scoped entry
///             resolves inside <cwd>/<dir>/.
///   user    → the same pair under <home>/.claude/.
///   plugin  → versioned cache dirs (~/.claude/plugins/cache/<marketplace>/
///             <plugin>/<version>/skills/…) make a static path unknowable;
///             returns a {search} the caller feeds to fs_search instead.
/// Returns {candidates, search} — try candidates in order, fall back to the
/// search when present — or null when there is nothing to open ("panel"
/// commands are the app's own, builtins live inside the CLI binary).
export function skillDocTarget({ name, src, plugin } = {}, { cwd, home } = {}) {
  if (!name || !src || src === "panel") return null;
  const colon = name.lastIndexOf(":");
  const scope = colon === -1 ? "" : name.slice(0, colon);
  const base = colon === -1 ? name : name.slice(colon + 1);
  if (!base) return null;
  const trim = (p) => String(p).replace(/\/+$/, "");
  if (src === "plugin") {
    if (!home) return null;
    return {
      candidates: [],
      search: { root: `${trim(home)}/.claude/plugins/cache`, query: `${base}/SKILL.md` },
    };
  }
  const root = src === "project" ? cwd : home;
  if (!root) return null;
  // Only a project command can be directory-scoped; a user-level name keeps
  // its base under ~/.claude either way.
  const dir = src === "project" && scope ? `${trim(root)}/${scope}` : trim(root);
  return {
    candidates: [`${dir}/.claude/skills/${base}/SKILL.md`, `${dir}/.claude/commands/${base}.md`],
    search: null,
  };
}

/// The "/" popup's footer, per the 03-skills mockup: key hints on the left,
/// the provenance note on the right. Data lives here with the rest of the
/// popup model; claude.js renders it verbatim.
export const SLASH_FOOTER = {
  hints: [
    ["↹", "complete"],
    ["↵", "run"],
    ["⌘↵", "open SKILL.md"],
    ["esc", "dismiss"],
  ],
  note: "from the CLI init message — the TUI's own list",
};
