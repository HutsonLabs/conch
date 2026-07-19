// Catppuccin file-type / folder icons for the tree sidebar.
//
// The SVGs (vendored from catppuccin/vscode-icons, MIT) are "unflavored":
// they stroke/fill with CSS vars like var(--vscode-ctp-mauve). Those vars are
// defined once in index.html mapped to the Mocha palette. Because CSS vars only
// resolve for SVGs that live in the document, callers must INLINE the returned
// markup (element.innerHTML = ...), not load it via <img src>.
import {
  iconSvgs,
  fileNames,
  fileExtensions,
  folderNames,
  folderNamesExpanded,
  defaults,
} from "../vendor/catppuccin-icons/icons.data.js";

function svg(name, fallback) {
  return iconSvgs[name] || iconSvgs[fallback] || "";
}

/// Resolve a file's icon markup from its basename. Mirrors vscode-icons:
/// exact filename first, then the longest known extension suffix.
export function fileIcon(name) {
  const lower = name.toLowerCase();
  const byName = fileNames[lower];
  if (byName) return svg(byName, defaults.file);

  // Try progressively shorter suffixes so compound extensions win
  // (e.g. "a.test.tsx" -> "test.tsx" before "tsx").
  const parts = lower.split(".");
  for (let i = 1; i < parts.length; i++) {
    const ext = parts.slice(i).join(".");
    const byExt = fileExtensions[ext];
    if (byExt) return svg(byExt, defaults.file);
  }
  return svg(defaults.file);
}

/// Resolve a folder's icon markup. `open` picks the expanded variant.
export function folderIcon(name, open) {
  const lower = name.toLowerCase();
  const table = open ? folderNamesExpanded : folderNames;
  const named = table[lower];
  if (named) return svg(named, open ? defaults.folderExpanded : defaults.folder);
  return svg(open ? defaults.folderExpanded : defaults.folder);
}
