// The settingsAppearance view (design/iphone/settings.html B), registered
// with the router at import (mobileRouter.js registerView; mobileUi.js
// imports this module). Pushed from Settings: no tab bar, so the list gets
// the screen (settings B, note 1). The screen is mobileSettings.js.
import { registerView } from "./mobileRouter.js";
import { renderAppearance } from "./mobileSettings.js";

registerView("settingsAppearance", {
  render: (screen, route, ctx) => renderAppearance(screen, route, ctx),
  chrome: { tabBar: false, accessory: false },
  title: () => "Appearance",
});
