// Symbol navigation, the pure half: what ⌘⇧O lists and what the breadcrumb
// bar reads. No DOM, no Tauri — symbolPicker.js and breadcrumbs.js paint;
// ui/test/symbols.test.js pins this.
//
// Why it exists: Ko et al. (IEEE TSE 2006) put ~35% of a developer's time
// into navigation mechanics, and the two standard remedies — a symbol picker
// and a "where am I" trail — both want the same thing underneath: one flat,
// position-ordered list of the document's symbols with their nesting. The
// server gives that in two shapes (hierarchical DocumentSymbol[] when it
// honours hierarchicalDocumentSymbolSupport, flat SymbolInformation[] when
// it doesn't), and when there is no server at all the syntax tree can stand
// in for the ~15 languages with a real Lezer grammar. Everything above this
// module sees one shape:
//
//   { name, kind, kindLabel, from, to, selectionFrom, depth, path }
//
// `from`/`to` are document offsets for the whole symbol (its body included —
// what breadcrumbs test containment against); `selectionFrom` is where the
// caret lands on a jump (the name, not the `function` keyword); `path` is the
// chain of names down to and including this one, ["Class", "method"].
import { syntaxTree, ensureSyntaxTree } from "../vendor/codemirror/codemirror.js";
import { docOffset } from "./lspMap.js";

// --- Kinds ----------------------------------------------------------------

// LSP SymbolKind 1..26, in the protocol's own words (lowercased). The
// fallback outline reuses the same numbers so the picker's labels and icons
// read the same whether a server or the tree produced the row.
const KIND_LABELS = [
  , "file", "module", "namespace", "package", "class", "method", "property",
  "field", "constructor", "enum", "interface", "function", "variable",
  "constant", "string", "number", "boolean", "array", "object", "key", "null",
  "enum member", "struct", "event", "operator", "type parameter",
];

/// The word for a SymbolKind number. Never undefined: an unknown kind (a
/// server extension, a future protocol version) reads as "symbol".
export function kindLabel(kind) {
  return KIND_LABELS[kind] ?? "symbol";
}

// --- LSP → the flat shape -------------------------------------------------

const isPos = (p) => p && typeof p.line === "number" && typeof p.character === "number";
const isRange = (r) => !!r && isPos(r.start) && isPos(r.end);

/// Order: by start, then the wider span first (a parent before the children
/// it starts with), then by depth as the last resort for identical ranges.
const byPosition = (a, b) => a.from - b.from || b.to - a.to || a.depth - b.depth;

function row(name, kind, from, to, selectionFrom, depth, path, label) {
  return {
    name, kind, kindLabel: label ?? kindLabel(kind),
    from, to: Math.max(from, to), selectionFrom, depth, path,
  };
}

/// DocumentSymbol[] (hierarchical) or SymbolInformation[] (flat), as the
/// server sent it, → the flat list sorted by position. `doc` is the text the
/// positions refer to: a string or a CodeMirror Text. Anything that isn't a
/// list of symbols — null, an error object, a row with no name — is skipped
/// rather than thrown on: the picker opening empty is the right failure.
export function normalizeSymbols(result, doc) {
  if (!Array.isArray(result)) return [];
  const out = [];
  // The two shapes never mix in one reply, but a per-row check costs nothing
  // and a server that broke the rule still gets its rows listed.
  const flat = [];
  const walk = (sym, depth, path) => {
    if (!sym || typeof sym !== "object" || typeof sym.name !== "string") return;
    if (isRange(sym.location?.range) && !isRange(sym.range)) {
      flat.push(sym);
      return;
    }
    if (!isRange(sym.range)) return;
    const from = docOffset(doc, sym.range.start);
    const to = docOffset(doc, sym.range.end);
    const sel = isRange(sym.selectionRange) ? docOffset(doc, sym.selectionRange.start) : from;
    const chain = [...path, sym.name];
    out.push(row(sym.name, sym.kind | 0, from, to, sel, depth, chain));
    for (const child of Array.isArray(sym.children) ? sym.children : []) {
      walk(child, depth + 1, chain);
    }
  };
  for (const sym of result) walk(sym, 0, []);
  if (flat.length) out.push(...nestFlat(flat, doc));
  return out.sort(byPosition);
}

/// SymbolInformation[] carries no tree, so nesting is recovered the way VS
/// Code recovers it: by range containment, in position order. A server that
/// gives only the name's range (so nothing contains anything) still gets its
/// `containerName` honoured when that names a symbol already seen.
function nestFlat(list, doc) {
  const rows = list
    .map((sym) => {
      const r = sym.location.range;
      const from = docOffset(doc, r.start);
      const to = docOffset(doc, r.end);
      return { sym, from, to };
    })
    .sort((a, b) => a.from - b.from || b.to - a.to);
  const out = [];
  const stack = []; // enclosing rows, outermost first
  for (const { sym, from, to } of rows) {
    while (stack.length && stack[stack.length - 1].to < from) stack.pop();
    let parent = stack.length ? stack[stack.length - 1] : null;
    if (!parent && typeof sym.containerName === "string" && sym.containerName) {
      // Walk back for the nearest earlier symbol with that name.
      for (let i = out.length - 1; i >= 0; i--) {
        if (out[i].name === sym.containerName) { parent = out[i]; break; }
      }
    }
    const depth = parent ? parent.depth + 1 : 0;
    const path = parent ? [...parent.path, sym.name] : [sym.name];
    const r = row(sym.name, sym.kind | 0, from, to, from, depth, path);
    out.push(r);
    // Only a row with real extent can enclose the ones after it.
    if (to > from) stack.push(r);
  }
  return out;
}

// --- The syntax-tree fallback --------------------------------------------
//
// Node names per grammar, as the vendored Lezer parsers spell them (probed
// against the bundle, not guessed). Each maps to [SymbolKind, label?]; the
// label override is for the shapes LSP has no word for ("type", "impl",
// "heading"). Names come from the first child in NAME_NODES — every grammar
// puts the defined identifier in a node of its own, they just call it
// different things.
const NODE_KINDS = {
  // @codemirror/lang-javascript (JS and TS)
  FunctionDeclaration: [12], ClassDeclaration: [5], MethodDeclaration: [6],
  PropertyDeclaration: [7], InterfaceDeclaration: [11], EnumDeclaration: [10],
  TypeAliasDeclaration: [5, "type"],
  // @codemirror/lang-python — a def under a class is a method (below)
  FunctionDefinition: [12], ClassDefinition: [5],
  // @codemirror/lang-rust
  FunctionItem: [12], StructItem: [23], EnumItem: [10], TraitItem: [11],
  ImplItem: [19, "impl"], ModItem: [2], ConstItem: [14], StaticItem: [14],
  TypeItem: [5, "type"],
  // @codemirror/lang-go — TypeSpec is refined by its body (below)
  FunctionDecl: [12], MethodDecl: [6], TypeSpec: [5, "type"],
};
const NAME_NODES = new Set([
  "VariableDefinition", "PropertyDefinition", "TypeDefinition", "PropertyName",
  "VariableName", "BoundIdentifier", "TypeIdentifier", "DefName", "FieldName",
]);
// Containers whose fns are methods rather than functions.
const METHOD_PARENTS = new Set(["ClassDefinition", "ImplItem", "TraitItem"]);
// JS variable declarations: only at the top level (or exported from it) —
// every `const x` inside a function body would drown the outline.
const TOP = new Set(["Script", "ExportDeclaration"]);
const FUNCTION_VALUES = new Set(["ArrowFunction", "FunctionExpression", "ClassExpression"]);

const HEADING = /^(ATX|Setext)Heading(\d)$/;

/// Text of a node's name child, or null when the grammar gave it none
/// (an anonymous default export, a malformed declaration mid-typing).
function nameOf(node, doc) {
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (NAME_NODES.has(c.name)) return { text: doc.sliceString(c.from, c.to), from: c.from };
  }
  return null;
}

/// The outline from the syntax tree — what stands in when no server answers.
/// Parses up to the end of the document within a small budget first, so a
/// file the background parser hasn't finished still gets its later symbols
/// where the budget allows; an unparsed tail simply contributes nothing.
export function outlineFromTree(state) {
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  const doc = state.doc;
  if (tree.topNode.name === "Document") return markdownOutline(tree, doc);
  const out = [];
  const stack = []; // enclosing symbol rows, outermost first
  const push = (name, kind, from, to, selectionFrom, label) => {
    while (stack.length && stack[stack.length - 1].to <= from) stack.pop();
    const parent = stack.length ? stack[stack.length - 1] : null;
    const depth = parent ? parent.depth + 1 : 0;
    const path = parent ? [...parent.path, name] : [name];
    const r = row(name, kind, from, to, selectionFrom, depth, path, label);
    out.push(r);
    stack.push(r);
  };
  tree.iterate({
    enter(n) {
      const spec = NODE_KINDS[n.name];
      if (spec) {
        let [kind, label] = spec;
        const node = n.node;
        let name = nameOf(node, doc);
        if (n.name === "ImplItem") {
          // `impl T for S` has no single name node; the header up to the
          // body is what rust-analyzer shows, and what a reader recognises.
          const body = node.getChild("DeclarationList");
          name = { text: doc.sliceString(n.from, body ? body.from : n.to).trim(), from: n.from };
        } else if (n.name === "TypeSpec") {
          if (node.getChild("StructType")) [kind, label] = [23];
          else if (node.getChild("InterfaceType")) [kind, label] = [11];
        } else if (kind === 12 && METHOD_PARENTS.has(enclosingDecl(node))) {
          kind = 6;
        }
        if (!name) return; // nothing to list it by
        push(name.text, kind, n.from, n.to, name.from, label);
        return;
      }
      if (n.name === "VariableDeclaration" && TOP.has(n.node.parent?.name)) {
        const node = n.node;
        for (let c = node.firstChild; c; c = c.nextSibling) {
          if (c.name !== "VariableDefinition") continue;
          // `const f = () => {}` is a function to anyone reading the outline.
          let value = c.nextSibling;
          while (value && value.name !== "Equals" && value.name !== ",") value = value.nextSibling;
          if (value?.name === "Equals") value = value.nextSibling;
          const isFn = !!value && FUNCTION_VALUES.has(value.name);
          const to = value && value.name !== "," ? value.to : c.to;
          push(doc.sliceString(c.from, c.to), isFn ? 12 : 13, c.from, to, c.from);
        }
        return false; // the definitions are listed; nothing inside is
      }
      return undefined;
    },
  });
  return out.sort(byPosition);
}

/// The nearest declaration-ish ancestor's node name — what decides whether a
/// `def` is a method. Bodies (ClassBody, Body, DeclarationList) are skipped,
/// as is anything that isn't a symbol node, so a def nested in an `if` inside
/// a class is still that class's method.
function enclosingDecl(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (NODE_KINDS[p.name]) return p.name;
  }
  return null;
}

/// Markdown: the heading tree, depth by level, each heading's extent running
/// to the next heading of its level or shallower (so prose under `## Usage`
/// breadcrumbs as Title › Usage). Fenced code is not descended into — the
/// functions in an example block aren't this document's symbols.
function markdownOutline(tree, doc) {
  const heads = [];
  tree.iterate({
    enter(n) {
      if (n.name === "FencedCode" || n.name === "CodeBlock") return false;
      const m = HEADING.exec(n.name);
      if (!m) return undefined;
      const level = +m[2];
      const raw = doc.sliceString(n.from, n.to);
      // Strip the marks: leading #s (and a trailing run of them, which ATX
      // allows), or the ===/--- underline of a setext heading.
      const text = raw.replace(/^#+\s*/, "").replace(/\s+#+\s*$/, "").replace(/\n[=-]+\s*$/, "").trim();
      const selectionFrom = n.from + Math.max(0, raw.indexOf(text));
      heads.push({ text, level, from: n.from, selectionFrom });
      return false;
    },
  });
  const out = [];
  const stack = []; // open headings, outermost first
  heads.forEach((h, i) => {
    let to = doc.length;
    for (let j = i + 1; j < heads.length; j++) {
      if (heads[j].level <= h.level) { to = heads[j].from; break; }
    }
    while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
    const parent = stack.length ? stack[stack.length - 1].row : null;
    const depth = parent ? parent.depth + 1 : 0;
    const path = parent ? [...parent.path, h.text] : [h.text];
    const r = row(h.text, 15, h.from, to, h.selectionFrom, depth, path, "heading");
    out.push(r);
    stack.push({ level: h.level, row: r });
  });
  return out;
}

// --- Filtering ------------------------------------------------------------

/// Subsequence match of `q` (lowercased) in `name`: the matched indexes and
/// a score, or null. Scoring is the usual shape — a run of adjacent matches
/// and a match at a word start (after _, -, ., or a case change) score higher,
/// a gap costs a little — so `sat` finds `sat` before `sandbox_at`.
function fuzzy(name, q) {
  const lower = name.toLowerCase();
  const hits = [];
  let score = 0;
  let at = 0;
  for (let i = 0; i < q.length; i++) {
    const idx = lower.indexOf(q[i], at);
    if (idx < 0) return null;
    const prev = idx - 1;
    const boundary = idx === 0 || /[_\-.\s/]/.test(name[prev]) ||
      (name[idx] !== lower[idx] && name[prev] === name[prev].toLowerCase());
    if (hits.length && idx === hits[hits.length - 1] + 1) score += 3;
    else if (boundary) score += 2;
    else score += 1;
    score -= (idx - at) * 0.1; // the gap skipped to get here
    hits.push(idx);
    at = idx + 1;
  }
  if (hits.length === name.length) score += 5; // the whole name
  return { hits, score };
}

/// `list` narrowed to `query`. Empty (or a bare "@", which VS Code prefills)
/// lists everything in document order. A leading `:` — `@:` in VS Code's
/// spelling — groups the rows by kind, each row then carrying `group`, with
/// the remainder of the query still filtering. Returned rows are copies (the
/// caller's list is never marked up), carrying `hits` when a query matched.
export function filterSymbols(list, query) {
  let q = String(query ?? "").trim();
  if (q.startsWith("@")) q = q.slice(1);
  const grouped = q.startsWith(":");
  if (grouped) q = q.slice(1).trim();
  q = q.toLowerCase();
  let rows;
  if (!q) rows = list.map((s, i) => ({ ...s, order: i }));
  else {
    rows = [];
    list.forEach((s, i) => {
      const m = fuzzy(s.name, q);
      if (m) rows.push({ ...s, hits: m.hits, score: m.score, order: i });
    });
    rows.sort((a, b) => b.score - a.score || a.order - b.order);
  }
  if (grouped) {
    for (const r of rows) r.group = r.kindLabel;
    rows.sort((a, b) => a.group.localeCompare(b.group) || a.order - b.order);
  }
  for (const r of rows) { delete r.order; delete r.score; }
  return rows;
}

// --- Breadcrumbs ----------------------------------------------------------

/// The symbols enclosing `pos`, outermost first. Containment is inclusive at
/// both ends (a caret just after the closing brace is still "in" the
/// function, as VS Code reads it), and where two siblings meet at a
/// boundary the one that starts there wins — the caret at the top of the
/// next function is in the next function. Relies on `list` being in
/// position order with consistent depths, which normalizeSymbols and
/// outlineFromTree both guarantee.
export function breadcrumbAt(list, pos) {
  const chain = [];
  for (const s of list) {
    if (s.from > pos) break;
    if (pos > s.to) continue;
    // A later symbol at a depth already filled supersedes what was there:
    // it starts later, so it is the closer fit.
    while (chain.length > s.depth) chain.pop();
    if (chain.length === s.depth) {
      const parent = chain[s.depth - 1];
      if (!parent || (s.from >= parent.from && s.to <= parent.to)) chain.push(s);
    }
  }
  return chain;
}

// --- Cache ----------------------------------------------------------------

/// One document version's symbols. Keyed by whatever the caller uses to
/// identify a version (the editor uses the state's Text, which is a fresh
/// object after every edit and the same object after every caret move), and
/// holding one entry: the buffer has one version at a time, and the point is
/// that a caret move never refetches while an edit always does. resolve()
/// shares an in-flight fetch between the picker and the breadcrumb bar
/// asking for the same version at once.
export function createSymbolCache() {
  let key = null;
  let value = null;
  let pending = null; // { key, promise }
  return {
    get(k) {
      return key !== null && k === key ? value : null;
    },
    put(k, list) {
      key = k;
      value = list;
    },
    clear() {
      key = null;
      value = null;
      pending = null;
    },
    async resolve(k, fetch) {
      const hit = this.get(k);
      if (hit) return hit;
      if (pending && pending.key === k) return pending.promise;
      const promise = (async () => {
        try {
          const list = await fetch();
          this.put(k, list);
          return list;
        } finally {
          if (pending?.promise === promise) pending = null;
        }
      })();
      pending = { key: k, promise };
      return promise;
    },
  };
}

// --- LSP with the tree behind it ------------------------------------------

/// Race the server against a deadline. The server's answer wins when it is a
/// non-empty list within `ms`; otherwise — slow, empty, errored, or no
/// server (a promise of null) — `fallback()` supplies the tree's outline.
/// Reports which one answered, so the picker can say "(from syntax)".
export function withFallback(lspPromise, fallback, ms) {
  let timer;
  const deadline = new Promise((r) => { timer = setTimeout(() => r(undefined), ms); });
  return Promise.race([Promise.resolve(lspPromise).catch(() => null), deadline])
    .then((list) => {
      clearTimeout(timer);
      if (Array.isArray(list) && list.length) return { list, source: "lsp" };
      return { list: fallback() ?? [], source: "tree" };
    });
}
