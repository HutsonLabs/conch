// /context breakdown card.
// The CLI prints /context as a block-glyph grid plus a legend of
// "⛁ Category: 3.0k tokens (1.5%)" lines. Parse the legend (and the
// "model · used/limit tokens (pct%)" header) and render it the way the
// VS Code extension does: a stacked fill bar and a swatch table. The glyph
// grid itself is dropped — the bar carries the same information.
import { div } from "./dom.js";

export const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function parseContextOutput(text) {
  const clean = text.replace(ANSI_RE, "");
  if (!/free space/i.test(clean)) return null;
  let head = null;
  const cats = [];
  // The legend sits to the RIGHT of the block-glyph grid, so lines look like
  // "⛁ ⛁ ⛀ ⛶   ⛁ System prompt: 3.0k tokens (1.5%)". Match line tails, not
  // line starts, and let the glyph columns fall away on their own.
  // Newer CLIs emit /context as markdown: a "**Model:** X" / "**Tokens:** a / b (p%)"
  // header plus a "| Category | Tokens | Percentage |" table.
  let model = null;
  for (const raw of clean.split("\n")) {
    const line = raw.trim();
    let m = line.match(
      /(\S+)\s*[·•]\s*([\d.,]+[km]?)\s*\/\s*([\d.,]+[km]?)\s*tokens\s*\((\d+(?:\.\d+)?)%\)\s*$/i
    );
    if (m && !head) {
      head = { model: m[1], used: m[2], limit: m[3], pct: parseFloat(m[4]) };
      continue;
    }
    m = line.match(/^\*\*Model:\*\*\s*(\S+)/);
    if (m) { model = m[1]; continue; }
    m = line.match(/^\*\*Tokens:\*\*\s*([\d.,]+[km]?)\s*\/\s*([\d.,]+[km]?)\s*\((\d+(?:\.\d+)?)%\)/i);
    if (m && !head) {
      head = { model: model ?? "", used: m[1], limit: m[2], pct: parseFloat(m[3]) };
      continue;
    }
    // "| System prompt | 2.5k | 0.2% |" — other tables (MCP tools, skills)
    // have no %-column, so they fall through.
    m = line.match(/^\|\s*([A-Za-z][\w /()-]*?)\s*\|\s*([\d.,]+[km]?)\s*\|\s*(\d+(?:\.\d+)?)%\s*\|$/);
    if (m) { cats.push({ name: m[1].trim(), tokens: m[2], pct: parseFloat(m[3]) }); continue; }
    // "⛁ System prompt: 3.0k tokens (1.5%)" / "⛶ Free space: 182.7k (91.4%)"
    m = line.match(
      /([A-Za-z][\w /()-]*?):\s*([\d.,]+[km]?)\s*(?:tokens\s*)?\((\d+(?:\.\d+)?)%\)\s*$/
    );
    if (m) cats.push({ name: m[1].trim(), tokens: m[2], pct: parseFloat(m[3]) });
  }
  return cats.length ? { head, cats } : null;
}

const CTX_COLORS = [
  "var(--accent)",
  "var(--blue)",
  "var(--yellow)",
  "var(--green)",
  "var(--red)",
];

export function renderContextCard(parsed) {
  const card = div("ctx-card");
  if (parsed.head) {
    const h = div("ctx-head");
    h.appendChild(div("ctx-model", parsed.head.model));
    h.appendChild(
      div("ctx-usage", `${parsed.head.used} / ${parsed.head.limit} tokens (${parsed.head.pct}%)`)
    );
    card.appendChild(h);
  }
  const bar = div("ctx-bar");
  const rows = div("ctx-rows");
  let ci = 0;
  for (const c of parsed.cats) {
    const free = /^free space/i.test(c.name);
    const color = free ? null : CTX_COLORS[ci++ % CTX_COLORS.length];
    if (color && c.pct > 0) {
      const seg = div("ctx-seg");
      seg.style.width = c.pct + "%";
      seg.style.background = color;
      seg.title = `${c.name} · ${c.pct}%`;
      bar.appendChild(seg);
    }
    const row = div("ctx-row" + (free ? " free" : ""));
    const sw = div("ctx-swatch");
    if (color) sw.style.background = color;
    row.appendChild(sw);
    row.appendChild(div("ctx-name", c.name));
    row.appendChild(div("ctx-tok", c.tokens));
    row.appendChild(div("ctx-pct", c.pct + "%"));
    rows.appendChild(row);
  }
  card.appendChild(bar);
  card.appendChild(rows);
  return card;
}
