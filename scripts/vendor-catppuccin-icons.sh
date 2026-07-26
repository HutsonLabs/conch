#!/usr/bin/env bash
# Regenerate ui/vendor/catppuccin-icons/icons.data.json from an upstream
# catppuccin/vscode-icons release (MIT). See that directory's README.md.
#
# The upstream ships one theme JSON per flavor (all four are byte-identical
# apart from a comment) plus an "unflavored" SVG set that strokes/fills with
# CSS vars. We take the mocha theme's association tables and inline the
# unflavored SVGs, so the flavor stays a pure CSS concern in index.html.
#
# Ships as JSON rather than an ES module on purpose: it is ~535 KB, and
# JSON.parse is roughly an order of magnitude faster than parsing the same
# data as JavaScript source on the main thread before the tree can paint.
#
# Usage: scripts/vendor-catppuccin-icons.sh [version]   e.g. ... 1.26.0
set -euo pipefail

VERSION="${1:-1.26.0}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/ui/vendor/catppuccin-icons/icons.data.json"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "==> Fetching catppuccin/vscode-icons v$VERSION"
curl -fsSL -o "$TMP/cat.vsix" \
  "https://github.com/catppuccin/vscode-icons/releases/download/v$VERSION/catppuccin-vsc-icons-$VERSION.vsix"
unzip -oq "$TMP/cat.vsix" -d "$TMP/vsix"

DIST="$TMP/vsix/extension/dist"
[[ -d "$DIST/unflavored" ]] || { echo "unexpected vsix layout: no $DIST/unflavored" >&2; exit 1; }

node - "$DIST" "$OUT" "$VERSION" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [dist, out, version] = process.argv.slice(2);
const theme = require(path.join(dist, "mocha", "theme.json"));

// Collapse the pretty-printing between tags — the markup is inlined into the
// DOM, so the indentation is pure payload.
const iconSvgs = {};
for (const name of Object.keys(theme.iconDefinitions)) {
  const svg = fs.readFileSync(path.join(dist, "unflavored", name + ".svg"), "utf8");
  iconSvgs[name] = svg.replace(/>\s+</g, "><").trim();
}

// icons.js looks up with a lowercased basename, so lowercase the keys here
// once instead of at every lookup. Upstream has a handful of mixed-case keys
// (CNAME, META-INF, tmLanguage, Tauri.toml) that would otherwise never match.
const lower = (table) =>
  Object.fromEntries(Object.entries(table).map(([k, v]) => [k.toLowerCase(), v]));

fs.writeFileSync(
  out,
  JSON.stringify({
    _comment: `Auto-generated from catppuccin/vscode-icons v${version} (MIT) by scripts/vendor-catppuccin-icons.sh. Do not edit by hand.`,
    iconSvgs,
    fileNames: lower(theme.fileNames),
    fileExtensions: lower(theme.fileExtensions),
    folderNames: lower(theme.folderNames),
    folderNamesExpanded: lower(theme.folderNamesExpanded),
    defaults: {
      file: theme.file,
      folder: theme.folder,
      folderExpanded: theme.folderExpanded,
    },
  }),
);
console.log(
  `==> wrote ${out} (${Object.keys(iconSvgs).length} icons, ` +
    `${(fs.statSync(out).size / 1024).toFixed(0)} KB)`,
);
NODE
