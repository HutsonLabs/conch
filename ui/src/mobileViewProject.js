// The project view (design/plans/iphone-redesign.md §3 "Navigation"), registered
// with the router at import (mobileRouter.js registerView; mobileUi.js
// imports this module). N2's stub: today's project panel (its tab strip, terminals and files).
// The screen's slice replaces this file's body with its own view; nothing
// else (mobileUi.js included) changes for it.
import { registerView } from "./mobileRouter.js";

registerView("project", {
  render: (screen, route, ctx) => ctx.legacy.panel(route),
});
