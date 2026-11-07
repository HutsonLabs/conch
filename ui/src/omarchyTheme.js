// Omarchy's theme, followed (src-tauri/src/omarchy.rs).
//
// Omarchy themes the whole desktop from one palette, switched with
// `omarchy-theme-set`. The backend reads it as a themes.js source with the
// fixed id "omarchy" (`omarchy_theme`) and pushes every switch
// (`omarchy://theme`). Picked in Settings it is a card beside Default; while
// it is the theme, each switch rewrites the stored source, so the app recolors
// with the rest of the desktop. The first launch under Omarchy moves an
// untouched Default to it, once (settings.js omarchyAdopted).
//
// No imports beyond themes.js's pure helpers: the transport and the settings
// come in as initOmarchyTheme's arguments, so the rules test without a window.

import { DEFAULT_THEME_ID, isSource } from "./themes.js";

/// Must match omarchy.rs ID.
export const OMARCHY_ID = "omarchy";

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/// What to store when the desktop's palette `src` arrives, given the current
/// settings `s`: a settings patch, or null for nothing.
export function omarchyPatch(s, src) {
  if (!isSource(src) || src.id !== OMARCHY_ID) return null;
  if (s.theme === OMARCHY_ID) {
    const patch = same(s.themeSource, src) ? {} : { themeSource: src };
    if (!s.omarchyAdopted) patch.omarchyAdopted = true;
    return Object.keys(patch).length ? patch : null;
  }
  if (s.omarchyAdopted) return null;
  if (s.theme === DEFAULT_THEME_ID) return { theme: OMARCHY_ID, themeSource: src, omarchyAdopted: true };
  // Someone who already chose a theme keeps it; Omarchy's waits in the picker.
  return { omarchyAdopted: true };
}

let current = null;

/// The desktop's palette as last heard, or null off Omarchy: the picker's card.
export const omarchySource = () => current;

/// Forget it (tests: the module outlives one file in a bun run).
export const forgetOmarchySource = () => {
  current = null;
};

/// Ask for the palette and follow its switches. `invoke`/`listen` are
/// tauri.js's; `settings`/`setSettings` settings.js's.
export function initOmarchyTheme({ invoke, listen }, { settings, setSettings }) {
  const take = (src) => {
    if (!isSource(src)) return;
    current = src;
    const patch = omarchyPatch(settings(), src);
    if (patch) setSettings(patch);
  };
  invoke("omarchy_theme").then(take, () => {});
  listen("omarchy://theme", (e) => take(e.payload));
}
