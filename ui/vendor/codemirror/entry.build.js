// term.hut CodeMirror 6 vendor bundle.
// Bundled with bun into ui/vendor/codemirror/codemirror.js (single file so the
// whole graph shares ONE @codemirror/state instance — required by CM6).
// Re-exports the primitives ui/src/editor.js composes, plus languageForFilename.

export {
  EditorState, EditorSelection, Compartment, StateField, StateEffect, Facet, Prec,
  RangeSet, RangeSetBuilder, Transaction, Text,
} from "@codemirror/state";
export {
  EditorView, keymap, lineNumbers, highlightActiveLineGutter, highlightActiveLine,
  drawSelection, dropCursor, rectangularSelection, crosshairCursor, highlightSpecialChars,
  Decoration, WidgetType, ViewPlugin, ViewUpdate, gutter, GutterMarker, gutterLineClass,
  showTooltip, hoverTooltip, showPanel, getPanel, runScopeHandlers, placeholder,
} from "@codemirror/view";
export {
  defaultKeymap, standardKeymap, emacsStyleKeymap, history, historyKeymap, indentWithTab,
  undo, redo, toggleComment, toggleLineComment, toggleBlockComment,
  indentMore, indentLess, indentSelection, selectAll, selectLine, deleteLine,
  moveLineUp, moveLineDown, copyLineUp, copyLineDown, cursorMatchingBracket,
  insertBlankLine, addCursorAbove, addCursorBelow, selectParentSyntax,
} from "@codemirror/commands";
export {
  syntaxHighlighting, HighlightStyle, indentOnInput, bracketMatching,
  foldGutter, foldKeymap, foldAll, unfoldAll, foldCode, unfoldCode, indentUnit,
  codeFolding, foldable, foldedRanges, foldEffect, unfoldEffect,
  StreamLanguage, syntaxTree, ensureSyntaxTree, language, bracketMatchingHandle,
} from "@codemirror/language";
export {
  searchKeymap, highlightSelectionMatches, selectNextOccurrence, selectSelectionMatches,
  openSearchPanel, closeSearchPanel, findNext, findPrevious, replaceNext, replaceAll,
  gotoLine, search, SearchQuery, setSearchQuery,
} from "@codemirror/search";
export {
  autocompletion, closeBrackets, completionKeymap, closeBracketsKeymap,
  completeAnyWord, completeFromList, startCompletion, closeCompletion, acceptCompletion,
  moveCompletionSelection, completionStatus, currentCompletions, selectedCompletion,
  snippet, snippetCompletion, snippetKeymap, nextSnippetField, prevSnippetField,
  clearSnippet, hasNextSnippetField, ifNotIn, insertCompletionText,
} from "@codemirror/autocomplete";
export {
  linter, lintGutter, lintKeymap, setDiagnostics, setDiagnosticsEffect,
  diagnosticCount, forEachDiagnostic, nextDiagnostic, previousDiagnostic,
  openLintPanel, closeLintPanel, forceLinting,
} from "@codemirror/lint";
export { vim, Vim, getCM } from "@replit/codemirror-vim";
export { emacs } from "@replit/codemirror-emacs";
export { tags, highlightTree } from "@lezer/highlight";

// First-party language packs (rich Lezer grammars) for the common set.
import { rust } from "@codemirror/lang-rust";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { cpp } from "@codemirror/lang-cpp";
import { java } from "@codemirror/lang-java";
import { php } from "@codemirror/lang-php";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { json } from "@codemirror/lang-json";
import { sql } from "@codemirror/lang-sql";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { xml } from "@codemirror/lang-xml";
import { yaml } from "@codemirror/lang-yaml";
import { go } from "@codemirror/lang-go";
import { StreamLanguage as SL } from "@codemirror/language";

// Legacy StreamParser modes cover the long tail (~130 more languages).
import { c, csharp, kotlin, scala, dart, objectiveC } from "@codemirror/legacy-modes/mode/clike";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { ruby } from "@codemirror/legacy-modes/mode/ruby";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { lua } from "@codemirror/legacy-modes/mode/lua";
import { perl } from "@codemirror/legacy-modes/mode/perl";
import { haskell } from "@codemirror/legacy-modes/mode/haskell";
import { erlang } from "@codemirror/legacy-modes/mode/erlang";
import { clojure } from "@codemirror/legacy-modes/mode/clojure";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { nginx } from "@codemirror/legacy-modes/mode/nginx";
import { diff } from "@codemirror/legacy-modes/mode/diff";
import { r } from "@codemirror/legacy-modes/mode/r";
import { julia } from "@codemirror/legacy-modes/mode/julia";
import { commonLisp } from "@codemirror/legacy-modes/mode/commonlisp";
import { scheme } from "@codemirror/legacy-modes/mode/scheme";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { protobuf } from "@codemirror/legacy-modes/mode/protobuf";
import { vb } from "@codemirror/legacy-modes/mode/vb";
import { fortran } from "@codemirror/legacy-modes/mode/fortran";
import { pascal } from "@codemirror/legacy-modes/mode/pascal";
import { tcl } from "@codemirror/legacy-modes/mode/tcl";
import { sass } from "@codemirror/legacy-modes/mode/sass";
import { less } from "@codemirror/legacy-modes/mode/css";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { groovy } from "@codemirror/legacy-modes/mode/groovy";

const legacy = (parser) => SL.define(parser);

// Fenced-code highlighting inside markdown: resolve ```lang info strings
// through the same extension table as filenames. The alias table (spelled-out
// names → extension keys) lives in ui/src/fenceLang.js so the chat renderer
// resolves fences through exactly the same rules without importing the bundle.
import { fenceKey } from "../../src/fenceLang.js";
function languageForFence(info) {
  const key = fenceKey(info);
  const resolver = key && BY_EXT[key];
  if (!resolver) return null;
  const support = resolver();
  // codeLanguages wants a Language: unwrap LanguageSupport; StreamLanguage
  // (no .language property) already is one.
  return support?.language ?? support ?? null;
}
// base: markdownLanguage turns on GFM (tables, strikethrough, task lists,
// autolinks) — the default base is plain CommonMark, which has none of those.
const md = () => markdown({ base: markdownLanguage, codeLanguages: languageForFence });

// Extension (lowercase, no dot) -> a function returning a LanguageSupport/Extension.
// Lazy thunks so the switch is cheap; each language is already in the bundle.
const BY_EXT = {
  rs: rust,
  js: javascript, mjs: javascript, cjs: javascript, jsx: () => javascript({ jsx: true }),
  ts: () => javascript({ typescript: true }), tsx: () => javascript({ jsx: true, typescript: true }),
  py: python, pyw: python, pyi: python,
  cpp: cpp, cc: cpp, cxx: cpp, hpp: cpp, hh: cpp, hxx: cpp,
  c: () => legacy(c), h: () => legacy(c),
  java: java,
  php: php, phtml: php,
  html: html, htm: html, xhtml: html, vue: html, svelte: html,
  css: css, scss: () => legacy(sass), sass: () => legacy(sass), less: () => legacy(less),
  json: json, jsonc: json, json5: json,
  sql: sql,
  md: md, markdown: md, mdx: md,
  xml: xml, svg: xml, plist: xml, xsl: xml,
  yaml: yaml, yml: yaml,
  go: go,
  cs: () => legacy(csharp),
  kt: () => legacy(kotlin), kts: () => legacy(kotlin),
  scala: () => legacy(scala), sc: () => legacy(scala),
  dart: () => legacy(dart),
  m: () => legacy(objectiveC), mm: () => legacy(objectiveC),
  sh: () => legacy(shell), bash: () => legacy(shell), zsh: () => legacy(shell), fish: () => legacy(shell),
  rb: () => legacy(ruby), rake: () => legacy(ruby), gemspec: () => legacy(ruby),
  swift: () => legacy(swift),
  lua: () => legacy(lua),
  pl: () => legacy(perl), pm: () => legacy(perl),
  hs: () => legacy(haskell),
  erl: () => legacy(erlang), hrl: () => legacy(erlang),
  clj: () => legacy(clojure), cljs: () => legacy(clojure), edn: () => legacy(clojure),
  toml: () => legacy(toml),
  ini: () => legacy(properties), cfg: () => legacy(properties), conf: () => legacy(properties),
  env: () => legacy(properties), properties: () => legacy(properties),
  dockerfile: () => legacy(dockerFile),
  nginx: () => legacy(nginx),
  diff: () => legacy(diff), patch: () => legacy(diff),
  r: () => legacy(r),
  jl: () => legacy(julia),
  lisp: () => legacy(commonLisp), cl: () => legacy(commonLisp),
  scm: () => legacy(scheme), ss: () => legacy(scheme),
  ps1: () => legacy(powerShell), psm1: () => legacy(powerShell),
  proto: () => legacy(protobuf),
  vb: () => legacy(vb),
  f: () => legacy(fortran), f90: () => legacy(fortran), f95: () => legacy(fortran),
  pas: () => legacy(pascal),
  tcl: () => legacy(tcl),
  tex: () => legacy(stex), sty: () => legacy(stex),
  groovy: () => legacy(groovy), gradle: () => legacy(groovy),
};

// Basenames with no extension that still map to a language.
const BY_NAME = {
  dockerfile: () => legacy(dockerFile),
  makefile: () => legacy(properties),
  gemfile: () => legacy(ruby),
  rakefile: () => legacy(ruby),
  ".gitconfig": () => legacy(properties),
  ".bashrc": () => legacy(shell),
  ".zshrc": () => legacy(shell),
};

// Resolve a filename to a CM language Extension, or null when unknown
// (plain text — the editor still works, just no highlighting).
export function languageForFilename(filename) {
  if (!filename) return null;
  const base = filename.split(/[\\/]/).pop().toLowerCase();
  let resolver = BY_NAME[base];
  if (!resolver) {
    const dot = base.lastIndexOf(".");
    const ext = dot >= 0 ? base.slice(dot + 1) : base;
    resolver = BY_EXT[ext];
  }
  if (!resolver) return null;
  const support = resolver();
  return support ?? null;
}
