// Making the user's own installed fonts usable in the webview.
//
// WebKit's WebContent process can't see fonts installed in ~/Library/Fonts —
// where Homebrew casks and Font Book put them — so naming one in CSS silently
// renders the next family in the stack instead. Fonts arriving as @font-face
// srcs are exempt, so that's the path: src/fonts.rs indexes the user's font
// directories and serves the files over the `userfont:` scheme, and this module
// turns the faces it reports into @font-face rules.
//
// The two default families ship inside ui/ (typefaces/typefaces.css) and
// never touch the index — see APP_FAMILIES. Any other family the user hasn't
// installed simply never resolves, which is what lets the settings modal tell
// them so. `th web` may also serve fonts the image ships — see loadBundledFonts
// below, which is a different question with a different answer.
import { invoke } from "./tauri.js";
import { fontAvailable } from "./settings.js";
import { hasLocalMachine } from "./platform.js";

// One stylesheet for every family we inject, appended once.
let styleEl = null;
// Lowercased family -> the in-flight or settled load. Keyed rather than a plain
// "already done" flag so two callers asking for the same family at once (the
// mono and chrome stacks at boot) share one load and both wait for it.
const loads = new Map();
// Weight/style combinations the app actually renders. A family may ship 16
// faces; only these need to be *loaded* before the terminal measures its grid.
const USED_FACES = ["", "bold ", "italic ", "bold italic "];

let familiesPromise = null;

// The families ui/typefaces/typefaces.css declares, lowercased. Their faces
// are already declared, so "loading" one is only fetching the bytes — which
// still has to happen before xterm measures a grid, for the same reason as
// loadFamily below.
export const APP_FAMILIES = new Set(["oak sans", "maple mono nf"]);

// --- Fonts the *server* bundles --------------------------------------------
//
// The userfont index above answers "what is installed on the machine running
// the app", which is the right question in the desktop app and the wrong one
// in `th web`: the page renders in a browser on some other machine, and the
// container serving it has no ~/Library/Fonts and no reason to.
//
// So the image ships its own web fonts (docker/fonts → the server's
// HUT_WEBFONTS_DIR) and advertises them at <base>/webfonts.json:
//
//   [{ "family": "Avenir Next", "file": "AvenirNext-Regular.woff2",
//      "weight": 400, "style": "normal" }, …]
//
// They are declared here before anything measures a cell grid, so the browser
// UI gets the same faces the desktop app does. Nothing is bundled in the
// *binary* — a build without a fonts directory serves `[]` and this is a
// single 404-free fetch that changes nothing. The phone app has no server to
// ask, and needs nothing beyond APP_FAMILIES: iOS has the rest of each stack.

let bundledPromise = null;

/// Declare every font the server bundles. Resolves to the set of family names
/// (lowercased) it added — empty in the desktop app and on any server without
/// a webfonts directory.
export function loadBundledFonts() {
  bundledPromise ??= fetchBundled();
  return bundledPromise;
}

async function fetchBundled() {
  const added = new Set();
  if (window.__TAURI__) return added; // desktop: the disk index is the truth
  let list;
  try {
    const res = await fetch(relUrl("webfonts.json"), { credentials: "same-origin" });
    if (!res.ok) return added;
    list = await res.json();
  } catch {
    return added; // an older server without the route; the stacks fall back
  }
  if (!Array.isArray(list) || !list.length) return added;

  styleEl ??= document.head.appendChild(document.createElement("style"));
  const rules = [];
  for (const f of list) {
    const family = String(f?.family ?? "").trim();
    const file = String(f?.file ?? "").trim();
    // A file name with a separator would escape the fonts directory; the
    // server rejects it too, but a bad manifest shouldn't get as far as a
    // request.
    if (!family || !file || /[\\/]/.test(file)) continue;
    rules.push(
      `@font-face { font-family: "${cssEscape(family)}"; ` +
        `src: url("${relUrl(`webfont/${encodeURIComponent(file)}`)}") ` +
        `format("${formatOf(file)}"); ` +
        `font-weight: ${Number(f.weight) || 400}; ` +
        `font-style: ${f.style === "italic" ? "italic" : "normal"}; ` +
        `font-display: block; }`,
    );
    added.add(family.toLowerCase());
  }
  styleEl.append(rules.join("\n"));
  // Same reason as loadFamily: declaring a face doesn't fetch it, and xterm's
  // glyph atlas silently falls back rather than triggering the load.
  await Promise.allSettled(
    [...added].flatMap((fam) =>
      USED_FACES.map((face) => document.fonts.load(`${face}16px "${cssEscape(fam)}"`)),
    ),
  );
  return added;
}

// A path relative to the served page, so a --base-path (e.g. /hut/) survives.
function relUrl(path) {
  const dir = location.pathname.endsWith("/") ? location.pathname : location.pathname + "/";
  return dir + path;
}

/// Every user-installed family name, from the Rust-side index. Cached: the index
/// is built once per launch, so asking twice can't disagree.
export function userFamilies() {
  familiesPromise ??= invoke("font_families").catch(() => []);
  return familiesPromise;
}

/// The first family in a CSS font stack, unquoted — what the user actually named
/// in settings, ignoring the fallbacks we append.
export function firstFamily(stack) {
  const first = String(stack ?? "").split(",")[0].trim();
  return first.replace(/^["']|["']$/g, "").trim();
}

/// Ensure a family is renderable, loading it from the user's install if CSS
/// alone can't see it. Resolves true when the family is usable afterwards,
/// false when it simply isn't installed.
///
/// Safe to call repeatedly and with anything the user typed — a system font
/// short-circuits, an unknown name costs one lookup.
export function ensureFontLoaded(stack) {
  const family = firstFamily(stack);
  if (!family) return Promise.resolve(false);
  const key = family.toLowerCase();
  if (APP_FAMILIES.has(key)) {
    let load = loads.get(key);
    if (!load) {
      load = loadFaces(family).then(() => true);
      loads.set(key, load);
    }
    return load;
  }
  // Already resolvable: a system font (/System/Library, /Library) or a family
  // we injected earlier.
  if (fontAvailable(family)) return Promise.resolve(true);
  // A phone has no user font index to ask (font_faces is desktop-only):
  // what isn't bundled isn't there.
  if (!hasLocalMachine) return Promise.resolve(false);

  let load = loads.get(key);
  if (!load) {
    load = loadFamily(family);
    loads.set(key, load);
  }
  return load;
}

async function loadFamily(family) {
  let faces = [];
  try {
    faces = await invoke("font_faces", { family });
  } catch {
    return false; // command unavailable (browser preview) — nothing to load
  }
  if (!faces.length) return false;

  styleEl ??= document.head.appendChild(document.createElement("style"));
  styleEl.append(faces.map((f) => faceRule(family, f)).join("\n"));

  await loadFaces(family);
  return true;
}

// Declaring the faces isn't loading them: canvas text (xterm's WebGL glyph
// atlas) silently falls back rather than triggering a fetch, so the faces the
// app renders have to be resolved before it measures anything.
function loadFaces(family) {
  return Promise.allSettled(
    USED_FACES.map((face) => document.fonts.load(`${face}16px "${cssEscape(family)}"`)),
  );
}

function faceRule(family, face) {
  return (
    `@font-face { font-family: "${cssEscape(family)}"; ` +
    `src: url("${fontUrl(face.path)}") format("${formatOf(face.path)}"); ` +
    `font-weight: ${face.weight}; ` +
    `font-style: ${face.italic ? "italic" : "normal"}; ` +
    // The face is on local disk: there is no network to race, and letting text
    // paint in a fallback first would just flash the whole UI.
    `font-display: block; }`
  );
}

// Encode per path segment so spaces and non-ASCII in font file names survive,
// while the separators stay separators. src/fonts.rs decodes this and serves the
// file only if it's in the index.
function fontUrl(path) {
  const enc = path.split("/").map(encodeURIComponent).join("/");
  if (window.__TAURI__) return `userfont://localhost${enc}`;
  // Browser mode: the web server mirrors the scheme at <base>/userfont/<abs
  // path>, same is_indexed gate.
  return relUrl(`userfont${enc}`); // enc is absolute, so this reads <base>/userfont/Users/…
}

function formatOf(path) {
  const ext = path.split(".").pop().toLowerCase();
  if (ext === "otf" || ext === "otc") return "opentype";
  if (ext === "woff2") return "woff2";
  return "truetype"; // ttf / ttc
}

// Family names are user input landing in a stylesheet; a stray quote would end
// the declaration. CSS.escape is too aggressive for a quoted string, so escape
// exactly what a quoted string can't hold.
function cssEscape(name) {
  return name.replace(/[\\"]/g, "\\$&");
}
