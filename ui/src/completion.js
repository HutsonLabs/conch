// Code completion that works with nothing installed: the words already in
// the buffer, plus a curated snippet set per language (snippets.js), behind
// whatever the language server has to say.
//
// Before this, `autocompletion()` was on but the only source was the LSP one
// (lspUi.js) — which answers null unless the user has installed a server for
// that file type. Most language packs contribute nothing of their own, so the
// popup never appeared and "it has no completion" was a fair complaint.
//
// One source, three tiers, strictly ordered:
//
//   LSP        consulted first. If it returns options they are the answer,
//              alone — a working server must never be swamped by every word
//              in the file.
//   snippets   otherwise, the set for the file's language key ...
//   words      ... merged with completeAnyWord over the buffer ([\w$] runs,
//              the token under the caret excluded). A word that is also a
//              snippet label is dropped so the row appears once.
//
// The fallback tier is gated: nothing before MIN_TYPED identifier chars
// (unless ⌃Space asked), nothing inside a string or comment where the grammar
// can tell (ifNotIn), and in prose files (markdown, plain text) only on
// ⌃Space — Enter accepting "there" for a "the" you meant to end a line with
// is the classic reason people switch word completion off, and prose is where
// it happens. The editorCompletion setting switches the fallback off; the LSP
// tier is not its business.
//
// Registered through EditorState.languageData, not autocompletion({override}),
// so the language's own sources (lang-html tags, lang-css properties, the
// local-scope names lang-javascript/python offer) stay live. The source reads
// the file in front through `doc()` on every call — every file gets its own
// EditorState (editor.js buildFileState), so there is nothing to reconfigure
// when the tab changes.
//
// Tab/Shift-Tab between snippet fields needs no wiring: applying a snippet
// appends CM's own snippetKeymap at highest precedence for as long as a field
// is active (it wins over indentWithTab), and Escape clears the fields.
import { snippetsFor, snippetKeyForPath } from "./snippets.js";
import {
  EditorState, EditorView, completeAnyWord, snippetCompletion, ifNotIn, languageForFilename,
} from "../vendor/codemirror/codemirror.js";

/// Identifier chars while typing — the same run the LSP source matches on,
/// so the two tiers agree on where the completed token starts.
export const IDENT = /[\w$]+/;

/// Word/snippet completion waits for this many identifier chars; a popup on
/// the first letter of every word is noise.
export const MIN_TYPED = 2;

/// Syntax node names the fallback stays out of. The Lezer grammars name
/// these per language (JS: String/TemplateString/LineComment/BlockComment,
/// Python: String/FormatString/Comment, Rust/Go: String/LineComment/
/// BlockComment); the lowercase pair is what StreamLanguage modes (shell,
/// ruby, …) produce from their token styles.
export const NO_COMPLETE_IN = [
  "String", "TemplateString", "FormatString", "RawString",
  "Comment", "LineComment", "BlockComment",
  "string", "comment",
];

// Files where typing is prose, not code: words only on request there.
const PROSE_EXTS = new Set(["md", "markdown", "mdx", "txt", "text", "rst", "adoc", "log"]);

/// True when the file is one the fallback should only answer for on ⌃Space:
/// markdown-family, plain text, or anything the editor has no grammar for.
export function isProse(path) {
  if (!path) return true;
  const base = path.split(/[\\/]/).pop().toLowerCase();
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1) : "";
  if (PROSE_EXTS.has(ext)) return true;
  return !languageForFilename(path);
}

/// Distinguishable in the list: its own icon (snippetTheme) and a detail
/// saying what it expands to.
const SNIPPET_TYPE = "snippet";

const optionCache = new Map(); // language key → Completion[]

/// The snippet Completion objects for a language key (null → generic only),
/// built once per key. A small boost lets a curated snippet win a tie with a
/// document word of the same score.
export function snippetOptions(key) {
  const k = key ?? null;
  let opts = optionCache.get(k);
  if (!opts) {
    opts = snippetsFor(k).map((row) => snippetCompletion(row.template, {
      label: row.label, detail: row.detail, type: SNIPPET_TYPE, boost: 1,
    }));
    optionCache.set(k, opts);
  }
  return opts;
}

const fallbackCache = new Map(); // language key → CompletionSource

/// Snippets + document words for one language key, gated as described in
/// the header. A plain CompletionSource: it does not know about the LSP.
export function fallbackSource(key) {
  const k = key ?? null;
  let src = fallbackCache.get(k);
  if (src) return src;
  const snippets = snippetOptions(k);
  const snippetLabels = new Set(snippets.map((o) => o.label));
  src = ifNotIn(NO_COMPLETE_IN, (context) => {
    const token = context.matchBefore(IDENT);
    if (!context.explicit && (!token || token.text.length < MIN_TYPED)) return null;
    const words = completeAnyWord(context);
    const wordOptions = (words?.options ?? []).filter((o) => !snippetLabels.has(o.label));
    return {
      // completeAnyWord tokenizes with the language's own wordChars (`$` is
      // one in JS, not in plain text); its `from` is where the word it
      // offers starts, so accepting one replaces exactly that run.
      from: words?.from ?? token?.from ?? context.pos,
      options: [...snippets, ...wordOptions],
      // Filter client-side while the token grows; re-query when it doesn't.
      validFor: /^[\w$]*$/,
    };
  });
  fallbackCache.set(k, src);
  return src;
}

/// Sources tried in order; the first one that returns options is the
/// answer. Null and empty both fall through. An aborted context (the doc
/// changed, or a newer query started, while an earlier source was awaited)
/// stops the chain — CM would drop the result anyway.
export function chainSources(...sources) {
  return async (context) => {
    for (const source of sources) {
      if (context.aborted) return null;
      const result = await source(context);
      if (result?.options?.length) return result;
    }
    return null;
  };
}

/// The one-line icon for the snippet type; the rest of the popup is styled
/// by editorTheme.js like any other tooltip.
export const snippetTheme = EditorView.baseTheme({
  ".cm-completionIcon-snippet": { "&:after": { content: "'{}'" } },
});

/// `ctx.doc()` → { path, ext, … } for the buffer in front (null when none);
/// `ctx.lsp` → the LSP CompletionSource (null when there is none to chain);
/// `ctx.enabled()` → the editorCompletion setting. Returns { source,
/// extensions } — `source` is exposed for tests and for anyone who wants to
/// chain further.
export function createCompletion({ doc, lsp, enabled }) {
  async function fallback(context) {
    if (!enabled()) return null;
    const path = doc()?.path ?? null;
    if (!context.explicit && isProse(path)) return null;
    return fallbackSource(snippetKeyForPath(path))(context);
  }
  const source = chainSources(...(lsp ? [lsp] : []), fallback);

  function extensions() {
    return [
      // State-level languageData lists this ahead of the language's own
      // sources (the extension precedes the language compartment in
      // editor.js baseExtensions) and merges with them rather than
      // replacing them.
      EditorState.languageData.of(() => [{ autocomplete: source }]),
      snippetTheme,
    ];
  }

  return { source, extensions };
}
