// Composer-autocomplete logic for the chat panel (claude.js). Pure (DOM-free);
// tested in ui/test/typeahead.test.js. Three pieces:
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
//                      normalized to [{name, desc}].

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

/// Normalize a CLI-advertised command list to [{name, desc}]. Tolerates both
/// wire shapes: the system init's slash_commands (bare name strings today;
/// objects would also be accepted) and the initialize handshake's commands
/// (objects with description / argumentHint). Entries marked not
/// user-invocable are dropped — same filter the CLI applies when it builds
/// the init message's name list.
export function normalizeCommands(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const c of list) {
    if (typeof c === "string") {
      out.push({ name: c, desc: "" });
    } else if (c && typeof c.name === "string" && c.userInvocable !== false) {
      out.push({ name: c.name, desc: c.description ?? c.argumentHint ?? "" });
    }
  }
  return out;
}
