// The faces fontloader.js loads for a family, and when. Kept apart from it
// (no Tauri import) so the ordering is testable on its own.
//
// Weight/style combinations the app actually renders. A family may ship 16
// faces; only these (REGULAR_FACE + LATER_FACES) get loaded. Only Regular
// blocks: it is what xterm measures the cell grid with, and a monospace
// family's bold and italic have the same advance. The other three load in the background (each Maple Mono
// NF face is ~1 MB of woff2 to decode — boot used to wait on all four), and
// `onFontFacesLoaded` subscribers repaint what drew them in a fallback: the
// WebGL glyph atlas caches glyphs, so terminals clear it (main.js, quick.js).
export const REGULAR_FACE = "";
export const LATER_FACES = ["bold ", "italic ", "bold italic "];

const facesLoadedSubs = new Set();
/// Call `fn()` each time a family's background faces (bold, italic) finish
/// loading. Answers an unsubscribe.
export function onFontFacesLoaded(fn) {
  facesLoadedSubs.add(fn);
  return () => facesLoadedSubs.delete(fn);
}
function facesLoaded() {
  for (const fn of facesLoadedSubs) {
    try {
      fn();
    } catch {
      // One surface's repaint must not stop the others'.
    }
  }
}

/// Load `face`-prefixed font specs for `families`: Regular now (the returned
/// promise), the rest in the background, announced to onFontFacesLoaded
/// subscribers once they settle. `load` is document.fonts.load (injectable
/// for tests).
export function loadFacesRegularFirst(families, load = (spec) => document.fonts.load(spec)) {
  const specs = (faces) => families.flatMap((fam) => faces.map((face) => `${face}16px "${cssEscape(fam)}"`));
  const safe = (spec) => {
    try {
      return load(spec);
    } catch (e) {
      return Promise.reject(e);
    }
  };
  const regular = Promise.allSettled(specs([REGULAR_FACE]).map(safe));
  // Started after Regular resolves so the background decodes don't compete
  // with the one that blocks first paint.
  const rest = regular
    .then(() => Promise.allSettled(specs(LATER_FACES).map(safe)))
    .then(() => facesLoaded());
  return { regular, rest };
}

// Family names are user input landing in a stylesheet; a stray quote would end
// the declaration. CSS.escape is too aggressive for a quoted string, so escape
// exactly what a quoted string can't hold.
export function cssEscape(name) {
  return name.replace(/[\\"]/g, "\\$&");
}
