// Safe markdown renderer (stateless).
// All text lands in the DOM via textContent / createTextNode, so no HTML
// injection. Supports fenced code blocks (syntax-highlighted via the vendored
// CodeMirror grammars — codeBlocks.js builds spans from Lezer tree tokens, so
// the safety property holds there too), headings, lists, blockquotes, hr,
// GFM tables, paragraphs, and inline code / bold / italic / strikethrough /
// links.
import { highlightInto, copyButton } from "./codeBlocks.js";
const INLINE_RE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(\*[^*\n]+\*)|(_[^_\n]+_)|(~~[^~\n]+~~)|(\[[^\]\n]+\]\((?:https?:\/\/|#)[^)\s]*\))/g;

function renderInline(parent, text) {
  const re = new RegExp(INLINE_RE.source, "g");
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) {
      parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    }
    const tok = m[0];
    let el;
    if (m[1]) {
      el = document.createElement("code");
      el.textContent = tok.slice(1, -1);
    } else if (m[2] || m[3]) {
      el = document.createElement("strong");
      renderInline(el, tok.slice(2, -2));
    } else if (m[4] || m[5]) {
      el = document.createElement("em");
      renderInline(el, tok.slice(1, -1));
    } else if (m[6]) {
      el = document.createElement("del");
      renderInline(el, tok.slice(2, -2));
    } else {
      el = document.createElement("a");
      const split = tok.lastIndexOf("](");
      el.textContent = tok.slice(1, split);
      el.href = tok.slice(split + 2, -1);
      el.target = "_blank";
      el.rel = "noopener noreferrer";
    }
    parent.appendChild(el);
    last = re.lastIndex;
  }
  if (last < text.length) {
    parent.appendChild(document.createTextNode(text.slice(last)));
  }
}

// Split one GFM table row into trimmed cells, honoring escaped \| and dropping
// the empty cells produced by surrounding pipes.
function splitTableRow(line) {
  const cells = [];
  let cur = "";
  for (let k = 0; k < line.length; k++) {
    const c = line[k];
    if (c === "\\" && line[k + 1] === "|") {
      cur += "|";
      k++;
    } else if (c === "|") {
      cells.push(cur);
      cur = "";
    } else {
      cur += c;
    }
  }
  cells.push(cur);
  if (cells.length && cells[0].trim() === "") cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

// A GFM delimiter row: every cell is dashes with optional leading/trailing colon
// (e.g. `|---|:--:|`). This is what distinguishes a table from a stray `|` line.
function isTableDelimiter(line) {
  if (!line || !line.includes("|")) return false;
  const cells = splitTableRow(line.trim());
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

function renderProse(container, prose) {
  const lines = prose.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      isTableDelimiter(lines[i + 1])
    ) {
      const header = splitTableRow(line.trim());
      const aligns = splitTableRow(lines[i + 1].trim()).map((c) => {
        const l = c.startsWith(":");
        const r = c.endsWith(":");
        return l && r ? "center" : r ? "right" : l ? "left" : "";
      });
      i += 2;
      // Collect the body first so the column count can account for ragged rows
      // (GFM truncates to the header width; a row that's *wider* than the header
      // would silently lose cells, so widen the table instead and pad the header).
      const rows = [];
      // Body rows run until a blank line or a line with no pipe.
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i].trim()));
        i++;
      }
      const cols = Math.max(header.length, ...rows.map((r) => r.length));

      const table = document.createElement("table");
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      for (let ci = 0; ci < cols; ci++) {
        const th = document.createElement("th");
        if (aligns[ci]) th.style.textAlign = aligns[ci];
        renderInline(th, header[ci] ?? "");
        htr.appendChild(th);
      }
      thead.appendChild(htr);
      table.appendChild(thead);
      const tbody = document.createElement("tbody");
      for (const cells of rows) {
        const tr = document.createElement("tr");
        for (let ci = 0; ci < cols; ci++) {
          const td = document.createElement("td");
          if (aligns[ci]) td.style.textAlign = aligns[ci];
          renderInline(td, cells[ci] ?? "");
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      // The wrapper owns the border/scroll so the table can size its own columns.
      const wrap = document.createElement("div");
      wrap.className = "table-wrap";
      wrap.appendChild(table);
      container.appendChild(wrap);
    } else if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      const h = document.createElement("h" + m[1].length);
      renderInline(h, m[2]);
      container.appendChild(h);
      i++;
    } else if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      container.appendChild(document.createElement("hr"));
      i++;
    } else if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const list = document.createElement(ordered ? "ol" : "ul");
      while (i < lines.length && /^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i])) {
        const li = document.createElement("li");
        let item = lines[i].replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "");
        while (
          i + 1 < lines.length &&
          /^\s+\S/.test(lines[i + 1]) &&
          !/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i + 1])
        ) {
          item += " " + lines[++i].trim();
        }
        renderInline(li, item);
        list.appendChild(li);
        i++;
      }
      container.appendChild(list);
    } else if (/^\s*>\s?/.test(line)) {
      const bq = document.createElement("blockquote");
      const quoted = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoted.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      renderProse(bq, quoted.join("\n"));
      container.appendChild(bq);
    } else {
      const p = document.createElement("p");
      const para = [line];
      while (
        i + 1 < lines.length &&
        lines[i + 1].trim() &&
        !/^(#{1,6}\s|\s*(?:[-*+]|\d+[.)])\s+|\s*>)/.test(lines[i + 1])
      ) {
        para.push(lines[++i]);
      }
      renderInline(p, para.join("\n"));
      container.appendChild(p);
      i++;
    }
  }
}

// A streaming message re-renders from scratch on every delta, so a table
// arriving line by line first parses as a paragraph (header row alone), then
// flips to a table once the delimiter row lands — a visible shape change
// mid-stream, and a half-drawn table while rows trickle in. Hold back the
// trailing pipe-lines until they're confirmed as a table, and drop the
// in-flight partial line. Only used while streaming; the final render sees
// the whole text.
// Distinguishes a table row from a sentence that merely contains a pipe. Only
// leading-pipe or multi-pipe lines count, so ordinary prose ("use A | B") is
// never withheld mid-stream.
function looksLikeTableRow(line) {
  const t = line.trim();
  if (!t) return false;
  return t.startsWith("|") || (t.match(/\|/g) ?? []).length >= 2;
}

function trimStreamingTail(text) {
  const lines = text.split("\n");
  let cut = lines.length;
  if (text.endsWith("\n")) {
    // split() leaves an empty element past the terminating newline; it would
    // otherwise stop the walk-back below before it reaches the table.
    cut--;
  } else if (looksLikeTableRow(lines[cut - 1])) {
    // An unterminated final line would render as a half-formed row.
    cut--;
  }
  // Walk back over the trailing run of table-ish lines.
  let start = cut;
  while (start > 0 && looksLikeTableRow(lines[start - 1])) start--;
  // No delimiter row in that run yet → it isn't a table (yet). Withhold it
  // rather than flashing it as prose.
  if (start < cut && !lines.slice(start, cut).some(isTableDelimiter)) cut = start;
  return lines.slice(0, cut).join("\n");
}

// --- Highlighted code blocks ---
// renderMarkdown is stateless and re-renders from scratch — during streaming,
// once per animation frame (stream.js). Re-parsing every completed code block
// on every frame would put grammar work on the repaint path, so highlighted
// blocks are memoized: first completion pays one parse, every later frame
// clones the finished DOM. Keyed by info+code — a delta inside an *open*
// block never hits this (open blocks render plain until their fence closes).
const HL_CACHE = new Map(); // "info\x00code" -> master <pre> (detached)
const HL_CACHE_MAX = 80;

function highlightedPre(code, info) {
  const key = info + "\u0000" + code;
  const hit = HL_CACHE.get(key);
  if (hit) return hit.cloneNode(true);
  const pre = document.createElement("pre");
  if (!highlightInto(pre, code, info)) return null; // unknown language → plain
  HL_CACHE.set(key, pre);
  if (HL_CACHE.size > HL_CACHE_MAX) {
    HL_CACHE.delete(HL_CACHE.keys().next().value); // FIFO — oldest block out
  }
  return pre.cloneNode(true);
}

// A fenced block: highlighted (when the fence tag names a known language) and
// wrapped with a hover copy button once complete; a still-open streaming
// block renders as a bare plain <pre> — no highlight churn per delta, and no
// copy button for half-arrived code.
function renderCodeBlock(container, rawCode, info, complete) {
  const code = rawCode.replace(/\n$/, "");
  if (!complete) {
    const plain = document.createElement("pre");
    plain.textContent = code;
    container.appendChild(plain);
    return;
  }
  let pre = highlightedPre(code, info);
  if (!pre) {
    pre = document.createElement("pre");
    pre.textContent = code;
  }
  const wrap = document.createElement("div");
  wrap.className = "code-block";
  wrap.appendChild(pre);
  wrap.appendChild(copyButton("code-copy", "Copy code", () => code));
  container.appendChild(wrap);
}

export function renderMarkdown(container, text, streaming = false) {
  container.textContent = "";
  // The raw markdown source, for the message-level copy affordance
  // (stream.js). The full text, not the streaming-trimmed view.
  container.__mdSource = text;
  if (streaming) text = trimStreamingTail(text);
  // Capture the whole info string ("rust", "c++", "js {attrs}"), not just \w —
  // fenceLang.js normalizes it to a language key.
  const parts = text.split(/```([^\n]*)\n?/);
  for (let i = 0; i < parts.length; i += 2) {
    if ((i / 2) % 2 === 1) {
      // The block is complete when its closing fence has arrived — i.e. this
      // isn't the final part of the split. The final render (streaming=false)
      // treats a still-open trailing block as complete: the message is done.
      const complete = !streaming || i < parts.length - 1;
      renderCodeBlock(container, parts[i], parts[i - 1].trim(), complete);
    } else if (parts[i]) {
      renderProse(container, parts[i]);
    }
  }
}
