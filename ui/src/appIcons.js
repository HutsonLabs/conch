// The Conch app icons the macOS app offers for its Dock icon and the iOS app
// for its home-screen icon, and what a stored `appIcon` means (Settings ›
// Appearance › App icon). Pure: the push to Rust is appIconSync.js.

/// The icons, the default first (app_icon.rs ICONS): the Repos app's colour
/// set (scripts/conch-icons.py VARIANTS). Each tile's picture is
/// ui/icons/app-icons/<id>.png (scripts/render-app-icons.sh).
export const APP_ICON_IDS = [
  "midnight", "ink", "lagoon", "sunset", "shallows", "lilac", "rose", "coral", "kelp",
  "driftwood", "ember", "pine", "sky", "lemon", "clay", "bubblegum", "polar",
];
export const DEFAULT_APP_ICON = "midnight";

/// The name a tile shows: the id capitalized, but for the two-word ones.
const NAMES = { bubblegum: "Bubble Gum" };
export const appIconName = (id) => NAMES[id] ?? id.charAt(0).toUpperCase() + id.slice(1);
export const appIconArt = (id) => `icons/app-icons/${id}.png`;

/// The tile a stored value lights: the default for "" and for an id no
/// longer offered, as Rust settles them.
export const appIconShown = (saved) => (APP_ICON_IDS.includes(saved) ? saved : DEFAULT_APP_ICON);

/// What a tile stores: "" for the default, so Reset and a fresh install agree.
export const appIconValue = (id) => (id === DEFAULT_APP_ICON ? "" : id);

/// Whether the Mac's icon style draws the Dock icon itself (Clear, Tinted).
export const restyles = (style) => style === "clear" || style === "tinted";

/// Which app this page can choose an icon for: "mac" (the Dock, the macOS
/// app: __TAURI__ and html.mac), "ios" (the home screen, the iPhone or iPad
/// app: its shell's __HUT_MOBILE__ and html.mobile / html.ipad), or null
/// (`th web`, Linux, a browser preview of the phone layout).
export function appIconPlatform(win = globalThis.window, cl = globalThis.document?.documentElement?.classList) {
  if (!win || !cl) return null;
  if (win.__TAURI__ && cl.contains("mac")) return "mac";
  if (win.__HUT_MOBILE__ === "ios" && (cl.contains("mobile") || cl.contains("ipad"))) return "ios";
  return null;
}

/// Whether this page can choose an icon at all.
export const appIconChoosable = (win, cl) => appIconPlatform(win, cl) !== null;
