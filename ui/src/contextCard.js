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

/// "29215 → 29.2k" — the same shorthand the CLI's own legend prints, so a
/// structured card reads identically to a parsed one.
export function fmtTokens(n) {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n < 1000) return String(n);
  const k = Math.round(n / 100) / 10; // one decimal at any size ("182.7k")
  return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
}

/// The `get_context_usage` control response (CLI 2.1.232+, verified against
/// 2.1.237 — claude-2.1.237-protocol-notes.md §4) mapped to the exact
/// {head, cats} shape renderContextCard draws, so both sources share one
/// renderer. Returns null when the payload isn't usable, which sends the
/// caller down the old /context-text path instead of drawing a wrong card.
///
/// `rawMaxTokens` is the window the CLI measures against (the autocompact
/// window, not always the model's limit); `overLimit`, present only when
/// over, says WHICH ceiling was crossed: "hard_limit" is the API refusing,
/// "compaction_window" is a compaction-policy line. The card keeps those two
/// messages distinct — they call for different user action.
export function contextFromUsage(resp, model = "") {
  const cats0 = Array.isArray(resp?.categories) ? resp.categories : null;
  const max = resp?.rawMaxTokens ?? resp?.maxTokens;
  if (!cats0 || !Number.isFinite(max) || max <= 0) return null;
  const cats = [];
  for (const c of cats0) {
    if (!c || typeof c.name !== "string" || !Number.isFinite(c.tokens)) continue;
    cats.push({
      name: c.name,
      tokens: fmtTokens(c.tokens),
      pct: Math.round((c.tokens / max) * 1000) / 10,
    });
  }
  if (!cats.length) return null;
  const total = Number.isFinite(resp.totalTokens) ? resp.totalTokens : 0;
  const head = {
    model: model || "",
    used: fmtTokens(total),
    limit: fmtTokens(max),
    pct: Number.isFinite(resp.percentage)
      ? resp.percentage
      : Math.round((total / max) * 100),
  };
  const ol = resp.overLimit;
  const over =
    ol && Number.isFinite(ol.tokensOver ?? ol.tokens_over)
      ? {
          tokens: fmtTokens(ol.tokensOver ?? ol.tokens_over),
          kind: ol.kind === "hard_limit" ? "hard_limit" : "compaction_window",
        }
      : null;
  return { head, cats, over };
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
  if (parsed.over) {
    card.appendChild(
      div(
        "ctx-over",
        parsed.over.kind === "hard_limit"
          ? `${parsed.over.tokens} tokens over the model's hard limit — the API will refuse until the conversation shrinks`
          : `${parsed.over.tokens} tokens past the compaction window — auto-compact will trim the conversation`
      )
    );
  }
  return card;
}
