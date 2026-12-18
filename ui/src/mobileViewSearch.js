// The search view (design/iphone/search.html A, B, C), registered with the
// router at import (mobileRouter.js registerView; mobileUi.js imports this
// module). The screen is mobileSearch.js over mobileSearchModel.js; its
// field is the tab bar's, which opening the tab leaves unfocused (search A).
import { registerView } from "./mobileRouter.js";
import { renderSearch } from "./mobileSearch.js";

registerView("search", {
  render: (screen, route, ctx) => renderSearch(screen, route, ctx),
  title: () => "Search",
});
