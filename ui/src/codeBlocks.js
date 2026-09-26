// Rendered code blocks: syntax highlighting + copy affordances.
//
// Highlighting reuses the editor's vendored CodeMirror bundle: the fence tag
// resolves through fenceLang.js → languageForFilename (the same table the
// editor and its markdown fences use), the code is parsed with that language's
// Lezer parser, and highlightTree walks the tree emitting styled ranges.
// XSS-safe by construction — every character of code lands in the DOM via
// textContent/createTextNode, and the only markup added is <span class="...">
// with class names from the fixed table below. No innerHTML ever sees
// model-controlled text.
import {
  languageForFilename, highlightTree, tags as t,
} from "../vendor/codemirror/codemirror.js";
import { fenceKey } from "./fenceLang.js";
import { copyText } from "./clipboard.js";
import { el, CHECK_SVG } from "./dom.js";

// Lezer tag → span class. Keyed by *base* tags where possible: the resolver
// below walks each tag's `set` (itself, then its parents, most-specific
// first), so t.keyword here also catches controlKeyword, moduleKeyword, …
// and t.comment catches lineComment/blockComment/docComment. Mirrors the
// editor pane's HighlightStyle palette (editor.js) — the CSS in index.html
// maps each class to the same --ctp-* token.
const TAG_CLASS = new Map([
  [t.keyword, "hl-kw"],
  [t.propertyName, "hl-prop"],
  [t.function(t.variableName), "hl-fn"],
  [t.function(t.propertyName), "hl-fn"],
  [t.labelName, "hl-fn"],
  [t.color, "hl-const"],
  [t.constant(t.name), "hl-const"],
  [t.standard(t.name), "hl-const"],
  [t.typeName, "hl-type"],
  [t.namespace, "hl-type"],
  [t.className, "hl-type"],
  [t.number, "hl-num"],
  [t.bool, "hl-num"],
  [t.atom, "hl-num"],
  [t.string, "hl-str"],
  [t.regexp, "hl-str"],
  [t.escape, "hl-esc"],
  [t.comment, "hl-cmt"],
  [t.meta, "hl-meta"],
  [t.operator, "hl-op"],
  [t.punctuation, "hl-punct"],
  [t.tagName, "hl-tag"],
  [t.attributeName, "hl-attr"],
  [t.attributeValue, "hl-str"],
  [t.heading, "hl-heading"],
  [t.strong, "hl-strong"],
  [t.emphasis, "hl-em"],
  [t.link, "hl-link"],
  [t.url, "hl-link"],
  [t.invalid, "hl-invalid"],
]);

// A Highlighter for highlightTree: resolve each tag through its parent chain,
// first mapped class wins. Plain-colored tags (names, variables) map to
// nothing on purpose — no class means no span, which keeps the DOM small.
const HIGHLIGHTER = {
  style(tags) {
    let cls = "";
    for (const tag of tags) {
      for (const sub of tag.set) {
        const c = TAG_CLASS.get(sub);
        if (c) {
          if (!cls.includes(c)) cls += (cls ? " " : "") + c;
          break;
        }
      }
    }
    return cls || null;
  },
};

/// Resolve a fence info string to a Lezer-capable language, or null for plain
/// text. languageForFilename returns a LanguageSupport (rich grammars) or a
/// StreamLanguage (legacy modes — already a Language); both carry `.parser`.
function languageForInfo(info) {
  const key = fenceKey(info);
  const support = key ? languageForFilename("x." + key) : null;
  const lang = support?.language ?? support;
  return lang?.parser ? lang : null;
}

/// Highlight `code` into `parent` as styled spans. Returns true when a
/// language matched; false leaves `parent` untouched (caller falls back to
/// plain textContent).
export function highlightInto(parent, code, info) {
  const lang = languageForInfo(info);
  if (!lang) return false;
  let tree;
  try {
    tree = lang.parser.parse(code);
  } catch {
    return false; // a parser crash must never lose the text
  }
  let pos = 0;
  highlightTree(tree, HIGHLIGHTER, (from, to, cls) => {
    if (from > pos) parent.appendChild(document.createTextNode(code.slice(pos, from)));
    const span = el("span", cls, code.slice(from, to));
    parent.appendChild(span);
    pos = to;
  });
  if (pos < code.length) {
    parent.appendChild(document.createTextNode(code.slice(pos)));
  }
  return true;
}

// Copy icon: Tabler "copy", drawn at the button's 12px. Static markup, same
// pattern as CHECK_SVG.
const COPY_SVG =
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
  'stroke-linecap="round" stroke-linejoin="round" stroke-width="2">' +
  '<path d="M7 9.667A2.667 2.667 0 0 1 9.667 7h8.666A2.667 2.667 0 0 1 21 9.667v8.666' +
  'A2.667 2.667 0 0 1 18.333 21H9.667A2.667 2.667 0 0 1 7 18.333z"/>' +
  '<path d="M4.012 16.737A2 2 0 0 1 3 15V5c0-1.1.9-2 2-2h10c.75 0 1.158.385 1.5 1"/></svg>';

/// A copy-to-clipboard button. `getText` is read at click time (streaming
/// text keeps accumulating after the button exists). Flashes a checkmark for
/// a moment as the "copied" acknowledgment.
export function copyButton(cls, title, getText) {
  const btn = el("button", cls);
  btn.type = "button";
  btn.title = title;
  btn.setAttribute("aria-label", title);
  btn.innerHTML = COPY_SVG;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    copyText(getText());
    btn.innerHTML = CHECK_SVG;
    btn.classList.add("copied");
    setTimeout(() => {
      btn.innerHTML = COPY_SVG;
      btn.classList.remove("copied");
    }, 1200);
  });
  return btn;
}
