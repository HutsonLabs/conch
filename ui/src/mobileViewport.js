// The phone's keyboard, read from the visual viewport (mobileTyping.js), and
// what the layout does with it. Pure, so ui/test can pin it.
//
// WKWebView doesn't shrink the layout viewport for the keyboard; the visual
// viewport does, so the keyboard is the difference. A phone on its side with
// the keyboard up has little height left: with the top bar and the panel's
// 64px top kept, a terminal was down to three or four rows. Below
// SHORT_PX of visible height while the keyboard is up the layout goes
// "short" (body[data-mshort], mobile.css): the top bar steps aside and the
// panel's chrome shrinks, until the keyboard goes or the phone turns back.

/// A keyboard shorter than this is an accessory bar or a hardware keyboard's
/// strip, not a keyboard.
export const KB_MIN = 60;

/// Visible height (CSS px) under which typing goes short: every iPhone on
/// its side with the keyboard up, never one upright.
export const SHORT_PX = 300;

/// The keyboard's height: what the visual viewport lost at the bottom.
export function keyboardHeight(innerHeight, vv) {
  if (!vv) return 0;
  return Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop));
}

/// Whether the keyboard is up.
export const keyboardUp = (kb) => kb > KB_MIN;

/// Whether the layout goes short: the keyboard up and what's left of the
/// screen under SHORT_PX.
export const shortScreen = (kb, visibleHeight) => keyboardUp(kb) && visibleHeight < SHORT_PX;

/// What typing does with the screen (design/iphone/session.html B, D):
/// `top` — the session's chrome: "full" when not typing, folded into the
/// 30pt "capsule" while typing (17 terminal rows instead of 13), "none" in
/// the short layout (on its side, the terminal keeps 7 rows instead of 2);
/// `compose` — whether the compose line may show: not in the short layout,
/// where its 46pt would be two of the seven rows (Q6). You type straight
/// into the shell there.
export function typingLayout(kb, visibleHeight, { typing = false } = {}) {
  const up = keyboardUp(kb);
  const short = shortScreen(kb, visibleHeight);
  return { up, short, top: !typing ? "full" : short ? "none" : "capsule", compose: !short };
}
