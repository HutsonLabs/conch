// The run's session tree (E11 #57): a subagent glyph by the card label whose
// tooltip carries the counts, and the popover the glyph opens — main session
// plus every subagent, box-drawing prefixed, with per-session token counts.
//
// Standalone by design: the dashboard that hosts this is another epic, so
// everything DOM-shaped is built from a plain `tree` object (the Rust
// housekeep_session_tree result, camelCased over the wire):
//   { label, total, live, subagentsLive, mainLive, mainTurns, mainTokens,
//     subagents: [{ name, live, tokens, isolated }] }
// The pure helpers (tooltip, head, rows, token format) are what the tests pin;
// the render functions are a thin DOM skin over them. No imports — nothing
// here may lean on modules the dashboard epic owns.

/// Popover footer, exact copy (mockup 09-housekeeping.html).
export const SESSION_TREE_FOOTER =
  "Subagents share the agent's worktree unless isolated — isolated ones land " +
  "in housekeeping when they leave anything behind.";

/// Token count in the tree's mono style: always the k-form with one decimal
/// ("12.8k", "0.9k"), so a column of counts reads as one unit.
export function fmtTok(n) {
  return `${((n ?? 0) / 1000).toFixed(1)}k`;
}

/// The card-side glyph tooltip, or null when the run has no subagents (no
/// subagents — no glyph; the marks stay quiet on a plain run).
export function sessionTip(tree) {
  if (!tree || !(tree.subagents?.length > 0)) return null;
  const s = `${tree.total} sessions this run`;
  const live = tree.subagentsLive ?? 0;
  const tail = live > 0 ? ` · ${live} subagent${live === 1 ? "" : "s"} live` : "";
  return `${s}${tail} — click for the tree`;
}

/// Popover head: `<label> — sessions` over `5 this run · 3 live`.
export function headSummary(tree) {
  return {
    title: `${tree.label} — sessions`,
    sub: `${tree.total} this run · ${tree.live} live`,
  };
}

/// The popover's row models, main first: { prefix, live, name, tok }.
/// Box-drawing prefixes — main bare, then ├ for every subagent but the last,
/// └ closing the tree.
export function treeRows(tree) {
  const rows = [
    {
      prefix: "",
      live: !!tree.mainLive,
      name: "main",
      tok: `turn ${tree.mainTurns ?? 0} · ${fmtTok(tree.mainTokens)} tok`,
    },
  ];
  const subs = tree.subagents ?? [];
  subs.forEach((s, i) => {
    rows.push({
      prefix: i === subs.length - 1 ? "└" : "├",
      live: !!s.live,
      name: s.name,
      tok: fmtTok(s.tokens),
    });
  });
  return rows;
}

// --- DOM skin ---------------------------------------------------------------

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// Phosphor "tree-structure" outline, same mark the mockup card wears.
const SUBS_SVG =
  '<svg viewBox="0 0 256 256" fill="currentColor"><path d="M176 156h32a20 20 ' +
  "0 0 0 20-20v-32a20 20 0 0 0-20-20h-32a20 20 0 0 0-20 20v4H92V84h4a20 20 0 " +
  "0 0 20-20V32a20 20 0 0 0-20-20H64a20 20 0 0 0-20 20v32a20 20 0 0 0 20 " +
  "20h4v108a28 28 0 0 0 28 28h60v4a20 20 0 0 0 20 20h32a20 20 0 0 0 " +
  "20-20v-32a20 20 0 0 0-20-20h-32a20 20 0 0 0-20 20v4H96a4 4 0 0 " +
  "1-4-4v-60h64v4a20 20 0 0 0 20 20M68 36h24v24H68Zm112 160h24v24h-24Zm0-88h24" +
  'v24h-24Z" stroke="currentColor" stroke-width="3"/></svg>';

/// The card-side contract: the subagent glyph for the label slot, or null when
/// the run has none. `onOpen(tree)` is the click target (the dashboard points
/// it at mountSessionTree).
export function sessionGlyph(tree, onOpen) {
  const tip = sessionTip(tree);
  if (!tip) return null;
  const span = el("span", "subs tip tb");
  span.dataset.tip = tip;
  span.innerHTML = SUBS_SVG; // static markup, no interpolation
  if (onOpen) {
    span.addEventListener("click", (e) => {
      e.stopPropagation();
      onOpen(tree);
    });
  }
  return span;
}

/// Build the popover element (`.pop.st-pop`): head, tree rows, footer.
export function renderSessionTree(tree) {
  const pop = el("div", "pop st-pop");

  const head = el("div", "pop-head");
  const h = headSummary(tree);
  head.appendChild(el("span", "t", h.title));
  head.appendChild(el("span", "s", h.sub));
  pop.appendChild(head);

  for (const r of treeRows(tree)) {
    const row = el("div", "st-row");
    if (r.prefix) row.appendChild(el("span", "tree", r.prefix));
    row.appendChild(el("span", `abadge ${r.live ? "abadge-working" : "abadge-done"}`));
    row.appendChild(el("span", "nm", r.name));
    row.appendChild(el("span", "tok", r.tok));
    pop.appendChild(row);
  }

  pop.appendChild(el("div", "pop-foot", SESSION_TREE_FOOTER));
  return pop;
}

/// Mount (or replace) the popover under `host`. Returns the element; the
/// caller owns positioning and dismissal.
export function mountSessionTree(host, tree) {
  host.querySelector(".st-pop")?.remove();
  const pop = renderSessionTree(tree);
  host.appendChild(pop);
  return pop;
}
