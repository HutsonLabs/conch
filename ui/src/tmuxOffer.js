// The launch offer's decision: term.hut without tmux works, one rung lower
// (scrollback replays, running jobs do not survive), and the only way a user
// finds that out is by losing a job. So a launch that finds no tmux may say
// so, once, and offer the one-line install. Whether it MAY is decided here,
// with no DOM, so the cases that must stay quiet — a served browser page, an
// opted-out user, a host that has it — are pinned by tests. The dialog and
// the install live in tmuxOfferUi.js.

/// Show the offer at all?
///
/// `info`    — the probe (shellPersist.js tmuxInfo()).
/// `offer`   — the `tmuxOffer` preference; false is the user's "don't ask".
/// `browser` — a served page. Browser clients never get tmux shells (see
///             web/dispatch.rs), so an offer there would be asking them to
///             install something that would change nothing they can see.
export function shouldOfferTmux({ info, offer, browser }) {
  if (browser) return false;
  if (offer === false) return false;
  if (!info || info.available) return false;
  return true; // absent, or installed but too old — both have an install line
}
