// Query → RegExp for the find bar (ui/src/find.js). Pure — no DOM — so the
// chat backend's semantics are pinned by ui/test/findQuery.test.js.
//
// The terminal backend doesn't search with this (the vendored search addon
// compiles its own regex from the same three flags), but the bar still calls
// buildFindQuery first as the validity gate for both backends: an invalid
// pattern paints the input red and shows "–" instead of ever reaching a
// backend that would throw.

/// Escape a literal string for embedding in a RegExp source.
export function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/// Compile the bar's query under its three toggles. Returns a global RegExp
/// ("g", plus "i" unless caseSensitive), or null for an empty query or a
/// pattern that doesn't compile — the caller treats null as "nothing to
/// search", never as something to rethrow.
export function buildFindQuery(q, { regex = false, caseSensitive = false, wholeWord = false } = {}) {
  if (!q) return null;
  // The non-capturing group keeps the boundary binding to the whole pattern —
  // without it, whole-word "foo|bar" would anchor only foo's head and bar's
  // tail. Lookarounds rather than \b, because \b inverts at a non-word edge:
  // \bf\(x\)\b could never match a standalone "f(x)", while "no word char on
  // either side" is what whole-word actually means.
  let src = regex ? q : escapeRegex(q);
  if (wholeWord) src = `(?<!\\w)(?:${src})(?!\\w)`;
  try {
    return new RegExp(src, caseSensitive ? "g" : "gi");
  } catch {
    return null;
  }
}
