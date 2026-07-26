# Catppuccin file-explorer icons (vendored)

`icons.data.json` is generated from [catppuccin/vscode-icons](https://github.com/catppuccin/vscode-icons)
(MIT, see `LICENSE.txt`), release **v1.26.0**.

It contains:

- `iconSvgs` — `{ iconName: svgMarkup }` for all 656 icons. The SVGs are
  "unflavored": they stroke/fill with CSS vars (`--vscode-ctp-mauve`, etc.)
  that `ui/index.html` maps to the Catppuccin **Mocha** palette. Inline the
  markup into the DOM so those vars resolve — an `<img src>` will not flavor.
- `fileNames`, `fileExtensions`, `folderNames`, `folderNamesExpanded` — the
  vscode-icons association tables, with keys lowercased to match the way
  `icons.js` looks them up.
- `defaults` — `{ file, folder, folderExpanded }` fallback icon names.

Consumed by `ui/src/icons.js`. The flavor is chosen purely by the CSS var
values in `index.html`; the data here is flavor-independent (all four
vscode-icons theme JSONs are byte-identical).

## Why JSON and not an ES module

This used to ship as `icons.data.js` with `export const` declarations, statically
imported by `ui/src/icons.js`. At ~535 KB that put a half-megabyte JavaScript
parse on the main thread ahead of the first paint of the file tree. Fetching the
same bytes as JSON and running `JSON.parse` is dramatically cheaper, and it takes
the data off the critical module graph entirely. The trade-off is that the data
now arrives asynchronously — `icons.js` exports an `iconsReady` promise for
callers that paint icons on startup.

## Regenerate

```sh
scripts/vendor-catppuccin-icons.sh 1.26.0
```

That downloads the release `.vsix` (a zip) and rebuilds `icons.data.json` from
`extension/dist/mocha/theme.json` + `extension/dist/unflavored/*.svg`. Bump the
version in the command and in this README together.
