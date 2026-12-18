// The deviceKey view (design/iphone/settings.html A, note 3), registered
// with the router at import (mobileRouter.js registerView; mobileUi.js
// imports this module). Pushed into Settings: no tab bar and no accessory
// (settings B, note 1). The screen is mobileDeviceKey.js.
import { registerView } from "./mobileRouter.js";
import { renderDeviceKey, deviceKeyTitle } from "./mobileDeviceKey.js";

registerView("deviceKey", {
  render: (screen, route, ctx) => renderDeviceKey(screen, route, ctx),
  chrome: { tabBar: false, accessory: false },
  title: () => deviceKeyTitle(),
});
