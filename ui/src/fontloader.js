// Making the user's own installed fonts usable in the webview.
//
// WebKit's WebContent process can't see fonts installed in ~/Library/Fonts —
// where Homebrew casks and Font Book put them — so naming one in CSS silently
// renders the next family in the stack instead. Fonts arriving as @font-face
// srcs are exempt, so that's the path: src/fonts.rs indexes the user's font
// directories and serves the files over the `userfont:` scheme, and this module
// turns the faces it reports into @font-face rules.
//
// Nothing is bundled. A family the user hasn't installed simply never resolves,
// which is what lets the settings modal tell them so (and what earns Maple Mono
// NF its install nudge at boot).
import { invoke } from "./tauri.js";
import { fontAvailable } from "./settings.js";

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
  // Already resolvable: a system font (/System/Library, /Library) or a family
  // we injected earlier.
  if (fontAvailable(family)) return Promise.resolve(true);

  const key = family.toLowerCase();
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

  // Declaring the faces isn't loading them: canvas text (xterm's WebGL glyph
  // atlas) silently falls back rather than triggering a fetch, so the faces the
  // app renders have to be resolved before it measures anything.
  await Promise.allSettled(
    USED_FACES.map((face) => document.fonts.load(`${face}16px "${cssEscape(family)}"`)),
  );
  return true;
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
  // path>, same is_indexed gate. Resolve relative to the page so a base path
  // (e.g. /hut/) is preserved.
  const dir = location.pathname.endsWith("/") ? location.pathname : location.pathname + "/";
  return `${dir}userfont${enc}`;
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
