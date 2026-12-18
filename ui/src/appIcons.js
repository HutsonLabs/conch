// The Conch app icons the macOS app offers for its Dock icon, and what a
// stored `appIcon` means (Settings › Appearance › App icon). Pure: the push
// to Rust is appIconSync.js.

/// The icons, the default first (app_icon.rs ICONS). Each tile's picture is
/// ui/icons/app-icons/<id>.png (scripts/render-app-icons.sh).
export const APP_ICON_IDS = [
  "midnight", "ink", "lagoon", "sunset", "shallows", "abyss",
  "pearl", "coral", "kelp", "terminal", "driftwood", "mist",
];
export const DEFAULT_APP_ICON = "midnight";

export const appIconName = (id) => id.charAt(0).toUpperCase() + id.slice(1);
export const appIconArt = (id) => `icons/app-icons/${id}.png`;

/// The tile a stored value lights: the default for "" and for an id no
/// longer offered, as Rust settles them.
export const appIconShown = (saved) => (APP_ICON_IDS.includes(saved) ? saved : DEFAULT_APP_ICON);

/// What a tile stores: "" for the default, so Reset and a fresh install agree.
export const appIconValue = (id) => (id === DEFAULT_APP_ICON ? "" : id);

/// Whether the Mac's icon style draws the Dock icon itself (Clear, Tinted).
export const restyles = (style) => style === "clear" || style === "tinted";

/// Whether this page can choose: the macOS desktop app.
export const appIconChoosable = () =>
  !!globalThis.window?.__TAURI__ && !!globalThis.document?.documentElement?.classList?.contains("mac");
