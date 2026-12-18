// The now view (design/iphone/now.html A, B), registered with the router at
// import (mobileRouter.js registerView; mobileUi.js imports this module).
// The screen is mobileNow.js over mobileNowModel.js.
import { registerView } from "./mobileRouter.js";
import { renderNow, nowActions } from "./mobileNow.js";
import "./mobileLcv.js"; // A11Y2: the large content viewer and the spoken updates (mobileAnnounce.js)

registerView("now", {
  render: (screen, route, ctx) => renderNow(screen, route, ctx),
  title: () => "Now",
  actions: (route, ctx) => nowActions(ctx),
});
