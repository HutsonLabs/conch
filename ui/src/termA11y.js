// The terminal's accessibility options (Settings › Terminal › Accessibility):
// xterm's screen-reader mode and its minimum contrast ratio.
//
// Screen reader. xterm's `screenReaderMode` keeps an accessible mirror of the
// rows and announces new output; it costs a DOM tree per terminal, so it is
// not on for everyone. "auto" follows VoiceOver: the macOS app asks AppKit
// (os_voiceover, NSWorkspace.isVoiceOverEnabled) at launch and whenever the
// window comes back to the front, since VoiceOver is toggled from outside
// (⌘F5). Anywhere that can't say — Linux, iOS, a browser — "auto" is off,
// and "on" is the switch.
//
// Contrast. Any of 1,250 themes can put dim text on its background at 2:1;
// xterm's `minimumContrastRatio` lifts each cell's foreground until it
// clears the ratio against its own background (1 = draw as the theme says).
// 4.5 is WCAG AA for body text. The OS's Increase contrast
// (`prefers-contrast: more`) asks for at least 7, AAA, whatever is chosen.
//
// The decision is `termA11yOptions`, pure; `initTermA11y` keeps the OS's
// answers and re-applies on any change. terminals.js spreads
// `currentTermA11y()` into each new Terminal.

export const SCREEN_READER_MODES = ["auto", "on", "off"];
export const CONTRAST_STEPS = [1, 3, 4.5, 7];
/// What Increase contrast raises the floor to.
export const MORE_CONTRAST_MIN = 7;

/// The xterm options for these settings and this OS.
export function termA11yOptions({ termScreenReader = "auto", termMinContrast = 4.5 } = {},
  { voiceOver = false, moreContrast = false } = {}) {
  const screenReaderMode = termScreenReader === "on" || (termScreenReader === "auto" && voiceOver === true);
  let ratio = Number(termMinContrast);
  if (!Number.isFinite(ratio) || ratio < 1) ratio = 1;
  if (ratio > 21) ratio = 21;
  if (moreContrast) ratio = Math.max(ratio, MORE_CONTRAST_MIN);
  return { screenReaderMode, minimumContrastRatio: ratio };
}

let read = () => ({});
const os = { voiceOver: false, moreContrast: false };

/// The options a terminal created now should start with.
export const currentTermA11y = () => termA11yOptions(read(), os);

/// Wire the OS's answers and the settings to `apply(options)` (main.js:
/// terminals.js applyTermOptions). Seams for everything, so bun can drive it.
export function initTermA11y({ settings, onSettingsChange, apply, invoke = null, matchMedia = globalThis.matchMedia, onFocus = null }) {
  read = settings;
  let last = "";
  const push = () => {
    const opts = currentTermA11y();
    const sig = JSON.stringify(opts);
    if (sig === last) return;
    last = sig;
    apply(opts);
  };
  const mq = matchMedia?.("(prefers-contrast: more)") ?? null;
  if (mq) {
    os.moreContrast = !!mq.matches;
    mq.addEventListener?.("change", (e) => {
      os.moreContrast = !!e.matches;
      push();
    });
  }
  const ask = () => {
    if (!invoke) return;
    Promise.resolve(invoke("os_voiceover"))
      .then((on) => {
        os.voiceOver = on === true;
        push();
      })
      .catch(() => {}); // not the macOS app: "auto" stays off
  };
  ask();
  onFocus?.(ask);
  onSettingsChange((changed) => {
    if ("termScreenReader" in changed || "termMinContrast" in changed) push();
  });
  push();
}

/// For tests: forget the OS's answers.
export function _resetForTest() {
  read = () => ({});
  os.voiceOver = false;
  os.moreContrast = false;
}
