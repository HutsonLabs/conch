// The settingsServer view (design/iphone/settings.html A, note 1: a tap
// pushes the server), registered with the router at import (mobileRouter.js
// registerView; mobileUi.js imports this module). Pushed into Settings: no
// tab bar and no accessory (settings B, note 1). The screen is
// mobileSettingsServer.js; its ⋯ is PRJ1's server menu.
import { registerView } from "./mobileRouter.js";
import { renderServerPage, serverPageActions, serverTitle } from "./mobileSettingsServer.js";

registerView("settingsServer", {
  render: (screen, route, ctx) => renderServerPage(screen, route, ctx),
  chrome: { tabBar: false, accessory: false },
  title: (route) => serverTitle(route),
  actions: (route, ctx) => serverPageActions(route, ctx),
});
