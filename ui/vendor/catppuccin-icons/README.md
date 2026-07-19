# Catppuccin file-explorer icons (vendored)

`icons.data.js` is generated from [catppuccin/vscode-icons](https://github.com/catppuccin/vscode-icons)
(MIT, see `LICENSE.txt`), release **v1.26.0**.

It exports:

- `iconSvgs` — `{ iconName: svgMarkup }` for all 656 icons. The SVGs are
  "unflavored": they stroke/fill with CSS vars (`--vscode-ctp-mauve`, etc.)
  that `ui/index.html` maps to the Catppuccin **Mocha** palette. Inline the
  markup into the DOM so those vars resolve — an `<img src>` will not flavor.
- `fileNames`, `fileExtensions`, `folderNames`, `folderNamesExpanded` — the
  vscode-icons association tables (keys are lowercased).
- `defaults` — `{ file, folder, folderExpanded }` fallback icon names.

Consumed by `ui/src/icons.js`. The flavor is chosen purely by the CSS var
values in `index.html`; the data here is flavor-independent (all four
vscode-icons theme JSONs are byte-identical).

## Regenerate

Download the `.vsix` (a zip) for the desired release and rebuild from
`extension/dist/mocha/theme.json` + `extension/dist/unflavored/*.svg`:

```sh
curl -sL -o cat.vsix \
  https://github.com/catppuccin/vscode-icons/releases/download/v1.26.0/catppuccin-vsc-icons-1.26.0.vsix
unzip -oq cat.vsix -d vsix
# then map iconDefinitions -> unflavored/<name>.svg and emit the exports above
# (collapse SVG whitespace; JSON-encode each string).
```
