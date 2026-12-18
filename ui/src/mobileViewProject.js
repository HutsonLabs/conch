// The project view (design/plans/iphone-redesign.md §3 "Navigation"),
// registered with the router at import (mobileRouter.js registerView;
// mobileUi.js imports this module): the project screen (mobileProject.js,
// project A). Pushed, so no tab bar and no accessory (Q2, Q10); the router's
// bar keeps Back, and the screen draws its own ⋯ (no `actions` here: the
// old panel, which still draws a file and the Files / Changes drawer, keeps
// the router's ⋯ for its tab in front). The Files and Changes segments
// register into mobileProject.js (registerSegment) from their own modules.
import { registerView } from "./mobileRouter.js";
import { renderProject, projectTitle } from "./mobileProject.js";

registerView("project", {
  render: (screen, route, ctx) => renderProject(screen, route, ctx),
  title: (route) => projectTitle(route),
});
