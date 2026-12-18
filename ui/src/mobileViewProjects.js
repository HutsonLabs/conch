// The projects view (design/iphone/projects.html A, B, C), registered with
// the router at import (mobileRouter.js registerView; mobileUi.js imports
// this module). The screen is mobileProjects.js over mobileProjectsModel.js.
import { registerView } from "./mobileRouter.js";
import { renderProjects, projectsActions } from "./mobileProjects.js";

registerView("projects", {
  render: (screen, route, ctx) => renderProjects(screen, route, ctx),
  title: () => "Projects",
  actions: () => projectsActions(),
});
