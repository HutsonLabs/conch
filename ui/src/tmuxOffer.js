// The launch offer's decision. It once offered the one-line tmux install to
// a launch that found none, since without tmux shells did not survive a
// restart. Shell holders (the default since #50) need no tmux, so it is
// never made: boot no longer asks (main.js), and the answer here is no for
// everyone. The dialog and the install (tmuxOfferUi.js) go in #52.

/// Show the offer at all? Never (tmuxOfferUi.js still asks, with the
/// probe, the `tmuxOffer` preference and whether it is a served page).
export function shouldOfferTmux() {
  return false;
}
