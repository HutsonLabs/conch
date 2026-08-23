// Fence info-string → language key (pure; no DOM, no CodeMirror).
//
// A fenced code block's ```lang tag is resolved through the same
// extension-keyed table as filenames (vendor bundle, BY_EXT), so "python"
// must first normalize to "py", "c++" to "cpp", and so on — the spelled-out
// names people (and Claude) actually write after the backticks. The vendor
// bundle's markdown codeLanguages and the markdown renderer share this table via
// this module.
export const FENCE_ALIASES = {
  python: "py", javascript: "js", typescript: "ts", rust: "rs", ruby: "rb",
  shell: "sh", bash: "sh", zsh: "sh", console: "sh", csharp: "cs",
  "c++": "cpp", golang: "go", yaml: "yml", docker: "dockerfile",
  objc: "m", "objective-c": "m", kotlin: "kt", haskell: "hs", perl: "pl",
  erlang: "erl", clojure: "clj", julia: "jl", powershell: "ps1",
  fortran: "f90", latex: "tex", makefile: "ini",
};

// Normalize a fence info string ("Python", " js ", "c++") to the extension
// key the language table is keyed by. Info strings can carry attributes after
// the language ("js {highlight}") — only the first word names the language.
// Returns null for an empty/absent tag (plain text).
export function fenceKey(info) {
  const word = String(info ?? "").trim().split(/\s+/)[0].toLowerCase();
  if (!word) return null;
  return FENCE_ALIASES[word] ?? word;
}
