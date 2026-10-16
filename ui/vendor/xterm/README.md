xterm.js vendored from npm. UMD builds, loaded via <script> in index.html
(they register window.Terminal / window.FitAddon / etc.).

  @xterm/xterm            6.0.0   -> xterm.js, xterm.css
  @xterm/addon-fit        0.11.0  -> addon-fit.js
  @xterm/addon-webgl      0.19.0  -> addon-webgl.js
  @xterm/addon-web-links  0.12.0  -> addon-web-links.js
  @xterm/addon-search     0.16.0  -> addon-search.js
  @xterm/addon-image      0.9.0   -> addon-image.js

Every addon above is the release cut alongside @xterm/xterm 6.0.0 (same day,
same repo commit). addon-image 0.9.0 declares no peerDependencies; 0.8.0 and
earlier pin ^5.2.0, so don't fall back to one of those. It carries sixel and
iTerm2 inline images (OSC 1337), not the Kitty graphics protocol, and its
sixel decoder is WebAssembly inlined into the file — no worker, no extra
asset — so a CSP, if one is ever set, needs 'wasm-unsafe-eval'. Its caps
live in src/termImages.js.

The @xterm/xterm version is also hardcoded in `ui/src/terminals.js`
(`XTVERSION_NAME`), which is what we answer XTVERSION queries with — the UMD
build exposes no version constant, so bump both together.

To update: bump the versions above and re-copy lib/<name>.js (the UMD build,
not the .mjs) plus css/xterm.css here. No npm install needed — the tarball can
be streamed straight out of the registry:

  curl -sL $(curl -s https://registry.npmjs.org/@xterm/xterm/latest \
    | python3 -c "import json,sys;print(json.load(sys.stdin)['dist']['tarball'])") \
    | tar xz -O package/lib/xterm.js > xterm.js

Scrolling: as of 6.0 xterm draws its own VS Code-derived scrollbar
(.xterm-scrollable-element) that auto-fades, instead of the native one. Its
colors come from the scrollbarSlider* theme keys — see src/theme.js. Don't
reintroduce ::-webkit-scrollbar overrides for the viewport.

Local patch (re-apply after every update): addon-webgl.js `_updateRectangle`
forces alpha 1 on every cell background rectangle, and dim/italic are flags in
the bg word, so on our transparent terminal background every dim or italic run
drew an opaque box. Search the file for `term.hut patch:` — cells on the
default background keep the theme background's alpha; only inverse cells and
cells with an explicit bg colour stay opaque.

Local patch (re-apply after every update): xterm.js `shouldColumnSelect`.
With macOptionClickForcesSelection on (terminals.js needs it so Option-drag
selects under a mouse-reporting TUI), stock xterm has no rectangular
selection on a Mac at all. The patch makes Option+Command drag a column
selection. Search xterm.js for `term.hut patch:`.
