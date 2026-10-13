// The editor's header elements, for the modules that paint into them
// (lsp.js's install hint, lspUi.js's problem counts, breadcrumbs.js, the
// hints bar). There is one editor group per panel showing files (editor.js,
// panels.js), each with its own header carrying the same ids, so an element
// is looked up in the group being worked on rather than cached by id —
// document.getElementById would only ever find the first group's.
//
// editor.js points the resolver at its current group; until it does (tests,
// a page without the editor) the document's own lookup stands in.
let resolve = (id) => document.getElementById(id);

/// The current editor group's element with `id`, or null.
export const edEl = (id) => resolve(id);

/// editor.js: where edEl looks.
export function setEdResolver(fn) {
  resolve = fn;
}
