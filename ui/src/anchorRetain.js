// Retained-anchor LRU: the pure decision logic behind terminals.js keeping the
// outgoing workspace's tabs (xterms + live shells) parked off-screen so a
// return restores them with scrollback intact. Extracted so the ordering /
// eviction / pinning rules are unit-testable (ui/test/anchorRetain.test.js).
//
// Model: `order` is the list of retained anchor keys, least-recently-used
// first. The ACTIVE anchor is never in `order` — it is pinned by construction
// (its tabs are on screen, not parked) and does not count against the cap.
// Callers own the side effects: a key in `evicted` means "hang up that
// anchor's shells now" (the existing destroy/pty_kill path).

/// Normalize a cap value: a non-negative integer (bad input falls back to 0).
function normCap(cap) {
  const n = Number(cap);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

/// Trim `order` to `cap`, evicting from the least-recently-used end.
function applyCap(order, cap) {
  const keep = normCap(cap);
  const cut = Math.max(0, order.length - keep);
  return { order: order.slice(cut), evicted: order.slice(0, cut) };
}

/// A workspace switch: `outgoing` (the anchor being left, may be null on the
/// first switch) becomes the most-recently-used retained entry; `incoming`
/// (the anchor becoming active) is pulled out of the retained set — active is
/// pinned and never counted or evicted. Returns the new order plus the keys
/// whose shells must be hung up.
export function planSwitch({ order = [], outgoing = null, incoming = null, cap = 0 } = {}) {
  const next = order.filter((k) => k !== outgoing && k !== incoming);
  if (outgoing != null) next.push(outgoing);
  return applyCap(next, cap);
}

/// The cap setting changed (or is being enforced at boot): evict the
/// least-recently-used entries beyond the new cap. Growing the cap never
/// resurrects anything — evicted is evicted.
export function planCapChange({ order = [], cap = 0 } = {}) {
  return applyCap(order.slice(), cap);
}

/// An anchor disappeared for reasons of its own (removed from the sidebar):
/// drop it from the retained order. Whether its shells need hanging up is the
/// caller's business — this only forgets the key.
export function planRemove({ order = [], key = null } = {}) {
  return { order: order.filter((k) => k !== key) };
}
