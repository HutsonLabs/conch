// The session view (design/plans/iphone-redesign.md §3 "Navigation"),
// registered with the router at import (mobileRouter.js registerView;
// mobileUi.js imports this module): the session screen (mobileSession.js,
// session A). Pushed, so no tab bar and no accessory (Q2, Q10); its own glass
// top stands in for the router's bar, so it has no actions there.
import { registerView } from "./mobileRouter.js";
import { renderSession } from "./mobileSession.js";
// The D-pad draws itself into every session screen (attachSession, DP2).
import "./mobileDpad.js";
// The ⋯ menu registers itself as the screen's handler (SES2).
import "./mobileSessionMenu.js";
import "./mobileSessionStates.js";

registerView("session", {
  render: (screen, route, ctx) => renderSession(screen, route, ctx),
  actions: () => [],
});
