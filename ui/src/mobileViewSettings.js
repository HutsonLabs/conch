// The settings view (design/iphone/settings.html A), registered with the
// router at import (mobileRouter.js registerView; mobileUi.js imports this
// module). The screen is mobileSettings.js over mobileSettingsModel.js.
import { registerView } from "./mobileRouter.js";
import { renderSettings } from "./mobileSettings.js";

registerView("settings", {
  render: (screen, route, ctx) => renderSettings(screen, route, ctx),
  title: () => "Settings",
});
