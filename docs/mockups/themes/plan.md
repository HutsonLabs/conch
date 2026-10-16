# Themes on Gogh — plan

Mockup: `docs/mockups/themes/index.html`. It has tabs for macOS, Linux, Web
and iOS. Every app image in it is the real `ui/` from this tree, rendered by
`proto/shots.js` through `ui/e2e`'s fake backend with the Phase 1 changes
applied on the fly. Re-render with:

    HUT_CHROMIUM=<headless shell> GOGH_CATALOG=<compact gogh json> bun docs/mockups/themes/proto/shots.js [prefix]

`proto/derive.js` is the derivation and `proto/picker.js` + `picker.css` is the
Settings › Appearance card. Both are written to be lifted into `ui/src` almost as they are.

## Decided (2026-10-15)

- **One built-in theme: Default.** It is today's Neutral Dark with distinct
  brights and its own violet accent. There is no light twin; Neutral Light goes.
- **Catppuccin only via Gogh.** The four hand-made Catppuccin palettes go.
- **No "match system appearance".**
- **Ship all 1,250 Gogh themes.**

## The model

A theme is Gogh's 19 colors (`color_01…16`, `background`, `foreground`,
`cursor`) plus `variant`, and optionally `accent` (only Default sets one).

- **Terminal**: `--ansi-0…15` go to xterm verbatim.
- **Chrome**: the ramp mixes background toward foreground in OKLab:
  - surfaces at 8/16/25%, overlays at 37/47/58%, subtexts at 70/82%;
    (as shipped: those are Neutral Dark's steps in HSL lightness, which an
    OKLab mix doesn't reproduce — up to 3% off — so `themes.js` RAMP holds
    the same greys measured in OKLab: 9.3/18.1/28.2, 40.6/51/61.5, 72.8/83.8)
  - mantle and crust sit 2.5% and 4.5% (5.5% in light themes) below the base;
  - the stops reproduce Neutral Dark's greys.

  Extra hue slots come from ANSI: peach = red⊕yellow, sapphire = blue⊕cyan,
  maroon/lavender/sky = the brights (the normals when a bright is grey, as in
  Solarized), rosewater = cursor. The shipped `makeTheme` then makes every
  wash and glass token from that palette, unchanged.
- **Accent**: its own `--accent`: Default's violet, or blue for a Gogh theme
  (bright blue if blue fails 3:1). Editor keywords move to `--magenta`, so
  the accent and code colors are independent.

## Phase 1: Default and the pipeline

1. `themes.js`:
   - `fromSource(src)` (proto/derive.js) replaces `makeTheme`'s six palettes.
   - `TOKENS` gains `--ansi-0…15`, `--accent` and `--magenta`.
   - Keep the `--ctp-*` slot names.
   - The registry holds only `default`.
   - `DEFAULT_THEME_ID = "default"`.
2. `settings.js` migration:
   - `neutral-dark → default`, `neutral-light → default`;
   - `catppuccin-<flavour> → gogh:catppuccin-<flavour>` (Phase 2 resolves it;
     until then it falls back to Default).
3. `theme.js terminalTheme()`: read `--ansi-N`. `editor.js`: keywords read
   `--magenta`. Audit the 19 `--ctp-mauve` uses: each is either accent (→
   `--accent`) or hue (stays).
4. `--text-alt` moves from lavender to a neutral ramp step. It colors 40+
   chrome labels (settings rail, menu items, buttons), which is why Neutral
   Dark shows blue labels today.
5. Remove Mocha from first paint and the CSS:
   - `index.html :root` gets Default's values.
   - About 20 `hsla(240…|267…|343…)` literals in `index.html` and 6 in
     `mobile.css` become `color-mix()` of tokens.
   - The `minimapUi.js` hex fallbacks go.
   - `quick.rs` stops hardcoding `#181825`.
   - The glass wall glows use accent/blue/red.
6. Tests:
   - Default's ramp equals Neutral Dark's greys (±1 L).
   - Text ≥ 4.5:1, subtext0 ≥ 4.5:1, overlay1 ≥ 3:1, accent ≥ 3:1.
   - Migrations resolve.
   - The e2e harness boots with no `pageerror`.

## Phase 2: the Gogh catalog

1. `scripts/sync-gogh.mjs` pins a Gogh commit and writes `ui/themes/gogh.json`
   as compact rows (`[name, d|l, author, bg, fg, cursor, c1…c16]`). That is
   1,250 themes in 254 KB, 81 KB gzipped.
2. The catalog lazy-loads when the picker opens. Settings store the chosen
   theme's id plus its 19 colors (`themeSource`), so startup never loads the
   catalog and an upstream rename can't strand anyone.
3. **Gogh ports vary.** For example, "Tokyo Night Dark" has a lavender `red`,
   while "TokyoNight" is faithful. All of them are listed; the docs and
   release notes recommend the faithful ones.
4. Gogh is MIT. Credit it in About and a third-party notice. Each card's
   tooltip names the theme's author.

## Phase 3: Settings › Appearance (mockup: each platform's "Settings" pick)

The Theme card, top to bottom:

1. **Transparency** is a slider (Solid 0 … Glass 100) and replaces Reduce
   transparency's System / On / Off. 0 is today's solid fallback
   (`data-glass="solid"`); above 0 the sidebar and panel tints move toward
   today's frost. It is desktop only, like the row it replaces.
   - **Defaults:** 100 on the Mac; 0 on Linux and the web, matching 26.10.22's
     solid-off-the-Mac.
   - **macOS Reduce transparency:** the OS switch still forces solid.
2. **Themes** use today's thumbnail cards (`.settings-theme`: the palette bars
   over the theme's base, name and appearance underneath) in the same
   3-column grid (2 columns on the phone).
   - The grid scrolls in place, about three rows tall, through Default and
     then all of Gogh A–Z.
   - Each card adds the theme's six ANSI hues as dots.
   - Hovering a card previews the whole app; a click keeps it; leaving the
     grid reverts.
3. **The terminal/editor text sample is removed.**

The settings search (⌘F) matches theme names, so typing "gruv" finds the
Gruvbox cards. No separate search box, filter or accent picker.

## Phase 4: the rest of the app

One pass over the tmux status line, the BPMN and Excalidraw stylesheets and
the quick terminal. The Wayland rig gets screenshots on real GNOME. Re-run
`proto/shots.js` against the real implementation and compare it with these
mockups.
