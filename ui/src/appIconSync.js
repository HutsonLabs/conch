// Settings › Appearance › App icon: the Conch icons the macOS app can put on
// the Dock, and the iOS app on the home screen (src-tauri/src/app_icon.rs). The choice is the setting `appIcon`,
// "" for the app's own icon (Midnight, the one it is built with); Rust can't
// read the settings blob, so each window sends it at boot, on every change
// and each time it comes to the front (the same id twice is a no-op there).
//
// Rust answers with the Mac's icon style: in Clear or Tinted the Dock shows
// the app's own icon, restyled, whatever was chosen, and the settings row
// says so. On iOS the same command sets the app's alternate icon; iOS keeps
// it and draws its Dark, Clear and Tinted looks itself, so there is no style
// to report and nothing to apply again on focus. `th web` and Linux have no
// icon to choose (appIcons.js appIconPlatform).
import { invoke } from "./tauri.js";
import { settings, onSettingsChange } from "./settings.js";
import { appIconPlatform } from "./appIcons.js";

let style = null; // "regular" | "dark" | "clear" | "tinted", once Rust has said

/// The Mac's icon style as last reported, or null before the first answer.
export const appIconStyle = () => style;

function sync() {
  invoke("app_icon_set", { id: String(settings().appIcon ?? "") })
    .then((r) => {
      if (!r || r.style === style) return;
      style = r.style;
      window.dispatchEvent(new CustomEvent("app-icon-style", { detail: style }));
    })
    .catch(() => {});
}

export function initAppIcon() {
  const platform = appIconPlatform();
  if (!platform) return;
  sync();
  onSettingsChange((patch) => {
    if ("appIcon" in patch) sync();
  });
  // The Mac's icon style can have changed while the app was in back.
  if (platform === "mac") window.addEventListener("focus", sync);
}
