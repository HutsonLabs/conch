// The review view (design/iphone/review.html A, A′, B–D), registered with the
// router at import (mobileRouter.js registerView; mobileUi.js imports this
// module). Pushed, so no tab bar and no accessory (Q2, Q10). The screen is
// mobileReview.js over mobileReviewModel.js; a route with `file` is one
// file of the review (its diff), whose ⋯ copies the patch and folds.
import { registerView } from "./mobileRouter.js";
import { renderReview, reviewActions, routeTitle } from "./mobileReview.js";

registerView("review", {
  render: (screen, route, ctx) => renderReview(screen, route, ctx),
  title: (route) => routeTitle(route),
  actions: (route, ctx) => reviewActions(route, ctx),
});
