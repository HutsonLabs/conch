// Catppuccin file-type / folder icons for the tree sidebar.
//
// The SVGs (vendored from catppuccin/vscode-icons, MIT) are "unflavored":
// they stroke/fill with CSS vars like var(--vscode-ctp-mauve). Those vars are
// defined once in index.html mapped to the Mocha palette. Because CSS vars only
// resolve for SVGs that live in the document, callers must INLINE the returned
// markup (element.innerHTML = ...), not load it through an image element's src.
//
// The data is ~535 KB and is fetched as JSON rather than statically imported as
// an ES module: WebKit parses JSON roughly an order of magnitude faster than the
// equivalent JavaScript source, and a static import would block the whole module
// graph — and therefore the first paint — on that parse.

// Resolved against this module, not the page, so it survives whatever base URL
// the Tauri asset/dev protocol hands us.
const DATA_URL = new URL("../vendor/catppuccin-icons/icons.data.json", import.meta.url);

/// Populated once the fetch lands. Until then every lookup falls through to ""
/// — see `iconsReady` for how callers avoid rendering a blank tree.
let data = null;

/// Resolves once the icon data is usable. Never rejects: a failed fetch just
/// means no icons, and the tree must still render and be navigable.
/// Anything that paints icons on startup should await this first.
export const iconsReady = fetch(DATA_URL)
  .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
  .then((d) => {
    data = d;
  })
  .catch((e) => {
    console.warn("icons: failed to load icon data, rendering without icons", e);
  });

/// Extensions upstream doesn't map, pointed at an icon it already ships. Kept
/// here rather than patched into icons.data.json, which is generated —
/// scripts/vendor-catppuccin-icons.sh would overwrite it on the next refresh.
const EXTRA_EXT = {
  // A drawing we edit (excalidrawEditor.js); draw.io's icon is the same idea.
  excalidraw: "drawio",
};

/// Our folder-name choices as [closed, open] icon names, checked BEFORE
/// upstream's tables so they win where upstream maps the name differently
/// (e.g. upstream sends frontend to folder_client). Same reason as EXTRA_EXT
/// for living here. (package/packages are upstream's.)
const FOLDER_OVERRIDES = {
  ui: ["folder_themes", "folder_themes_open"],
  frontend: ["folder_themes", "folder_themes_open"],
  packaging: ["folder_packages", "folder_packages_open"],
  flatpak: ["folder_linux", "folder_linux_open"],
  flatpack: ["folder_linux", "folder_linux_open"],
  flathub: ["folder_linux", "folder_linux_open"],
  ".workflows": ["folder_admin", "folder_admin_open"],
  design: ["folder_styles", "folder_styles_open"],
  "design-system": ["folder_styles", "folder_styles_open"],
  "design system": ["folder_styles", "folder_styles_open"],
};

function svg(name, fallback) {
  if (!data) return "";
  return data.iconSvgs[name] || data.iconSvgs[fallback] || "";
}

/// Resolve a file's icon markup from its basename. Mirrors vscode-icons:
/// exact filename first, then the longest known extension suffix.
export function fileIcon(name) {
  if (!data) return "";
  const lower = name.toLowerCase();
  const byName = data.fileNames[lower];
  if (byName) return svg(byName, data.defaults.file);

  // Try progressively shorter suffixes so compound extensions win
  // (e.g. "a.test.tsx" -> "test.tsx" before "tsx").
  const parts = lower.split(".");
  for (let i = 1; i < parts.length; i++) {
    const ext = parts.slice(i).join(".");
    const byExt = data.fileExtensions[ext] ?? EXTRA_EXT[ext];
    if (byExt) return svg(byExt, data.defaults.file);
  }
  return svg(data.defaults.file);
}

/// Resolve a folder's icon markup. `open` picks the expanded variant.
export function folderIcon(name, open) {
  if (!data) return "";
  const lower = name.toLowerCase();
  const table = open ? data.folderNamesExpanded : data.folderNames;
  const named = FOLDER_OVERRIDES[lower]?.[open ? 1 : 0] ?? table[lower];
  const fallback = open ? data.defaults.folderExpanded : data.defaults.folder;
  if (named) return svg(named, fallback);
  return svg(fallback);
}

/// The titlebar's project crumb (#status-path): catppuccin's folder-git for a
/// git project, the plain closed folder otherwise.
export function projectIcon(isGit) {
  if (!data) return "";
  return svg(isGit ? "folder_git" : data.defaults.folder, data.defaults.folder);
}
