// The editor's find, the pure half: the find bar's query and toggles as a
// CodeMirror SearchQuery, and the two walks over the document the bar needs
// that CodeMirror's own commands don't do — the incremental "match from here"
// as a query is typed, and the n/total count. editorFindUi.js puts these under
// the shared bar (findBar.js); ui/test/editorFind.test.js pins them.
import { SearchQuery } from "../vendor/codemirror/codemirror.js";

/// The bar's query under its three toggles. `literal` whenever it isn't a
/// regex: the terminal bar and findQuery.js take a plain query at face value,
/// and CodeMirror's default would read a typed "\n" as a newline.
export function toSearchQuery(q, { regex = false, caseSensitive = false, wholeWord = false } = {}, replace = "") {
  return new SearchQuery({
    search: q,
    regexp: regex,
    literal: !regex,
    caseSensitive,
    wholeWord,
    replace,
  });
}

// The first non-empty match in [from, to). Empty matches are skipped: a regex
// like `x*` matches at every position, and landing on one would look like the
// search found nothing while reporting that it had.
function firstMatch(query, state, from, to) {
  for (const c = query.getCursor(state, from, to); !c.next().done;) {
    if (c.value.to > c.value.from) return c.value;
  }
  return null;
}

/// The match an incremental search lands on: the first at or after `from`, so
/// a query still being typed stays on the match it already found rather than
/// walking forward on every keystroke; wrapping to the top when there is none
/// below. Null when the document has no match at all.
export function matchFrom(query, state, from) {
  return firstMatch(query, state, from, state.doc.length)
    ?? (from > 0 ? firstMatch(query, state, 0, state.doc.length) : null);
}

/// How many matches the document holds and which one `sel` sits on (1-based;
/// 0 when the selection isn't a match). Bounded: past `limit` the walk stops
/// and `capped` says so, rather than crossing a huge file on every keystroke.
export function matchStats(query, state, sel, limit = 20000) {
  let total = 0;
  let index = 0;
  for (const c = query.getCursor(state); !c.next().done;) {
    const m = c.value;
    if (m.to === m.from) continue;
    total++;
    if (m.from === sel.from && m.to === sel.to) index = total;
    if (total >= limit) return { index, total, capped: true };
  }
  return { index, total, capped: false };
}

/// The count as the bar shows it: "3/12", "?/12" when the caret has wandered
/// off the matches, "" when there are none (the red field says that).
export function formatCount({ index, total, capped }) {
  if (!total) return "";
  const n = capped ? `${total}+` : `${total}`;
  return `${index || "?"}/${n}`;
}

/// What the bar opens with: the selection when it's a line's worth of text
/// (the convention every editor follows), else the last query.
export function seedQuery(state, last) {
  const sel = state.selection.main;
  if (sel.empty || sel.to > sel.from + 100) return last;
  const text = state.sliceDoc(sel.from, sel.to);
  return text.includes("\n") ? last : text;
}
