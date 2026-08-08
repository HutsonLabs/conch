// Name matching for the file tree: the filter field's fuzzy/substring match
// and the bare-letter type-ahead jump. Pure; tree.js owns the DOM side.

/// Does `name` match the filter `query`? Substring matches win (earlier is
/// better, a prefix best of all); otherwise an in-order subsequence still
/// counts, just weaker. Returns null for a miss, `{score, start?, end?}` for
/// a hit — start/end delimit the substring run when there is one.
export function filterMatch(query, name) {
  if (!query) return null;
  const q = query.toLowerCase();
  const n = name.toLowerCase();
  const i = n.indexOf(q);
  if (i >= 0) return { score: (i === 0 ? 200 : 100) - i, start: i, end: i + q.length };
  let j = 0;
  for (let k = 0; k < n.length && j < q.length; k++) {
    if (n[k] === q[j]) j++;
  }
  return j === q.length ? { score: 10 } : null;
}

/// Type-ahead: the index of the next name starting with `prefix`, scanning
/// forward from the focused row and wrapping. A single-letter prefix starts
/// *after* the current row so repeated presses cycle through the hits; a
/// longer buffer includes it so refining the prefix doesn't jump away.
export function typeAheadIndex(names, from, prefix) {
  if (!names.length || !prefix) return -1;
  const p = prefix.toLowerCase();
  const n = names.length;
  const start = prefix.length === 1 ? from + 1 : Math.max(from, 0);
  for (let s = 0; s < n; s++) {
    const i = (((start + s) % n) + n) % n;
    if (names[i].toLowerCase().startsWith(p)) return i;
  }
  return -1;
}

/// Every ancestor directory of a relative path, shallowest first
/// ("a/b/c.txt" → ["a", "a/b"]). Used to expand the folders that hold a
/// deep filter match.
export function ancestorDirs(rel) {
  const segs = rel.split("/").slice(0, -1);
  const out = [];
  let cur = "";
  for (const s of segs) {
    cur = cur ? `${cur}/${s}` : s;
    out.push(cur);
  }
  return out;
}
