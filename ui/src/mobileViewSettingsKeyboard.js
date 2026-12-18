// The settingsKeyboard view (design/iphone/session.html M; Q29), registered
// with the router at import (mobileRouter.js registerView; mobileUi.js
// imports this module). Pushed from Settings: no tab bar, so the list gets
// the screen. The screen is mobileSettingsKeyboard.js.
import { registerView } from "./mobileRouter.js";
import { renderKeyboard } from "./mobileSettingsKeyboard.js";

registerView("settingsKeyboard", {
  render: (screen, route, ctx) => renderKeyboard(screen, route, ctx),
  chrome: { tabBar: false, accessory: false },
  title: () => "Keyboard",
});
