# Vendored bpmn-js

`bpmn.js` is a single pre-built ESM bundle of [bpmn-js](https://bpmn.io) 18.25.1,
used by the BPMN editor (`ui/src/bpmnView.js`). Vendored — like
`ui/vendor/codemirror` and `ui/vendor/xterm` — so the frontend needs no build
step or `node_modules` at runtime.

## Why this one can be a real editor

Excalidraw's editor is a React application, which is why `excalidrawView.js`
renders that format rather than embedding it. bpmn-js is not: it's built on
diagram-js and is framework-free, so the actual modeller — palette, context
pad, direct editing, undo stack — drops into a plain DOM element. 586 KB, about
half the CodeMirror bundle.

## What's inside

- `BpmnModeler` — the full editor (`bpmn-js/lib/Modeler`).
- `BpmnViewer` — read-only, kept for the cases where a file won't import.

`bpmn.css` is the three stylesheets bpmn-js ships, concatenated:
`diagram-js.css`, `bpmn-js.css`, and the icon font from `bpmn-font`. The font is
the **embedded** build (`bpmn-embedded.css`), whose `@font-face` carries woff
and ttf as data URIs — and the two other `@font-face` blocks in that file,
which point at `../font/bpmn.eot` and `bpmn.svg`, are stripped, because we do
not vendor those files and the webview would just 404 on them.

## The watermark is not optional

bpmn-js is MIT **plus** a condition, quoted from `LICENSE`:

> The source code responsible for displaying the bpmn.io project watermark that
> links back to https://bpmn.io as part of rendered diagrams MUST NOT be
> removed or changed. When this software is being used in a website or
> application, the watermark must stay fully visible and not visually
> overlapped by other elements.

So: never hide `.bjs-powered-by`, and never lay a control over it. The editor's
own chrome sits in a bar *above* the canvas for exactly this reason.

## Rebuilding

Requires `bun`. From this directory:

```sh
bun add bpmn-js
bun build ./entry.build.js --format=esm --minify --outfile=bpmn.js
```

Then rebuild `bpmn.css` by concatenating, in order,
`node_modules/bpmn-js/dist/assets/diagram-js.css`,
`node_modules/bpmn-js/dist/assets/bpmn-js.css`, and
`node_modules/bpmn-js/dist/assets/bpmn-font/css/bpmn-embedded.css` with every
`@font-face` block that has no `data:` URI removed.

Afterwards remove the temporary `package.json`, `bun.lock` and `node_modules` —
only `bpmn.js`, `bpmn.css`, `entry.build.js`, `LICENSE` and this file are
vendored.
