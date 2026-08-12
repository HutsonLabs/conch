xterm.js vendored from npm. UMD builds, loaded via <script> in index.html
(they register window.Terminal / window.FitAddon / etc.).

  @xterm/xterm            6.0.0   -> xterm.js, xterm.css
  @xterm/addon-fit        0.11.0  -> addon-fit.js
  @xterm/addon-webgl      0.19.0  -> addon-webgl.js
  @xterm/addon-web-links  0.12.0  -> addon-web-links.js
  @xterm/addon-search     0.16.0  -> addon-search.js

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
