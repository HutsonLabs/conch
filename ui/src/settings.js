// App preferences: the single source of truth behind the settings modal
// (settingsModal.js) and the subsystems that read them — the terminal (font,
// cursor, scrollback), the editor (font size, indent, wrap, follow), Claude
// (default model / permission mode / notifications) and the LSP tier.
//
// Everything lives under one "settings" key in the same localStorage blob as
// the layout state, so a preference survives a restart the way an open panel
// does. Values are applied live: setSettings() persists, then notifies every
// subscriber, and each subsystem reconfigures itself in place — nothing here
// needs a restart, and the modal has no Save button as a result.
//
// Three preferences predate this module (the editor's wrap/follow toggles and
// Claude's default permission mode wrote their own top-level keys). migrate()
// below folds those in once, so an existing install opens the modal already
// showing what its toolbar buttons have been doing all along.
import { getUiState, saveUiState } from "./uistate.js";

export const DEFAULTS = {
  // Appearance
  fontMono: "", // "" = the Maple Mono NF stack from :root
  fontUi: "", // "" = the Avenir Next stack from :root
  termFontSize: 13,
  editorFontSize: 13,
  // Terminal
  termCursorStyle: "block", // block | bar | underline
  termCursorBlink: true,
  termScrollback: 10000,
  // Claude
  claudeModel: "", // "" = let the CLI decide
  claudePermMode: "default", // "default" is itself a mode name (ask)
  claudeNotify: true,
  // Editor / LSP
  editorTabSize: 2,
  editorWrap: true,
  editorFollow: true,
  lspEnabled: true,
};

// The legacy top-level keys, and where each one now lives.
const LEGACY = {
  editorWrap: "editorWrap",
  editorFollow: "editorFollow",
  permDefault: "claudePermMode",
};

function migrate() {
  const ui = getUiState();
  if (ui.settings) return; // already on the new shape
  const adopted = {};
  for (const [old, key] of Object.entries(LEGACY)) {
    if (ui[old] !== undefined) adopted[key] = ui[old];
  }
  saveUiState({ settings: adopted });
}
migrate();

let cache = { ...DEFAULTS, ...(getUiState().settings || {}) };
const listeners = new Set();

/// Every preference, defaults filled in. Callers may read it freely but must
/// not mutate it — go through setSettings so subscribers hear about the change.
export function settings() {
  return cache;
}

export function getSetting(key) {
  return cache[key];
}

/// Persist a patch and notify subscribers with (patch, all). Keys whose value
/// is unchanged are dropped, so a subscriber can trust that a key it sees in
/// the patch actually moved.
export function setSettings(patch) {
  const changed = {};
  for (const [k, v] of Object.entries(patch)) {
    if (cache[k] !== v) changed[k] = v;
  }
  if (!Object.keys(changed).length) return;
  cache = { ...cache, ...changed };
  saveUiState({ settings: { ...(getUiState().settings || {}), ...changed } });
  for (const fn of listeners) fn(changed, cache);
}

/// Put every preference back to its shipped default (the modal's Reset).
export function resetSettings() {
  setSettings({ ...DEFAULTS });
}

/// Subscribe to preference changes. Returns an unsubscribe function.
export function onSettingsChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/// Paint the preferences that are pure CSS: the two font stacks (mono for the
/// terminal, the editor and every mono readout; ui for the app chrome) and the
/// editor's font size. Called at boot and on every relevant change.
export function applyCssSettings() {
  const root = document.documentElement;
  // An empty family clears the override and falls back to the :root stack.
  // String() because the value comes back out of localStorage.
  for (const [key, prop] of [["fontMono", "--font-mono"], ["fontUi", "--font-ui"]]) {
    const family = String(cache[key] ?? "").trim();
    if (family) root.style.setProperty(prop, family);
    else root.style.removeProperty(prop);
  }
  root.style.setProperty("--editor-font-size", `${cache.editorFontSize}px`);
}

/// The resolved mono stack, for consumers (xterm) that need a concrete value
/// rather than a var() reference. Read after applyCssSettings.
export function monoStack() {
  return getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim();
}

/// The preferred mono family, and how to get it. Not bundled — 8.8MB of TTFs for
/// one default isn't worth shipping when the stack degrades to SF Mono cleanly.
export const MONO_FAMILY = "Maple Mono NF";
export const MONO_INSTALL_HINT = "brew install --cask font-maple-mono-nf";

// Glyphs chosen to render at visibly different widths across families.
const PROBE = "MWil1i0Oo@#%mmmmmmmmwww";

/// Whether a font family is actually resolvable — i.e. installed, since nothing
/// is bundled. document.fonts.check() can't be trusted here (WebKit answers for
/// the whole fallback list), so measure instead: a family that resolves renders
/// the probe at its own width against *both* generic fallbacks, while a missing
/// one just inherits each fallback's width.
export function fontAvailable(family) {
  const name = String(family ?? "").trim();
  if (!name) return false;
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return true; // can't measure — assume present rather than nag
  const width = (stack) => {
    ctx.font = `72px ${stack}`;
    return ctx.measureText(PROBE).width;
  };
  const quoted = /^["']/.test(name) ? name : `"${name}"`;
  return ["monospace", "serif", "sans-serif"].some(
    (generic) => width(`${quoted}, ${generic}`) !== width(generic),
  );
}

/// True when the shipped default mono family is missing *and* the user hasn't
/// named their own — the one case worth prompting an install for.
export function monoFontMissing() {
  return !String(cache.fontMono ?? "").trim() && !fontAvailable(MONO_FAMILY);
}
